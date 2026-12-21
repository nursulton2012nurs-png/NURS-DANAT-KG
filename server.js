import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Signer } from "@mancho.devs/authorizer";
import pg from "pg";
import { attachCalls } from "./calls-server.js";

dotenv.config();

const app = express();
app.set("trust proxy", 1); // Render proxy артында туура IP алуу үчүн
app.disable("x-powered-by");

// crossOriginResourcePolicy: GitHub Pages (башка домен) API'ге кире алышы үчүн
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

const allowedOrigins = new Set([
  "https://nursulton2012nurs-png.github.io",
  ...(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim().replace(/\/$/, ""))
    .filter(Boolean)
]);

app.use(cors({
  // Уруксат жок origin үчүн ката ыргытпайбыз: жөн гана CORS баштарын кошпойбуз.
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    return callback(null, allowedOrigins.has(origin.replace(/\/$/, "")));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "Signature",
    "X-Api-Timestamp"
  ],
  maxAge: 86400,
  optionsSuccessStatus: 204
}));

app.use(express.json({ limit: "100kb" }));

/* Жөнөкөй rate limit (эстутумда): AI жана заказ спамынан коргойт */
function rateLimit(max, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of hits) if (value.reset < now) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    let entry = hits.get(req.ip);
    if (!entry || entry.reset < now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(req.ip, entry);
    }
    if (++entry.count > max) {
      return res.status(429).json({ error: "Too many requests. Please wait a minute." });
    }
    next();
  };
}
const limitPublic = rateLimit(30, 60_000);
const limitWrite = rateLimit(10, 60_000);
const limitAi = rateLimit(15, 60_000);
const limitAdmin = rateLimit(60, 60_000);

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
export const orders = new Map();
const { Pool } = pg;
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === "false"
        ? false
        : (process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined)
    })
  : null;
const memoryStorageAllowed = process.env.NODE_ENV !== "production";

