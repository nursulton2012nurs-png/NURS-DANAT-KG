import { Server } from "socket.io";
const MAX = 6;

export async function attachCalls(server, { origins }) {
  const io = new Server(server, { maxHttpBufferSize: 65536, cors: { origin: [...origins] } });
  const room = new Map(); // socket.id -> аты
  const list = () => [...room].map(([id, name]) => ({ id, name }));
  const ice = () => {
    const a = [{ urls: "stun:stun.l.google.com:19302" }];
    if (process.env.TURN_URLS) a.push({ urls: process.env.TURN_URLS.split(","), username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    return a;
  };
  io.on("connection", s => {
    let last = 0;
    const leave = () => { if (room.delete(s.id)) { io.emit("left", s.id); io.emit("room", list()); } };
    s.emit("room", list());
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
    s.on("leave", leave);
    s.on("disconnect", leave);
  });
}
