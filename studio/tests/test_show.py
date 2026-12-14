"""R1 Show (show.html): cue cards, STOP words, the show persona's whitelist, the AI with no key. Real HTTP, fake robot.

    ~/r1/sim/.venv/bin/python -m unittest discover -s ~/r1/studio/tests
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
os.environ.setdefault("R1_DATA", os.path.join(tempfile.mkdtemp(), "data"))
import server  # noqa: E402
r1ctl = server.r1ctl
WEB = os.path.join(os.path.dirname(HERE), "web")

srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()

# Hard line from Kris's brief: never on the show whitelist.
FORBIDDEN_NAMES = {"party", "hello"}  # hello = factory preset #27 + an English voice line on a real robot
REQUIRED = {"wave_demo", "shrug", "thumbs_up_both", "bow"}


def call(path, body=None, ok=True, raw=False):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (PORT, path), data=data)
    try:
        r = urllib.request.urlopen(req, timeout=20)
        out = r.read()
    except urllib.error.HTTPError as e:
        if ok:
            raise AssertionError("%s → %s %s" % (path, e.code, e.read()))
        return e.code
    return out if raw else json.loads(out)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        return None


def status_of(path):
    opener = urllib.request.build_opener(NoRedirect)
    try:
        r = opener.open("http://127.0.0.1:%d%s" % (PORT, path), timeout=10)
        return r.status, None
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Location")


class Base(unittest.TestCase):
    def setUp(self):
        server.STATE.update(live=False, robot=None, pin=None, armed=0, bridge=None)
        self.real_llm, self.real_secret = r1ctl.llm_reply, r1ctl.read_secret
        self.llm_calls = []
        # No Anthropic key in tests, whatever this machine has. ElevenLabs is never called here.
        r1ctl.read_secret = lambda env, path: "" if "ANTHROPIC" in env or "ELEVEN" in env else self.real_secret(env, path)

    def tearDown(self):
        r1ctl.llm_reply, r1ctl.read_secret = self.real_llm, self.real_secret
        server.STATE.update(live=False, armed=0)
        server.PLAYER.stop()

    def spy_llm(self, reply=None):
        def fake(cfg, persona, history, text, key):
            self.llm_calls.append(text)
            return dict(reply or {"reply": "ok", "emotion": None, "command": None})
        r1ctl.llm_reply = fake


class Cues(Base):
    def test_cues_load_over_http(self):
        c = call("/api/show/cues")
        self.assertTrue(c["draft"], "starter cards must stay marked as drafts until Kris edits them")
        self.assertEqual(len(c["cues"]), 8)
        self.assertEqual(c["dropped"], [], "a card names a gesture that is not on the whitelist")
        self.assertTrue(c["dry_run_only"])
        ids = {x["id"] for x in c["cues"]}
        self.assertEqual(ids, {"who", "can", "built", "danger", "kids", "joke", "see", "bye"})
        self.assertIn("stok", c["stop_words"])
        self.assertTrue(c["wake_words"])
        self.assertTrue(c["fallback"]["lt"])

    def test_every_answer_is_short_lithuanian_and_has_no_em_dash(self):
        c = server.show_cues()
        lines = [x["answer"] for x in c["cues"]] + [c["greeting"]["answer"], c["fallback"]["lt"]]
        lines_en = [x["answer_en"] for x in c["cues"]] + [c["greeting"]["answer_en"], c["fallback"]["en"]]
        for a in lines + lines_en:
            self.assertNotIn("—", a, a)
            body = re.sub(r"^\w+!\s*", "", a)  # a one-word "Labas!" / "Hi!" opener is a greeting, not a sentence
            self.assertLessEqual(len([s for s in re.split(r"[.!?]+", body) if s.strip()]), 2, a)
        lt = "".join(lines)
        self.assertTrue(set("ąčęėįšųūž") & set(lt), "answers should be Lithuanian")
        for x in c["cues"]:
            self.assertTrue(x.get("keywords"), x["id"])
            self.assertTrue(x.get("question"), x["id"])

    def test_voice_card_says_whose_voice_it_is(self):
        built = next(x for x in server.show_cues()["cues"] if x["id"] == "built")
        self.assertIn("Kriso balsu", built["answer"])
        self.assertIn("dirbtinio intelekto sukurta kopija", built["answer"])
        self.assertTrue(server.said("Kieno tavo balsas?", built["keywords"]))

    def test_voice_clone_is_disclosed_up_front(self):
        c = server.show_cues()
        who = next(x for x in c["cues"] if x["id"] == "who")
        for a in (c["greeting"]["answer"], c["greeting"]["answer_en"], who["answer"], who["answer_en"], c["persona"]["greeting"]):
            self.assertRegex(a, r"Kriso bals[ou]|Kris's voice", a)
        self.assertIn("dirbtinio intelekto sukurta kopija", c["greeting"]["answer"])
        self.assertIn("AI-made copy", c["greeting"]["answer_en"])
        self.assertEqual(c["persona"]["greeting"], c["greeting"]["answer"])

    def test_no_single_word_keywords_that_steal_sentences(self):
        c = server.show_cues()
        banned = {"pavojingas", "dangerous", "joke", "hi", "hey", "bye"}
        kws = [k for x in c["cues"] + [c["greeting"], c["wave"]] for k in x.get("keywords", [])]
        self.assertFalse(banned & {server.norm(k) for k in kws})
        self.assertNotIn("ar vienas", [server.norm(w) for w in c["wake_words"]])

    def test_wave_and_greeting_use_wave_demo_never_hello(self):
        c = server.show_cues()
        self.assertEqual(c["wave"]["gesture"], "wave_demo")
        for x in c["cues"] + [c["greeting"], c["wave"]]:
            self.assertNotEqual(x.get("gesture"), "hello", x.get("id", "greeting/wave"))
        self.assertEqual(c["dropped"], [])

    def test_yaml_files_have_no_em_dash(self):
        folder = r1ctl.find_item("agents", "show")
        for n in ("cues.yaml", "persona.yaml"):
            with open(os.path.join(folder, n), encoding="utf-8") as f:
                self.assertNotIn("—", f.read(), n)

    def test_unlisted_gesture_in_a_card_is_dropped_by_the_server(self):
        real = r1ctl.load_yaml

        def patched(path):
            doc = real(path)
            if path.endswith("cues.yaml"):
                doc["cues"][0]["gesture"] = "party"
            return doc
        r1ctl.load_yaml = patched
        try:
            c = call("/api/show/cues")
        finally:
            r1ctl.load_yaml = real
        self.assertEqual(c["dropped"], ["party"])
        self.assertNotIn("gesture", c["cues"][0])

    def test_page_is_served_in_the_simulator(self):
        html = call("/show.html", raw=True).decode()
        self.assertIn("js/show.js", html)
        self.assertEqual(status_of("/show")[0], 302)

    def test_live_server_sends_the_show_page_to_r1_remote(self):
        server.STATE["live"] = True
        for p in ("/show.html", "/show"):
            code, where = status_of(p)
            self.assertEqual((code, where), (302, "/phone.html"), p)


class StopWords(Base):
    def test_stop_word_short_circuits_before_the_ai(self):
        self.spy_llm()
        server.STATE["armed"] = 1e12  # pretend armed: a spoken stop must disarm
        for text in ("Stok!", "R1, sustok", "STOP", "stop please"):
            out = call("/api/ai", {"text": text, "persona": "show"})
            self.assertTrue(out.get("stop"), text)
            self.assertEqual(out["command"], None)
        self.assertEqual(self.llm_calls, [], "a stop word reached the AI")
        self.assertEqual(server.STATE["armed"], 0)
        self.assertTrue(any("STOP" in e["line"] for e in server.STATE["log"]))

    def test_stop_inside_another_word_is_not_a_stop(self):
        self.spy_llm()
        out = call("/api/ai", {"text": "Ko stokoja mokyklos?", "persona": "show"})
        self.assertFalse(out.get("stop"))
        self.assertEqual(self.llm_calls, ["Ko stokoja mokyklos?"])

    def test_other_personas_keep_their_old_behaviour(self):
        self.spy_llm()
        out = call("/api/ai", {"text": "stop", "persona": "host"})
        self.assertFalse(out.get("stop"))
        self.assertEqual(len(self.llm_calls), 1)

    def test_lithuanian_letters_fold(self):
        self.assertEqual(server.norm("Ką MATAI, R1?"), "ka matai r1")
        self.assertEqual(server.said("Labas, kas tu esi?", ["labas", "kas tu esi"]), "kas tu esi")
        self.assertIsNone(server.said("stokoja", ["stok"]))


class Whitelist(Base):
    def persona(self):
        return r1ctl.load_yaml(os.path.join(r1ctl.find_item("agents", "show"), "persona.yaml"))

    def test_whitelist_is_the_agreed_arms_only_list(self):
        cmds = self.persona()["commands"]
        names = set(cmds) | {v for v in cmds.values() if isinstance(v, str)}
        self.assertTrue(REQUIRED <= set(cmds), REQUIRED - set(cmds))
        self.assertGreaterEqual(len(cmds), 6)
        self.assertLessEqual(len(cmds), len(REQUIRED) + 3, "at most 3 extra moves")
        self.assertFalse(names & FORBIDDEN_NAMES, names & FORBIDDEN_NAMES)
        self.assertFalse([n for n in names if n.startswith("joga")], "no yoga files")
        for k, v in cmds.items():
            self.assertIsInstance(v, str, "%s: whitelist entries name one library move, no inline steps" % k)

    def test_every_move_is_arms_only_and_cleared(self):
        for name, target in self.persona()["commands"].items():
            for kind, arg in server.leaves([{"dance": target}]):
                self.assertNotIn(kind, ("fsm", "loco", "arm_pose", "ai"), "%s plays %s" % (name, kind))
                if kind == "arm_preset":
                    self.assertIn(int(arg), (27, 99), "%s: only the handshake gesture and its release" % name)
                if kind == "arm_traj":
                    f = arg if isinstance(arg, str) else arg["file"]
                    self.assertTrue(server.cleared(f), "%s: %s did not pass the body check" % (name, f))

    def test_gestures_dry_run_and_touch_no_robot_program(self):
        bin_dir = tempfile.mkdtemp()
        marks = os.path.join(bin_dir, "ran")
        real_cfg = r1ctl.config
        for n in ("r1_arm", "r1_hand", "r1_say", "r1_loco_client", "r1_arm_action_example"):
            p = os.path.join(bin_dir, n)
            with open(p, "w") as f:
                f.write('#!/bin/bash\necho "%s $@" >> %s\n' % (n, marks))
            os.chmod(p, 0o755)
        r1ctl.config = lambda: dict(real_cfg(), bin=bin_dir, sdk_bin=bin_dir)
        try:
            for name in call("/api/show/cues")["gestures"]:
                r = call("/api/step", {"step": {"dance": name}, "live": True})  # the page sends live:false; even true stays dry
                self.assertFalse(r["live"], name)
        finally:
            r1ctl.config = real_cfg
        self.assertFalse(os.path.exists(marks), "a gesture reached a robot program")
        shutil.rmtree(bin_dir, ignore_errors=True)


class AiNoKey(Base):
    def test_show_persona_in_mock_mode_replies_with_the_fallback(self):
        out = call("/api/ai", {"text": "Kokia šiandien diena?", "persona": "show"})
        self.assertTrue(out["mock"])
        self.assertEqual(out["reply"], server.show_cues()["fallback"]["lt"])
        self.assertNotIn("(mock)", out["reply"])
        out = call("/api/ai", {"text": "What day is it?", "persona": "show", "language": "English"})
        self.assertEqual(out["reply"], server.show_cues()["fallback"]["en"])

    def test_non_string_command_from_the_model_cannot_raise(self):
        for bad in ([], ["bow"], {"a": 1}, 7, True):
            self.spy_llm({"reply": "ok", "emotion": None, "command": bad})
            self.assertIsNone(call("/api/ai", {"text": "hi", "persona": "show"})["command"], repr(bad))

    def test_mock_can_still_pick_a_whitelisted_move(self):
        out = call("/api/ai", {"text": "please bow", "persona": "show"})
        self.assertEqual(out["command"], "bow")

    def test_server_drops_any_command_off_the_whitelist(self):
        for bad in ("party", "walk_off", "joga_l3"):
            self.spy_llm({"reply": "Sure!", "emotion": None, "command": bad})
            self.assertIsNone(call("/api/ai", {"text": "dance", "persona": "show"})["command"], bad)


@unittest.skipUnless(shutil.which("node"), "node not installed")
class PageRouting(unittest.TestCase):
    """The page's own router (js/showroute.js) in Node, against the real cues.yaml."""

    def run_js(self, cases):
        cues = server.show_cues()
        script = """
import { route, stripWake, norm, fingerCount, plural } from %s;
const cues = %s, cases = %s, out = {};
for (const c of cases) { const r = route(c, cues); out[c] = r.kind === "cue" ? "cue:" + r.cue.id : r.kind === "count" ? "count:" + r.what : r.kind; }
// a fake hand: wrist at 0,0; ext = [thumb, index, middle, ring, little] raised or not
const hand = (ext) => { const l = Array.from({ length: 21 }, () => ({ x: 0, y: 0 }));
  l[17] = { x: 1, y: 1 }; l[2] = { x: -0.5, y: 0.5 }; l[4] = ext[0] ? { x: -2, y: 1 } : { x: 0.5, y: 1 };
  [[8, 6], [12, 10], [16, 14], [20, 18]].forEach(([tip, pip], i) => { l[pip] = { x: i, y: 1 }; l[tip] = { x: i, y: ext[i + 1] ? 2 : 0.5 }; });
  return l; };
out.__fingers = [fingerCount(null), fingerCount([hand([1, 1, 1, 1, 1])]), fingerCount([hand([0, 0, 0, 0, 0])]),
  fingerCount([hand([0, 1, 1, 0, 0])]), fingerCount([hand([1, 1, 1, 1, 1]), hand([1, 1, 1, 1, 1])])];
out.__plural = [1, 2, 10, 11, 21, 22].map((n) => plural(n, "pirštą", "pirštus", "pirštų"));
out.__wake = [stripWake("R1, kas tu esi?", cues.wake_words), stripWake("er vienas", cues.wake_words), stripWake("kas tu esi", cues.wake_words)];
out.__norm = norm("Ką MATAI, R1?");
console.log(JSON.stringify(out));
""" % (json.dumps("file://" + os.path.join(WEB, "js", "showroute.js")), json.dumps(cues), json.dumps(cases))
        with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False) as f:
            f.write(script)
        try:
            return json.loads(subprocess.run(["node", f.name], capture_output=True, text=True, timeout=30, check=True).stdout)
        finally:
            os.remove(f.name)

    def test_long_sentences_do_not_trigger_a_card(self):
        out = self.run_js(["Ar dirbtinis intelektas pavojingas?", "Labas, papasakok apie ateitį", "Ką gali pasakyti apie robotų ateitį?",
                           "Kodėl vaikai mokosi programuoti?", "Kas tu esi?", "Ar tu pavojingas?", "Papasakok anekdotą",
                           "Ko mokosi vaikai?", "Atsisveikink", "Kokie jūsų planai ateičiai?", "Pamojuok", "Bye bye"])
        for s in ("Ar dirbtinis intelektas pavojingas?", "Labas, papasakok apie ateitį", "Ką gali pasakyti apie robotų ateitį?",
                  "Kodėl vaikai mokosi programuoti?", "Kokie jūsų planai ateičiai?", "Bye bye"):
            self.assertEqual(out[s], "ai", s)
        self.assertEqual(out["Kas tu esi?"], "cue:who")
        self.assertEqual(out["Ar tu pavojingas?"], "cue:danger")
        self.assertEqual(out["Papasakok anekdotą"], "cue:joke")
        self.assertEqual(out["Ko mokosi vaikai?"], "cue:kids")
        self.assertEqual(out["Atsisveikink"], "cue:bye")
        self.assertEqual(out["Pamojuok"], "cue:wave")

    def test_stop_first_then_cards_then_ai(self):
        out = self.run_js(["Labas, kas tu esi?", "Stok, kas tu esi?", "ką matai?", "Pamojuok!", "Labas!", "Ar tu pavojingas?",
                           "Kieno tavo balsas?", "Papasakok anekdotą", "Kokia šiandien diena?", "Ko stokoja mokyklos?", "sustok"])
        self.assertEqual(out["Labas, kas tu esi?"], "cue:who")
        self.assertEqual(out["Stok, kas tu esi?"], "stop")
        self.assertEqual(out["sustok"], "stop")
        self.assertEqual(out["ką matai?"], "cue:see")
        self.assertEqual(out["Pamojuok!"], "cue:wave")
        self.assertEqual(out["Labas!"], "cue:greeting")
        self.assertEqual(out["Ar tu pavojingas?"], "cue:danger")
        self.assertEqual(out["Kieno tavo balsas?"], "cue:built")
        self.assertEqual(out["Papasakok anekdotą"], "cue:joke")
        self.assertEqual(out["Kokia šiandien diena?"], "ai")
        self.assertEqual(out["Ko stokoja mokyklos?"], "ai")
        self.assertEqual(out["__wake"], ["kas tu esi?", "", None])
        self.assertEqual(out["__norm"], server.norm("Ką MATAI, R1?"), "page and server fold text differently")

    def test_counting_questions_go_to_the_camera(self):
        out = self.run_js(["Kiek pirštų rodau?", "How many fingers?", "Suskaičiuok daiktus", "Kiek daiktų ant stalo?",
                           "Kiek tau metų?", "Stok, suskaičiuok"])
        self.assertEqual(out["Kiek pirštų rodau?"], "count:fingers")
        self.assertEqual(out["How many fingers?"], "count:fingers")
        self.assertEqual(out["Suskaičiuok daiktus"], "count:objects")
        self.assertEqual(out["Kiek daiktų ant stalo?"], "count:objects")
        self.assertEqual(out["Kiek tau metų?"], "ai")
        self.assertEqual(out["Stok, suskaičiuok"], "stop")
        self.assertEqual(out["__fingers"], [None, 5, 0, 2, 10])
        self.assertEqual(out["__plural"], ["pirštą", "pirštus", "pirštų", "pirštų", "pirštą", "pirštus"])


if __name__ == "__main__":
    unittest.main()
