import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Signer } from "@mancho.devs/authorizer";
import pg from "pg";

dotenv.config();

const app = express();
app.use(helmet());

const allowedOrigins = new Set([
  "https://nursulton2012nurs-png.github.io",
  ...(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim().replace(/\/$/, ""))
    .filter(Boolean)
]);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.has(origin.replace(/\/$/, ""))) {
      return callback(null, true);
    }
    return callback(new Error("CORS origin not allowed"));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "Signature",
    "X-Api-Timestamp"
  ],
  optionsSuccessStatus: 204
}));

app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
export const orders = new Map();
const { Pool } = pg;
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "false" ? false : (process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined) })
  : null;
const memoryStorageAllowed = process.env.NODE_ENV !== "production";

async function initializeDatabase() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shop_orders (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finik_payment_id TEXT,
      finik_transaction_id TEXT
    )
  `);

  // Add missing columns/indexes without deleting existing orders.
  await pool.query(`ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS finik_payment_id TEXT`);
  await pool.query(`ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS finik_transaction_id TEXT`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS shop_orders_finik_payment_id_uidx ON shop_orders (finik_payment_id) WHERE finik_payment_id IS NOT NULL`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS shop_orders_finik_transaction_id_uidx ON shop_orders (finik_transaction_id) WHERE finik_transaction_id IS NOT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS shop_orders_created_at_idx ON shop_orders (created_at DESC)`);
}

function requireStorage(_req, res, next) {
  if (pool || memoryStorageAllowed) return next();
  return res.status(503).json({
    error: "PostgreSQL is not configured; order storage is unavailable"
  });
}

async function getOrder(id) {
  if (!pool) return orders.get(id) || null;
  const { rows } = await pool.query(
    "SELECT data FROM shop_orders WHERE id = $1",
    [id]
  );
  return rows[0]?.data || null;
}

async function saveOrder(order) {
  if (!pool) {
    orders.set(order.id, order);
    return order;
  }
  await pool.query(
    `INSERT INTO shop_orders
      (id, data, created_at, finik_payment_id, finik_transaction_id)
     VALUES ($1, $2::jsonb, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET
       data = EXCLUDED.data,
       finik_payment_id = EXCLUDED.finik_payment_id,
       finik_transaction_id = EXCLUDED.finik_transaction_id`,
    [
      order.id,
      JSON.stringify(order),
      order.createdAt,
      order.finikPaymentId,
      order.finikTransactionId || null
    ]
  );
  return order;
}

async function listOrders() {
  if (!pool) {
    return [...orders.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
  }
  const { rows } = await pool.query(
    "SELECT data FROM shop_orders ORDER BY created_at DESC"
  );
  return rows.map(row => row.data);
}

async function markOrderPaid(paymentId, transactionId, amount) {
  if (!pool) {
    const order = [...orders.values()].find(
      item => item.finikPaymentId === paymentId
    );
    if (!order) return { result: "not_found" };
    if (
      order.finikTransactionId === transactionId &&
      ["paid", "approved", "delivered"].includes(order.status)
    ) return { result: "duplicate" };
    if (
      order.status !== "payment_created" ||
      Number(order.amount) !== amount
    ) return { result: "mismatch" };

    order.status = "paid";
    order.paidAt = new Date().toISOString();
    order.finikTransactionId = transactionId;
    await saveOrder(order);
    return { result: "paid" };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT data FROM shop_orders WHERE finik_payment_id = $1 FOR UPDATE",
      [paymentId]
    );
    const order = rows[0]?.data;
    if (!order) {
      await client.query("ROLLBACK");
      return { result: "not_found" };
    }
    if (
      order.finikTransactionId === transactionId &&
      ["paid", "approved", "delivered"].includes(order.status)
    ) {
      await client.query("ROLLBACK");
      return { result: "duplicate" };
    }
    if (
      order.status !== "payment_created" ||
      Number(order.amount) !== amount
    ) {
      await client.query("ROLLBACK");
      return { result: "mismatch" };
    }

    order.status = "paid";
    order.paidAt = new Date().toISOString();
    order.finikTransactionId = transactionId;
    await client.query(
      `UPDATE shop_orders
       SET data = $2::jsonb, finik_transaction_id = $3
       WHERE id = $1`,
      [order.id, JSON.stringify(order), transactionId]
    );
    await client.query("COMMIT");
    return { result: "paid" };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") return { result: "duplicate" };
    throw error;
  } finally {
    client.release();
  }
}

async function claimPaymentOrder(id) {
  if (!pool) {
    const order = orders.get(id);
    if (!order || order.status !== "pending") return null;
    order.status = "payment_creating";
    return order;
  }
  const { rows } = await pool.query(
    `UPDATE shop_orders
     SET data = jsonb_set(data, '{status}', '"payment_creating"'::jsonb)
     WHERE id = $1 AND data->>'status' = 'pending'
     RETURNING data`,
    [id]
  );
  return rows[0]?.data || null;
}

async function reviewOrder(id, decision) {
  if (!pool) {
    const order = orders.get(id);
    if (!order) return { result: "not_found" };
    if (decision === "approve" && order.status !== "paid") {
      return { result: "not_paid" };
    }
    if (
      decision === "reject" &&
      ["payment_creating", "payment_created", "paid", "approved", "delivered"].includes(order.status)
    ) return { result: "payment_active" };

    order.status = decision === "approve" ? "approved" : "rejected";
    order.reviewedAt = new Date().toISOString();
    return { result: "updated", order };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT data FROM shop_orders WHERE id = $1 FOR UPDATE",
      [id]
    );
    const order = rows[0]?.data;
    if (!order) {
      await client.query("ROLLBACK");
      return { result: "not_found" };
    }
    if (decision === "approve" && order.status !== "paid") {
      await client.query("ROLLBACK");
      return { result: "not_paid" };
    }
    if (
      decision === "reject" &&
      ["payment_creating", "payment_created", "paid", "approved", "delivered"].includes(order.status)
    ) {
      await client.query("ROLLBACK");
      return { result: "payment_active" };
    }

    order.status = decision === "approve" ? "approved" : "rejected";
    order.reviewedAt = new Date().toISOString();
    await client.query(
      "UPDATE shop_orders SET data = $2::jsonb WHERE id = $1",
      [id, JSON.stringify(order)]
    );
    await client.query("COMMIT");
    return { result: "updated", order };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function adminOnly(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  if (!ADMIN_TOKEN || !token) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const a = Buffer.from(token);
  const b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function getPackages() {
  try {
    const value = JSON.parse(process.env.PACKAGES_JSON || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("PACKAGES_JSON must be a JSON object keyed by package ID");
    }
    return Object.fromEntries(Object.entries(value).map(([id, item]) => {
      if (
        !item ||
        typeof item !== "object" ||
        !item.label ||
        !Number.isFinite(Number(item.amount)) ||
        Number(item.amount) <= 0
      ) throw new Error(`Invalid package configuration for ${id}`);

      return [id, {
        id,
        label: String(item.label),
        amount: Number(item.amount),
        currency: String(item.currency || "сом")
      }];
    }));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("PACKAGES_JSON must contain valid JSON");
    }
    throw error;
  }
}

function missingSettings(names) {
  return names.filter(key => !process.env[key]);
}

function finikConfigMissing() {
  return missingSettings([
    "FINIK_API_KEY",
    "FINIK_PRIVATE_PEM",
    "FINIK_ACCOUNT_ID",
    "FINIK_QR_NAME",
    "FINIK_PUBLIC_KEY",
    "PUBLIC_SERVER_URL",
    "SHOP_SUCCESS_URL"
  ]);
}

async function lookupPlayer(playerId) {
  const missing = missingSettings(["MVP_API_URL", "MVP_API_KEY"]);
  if (missing.length) {
    const error = new Error("MVP Shop API settings are incomplete");
    error.status = 503;
    error.missing = missing;
    throw error;
  }

  let endpoint;
  try {
    endpoint = new URL(process.env.MVP_API_URL);
  } catch {
    const error = new Error("MVP_API_URL must be an absolute URL");
    error.status = 503;
    throw error;
  }
  if (
    process.env.NODE_ENV === "production" &&
    endpoint.protocol !== "https:"
  ) {
    const error = new Error("MVP_API_URL must use HTTPS in production");
    error.status = 503;
    throw error;
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.MVP_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ playerId }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const error = new Error("MVP Shop API returned an unsuccessful response");
    error.status = 502;
    throw error;
  }

  let result;
  try {
    result = await response.json();
  } catch {
    const error = new Error("MVP Shop API returned invalid JSON");
    error.status = 502;
    throw error;
  }
  if (result?.valid !== true) return null;

  const player = result.player;
  if (
    !player ||
    String(player.id) !== playerId ||
    typeof player.name !== "string" ||
    !player.name.trim()
  ) {
    const error = new Error("MVP Shop API returned an invalid player record");
    error.status = 502;
    throw error;
  }
  return {
    id: playerId,
    nickname: player.name.trim(),
    region: player.region || null
  };
}

app.get("/", (_req, res) => {
  res.json({ service: "NURS DANAT KG API", status: "running" });
});
app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/config", (_req, res) => {
  try {
    res.json({
      shopName: "NURS DANAT KG",
      finikConfigured: finikConfigMissing().length === 0,
      packages: Object.values(getPackages())
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* NURS AI — Groq API key stays in Render Environment, never in index.html. */
app.post("/api/ai/chat", async (req, res) => {
  try {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        error: "NURS AI is not configured. Add GROQ_API_KEY in Render Environment."
      });
    }

    const message = String(req.body?.message || "").trim();
    if (!message || message.length > 1200) {
      return res.status(400).json({
        error: "message is required and must be 1200 characters or fewer"
      });
    }

    const incoming = Array.isArray(req.body?.messages)
      ? req.body.messages.slice(-10)
      : [];
    const history = incoming
      .filter(item =>
        item &&
        ["user", "assistant"].includes(item.role) &&
        typeof item.content === "string"
      )
      .map(item => ({
        role: item.role,
        content: item.content.slice(0, 1200)
      }));

    if (
      !history.length ||
      history[history.length - 1].role !== "user" ||
      history[history.length - 1].content !== message
    ) {
      history.push({ role: "user", content: message });
    }

    const upstream = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
          messages: [
            {
              role: "system",
              content:
                "Сен NURS DANAT KG дүкөнүнүн NURS AI жардамчысың. Кыргыз тилинде сылык, кыска жана так жооп бер. Free Fire, алмаздар, ваучерлер, заказ жана төлөм боюнча жалпы маалымат бер. Бааларды, заказдын абалын же төлөмдүн ийгиликтүү болгонун өзүңдөн чыгарба; так билбесең сайттагы маалыматты же администраторду текшерүүнү сунушта. Колдонуучудан сырсөз, API ачкыч же банк картасынын толук маалыматын сураба. Заказды өзүң түздүм же төлөмдү текшердим деп айтпа."
            },
            ...history
          ],
          temperature: 0.5,
          max_tokens: 700
        }),
        signal: AbortSignal.timeout(25000)
      }
    );

    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      console.error("Groq API error:", upstream.status, result?.error?.message || "Unknown error");
      return res.status(502).json({
        error: "Groq AI provider returned an error",
        providerStatus: upstream.status
      });
    }

    const reply = result?.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      return res.status(502).json({ error: "Groq returned an empty response" });
    }
    return res.json({ reply: reply.trim() });
  } catch (error) {
    console.error("NURS AI request failed:", error);
    return res.status(error.name === "TimeoutError" ? 504 : 500).json({
      error: error.name === "TimeoutError"
        ? "NURS AI request timed out"
        : "NURS AI could not process the request"
    });
  }
});

app.post("/api/player/validate", async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
  if (!/^\d{5,15}$/.test(playerId)) {
    return res.status(400).json({
      error: "playerId must contain 5 to 15 digits"
    });
  }
  try {
    const player = await lookupPlayer(playerId);
    if (!player) {
      return res.status(404).json({
        valid: false,
        error: "MVP Shop API did not find this player ID"
      });
    }
    return res.json({
      valid: true,
      nickname: player.nickname,
      player: {
        id: player.id,
        name: player.nickname,
        region: player.region
      }
    });
  } catch (error) {
    return res.status(error.status || 502).json({
      error: error.message,
      ...(error.missing ? { missing: error.missing } : {})
    });
  }
});

app.post("/api/orders", requireStorage, async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
  const packageId = String(req.body?.packageId || "").trim();
  if (!/^\d{5,15}$/.test(playerId) || !packageId) {
    return res.status(400).json({
      error: "A valid playerId and packageId are required"
    });
  }

  let pkg;
  try {
    pkg = getPackages()[packageId];
  } catch (error) {
    return res.status(503).json({ error: error.message });
  }
  if (!pkg) {
    return res.status(400).json({
      error: "Unknown packageId or package price is not configured"
    });
  }

  let player;
  try {
    player = await lookupPlayer(playerId);
  } catch (error) {
    return res.status(error.status || 502).json({
      error: error.message,
      ...(error.missing ? { missing: error.missing } : {})
    });
  }
  if (!player) {
    return res.status(400).json({
      error: "MVP Shop API did not find this player ID"
    });
  }

  const id = crypto.randomUUID();
  const order = {
    id,
    playerId,
    nickname: player.nickname,
    playerRegion: player.region,
    packageId,
    packageLabel: pkg.label,
    amount: pkg.amount,
    currency: pkg.currency,
    status: "pending",
    createdAt: new Date().toISOString(),
    finikPaymentId: null,
    paymentUrl: null
  };

  try {
    await saveOrder(order);
    return res.status(201).json({ order });
  } catch (error) {
    console.error("Could not save order:", error);
    return res.status(500).json({ error: "Could not save order" });
  }
});

app.get("/api/orders/:id", requireStorage, async (req, res) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    const {
      paymentUrl,
      finikPaymentId,
      finikTransactionId,
      ...publicOrder
    } = order;
    return res.json({ order: publicOrder });
  } catch (error) {
    console.error("Could not load order:", error);
    return res.status(500).json({ error: "Could not load order" });
  }
});

// Finik Web SDK: POST /v1/payment. Private key stays in Render Environment.
app.post("/api/payments/finik/create", requireStorage, async (req, res) => {
  let claimedOrder = null;
  try {
    const id = String(req.body?.orderId || "");
    const existing = await getOrder(id);
    if (!existing) return res.status(404).json({ error: "Order not found" });
    if (existing.status !== "pending") {
      return res.status(409).json({ error: "Order is not pending" });
    }

    const missing = finikConfigMissing();
    if (missing.length) {
      return res.status(503).json({
        error: "Finik settings are incomplete",
        missing
      });
    }

    claimedOrder = await claimPaymentOrder(id);
    if (!claimedOrder) {
      return res.status(409).json({
        error: "Order is already being processed"
      });
    }
    const order = claimedOrder;

    const baseUrl = process.env.FINIK_ENV === "beta"
      ? "https://beta.api.acquiring.averspay.kg"
      : "https://api.acquiring.averspay.kg";
    const host = new URL(baseUrl).host;
    const timestamp = Date.now().toString();
    const paymentId = crypto.randomUUID();
    const paymentPath = "/v1/payment";
    const webhookUrl =
      `${process.env.PUBLIC_SERVER_URL.replace(/\/$/, "")}/api/webhooks/finik`;

    const body = {
      Amount: order.amount,
      CardType: "FINIK_QR",
      PaymentId: paymentId,
      RedirectUrl: process.env.SHOP_SUCCESS_URL,
      Lang: "ky",
      Data: {
        accountId: process.env.FINIK_ACCOUNT_ID,
        name_en: process.env.FINIK_QR_NAME,
        webhookUrl,
        description: `NURS DANAT KG order ${order.id}`
      }
    };

    const requestData = {
      httpMethod: "POST",
      path: paymentPath,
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

    const upstream = await fetch(`${baseUrl}${paymentPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.FINIK_API_KEY,
        "x-api-timestamp": timestamp,
        signature
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(15000)
    });

    if (upstream.status !== 302) {
      const details = await upstream.text();
      console.error("Finik create payment error:", upstream.status, details);
      const error = new Error(
        "Finik did not return the expected payment redirect"
      );
      error.statusCode = 502;
      error.providerStatus = upstream.status;
      throw error;
    }

    const paymentUrl = upstream.headers.get("location");
    if (!paymentUrl || !paymentUrl.startsWith("https://")) {
      const error = new Error("Finik payment URL is missing or invalid");
      error.statusCode = 502;
      throw error;
    }

    order.finikPaymentId = paymentId;
    order.paymentUrl = paymentUrl;
    order.status = "payment_created";
    await saveOrder(order);
    return res.json({
      orderId: order.id,
      paymentUrl
    });
  } catch (error) {
    if (claimedOrder?.status === "payment_creating") {
      try {
        claimedOrder.status = "pending";
        await saveOrder(claimedOrder);
      } catch (storageError) {
        console.error("Could not release payment claim:", storageError);
      }
    }
    console.error("Finik create payment failed:", error);
    return res.status(error.statusCode || 502).json({
      error: error.statusCode
        ? error.message
        : "Could not create Finik payment",
      ...(error.providerStatus
        ? { providerStatus: error.providerStatus }
        : {})
    });
  }
});

