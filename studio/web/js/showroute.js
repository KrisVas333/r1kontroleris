// R1 Show: what was said → STOP, a cue card, or the AI. No DOM here, so tests run it in Node (tests/test_show.py).
// norm() must fold text exactly like server.py norm(): lower case, ą→a, punctuation → spaces.
export function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

// The longest phrase heard as whole words, or null.
export function said(text, phrases) {
  const t0 = " " + norm(text) + " ";
  let best = null;
  for (const p of phrases || []) { const n = norm(p); if (n && t0.includes(" " + n + " ") && (!best || n.length > norm(best).length)) best = p; }
  return best;
}

// STOP words win over everything. Otherwise the card (or wave / greeting) with the longest matching phrase wins.
export function route(text, cues) {
  if (said(text, (cues && cues.stop_words) || ["stop", "stok", "sustok"])) return { kind: "stop" };
  const options = [];
  for (const c of cues.cues || []) options.push([c, c.keywords]);
  if (cues.wave && cues.wave.keywords) options.push([{ id: "wave", gesture: "wave_demo", answer: "", ...cues.wave }, cues.wave.keywords]);
  if (cues.greeting && cues.greeting.keywords) options.push([{ id: "greeting", ...cues.greeting }, cues.greeting.keywords]);
  // A card fires only if the matched phrase covers at least half of the sentence's words ("Labas, papasakok apie ateitį" is not a greeting).
  const total = norm(text).split(" ").filter(Boolean).length;
  let best = null, len = 0;
  for (const [c, kws] of options) {
    const hit = said(text, kws);
    if (!hit) continue;
    const words = norm(hit).split(" ").length;
    if (words * 2 >= total && norm(hit).length > len) { best = c; len = norm(hit).length; }
  }
  if (best) return { kind: "cue", cue: best };
  // No card matched: a counting question goes to the camera, not the AI.
  if (said(text, COUNT_FINGERS)) return { kind: "count", what: "fingers" };
  if (said(text, COUNT_OBJECTS)) return { kind: "count", what: "objects" };
  return { kind: "ai" };
}

const COUNT_FINGERS = ["pirštų", "pirštus", "pirštai", "fingers"];
const COUNT_OBJECTS = ["suskaičiuok", "skaičiuok", "kiek daiktų", "kiek žmonių", "kiek matai", "how many", "count"];

// Lithuanian number agreement: 1 pirštą · 2 pirštus · 10 pirštų · 21 pirštą. English: pass the plural as both few and many.
export function plural(n, one, few, many) {
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return one;
  return d >= 2 && (h < 10 || h >= 20) ? few : many;
}

// Raised fingers on all hands in view. hands = MediaPipe hand landmarks (21 points each); null when no hand.
export function fingerCount(hands) {
  if (!hands || !hands.length) return null;
  let n = 0;
  for (const l of hands) {
    const d = (a, b) => Math.hypot(l[a].x - l[b].x, l[a].y - l[b].y);
    for (const [tip, pip] of [[8, 6], [12, 10], [16, 14], [20, 18]]) if (d(tip, 0) > d(pip, 0) * 1.1) n++;
    if (d(4, 17) > d(2, 17) * 1.15) n++;   // thumb: tip well away from the little-finger knuckle
  }
  return n;
}

// Hands-free: "" = only the wake word was said, text = what follows it, null = no wake word at the start.
export function stripWake(text, wakeWords) {
  const n = norm(text);
  for (const w of [...(wakeWords || [])].sort((a, b) => norm(b).length - norm(a).length)) {
    const k = norm(w); if (!k) continue;
    if (n === k) return "";
    if (n.startsWith(k + " ")) {   // give back the original words (with Lithuanian letters) after the wake word
      const words = String(text).trim().split(/\s+/);
      for (let i = 1; i <= words.length; i++) {
        const pre = norm(words.slice(0, i).join(" "));
        if (pre === k) return words.slice(i).join(" ").replace(/^[\s,.:;!?-]+/, "");
        if (pre.length > k.length) break;
      }
      return n.slice(k.length + 1);
    }
  }
  return null;
}
