/**
 * Voice: bridges the speech sidecar (local STT/TTS) with the monk and the browser.
 *
 * Turn-taking:
 *   - STT "start" while the monk is audible  -> duck the monk's voice
 *   - real words (>= 2, not an echo of the monk) -> barge in: stop playback, ask the
 *     browser how much was heard, interrupt the monk
 *   - STT "final" -> wait a short grace period for the visitor to continue, then send
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./state.ts";

const SPEECH_PORT = Number(process.env.ZEN_SPEECH_PORT ?? 47471);
const SPEECH_DIR = process.env.ZEN_SPEECH_DIR ?? join(import.meta.dir, "..", "..", "speech");
/** How long to wait for more after the visitor pauses. A finished sentence ends the turn
 * sooner; a trailing fragment ("People can use…") waits longer for the rest. */
// (The speech process has already waited ~0.55 s of silence before calling it a pause.)
const graceFor = (text: string) => (/[.?!]["')\]]*$/.test(text.trim()) ? 600 : 1400);
const log = (...a: unknown[]) => console.log("[voice]", ...a);

type SpeechMsg =
  | { type: "ready" }
  | { type: "stt"; kind: "start" | "preview" | "final"; text: string; utt?: number }
  | { type: "audio"; id: string; sr: number; pcm: string; words: { w: string; s: number; e: number }[]; text: string }
  | { type: "spoken"; id: string };

let child: ChildProcess | undefined;
let up = false; // the child is listening
let dying: Promise<unknown> | undefined; // the last sidecar we stopped: resolves once it has let go of the port
let lastErr = ""; // the sidecar's last error line, to say why it stopped
let offline = false; // the models are known to be here: start without asking the Hub
let open = 0; // Voices in use; the sidecar only sleeps when there are none
let gone: () => void = () => {};

/** speech/fetch.py has just checked the models: later starts can skip the Hub. */
export function modelsHere(yes = true) {
  offline = yes;
}

/** Whether the sidecar is running, starting, or not there. */
export function sidecarState(): "asleep" | "waking" | "awake" {
  return !child ? "asleep" : up ? "awake" : "waking";
}

/** How many Voices are open (connected or connecting). */
export const openVoices = () => open;

/** Called when the sidecar exits without being asked to (e.g. it crashed). */
export function onSidecarGone(fn: () => void) {
  gone = fn;
}

// However the companion goes, the sidecar (gigabytes of models) goes with it.
process.on("exit", () => child?.kill());

/**
 * Python for the sidecar. A checkout uses speech/.venv; an install builds its own
 * environment with uv the first time voice is used (models download on first start).
 */
export async function python(status: (s: string) => void = () => {}): Promise<string> {
  if (process.env.ZEN_PYTHON) return process.env.ZEN_PYTHON;
  const local = join(SPEECH_DIR, ".venv", "bin", "python");
  if (existsSync(local)) return local;
  const venv = join(DATA_DIR, "speech-venv");
  const py = join(venv, "bin", "python");
  // The marker holds the requirements it was built from; new ones mean a fresh build.
  const want = readFileSync(join(SPEECH_DIR, "requirements.txt"), "utf8");
  if (!want.trim()) throw new Error("this zen install is missing its voice requirements; reinstall zen");
  const marker = join(venv, ".ready");
  if (existsSync(marker) && readFileSync(marker, "utf8") === want) return py;
  rmSync(venv, { recursive: true, force: true });
  // The app bundles its own uv; Homebrew installs depend on the uv formula.
  const uv = process.env.ZEN_UV ?? Bun.which("uv", { PATH: `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin` });
  if (!uv) throw new Error("uv is needed for voice: brew install uv");
  status("installing");
  const run = async (args: string[]) => {
    const p = Bun.spawn([uv, ...args], { env: { ...process.env, VIRTUAL_ENV: venv }, stdout: "inherit", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    process.stderr.write(err);
    if ((await p.exited) !== 0) throw new Error(`could not install the voice (uv ${args[0]}): ${err.trim().split("\n").pop() ?? ""}`);
  };
  await run(["venv", "--quiet", "--allow-existing", "--python", "3.12", venv]);
  await run(["pip", "install", "--quiet", "-r", join(SPEECH_DIR, "requirements.txt")]);
  writeFileSync(marker, want);
  return py;
}

/** Where the speech code lives (its helpers run from here too). */
export const speechDir = SPEECH_DIR;

/** Start the speech sidecar (models must already be downloaded, see prepare.ts) and wait until it listens. */
export async function ensureSidecar(status: (s: string) => void = () => {}): Promise<boolean> {
  await dying; // one put to sleep a moment ago may still answer on the port
  if (await reachable()) {
    up = !!child;
    return true;
  }
  if (!child) {
    const py = await python(status);
    status("waking");
    log("waking");
    lastErr = "";
    const c = (child = spawn(py, [join(SPEECH_DIR, "server.py")], {
      stdio: ["ignore", "inherit", "pipe"],
      env: {
        ...process.env,
        VIRTUAL_ENV: join(py, "..", ".."),
        // Python's caches go with our data, never into the app (a changed app is a "damaged" one).
        PYTHONPYCACHEPREFIX: join(DATA_DIR, "pycache"),
        ZEN_DATA_DIR: DATA_DIR,
        TOKENIZERS_PARALLELISM: "false",
        HF_HUB_DISABLE_PROGRESS_BARS: "1",
        HF_HUB_DISABLE_XET: "1",
        // Each start would otherwise ask the Hub about every model, slow or stuck on a bad network.
        ...(offline ? { HF_HUB_OFFLINE: "1" } : {}),
      },
    }));
    c.stderr?.on("data", (d: Buffer) => {
      process.stderr.write(d);
      for (const line of d.toString().split("\n")) if (/error|exception|failed/i.test(line)) lastErr = line.trim();
    });
    c.on("exit", () => {
      if (child !== c) return; // stopped on purpose
      child = undefined;
      up = false;
      gone();
    });
  }
  const c = child;
  for (let i = 0; i < 10 * 60 * 2; i++) {
    if (await reachable()) {
      up = child === c;
      return true;
    }
    if (child !== c) {
      // A start offline that fails may mean the models went missing: check them next time.
      if (offline && c.exitCode) offline = false;
      throw new Error(c.killed ? "the voice was put to sleep while waking" : `the voice stopped while waking${lastErr ? `: ${lastErr}` : ""}`);
    }
    await Bun.sleep(500);
  }
  throw new Error("the voice took too long to wake");
}

/**
 * Who the monk can sound like: the voices that ship with zen (speech/voice/voices.json),
 * plus any clip added on this Mac as <data>/voices/<id>.wav (with <id>.txt, what it says).
 */
export const DEFAULT_VOICE = "elder";
export function voices(): { id: string; name: string; note: string }[] {
  const bundled = (JSON.parse(readFileSync(join(SPEECH_DIR, "voice", "voices.json"), "utf8")) as { id: string; name: string; note: string }[]).map(
    ({ id, name, note }) => ({ id, name, note }),
  );
  const dir = join(DATA_DIR, "voices");
  const own = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /^[a-z0-9_-]+\.wav$/.test(f) && existsSync(join(dir, f.replace(/\.wav$/, ".txt"))))
        .map((f) => f.replace(/\.wav$/, ""))
        .filter((id) => !bundled.some((v) => v.id === id))
    : [];
  return [...bundled, ...own.map((id) => ({ id, name: id.replace(/[-_]/g, " "), note: "your own clip" }))];
}

async function reachable() {
  return new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${SPEECH_PORT}`);
    ws.onopen = () => (ws.close(), resolve(true));
    ws.onerror = () => resolve(false);
  });
}

/** Silence after a chunk, in seconds: a breath after a sentence, longer after a question or a paragraph. */
function pauseAfter(chunk: string, gap: string) {
  if (gap.includes("\n\n")) return 0.9;
  if (/\?["')\]]*$/.test(chunk.trim())) return 0.7;
  if (/[…]["')\]]*$/.test(chunk.trim())) return 0.6;
  return 0.45;
}

/** Stop the sidecar (if we started it); a later ensureSidecar waits until it's gone. */
export function stopSidecar() {
  const c = child;
  if (!c) return;
  child = undefined;
  up = false;
  dying = new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r(0) : c.once("exit", r)));
  c.kill();
}

const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/** Only sounds, no words ("mm", "hmm…", "mm-hmm", "uh"): someone listening or thinking, not an answer. */
const filler = (t: string) => {
  const w = words(t);
  return w.length > 0 && w.every((x) => /^(m+|h+m+|hm+|uh+|um+|ah+|oh+|er+m?|eh|huh|mhm)$/.test(x));
};

export class Voice {
  private ws?: WebSocket;
  private pending = ""; // finalized visitor speech not yet sent
  private committed = -1; // last utterance id sent to the monk; later finals for it are late echoes
  private graceTimer?: Timer;
  private chunkSeq = 0;
  private buffer = ""; // monk text not yet sent to TTS
  private audible = false; // browser is playing monk audio
  private barged = false;
  private recentMonk = new Set<string>(); // words the monk is saying in this reply, for echo rejection
  private recentPairs = new Set<string>(); // ...and their word pairs, in order
  private echoTurn = ""; // the reply those are from
  // His voice is actually sounding (the page's "voiced": up to his last word, not the pause
  // after it). Unknown until the page says (older pages don't): then "audible" stands in.
  private voiced?: boolean;
  private startedOverHim = false; // the stretch of speech being heard began while his voice sounded
  private aside = false; // what's pending is only a sound or a lone word over him
  private continuing = false; // they began again right after a send (see the "start" branch)
  private replyDone = true; // the monk's whole reply has been handed to the voice
  // The visitor paused, we sent their words, and they carried on before the monk said
  // anything: show it as one thought (the monk gets the rest as a follow-up).
  private lastSent = { text: "", at: 0 };
  private monkSpoke = false; // monk audio has gone out since the last send
  private prefix = "";
  private counted = false; // in `open`, keeping the sidecar awake

  constructor(
    private toBrowser: (msg: object) => void,
    private onUtterance: (text: string) => void,
    private onBarge: () => void,
    private voice = DEFAULT_VOICE,
  ) {}

  /** Wakes the sidecar if it's asleep; it stays awake until this Voice is closed. */
  async connect() {
    if (!this.counted) {
      this.counted = true;
      open++;
    }
    try {
      await ensureSidecar();
      await new Promise<void>((resolve, reject) => {
        this.ws = new WebSocket(`ws://127.0.0.1:${SPEECH_PORT}`);
        this.ws.onmessage = (e) => this.onSpeech(JSON.parse(String(e.data)) as SpeechMsg);
        this.ws.onopen = () => resolve();
        this.ws.onerror = () => reject(new Error("speech sidecar unreachable"));
      });
    } catch (e) {
      this.release(); // nobody closes a Voice that never connected
      throw e;
    }
  }

  private release() {
    if (!this.counted) return;
    this.counted = false;
    open--;
  }

  /** Sound like someone else from the next sentence on. */
  setVoice(id: string) {
    this.voice = id;
  }

  mic(pcm: Buffer) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pcm);
  }

  /** Browser reports whether monk audio is currently playing. */
  setAudible(on: boolean) {
    this.audible = on;
    if (!on) this.barged = false;
  }

  /** Browser reports whether his voice is sounding right now (see `voiced`). */
  setVoiced(on: boolean) {
    this.voiced = on;
  }

  private overHim() {
    return this.voiced ?? this.audible;
  }

  /**
   * The monk's own voice leaking into the mic. Matching single words is too loose (the
   * visitor uses "I", "the", "self" too), so for two or more words the word *pairs* must
   * follow what the monk is saying.
   */
  private isEcho(text: string) {
    const w = words(text);
    // Speech that began after his voice stopped can't be its echo, whatever the words.
    // (Not keyed on `audible`: the echo of his last words is heard after that goes off.)
    if (!w.length || !this.startedOverHim) return false;
    if (w.length === 1) return this.recentMonk.has(w[0]!);
    const pairs = w.slice(1).map((x, i) => `${w[i]} ${x}`);
    return pairs.filter((p) => this.recentPairs.has(p)).length / pairs.length >= 0.6;
  }

  private show(text: string) {
    this.toBrowser({ type: "hearing", text: (this.prefix + " " + text).trim() });
  }

  private onSpeech(m: SpeechMsg) {
    if (m.type === "audio") {
      // Echo is only ever of this reply: words from earlier ones say nothing.
      const turn = m.id.split(":")[0]!;
      if (turn !== this.echoTurn) {
        this.echoTurn = turn;
        this.recentMonk.clear();
        this.recentPairs.clear();
      }
      const sent = this.sentAt.get(m.id);
      if (sent) log(`speech ${m.id} ready in ${Date.now() - sent}ms`);
      const mw = words(m.text);
      mw.forEach((w, i) => {
        this.recentMonk.add(w);
        if (i) this.recentPairs.add(`${mw[i - 1]} ${w}`);
      });
      this.monkSpoke = true;
      this.toBrowser({ ...m, type: "audio" });
    } else if (m.type === "spoken") {
      this.toBrowser({ type: "spoken", id: m.id });
    } else if (m.type === "stt") {
      if (m.kind === "start") {
        // They're speaking (again): hold any send until this stretch is heard.
        clearTimeout(this.graceTimer);
        this.startedOverHim = this.overHim();
        if (this.audible) this.toBrowser({ type: "duck" });
        // Soon after their last words, before the monk said anything: maybe they weren't
        // done. Decided once real words come (a "hmm" isn't going on).
        this.continuing = !this.pending && !this.monkSpoke && Date.now() - this.lastSent.at < 3000;
        this.show(this.pending);
        return;
      }
      if (m.utt !== undefined && m.utt <= this.committed) return; // re-heard after it was already sent
      if (this.isEcho(m.text)) {
        // The monk's own voice leaking into the mic: forget it. What they'd said before it
        // still goes (or is let go) as it would have.
        if (m.kind === "final") {
          log("echo:", JSON.stringify(m.text));
          this.resume(m.utt);
        }
        return;
      }
      if (m.kind === "preview") {
        // Accurate text of the utterance so far, while it's still being spoken.
        this.show(m.text);
        if (this.continuing && words(m.text).some((w) => !filler(w))) this.carryOn();
        // Real words over the monk's voice: they mean to speak, stop talking.
        else if (this.audible && !this.barged && words(m.text).length - words(this.pending).length >= 2) this.barge();
        return;
      }
      // A final: the whole utterance so far, re-heard by the accurate model.
      if (!words(m.text).length) return this.resume(m.utt); // no words at all: nothing was said
      // Only a sound ("mm", "hmm…"), or one word said over him or while his reply is still
      // coming (a cough, a nod): not a turn, and no reason to stop him. Keep it, though: if
      // they go on, it was the start of a sentence (the next final carries it all); if not,
      // quietly let it go.
      const over = this.audible && !this.barged && (this.startedOverHim || !this.replyDone);
      if (filler(m.text) || (over && words(m.text).length < 2)) {
        log("aside:", JSON.stringify(m.text));
        this.pending = m.text.trim();
        this.aside = true;
        this.continuing = false;
        if (this.audible) this.toBrowser({ type: "unduck" });
        this.resume(m.utt);
        return;
      }
      this.aside = false;
      // Words: an answer. Said over his voice or in the pause after it, he stops for them.
      if (this.continuing && !this.monkSpoke) this.carryOn();
      else if (this.audible && !this.barged) this.barge();
      this.continuing = false;
      this.pending = m.text.trim();
      this.show(this.pending);
      this.resume(m.utt);
    }
  }

  /** After a final (or an echo, or nothing): what's pending goes on its way. Words are sent
   * after a moment's grace; an aside is let go if nothing follows; nothing is closed. */
  private resume(utt?: number) {
    clearTimeout(this.graceTimer);
    if (!this.pending) return this.commit(utt);
    if (!this.aside) return void (this.graceTimer = setTimeout(() => this.send(utt), graceFor(this.pending)));
    this.graceTimer = setTimeout(() => {
      this.pending = "";
      this.aside = false;
      this.commit(utt);
    }, 3000);
  }

  /** They weren't done: drop the reply the monk was about to give to the first half (he's
   * told nothing was heard) and take the whole thought as one. */
  private carryOn() {
    this.continuing = false;
    this.prefix = this.lastSent.text;
    this.lastSent.at = 0;
    this.barge();
  }

  /** The conversation was put away (rewind, begin again, forget): nothing half-heard carries over. */
  reset() {
    clearTimeout(this.graceTimer);
    this.pending = "";
    this.prefix = "";
    this.aside = false;
    this.continuing = false;
    this.commit();
  }

  /** What they said becomes their turn. */
  private send(utt?: number) {
    const t = this.pending;
    this.pending = "";
    this.aside = false;
    this.commit(utt);
    if (!t) return;
    log("heard:", JSON.stringify(t));
    this.toBrowser({ type: "you", text: t, display: (this.prefix + " " + t).trim() });
    this.prefix = "";
    this.lastSent = { text: t, at: Date.now() };
    this.monkSpoke = false;
    this.onUtterance(t);
  }

  /** Close the current utterance; finals for it that arrive later are dropped. */
  private commit(utt?: number) {
    if (utt !== undefined) this.committed = Math.max(this.committed, utt);
    this.ws?.send(JSON.stringify({ type: "commit" }));
  }

  private barge() {
    log("barge-in");
    this.barged = true;
    this.cancel();
    this.toBrowser({ type: "barge" }); // browser stops audio and replies with what was heard
    this.onBarge();
  }

  /** Stream monk text in; speak it sentence by sentence. */
  feed(turn: number, delta: string) {
    this.replyDone = false;
    this.buffer += delta;
    // Every sentence on its own, short ones too.
    const ends = /[.!?…]["')\]]*(\s+)/g;
    let m: RegExpExecArray | null;
    while ((m = ends.exec(this.buffer))) {
      const cut = m.index + m[0].length;
      const chunk = this.buffer.slice(0, m.index + m[0].length - m[1]!.length);
      if (!chunk.trim()) continue;
      this.speak(turn, chunk, pauseAfter(chunk, m[1]!));
      this.buffer = this.buffer.slice(cut);
      ends.lastIndex = 0;
    }
  }

  flush(turn: number) {
    this.replyDone = true;
    if (this.buffer.trim()) this.speak(turn, this.buffer, 0.4);
    this.buffer = "";
    this.toBrowser({ type: "turn-end", turn });
  }

  private sentAt = new Map<string, number>();

  /** A new monk turn: anything left over from the last one is stale. */
  newTurn() {
    this.buffer = "";
    this.barged = false;
  }

  private speak(turn: number, text: string, pause: number) {
    const id = `${turn}:${this.chunkSeq++}`;
    this.sentAt.set(id, Date.now());
    this.ws?.send(JSON.stringify({ type: "speak", id, text: text.trim(), pause, voice: this.voice }));
  }

  cancel() {
    this.buffer = "";
    this.replyDone = true;
    this.recentMonk.clear();
    this.recentPairs.clear();
    this.ws?.send(JSON.stringify({ type: "cancel" }));
  }

  close() {
    clearTimeout(this.graceTimer);
    this.ws?.close();
    this.release();
  }
}
