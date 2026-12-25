(() => {
const API = "https://nurs-danat-kg-1.onrender.com", KEY = "nursCallToken";
document.head.insertAdjacentHTML("beforeend", `<style>
#cOpen{position:fixed;left:12px;bottom:calc(12px + env(safe-area-inset-bottom));z-index:50}
#cBox{position:fixed;inset:0;z-index:100;background:var(--bg);overflow:auto;padding:14px 14px calc(14px + env(safe-area-inset-bottom))}
#cBox [hidden],#cBox[hidden]{display:none!important}
#cBox>div{max-width:720px;margin:0 auto 12px}
#cBox button,#cOpen{min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid var(--green);background:var(--panel2);color:var(--text);font:inherit}
#cBox input{width:100%;margin-bottom:8px;padding:12px;font:inherit;font-size:16px;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:10px}
.cRow{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.cRow>span{flex:1}
.cUser{padding:8px 0;border-bottom:1px solid var(--line)}
#cGrid{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}
#cGrid figure{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
#cGrid video{display:block;width:100%;aspect-ratio:3/4;object-fit:cover;background:#000}
#cGrid figcaption{padding:4px 8px}
#cBox button.cRed{background:var(--red);border-color:var(--red);color:#000}
</style>`);
document.body.insertAdjacentHTML("beforeend", `<button id="cOpen">📞 Чалуу</button>
<div id="cBox" hidden>
<div class="cRow"><span id="cMe">NURS DANAT чалуу</span><button id="cOut" hidden>Аккаунттан чыгуу</button><button id="cClose">Жабуу</button></div>
<div id="cMsg" role="status"></div>
<div id="cAuth"><input id="cName" placeholder="Атыңыз" autocomplete="username"><input id="cPass" type="password" placeholder="Сырсөз (кеминде 6)" autocomplete="current-password"><div class="cRow"><button id="cIn">Кирүү</button><button id="cReg">Катталуу</button></div></div>
<div id="cRing" class="cRow" hidden><span id="cFrom"></span><button id="cYes">Кабыл алуу</button><button id="cNo" class="cRed">Четке кагуу</button></div>
<div id="cLive" hidden><div id="cGrid"></div><p class="cRow"><button id="cMic">Микрофонду өчүрүү</button><button id="cCam">Камераны өчүрүү</button><button id="cEnd" class="cRed">Чалууну бүтүрүү</button></p></div>
<div id="cList" hidden></div></div>`);
const $ = id => document.getElementById(id), peers = new Map();
let socket, me, ice, local, invite, busy = false;
const say = t => $("cMsg").textContent = t || "";
const store = { get: () => { try { return localStorage.getItem(KEY) || ""; } catch { return ""; } }, set: v => { try { localStorage.setItem(KEY, v); } catch {} } };

function connect() {
  if (socket) return;
  if (!window.io) return say("Socket.IO жүктөлгөн жок, баракты жаңыртыңыз");
  say("Серверге туташууда…");
  socket = io(API, { auth: cb => cb({ token: store.get() }) });
  socket.on("connect", () => say(""));
  socket.on("connect_error", () => say("Сервер ойгонууда, күтө туруңуз…"));
  socket.on("ready", d => { me = d.name; ice = d.ice; store.set(d.token); $("cMe").textContent = me; $("cAuth").hidden = true; $("cList").hidden = $("cOut").hidden = false; });
  socket.on("online", users => {
    const others = users.filter(u => u.name !== me);
    $("cList").replaceChildren(...others.map(u => {
      const row = document.createElement("div"), n = document.createElement("span");
      row.className = "cRow cUser"; n.textContent = "🟢 " + u.name + (u.busy ? " (бош эмес)" : ""); row.append(n);
      for (const [label, video] of [["Аудио", false], ["Видео", true]]) {
        const b = document.createElement("button"); b.textContent = local ? "Кошуу" : label; b.disabled = u.busy; b.onclick = () => call(u.name, video);
        row.append(b); if (local) break;
      }
      return row;
    }));
    if (!others.length) $("cList").textContent = "Азырынча башка эч ким онлайн эмес.";
  });
  socket.on("invite", d => {
    if (local || invite || busy) return socket.emit("reject", d);
    invite = d; $("cFrom").textContent = `${d.from}: ${d.video ? "видео" : "аудио"} чалуу`;
    $("cRing").hidden = $("cBox").hidden = false; navigator.vibrate?.([400, 200, 400]);
  });
  socket.on("cancel", id => { if (invite?.room === id) { invite = null; $("cRing").hidden = true; say("Өткөрүлгөн чалуу"); } });
  socket.on("rejected", n => say(n + " четке какты"));
  socket.on("signal", async ({ from, data }) => {
    if (!local) return;
    const p = peer(from);
    try {
      if (data.sdp) {
        await p.pc.setRemoteDescription(data.sdp);
        for (const c of p.queue.splice(0)) await p.pc.addIceCandidate(c);
        if (data.sdp.type === "offer") { await p.pc.setLocalDescription(await p.pc.createAnswer()); send(from, { sdp: p.pc.localDescription }); }
      } else if (p.pc.remoteDescription) await p.pc.addIceCandidate(data.ice); else p.queue.push(data.ice);
    } catch (e) { console.error(e); say("Байланыш катасы"); }
  });
  socket.on("left", drop);
  socket.on("ended", () => { stop(); say("Чалуу аяктады"); });
  socket.on("kicked", () => { stop(); say("Аккаунт башка түзмөктөн ачылды"); });
  socket.on("disconnect", () => { stop(); invite = null; $("cRing").hidden = true; say("Байланыш үзүлдү"); });
}
const send = (to, data) => socket.emit("signal", { to, data });
function tile(name, stream, muted) {
  const f = document.createElement("figure"), v = document.createElement("video"), c = document.createElement("figcaption");
  v.autoplay = v.playsInline = true; v.muted = muted; v.srcObject = stream; c.textContent = name; f.append(v, c); $("cGrid").append(f); return f;
}
function peer(name) {
  if (peers.has(name)) return peers.get(name);
  const pc = new RTCPeerConnection({ iceServers: ice }), stream = new MediaStream(), el = tile(name, stream, false), p = { pc, el, queue: [] };
  peers.set(name, p);
  local.getTracks().forEach(t => pc.addTrack(t, local));
  pc.onicecandidate = e => e.candidate && send(name, { ice: e.candidate });
  pc.ontrack = e => { stream.addTrack(e.track); el.firstChild.play().catch(() => say("Үн үчүн видеону басыңыз")); };
  el.onclick = () => el.firstChild.play();
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") say("Туташпай калды (TURN сервер керек болушу мүмкүн)"); };
  return p;
}
function drop(name) { const p = peers.get(name); if (p) { p.pc.close(); p.el.remove(); peers.delete(name); } }
async function media(video) {
  if (local) return true;
  try {
    local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: video && { facingMode: "user", width: { ideal: 640 } } });
  } catch { say("Камерага/микрофонго уруксат бериңиз"); return false; }
  tile("Сиз", local, true); $("cLive").hidden = false; $("cCam").hidden = !video;
  $("cMic").textContent = "Микрофонду өчүрүү"; $("cCam").textContent = "Камераны өчүрүү";
  return true;
}
function stop() {
  [...peers.keys()].forEach(drop);
  local?.getTracks().forEach(t => t.stop()); local = null;
  $("cGrid").replaceChildren(); $("cLive").hidden = true;
}
async function call(to, video) {
  if (busy) return; busy = true;
  const fresh = !local;
  if (await media(video)) socket.emit("call", { to, video }, r => {
    say(r.error || "Чалынууда: " + to);
    if (r.error && fresh) stop();
  });
  busy = false;
}
$("cYes").onclick = async () => {
  const d = invite; if (!d || busy) return; busy = true;
  if (await media(d.video)) {
    socket.emit("accept", d, async r => {
      if (r.error) { stop(); return say(r.error); }
      for (const n of r.peers) { const { pc } = peer(n); await pc.setLocalDescription(await pc.createOffer()); send(n, { sdp: pc.localDescription }); }
    });
    invite = null; $("cRing").hidden = true;
  }
  busy = false;
};
$("cNo").onclick = () => { if (invite) socket.emit("reject", invite); invite = null; $("cRing").hidden = true; };
$("cEnd").onclick = () => { socket.emit("leave"); stop(); say(""); };
const toggle = (btn, kind, label) => $(btn).onclick = () => {
  for (const t of local[kind]()) { t.enabled = !t.enabled; $(btn).textContent = label + (t.enabled ? " өчүрүү" : " күйгүзүү"); }
};
toggle("cMic", "getAudioTracks", "Микрофонду"); toggle("cCam", "getVideoTracks", "Камераны");
const login = isNew => { connect(); socket?.emit("login", { name: $("cName").value, password: $("cPass").value, isNew }, r => { say(r.error); if (!r.error) $("cPass").value = ""; }); };
$("cIn").onclick = () => login(false); $("cReg").onclick = () => login(true);
$("cOpen").onclick = () => { $("cBox").hidden = false; connect(); };
$("cClose").onclick = () => { if (local) return say("Адегенде чалууну бүтүрүңүз"); $("cBox").hidden = true; };
$("cOut").onclick = () => { store.set(""); location.reload(); };
if (store.get()) connect();
})();
