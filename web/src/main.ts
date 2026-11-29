import { Sky, type Star } from "./sky.ts";
import { Player, startMic, bell, audio } from "./audio.ts";
import { startAmbience, stopAmbience, setPresent } from "./fx.ts";
import { mountControls, setSound, sound } from "./controls.ts";

/** Companion versions this page can talk to. (The newest one released is asked of GitHub:
 * an older zen is updated before going in.) */
const MIN_COMPANION = "0.1.0";
/** The open room needs a companion that has one. */
const OPEN_COMPANION = "0.5.0";
const DMG = "https://github.com/DaniGuardiola/zen.dio.la/releases/latest/download/zen.dmg";
// Served by a companion itself (any loopback port, except the Vite dev server)?
const LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname) && location.port !== "5173";
const COMPANION = LOCAL ? location.origin : "http://127.0.0.1:47470";
const MAC = /Mac/.test(navigator.platform) && navigator.maxTouchPoints < 2;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sky = new Sky($<HTMLCanvasElement>("sky"));
const monkEl = $("monk");
const youEl = $("you");
const input = $<HTMLInputElement>("words");
const micBtn = $("mic");
const logEl = $("log");
const linesEl = $("lines");
mountControls($("controls"));

type Room = "path" | "open";
type Line = { who: "monk" | "you"; text: string; cp?: number };

let ws: WebSocket | undefined;
let room: Room = "path";
let reply = ""; // the monk's current reply, as received
let shown = 0; // characters of it revealed so far
let generating = false;
/** The monk is thinking: the last reply stays, faded, until the first new word. */
let stale = false;
let voiceOn = false;
let stopMic: (() => void) | undefined;
let replaced = false;
/** `cp`: this monk line is a point the visitor can return to (see rewind). */
let transcript: Line[] = [];

const player = new Player(
  (on) => send({ type: "audible", on }),
  (heard) => {
    if (voiceOn) reveal(Math.max(shown, heardToChars(heard)));
  },
  (on) => send({ type: "voiced", on }),
);

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

// --- connection -------------------------------------------------------------

