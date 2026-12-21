// R1 Show: one screen for a TV or podcast set. Talk (hold or hands-free with a wake word), cue cards that work
// offline, "what do you see?" through the camera, safe gestures, STOP.
// SIMULATOR ONLY: every gesture goes to /api/step with live:false (dry run + 3D preview). On --live the server
// sends this page to R1 Remote. STOP words are checked before anything else, here and on the server.
import { t, LANG, applyDom, langSwitch, srv } from "./i18n.js";
import { Vision } from "./vision.js";
import { Robot3D } from "./robot3d.js";
import { said, route as routeWith, stripWake as stripWakeWith } from "./showroute.js";

applyDom();
const $ = (id) => document.getElementById(id);
const api = async (path, body) => {
  const r = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const sleep = (ms, sig) => new Promise((res) => { const h = setTimeout(res, ms); sig && sig.addEventListener("abort", () => { clearTimeout(h); res(); }); });
const EN = LANG === "en";
const SPEECH_LANG = EN ? "en-US" : "lt-LT";

let CUES = { cues: [], gestures: [], stop_words: ["stop", "stok", "sustok"], wake_words: ["r1"], fallback: {} };
let LIB = { dances: {}, hands: {} }, STATUS = {};
let ctl = new AbortController();     // aborted by STOP: speech, 3D, waits
let audio = null, R = null;
const history = [];

function logLine(s) { const el = $("log"); el.textContent = (s + "\n" + el.textContent).split("\n").slice(0, 40).join("\n"); }
function setReply(s) { $("reply").textContent = s || "…"; }
function setHeard(s) { $("heard").textContent = s || "…"; }

// ---------------------------------------------------------------- STOP (no confirmation, no PIN, first in line)
let lastStop = 0;
async function stopAll(why) {
  ctl.abort(); ctl = new AbortController();
  if (why && Date.now() - lastStop < 1500) return;   // one spoken "stop" arrives as several partial results
  lastStop = Date.now();
  if (audio) { audio.pause(); audio = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
  awakeUntil = 0; showWake();
  setReply(t("sh.stopped"));
  logLine("🛑 STOP" + (why ? " (" + why + ")" : ""));
  try { await api("/api/stop", {}); } catch (e) { logLine("❌ " + srv(e.message)); }
  if (R) R.moveTo(Array(13).fill(0), 1.2).catch(() => {});
}
$("stop").addEventListener("pointerdown", (e) => { e.preventDefault(); stopAll(); });
$("stop").addEventListener("click", (e) => e.preventDefault());
document.addEventListener("keydown", (e) => {
  if (e.target === $("typed")) { if (e.key === "Escape") { $("typed").blur(); stopAll(); } return; }
  if (e.target === $("nvName")) return;
  if (e.code === "Space" || e.key === "Escape") { e.preventDefault(); if (!e.repeat) stopAll(); return; }
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^[1-9]$/.test(e.key)) { const c = CUES.cues[+e.key - 1]; if (c) { e.preventDefault(); playCue(c); } }
  else if (e.key.toLowerCase() === "v") { e.preventDefault(); seeNow(); }
  else if (e.key.toLowerCase() === "c") { e.preventDefault(); countNow("objects"); }
  else if (e.key.toLowerCase() === "f") { e.preventDefault(); countNow("fingers"); }
});

// ---------------------------------------------------------------- Neuron Vision state (role, voice, things taught this session)
const NV = { role: "show", fx: "robot", taught: [], busy: false };
const ROLE_VOICE = { show: "robot", teacher: "kid", yoga: "joga", helper: "none" };
try { const s = JSON.parse(localStorage.getItem("r1nv") || "{}"); if (ROLE_VOICE[s.role]) NV.role = s.role; if (["robot", "kid", "joga", "none"].includes(s.fx)) NV.fx = s.fx; } catch (e) { /* private mode */ }

// ---------------------------------------------------------------- voice out (Kris cloned voice via /api/tts, else the browser's)
function volume() { return Math.max(0, Math.min(1, +$("vol").value / 100)); }
async function speak(text, sig) {
  setReply(text);
  if (!text) return;
  if ($("voiceOn").checked && STATUS.eleven) {
    try {
      audio = new Audio("/api/tts?fx=" + NV.fx + "&text=" + encodeURIComponent(text));
      audio.volume = volume();
      const a = audio;
      await new Promise((res, rej) => { a.onended = res; a.onerror = rej; a.play().catch(rej); sig.addEventListener("abort", () => { a.pause(); res(); }); });
      return;
    } catch (e) { logLine("⚠️ voice: browser fallback"); }
  }
  if (!window.speechSynthesis) return sleep(Math.max(1500, text.length * 60), sig);
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = SPEECH_LANG; u.volume = volume(); u.pitch = 0.7;
    u.onend = resolve; u.onerror = resolve;
    speechSynthesis.cancel(); speechSynthesis.speak(u);
    sig.addEventListener("abort", () => { speechSynthesis.cancel(); resolve(); });
  });
}