async function initializeDatabase() {
  if (!pool) {
    console.warn(
      memoryStorageAllowed
        ? "DATABASE_URL жок: заказдар эстутумда сакталат (өндүрүштө ушундай иштебейт)."
        : "DATABASE_URL жок жана NODE_ENV=production: заказ API'лери 503 кайтарат."
    );
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shop_orders (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finik_payment_id TEXT,
      finik_transaction_id TEXT
    )
  `);

  // Бар заказдарды өчүрбөстөн, жетишпеген тилкелерди/индекстерди кошот.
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
    "SELECT data FROM shop_orders ORDER BY created_at DESC LIMIT 500"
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

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

function adminOnly(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  if (!ADMIN_TOKEN || !token) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  // Хэш аркылуу салыштыруу: узундугу аркылуу маалымат агып чыкпайт
  if (!crypto.timingSafeEqual(sha256(token), sha256(ADMIN_TOKEN))) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

/* Демейки каталог. PACKAGES_JSON орнотулса, ошол колдонулат. */
const DEFAULT_PACKAGES = {
  d310: { label: "310+31 алмаз", amount: 74, category: "diamond" },
  d520: { label: "520+52 алмаз", amount: 225, category: "diamond" },
  d1060: { label: "1060+106 алмаз", amount: 365, category: "diamond" },
  d2180: { label: "2180+218 алмаз", amount: 730, category: "diamond" },
  d5600: { label: "5600+560 алмаз", amount: 1459, category: "diamond" },
  "v-lite": { label: "Lite Ваучер", amount: 36, category: "voucher" },
  "v-week": { label: "1 жумалык ваучер", amount: 147, category: "voucher" },
  "v-month": { label: "1 айлык ваучер", amount: 526, category: "voucher" },
  l6: { label: "6 LVL", amount: 29, category: "levelup" },
  l10: { label: "10 LVL", amount: 50, category: "levelup" },
  l15: { label: "15 LVL", amount: 50, category: "levelup" },
  l20: { label: "20 LVL", amount: 50, category: "levelup" },
  l25: { label: "25 LVL", amount: 50, category: "levelup" },
  l30: { label: "30 LVL", amount: 71, category: "levelup" }
};

function getPackages() {
  let value;
  try {
    value = process.env.PACKAGES_JSON
      ? JSON.parse(process.env.PACKAGES_JSON)
      : DEFAULT_PACKAGES;
  } catch {
    throw new Error("PACKAGES_JSON must contain valid JSON");
  }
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
      currency: String(item.currency || "сом"),
      ...(item.category ? { category: String(item.category) } : {})
    }];
  }));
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

/* ---------- MVP Shop API ----------
   Бул жерде МВП документациясынан божомолдолгон эч нерсе жок: сурамдын бардык
   параметрлери environment аркылуу берилет (README ' MVP Shop' бөлүмүн караңыз). */
function mvpError(message, status = 503, extra = {}) {
  return Object.assign(new Error(message), { status }, extra);
}

function mvpEnvJson(name) {
  const raw = process.env[name];
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* төмөндө ката ыргытылат */ }
  throw mvpError(`${name} must be a JSON object`);
}

function getByPath(object, dotPath) {
  return String(dotPath).split(".").reduce(
    (value, key) => (value == null ? undefined : value[key]), object
  );
}

// Жалпы HTTP маанилери боюнча түшүндүрмө (MVP Shop'ко мүнөздүү божомол эмес)
function mvpReason(status) {
  if (status >= 200 && status < 300) return "OK: жооп алынды. Никнейм жолун (MVP_NICKNAME_PATH) жана жооп түзүмүн текшериңиз.";
  if (status === 400) return "400: сурам форматы туура эмес. Текшериңиз: MVP_ID_FIELD, MVP_API_METHOD, JSON/query формасы, MVP_EXTRA_PARAMS_JSON (game/region). Так себеби response.body ичинде.";
  if (status === 401) return "401: ачкыч жок же туура эмес. MVP_API_KEY, MVP_AUTH_HEADER, MVP_AUTH_SCHEME текшериңиз.";
  if (status === 403) return "403: ачкычтын уруксаты жок же аккаунт/IP чектелген. MVP Shop колдоосуна кайрылыңыз.";
  if (status === 404) return "404: MVP_API_URL туура эмес, же бул ID табылган жок.";
  if (status === 429) return "429: сурам лимити ашты. Бир аз күтүңүз.";
  if (status >= 500) return `${status}: MVP Shop серверинин өзүндөгү ката. Кийинчерээк аракет кылыңыз.`;
  return `${status}: күтүлбөгөн статус.`;
}

function buildMvpRequest(playerId) {
  const missing = missingSettings(["MVP_API_URL", "MVP_API_KEY"]);
  if (missing.length) {
    throw mvpError("MVP Shop API settings are incomplete", 503, { missing });
  }
  const rawUrl = process.env.MVP_API_URL;
  let endpoint;
  try {
    endpoint = new URL(rawUrl);
  } catch {
    throw mvpError("MVP_API_URL must be an absolute URL");
  }
  if (process.env.NODE_ENV === "production" && endpoint.protocol !== "https:") {
    throw mvpError("MVP_API_URL must use HTTPS in production");
  }

  const method = (process.env.MVP_API_METHOD || "POST").toUpperCase();
  if (!["GET", "POST"].includes(method)) {
    throw mvpError("MVP_API_METHOD must be GET or POST");
  }
  const authHeader = process.env.MVP_AUTH_HEADER || "Authorization";
  const authScheme = process.env.MVP_AUTH_SCHEME ?? "Bearer"; // бош = схемасыз
  const idField = process.env.MVP_ID_FIELD || "playerId";
  const extra = mvpEnvJson("MVP_EXTRA_PARAMS_JSON"); // мис. game же region (документация боюнча)

  const headers = {
    Accept: "application/json",
    [authHeader]: authScheme
      ? `${authScheme} ${process.env.MVP_API_KEY}`
      : process.env.MVP_API_KEY
  };

  // MVP_API_URL ичинде {id} болсо, ID жолго коюлат (мис. https://host/check/{id})
  const idInPath = rawUrl.includes("{id}");
  let url = idInPath
    ? new URL(rawUrl.replace("{id}", encodeURIComponent(playerId)))
    : new URL(endpoint);
  const init = { method, headers, signal: AbortSignal.timeout(10000) };
  let bodyKeys = [];

  if (method === "GET") {
    if (!idInPath) url.searchParams.set(idField, playerId);
    for (const [key, value] of Object.entries(extra)) {
      url.searchParams.set(key, String(value));
    }
  } else {
    const body = { ...(idInPath ? {} : { [idField]: playerId }), ...extra };
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
    bodyKeys = Object.keys(body);
  }

  return {
    url,
    init,
    summary: {
      method,
      url: url.origin + url.pathname,
      queryKeys: [...url.searchParams.keys()],
      bodyKeys,
      authHeader,
      authScheme: authScheme || "(схемасыз)",
      idField: idInPath ? "(URL жолунда {id})" : idField
    }
  };
}

async function lookupPlayer(playerId) {
  const { url, init, summary } = buildMvpRequest(playerId);
  const response = await fetch(url, init);
  // MVP_NOT_FOUND_STATUS (мис. "404") берилсе, ошол статус "оюнчу табылган жок" дегенди түшүндүрөт
  const notFoundStatuses = (process.env.MVP_NOT_FOUND_STATUS || "")
    .split(",").map(v => Number(v.trim())).filter(Boolean);
  if (!response.ok && notFoundStatuses.includes(response.status)) return null;
  if (!response.ok) {
    let snippet = "";
    try { snippet = (await response.text()).slice(0, 300); } catch { /* ignore */ }
    snippet = snippet.split(process.env.MVP_API_KEY).join("[REDACTED]");
    console.error("MVP Shop API HTTP", response.status, summary.method,
      summary.url, "query:", summary.queryKeys.join(","),
      "body:", summary.bodyKeys.join(","), "->", snippet);
    throw mvpError("MVP Shop API returned an unsuccessful response", 502,
      { providerStatus: response.status });
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw mvpError("MVP Shop API returned invalid JSON", 502);
  }

  // 1) Жооптун формасы env аркылуу көрсөтүлсө (документация боюнча)
  const nicknamePath = process.env.MVP_NICKNAME_PATH;
  if (nicknamePath) {
    const nickname = getByPath(result, nicknamePath);
    if (typeof nickname !== "string" || !nickname.trim()) {
      console.warn("MVP жообунда никнейм табылган жок. Жогорку деңгээл ачкычтары:",
        result && typeof result === "object" ? Object.keys(result).join(",") : typeof result);
      return null;
    }
    const regionPath = process.env.MVP_REGION_PATH;
    const region = regionPath ? getByPath(result, regionPath) : null;
    return { id: playerId, nickname: nickname.trim(), region: region ? String(region) : null };
  }

  // 2) Мурунку код колдонгон формат: {valid:true, player:{id,name,region}}
  if (result?.valid !== true) return null;
  const player = result.player;
  if (
    !player ||
    String(player.id) !== playerId ||
    typeof player.name !== "string" ||
    !player.name.trim()
  ) {
    throw mvpError("MVP Shop API returned an invalid player record", 502);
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
      ok: true,
      shopName: "NURS DANAT KG",
      finikConfigured: finikConfigMissing().length === 0,
      mvpConfigured: missingSettings(["MVP_API_URL", "MVP_API_KEY"]).length === 0,
      aiConfigured: Boolean(process.env.GROQ_API_KEY),
      storageReady: Boolean(pool) || memoryStorageAllowed,
      packages: Object.values(getPackages())
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

/* ---------- NURS AI (Groq) ---------- */
const GROQ_BASE = "https://api.groq.com/openai/v1";
const GROQ_DEFAULT_MODEL = "llama-3.3-70b-versatile";
const GROQ_SKIP = /whisper|tts|guard|orpheus|playai|safeguard|embed/i; // чат эмес моделдер
const GROQ_PREFERRED = [
  "llama-3.3-70b-versatile", "llama-3.1-8b-instant", "openai/gpt-oss-120b",
  "openai/gpt-oss-20b", "meta-llama/llama-4-scout-17b-16e-instruct", "qwen/qwen3-32b"
];
let groqModelCache = null; // автоматтык тандалган иштеген модель

async function listGroqModels() {
  try {
    const r = await fetch(`${GROQ_BASE}/models`, {
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) return [];
    const d = await r.json().catch(() => null);
    return Array.isArray(d?.data) ? d.data.map(m => m.id).filter(Boolean) : [];
  } catch { return []; }
}

// Тандоо ТОЛУК Groq кайтарган (ачкычыңызга жеткиликтүү) тизмеден гана жүрөт
function pickGroqModel(ids, exclude) {
  const usable = ids.filter(id => !GROQ_SKIP.test(id) && id !== exclude);
  return GROQ_PREFERRED.find(id => usable.includes(id)) || usable[0] || null;
}

async function groqComplete(messages, { maxTokens = 700 } = {}) {
  const call = async model => {
    const upstream = await fetch(`${GROQ_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ model, messages, temperature: 0.5, max_tokens: maxTokens }),
      signal: AbortSignal.timeout(25000)
    });
    const result = await upstream.json().catch(() => ({}));
    return { upstream, result, model };
  };
  const model = groqModelCache || process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL;
  let out = await call(model);
  // Модель жок/жеткиликсиз болсо: жеткиликтүү тизмеден тандап, бир жолу кайталайт
  if ([400, 404].includes(out.upstream.status) && /model/i.test(out.result?.error?.message || "")) {
    const alt = pickGroqModel(await listGroqModels(), model);
    if (alt) {
      const retry = await call(alt);
      if (retry.upstream.ok) {
        groqModelCache = alt;
        console.warn(`GROQ_MODEL "${model}" жеткиликсиз, "${alt}" колдонулууда. Render'де GROQ_MODEL=${alt} коюңуз.`);
      }
      out = retry;
    }
  }
  return out;
}