const cmp = (a: string, b: string) => {
  const [x, y] = [a.split(".").map(Number), b.split(".").map(Number)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

type Choice = { id: string; name: string; note: string };
type Health = {
  version: string;
  install?: "brew" | "app" | "dev";
  updates?: boolean; // can replace itself with the newest zen (POST /update)
  sitting?: { lines: number; lights: number; silence: boolean };
  open?: { visits: number; lights: number; last?: string };
  models?: Choice[];
  defaultModel?: string;
  voices?: Choice[];
  defaultVoice?: string;
};
let companion: Health | undefined;

async function health(waiting = false): Promise<Health | undefined> {
  try {
    const r = await fetch(`${COMPANION}/health${waiting ? "?waiting=1" : ""}`, { targetAddressSpace: "loopback" } as RequestInit);
    return r.ok ? await r.json() : undefined;
  } catch {
    return undefined;
  }
}

async function loopbackPermission(): Promise<string> {
  try {
    return (await navigator.permissions.query({ name: "loopback-network" as PermissionName })).state;
  } catch {
    return "prompt";
  }
}

/** Has this browser ever found zen? Then "no answer" means zen isn't open, not missing. */
const known = () => store.get("zen:known") === "1";

/** A screen before the room. `lead`: "come in." above it (the first and last screens). */
function gate(html: string, lead = true) {
  $("room").hidden = true;
  $("gate").hidden = false;
  $("gate").querySelector<HTMLElement>(".lead")!.hidden = !lead;
  $("gate-body").innerHTML = html;
}



const LANDING = `
  <p>An old Zen monk is here. Ready to talk?</p>
  <details class="setup">
    <summary>set up zen</summary>
    <div class="get">
      <a class="primary" id="download" href="${DMG}">download zen for Mac</a>
      <button type="button" class="link" id="brew-show" aria-expanded="false">or use Homebrew</button>
    </div>
    <p class="fine">for Apple silicon Macs · uses your Claude account</p>
    <code id="brew" hidden>brew install --cask daniguardiola/tap/zen-dio-la</code>
    <a class="quiet" id="have-it" href="zen://open">already installed? open it</a>
  </details>`;

const NOT_MAC = `
  <p>An old Zen monk is here. Ready to talk?</p>
  <p class="fine">zen sits on a Mac. Come back from one.</p>`;

// This browser found zen before, and nothing answers now: most likely it's just not running.
// (A page can't tell whether an app is installed, so the download stays one click away.)
const NOT_OPEN = `
  <p>An old Zen monk is here. Ready to talk?</p>
  <a class="primary" id="open-zen" href="zen://open">open zen</a>
  <p class="fine">not installed? <button type="button" class="quiet" id="to-setup">set up zen for Mac</button></p>`;

let watching: number | undefined;

/** Keep looking for zen, and go in by itself once it answers. */
function watch(every = 2000) {
  clearInterval(watching);
  watching = setInterval(async () => {
    if ($("gate").hidden) return;
    // It answers: go in. The browser was told no: enter() says how to undo that.
    if ((await health(true)) || (!LOCAL && (await loopbackPermission()) === "denied")) {
      clearInterval(watching);
      enter();
    }
  }, every) as unknown as number;
}

/** Asking for zen: the browser may ask to reach it; say why, once. (`text` replaces it.) */
function reaching(text = "if your browser asks to reach devices on your network, allow it: that's how this page finds zen") {
  const note = document.getElementById("reaching");
  if (note) return void (note.textContent = text);
  $("gate-body").insertAdjacentHTML("beforeend", `<p class="fine" id="reaching">${text}</p>`);
}

/** The download has started: the button says so, and the page waits for zen. */
function downloaded() {
  const link = document.getElementById("download");
  if (!link || link.dataset.done) return; // clicked again: it just downloads again
  link.dataset.done = "1";
  link.textContent = "downloaded";
  reaching();
  watch();
}

/** "open it" / "open zen": the link opens zen; this screen stays, says "opening", and waits.
 * Only if it's taking a while does a hint come up (the usual case is in within a second or two). */
let opening = 0;
function openIt(e: Event) {
  const g = ++opening;
  const link = e.currentTarget as HTMLElement;
  link.dataset.label ??= link.textContent ?? "";
  link.textContent = "opening";
  link.classList.add("opening");
  watch(1000);
  const still = () => g === opening && !$("gate").hidden;
  setTimeout(async () => {
    if (still() && !LOCAL && (await loopbackPermission()) !== "granted") reaching();
  }, 3000);
  setTimeout(() => {
    if (!still()) return;
    link.textContent = link.dataset.label!;
    link.classList.remove("opening");
    reaching("zen hasn't answered yet. Is it installed?");
  }, 15000);
}

/** No zen: offer it (or, for someone who has it, a way to open it). */
function install(state: "new" | "closed" = known() ? "closed" : "new") {
  if (state === "new" && !MAC && !LOCAL) return gate(NOT_MAC);
  gate(state === "closed" ? NOT_OPEN : LANDING);
  document.getElementById("download")?.addEventListener("click", () => setTimeout(downloaded, 300));
  document.getElementById("brew-show")?.addEventListener("click", (e) => {
    const code = $("brew");
    code.hidden = !code.hidden;
    (e.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!code.hidden));
  });
  document.getElementById("have-it")?.addEventListener("click", openIt);
  document.getElementById("open-zen")?.addEventListener("click", openIt);
  document.getElementById("to-setup")?.addEventListener("click", () => {
    install("new");
    document.querySelector<HTMLDetailsElement>("#gate details.setup")?.setAttribute("open", "");
  });
  if (state !== "new") watch();
}

async function boot() {
  if (LOCAL || (await loopbackPermission()) === "granted") return enter();
  // Someone new hears what zen is before anything asks to reach their Mac.
  if (!known()) return install("new");
  gate(`<button class="primary" id="retry">enter</button>`);
  $("retry").onclick = () => enter();
}

async function enter() {
  audio().resume(); // we have a user gesture (or a local page): unlock audio now
  const h = await health();
  if (!h && !LOCAL && (await loopbackPermission()) === "denied") {
    gate(
      `<p>Your browser is keeping this page from reaching zen on your Mac. Click the icon at the left of the address bar, allow it to reach devices on your network (local network access), then try again.</p>
      <button class="primary" id="retry">try again</button>`,
      false,
    );
    $("retry").onclick = () => enter();
    return;
  }
  if (!h) return install();
  store.set("zen:known", "1");
  companion = h;
  clearInterval(watching);
  opening++; // zen answered: an "opening" still waiting has nothing more to say
  if (cmp(h.version, MIN_COMPANION) < 0) {
    if (h.install === "brew") {
      gate(`<p>Your zen (${h.version}) is too old for this room.</p><button class="primary" id="update">update now</button>`, false);
      $("update").onclick = update;
    } else gate(`<p>Your zen app (${h.version}) is too old for this room. Download the new one and replace it in Applications.</p><a class="primary" href="${DMG}">download zen</a>`, false);
    return;
  }
  const newest = h.install === "dev" ? undefined : await latestZen();
  if (newest && cmp(h.version, newest) < 0 && skipped() !== newest) return offerUpdate(h, newest);
  preflight(h);
}

// --- updating zen -------------------------------------------------------------------
// A zen older than the newest release is updated on the way in: one button (or, if they
// chose so, straight away), a bar while it downloads, and the room opens by itself once
// the new zen answers. A zen that can't replace itself is downloaded again. "Not now"
// always goes in as it is.

const session = {
  get: (k: string) => {
    try {
      return sessionStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      sessionStorage.setItem(k, v);
    } catch {}
  },
};

/** The newest zen released, asked of GitHub (remembered for 10 minutes; a failure for 2). */
async function latestZen(): Promise<string | undefined> {
  try {
    const c = JSON.parse(session.get("zen:latest") ?? "null") as { v?: string; at: number } | null;
    if (c && Date.now() - c.at < (c.v ? 10 : 2) * 60_000) return c.v;
  } catch {}
  let v: string | undefined;
  try {
    const r = await fetch("https://api.github.com/repos/DaniGuardiola/zen.dio.la/releases/latest", { signal: AbortSignal.timeout(5000) });
    v = r.ok ? ((await r.json()) as { tag_name?: string }).tag_name?.replace(/^v/, "") : undefined;
  } catch {}
  session.set("zen:latest", JSON.stringify({ v, at: Date.now() }));
  return v;
}

const skipped = () => session.get("zen:skip");
const autoUpdate = () => loadPrefs().autoUpdate === true;
const AUTO = `<label class="auto"><input type="checkbox" id="auto-update"> update automatically from now on</label>`;
const NOT_NOW = `<button type="button" class="link" id="not-now">not now</button>`;

/** Wire up what an update screen may have: the checkbox, and "not now". */
function updateControls(h: Health, v: string) {
  const box = document.getElementById("auto-update") as HTMLInputElement | null;
  if (box) {
    box.checked = autoUpdate();
    box.onchange = () => savePrefs({ ...loadPrefs(), autoUpdate: box.checked });
  }
  const skip = document.getElementById("not-now");
  if (skip)
    skip.onclick = () => {
      updating++;
      session.set("zen:skip", v);
      preflight(h);
    };
}

function offerUpdate(h: Health, v: string, note = ""): void {
  updating++;
  if (h.updates && autoUpdate() && !note) return void runUpdate(h, v, false);
  if (h.updates) {
    gate(`
      <p>A new zen is here.</p>
      <button class="primary" id="update">update to ${v}</button>
      ${note ? `<p class="fine">${note}</p>` : ""}
      ${AUTO}
      ${NOT_NOW}`);
    $("update").onclick = () => runUpdate(h, v, true);
  } else if (h.install === "brew") {
    // The old Homebrew formula: it moved to a cask (the app).
    gate(`
      <p>A new zen is here. It's an app now; in Terminal:</p>
      <code>brew services stop zen; brew uninstall zen; brew install --cask daniguardiola/tap/zen-dio-la</code>
      <p class="fine">then open zen from Applications</p>
      ${NOT_NOW}`);
    untilUpdated(v, 3000);
  } else {
    // This zen can't replace itself (older ones, or one in a folder it can't write to).
    gate(`
      <p>A new zen is here.</p>
      <a class="primary" href="${DMG}">download zen ${v}</a>
      <p class="fine">quit zen from the menu bar, drag the new one into Applications in its place, and open it</p>
      <p class="fine">or with Homebrew: <code class="inline">brew upgrade --cask zen-dio-la</code></p>
      ${NOT_NOW}`);
    untilUpdated(v, 3000);
  }
  updateControls(h, v);
}

/** Look for the new zen now and then; go in once it answers. */
let updating = 0;
function untilUpdated(v: string, every: number) {
  const g = updating;
  const look = async () => {
    if (g !== updating) return;
    const h = await health(true);
    if (g !== updating) return;
    if (h && cmp(h.version, v) >= 0) return enter();
    setTimeout(look, every);
  };
  setTimeout(look, every);
}

const UPDATE_WORDS: Record<string, string> = {
  downloading: "downloading",
  checking: "checking it",
  installing: "putting it in place",
  restarting: "opening the new zen",
};

type UpdateStatus = { state: string; done?: number; total?: number; message?: string };

/** `pressed`: they pressed update (rather than the automatic way in, which waits if zen is
 * open in another window). */
async function runUpdate(h: Health, v: string, pressed: boolean): Promise<void> {
  const g = ++updating;
  gate(`
    <p>Updating zen to ${v}.</p>
    <p class="fine" id="up-status">starting</p>
    <div class="bar" id="up-bar"><i></i></div>
    ${AUTO}`);
  updateControls(h, v);
  const status = $("up-status");
  const bar = $("up-bar");
  const fill = bar.firstElementChild as HTMLElement;
  const failed = (why: string, openIt = false) => {
    if (g !== updating) return;
    updating++;
    gate(
      openIt
        ? `<p>The new zen is in place, but didn't open by itself.</p>
           <a class="primary" href="zen://open">open zen</a>
           ${NOT_NOW}`
        : `<p>zen couldn't update itself: ${why}.</p>
           <button class="primary" id="update">try again</button>
           <a class="quiet" href="${DMG}">or download zen ${v}</a>
           ${NOT_NOW}`,
    );
    document.getElementById("update")?.addEventListener("click", () => runUpdate(h, v, true));
    updateControls(h, v);
    if (openIt) untilUpdated(v, 2000);
  };
  const res = await fetch(`${COMPANION}/update${pressed ? "?force" : ""}`, { method: "POST", targetAddressSpace: "loopback" } as RequestInit).catch(
    () => undefined,
  );
  if (g !== updating) return;
  if (!res) return failed("zen didn't answer");
  if (!res.ok) {
    const why = ((await res.json().catch(() => ({}))) as UpdateStatus).message ?? "it was refused";
    // Open in another window: ask, rather than pull the room out from under it.
    if (!pressed && /another window/.test(why)) return offerUpdate(h, v, "zen is open in another window: updating restarts it");
    return failed(why);
  }
  let gone = 0; // looks with no answer: the old zen has quit and the new one is starting
  const look = async () => {
    if (g !== updating) return;
    const st = await fetch(`${COMPANION}/update`, { targetAddressSpace: "loopback" } as RequestInit)
      .then((x) => (x.ok ? (x.json() as Promise<UpdateStatus>) : undefined))
      .catch(() => undefined);
    if (g !== updating) return;
    if (!st) {
      const now = await health(true);
      if (g !== updating) return;
      if (now && cmp(now.version, v) >= 0) return enter();
      if (now) return failed("it stopped partway"); // the old zen answers, but not about the update
      if (++gone > 120) return failed("", true); // a minute and no zen: it needs opening
      status.textContent = UPDATE_WORDS.restarting!;
      return setTimeout(look, 500);
    }
    gone = 0;
    if (st.state === "error") return failed(st.message ?? "something went wrong");
    if (st.state === "idle") {
      const now = await health(true);
      if (now && cmp(now.version, v) >= 0) return enter();
      return failed("it didn't start");
    }
    const mb = (n: number) => (n / 1e6).toFixed(0);
    status.textContent =
      st.state === "downloading" && st.total ? `downloading · ${mb(st.done ?? 0)} of ${mb(st.total)} MB` : (UPDATE_WORDS[st.state] ?? st.state);
    const pct = st.state === "downloading" ? (st.total ? (100 * (st.done ?? 0)) / st.total : 5) : 100;
    fill.style.width = `${Math.min(100, pct).toFixed(1)}%`;
    bar.classList.toggle("waiting", st.state !== "downloading");
    setTimeout(look, 400);
  };
  look();
}

// --- preflight --------------------------------------------------------------------
// Once zen is found, the page gets everything ready by itself (Claude, the voice, the
// microphone) on a dark, quiet screen, then offers one thing: sit. The other room, and
// writing instead of speaking, wait quietly underneath.

type Prefs = { mode: "speak" | "write"; room?: Room; model?: string; voice?: string; autoUpdate?: boolean };

function loadPrefs(): Prefs {
  try {
    return { mode: "speak", ...JSON.parse(store.get("zen:prefs") ?? "{}") };
  } catch {
    return { mode: "speak" };
  }
}

const savePrefs = (p: Prefs) => store.set("zen:prefs", JSON.stringify(p));

type Step = { state: "checking" | "working" | "ready" | "needed" | "error"; message?: string; fix?: string; done?: number; total?: number };

/** Ask for the microphone now, so the room never opens to a permission prompt. */
async function micPermission(): Promise<Step> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    return { state: "ready" };
  } catch (e) {
    const err = e as DOMException;
    if (err.name === "NotFoundError") return { state: "needed", message: "No microphone found. Plug one in, or write instead." };
    if (/system/i.test(err.message))
      return { state: "needed", message: "macOS is keeping the microphone from your browser. Allow it in System Settings → Privacy & Security → Microphone, then reload this page." };
    if (err.name === "NotAllowedError") return { state: "needed", message: "The microphone is blocked. Allow it from the icon at the left of the address bar, then try again." };
    return { state: "error", message: `The microphone isn't available (${err.message}).` };
  }
}

