/**
 * Everything the room needs before the visitor sits, checked and made ready up front:
 *   monk   Claude Code is installed and signed in
 *   voice  the speech environment is installed, the models are downloaded, the voice is awake
 * The page asks /ready and only opens the room when what it needs is ready.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { join } from "node:path";
import { claudeCli } from "./monk.ts";
import { DATA_DIR } from "./state.ts";
import { ensureSidecar, modelsHere, onSidecarGone, openVoices, python, sidecarState, speechDir, stopSidecar } from "./voice.ts";

export type Step = {
  state: "checking" | "working" | "ready" | "needed" | "error";
  /** what's happening, or what the visitor needs to do */
  message?: string;
  /** a command that fixes it, shown to copy */
  fix?: string;
  done?: number;
  total?: number;
};

const COMPILED = import.meta.url.includes("$bunfs");
const log = (...a: unknown[]) => console.log("[prepare]", ...a);

// --- the monk ------------------------------------------------------------------

let monk: Step = { state: "checking" };
let monkCheck: Promise<void> | undefined;
let monkAt = 0;

/** Signed in? Asks Claude Code for its account without sending it anything. */
async function checkMonk() {
  const cli = claudeCli();
  if (COMPILED && !cli) {
    monk = {
      state: "needed",
      message: "zen needs Claude Code (Claude in the terminal) on this Mac. Install it with this, then sign in with your Claude account:",
      fix: "curl -fsSL https://claude.ai/install.sh | bash",
    };
    return;
  }
  const never = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
  const q = query({
    prompt: never as AsyncIterable<never>,
    options: { tools: [], settingSources: [], persistSession: false, cwd: DATA_DIR, pathToClaudeCodeExecutable: cli },
  });
  try {
    const a = await Promise.race([q.accountInfo(), Bun.sleep(20_000).then(() => Promise.reject(new Error("it didn't answer")))]);
    const signedIn =
      (a.apiProvider && a.apiProvider !== "firstParty") || a.email || (a.tokenSource && a.tokenSource !== "none") || (a.apiKeySource && a.apiKeySource !== "none");
    monk = signedIn
      ? { state: "ready" }
      : { state: "needed", message: "Claude isn't signed in on this Mac. Open Terminal, run this, and sign in:", fix: "claude" };
  } catch (e) {
    monk = { state: "error", message: `Couldn't reach Claude: ${(e as Error).message}` };
  } finally {
    q.close();
  }
}

export function refreshMonk(every = 3000) {
  // Once ready it stays ready; otherwise look again every few seconds (they may be signing in).
  if (monk.state === "ready" || monkCheck || Date.now() - monkAt < every) return;
  monkCheck = checkMonk()
    .catch((e) => void (monk = { state: "error", message: String(e) }))
    .finally(() => {
      monkCheck = undefined;
      monkAt = Date.now();
      log("monk:", monk.state, monk.message ?? "");
    });
}

// --- the voice -----------------------------------------------------------------

let voice: Step = { state: "checking" };
let voiceRun: Promise<void> | undefined;
let fetcher: ReturnType<typeof Bun.spawn> | undefined;

/** Stop any download in progress (the companion is going away). */
/** Where Claude stands (as last checked; the page's /ready polls check it again). */
export const monkStatus = (): Step => monk;

export function stopFetch() {
  fetcher?.kill();
}

/** Run speech/fetch.py, showing its progress; resolves with its last word. */
async function fetchModels(py: string): Promise<{ ok?: boolean; error?: string; stalled?: boolean }> {
  const fetch = (fetcher = Bun.spawn([py, join(speechDir, "fetch.py")], {
    env: { ...process.env, VIRTUAL_ENV: join(py, "..", ".."), PYTHONPYCACHEPREFIX: join(DATA_DIR, "pycache"), HF_HUB_DISABLE_PROGRESS_BARS: "1" },
    stdout: "pipe",
    stderr: "inherit",
  }));
  let result: { ok?: boolean; error?: string; stalled?: boolean } = {};
  let buf = "";
  for await (const chunk of fetch.stdout) {
    buf += new TextDecoder().decode(chunk);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const m = JSON.parse(line);
        if (typeof m.done === "number") voice = { state: "working", message: "downloading the voice (first time only)", done: m.done, total: m.total };
        if ("ok" in m) result = m;
      } catch {}
    }
  }
  await fetch.exited;
  fetcher = undefined;
  return result;
}

