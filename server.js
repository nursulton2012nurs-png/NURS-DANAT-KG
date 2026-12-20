import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import crypto from "node:crypto";
import { Signer } from "@mancho.devs/authorizer";

dotenv.config();

const app = express();
app.use(helmet());
app.use(cors({
  origin: (process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean),
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const orders = new Map();

function adminOnly(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!ADMIN_TOKEN || !token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.get("/", (_req, res) => res.json({ service: "NURS SHOP API", status: "running" }));
app.get("/health", (_req, res) => res.json({ ok: true }));

// Configure a trusted server-side catalogue before accepting production orders.
// Never trust the amount sent by the browser as the source of truth.
app.post("/api/orders", (req, res) => {
  const { playerId, nickname, packageId, amount } = req.body || {};
  if (!playerId || !packageId || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
    return res.status(400).json({ error: "playerId, packageId and valid amount are required" });
  }
  const id = crypto.randomUUID();
  const order = {
    id, playerId: String(playerId).slice(0, 40),
    nickname: String(nickname || "").slice(0, 60),
    packageId: String(packageId).slice(0, 60),
    amount: Number(amount), status: "pending",
    createdAt: new Date().toISOString(), finikPaymentId: null,
    paymentUrl: null
  };
  orders.set(id, order);
  res.status(201).json({ order });
});

// Creates a Finik QR payment link using the official Web SDK signing flow.
// Required Render secrets: FINIK_API_KEY, FINIK_PRIVATE_PEM,
// FINIK_ACCOUNT_ID, FINIK_QR_NAME, PUBLIC_SERVER_URL, SHOP_SUCCESS_URL.
app.post("/api/payments/finik/create", async (req, res) => {
  try {
    const { orderId } = req.body || {};
    const order = orders.get(orderId);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.status !== "pending") return res.status(409).json({ error: "Order is not pending" });

    const required = ["FINIK_API_KEY", "FINIK_PRIVATE_PEM", "FINIK_ACCOUNT_ID",
      "FINIK_QR_NAME", "PUBLIC_SERVER_URL", "SHOP_SUCCESS_URL"];
    const missing = required.filter(k => !process.env[k]);
    if (missing.length) return res.status(503).json({ error: "Server payment settings are incomplete", missing });

    const baseUrl = process.env.FINIK_ENV === "beta"
      ? "https://beta.api.acquiring.averspay.kg"
      : "https://api.acquiring.averspay.kg";
    const host = new URL(baseUrl).host;
    const timestamp = Date.now().toString();
    const paymentId = crypto.randomUUID();
    const path = "/v1/payment";
    const webhookUrl = `${process.env.PUBLIC_SERVER_URL.replace(/\/$/, "")}/api/webhooks/finik`;

    const body = {
      Amount: order.amount,
      CardType: "FINIK_QR",
      PaymentId: paymentId,
      RedirectUrl: process.env.SHOP_SUCCESS_URL,
      Lang: "ru",
      Data: {
        accountId: process.env.FINIK_ACCOUNT_ID,
        name_en: process.env.FINIK_QR_NAME,
        webhookUrl,
        description: `NURS SHOP order ${order.id}`
      }
    };

    const requestData = {
      httpMethod: "POST",
      path,
      headers: {
        Host: host,
        "x-api-key": process.env.FINIK_API_KEY,
        "x-api-timestamp": timestamp
      },
      queryStringParameters: undefined,
      body
    };
    const signature = await new Signer(requestData).sign(
      process.env.FINIK_PRIVATE_PEM.replace(/\\n/g, "\n")
    );

    const upstream = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.FINIK_API_KEY,
        "x-api-timestamp": timestamp,
        signature
      },
      body: JSON.stringify(body),
      redirect: "manual"
    });

    const paymentUrl = upstream.headers.get("location");
    if (upstream.status !== 302 || !paymentUrl) {
      const details = await upstream.text();
      console.error("Finik create payment error:", upstream.status, details);
      return res.status(502).json({ error: "Finik did not return a payment link", providerStatus: upstream.status });
    }

    order.finikPaymentId = paymentId;
    order.paymentUrl = paymentUrl;
    order.status = "payment_created";
    orders.set(order.id, order);
    return res.json({ orderId: order.id, paymentUrl });
  } catch (err) {
    console.error("Finik integration error:", err);
    return res.status(500).json({ error: "Could not create Finik payment" });
  }
});

// Webhook is deliberately not allowed to mark an order paid until the
// official webhook signature verification and payload mapping are configured.
app.post("/api/webhooks/finik", (_req, res) => {
  return res.status(501).json({
    error: "Webhook signature verification is not configured; do not treat redirects as proof of payment"
  });
});

app.get("/api/admin/orders", adminOnly, (_req, res) => {
  res.json({ orders: [...orders.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
});

app.post("/api/admin/orders/:id/review", adminOnly, (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });
  const { decision } = req.body || {};
  if (!["approve", "reject"].includes(decision)) {
    return res.status(400).json({ error: "decision must be approve or reject" });
  }
  order.status = decision === "approve" ? "approved" : "rejected";
  order.reviewedAt = new Date().toISOString();
  orders.set(order.id, order);
  res.json({ order });
});

app.listen(PORT, () => console.log(`NURS SHOP API listening on port ${PORT}`));