const gb = (n = 0) => (n / 1e9).toFixed(1);

/** What the visitor sees while a step is under way: short, quiet. */
function quietly(name: "claude" | "voice" | "mic", st: Step) {
  if (name === "mic") return "allow the microphone";
  if (name === "claude") return "preparing the room";
  if (st.total) return `the voice is on its way · ${gb(st.done)} of ${gb(st.total)} GB`;
  if (/install/.test(st.message ?? "")) return "preparing the voice · first time only";
  if (/wak/.test(st.message ?? "")) return "the voice is waking";
  return "preparing the voice";
}

const ROOM_WORDS: Record<Room, string> = { path: "walk the path", open: "just talk" };

let preparing = 0;

function preflight(h: Health) {
  const run = ++preparing;
  const prefs = loadPrefs();
  const canOpen = cmp(h.version, OPEN_COMPANION) >= 0;
  // Which room the door opens to: where they last sat; after the path's silence, the open room.
  const first: Room = !canOpen ? "path" : (prefs.room ?? (h.sitting?.silence ? "open" : "path"));
  const begun = (r: Room) => (r === "path" ? !!h.sitting?.lines && !h.sitting.silence : !!h.open?.visits);
  // Two steps: "sit" (once the room is ready), then how to sit (where, by voice or in
  // writing, which voice, which mind), remembered from last time, and "start", or
  // "continue" where they left off.
  gate(`
    <p id="pf-status" class="fine">preparing the room</p>
    <div id="pf-bar" class="bar" hidden><i></i></div>
    <div id="pf-need" hidden>
      <p id="pf-msg"></p>
      <button class="primary" id="pf-terminal" hidden>open Terminal</button>
      <details id="pf-cmd" hidden><summary>or run it yourself</summary><code id="pf-fix"></code></details>
      <p class="fine" id="pf-after" hidden>this page carries on once you're signed in</p>
      <div class="prep-actions"><button class="quiet" id="pf-retry" hidden>try again</button><button class="quiet" id="pf-write" hidden>write instead</button></div>
    </div>
    <button class="primary" id="sit" hidden>sit</button>
    <div id="pf-how" hidden>
      <div class="how" id="how-room"></div>
      <div class="how" id="how-mode"></div>
      <div class="how" id="how-voice"></div>
      <div class="how" id="how-mind"></div>
      <div class="how" id="how-sound"></div>
      <button class="primary" id="start" hidden></button>
      <button class="link" id="pf-early" hidden>write while the voice arrives</button>
    </div>`);

  let mic: Step | undefined;
  let micAt = 0;
  const askMic = () => {
    mic = { state: "checking" };
    micAt = Date.now();
    micPermission().then((m) => {
      mic = m;
      tick();
    });
  };
  // The microphone is asked for once they've chosen to sit (not the moment the page opens).
  let retry = false;
  let ready = false;
  let stuckOn: string | undefined;
  let room_: Room = first;
  let choosing = false; // on the second step

  /** One row of choices; `tip`s say a little more on hover. */
  const row = (id: string, label: string, list: { id: string; name: string; tip?: string }[], current: string, pick: (id: string) => void) => {
    const el_ = $(id);
    el_.hidden = list.length < 2;
    el_.innerHTML = `<span class="label">${label}</span>`;
    for (const c of list) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = c.name;
      b.classList.toggle("on", c.id === current);
      if (c.tip) {
        b.dataset.tip = c.tip;
        b.dataset.tipWrap = "";
      }
      b.onclick = () => {
        pick(c.id);
        draw();
      };
      el_.append(b);
    }
  };
  const ROOMS = [
    { id: "path", name: "walk the path", tip: "Start here, if you're new. One step after another, as far as it goes." },
    { id: "open", name: "talk", tip: "Talk about anything, for as long as you like. He remembers you from one visit to the next." },
  ];
  function draw() {
    if (canOpen) row("how-room", "where", ROOMS, room_, (id) => (room_ = id as Room));
    else $("how-room").hidden = true;
    row(
      "how-mode",
      "how",
      [
        { id: "speak", name: "voice", tip: "Speak, and hear him." },
        { id: "write", name: "text", tip: "Write, and read him." },
      ],
      prefs.mode,
      (id) => {
        prefs.mode = id as Prefs["mode"];
        savePrefs(prefs);
        if (prefs.mode === "speak" && !mic) askMic();
        tick();
      },
    );
    const voices = (h.voices ?? []).map((c) => ({ id: c.id, name: c.name, tip: c.note }));
    row("how-voice", "voice", voices, prefs.voice ?? h.defaultVoice ?? "", (id) => {
      prefs.voice = id;
      savePrefs(prefs);
    });
    if (prefs.mode !== "speak") $("how-voice").hidden = true;
    const minds = (h.models ?? []).map((c) => ({ id: c.id, name: c.name, tip: c.note }));
    row("how-mind", "mind", minds, prefs.model ?? h.defaultModel ?? "", (id) => {
      prefs.model = id;
      savePrefs(prefs);
    });
    // Sound: each one on (bright) or off, independently.
    const snd = $("how-sound");
    snd.hidden = false;
    snd.innerHTML = `<span class="label">sound</span>`;
    const SOUNDS = [
      { key: "ambience" as const, name: "room tone", tip: "A low hush under everything, like the air of a quiet room." },
      { key: "room" as const, name: "echo", tip: "His voice, and the bell, in a small room of wood and stone." },
    ];
    for (const x of SOUNDS) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = x.name;
      b.dataset.tip = x.tip;
      b.dataset.tipWrap = "";
      b.classList.toggle("on", sound()[x.key]);
      b.setAttribute("aria-pressed", String(sound()[x.key]));
      b.onclick = () => {
        setSound(x.key, !sound()[x.key]);
        draw();
      };
      snd.append(b);
    }
    $("start").textContent = begun(room_) ? "continue" : "start";
  }

  $("pf-write").onclick = () => {
    prefs.mode = "write";
    savePrefs(prefs);
    draw();
    tick();
  };
  $("pf-retry").onclick = () => {
    retry = true;
    if (mic && mic.state !== "ready") askMic();
    tick();
  };
  $("pf-early").onclick = () => sit(room_, "write", false);
  $("pf-terminal").onclick = async () => {
    const r = await fetch(`${COMPANION}/terminal`, { method: "POST", targetAddressSpace: "loopback" } as RequestInit).catch(() => undefined);
    if (!r?.ok) $("pf-cmd").setAttribute("open", "");
  };
  $("sit").onclick = () => {
    choosing = true;
    if (prefs.mode === "speak" && !mic) askMic();
    audio().resume(); // a click: the monk may be heard from here on
    draw();
    tick();
  };
  $("start").onclick = () => ready && sit(room_, prefs.mode);

  /** In. `keep`: remember this as how they sit (not when it's only for now). */
  function sit(r: Room, how: Prefs["mode"], keep = true) {
    preparing++;
    if (keep) savePrefs({ ...prefs, room: r, mode: how });
    else savePrefs({ ...prefs, room: r });
    audio().resume(); // this click is the gesture that lets the monk be heard
    goFull(); // ...and that lets the room fill the screen
    connect(r, { write: how === "write" });
    if (how === "speak") setVoice(true);
  }

  let timer: number | undefined;
  let lastVoice: Step = { state: "checking" };
  document.addEventListener("visibilitychange", () => run === preparing && !document.hidden && tick());
  async function tick() {
    clearTimeout(timer);
    if (run !== preparing) return;
    const speak = prefs.mode === "speak";
    let r: { monk: Step; voice?: Step } = { monk: { state: "ready" }, voice: { state: "ready" } };
    try {
      // Asking for the voice keeps it awake; a page in the background doesn't (it sleeps, and wakes on return).
      const ask = speak && (!document.hidden || !ready);
      const res = await fetch(`${COMPANION}/ready?voice=${ask ? 1 : 0}${retry ? "&retry=1" : ""}`, { targetAddressSpace: "loopback" } as RequestInit);
      if (res.ok) r = await res.json();
      else if (res.status !== 404) throw new Error(`ready: ${res.status}`); // (404: an older companion, nothing to wait for)
      if (r.voice) lastVoice = r.voice;
      else if (speak && !ask) r.voice = lastVoice;
    } catch {
      return void setTimeout(enter, 1000); // the companion went away (or answered oddly: don't spin)
    }
    retry = false;
    if (run !== preparing) return;
    const steps: ["claude" | "voice" | "mic", Step][] = [["claude", r.monk]];
    if (speak) steps.push(["voice", r.voice ?? { state: "checking" }]);
    if (speak && choosing) steps.push(["mic", mic ?? { state: "checking" }]);
    const stuck = steps.find(([, st]) => st.state === "needed" || st.state === "error");
    const busy = steps.find(([, st]) => st.state === "checking" || st.state === "working");
    ready = !busy && !stuck;
    const status = $("pf-status");
    const bar = $("pf-bar");
    // Something to do and something still under way can both show: fix the one while the other carries on.
    // (Only ask for the microphone in words if the browser is actually asking: a moment's wait.)
    status.hidden = !busy || (!!stuck && busy[0] !== "voice") || (busy[0] === "mic" && Date.now() - micAt < 800);
    $("pf-need").hidden = !stuck;
    const claudeOk = r.monk.state === "ready";
    // First step: "sit" as soon as the monk can answer (the voice may still be on its way).
    $("sit").hidden = choosing || !claudeOk;
    $("pf-how").hidden = !choosing;
    $("start").hidden = !ready;
    // The voice is the slow part, the first time: they can go in and write meanwhile.
    $("pf-early").hidden = !(choosing && claudeOk && speak && busy?.[0] === "voice" && !stuck);
    if (stuck && stuckOn !== stuck[1].message) {
      stuckOn = stuck[1].message;
      const isClaude = stuck[0] === "claude";
      $("pf-msg").textContent = stuck[1].message ?? "Something went wrong.";
      $("pf-terminal").hidden = !(isClaude && stuck[1].fix);
      $("pf-cmd").hidden = !stuck[1].fix;
      $("pf-fix").textContent = stuck[1].fix ?? "";
      $("pf-after").hidden = !isClaude;
      $("pf-retry").hidden = isClaude; // (Claude is checked again by itself)
      $("pf-write").hidden = isClaude;
    }
    if (busy) status.textContent = quietly(busy[0], busy[1]);
    const dl = steps.find(([n, st]) => n === "voice" && st.state === "working" && st.total);
    bar.hidden = !dl;
    if (dl) (bar.firstElementChild as HTMLElement).style.width = `${Math.min(100, (100 * (dl[1].done ?? 0)) / dl[1].total!).toFixed(1)}%`;
    // Once ready, look in now and then, and only while the page is in front (the voice sleeps if nobody's here).
    timer = setTimeout(tick, ready ? (document.hidden ? 15000 : 3000) : 700) as unknown as number;
  }
  tick();
}