// ---------------------------------------------------------------- gestures: whitelist only, dry run + 3D preview
async function play3d(steps, sig, depth = 0) {
  if (!R || depth > 5) return;
  for (const s of steps || []) {
    if (sig.aborted) return;
    const [k, a] = Object.entries(s)[0];
    if (k === "parallel") await Promise.all(a.map((x) => play3d([x], sig, depth + 1)));
    else if (k === "repeat") { for (let i = 0; i < (a.times || 1) && !sig.aborted; i++) await play3d(a.steps, sig, depth + 1); }
    else if (k === "dance") await play3d((LIB.dances[a] || {}).steps, sig, depth + 1);
    else if (k === "arm_traj") { const f = typeof a === "string" ? a : a.file; await R.playTraj(await api("/api/arm/" + f), (a && a.speed) || 1, sig); }
    else if (k === "arm_preset" || k === "fsm") await R.sway(2500, sig);
    else if (k === "hand") { const q = a.q || LIB.hands[a.pose]; if (q) await R.hand(a.side || "right", q, a.ms || 600, sig); }
    else if (k === "wait") await sleep(a * 1000, sig);
    // say / led / audio: skipped. The dance files speak English; the Show speaks the card's own words.
  }
}
async function gesture(name, sig) {
  if (!name || !CUES.gestures.includes(name)) return;
  try {
    await api("/api/step", { step: { dance: name }, live: false });   // never live from this page
    logLine(t("sh.gest.dry", { g: name }));
  } catch (e) { logLine("❌ " + name + ": " + srv(e.message)); return; }
  await play3d([{ dance: name }], sig);
}

// ---------------------------------------------------------------- camera ("Neuron EYE")
const vision = new Vision({ video: $("video"), img: $("mjpeg"), canvas: $("overlay"), empty: $("camEmpty"),
  onSign: () => {}, onObject: () => {}, onColor: () => {} });
async function camera(src) {
  $("camSrc").value = src;
  try { await vision.start(src); } catch (e) { logLine("❌ " + t("sh.cam") + ": " + e.message); vision.stop(); vision.source = "off"; $("camSrc").value = "off"; }
}
$("camSrc").onchange = () => camera($("camSrc").value);
async function seeNow(cue) {
  const sig = ctl.signal;
  cue = cue || CUES.cues.find((c) => c.action === "vision") || {};
  if (vision.source === "off") {
    setReply(t("sh.camwait"));
    await camera(STATUS.camera ? "robot" : "webcam");
    await sleep(2000, sig);   // give the detector a few frames
  }
  if (sig.aborted) return;
  const text = vision.source === "off" ? (EN && cue.answer_en ? cue.answer_en : cue.answer) || t("see.nothing") : vision.describe();
  logLine("👁 " + text);
  await Promise.all([speak(text, sig), gesture(cue.gesture, sig)]);
}
$("see").onclick = () => seeNow();
// "Suskaičiuok" / "Kiek pirštų?": the camera counts, no AI and no internet needed.
async function countNow(what) {
  ctl.abort(); ctl = new AbortController();
  if (audio) audio.pause();
  const sig = ctl.signal;
  if (vision.source === "off") {
    setReply(t("sh.camwait"));
    await camera(STATUS.camera ? "robot" : "webcam");
    await sleep(2000, sig);
  }
  if (sig.aborted) return;
  const text = vision.source === "off" ? t("see.nothing") : what === "fingers" ? vision.fingersText() : vision.countText();
  logLine((what === "fingers" ? "✋ " : "🔢 ") + text);
  await speak(text, sig);
}
$("countObj").onclick = () => countNow("objects");