function buildAiSystemPrompt() {
  const catalog = Object.values(getPackages())
    .map(p => `- ${p.label}: ${p.amount} ${p.currency}`)
    .join("\n");
  const finik = finikConfigMissing().length === 0
    ? "Finik онлайн төлөмү азыр жеткиликтүү."
    : "Finik онлайн төлөмү азырынча жөндөлө элек, ошондуктан төлөм башка жол менен администратор аркылуу чечилет.";
  return `Сен NURS DANAT KG онлайн дүкөнүнүн ✦ NURS AI жардамчысысың. Негизинен кыргызча жооп бер; колдонуучу орусча жазса, орусча түшүнүп, орусча жооп берсең болот. Жоопторуң достук, кыска жана так болсун. Мурунку билдирүүлөрдү эске ал.
Темалар: Free Fire оюну, алмаздар, ваучерлер, LVL прокачка, заказ берүү, ID текшерүү, Finik төлөмү.
Дүкөндүн АКТУАЛДУУ каталогу (баасы сом):
${catalog}
${finik}
Заказ кадамдары: 1) пакет танда; 2) Free Fire оюн ID'ни (5–15 сан) киргиз; 3) «ID текшерүү» бас, MVP Shop API оюнчунун чыныгы никнейми менен регионун көрсөтөт; 4) ID текшерилгенден кийин гана «Заказ түзүү» ачылат; 5) төлөм жеткиликтүү болсо Finik аркылуу төлөйт; 6) төлөм webhook аркылуу ырасталгандан кийин администратор заказды бекитет.
ID текшерүү көйгөйү болсо: ID'де гана сандар болушун, 5–15 белги экенин текшерүүнү, кайра аракет кылууну, өтпөсө администраторго жазууну айт.
Эрежелер: каталогдо жок товарды же баасын өзүңдөн чыгарба. Төлөм төлөндү же заказ бекитилди деп өзүң ырастаба, заказдын абалын сайттан/администратордон текшерүүнү айт. Оюнчунун никнейминин чыныгысын ойлоп чыгарба. Сырсөз, SMS код, API ачкыч же банк картасынын толук маалыматын эч качан сураба. Дүкөнгө жана Free Fire'ге байланышпаган суроолорго сылык кыска жооп бер.`;
}