function leave() {
  preparing++;
  replaced = true; // don't auto-reconnect
  if (voiceOn) setVoice(false);
  ws?.close();
  enter();
}

async function update() {
  gate(`<p>Updating. The room will reopen by itself.</p>`, false);
  await fetch(`${COMPANION}/update`, { method: "POST", targetAddressSpace: "loopback" } as RequestInit).catch(() => {});
  const wait = async () => ((await health())?.version && cmp((await health())!.version, MIN_COMPANION) >= 0 ? enter() : setTimeout(wait, 2000));
  setTimeout(wait, 4000);
}

let connOpts: { write?: boolean; fromPath?: boolean } = {};

function connect(r: Room = room, opts: { write?: boolean; fromPath?: boolean } = connOpts) {
  room = r;
  connOpts = { write: opts.write }; // (coming from the path happens once)
  replaced = false;
  const p = loadPrefs();
  const q = new URLSearchParams({ room: r, model: p.model ?? "", voice: p.voice ?? "", mode: opts.write ? "write" : "speak" });
  if (opts.fromPath) q.set("from", "path");
  const sock = (ws = new WebSocket(COMPANION.replace(/^http/, "ws") + "/ws?" + q));
  sock.onmessage = (e) => onMessage(JSON.parse(e.data));
  audio().resume().then(startAmbience); // resolves once audio is allowed (after a click)
  sock.onclose = () => {
    if (ws !== sock) return; // an older socket, already replaced
    generating = false;
    think(false);
    // No companion, no room: stop the voice, the microphone and the room tone.
    const speaking = voiceOn;
    micOff();
    player.stop();
    stopAmbience();
    if (replaced) return;
    setTimeout(async () => {
      if (!(await health())) return install("closed");
      connect();
      if (speaking) setVoice(true);
    }, 1500);
  };
  $("gate").hidden = true;
  $("room").hidden = false;
  document.body.dataset.room = r;
  think(true); // until the monk's first words (or the sitting so far) arrive
  if (opts.write) input.focus(); // speaking: nothing on screen but the dark
}

/** Into the other room (or the same one, freshly: a new mind or voice). */
function switchRoom(r: Room, opts: { fromPath?: boolean } = {}) {
  const speak = voiceOn;
  replaced = true;
  if (voiceOn) setVoice(false);
  ws?.close();
  document.body.classList.remove("silence", "bowed");
  hideStay();
  logEl.hidden = true;
  syncLog();
  savePrefs({ ...loadPrefs(), room: r });
  connect(r, { write: !speak, fromPath: opts.fromPath });
  if (speak) setVoice(true);
}

function send(msg: object) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// --- the monk's words -------------------------------------------------------

/**
 * The whole reply is laid out from the start, unrevealed words invisible, so each word
 * appears where it will stay: nothing shifts while you read.
 */
let laid = ""; // text currently laid out as spans
let words: { el: HTMLSpanElement; end: number }[] = [];

function render() {
  if (!reply.startsWith(laid)) {
    monkEl.textContent = "";
    laid = "";
    words = [];
  }
  // Lay out only complete tokens; a word still streaming in waits for its ending.
  const upto = !generating || reply.length === shown ? reply.length : Math.max(laid.length, reply.search(/\S*$/));
  for (const m of reply.slice(laid.length, upto).matchAll(/\s+|\S+/g)) {
    // A word shows once its letters are reached; trailing punctuation ("words.") is
    // timed separately by the voice, at the very end of the word, and must not hold it back.
    const core = m[0].replace(/[^\p{L}\p{N}]+$/u, "").length || m[0].length;
    const end = laid.length + m.index! + core;
    if (/^\s/.test(m[0])) monkEl.append(m[0]);
    else {
      const el = document.createElement("span");
      el.className = "w";
      el.textContent = m[0];
      monkEl.append(el);
      words.push({ el, end });
    }
  }
  laid = reply.slice(0, Math.max(laid.length, upto));
  let last: HTMLElement | undefined;
  for (const w of words) if (w.el.classList.toggle("on", w.end <= shown)) last = w.el;
  // A long reply scrolls within its place, keeping the newest word in view.
  if (last) {
    const box = monkEl.getBoundingClientRect();
    const r = last.getBoundingClientRect();
    if (r.bottom > box.bottom) monkEl.scrollTop += r.bottom - box.bottom + 4;
  } else monkEl.scrollTop = 0;
  monkEl.classList.toggle("scrolled", monkEl.scrollTop > 0);
}