app.post("/api/webhooks/finik", requireStorage, async (req, res) => {
  try {
    const signature =
      req.headers.signature || req.headers["x-api-signature"];
    const timestamp = req.headers["x-api-timestamp"];
    const publicKey = process.env.FINIK_PUBLIC_KEY;
    if (!signature || !timestamp || !publicKey) {
      return res.status(401).json({
        error: "Webhook verification settings/headers missing"
      });
    }

    let timestampNumber = Number(timestamp);
    if (timestampNumber > 0 && timestampNumber < 1e12) {
      timestampNumber *= 1000;
    }
    if (
      !Number.isFinite(timestampNumber) ||
      Math.abs(Date.now() - timestampNumber) > 5 * 60 * 1000
    ) {
      return res.status(401).json({
        error: "Webhook timestamp outside allowed window"
      });
    }

    const requestHeaders = { Host: req.get("host") };
    for (const [key, value] of Object.entries(req.headers)) {
      if (
        key.toLowerCase().startsWith("x-api-") &&
        typeof value === "string"
      ) requestHeaders[key] = value;
    }

    const requestData = {
      httpMethod: "POST",
      path: "/api/webhooks/finik",
      headers: requestHeaders,
      queryStringParameters: undefined,
      body: req.body
    };
    const valid = await new Signer(requestData).verify(
      publicKey,
      signature
    );
    if (!valid) {
      return res.status(401).json({
        error: "Invalid Finik webhook signature"
      });
    }

    const payload = req.body || {};
    const transactionKey = String(
      payload.transactionId || payload.id || ""
    );
    if (!transactionKey) {
      return res.status(400).json({
        error: "Webhook transaction ID missing"
      });
    }

    const paymentId = String(payload.fields?.paymentId || "");
    const paidAmount = Number(
      payload.amount ?? payload.fields?.amount
    );
    if (
      !paymentId ||
      String(payload.status || "").toLowerCase() !== "succeeded" ||
      !Number.isFinite(paidAmount)
    ) {
      return res.status(400).json({
        error: "Payment status or amount does not match order"
      });
    }

    const result = await markOrderPaid(
      paymentId,
      transactionKey,
      paidAmount
    );
    if (result.result === "not_found") {
      return res.status(404).json({
        error: "Matching order not found"
      });
    }
    if (result.result === "mismatch") {
      return res.status(400).json({
        error: "Payment status or amount does not match order"
      });
    }
    if (result.result === "duplicate") {
      return res.status(200).json({ ok: true, duplicate: true });
    }
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Finik webhook verification failed:", error);
    return res.status(500).json({
      error: "Webhook processing failed"
    });
  }
});