// ---------------------------------------------------------------- Neuron Vision: one frame -> AI model -> spoken answer
function nvPaint() {
  document.querySelectorAll("#nvRoles button").forEach((b) => b.classList.toggle("on", b.dataset.role === NV.role));
  document.querySelectorAll("#nvVoices button").forEach((b) => b.classList.toggle("on", b.dataset.fx === NV.fx));
  $("nvTaught").textContent = NV.taught.length ? t("nv.taught", { list: NV.taught.map((x) => x.name).join(", ") }) : "";
  try { localStorage.setItem("r1nv", JSON.stringify({ role: NV.role, fx: NV.fx })); } catch (e) { /* private mode */ }
}
document.querySelectorAll("#nvRoles button").forEach((b) => (b.onclick = () => { NV.role = b.dataset.role; NV.fx = ROLE_VOICE[NV.role]; nvPaint(); }));
document.querySelectorAll("#nvVoices button").forEach((b) => (b.onclick = () => { NV.fx = b.dataset.fx; nvPaint(); }));
function nvFrame() {   // the current camera picture as a JPEG, not mirrored, longest side 768 px
  const el = vision.source === "robot" ? $("mjpeg") : $("video");
  const w = el.videoWidth || el.naturalWidth, h = el.videoHeight || el.naturalHeight;
  if (!w || !h) return null;
  const k = Math.min(1, 768 / Math.max(w, h));
  const c = document.createElement("canvas"); c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext("2d").drawImage(el, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.8);
}
async function nvCamera(sig) {
  if (vision.source !== "off") return;
  setReply(t("sh.camwait"));
  await camera(STATUS.camera ? "robot" : "webcam");
  await sleep(1500, sig);
}
async function nvAsk(task, question) {
  if (NV.busy) return;
  ctl.abort(); ctl = new AbortController();
  if (audio) audio.pause();
  const sig = ctl.signal;
  NV.busy = true; document.querySelectorAll("#nvTasks button").forEach((b) => (b.disabled = true));
  try {
    await nvCamera(sig);
    if (sig.aborted) return;
    const image = nvFrame();
    if (!image) { setReply(t("nv.nocam")); return; }
    setReply(t("nv.looking"));
    let out;
    try {
      out = await api("/api/see", { image, role: NV.role, task, question: question || "", taught: NV.taught, language: EN ? "English" : "Lithuanian" });
    } catch (e) { logLine("❌ 👁 " + srv(e.message)); setReply(t("nv.err")); return; }
    if (sig.aborted) return;
    if (out.mock || !out.reply) { $("nvNote").hidden = false; $("nvNote").textContent = t("nv.nokey"); setReply(t("nv.nokey")); return; }
    logLine("👁 " + task + " · " + out.reply);
    await speak(out.reply, sig);
  } finally { NV.busy = false; document.querySelectorAll("#nvTasks button").forEach((b) => (b.disabled = false)); }
}
document.querySelectorAll("#nvTasks button").forEach((b) => (b.onclick = () => nvAsk(b.dataset.task)));
$("nvTeach").onclick = async () => {
  const name = $("nvName").value.trim().slice(0, 60);
  if (!name) { $("nvName").focus(); return; }
  ctl.abort(); ctl = new AbortController();
  const sig = ctl.signal;
  await nvCamera(sig);
  const image = nvFrame();
  if (!image) { setReply(t("nv.nocam")); return; }
  NV.taught = NV.taught.filter((x) => x.name !== name).concat([{ name, image }]).slice(-4);   // kept in this tab only
  $("nvName").value = ""; nvPaint();
  logLine("🎓 " + name);
  await speak(t("nv.taught.said", { name }), sig);
};
$("nvName").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") $("nvTeach").click(); });
$("nvForget").onclick = () => { NV.taught = []; nvPaint(); };
nvPaint();
$("countFing").onclick = () => countNow("fingers");