let checked = false; // fetch.py found every model here (once is enough while we run)

async function prepareVoice() {
  voice = { state: "working", message: "getting ready" };
  const py = await python((s) => (voice = { state: "working", message: s === "installing" ? "installing (a minute or two, first time only)" : s }));
  // Models: quick when they're already here; the first time, about 5 GB with progress.
  // A stalled or dropped download starts again and resumes where it was.
  if (!checked) {
    voice = { state: "working", message: "checking the voice models" };
    let result: { ok?: boolean; error?: string; stalled?: boolean } = {};
    for (let attempt = 0; attempt < 5; attempt++) {
      result = await fetchModels(py);
      if (result.ok) break;
      log(`download attempt ${attempt + 1}: ${result.error}`);
      await Bun.sleep(2000);
    }
    if (!result.ok) throw new Error(`couldn't download the voice (${result.error ?? "it stopped"}). Check your connection and try again; what already arrived is kept.`);
    checked = true;
    modelsHere();
  }
  voice = { state: "working", message: "waking the voice" };
  try {
    await ensureSidecar();
  } catch (e) {
    checked = false; // maybe a model went missing: look again (and download it) on retry
    throw e;
  }
  voice = { state: "ready" };
}

let sleeps = 0; // bumped when the voice is put to sleep, so a wake it cut short isn't an error

function refreshVoice() {
  if (voice.state === "ready" || voiceRun) return;
  const run = sleeps;
  voiceRun = prepareVoice()
    .catch((e) => {
      voice = run === sleeps ? { state: "error", message: (e as Error).message } : { state: "checking" };
      log("voice:", (e as Error).message);
    })
    .finally(() => (voiceRun = undefined));
}

/** Where things stand; starts (or retries) whatever isn't ready yet. */
export function readiness(wantVoice: boolean, retry = false): { monk: Step; voice?: Step } {
  refreshMonk();
  if (wantVoice) wantedAt = Date.now();
  if (wantVoice && (voice.state !== "error" || retry)) refreshVoice();
  return { monk, ...(wantVoice ? { voice } : {}) };
}

/** The sidecar went away (e.g. it crashed): the next sitting gets it ready again. */
export function voiceGone() {
  if (voice.state === "ready") voice = { state: "checking" };
}
onSidecarGone(voiceGone);

// --- sleep ---------------------------------------------------------------------
// The awake voice holds about 4 GB. With no voice open and no page getting ready to use
// it, it goes to sleep; the next readiness(true) or Voice.connect() wakes it (a few seconds).

/** A page asking /ready?voice=1 keeps the voice awake this long (it asks every few seconds). */
const WANTED_MS = Number(process.env.ZEN_VOICE_WANTED_MS ?? 20_000);
/** How long the voice must have been unused before it sleeps. */
const IDLE_MS = Number(process.env.ZEN_VOICE_IDLE_MS ?? 3 * 60_000);
const CHECK_MS = Math.min(5_000, IDLE_MS / 4);

let wantedAt = 0; // the last readiness(true)
let idleSince = 0; // when the voice was last seen in use (0: in use now)

/** Put the voice to sleep now, unless a Voice is open. */
export function sleepVoice() {
  if (openVoices() > 0 || sidecarState() === "asleep") return;
  sleeps++;
  stopSidecar();
  voiceGone();
  idleSince = 0;
  console.log("[voice] asleep");
}

setInterval(() => {
  const unused = sidecarState() === "awake" && openVoices() === 0 && Date.now() - wantedAt >= WANTED_MS;
  if (!unused) idleSince = 0;
  else if (!idleSince) idleSince = Date.now();
  else if (Date.now() - idleSince >= IDLE_MS) sleepVoice();
}, CHECK_MS).unref();

/** The voice, for the menu bar and /health. */
export function voiceStatus(): { state: "asleep" | "preparing" | "downloading" | "waking" | "awake" | "error"; done?: number; total?: number; message?: string } {
  const s = sidecarState();
  if (s !== "asleep") return { state: s };
  if (voice.state === "error") return { state: "error", message: voice.message };
  if (voice.state === "working")
    return voice.total ? { state: "downloading", done: voice.done, total: voice.total, message: voice.message } : { state: "preparing", message: voice.message };
  return { state: "asleep" };
}
