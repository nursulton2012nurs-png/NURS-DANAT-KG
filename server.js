import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import rateLimit from "express-rate-limit";
import { Signer } from "@mancho.devs/authorizer";
import pg from "pg";
import { Server } from "socket.io";

dotenv.config();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet());

const allowedOrigins = (process.env.ALLOWED_ORIGINS ||
  "https://rozaisaeva17071994-collab.github.io")
  .split(",").map(x => x.trim().replace(/\/$/, "")).filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    const normalized = origin?.replace(/\/$/, "");
    callback(null, !origin || allowedOrigins.includes(normalized));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "Signature", "X-Api-Timestamp"],
  optionsSuccessStatus: 204
}));
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
export const orders = new Map();
const { Pool } = pg;
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined })
  : null;
const memoryStorageAllowed = process.env.NODE_ENV !== "production";

const chatLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

async function initializeDatabase() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shop_orders (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      finik_payment_id TEXT UNIQUE,
      finik_transaction_id TEXT UNIQUE
    )
  `);
}

function requireStorage(_req, res, next) {
  if (pool || memoryStorageAllowed) return next();
  return res.status(503).json({ error: "PostgreSQL is not configured; order storage is unavailable" });
}

async function getOrder(id) {
  if (!pool) return orders.get(id) || null;
  const { rows } = await pool.query("SELECT data FROM shop_orders WHERE id = $1", [id]);
  return rows[0]?.data || null;
}

async function saveOrder(order) {
  if (!pool) {
    orders.set(order.id, order);
    return order;
  }
  await pool.query(
    `INSERT INTO shop_orders (id, data, created_at, finik_payment_id, finik_transaction_id)
     VALUES ($1, $2::jsonb, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data,
       finik_payment_id = EXCLUDED.finik_payment_id,
       finik_transaction_id = EXCLUDED.finik_transaction_id`,
    [order.id, JSON.stringify(order), order.createdAt, order.finikPaymentId, order.finikTransactionId || null]
  );
  return order;
}

async function listOrders() {
  if (!pool) return [...orders.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const { rows } = await pool.query("SELECT data FROM shop_orders ORDER BY created_at DESC");
  return rows.map(row => row.data);
}

async function markOrderPaid(paymentId, transactionId, amount) {
  if (!pool) {
    const order = [...orders.values()].find(item => item.finikPaymentId === paymentId);
    if (!order) return { result: "not_found" };
    if (order.finikTransactionId === transactionId &&
        ["paid", "approved", "delivered"].includes(order.status)) return { result: "duplicate" };
    if (order.status !== "payment_created" || Number(order.amount) !== amount) return { result: "mismatch" };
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
      "SELECT data FROM shop_orders WHERE finik_payment_id = $1 FOR UPDATE", [paymentId]
    );
    const order = rows[0]?.data;
    if (!order) {
      await client.query("ROLLBACK");
      return { result: "not_found" };
    }
    if (order.finikTransactionId === transactionId &&
        ["paid", "approved", "delivered"].includes(order.status)) {
      await client.query("ROLLBACK");
      return { result: "duplicate" };
    }
    if (order.status !== "payment_created" || Number(order.amount) !== amount) {
      await client.query("ROLLBACK");
      return { result: "mismatch" };
    }
    order.status = "paid";
    order.paidAt = new Date().toISOString();
    order.finikTransactionId = transactionId;
    await client.query(
      "UPDATE shop_orders SET data = $2::jsonb, finik_transaction_id = $3 WHERE id = $1",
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
     RETURNING data`, [id]
  );
  return rows[0]?.data || null;
}

async function reviewOrder(id, decision) {
  if (!pool) {
    const order = orders.get(id);
    if (!order) return { result: "not_found" };
    if (decision === "approve" && order.status !== "paid") return { result: "not_paid" };
    if (decision === "reject" &&
        ["payment_creating", "payment_created", "paid", "approved", "delivered"].includes(order.status)) {
      return { result: "payment_active" };
    }
    order.status = decision === "approve" ? "approved" : "rejected";
    order.reviewedAt = new Date().toISOString();
    return { result: "updated", order };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT data FROM shop_orders WHERE id = $1 FOR UPDATE", [id]);
    const order = rows[0]?.data;
    if (!order) {
      await client.query("ROLLBACK");
      return { result: "not_found" };
    }
    if (decision === "approve" && order.status !== "paid") {
      await client.query("ROLLBACK");
      return { result: "not_paid" };
    }
    if (decision === "reject" &&
        ["payment_creating", "payment_created", "paid", "approved", "delivered"].includes(order.status)) {
      await client.query("ROLLBACK");
      return { result: "payment_active" };
    }
    order.status = decision === "approve" ? "approved" : "rejected";
    order.reviewedAt = new Date().toISOString();
    await client.query("UPDATE shop_orders SET data = $2::jsonb WHERE id = $1", [id, JSON.stringify(order)]);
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
  if (!ADMIN_TOKEN || !token) return res.status(401).json({ error: "Unauthorized" });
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
      if (!item || typeof item !== "object" || !item.label ||
          !Number.isFinite(Number(item.amount)) || Number(item.amount) <= 0) {
        throw new Error(`Invalid package configuration for ${id}`);
      }
      return [id, {
        id, label: String(item.label), amount: Number(item.amount),
        currency: String(item.currency || "сом")
      }];
    }));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("PACKAGES_JSON must contain valid JSON");
    throw error;
  }
}

function missingSettings(names) {
  return names.filter(key => !process.env[key]);
}

function finikConfigMissing() {
  return missingSettings([
    "FINIK_API_KEY", "FINIK_PRIVATE_PEM", "FINIK_ACCOUNT_ID",
    "FINIK_QR_NAME", "FINIK_PUBLIC_KEY", "PUBLIC_SERVER_URL", "SHOP_SUCCESS_URL"
  ]);
}

