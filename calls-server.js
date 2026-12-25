import { Server } from "socket.io";
import crypto from "node:crypto";
import { promisify } from "node:util";
const scrypt = promisify(crypto.scrypt);
const SECRET = process.env.CALL_SECRET || crypto.randomBytes(32).toString("hex");
const MAX = 4, WEEK = 6048e5;
const sign = v => crypto.createHmac("sha256", SECRET).update(v).digest("base64url");
const makeToken = name => { const p = Buffer.from(JSON.stringify([name, Date.now() + WEEK])).toString("base64url"); return `${p}.${sign(p)}`; };
function readToken(t) {
  const [p, s] = String(t || "").split(".");
  if (!p || !s || s.length !== sign(p).length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(sign(p)))) return null;
  const [name, exp] = JSON.parse(Buffer.from(p, "base64url"));
  return exp > Date.now() ? name : null;
}
const hits = new Map();
function limited(key, max) {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < 60000);
  a.push(now); hits.set(key, a); return a.length > max;
}

export async function attachCalls(server, { pool, origins }) {
  const mem = new Map();
  if (pool) await pool.query("CREATE TABLE IF NOT EXISTS call_users (key text PRIMARY KEY, name text NOT NULL, salt text NOT NULL, hash text NOT NULL)");
  const find = async k => pool ? (await pool.query("SELECT * FROM call_users WHERE key=$1", [k])).rows[0] : mem.get(k);
  const io = new Server(server, { maxHttpBufferSize: 65536, cors: { origin: [...origins] } });
  const online = new Map(), rooms = new Map(); // name -> socket, id -> {video, members, invited}
  const ice = () => {
    const list = [{ urls: "stun:stun.l.google.com:19302" }];
    if (process.env.TURN_URLS) list.push({ urls: process.env.TURN_URLS.split(","), username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    return list;
  };
  const publish = () => io.to("auth").emit("online", [...online].map(([name, s]) => ({ name, busy: !!s.data.room })));
  function check(id) {
    const r = rooms.get(id);
    if (!r || r.members.size + r.invited.size > 1) return;
    for (const n of r.members) { const s = online.get(n); if (s) { s.data.room = null; s.emit("ended"); } }
    for (const n of r.invited) online.get(n)?.emit("cancel", id);
    rooms.delete(id);
  }
  function leave(s) {
    const id = s.data.room, r = rooms.get(id);
    if (r) {
      r.members.delete(s.data.name); s.data.room = null;
      for (const n of r.members) online.get(n)?.emit("left", s.data.name);
      check(id);
    }
    publish();
  }
  function register(s, name) {
    const old = online.get(name);
    if (old && old !== s) { leave(old); old.emit("kicked"); old.disconnect(true); }
    s.data.name = name; s.join("auth"); online.set(name, s);
    s.emit("ready", { name, token: makeToken(name), ice: ice() }); publish();
  }
  io.on("connection", s => {
    const ip = String(s.handshake.headers["x-forwarded-for"] || s.handshake.address).split(",").pop().trim();
    const on = (ev, fn) => s.on(ev, async (data, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        if (ev !== "login" && !s.data.name) return reply({ error: "Кириңиз" });
        await fn(data || {}, reply);
      } catch (e) { console.error("call:", e.message); reply({ error: "Ката кетти" }); }
    });
    on("login", async ({ name, password, isNew }, reply) => {
      if (limited("login:" + ip, 8)) return reply({ error: "1 мүнөт күтүңүз" });
      name = String(name || "").trim(); password = String(password || "");
      if (!/^[\p{L}\p{N}_ -]{3,20}$/u.test(name) || password.length < 6 || password.length > 72) return reply({ error: "Ат 3–20 белги, сырсөз кеминде 6" });
      const key = name.toLowerCase(); let u = await find(key);
      if (isNew) {
        if (u) return reply({ error: "Бул ат бош эмес" });
        const salt = crypto.randomBytes(16).toString("hex");
        u = { key, name, salt, hash: (await scrypt(password, salt, 32)).toString("hex") };
        if (pool) await pool.query("INSERT INTO call_users VALUES ($1,$2,$3,$4)", [key, name, salt, u.hash]); else mem.set(key, u);
      } else if (!u || !crypto.timingSafeEqual(await scrypt(password, u.salt, 32), Buffer.from(u.hash, "hex"))) return reply({ error: "Ат же сырсөз туура эмес" });
      register(s, u.name); reply({});
    });
    on("call", ({ to, video }, reply) => {
      const t = online.get(to);
      if (limited("call:" + s.data.name, 12)) return reply({ error: "Өтө көп чалуу" });
      if (!t || t === s || t.data.room) return reply({ error: "Колдонуучу бош эмес же офлайн" });
      let id = s.data.room, r = rooms.get(id);
      if (!r) { id = crypto.randomUUID(); r = { video: !!video, members: new Set([s.data.name]), invited: new Set() }; rooms.set(id, r); s.data.room = id; }
      if (r.invited.has(to) || r.members.size + r.invited.size >= MAX) return reply({ error: `Эң көп ${MAX} адам` });
      r.invited.add(to); t.emit("invite", { room: id, from: s.data.name, video: r.video }); publish();
      reply({ video: r.video });
      setTimeout(() => { if (rooms.get(id) === r && r.invited.delete(to)) { online.get(to)?.emit("cancel", id); check(id); publish(); } }, 30000);
    });
    on("accept", ({ room }, reply) => {
      const r = rooms.get(room);
      if (s.data.room || !r?.invited.delete(s.data.name)) return reply({ error: "Чалуу аяктады" });
      const peers = [...r.members]; r.members.add(s.data.name); s.data.room = room; reply({ peers }); publish();
    });
    on("reject", ({ room }) => {
      const r = rooms.get(room);
      if (!r?.invited.delete(s.data.name)) return;
      for (const n of r.members) online.get(n)?.emit("rejected", s.data.name);
      check(room); publish();
    });
    on("signal", ({ to, data }) => {
      if (s.data.room && rooms.get(s.data.room)?.members.has(to)) online.get(to)?.emit("signal", { from: s.data.name, data });
    });
    on("leave", () => leave(s));
    s.on("disconnect", () => {
      if (online.get(s.data.name) !== s) return;
      for (const [id, r] of rooms) if (r.invited.delete(s.data.name)) check(id);
      online.delete(s.data.name); leave(s);
    });
    try { const n = readToken(s.handshake.auth?.token); if (n) register(s, n); } catch {}
  });
}