function reveal(n: number) {
  shown = Math.min(n, reply.length);
  render();
}

/** Map heard text (normalised whitespace) back to a character count in `reply`. */
function heardToChars(heard: string) {
  if (!heard) return 0;
  let i = 0;
  let j = 0;
  while (i < reply.length && j < heard.length) {
    if (/\s/.test(reply[i]!)) i++;
    else if (/\s/.test(heard[j]!)) j++;
    else if (reply[i]!.toLowerCase() === heard[j]!.toLowerCase()) i++, j++;
    else i++; // tolerate tokenisation differences
  }
  return i;
}

/** The monk is thinking: one dot, breathing where his words will be. */
function think(on: boolean) {
  document.body.classList.toggle("thinking", on);
}

/** Is the monk done (said, shown, heard)? */
const quiet = () => !generating && shown >= reply.length && !player.playing;

// Text mode: reveal at the pace of speech, so reading feels like listening.
let lastAudio = 0; // when the monk's voice last played or arrived
let youAt = 0; // when the visitor's words last appeared

let wasQuiet = true;
setInterval(() => {
  // The reply is all said: now it can be written in the panel.
  const q = quiet();
  if (q && !wasQuiet) renderLog();
  wasQuiet = q;
  // Their words stay until the monk has finished answering them, then fade.
  if (youEl.style.opacity === "1" && quiet() && !stale && performance.now() - youAt > 2500) youEl.style.opacity = "0";
  if (shown >= reply.length || !present) return;
  if (player.playing) lastAudio = performance.now();
  // In voice mode the words follow the voice, unless the voice has gone quiet for a while
  // (slow or lost speech): then the text carries on alone rather than hang.
  if (voiceOn && performance.now() - lastAudio < 3500) return;
  const next = reply.slice(shown).match(/^\s*\S+/);
  reveal(shown + (next ? next[0].length : 1));
}, 210);

function you(text: string) {
  youEl.style.opacity = "1";
  youEl.textContent = text;
  youAt = performance.now();
}

function cutOff(): string | undefined {
  const midReply = generating || shown < reply.length || player.playing;
  if (!midReply) return undefined;
  // Still thinking: nothing of this reply was seen or heard (the faded words are the last one's).
  if (stale) return "";
  const heard = voiceOn && player.playing ? player.stop() : reply.slice(0, shown);
  reply = heard.trim() ? heard.trim() + " —" : "";
  shown = reply.length;
  render();
  return heard;
}

// --- protocol ---------------------------------------------------------------

type OpenStar = { id: string; title: string; theirs: string; remembrance: string; theme: string; related: string[]; at: string; pos: [number, number] };
type Thread = { id: string; note: string; theme: string; pos: [number, number] };
type Memory = { id: string; note: string; kind: string; theme?: string };
type VisitLine = { id: string; start: string; summary?: string };
type OpenHello = { stars: OpenStar[]; threads: Thread[]; memories: Memory[]; visits: VisitLine[]; path: number; help?: boolean };

type Msg =
  | {
      type: "hello";
      room?: Room;
      version: string;
      sky: Star[];
      noticed: string[];
      dissolved: string[];
      silence: boolean;
      transcript: Line[];
      checkpoints: number[];
      seen?: Record<string, string>;
      remembered?: Record<string, string>;
      open?: OpenHello;
    }
  | { type: "turn"; turn: number }
  | { type: "delta"; turn: number; text: string }
  | { type: "done"; turn: number; text: string; checkpoint?: number }
  | { type: "glimmer"; id: string }
  | { type: "dissolve"; id: string; name: string; plain: string; theirs?: string; remembrance?: string }
  | { type: "silence" }
  | { type: "voice"; state: "loading" | "on" | "off" | "error"; message?: string }
  | { type: "audio"; id: string; sr: number; pcm: string; words: { w: string; s: number; e: number }[]; text: string }
  | { type: "hearing"; text: string }
  | { type: "you"; text: string; display?: string }
  | { type: "remembered"; memory: Memory & { pos?: [number, number] } }
  | { type: "forgot"; id: string }
  | { type: "insight"; star: OpenStar & { resolves?: string } }
  | { type: "let-go"; id: string }
  | { type: "visit"; id: string; transcript: Line[] }
  | { type: "visit-gone"; id: string }
  | { type: "sit"; minutes: number; focus: string }
  | { type: "bell" | "bow" | "sit-end" | "help" }
  | { type: "duck" | "unduck" | "barge" | "replaced" | "spoken" | "turn-end" }
  | { type: "error"; message: string };

/** The open room's state on this page. */
let openRoomData: OpenHello = { stars: [], threads: [], memories: [], visits: [], path: 0 };

const insightStar = (s: OpenStar): Star => ({
  id: s.id,
  name: s.title,
  after: s.related,
  pos: s.pos,
  optional: false,
  view: "",
  plain: "",
  matters: "",
  kind: "insight",
  theirs: s.theirs,
  remembrance: s.remembrance,
  at: s.at,
});
const threadStar = (t: Thread): Star => ({ id: `m:${t.id}`, name: "", after: [], pos: t.pos, optional: false, view: t.note, plain: "", matters: "", kind: "thread" });

/** The path, once walked, stays in the open sky as a small closed ring of lights. */
function ringStars(n: number): Star[] {
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
    return { id: `ring:${i}`, name: "", after: [`ring:${(i + n - 1) % n}`], pos: [Math.cos(a) * 0.07, 0.07 + Math.sin(a) * 0.06] as [number, number], optional: false, view: "", plain: "", matters: "", kind: "ring" as const };
  });
}