async function lookupPlayer(playerId) {
  const fail = (message, status = 502) => Object.assign(new Error(message), { status });
  const key = (process.env.VOLSEVER_API_KEY || process.env.VOLSEVER_KEY || "").trim();
  if (!key) throw fail("Render'де VOLSEVER_API_KEY жок", 503);
  const get = url => fetch(url, { headers: { "X-API-KEY": key }, signal: AbortSignal.timeout(10000) });
  let url = process.env.VOLSEVER_URL;
  if (!url) {
    // RU аймагынын так дарегин Volsever'дин тизмесинен издейбиз
    const list = await get("https://gate.volsever.com/proxy/list-game").then(r => r.text()).catch(() => "");
    const slug = list.match(/free-fire-(?:ru|russia)(?:-region)?(?![a-z])/i)?.[0] || "free-fire-ru";
    url = "https://gate.volsever.com/proxy/api/game/" + slug;
  }
  const response = await get(`${url}?id=${encodeURIComponent(playerId)}`);
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.data?.username) {
    console.error("Volsever:", response.status, result?.message);
    if (/not found/i.test(result?.message || "")) return null;
    throw fail(`Volsever катасы (${response.status})`);
  }
  return { id: playerId, nickname: String(result.data.username), region: result.data.region || null };
}

