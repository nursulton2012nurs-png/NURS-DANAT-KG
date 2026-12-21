(() => {
const API = "https://nurs-danat-kg-1.onrender.com";
document.head.insertAdjacentHTML("beforeend", `<style>
#cOpen{position:fixed;left:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:40}
#cBox{position:fixed;inset:0;z-index:100;background:#f6f7fb;color:#171923;overflow:auto;padding:14px 14px calc(14px + env(safe-area-inset-bottom))}
#cBox [hidden],#cBox[hidden]{display:none!important}
#cBox>div{max-width:720px;margin:0 auto 12px}
#cBox button,#cOpen{min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid #171923;background:#171923;color:#fff;font:inherit}
#cBox input{width:100%;margin-bottom:8px;padding:12px;font:inherit;font-size:16px;background:#fff;color:#171923;border:1px solid var(--line);border-radius:10px}
.cRow{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.cRow>span{flex:1}
.cUser{padding:8px 0;border-bottom:1px solid var(--line)}
#cGrid{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}
#cGrid figure{margin:0;background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden}
#cGrid video{display:block;width:100%;aspect-ratio:3/4;object-fit:cover;background:#000}
#cGrid figcaption{padding:4px 8px}
#cBox button.cRed{background:#ff6b6b;border-color:#ff6b6b;color:#000}
</style>`);
document.body.insertAdjacentHTML("beforeend", `<button id="cOpen">🎙 Сүйлөшүү</button>
<div id="cBox" hidden>
<div class="cRow"><span>NURS DANAT сүйлөшүү</span><button id="cClose">Жабуу</button></div>
<div id="cMsg" role="status"></div>
<div id="cWho"></div>
<div id="cAuth"><input id="cName" maxlength="20" placeholder="Атыңыз"><button id="cIn">Кошулуу</button></div>
<div id="cLive" hidden><div id="cGrid"></div><p class="cRow"><button id="cMic">Микрофонду өчүрүү</button><button id="cCam">Камераны күйгүзүү</button><button id="cEnd" class="cRed">Чыгуу</button></p></div></div>`);
const $ = id => document.getElementById(id), peers = new Map();
let socket, local, ice, names = [], busy = false;
const say = t => $("cMsg").textContent = t || "";

function connect() {
  if (socket) return;
  if (!window.io) return say("Жүктөлгөн жок, баракты жаңыртыңыз");
  say("Серверге туташууда…");
  socket = io(API);
  socket.on("connect", () => say(""));
  socket.on("connect_error", () => say("Сервер ойгонууда, күтө туруңуз…"));
  socket.on("room", l => { names = l; $("cWho").textContent = l.length ? "🟢 Азыр сүйлөшүүдө: " + l.map(u => u.name).join(", ") : "Азырынча эч ким жок."; });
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
  socket.on("disconnect", () => { stop(); say("Байланыш үзүлдү, кайра кошулуңуз"); });
}
const send = (to, data) => socket.emit("signal", { to, data });
function tile(name, stream, muted) {
  const f = document.createElement("figure"), v = document.createElement("video"), c = document.createElement("figcaption");
  v.autoplay = v.playsInline = true; v.muted = muted; v.srcObject = stream; c.textContent = name; f.append(v, c); $("cGrid").append(f); return f;
}
function peer(name) {
  if (peers.has(name)) return peers.get(name);
  const label = names.find(u => u.id === name)?.name || "Конок";
  const pc = new RTCPeerConnection({ iceServers: ice }), stream = new MediaStream(), el = tile(label, stream, false), p = { pc, el, queue: [] };
  peers.set(name, p);
  local.getTracks().forEach(t => pc.addTrack(t, local));
  pc.onicecandidate = e => e.candidate && send(name, { ice: e.candidate });
  pc.ontrack = e => { stream.addTrack(e.track); el.firstChild.play().catch(() => say("Үн үчүн видеону басыңыз")); };
  el.onclick = () => el.firstChild.play();
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") say("Туташпай калды (TURN сервер керек болушу мүмкүн)"); };
  return p;
}
function drop(name) { const p = peers.get(name); if (p) { p.pc.close(); p.el.remove(); peers.delete(name); } }
function stop() {
  [...peers.keys()].forEach(drop);
  local?.getTracks().forEach(t => t.stop()); local = null;
  $("cGrid").replaceChildren(); $("cLive").hidden = true; $("cAuth").hidden = false;
}
$("cIn").onclick = async () => {
  const name = $("cName").value.trim();
  if (busy || local) return;
  if (name.length < 2) return say("Атыңызды жазыңыз");
  connect(); if (!socket?.connected) return say("Сервер туташканда кайра басыңыз");
  busy = true;
  const audio = { echoCancellation: true };
  try {
    local = await navigator.mediaDevices.getUserMedia({ audio, video: { facingMode: "user", width: { ideal: 480 } } })
      .catch(() => navigator.mediaDevices.getUserMedia({ audio }));
  } catch { busy = false; return say("Микрофонго уруксат бериңиз"); }
  local.getVideoTracks().forEach(t => t.enabled = false);
  $("cCam").hidden = !local.getVideoTracks().length;
  $("cMic").textContent = "Микрофонду өчүрүү"; $("cCam").textContent = "Камераны күйгүзүү";
  socket.emit("join", name, async r => {
    busy = false;
    if (r.error) { stop(); return say(r.error); }
    ice = r.ice; say(""); tile("Сиз", local, true); $("cLive").hidden = false; $("cAuth").hidden = true;
    for (const u of r.peers) { const { pc } = peer(u.id); await pc.setLocalDescription(await pc.createOffer()); send(u.id, { sdp: pc.localDescription }); }
  });
};
$("cEnd").onclick = () => { socket.emit("leave"); stop(); say(""); };
const toggle = (btn, kind, label) => $(btn).onclick = () => {
  for (const t of local[kind]()) { t.enabled = !t.enabled; $(btn).textContent = label + (t.enabled ? " өчүрүү" : " күйгүзүү"); }
};
toggle("cMic", "getAudioTracks", "Микрофонду"); toggle("cCam", "getVideoTracks", "Камераны");
$("cOpen").onclick = () => { $("cBox").hidden = false; connect(); };
$("cClose").onclick = () => { if (local) return say("Адегенде «Чыгуу» басыңыз"); $("cBox").hidden = true; };
})();