app.post("/api/ai/chat", limitAi, async (req, res) => {
  try {
    if (!process.env.GROQ_API_KEY) {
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

    const { upstream, result } = await groqComplete([
      { role: "system", content: buildAiSystemPrompt() },
      ...history
    ]);
    if (!upstream.ok) {
      console.error("Groq API error:", upstream.status, result?.error?.message || "Unknown error");
      return res.status(502).json({
        error: "Groq AI provider returned an error",
        providerStatus: upstream.status,
        providerMessage: String(result?.error?.message || "").slice(0, 160)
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

/* Админ: Groq диагностикасы (ачкыч көрсөтүлбөйт) */
app.post("/api/admin/ai-check", limitAdmin, adminOnly, async (_req, res) => {
  if (!process.env.GROQ_API_KEY) {
    return res.status(503).json({ error: "NURS AI is not configured. Add GROQ_API_KEY in Render Environment." });
  }
  try {
    const out = await groqComplete([{ role: "user", content: "ping" }], { maxTokens: 5 });
    const models = await listGroqModels();
    const message = String(out.result?.error?.message || "")
      .split(process.env.GROQ_API_KEY).join("[REDACTED]").slice(0, 300);
    return res.json({
      ok: out.upstream.ok,
      status: out.upstream.status,
      message: message || null,
      configuredModel: process.env.GROQ_MODEL || `(демейки ${GROQ_DEFAULT_MODEL})`,
      usedModel: out.model,
      autoSelectedModel: groqModelCache,
      availableModels: models.slice(0, 40)
    });
  } catch (error) {
    return res.status(502).json({ error: "Groq request failed", detail: error.name });
  }
});

app.post("/api/player/validate", limitPublic, async (req, res) => {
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
    if (!error.status) console.error("Player lookup failed:", error);
    return res.status(error.status || 502).json({
      error: error.status ? error.message : "MVP Shop API request failed",
      ...(error.missing ? { missing: error.missing } : {})
      ,...(error.providerStatus ? { providerStatus: error.providerStatus } : {})
    });
  }
});

app.post("/api/orders", limitWrite, requireStorage, async (req, res) => {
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
    if (!error.status) console.error("Player lookup failed:", error);
    return res.status(error.status || 502).json({
      error: error.status ? error.message : "MVP Shop API request failed",
      ...(error.missing ? { missing: error.missing } : {})
      ,...(error.providerStatus ? { providerStatus: error.providerStatus } : {})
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
    const { paymentUrl, finikPaymentId, ...publicOrder } = order;
    return res.status(201).json({ order: publicOrder });
  } catch (error) {
    console.error("Could not save order:", error);
    return res.status(500).json({ error: "Could not save order" });
  }
});

app.get("/api/orders/:id", limitPublic, requireStorage, async (req, res) => {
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

// Finik Web SDK: POST /v1/payment. Жеке ачкыч Render Environment'те гана.
app.post("/api/payments/finik/create", limitWrite, requireStorage, async (req, res) => {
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

    // Ийгиликтүү эмес статустарга (failed ж.б.) 200 кайтарабыз:
    // Finik кайра-кайра жөнөтпөш үчүн. Заказ абалы өзгөрбөйт.
    if (String(payload.status || "").toLowerCase() !== "succeeded") {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const paymentId = String(payload.fields?.paymentId || "");
    const paidAmount = Number(
      payload.amount ?? payload.fields?.amount
    );
    if (!paymentId || !Number.isFinite(paidAmount)) {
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
  limitAdmin,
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
  limitAdmin,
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

/* Админ: MVP Shop жообун көрүү (400 себебин табуу үчүн). Ачкыч жашырылат. */
app.post("/api/admin/mvp-debug", limitAdmin, adminOnly, async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
  if (!/^\d{5,15}$/.test(playerId)) {
    return res.status(400).json({ error: "playerId must contain 5 to 15 digits" });
  }
  let built;
  try {
    built = buildMvpRequest(playerId);
  } catch (error) {
    return res.status(error.status || 500).json({
      error: error.message,
      ...(error.missing ? { missing: error.missing } : {})
    });
  }
  try {
    const upstream = await fetch(built.url, built.init);
    let text = await upstream.text();
    text = text.split(process.env.MVP_API_KEY).join("[REDACTED]").slice(0, 1000);
    return res.json({
      request: built.summary,
      reason: mvpReason(upstream.status),
      response: {
        status: upstream.status,
        contentType: upstream.headers.get("content-type"),
        body: text
      }
    });
  } catch (error) {
    return res.status(502).json({ error: "MVP Shop API request failed", detail: error.name });
  }
});

// Белгисиз маршруттар жана күтүлбөгөн каталар үчүн JSON жооптору.
app.use((req, res) => {
  res.status(404).json({ error: "API route not found", path: req.path });
});
app.use((error, _req, res, _next) => {
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON body" });
  }
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body too large" });
  }
  console.error("Request error:", error?.message);
  return res.status(500).json({ error: "Internal server error" });
});

export { app };

export async function start() {
  await initializeDatabase();
  const server = app.listen(PORT, () => {
    console.log(`NURS DANAT KG API listening on ${PORT}`);
  });
  await attachCalls(server, { pool: pool, origins: allowedOrigins }).catch(e => console.error("Чалуу иштебей калды:", e.message));
  return server;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  await start();
}