app.get(
  "/api/admin/orders",
  requireStorage,
  adminOnly,
  async (_req, res) => {
    try {
      return res.json({ orders: await listOrders() });
    } catch (error) {
      console.error("Could not load admin orders:", error);
      return res.status(500).json({
        error: "Could not load orders"
      });
    }
  }
);

app.post(
  "/api/admin/orders/:id/review",
  requireStorage,
  adminOnly,
  async (req, res) => {
    try {
      const { decision } = req.body || {};
      if (!["approve", "reject"].includes(decision)) {
        return res.status(400).json({
          error: "decision must be approve or reject"
        });
      }

      const result = await reviewOrder(req.params.id, decision);
      if (result.result === "not_found") {
        return res.status(404).json({ error: "Order not found" });
      }
      if (result.result === "not_paid") {
        return res.status(409).json({
          error: "Only a verified paid order can be approved"
        });
      }
      if (result.result === "payment_active") {
        return res.status(409).json({
          error: "An active or paid payment cannot be rejected"
        });
      }
      return res.json({ order: result.order });
    } catch (error) {
      console.error("Could not review order:", error);
      return res.status(500).json({
        error: "Could not review order"
      });
    }
  }
);

// JSON errors for invalid routes and unexpected server failures.
app.use((req, res) => {
  res.status(404).json({ error: "API route not found", path: req.path });
});
app.use((error, _req, res, _next) => {
  console.error("Request error:", error.message);
  if (error.message === "CORS origin not allowed") {
    return res.status(403).json({ error: "CORS origin not allowed" });
  }
  return res.status(500).json({ error: "Internal server error" });
});

export { app };

export async function start() {
  await initializeDatabase();
  return app.listen(PORT, () => {
    console.log(`NURS DANAT KG API listening on ${PORT}`);
  });
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  await start();
}