function onMessage(m: Msg) {
  switch (m.type) {
    case "hello": {
      // A fresh start of the room (connected, rewound, begun again, opened from a file).
      generating = false;
      player.stop();
      pending++;
      room = m.room ?? "path";
      document.body.dataset.room = room;
      if (room === "open" && m.open) {
        openRoomData = m.open;
        sky.setStars([], true);
        for (const s of ringStars(m.open.path)) sky.add(s, true);
        for (const s of m.open.stars) sky.add(insightStar(s), true);
        for (const t of m.open.threads) sky.add(threadStar(t), true);
        $("help").hidden = !m.open.help;
        document.body.classList.remove("silence");
      } else {
        $("help").hidden = true;
        sky.setStars(m.sky);
        if (location.hash === "#sky") return demo(m.sky);
        m.noticed.forEach((id) => sky.glimmer(id, true));
        m.dissolved.forEach((id) => sky.dissolve(id, true));
        seen = { ...(m.seen ?? {}) };
        remembered = { ...(m.remembered ?? {}) };
        if (m.silence) silence(true);
        else document.body.classList.remove("silence");
      }
      transcript = m.transcript;
      for (const cp of m.checkpoints ?? []) if (transcript[cp - 1]) transcript[cp - 1]!.cp = cp;
      const last = [...transcript].reverse().find((l) => l.who === "monk");
      reply = last?.text ?? "";
      shown = reply.length;
      stale = false;
      monkEl.classList.remove("stale");
      render();
      // Nothing said yet: the monk is about to greet them. Otherwise, it's their turn.
      think(!transcript.length && !(room === "path" && m.silence));
      renderLog();
      break;
    }
    case "turn":
      lastAudio = performance.now() + 3000; // the monk needs a moment to think before the voice starts
      generating = true;
      player.reset();
      // His last words stay, faded, until the new ones begin.
      stale = true;
      monkEl.classList.add("stale");
      think(true);
      break;
    case "delta":
      if (stale) {
        stale = false;
        monkEl.classList.remove("stale");
        reply = "";
        shown = 0;
        think(false);
      }
      reply += m.text;
      render();
      break;
    case "done":
      generating = false;
      think(false);
      if (stale) {
        // A turn with no words (only bookkeeping, or nothing to say): the old words stay.
        stale = false;
        monkEl.classList.remove("stale");
      } else if (reply.trim() !== m.text) reply = m.text;
      render();
      if (m.text) transcript.push({ who: "monk", text: m.text, cp: m.checkpoint });
      renderLog();
      break;
    case "glimmer":
      sky.glimmer(m.id);
      break;
    case "dissolve":
      sky.dissolve(m.id);
      if (m.theirs) seen[m.id] = m.theirs;
      if (m.remembrance) remembered[m.id] = m.remembrance;
      setTimeout(() => bell(), 600);
      // Their own words, not a lesson.
      setTimeout(() => showSeen(m.name, m.theirs ? `“${m.theirs}”` : m.plain), 1400);
      break;
    case "silence":
      silence();
      break;
    case "voice":
      micBtn.dataset.state = m.state;
      micBtn.dataset.tip = { loading: "waking the voice…", on: "listening · click to stop", off: "speak", error: "voice unavailable" }[m.state];
      // Word from the room goes in a toast; the visitor's line is only for their words.
      if (m.state === "error") toast(`the voice couldn't start${m.message ? `: ${m.message}` : ""}`);
      else if (m.state === "loading") toast("the voice is waking");
      else if (m.state === "on" && !store.get("zen:spoke")) you("listening"); // the first time: say so, once
      break;
    case "audio":
      lastAudio = performance.now();
      player.push(m.id, m.sr, m.pcm, m.words, m.text);
      break;
    case "duck":
      player.duck(true);
      break;
    case "unduck":
      player.duck(false);
      break;
    case "barge": {
      const heard = cutOff() ?? "";
      send({ type: "heard", text: heard });
      break;
    }
    case "you":
      pending++;
      store.set("zen:spoke", "1");
      you(m.display ?? m.text);
      transcript.push({ who: "you", text: m.text });
      renderLog();
      break;
    case "hearing":
      store.set("zen:spoke", "1");
      you(m.text);
      break;
    case "remembered": {
      const had = openRoomData.memories.findIndex((x) => x.id === m.memory.id);
      if (had >= 0) openRoomData.memories[had] = m.memory;
      else openRoomData.memories.push(m.memory);
      if (m.memory.kind === "working-on" && m.memory.pos) {
        sky.remove(`m:${m.memory.id}`);
        sky.add(threadStar({ id: m.memory.id, note: m.memory.note, theme: m.memory.theme ?? "", pos: m.memory.pos }));
      }
      showSeen("remembered", m.memory.note, 7000);
      renderLog();
      break;
    }
    case "forgot":
      openRoomData.memories = openRoomData.memories.filter((x) => x.id !== m.id);
      sky.remove(`m:${m.id}`);
      showSeen("forgotten", "", 4000);
      renderLog();
      break;
    case "insight": {
      const s = m.star;
      openRoomData.stars.push(s);
      if (s.resolves) {
        sky.remove(`m:${s.resolves}`);
        openRoomData.memories = openRoomData.memories.filter((x) => x.id !== s.resolves);
      }
      sky.add(insightStar(s));
      setTimeout(() => bell(), 600);
      setTimeout(() => showSeen(s.title, `“${s.theirs}”`), 1400);
      renderLog();
      break;
    }
    case "let-go":
      openRoomData.stars = openRoomData.stars.filter((x) => x.id !== m.id);
      sky.remove(m.id);
      break;
    case "visit":
      showVisit(m.id, m.transcript);
      break;
    case "visit-gone":
      openRoomData.visits = openRoomData.visits.filter((x) => x.id !== m.id);
      renderLog();
      break;
    case "help":
      $("help").hidden = false;
      break;
    case "bell":
      // The monk rings it before he speaks: the bowl first, his words after it fades.
      bell(1.4);
      player.hold(3.5);
      lastAudio = performance.now() + 4000;
      break;
    case "sit":
      sitTogether(m.minutes);
      break;
    case "sit-end":
      pending++;
      endSit(false);
      break;
    case "bow":
      // After a farewell, the room goes quiet: only the sky. Anything brings it back.
      afterWords(() => document.body.classList.add("bowed"));
      break;
    case "replaced":
      replaced = true;
      micOff();
      gate(`<p>The monk is sitting with you in another window.</p><button class="primary" id="retry">sit here instead</button>`, false);
      $("retry").onclick = () => enter();
      break;
    case "error":
      console.error("monk:", m.message);
      break;
  }
}

/** Bumped whenever the conversation moves on: a sit or a bow still waiting is called off. */
let pending = 0;

/** Do something once the monk has finished: said, shown and heard. */
function afterWords(fn: () => void) {
  const g = pending;
  const wait = () => g === pending && (quiet() ? fn() : setTimeout(wait, 300));
  setTimeout(wait, 600);
}

function silence(instant = false) {
  sky.silence(instant);
  document.body.classList.add("silence");
  if (!instant) setTimeout(() => bell(1.6), 1200);
  // Afterwards, for those who want it, one way on: the open room.
  if (companion && cmp(companion.version, OPEN_COMPANION) >= 0) setTimeout(showStay, instant ? 3000 : 32000);
}

const stayEl = $("stay");
function showStay() {
  if (!document.body.classList.contains("silence") || room !== "path") return;
  stayEl.hidden = false;
  requestAnimationFrame(() => stayEl.classList.add("on"));
}
function hideStay() {
  stayEl.classList.remove("on");
  stayEl.hidden = true;
}
stayEl.addEventListener("click", () => switchRoom("open", { fromPath: true }));
$("help-close").addEventListener("click", () => ($("help").hidden = true));

// --- sitting together, in silence (the open room) ---------------------------------

let sit: { start: number; minutes: number; timer: number; endsAt: number } | undefined;
const sitEl = $("sit-end");

function sitTogether(minutes: number) {
  afterWords(() => {
    if (sit) return;
    const start = performance.now();
    sit = { start, minutes, endsAt: start + minutes * 60_000, timer: 0 };
    send({ type: "sitting", minutes }); // (only now: a sit called off before it began never was)
    document.body.classList.add("sitting");
    bell(0.8);
    showSeen("sitting", "", 4000);
    sit.timer = setTimeout(() => {
      // Three soft strikes, then the room comes back.
      bell(0.7);
      setTimeout(() => bell(0.6), 2500);
      setTimeout(() => endSit(true), 5000);
    }, minutes * 60_000) as unknown as number;
  });
}

/** `done`: the time was up (the page tells the monk); otherwise they ended it. */
function endSit(done: boolean, words?: string) {
  if (!sit) return;
  clearTimeout(sit.timer);
  const minutes = (performance.now() - sit.start) / 60_000;
  sit = undefined;
  document.body.classList.remove("sitting");
  sitEl.hidden = true;
  if (done) send({ type: "sat", minutes, ended: "time" });
  else if (words !== undefined) send({ type: "sat", minutes, ended: "visitor", words });
}

let sitHint: number | undefined;
/** A touch during the sit shows the way out, briefly. */
function showSitExit() {
  if (!sit) return;
  sitEl.hidden = false;
  clearTimeout(sitHint);
  sitHint = setTimeout(() => (sitEl.hidden = true), 5000) as unknown as number;
}
sitEl.addEventListener("click", () => endSit(false, ""));

// --- input ------------------------------------------------------------------

$("say").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  pending++; // they've moved on: no sit or bow waiting from before
  if (sit && text.split(/\s+/).length >= 4) endSit(false);
  const heard = cutOff();
  you(text);
  transcript.push({ who: "you", text });
  renderLog();
  send({ type: "say", text, heard });
  if (voiceOn) input.blur(); // back to listening; the box fades away again
});

/** A button that asks once before doing something that can't be undone. */
function twoStep(btn: HTMLElement, ask: string, act: () => void) {
  const label = btn.textContent;
  let armed: number | undefined;
  btn.onclick = (e) => {
    e.stopPropagation();
    if (armed) {
      clearTimeout(armed);
      armed = undefined;
      return act();
    }
    btn.textContent = ask;
    btn.classList.add("armed");
    armed = setTimeout(() => {
      armed = undefined;
      btn.textContent = label;
      btn.classList.remove("armed");
    }, 4000);
  };
}

/** Bumped whenever the microphone is turned off: a start still waiting (on a permission
 * prompt, say) then knows it's no longer wanted. */
let micGen = 0;

/** The microphone off, here only (the companion's side went with the socket). */
function micOff() {
  micGen++;
  voiceOn = false;
  document.body.classList.toggle("voice", false);
  stopMic?.();
  stopMic = undefined;
  micBtn.dataset.state = "off";
  micBtn.dataset.tip = "speak";
}

