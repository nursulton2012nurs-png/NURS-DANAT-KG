import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import crypto from "node:crypto";
import http from "node:http";
import pg from "pg";
import { Server } from "socket.io";

dotenv.config();
const app = express();
app.disable("x-powered-by");
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const origins = (process.env.ALLOWED_ORIGINS || "https://nursulton2012nurs-png.github.io")
  .split(",").map(x => x.trim().replace(/\/$/, "")).filter(Boolean);
app.use(cors({ origin: (origin, cb) => cb(null, !origin || origins.includes(origin.replace(/\/$/, ""))), methods: ["GET","POST","OPTIONS"], allowedHeaders: ["Content-Type","Authorization"] }));
app.use(express.json({ limit: "1mb" }));
const { Pool } = pg;
if (!process.env.DATABASE_URL) console.warn("DATABASE_URL жок: туруктуу чат сактагычы иштебейт.");
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined }) : null;
const PORT = Number(process.env.PORT || 3000);
const hash = v => crypto.createHash("sha256").update(String(v)).digest("hex");
const cleanNick = v => String(v || "").trim().replace(/[<>]/g, "").slice(0, 20);
async function db() {
 if (!pool) throw new Error("Render PostgreSQL DATABASE_URL орнотуңуз.");
 await pool.query(`
 CREATE TABLE IF NOT EXISTS market_users (
   nickname text PRIMARY KEY, device_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
 );
 CREATE TABLE IF NOT EXISTS market_messages (
   id bigserial PRIMARY KEY, room text NOT NULL DEFAULT 'Жалпы чат',
   chat_id text, from_nick text NOT NULL, to_nick text, listing text,
   body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz
 );
 CREATE INDEX IF NOT EXISTS market_messages_room_idx ON market_messages(room,id);
 CREATE INDEX IF NOT EXISTS market_messages_dm_idx ON market_messages(chat_id,id);
 CREATE INDEX IF NOT EXISTS market_messages_inbox_idx ON market_messages(to_nick,read_at,id);
 `);
}
app.get("/", (_req,res)=>res.json({service:"NURS MARKET API",status:"running"}));
app.get("/health", async (_req,res)=>{try{await db();res.json({ok:true, database:!!pool});}catch(e){res.status(503).json({ok:false,error:e.message});}});
app.post("/api/session", async (req,res)=>{
 try {
  await db();
  const nickname=cleanNick(req.body?.nickname), deviceKey=String(req.body?.deviceKey||"");
  if(!/^[\p{L}\p{N}_.-]{2,20}$/u.test(nickname)||deviceKey.length<20||deviceKey.length>100) return res.status(400).json({error:"Ник 2–20 белги болсун."});
  const key=nickname.toLocaleLowerCase("en-US"), digest=hash(deviceKey);
  const found=(await pool.query("SELECT device_hash FROM market_users WHERE nickname=$1",[key])).rows[0];
  if(found && found.device_hash!==digest) return res.status(409).json({error:"Бул ник башка түзмөктө катталган. Башка ник тандаңыз."});
  if(!found) await pool.query("INSERT INTO market_users(nickname,device_hash) VALUES($1,$2)",[key,digest]);
  res.json({nickname,token:deviceKey});
 } catch(e){console.error(e);res.status(503).json({error:"Сервер/база туташкан жок."});}
});
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:origins},maxHttpBufferSize:65536});
io.use(async(socket,next)=>{
 try {
  await db();
  const token=String(socket.handshake.auth?.token||"");
  if(token.length<20)return next(new Error("Кирүү талап кылынат"));
  const u=(await pool.query("SELECT nickname FROM market_users WHERE device_hash=$1",[hash(token)])).rows[0];
  if(!u)return next(new Error("Ник менен кайра кириңиз"));
  socket.data.nickname=u.nickname;next();
 } catch(e){next(new Error("Серверге туташкан жок"));}
});
const online=new Map();
const chatLimiter=new Map();
const roomName=v=>["Жалпы чат","Free Fire","Сатып алуу / сатуу"].includes(v)?v:"Жалпы чат";
const chatId=(a,b)=>[a.toLowerCase(),b.toLowerCase()].sort().join(":");
io.on("connection",socket=>{
 const me=socket.data.nickname, userRoom="user:"+me;
 socket.join(userRoom); online.set(me,(online.get(me)||0)+1);
 socket.emit("online:count",{count:online.size});
 socket.on("chat:join",async()=>{socket.join("public:Жалпы чат");const rows=(await pool.query("SELECT from_nick AS \"from\",body AS text,created_at AS at FROM market_messages WHERE room=$1 AND chat_id IS NULL ORDER BY id DESC LIMIT 50",["Жалпы чат"])).rows.reverse();socket.emit("chat:history",rows);});
 socket.on("chat:room",async room=>{for(const r of ["Жалпы чат","Free Fire","Сатып алуу / сатуу"])socket.leave("public:"+r);const r=roomName(room);socket.join("public:"+r);const rows=(await pool.query("SELECT from_nick AS \"from\",body AS text,created_at AS at FROM market_messages WHERE room=$1 AND chat_id IS NULL ORDER BY id DESC LIMIT 50",[r])).rows.reverse();socket.emit("chat:history",rows);});
 socket.on("chat:send",async(m,ack=()=>{})=>{
  try{const text=String(m?.text||"").trim().slice(0,500);if(!text)return ack({error:"Билдирүү бош."});const last=chatLimiter.get(me)||0;if(Date.now()-last<700)return ack({error:"Бир аз күтүңүз."});chatLimiter.set(me,Date.now());const room=roomName(m?.room);const r=await pool.query("INSERT INTO market_messages(room,from_nick,body) VALUES($1,$2,$3) RETURNING from_nick AS \"from\",body AS text,created_at AS at",[room,me,text]);io.to("public:"+room).emit("chat:message",r.rows[0]);ack({ok:true});}catch(e){ack({error:"Билдирүү сакталган жок."});}
 });
 socket.on("dm:open",async(m,ack=()=>{})=>{
  try{const peer=cleanNick(m?.peer).toLocaleLowerCase("en-US");if(peer.length<2||peer===me)return ack({error:"Сатуучунун ник туура эмес."});const id=chatId(me,peer);const rows=(await pool.query("SELECT from_nick AS \"from\",body AS text,listing,created_at AS at,chat_id AS \"chatId\" FROM market_messages WHERE chat_id=$1 ORDER BY id ASC LIMIT 100",[id])).rows;ack({chatId:id,messages:rows});}catch(e){ack({error:"Чат ачылган жок."});}
 });
 socket.on("dm:send",async(m,ack=()=>{})=>{
  try{
   const to=cleanNick(m?.to).toLocaleLowerCase("en-US"),text=String(m?.text||"").trim().slice(0,500),listing=String(m?.listing||"Товар боюнча").slice(0,160);
   if(to.length<2||to===me||!text)return ack({error:"Билдирүүнү текшериңиз."});
   const id=chatId(me,to);
   const r=await pool.query("INSERT INTO market_messages(room,chat_id,from_nick,to_nick,listing,body) VALUES('DM',$1,$2,$3,$4,$5) RETURNING from_nick AS \"from\",to_nick AS \"to\",listing,body AS text,created_at AS at,chat_id AS \"chatId\",id",[id,me,to,listing,text]);
   const msg=r.rows[0];io.to("user:"+to).emit("dm:message",msg);socket.emit("dm:sent",msg);ack({ok:true});
  }catch(e){ack({error:"Билдирүү жөнөтүлгөн жок."});}
 });
 socket.on("inbox:load",async()=>{try{const rows=(await pool.query("SELECT from_nick AS \"from\",listing,body AS text,created_at AS at,chat_id AS \"chatId\",bool_or(read_at IS NULL) AS unread FROM market_messages WHERE to_nick=$1 GROUP BY from_nick,listing,body,created_at,chat_id ORDER BY max(id) DESC LIMIT 50",[me])).rows;socket.emit("inbox:data",rows);}catch{}});
 socket.on("dm:read",async m=>{if(m?.chatId)await pool.query("UPDATE market_messages SET read_at=now() WHERE chat_id=$1 AND to_nick=$2 AND read_at IS NULL",[String(m.chatId),me]).catch(()=>{});});
 socket.on("disconnect",()=>{const n=(online.get(me)||1)-1;if(n<=0)online.delete(me);else online.set(me,n);});
});
server.listen(PORT,()=>console.log(`NURS MARKET API listening on ${PORT}`));