// ---------------------------------------------------------------- cue cards (offline)
async function playCue(cue) {
  if (!cue) return;
  ctl.abort(); ctl = new AbortController();
  if (audio) audio.pause();
  const sig = ctl.signal;
  document.querySelectorAll("#cues button").forEach((b) => b.classList.toggle("on", b.dataset.id === cue.id));
  logLine("🃏 " + (cue.id || "cue"));
  if (cue.action === "vision") return seeNow(cue);
  const text = EN && cue.answer_en ? cue.answer_en : cue.answer || "";
  await Promise.all([speak(text, sig), gesture(cue.gesture, sig)]);
}
function buildCues() {
  const box = $("cues"); box.innerHTML = "";
  CUES.cues.forEach((c, i) => {
    const b = document.createElement("button"); b.type = "button"; b.dataset.id = c.id;
    const n = document.createElement("span"); n.className = "n"; n.textContent = i + 1;
    const q = document.createElement("span"); q.textContent = EN && c.question_en ? c.question_en : c.question;
    b.append(n, q); b.onclick = () => playCue(c); box.appendChild(b);
  });
  $("draft").hidden = !CUES.draft;
  const g = $("gestures"); g.innerHTML = "";
  for (const name of CUES.gestures) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = t("sh.g." + name); b.title = name;
    b.onclick = () => { ctl.abort(); ctl = new AbortController(); gesture(name, ctl.signal); };
    g.appendChild(b);
  }
}

// ---------------------------------------------------------------- what was said → STOP, card, greeting, AI
const route = (text) => routeWith(text, CUES);
const stripWake = (text) => stripWakeWith(text, CUES.wake_words);
async function handle(text) {
  text = String(text || "").trim();
  if (!text) return;
  setHeard(text);
  const r = route(text);
  if (r.kind === "stop") return stopAll(text);   // never reaches the AI
  if (r.kind === "cue") return playCue(r.cue);
  if (r.kind === "count") return countNow(r.what);
  ctl.abort(); ctl = new AbortController();
  const sig = ctl.signal;
  setReply(t("sh.waiting"));
  let out;
  try {
    out = await api("/api/ai", { text, persona: "show", history: history.slice(-10), language: EN ? "English" : "Lithuanian" });
  } catch (e) {
    logLine("❌ AI: " + srv(e.message));
    out = { reply: (EN ? CUES.fallback.en : CUES.fallback.lt) || "…" };
  }
  if (sig.aborted) return;
  if (out.stop) return stopAll(text);
  history.push({ role: "user", content: text }, { role: "assistant", content: JSON.stringify({ reply: out.reply }) });
  logLine("🤖 " + (out.mock ? "(fallback) " : "") + (out.reply || ""));
  await Promise.all([speak(out.reply, sig), gesture(out.command, sig)]);
}
$("typed").addEventListener("keydown", (e) => { if (e.key === "Enter") { const v = $("typed").value; $("typed").value = ""; handle(v); } });