async function setVoice(on: boolean) {
  if (!on) {
    micOff();
    player.stop();
    send({ type: "voice", on: false });
    return;
  }
  if (voiceOn && stopMic) return; // already listening
  const gen = ++micGen;
  voiceOn = true;
  document.body.classList.toggle("voice", true);
  await audio().resume();
  micBtn.dataset.state = "loading";
  // The socket may still be opening right after "sit".
  while (ws?.readyState === WebSocket.CONNECTING) await new Promise((r) => setTimeout(r, 50));
  if (gen !== micGen) return;
  send({ type: "voice", on: true });
  try {
    const dot = micBtn.querySelector("span") as HTMLElement;
    const stop = await startMic((pcm, level) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(pcm);
      dot.style.transform = `scale(${1 + Math.min(1.5, level * 6)})`;
    });
    if (gen !== micGen) return stop(); // turned off while the microphone was being asked for
    stopMic = stop;
  } catch (err) {
    if (gen !== micGen) return;
    voiceOn = false;
    document.body.classList.toggle("voice", false);
    micBtn.dataset.state = "error";
    toast("the microphone isn't available");
    console.error(err);
  }
}

micBtn.addEventListener("click", () => setVoice(!voiceOn));

// --- the side panel: what was said, and how you sit --------------------------------

function syncLog() {
  document.body.classList.toggle("log-open", !logEl.hidden);
}
$("log-toggle").addEventListener("click", () => {
  logEl.hidden = !logEl.hidden;
  if (!logEl.hidden) renderLog();
  syncLog();
  ($("log-toggle") as HTMLButtonElement).blur();
});

// Sitting fills the screen. Leaving fullscreen (Esc) leaves a small way back, top left.
const fullBtn = $("full");
function goFull() {
  if (document.fullscreenEnabled && !document.fullscreenElement) document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
}
function syncFull() {
  fullBtn.hidden = !document.fullscreenEnabled || !!document.fullscreenElement;
}
fullBtn.addEventListener("click", goFull);
document.addEventListener("fullscreenchange", syncFull);
syncFull();

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** A row of quiet words that do things. */
function actions(items: [string, () => void, string?][]) {
  const nav = el("nav", "actions");
  for (const [label, act, ask] of items) {
    const b = el("button", undefined, label);
    if (ask) twoStep(b, ask, act);
    else b.onclick = act;
    nav.append(b);
  }
  return nav;
}

/** Choices (the voice, the mind): small words, the current one bright. */
function choices(label: string, list: Choice[] | undefined, current: string | undefined, pick: (id: string) => void) {
  if (!list || list.length < 2) return undefined;
  const row = el("div", "choice");
  row.append(el("span", "label", label));
  for (const c of list) {
    const b = el("button", c.id === current ? "on" : undefined, c.name);
    b.title = c.note;
    b.onclick = () => pick(c.id);
    row.append(b);
  }
  return row;
}

function renderLog() {
  if (logEl.hidden) return; // drawn when opened
  linesEl.innerHTML = "";
  const p = loadPrefs();
  const other: Room = room === "path" ? "open" : "path";
  const canOpen = !!companion && cmp(companion.version, OPEN_COMPANION) >= 0;
  linesEl.append(
    actions([
      ...(canOpen ? ([[ROOM_WORDS[other], () => switchRoom(other)]] as [string, () => void][]) : []),
      ["save", () => saveSitting()],
      ["open a saved one", () => pickSitting()],
      ...(room === "path" ? ([["begin again", () => beginAgain(), "forget this sitting?"]] as [string, () => void, string][]) : []),
    ]),
  );
  const settings = el("div", "settings");
  const voice = choices("voice", companion?.voices, p.voice ?? companion?.defaultVoice, (id) => {
    savePrefs({ ...loadPrefs(), voice: id });
    send({ type: "voice-id", id });
    renderLog();
  });
  const mind = choices("mind", companion?.models, p.model ?? companion?.defaultModel, (id) => {
    savePrefs({ ...loadPrefs(), model: id });
    switchRoom(room); // the same conversation, with another mind
  });
  // How a new zen comes in: by itself on the way in, or with a button to press.
  const updates = companion?.updates
    ? choices(
        "updates",
        [
          { id: "auto", name: "automatic", note: "a new zen is put in place by itself when you come in" },
          { id: "ask", name: "ask first", note: "a new zen waits for you to press update" },
        ],
        p.autoUpdate ? "auto" : "ask",
        (id) => {
          savePrefs({ ...loadPrefs(), autoUpdate: id === "auto" });
          renderLog();
        },
      )
    : undefined;
  if (voice) settings.append(voice);
  if (mind) settings.append(mind);
  if (updates) settings.append(updates);
  if (settings.childElementCount) linesEl.append(settings);

  if (room === "open") {
    const mem = el("section", "memory");
    mem.append(el("h3", undefined, "what the monk remembers"));
    if (!openRoomData.memories.length) mem.append(el("p", "fine", "nothing yet"));
    for (const m of openRoomData.memories) {
      const row = el("p", "mem", m.note);
      const f = el("button", "forget", "forget");
      twoStep(f, "forget this?", () => send({ type: "forget", id: m.id }));
      row.append(f);
      mem.append(row);
    }
    mem.append(el("p", "fine", "kept on this Mac. The monk reads it each time you sit, through your Claude account."));
    linesEl.append(mem);
    if (openRoomData.visits.length) {
      const earlier = el("section", "earlier");
      earlier.append(el("h3", undefined, "earlier"));
      for (const v of [...openRoomData.visits].reverse()) {
        const row = el("div", "visit");
        row.dataset.id = v.id;
        const head = el("button", "when", fuzzyDate(v.start));
        head.onclick = () => send({ type: "visit", id: v.id });
        row.append(head);
        if (v.summary) row.append(el("p", "summary", v.summary));
        const go = el("button", "forget", "let this go");
        twoStep(go, "let this visit go?", () => send({ type: "let-visit-go", id: v.id }));
        row.append(go);
        earlier.append(row);
      }
      linesEl.append(earlier);
    }
    linesEl.append(el("h3", undefined, transcript.length ? "today" : ""));
  }

  const said = el("div", "said");
  // The reply still being said or shown isn't written down yet: no spoiling it here.
  const unfinished = !quiet() && transcript.at(-1)?.who === "monk";
  transcript.forEach((l, i) => {
    if (unfinished && i === transcript.length - 1) return;
    const line = el("p", l.who, l.text);
    // Any earlier reply of the monk's is a place to return to; the sitting forks from there.
    if (l.cp && i < transcript.length - 1) {
      const back = el("button", "return", "return here");
      twoStep(back, "forget what came after?", () => {
        logEl.hidden = true;
        syncLog();
        if (voiceOn) player.stop();
        send({ type: "rewind", lines: l.cp });
      });
      line.append(back);
    }
    said.append(line);
  });
  linesEl.append(said);
  if (room === "open")
    linesEl.append(actions([["forget everything", () => send({ type: "forget", id: "all" }), "all of it, and the sky too?"]]));
}

function beginAgain() {
  document.body.classList.remove("silence");
  hideStay();
  transcript = [];
  logEl.hidden = true;
  syncLog();
  send({ type: "reset" });
}

/** An earlier visit, read back in the panel, under its date. */
function showVisit(id: string, lines: Line[]) {
  const row = linesEl.querySelector<HTMLElement>(`.visit[data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  const open = row.querySelector(".said");
  if (open) return void open.remove();
  const said = el("div", "said");
  for (const l of lines) said.append(el("p", l.who, l.text));
  row.append(said);
}

/** "a sunday evening, late november": time as it's remembered, not as it's logged. */
function fuzzyDate(iso: string) {
  const d = new Date(iso);
  const h = d.getHours();
  const part = h < 5 ? "night" : h < 12 ? "morning" : h < 17 ? "afternoon" : h < 22 ? "evening" : "night";
  const day = d.getDate();
  const when = day <= 10 ? "early" : day <= 20 ? "mid" : "late";
  const month = d.toLocaleDateString("en-US", { month: "long" }).toLowerCase();
  const weekday = d.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
  const recent = Date.now() - d.getTime() < 6 * 86400_000;
  return recent ? `${weekday} ${part}` : `a ${weekday} ${part}, ${when} ${month}`;
}

// --- saving and opening sittings ---------------------------------------------------
// Everything saves to a .zen file (the conversations, the lights, what the monk
// remembers) to continue later or on another Mac. Open one from the ··· panel, or by
// dropping the file anywhere on the page.

function toast(text: string) {
  const t = el("div", "toast", text);
  document.body.append(t);
  setTimeout(() => t.classList.add("gone"), 3500);
  setTimeout(() => t.remove(), 5000);
}

async function saveSitting() {
  try {
    const r = await fetch(`${COMPANION}/export`, { targetAddressSpace: "loopback" } as RequestInit);
    if (!r.ok) throw new Error(String(r.status));
    const blob = new Blob([await r.text()], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `zen ${new Date().toISOString().slice(0, 10)}.zen`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    toast(room === "open" ? "saved. it holds what the monk remembers too: keep it somewhere private." : "saved. open it again any time to carry on.");
  } catch (e) {
    toast(`couldn't save (${(e as Error).message})`);
  }
}