app.get("/", (_req, res) => res.json({ service: "NURS SHOP API", status: "running" }));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/config", (_req, res) => {
  try {
    res.json({
      shopName: process.env.SHOP_NAME || "NURS SHOP",
      finikConfigured: finikConfigMissing().length === 0,
      aiConfigured: Boolean(process.env.GROQ_API_KEY),
      packages: Object.values(getPackages())
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== Акаунт жарыялары =====
let accReady; const accMem = new Map();
const accDb = () => pool && (accReady ||= pool.query("CREATE TABLE IF NOT EXISTS accounts (id text PRIMARY KEY, data jsonb NOT NULL, approved boolean NOT NULL DEFAULT false, created timestamptz NOT NULL DEFAULT now())"));
const accLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 5, message: { error: "10 мүнөттөн кийин кайра жибериңиз" } });
app.get("/api/accounts", async (req, res, next) => {
  try {
    await accDb();
    const rows = pool
      ? (await pool.query("SELECT id, data FROM accounts ORDER BY created DESC LIMIT 30")).rows
      : [...accMem.values()].reverse().slice(0, 30);
    res.json({ items: rows.map(x => ({ id: x.id, ...x.data })) });
  } catch (e) { next(e); }
});
app.post("/api/accounts", accLimiter, async (req, res, next) => {
  try {
    const { image, price, phone, text } = req.body || {};
    const walletKeyForListing = wRead(req);
    const seller = walletKeyForListing ? await wGet(walletKeyForListing) : null;
    const data = { image, price: Number(price), phone: String(phone || "").trim(), text: String(text || "").trim(),
      sellerKey: seller?.key || null, sellerName: seller?.name || null };
    if (typeof image !== "string" || image.length > 400000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image)) return res.status(400).json({ error: "Сүрөт тандаңыз" });
    if (!(data.price > 0 && data.price < 1e7) || !/^\+?[0-9 ]{9,16}$/.test(data.phone) || data.text.length < 5 || data.text.length > 600) return res.status(400).json({ error: "Баасын, номерди жана сүрөттөмөнү туура жазыңыз" });
    const id = crypto.randomUUID();
    await accDb();
    if (pool) await pool.query("INSERT INTO accounts (id, data, approved) VALUES ($1, $2, true)", [id, data]);
    else if (accMem.size < 100) accMem.set(id, { id, data });
    else return res.status(503).json({ error: "Орун жок" });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Өчүрүү коду: Render'деги DELETE_CODE, болбосо демейки коддун SHA-256 изи
const codeHash = v => crypto.createHash("sha256").update(String(v)).digest();
const deleteHash = process.env.DELETE_CODE ? codeHash(process.env.DELETE_CODE) : Buffer.from("24a0ef7c8b8d88348f3a022beae2ee140e0e26b4b9411c0a4bc7c9ef452e93e6", "hex");
const deleteLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, skipSuccessfulRequests: true, message: { error: "Өтө көп аракет, 15 мүнөт күтүңүз" } });
app.post("/api/accounts/:id/delete", deleteLimiter, async (req, res, next) => {
  try {
    if (!crypto.timingSafeEqual(codeHash(req.body?.code || ""), deleteHash)) return res.status(403).json({ error: "Код туура эмес" });
    await accDb();
    if (pool) await pool.query("DELETE FROM accounts WHERE id = $1", [req.params.id]);
    else accMem.delete(req.params.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ===== Finik QR менен кол менен төлөм: чек → админ ырастайт =====
let manReady; const manMem = new Map();
const manDb = () => pool && (manReady ||= pool.query("CREATE TABLE IF NOT EXISTS manual_orders (id text PRIMARY KEY, data jsonb NOT NULL, status text NOT NULL DEFAULT 'waiting', created timestamptz NOT NULL DEFAULT now())"));
const manLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 6, message: { error: "Бир аздан кийин жибериңиз" } });
app.post("/api/manual", manLimiter, async (req, res, next) => {
  try {
    const b = req.body || {}, data = { playerId: String(b.playerId || ""), nickname: String(b.nickname || "").slice(0, 60), pack: String(b.pack || "").slice(0, 200), receipt: b.receipt };
    if (!/^\d{5,15}$/.test(data.playerId) || !data.pack || typeof data.receipt !== "string" || data.receipt.length > 700000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data.receipt)) return res.status(400).json({ error: "Чектин сүрөтүн тандаңыз" });
    const id = crypto.randomUUID();
    await manDb();
    if (pool) await pool.query("INSERT INTO manual_orders (id, data) VALUES ($1, $2)", [id, data]);
    else manMem.set(id, { id, data, status: "waiting" });
    res.json({ id });
  } catch (e) { next(e); }
});
// ===== Эмиян: логин-пароль, баланс, Finik менен толуктоо =====
const walletKey = process.env.WALLET_SECRET || process.env.CALL_SECRET || crypto.randomBytes(32).toString("hex");
const wSign = v => crypto.createHmac("sha256", walletKey).update(v).digest("base64url");
const wToken = u => { const p = Buffer.from(JSON.stringify([u, Date.now() + 30 * 864e5])).toString("base64url"); return `${p}.${wSign(p)}`; };
function wRead(req) {
  const [p, sg] = (req.headers.authorization?.replace(/^Bearer\s+/i, "") || "").split(".");
  if (!p || !sg || sg.length !== wSign(p).length || !crypto.timingSafeEqual(Buffer.from(sg), Buffer.from(wSign(p)))) return null;
  const [u, exp] = JSON.parse(Buffer.from(p, "base64url"));
  return exp > Date.now() ? u : null;
}
let wReady; const wMem = new Map();
const wDb = () => pool && (wReady ||= pool.query("CREATE TABLE IF NOT EXISTS wallet_users (key text PRIMARY KEY, name text NOT NULL, salt text NOT NULL, hash text NOT NULL, balance integer NOT NULL DEFAULT 0)").then(() => pool.query("ALTER TABLE wallet_users ADD COLUMN IF NOT EXISTS promo boolean NOT NULL DEFAULT false")));
const wGet = async k => { await wDb(); return pool ? (await pool.query("SELECT * FROM wallet_users WHERE key = $1", [k])).rows[0] : wMem.get(k); };
const wScrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, (e, d) => e ? no(e) : ok(d)));
const wLimiter = rateLimit({ windowMs: 60000, limit: 10, message: { error: "1 мүнөт күтүңүз" } });
async function wAuth(req, res, next) {
  try { const k = wRead(req); const u = k && await wGet(k); if (!u) return res.status(401).json({ error: "Кайра кириңиз" }); req.wallet = u; next(); } catch (e) { next(e); }
}
for (const mode of ["register", "login"]) app.post("/api/auth/" + mode, wLimiter, async (req, res, next) => {
  try {
    const name = String(req.body?.login || "").trim(), pw = String(req.body?.password || ""), key = name.toLowerCase();
    if (!/^[\p{L}\p{N}_.@+-]{3,40}$/u.test(name) || pw.length < 6 || pw.length > 72) return res.status(400).json({ error: "Логин же почта 3–40 белги, пароль кеминде 6" });
    let u = await wGet(key);
    if (mode === "register") {
      if (u) return res.status(409).json({ error: "Бул логин бош эмес" });
      const salt = crypto.randomBytes(16).toString("hex");
      u = { key, name, salt, hash: (await wScrypt(pw, salt)).toString("hex"), balance: 0 };
      if (pool) await pool.query("INSERT INTO wallet_users (key, name, salt, hash) VALUES ($1, $2, $3, $4)", [key, name, u.salt, u.hash]); else wMem.set(key, u);
    } else if (!u || !crypto.timingSafeEqual(await wScrypt(pw, u.salt), Buffer.from(u.hash, "hex"))) return res.status(401).json({ error: "Логин же пароль туура эмес" });
    res.json({ token: wToken(u.key), name: u.name, balance: u.balance });
  } catch (e) { next(e); }
});
app.post("/api/admin/credit", adminOnly, async (req, res, next) => {
  try {
    const key = String(req.body?.login || "").trim().toLowerCase(), amount = Math.round(Number(req.body?.amount));
    if (!(Math.abs(amount) <= 1e7) || !amount) return res.status(400).json({ error: "Сумма туура эмес" });
    const u = await wGet(key);
    if (!u) return res.status(404).json({ error: "Мындай колдонуучу жок (адегенде катталсын)" });
    if (pool) await pool.query("UPDATE wallet_users SET balance = balance + $2 WHERE key = $1", [key, amount]); else u.balance += amount;
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Промокод Render'деги PROMO_CODE жана PROMO_AMOUNT аркылуу коюлат (коддо жазылбайт)
app.post("/api/promo", wAuth, rateLimit({ windowMs: 600000, limit: 5 }), async (req, res, next) => {
  try {
    const code = String(req.body?.code || "").trim(), amount = Math.round(Number(process.env.PROMO_AMOUNT));
    const a = crypto.createHash("sha256").update(code).digest(), b = crypto.createHash("sha256").update(process.env.PROMO_CODE || "\u0000").digest();
    if (!process.env.PROMO_CODE || !(amount > 0) || !crypto.timingSafeEqual(a, b)) return res.status(400).json({ error: "Промокод туура эмес" });
    const u = req.wallet;
    if (pool) { const r = await pool.query("UPDATE wallet_users SET balance = balance + $2, promo = true WHERE key = $1 AND NOT promo RETURNING balance", [u.key, amount]); if (!r.rows[0]) return res.status(409).json({ error: "Промокод колдонулган" }); }
    else { if (u.promo) return res.status(409).json({ error: "Промокод колдонулган" }); u.promo = true; u.balance += amount; }
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get("/api/me", wAuth, (req, res) => res.json({ name: req.wallet.name, balance: req.wallet.balance }));

// ===== Жеке чат жана гарант: катышуучуларга ачык билдирүү =====
const GUARANT_ADMIN_TOKEN = process.env.GUARANT_ADMIN_TOKEN || "";
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};
function guarantOnly(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  if (!GUARANT_ADMIN_TOKEN || !safeEqual(token, GUARANT_ADMIN_TOKEN))
    return res.status(401).json({ error: "Гарант токени туура эмес" });
  next();
}
let dmReady;
const dmDb = () => pool && (dmReady ||= (async () => {
  await pool.query(`CREATE TABLE IF NOT EXISTS market_chats (
    id text PRIMARY KEY, listing_id text NOT NULL, buyer_key text NOT NULL,
    seller_key text NOT NULL, buyer_name text NOT NULL, seller_name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(listing_id,buyer_key))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS market_messages (
    id bigserial PRIMARY KEY, chat_id text NOT NULL REFERENCES market_chats(id) ON DELETE CASCADE,
    sender_key text NOT NULL, sender_name text NOT NULL, sender_role text NOT NULL,
    body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query("CREATE INDEX IF NOT EXISTS market_messages_chat_idx ON market_messages(chat_id,id)");
})());
const dmMemChats = new Map(), dmMemMessages = new Map();
const chatMember = (c, key) => c && (c.buyer_key === key || c.seller_key === key);
async function getDmChat(id) {
  await dmDb();
  return pool ? (await pool.query("SELECT * FROM market_chats WHERE id=$1", [id])).rows[0] : dmMemChats.get(id);
}
app.post("/api/market/chats", wAuth, chatLimiter, async (req,res,next) => {
 try {
  const listingId=String(req.body?.listingId||"");
  await accDb(); await dmDb();
  const listing=pool ? (await pool.query("SELECT data FROM accounts WHERE id=$1 AND approved=true",[listingId])).rows[0]?.data : accMem.get(listingId)?.data;
  if(!listing?.sellerKey) return res.status(409).json({error:"Бул эски жарыяда сатуучунун сайт аккаунту жок. Сатуучу жаңы жарыя түзүшү керек."});
  if(listing.sellerKey===req.wallet.key) return res.status(400).json({error:"Өз жарыяңызга чат ачылбайт"});
  let chat;
  if(pool) {
   const id=crypto.randomUUID();
   const r=await pool.query(`INSERT INTO market_chats(id,listing_id,buyer_key,seller_key,buyer_name,seller_name)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(listing_id,buyer_key) DO UPDATE SET updated_at=now() RETURNING *`,
    [id,listingId,req.wallet.key,listing.sellerKey,req.wallet.name,listing.sellerName||"Сатуучу"]);
   chat=r.rows[0];
  } else {
   chat=[...dmMemChats.values()].find(c=>c.listing_id===listingId&&c.buyer_key===req.wallet.key);
   if(!chat){chat={id:crypto.randomUUID(),listing_id:listingId,buyer_key:req.wallet.key,seller_key:listing.sellerKey,buyer_name:req.wallet.name,seller_name:listing.sellerName||"Сатуучу"};dmMemChats.set(chat.id,chat);}
  }
  res.json({chat:{id:chat.id,listingId:chat.listing_id,buyerName:chat.buyer_name,sellerName:chat.seller_name}});
 } catch(e){next(e);}
});
app.get("/api/market/chats", wAuth, async(req,res,next)=>{
 try {
  await dmDb();
  const rows=pool?(await pool.query("SELECT * FROM market_chats WHERE buyer_key=$1 OR seller_key=$1 ORDER BY updated_at DESC",[req.wallet.key])).rows:[...dmMemChats.values()].filter(c=>chatMember(c,req.wallet.key));
  res.json({items:rows.map(c=>({id:c.id,listingId:c.listing_id,buyerName:c.buyer_name,sellerName:c.seller_name,role:c.buyer_key===req.wallet.key?"buyer":"seller"}))});
 }catch(e){next(e);}
});
app.get("/api/market/chats/:id/messages", wAuth, async(req,res,next)=>{
 try {
  const c=await getDmChat(req.params.id); if(!chatMember(c,req.wallet.key)) return res.status(403).json({error:"Бул чат сизге тиешелүү эмес"});
  await dmDb();
  const rows=pool?(await pool.query("SELECT sender_name,sender_role,body,created_at FROM market_messages WHERE chat_id=$1 ORDER BY id ASC LIMIT 300",[c.id])).rows:(dmMemMessages.get(c.id)||[]);
  res.json({items:rows});
 }catch(e){next(e);}
});
app.post("/api/market/chats/:id/messages", wAuth, chatLimiter, async(req,res,next)=>{
 try {
  const c=await getDmChat(req.params.id); if(!chatMember(c,req.wallet.key)) return res.status(403).json({error:"Бул чат сизге тиешелүү эмес"});
  const body=String(req.body?.body||"").trim().slice(0,2000); if(!body) return res.status(400).json({error:"Билдирүү бош"});
  const row={sender_name:req.wallet.name,sender_role:c.buyer_key===req.wallet.key?"buyer":"seller",body,created_at:new Date().toISOString()};
  await dmDb();
  if(pool){await pool.query("INSERT INTO market_messages(chat_id,sender_key,sender_name,sender_role,body) VALUES($1,$2,$3,$4,$5)",[c.id,req.wallet.key,row.sender_name,row.sender_role,body]);await pool.query("UPDATE market_chats SET updated_at=now() WHERE id=$1",[c.id]);}
  else {const a=dmMemMessages.get(c.id)||[];a.push(row);dmMemMessages.set(c.id,a);c.updated_at=row.created_at;}
  res.json({ok:true});
 }catch(e){next(e);}
});
app.get("/api/admin/guarant/chats", guarantOnly, async(_req,res,next)=>{
 try {await dmDb();const rows=pool?(await pool.query("SELECT * FROM market_chats ORDER BY updated_at DESC LIMIT 200")).rows:[...dmMemChats.values()];res.json({items:rows.map(c=>({id:c.id,listingId:c.listing_id,buyerName:c.buyer_name,sellerName:c.seller_name}))});}
 catch(e){next(e);}
});
app.get("/api/admin/guarant/chats/:id/messages", guarantOnly, async(req,res,next)=>{
 try {const c=await getDmChat(req.params.id);if(!c)return res.status(404).json({error:"Чат табылган жок"});await dmDb();const rows=pool?(await pool.query("SELECT sender_name,sender_role,body,created_at FROM market_messages WHERE chat_id=$1 ORDER BY id ASC LIMIT 300",[c.id])).rows:(dmMemMessages.get(c.id)||[]);res.json({chat:{id:c.id,buyerName:c.buyer_name,sellerName:c.seller_name},items:rows});}
 catch(e){next(e);}
});
app.post("/api/admin/guarant/chats/:id/messages", guarantOnly, async(req,res,next)=>{
 try {const c=await getDmChat(req.params.id);if(!c)return res.status(404).json({error:"Чат табылган жок"});const body=String(req.body?.body||"").trim().slice(0,2000);if(!body)return res.status(400).json({error:"Билдирүү бош"});const row={sender_name:"NURS GARANT",sender_role:"guarant",body,created_at:new Date().toISOString()};await dmDb();if(pool){await pool.query("INSERT INTO market_messages(chat_id,sender_key,sender_name,sender_role,body) VALUES($1,'GUARANT_ADMIN','NURS GARANT','guarant',$2)",[c.id,body]);await pool.query("UPDATE market_chats SET updated_at=now() WHERE id=$1",[c.id]);}else{const a=dmMemMessages.get(c.id)||[];a.push(row);dmMemMessages.set(c.id,a);}res.json({ok:true});}
 catch(e){next(e);}
});

app.post("/api/topup", wAuth, rateLimit({ windowMs: 600000, limit: 6 }), async (req, res, next) => {
  try {
    const amount = Math.round(Number(req.body?.amount)), receipt = req.body?.receipt;
    if (!(amount >= 10 && amount <= 100000) || typeof receipt !== "string" || receipt.length > 700000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(receipt)) return res.status(400).json({ error: "Сумманы жана чектин сүрөтүн текшериңиз" });
    const id = crypto.randomUUID(), data = { type: "topup", user: req.wallet.key, amount, playerId: "-", nickname: req.wallet.name, pack: `💰 Толуктоо ${amount} сом`, receipt };
    await manDb();
    if (pool) await pool.query("INSERT INTO manual_orders (id, data) VALUES ($1, $2)", [id, data]); else manMem.set(id, { id, data, status: "waiting" });
    res.json({ id });
  } catch (e) { next(e); }
});
app.get("/api/manual/:id", async (req, res, next) => {
  try {
    await manDb();
    const o = pool ? (await pool.query("SELECT status, data, created FROM manual_orders WHERE id = $1", [req.params.id])).rows[0] : manMem.get(req.params.id);
    res.json({ status: o?.status || "missing", playerId: o?.data?.playerId, nickname: o?.data?.nickname, pack: o?.data?.pack, created: o?.created });
  } catch (e) { next(e); }
});
app.get("/api/admin/manual", adminOnly, async (_req, res, next) => {
  try {
    await manDb();
    const rows = pool ? (await pool.query("SELECT id, data, status FROM manual_orders ORDER BY (status = 'waiting') DESC, created DESC LIMIT 20")).rows : [...manMem.values()].reverse().slice(0, 20);
    res.json({ items: rows.map(x => ({ id: x.id, status: x.status, ...x.data })) });
  } catch (e) { next(e); }
});
app.post("/api/admin/manual/:id", adminOnly, async (req, res, next) => {
  try {
    const status = req.body?.status === "approved" ? "approved" : "rejected";
    await manDb(); await wDb();
    let done;
    if (pool) done = (await pool.query("UPDATE manual_orders SET status = $2 WHERE id = $1 AND status = 'waiting' RETURNING data", [req.params.id, status])).rows[0]?.data;
    else { const o = manMem.get(req.params.id); if (o?.status === "waiting") { o.status = status; done = o.data; } }
    if (done?.type === "topup" && status === "approved") {
      if (pool) await pool.query("UPDATE wallet_users SET balance = balance + $2 WHERE key = $1", [done.user, done.amount]);
      else if (wMem.has(done.user)) wMem.get(done.user).balance += done.amount;
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ===== Отзывдар: ырасталган заказы барлар гана =====
let revReady; const revMem = new Map();
const revDb = () => pool && (revReady ||= pool.query("CREATE TABLE IF NOT EXISTS reviews (id text PRIMARY KEY, data jsonb NOT NULL, created timestamptz NOT NULL DEFAULT now())"));
app.get("/api/reviews", async (_req, res, next) => {
  try {
    await revDb();
    res.json({ items: pool ? (await pool.query("SELECT data FROM reviews ORDER BY created DESC LIMIT 30")).rows.map(r => r.data) : [...revMem.values()].reverse().slice(0, 30) });
  } catch (e) { next(e); }
});
app.post("/api/reviews", rateLimit({ windowMs: 600000, limit: 5 }), async (req, res, next) => {
  try {
    const id = String(req.body?.orderId || ""), text = String(req.body?.text || "").trim().slice(0, 300), stars = Math.min(5, Math.max(1, Math.round(Number(req.body?.stars) || 5)));
    await manDb(); await revDb();
    const o = pool ? (await pool.query("SELECT data, status FROM manual_orders WHERE id = $1", [id])).rows[0] : manMem.get(id);
    if (o?.status !== "approved") return res.status(403).json({ error: "Отзывды ырасталган донаттан кийин гана жазса болот" });
    if (text.length < 3) return res.status(400).json({ error: "Отзыв жазыңыз" });
    const data = { name: o.data.nickname, text, stars };
    if (pool) await pool.query("INSERT INTO reviews (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2", [id, data]); else revMem.set(id, data);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get("/api/battle", (_req, res) => res.json(app.locals.battle?.() || {}));

app.post(["/api/chat", "/api/ai/chat"], chatLimiter, async (req, res) => {
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const language = req.body?.language === "ru" ? "ru" : "ky";
  if (!message) return res.status(400).json({ error: "Message is required" });
  if (message.length > 1200) return res.status(400).json({ error: "Message is too long" });
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: "NURS AI is not configured" });

  // Сайт тарыхты "messages" деп жиберет, акыркысы — азыркы суроо
  const past = req.body?.history ?? (Array.isArray(req.body?.messages) ? req.body.messages.slice(0, -1) : []);
  const history = Array.isArray(past)
    ? past
        .filter(x => x && ["user", "assistant"].includes(x.role) && typeof x.content === "string")
        .slice(-8)
        .map(x => ({ role: x.role, content: x.content.slice(0, 1200) }))
    : [];

  let packages = [];
  try { packages = Object.values(getPackages()); } catch { /* keep chat available with no catalogue */ }
  const system = language === "ru"
    ? `Ты NURS AI, помощник магазина NURS SHOP. Отвечай кратко по-русски. Каталог магазина: ${JSON.stringify(packages)}. Не выдумывай цены и наличие. Если информации нет, предложи уточнить у администратора. Не утверждай, что платёж прошёл или алмазы выданы, без подтверждения сервера. Не запрашивай пароли и секретные ключи.`
    : `Сен NURS AI, NURS SHOP дүкөнүнүн жардамчысысың. Кыргызча кыска жооп бер. Дүкөн каталогу: ${JSON.stringify(packages)}. Бааны же бар-жогун ойлоп таппа. Маалымат жок болсо администратордон тактоону айт. Сервер тастыктабаса төлөм өттү же алмаз берилди дебе. Сырсөз же купуя ачкыч сураба.`;

  try {
    const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        // Эски Llama моделдери 2026-08-16 өчүрүлгөн
        model: (!/^llama-3\.(3-70b-versatile|1-8b-instant)$/.test(process.env.GROQ_MODEL || "") && process.env.GROQ_MODEL) || "openai/gpt-oss-120b",
        temperature: 0.3,
        messages: [{ role: "system", content: system }, ...history, { role: "user", content: message }]
      }),
      signal: AbortSignal.timeout(25000)
    });
    const result = await upstream.json().catch(() => null);
    if (!upstream.ok) {
      console.error("Groq error:", upstream.status, result?.error?.message);
      return res.status(502).json({ error: "AI service is temporarily unavailable" });
    }
    const reply = result?.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      return res.status(502).json({ error: "AI returned an empty response" });
    }
    return res.json({ reply: reply.trim() });
  } catch (error) {
    console.error("Groq connection error:", error.message);
    return res.status(502).json({ error: "Could not connect to AI service" });
  }
});

app.post("/api/player/validate", async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
  if (!/^\d{5,15}$/.test(playerId)) return res.status(400).json({ error: "playerId must contain 5 to 15 digits" });
  try {
    const player = await lookupPlayer(playerId);
    if (!player) return res.json({ valid: false });
    return res.json({ valid: true, nickname: player.nickname, player: { id: player.id, name: player.nickname, region: player.region } });
  } catch (error) {
    return res.status(error.status || 502).json({
      error: error.message, ...(error.missing ? { missing: error.missing } : {})
    });
  }
});

app.post("/api/orders", requireStorage, async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
  const packageId = String(req.body?.packageId || "").trim();
  if (!/^\d{5,15}$/.test(playerId) || !packageId) {
    return res.status(400).json({ error: "A valid playerId and packageId are required" });
  }
  let pkg;
  try { pkg = getPackages()[packageId]; }
  catch (error) { return res.status(503).json({ error: error.message }); }
  if (!pkg) return res.status(400).json({ error: "Unknown packageId or package is not configured" });

  let player;
  try { player = await lookupPlayer(playerId); }
  catch (error) {
    return res.status(error.status || 502).json({
      error: error.message, ...(error.missing ? { missing: error.missing } : {})
    });
  }
  if (!player) return res.status(400).json({ error: "MVP Shop API did not find this player ID" });

  const id = crypto.randomUUID();
  const order = {
    id, playerId, nickname: player.nickname, playerRegion: player.region,
    packageId, packageLabel: pkg.label, amount: pkg.amount, currency: pkg.currency,
    status: "pending", createdAt: new Date().toISOString(),
    finikPaymentId: null, paymentUrl: null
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
    const { paymentUrl, finikPaymentId, finikTransactionId, ...publicOrder } = order;
    return res.json({ order: publicOrder });
  } catch (error) {
    console.error("Could not load order:", error);
    return res.status(500).json({ error: "Could not load order" });
  }
});

app.post("/api/payments/finik/create", requireStorage, async (req, res) => {
  let claimedOrder = null;
  try {
    const id = String(req.body?.orderId || "");
    const existing = await getOrder(id);
    if (!existing) return res.status(404).json({ error: "Order not found" });
    if (existing.status !== "pending") return res.status(409).json({ error: "Order is not pending" });
    const missing = finikConfigMissing();
    if (missing.length) return res.status(503).json({ error: "Finik settings are incomplete", missing });

    claimedOrder = await claimPaymentOrder(id);
    if (!claimedOrder) return res.status(409).json({ error: "Order is already being processed" });
    const order = claimedOrder;
    const baseUrl = process.env.FINIK_ENV === "beta"
      ? "https://beta.api.acquiring.averspay.kg"
      : "https://api.acquiring.averspay.kg";
    const host = new URL(baseUrl).host;
    const timestamp = Date.now().toString();
    const paymentId = crypto.randomUUID();
    const path = "/v1/payment";
    const webhookUrl = `${process.env.PUBLIC_SERVER_URL.replace(/\/$/, "")}/api/webhooks/finik`;
    const body = {
      Amount: order.amount, CardType: "FINIK_QR", PaymentId: paymentId,
      RedirectUrl: process.env.SHOP_SUCCESS_URL, Lang: "ky",
      Data: {
        accountId: process.env.FINIK_ACCOUNT_ID, name_en: process.env.FINIK_QR_NAME,
        webhookUrl, description: `NURS SHOP order ${order.id}`
      }
    };
    const requestData = {
      httpMethod: "POST", path,
      headers: { Host: host, "x-api-key": process.env.FINIK_API_KEY, "x-api-timestamp": timestamp },
      queryStringParameters: undefined, body
    };
    const signature = await new Signer(requestData).sign(process.env.FINIK_PRIVATE_PEM.replace(/\\n/g, "\n"));
    const upstream = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-api-key": process.env.FINIK_API_KEY,
        "x-api-timestamp": timestamp, signature
      },
      body: JSON.stringify(body), redirect: "manual"
    });
    if (upstream.status !== 302) {
      console.error("Finik create payment status:", upstream.status, await upstream.text());
      const error = new Error("Finik did not return the expected payment redirect");
      error.statusCode = 502;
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
    return res.json({ orderId: order.id, paymentUrl });
  } catch (error) {
    if (claimedOrder?.status === "payment_creating") {
      try { claimedOrder.status = "pending"; await saveOrder(claimedOrder); }
      catch (storageError) { console.error("Could not release payment claim:", storageError); }
    }
    console.error("Finik create payment failed:", error);
    return res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : "Could not create Finik payment",
      ...(error.providerStatus ? { providerStatus: error.providerStatus } : {})
    });
  }
});

app.post("/api/webhooks/finik", requireStorage, async (req, res) => {
  try {
    const signature = req.headers.signature || req.headers["x-api-signature"];
    const timestamp = req.headers["x-api-timestamp"];
    const publicKey = process.env.FINIK_PUBLIC_KEY;
    if (!signature || !timestamp || !publicKey) return res.status(401).json({ error: "Webhook verification settings/headers missing" });
    let timestampNumber = Number(timestamp);
    if (timestampNumber > 0 && timestampNumber < 1e12) timestampNumber *= 1000;
    if (!Number.isFinite(timestampNumber) || Math.abs(Date.now() - timestampNumber) > 5 * 60 * 1000) {
      return res.status(401).json({ error: "Webhook timestamp outside allowed window" });
    }
    const requestHeaders = { Host: req.get("host") };
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.toLowerCase().startsWith("x-api-") && typeof value === "string") requestHeaders[key] = value;
    }
    const requestData = {
      httpMethod: "POST", path: "/api/webhooks/finik", headers: requestHeaders,
      queryStringParameters: undefined, body: req.body
    };
    const valid = await new Signer(requestData).verify(publicKey, signature);
    if (!valid) return res.status(401).json({ error: "Invalid Finik webhook signature" });
    const payload = req.body || {};
    const transactionKey = String(payload.transactionId || payload.id || "");
    const paymentId = String(payload.fields?.paymentId || "");
    const paidAmount = Number(payload.amount ?? payload.fields?.amount);
    if (!transactionKey || !paymentId || String(payload.status || "").toLowerCase() !== "succeeded" || !Number.isFinite(paidAmount)) {
      return res.status(400).json({ error: "Payment status or amount does not match order" });
    }
    const result = await markOrderPaid(paymentId, transactionKey, paidAmount);
    if (result.result === "not_found") return res.status(404).json({ error: "Matching order not found" });
    if (result.result === "mismatch") return res.status(400).json({ error: "Payment status or amount does not match order" });
    return res.status(200).json({ ok: true, ...(result.result === "duplicate" ? { duplicate: true } : {}) });
  } catch (error) {
    console.error("Finik webhook verification failed:", error);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
});

app.get("/api/admin/orders", requireStorage, adminOnly, async (_req, res) => {
  try { return res.json({ orders: await listOrders() }); }
  catch (error) {
    console.error("Could not load admin orders:", error);
    return res.status(500).json({ error: "Could not load orders" });
  }
});

app.post("/api/admin/orders/:id/review", requireStorage, adminOnly, async (req, res) => {
  try {
    const decision = req.body?.decision;
    if (!["approve", "reject"].includes(decision)) return res.status(400).json({ error: "decision must be approve or reject" });
    const result = await reviewOrder(req.params.id, decision);
    if (result.result === "not_found") return res.status(404).json({ error: "Order not found" });
    if (result.result === "not_paid") return res.status(409).json({ error: "Only a verified paid order can be approved" });
    if (result.result === "payment_active") return res.status(409).json({ error: "An active or paid payment cannot be rejected" });
    return res.json({ order: result.order });
  } catch (error) {
    console.error("Could not review order:", error);
    return res.status(500).json({ error: "Could not review order" });
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && "body" in err) return res.status(400).json({ error: "Invalid JSON body" });
  console.error("Unhandled server error:", err?.message || err);
  return res.status(500).json({ error: "Internal server error" });
});

export { app };

// ===== Сүйлөшүү (Socket.IO сигнал сервери) =====
const MAX = 6;

// ===== Батл: бир учурда бир батл, 5 мүнөт =====
function attachBattle(io, ice) {
  const users = new Map(); // id -> {name, open}
  let b = null, timer;
  const state = () => ({ open: [...users].filter(([, u]) => u.open).map(([id, u]) => ({ id, name: u.name })), viewers: users.size, battle: b && { ids: b.ids, names: b.names, likes: b.likes, left: b.end - Date.now() } });
  app.locals.battle = state;
  const publish = () => io.emit("state", state());
  function finish(winner) {
    if (!b) return;
    clearTimeout(timer);
    const [x, y] = b.likes, w = winner ?? (x === y ? -1 : x > y ? 0 : 1);
    io.emit("result", w < 0 ? `Тең чыгышты ${x}:${y}` : `🏆 ${b.names[w]} жеңди! ${x}:${y}`);
    b = null; publish();
  }
  io.on("connection", s => {
    if (users.size >= 14) return s.disconnect(true);
    const u = { name: "", open: false, asks: new Set(), last: 0 };
    users.set(s.id, u);
    s.emit("ice", ice()); publish();
    if (b) for (const f of b.ready) io.to(f).emit("peer", s.id);
    const named = n => (u.name = String(n || "").trim().slice(0, 20)).length >= 2;
    s.on("open", n => { if (!b?.ids.includes(s.id) && named(n)) { u.open = true; publish(); } });
    s.on("ask", m => {
      const t = users.get(m?.to);
      if (b || !t?.open || m.to === s.id || !named(m.name) || Date.now() - u.last < 3000) return;
      u.last = Date.now(); t.asks.add(s.id);
      io.to(m.to).emit("asked", { id: s.id, name: u.name });
    });
    s.on("accept", id => {
      const o = users.get(id);
      if (b || !o || !u.asks.delete(id)) return;
      u.open = o.open = false;
      b = { ids: [s.id, id], names: [u.name, o.name], likes: [0, 0], end: Date.now() + 300000, ready: new Set() };
      timer = setTimeout(finish, 300000);
      publish();
    });
    s.on("ready", () => {
      if (!b?.ids.includes(s.id)) return;
      b.ready.add(s.id);
      for (const id of users.keys()) if (id !== s.id) s.emit("peer", id);
    });
    s.on("signal", m => {
      if (b && users.has(m?.to) && (b.ids.includes(s.id) || b.ids.includes(m.to))) io.to(m.to).emit("signal", { from: s.id, out: !!m.out, data: m.data });
    });
    s.on("like", i => {
      if (!b || (i !== 0 && i !== 1) || b.ids.includes(s.id) || Date.now() - u.last < 200) return;
      u.last = Date.now(); b.likes[i]++; publish();
    });
    s.on("disconnect", () => {
      users.delete(s.id); io.emit("gone", s.id);
      const i = b ? b.ids.indexOf(s.id) : -1;
      if (i >= 0) finish(1 - i); else publish();
    });
  });
}

function attachCalls(server, { origins }) {
  const io = new Server(server, { maxHttpBufferSize: 65536, cors: { origin: [...origins] } });
  const room = new Map(); // socket.id -> аты
  const history = []; // акыркы 50 билдирүү
  const blocked = new Map(); // IP -> блок бүткөн убакыт
  const clean = t => t.toLowerCase().replace(/ө/g, "о").replace(/ү/g, "у").replace(/ң/g, "н").replace(/ё/g, "е").replace(/[^\p{L}]/gu, "").replace(/(.)\1+/g, "$1");
  const BAD = ["апандынам", "апанамы", "энендинам", "котог", "коток"];
  const list = () => [...room].map(([id, name]) => ({ id, name }));
  const ice = () => {
    const a = [{ urls: "stun:stun.l.google.com:19302" }];
    if (process.env.TURN_URLS) a.push({ urls: process.env.TURN_URLS.split(","), username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    return a;
  };
  attachBattle(io.of("/battle"), ice);
  io.on("connection", s => {
    let last = 0;
    const leave = () => { if (room.delete(s.id)) { io.emit("left", s.id); io.emit("room", list()); } };
    s.emit("room", list());
    s.emit("history", history);
    let lastMsg = 0;
    s.on("msg", (m, ack) => {
      if (typeof ack !== "function") return;
      const name = String(room.get(s.id) || m?.name || "").trim().slice(0, 20);
      const text = String(m?.text || "").trim().slice(0, 300);
      if (name.length < 2) return ack({ error: "Атыңызды жазыңыз" });
      if (!text) return ack({});
      if (Date.now() - lastMsg < 1000) return ack({ error: "Жайыраак жазыңыз" });
      lastMsg = Date.now();
      const ip = String(s.handshake.headers["x-forwarded-for"] || s.handshake.address).split(",")[0].trim();
      const wait = Math.ceil(((blocked.get(ip) || 0) - Date.now()) / 1000);
      if (wait > 0) return ack({ error: `Сиз блоктосуз: ${wait} секунд күтүңүз` });
      if ([name, text].some(v => BAD.some(w => clean(v).includes(w)))) {
        blocked.set(ip, Date.now() + 60000);
        return ack({ error: "Сөгүнгөнүңүз үчүн 1 мүнөткө блоктолдуңуз" });
      }
      history.push({ name, text });
      if (history.length > 50) history.shift();
      io.emit("msg", { name, text });
      ack({ ok: true });
    });
    s.on("join", (name, ack) => {
      if (typeof ack !== "function") return;
      name = String(name || "").trim().slice(0, 20);
      if (name.length < 2) return ack({ error: "Атыңызды жазыңыз" });
      if (room.has(s.id) || Date.now() - last < 2000) return ack({ error: "Бир аз күтүңүз" });
      if (room.size >= MAX) return ack({ error: `Орун жок (эң көп ${MAX} адам)` });
      last = Date.now();
      const peers = list();
      room.set(s.id, name);
      ack({ peers, ice: ice() });
      io.emit("room", list());
    });
    s.on("signal", m => {
      if (m && room.has(s.id) && room.has(m.to)) io.to(m.to).emit("signal", { from: s.id, data: m.data });
    });
    s.on("private:join", async (payload, ack) => {
      try {
        const fakeReq = { headers: { authorization: "Bearer " + String(payload?.token || "") } };
        const key = wRead(fakeReq), user = key && await wGet(key), chat = await getDmChat(String(payload?.chatId || ""));
        if (!user || !chatMember(chat, key)) return ack?.({ error: "Бул жеке чалууга уруксат жок" });
        if (s.data.privateChatId) s.leave("private:" + s.data.privateChatId);
        s.data.privateChatId = chat.id; s.join("private:" + chat.id);
        ack?.({ ok: true, ice: ice(), offerer: chat.buyer_key === key });
      } catch { ack?.({ error: "Чалууга туташуу катасы" }); }
    });
    s.on("private:signal", payload => {
      const chatId = s.data.privateChatId;
      if (!chatId || !payload || !["offer","answer","candidate","hangup"].includes(payload.type)) return;
      s.to("private:" + chatId).emit("private:signal", { type: payload.type, data: payload.data });
    });
    s.on("leave", leave);
    s.on("disconnect", leave);
  });
}

export async function start() {
  await initializeDatabase();
  const server = app.listen(PORT, () => console.log(`NURS SHOP API listening on ${PORT}`));
  attachCalls(server, { origins: [...allowedOrigins, "https://nursulton2012nurs-png.github.io"] });
  return server;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await start();
}