// ---------------------------------------------------------------- voice in (Chrome speech recognition)
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, recMode = null, holdText = "", awakeUntil = 0;
function micNote(s) { $("micNote").hidden = !s; $("micNote").textContent = s || ""; }
function showWake() {
  const on = $("handsfree").checked;
  $("wake").hidden = !on;
  $("wake").textContent = awakeUntil > Date.now() ? t("sh.awake") : t("sh.wake");
}
function startRec(mode) {
  if (!SR) { micNote(t("sh.nomic")); return false; }
  if (rec) { rec.onend = null; try { rec.abort(); } catch (e) { /* already gone */ } rec = null; }
  recMode = mode; holdText = "";
  const r = new SR(); rec = r;
  r.lang = SPEECH_LANG; r.interimResults = true; r.continuous = mode === "free";
  r.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const txt = e.results[i][0].transcript;
      if (said(txt, CUES.stop_words)) { setHeard(txt); stopAll(txt); continue; }   // STOP even before the sentence ends
      if (mode === "hold") { setHeard(txt); if (e.results[i].isFinal) holdText += " " + txt; continue; }
      if (!e.results[i].isFinal) continue;
      const rest = stripWake(txt);
      if (rest === null && awakeUntil > Date.now()) { awakeUntil = 0; showWake(); handle(txt); }
      else if (rest === "") { awakeUntil = Date.now() + 8000; showWake(); setHeard(txt); setTimeout(showWake, 8100); }
      else if (rest) { awakeUntil = 0; showWake(); handle(rest); }
    }
  };
  r.onerror = (e) => { if (e.error === "network") micNote(t("sh.net")); else if (e.error !== "no-speech" && e.error !== "aborted") micNote(t("sh.micerr", { e: e.error })); };
  r.onend = () => {
    if (rec !== r) return;
    rec = null;
    if (mode === "hold") {
      $("mic").classList.remove("rec"); $("mic").textContent = t("sh.hold"); handle(holdText);
      if ($("handsfree").checked) setTimeout(() => { if (!rec) startRec("free"); }, 300);
    } else if ($("handsfree").checked) setTimeout(() => { if (!rec && $("handsfree").checked) startRec("free"); }, 300);
  };
  try { r.start(); } catch (e) { micNote(t("sh.micerr", { e: e.message })); rec = null; return false; }
  micNote("");
  return true;
}
const mic = $("mic");
mic.addEventListener("pointerdown", (e) => {
  e.preventDefault(); mic.setPointerCapture(e.pointerId);
  if (audio) audio.pause();
  if (startRec("hold")) { mic.classList.add("rec"); mic.textContent = t("sh.holding"); }
});
const release = () => { if (rec && recMode === "hold") rec.stop(); };
mic.addEventListener("pointerup", release);
mic.addEventListener("pointercancel", release);
mic.addEventListener("contextmenu", (e) => e.preventDefault());
$("handsfree").onchange = () => {
  showWake();
  if ($("handsfree").checked) startRec("free");
  else if (rec && recMode === "free") { const r = rec; rec = null; r.onend = null; r.abort(); }
};

// ---------------------------------------------------------------- volume + voice preparation
try { const v = localStorage.getItem("r1showvol"); if (v !== null) $("vol").value = v; } catch (e) { /* private mode */ }
$("vol").oninput = () => { if (audio) audio.volume = volume(); try { localStorage.setItem("r1showvol", $("vol").value); } catch (e) { /* private mode */ } };
$("warm").onclick = async () => {
  // One request per line: the server keeps every line it made, so the cards speak later with no internet.
  const lines = [...CUES.cues.map((c) => EN && c.answer_en ? c.answer_en : c.answer), EN ? CUES.greeting.answer_en : CUES.greeting.answer,
    EN ? CUES.fallback.en : CUES.fallback.lt].filter(Boolean);
  let n = 0, err = "";
  $("warm").disabled = true;
  for (const line of lines) {
    const r = await fetch("/api/tts?text=" + encodeURIComponent(line)).catch(() => null);
    if (r && r.ok) n++; else err = r ? String(r.status) : "offline";
    $("warmNote").textContent = t("sh.warm.n", { n, m: lines.length }) + (err ? " · " + t("sh.warm.fail", { e: err }) : "");
  }
  $("warm").disabled = false;
};

// ---------------------------------------------------------------- start
$("langBox").replaceWith(langSwitch(async () => { await stopAll(); return true; }));
(async () => {
  try {
    [CUES, LIB, STATUS] = await Promise.all([api("/api/show/cues"), api("/api/library"), api("/api/status")]);
  } catch (e) { setReply("❌ " + srv(e.message)); return; }
  buildCues();
  $("aiNote").textContent = STATUS.ai_key ? t("sh.ai.on") : t("sh.ai.off");
  if (!STATUS.ai_key) { $("nvNote").hidden = false; $("nvNote").textContent = t("nv.nokey"); }
  $("warm").hidden = !STATUS.eleven;
  if (CUES.dropped && CUES.dropped.length) logLine("⚠️ not whitelisted, ignored: " + CUES.dropped.join(", "));
  if (!SR) micNote(t("sh.nomic"));
  showWake();
  try { R = new Robot3D($("stage3d")); await R.load("model/r1.json"); } catch (e) { logLine("3D: " + e.message); }
  window.__show = { route, said, handle, playCue, stopAll, gesture, seeNow, get cues() { return CUES; } };   // for QA in the console
})();