function pickSitting() {
  const pick = document.createElement("input");
  pick.type = "file";
  pick.accept = ".zen,application/json";
  pick.onchange = () => pick.files?.[0] && openSitting(pick.files[0]);
  pick.click();
}

async function openSitting(file: File) {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    return toast("that file isn't a saved zen");
  }
  try {
    const r = await fetch(`${COMPANION}/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      targetAddressSpace: "loopback",
    } as RequestInit);
    const res = (await r.json()) as { ok: boolean; error?: string; room?: Room };
    if (!res.ok) return toast(res.error ?? "couldn't open that");
    logEl.hidden = true;
    syncLog();
    document.body.classList.remove("silence");
    toast("it's back.");
    // In the room, the companion sends it over; before it, the door shows "return".
    if ($("room").hidden) enter();
    else if (res.room && res.room !== room) switchRoom(res.room);
  } catch (e) {
    toast(`couldn't open it (${(e as Error).message})`);
  }
}

// Drop a saved sitting anywhere.
let drags = 0;
const hasFile = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
addEventListener("dragenter", (e) => {
  if (!hasFile(e)) return;
  e.preventDefault();
  if (drags++ === 0) document.body.classList.add("dropping");
});
addEventListener("dragover", (e) => hasFile(e) && e.preventDefault());
addEventListener("dragleave", () => {
  if (--drags <= 0) (drags = 0), document.body.classList.remove("dropping");
});
addEventListener("drop", (e) => {
  if (!hasFile(e)) return;
  e.preventDefault();
  drags = 0;
  document.body.classList.remove("dropping");
  const f = e.dataTransfer?.files[0];
  if (f) openSitting(f);
});

addEventListener("keydown", (e) => {
  if (document.body.classList.contains("bowed")) document.body.classList.remove("bowed");
  if (sit) return void (e.key === "Escape" ? showSitExit() : undefined);
  if (e.key === "Escape") {
    logEl.hidden = true;
    syncLog();
    pinned = undefined;
    card.hidden = true;
  } else if (document.activeElement !== input && e.key.length === 1 && !e.metaKey && !e.ctrlKey && $("gate").hidden) input.focus();
});
addEventListener("pointerdown", () => {
  document.body.classList.remove("bowed");
  if (sit) showSitExit();
});

/** #sky: watch the whole path light up, then go out (no conversation). */
function demo(stars: Star[]) {
  $("room").hidden = true;
  const order = ["solid-self", "witness", "essence", "motion", "causation", "nihilism", "two-truths", "emptiness-absolute", "nirvana-elsewhere", "middle-position"];
  stars.forEach((s, i) => setTimeout(() => sky.glimmer(s.id), 300 + i * 150));
  order.forEach((id, i) =>
    setTimeout(() => {
      sky.dissolve(id);
      bell(0.5);
    }, 2500 + i * 2200),
  );
  setTimeout(() => silence(), 2500 + order.length * 2200 + 2000);
}

// --- what the lights mean ---------------------------------------------------

/** The visitor's own words for each light they've earned. */
let seen: Record<string, string> = {};
/** How they got to each light, recalled to them by the monk. */
let remembered: Record<string, string> = {};
const seenEl = $("seen");
const card = $("star-card");
let seenTimer: number | undefined;

/** When a light appears (or the monk remembers something), say it in a line; it fades. */
function showSeen(name: string, plain: string, ms = 11000) {
  seenEl.innerHTML = "";
  seenEl.append(el("span", "name", name), el("span", undefined, plain));
  seenEl.classList.add("on");
  clearTimeout(seenTimer);
  seenTimer = setTimeout(() => seenEl.classList.remove("on"), ms) as unknown as number;
}

/** A star clicked stays open (with a way to let it go, in the open room). */
let pinned: string | undefined;

/** Point at a star to see what it was: the view you held, what you saw, why it matters. */
function showCard(x: number, y: number, pin = false) {
  const hit = sky.starAt(x, y);
  if (!pin && pinned) return;
  if (pin) pinned = hit?.star.id;
  // Only what's been seen through has a card: an unlit view would give the game away.
  const worth = hit && (hit.star.kind ? hit.star.kind !== "ring" || hit.lit : hit.lit && !!hit.star.view);
  document.body.style.cursor = worth ? "help" : "";
  if (!hit || !worth) return void ((card.hidden = true), (pinned = undefined));
  const { star, at } = hit;
  const row = (label: string, text: string) => {
    const p = el("p");
    p.append(el("span", "label", label), text);
    return p;
  };
  card.innerHTML = "";
  if (star.kind === "thread") card.append(el("p", "name", "something you're working through"), el("p", "memory", star.view));
  else if (star.kind === "ring") card.append(el("p", "name", "the path"), el("p", "memory", "ten lights, walked one by one, and then let go."));
  else if (star.kind === "insight") {
    card.append(el("p", "name", star.name), el("p", "memory", star.remembrance ?? ""));
    if (star.theirs) card.append(row("in your words", `“${star.theirs}”`));
    if (star.at) card.append(row("when", fuzzyDate(star.at)));
    if (pinned === star.id) {
      const go = el("button", "let-go", "let it go");
      twoStep(go, "let this light go?", () => {
        send({ type: "let-go", id: star.id });
        card.hidden = true;
        pinned = undefined;
      });
      card.append(go);
    }
  } else {
    card.append(el("p", "name", star.name), el("p", "memory", remembered[star.id] || star.plain));
    if (seen[star.id]) card.append(row("in your words", `“${seen[star.id]}”`));
    card.append(row("where you started", star.view));
  }
  card.classList.toggle("pinned", pinned === star.id);
  card.hidden = false;
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  // Below the star, unless that would cover the monk's words: then above it, or beside it.
  const text = monkEl.textContent ? monkEl.getBoundingClientRect().top : innerHeight;
  const below = at[1] + 22;
  const fitsBelow = below + h <= text;
  const fitsAbove = at[1] - 22 - h > 8;
  let left = at[0] - w / 2;
  let top = fitsBelow || !fitsAbove ? below : at[1] - 22 - h;
  if (!fitsBelow && !fitsAbove) {
    left = at[0] + w + 40 < innerWidth ? at[0] + 24 : at[0] - w - 24;
    top = Math.max(12, at[1] - 24);
  }
  card.style.left = `${Math.min(innerWidth - w - 12, Math.max(12, left))}px`;
  card.style.top = `${top}px`;
}

$("sky").addEventListener("pointermove", (e) => showCard(e.clientX, e.clientY));
$("sky").addEventListener("click", (e) => showCard(e.clientX, e.clientY, true));
$("sky").addEventListener("pointerleave", () => !pinned && (card.hidden = true));

// Step out of the room when the page isn't in front: sound fades, the voice and the
// words pause, and both pick up where they were on return.
let present = true;
const presence = () => {
  const now = !document.hidden && document.hasFocus();
  if (now === present) return;
  present = now;
  setPresent(now);
};
for (const ev of ["visibilitychange", "blur", "focus"]) addEventListener(ev, presence);

// Browsers keep audio locked until the visitor interacts; unlock on the first touch or key.
const unlock = () => {
  if (audio().state !== "suspended") return;
  audio().resume();
  if (location.hash === "#sky") startAmbience();
};
for (const ev of ["pointerdown", "keydown", "touchstart"]) addEventListener(ev, unlock, { capture: true });

// Tuning from the console: zenLead(0.4) shows words further ahead of the voice.
(window as any).zenLead = (s: number) => (Player.LEAD = s);

boot();
