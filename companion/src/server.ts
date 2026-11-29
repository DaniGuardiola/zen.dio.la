/**
 * zen companion: runs locally, serves the monk to the zen web page over a
 * loopback WebSocket. The page may be zen.dio.la or the copy served here.
 */
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { sky } from "./curriculum.ts";
import { backfill, rememberOld } from "./backfill.ts";
import { Monk, MODELS, DEFAULT_MODEL, claudeCli, type MonkEvent } from "./monk.ts";
import { load, reset, rewind, type Sitting } from "./state.ts";
import { DEFAULT_VOICE, Voice, stopSidecar, voices } from "./voice.ts";
import { monkStatus, readiness, refreshMonk, sleepVoice, stopFetch, voiceGone, voiceStatus } from "./prepare.ts";
import { exportAll, importAny, dropSessions } from "./transfer.ts";
import { pathRoom } from "./path.ts";
import {
  currentVisit, forget, letGo, letVisitGo, loadOpen, loadVisit, openRoom, openSky, resetOpen, rewindVisit, saveOpen,
  type OpenState, type Visit,
} from "./open.ts";
import { scrub, summarizeAll } from "./summarize.ts";
import { canUpdate, startUpdate, updateState } from "./update.ts";
import pkg from "../package.json" with { type: "json" };

const PORT = Number(process.env.ZEN_PORT ?? 47470);
/** How this companion was installed: "brew" (formula), "app" (zen.app from the .dmg) or "dev". */
const INSTALL = process.env.ZEN_INSTALL ?? (import.meta.url.includes("$bunfs") ? "brew" : "dev");
const WEB_DIR = process.env.ZEN_WEB_DIR ?? join(import.meta.dir, "..", "..", "web", "dist");
const ALLOWED = [
  "https://zen.dio.la",
  ...(process.env.ZEN_DEV ? ["http://localhost:5173", "http://127.0.0.1:5173"] : []),
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
];

const HOSTS = [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`];

const cors = (origin: string | null): Record<string, string> =>
  origin && ALLOWED.includes(origin)
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Private-Network": "true",
        Vary: "Origin",
      }
    : {};

/** From one of our pages? (Same-origin GETs carry no Origin, but do say they're same-origin.) */
const ours = (req: Request, origin: string | null) =>
  origin ? ALLOWED.includes(origin) : req.headers.get("sec-fetch-site") === "same-origin";

type Conn = {
  model: string;
  voiceId: string;
  room: "path" | "open";
  write: boolean; // they'll write rather than speak
  fromPath: boolean; // came to the open room straight from the end of the path
  visit?: Visit; // open room: this visit
  monk?: Monk;
  voice?: Voice;
  heard?: string;
  muteTurn?: number;
  flushed?: number;
  /** Sitting in silence together (open room), until this time. */
  sitUntil?: number;
  chain: Promise<unknown>;
};
type WS = ServerWebSocket<Conn>;

let sitting: Sitting = load();
let open: OpenState = loadOpen();
await backfill(sitting);
rememberOld(sitting, claudeCli()); // in the background; the page picks it up on next load
let active: WS | undefined; // one sitting at a time
// When a zen page last looked for us (waiting for the install, or getting the room ready).
// zen.app asks, so it doesn't open a second page on first launch.
let watchedAt = 0;

/** What zen is doing now, in a few words the menu bar can show. */
function state() {
  refreshMonk(60_000); // for the menu bar, with no page open: now and then (never again once ready)
  const voice = voiceStatus();
  const monk = monkStatus();
  const room = active?.data.room ?? null;
  return {
    sitting: !!active,
    room,
    lights: room === "open" ? open.stars.length : sitting.order.length,
    voice: voice.state,
    done: voice.done,
    total: voice.total,
    monk: monk.state,
    needs:
      monk.state === "needed"
        ? /sign/i.test(monk.message ?? "") ? "Sign in to Claude" : "Needs Claude Code"
        : voice.state === "error"
          ? "The voice couldn't start"
          : undefined,
  };
}

function send(ws: WS, msg: object) {
  ws.send(JSON.stringify(msg));
}

function hello(ws: WS) {
  if (ws.data.room === "open") return helloOpen(ws);
  send(ws, {
    type: "hello",
    room: "path",
    version: pkg.version,
    sky: sky(),
    noticed: Object.keys(sitting.noticed),
    dissolved: sitting.order,
    seen: sitting.seen ?? {}, // the visitor's own words for each light
    // How they got to each light; older lights only have the monk's own note.
    remembered: Object.fromEntries(
      sitting.order.map((id) => [id, sitting.remembered?.[id] ?? sitting.dissolved[id] ?? ""]),
    ),
    silence: sitting.silence,
    transcript: sitting.transcript,
    // Points the visitor can return to (transcript lengths after a finished reply).
    checkpoints: sitting.checkpoints.map((c) => c.lines),
  });
}

/** The open room: their sky, what the monk remembers, earlier visits, this visit so far. */
function helloOpen(ws: WS) {
  const v = (ws.data.visit ??= currentVisit(open));
  send(ws, {
    type: "hello",
    room: "open",
    version: pkg.version,
    sky: [],
    open: {
      ...openSky(open),
      memories: open.memories.filter((m) => !m.resolvedBy),
      visits: open.visits.filter((x) => x.id !== v.id && x.lines > 0).map(({ id, start, summary }) => ({ id, start, summary })),
      path: sitting.silence ? sitting.order.length : 0, // the path, if walked, is a small ring of lights
      help: !!v.help, // crisis lines the monk put up this visit
    },
    noticed: [],
    dissolved: [],
    silence: false,
    transcript: v.transcript,
    checkpoints: v.checkpoints.map((c) => c.lines),
  });
}

function startMonk(ws: WS) {
  const c = ws.data;
  const room =
    c.room === "open"
      ? openRoom(open, (c.visit ??= currentVisit(open)), {
          write: c.write,
          fromPath: c.fromPath ? sitting : undefined,
          prepare: () => summarizeAll(open, () => open, c.visit?.id),
        })
      : pathRoom(sitting, { write: c.write });
  c.monk = new Monk(room, (e: MonkEvent) => {
    send(ws, e);
    if (e.type === "forgot") scrub(open, () => open);
    const v = c.voice;
    if (!v) return;
    if (e.type === "turn") v.newTurn();
    if (e.type === "delta" && c.muteTurn !== e.turn) v.feed(e.turn, e.text);
    if ((e.type === "said" || e.type === "done") && c.muteTurn !== e.turn && c.flushed !== e.turn) {
      c.flushed = e.turn;
      v.flush(e.turn);
    }
  }, c.model);
  c.monk.start();
}

function say(ws: WS, text: string, heard?: string, hidden = false) {
  const c = ws.data;
  c.chain = c.chain.then(() => c.monk?.say(text, { heard, hidden }));
}

/**
 * Words during a silent sit: a cough or an "mm" is part of sitting; real words end it.
 * Returns whether to pass them to the monk.
 */
function sitting_(ws: WS, text: string) {
  const c = ws.data;
  if (!c.sitUntil || Date.now() > c.sitUntil) return true;
  if ((text.match(/[\p{L}']+/gu) ?? []).length < 4) return false;
  c.sitUntil = undefined;
  send(ws, { type: "sit-end" });
  return true;
}

/** Leave the conversation as it is (to start it again, elsewhere or changed). */
function stopMonk(ws: WS) {
  ws.data.sitUntil = undefined;
  ws.data.monk?.close();
  ws.data.monk = undefined;
  ws.data.voice?.cancel();
  ws.data.voice?.reset();
}

const server = Bun.serve<Conn>({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req, srv) {
    const url = new URL(req.url);
    // Only ever reached as ourselves: a page that rebinds its own name to this address
    // (DNS rebinding) would otherwise count as same-origin.
    if (!HOSTS.includes(req.headers.get("host") ?? "")) return new Response("forbidden", { status: 403 });
    const origin = req.headers.get("origin");
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });

    if ((url.pathname === "/health" && url.searchParams.has("waiting")) || url.pathname === "/ready") watchedAt = Date.now();
    if (url.pathname === "/health")
      return Response.json(
        {
          app: "zen",
          version: pkg.version,
          protocol: 2, // 2: /ready
          models: MODELS,
          defaultModel: DEFAULT_MODEL,
          voices: voices(),
          defaultVoice: DEFAULT_VOICE,
          install: INSTALL,
          updates: canUpdate(), // can replace itself with a newer zen (POST /update)
          watched: Date.now() - watchedAt < 8000,
          sitting: { lines: sitting.transcript.length, lights: sitting.order.length, silence: sitting.silence },
          open: { visits: open.visits.filter((v) => v.lines > 0).length, lights: open.stars.length, last: open.visits.at(-1)?.last },
          // What zen is doing now, for the menu bar.
          state: state(),
        },
        { headers: cors(origin) },
      );

    // What the room still needs (Claude Code, the voice); getting it ready is started here.
    if (url.pathname === "/ready") {
      if (!ours(req, origin)) return new Response("forbidden", { status: 403 });
      // Someone's about to sit: write up earlier visits now, so the monk remembers them from the first word.
      if (!active) summarizeAll(open, () => open, currentVisit(open).id);
      return Response.json(readiness(url.searchParams.get("voice") === "1", url.searchParams.get("retry") === "1"), { headers: cors(origin) });
    }

    if (url.pathname === "/ws") {
      // Browsers always send Origin; only our own pages may sit with the monk.
      if (!origin || !ALLOWED.includes(origin)) return new Response("forbidden", { status: 403 });
      const q = url.searchParams;
      const model = MODELS.some((m) => m.id === q.get("model")) ? q.get("model")! : DEFAULT_MODEL;
      const voiceId = voices().some((v) => v.id === q.get("voice")) ? q.get("voice")! : DEFAULT_VOICE;
      const data: Conn = {
        model,
        voiceId,
        room: q.get("room") === "open" ? "open" : "path",
        write: q.get("mode") === "write",
        fromPath: q.get("from") === "path",
        chain: Promise.resolve(),
      };
      return srv.upgrade(req, { data }) ? undefined : new Response("upgrade failed", { status: 400 });
    }

    // Claude Code missing or signed out: open Terminal with what fixes it, ready to run.
    if (url.pathname === "/terminal" && req.method === "POST") {
      if (!origin || !ALLOWED.includes(origin)) return new Response("forbidden", { status: 403 });
      const cli = claudeCli();
      const script = cli
        ? `#!/bin/sh\nclear\necho "Sign in to Claude, then go back to the zen page."\necho\nexec "${cli}"\n`
        : `#!/bin/sh\nclear\necho "Installing Claude Code. Once it's done, sign in with your Claude account, then go back to the zen page."\necho\ncurl -fsSL https://claude.ai/install.sh | bash && exec "$HOME/.local/bin/claude"\n`;
      const file = join(tmpdir(), "zen-claude.command");
      writeFileSync(file, script, { mode: 0o755 });
      const ok = (await Bun.spawn(["open", "-a", "Terminal", file]).exited) === 0;
      return Response.json({ ok }, { status: ok ? 200 : 500, headers: cors(origin) });
    }

    // The menu bar: put the voice to sleep now (it frees its memory; it wakes on its own when needed).
    if (url.pathname === "/sleep" && req.method === "POST") {
      if (origin && !ALLOWED.includes(origin)) return new Response("forbidden", { status: 403 });
      sleepVoice();
      return Response.json({ ok: true }, { headers: cors(origin) });
    }

    // Save the sitting to a file / open a saved one (the page offers both, and drag and drop).
    if (url.pathname === "/export") {
      if (!ours(req, origin)) return new Response("forbidden", { status: 403 });
      return Response.json(exportAll(sitting, open), { headers: cors(origin) });
    }

    if (url.pathname === "/import" && req.method === "POST") {
      if (!ours(req, origin)) return new Response("forbidden", { status: 403 });
      try {
        const next = importAny(await req.json(), sitting, open);
        if (active) stopMonk(active);
        sitting = next.sitting;
        open = next.open;
        scrub(open, () => open); // (what was forgotten there stays forgotten here)
        if (active) {
          active.data.visit = undefined;
          hello(active);
          startMonk(active);
        }
        return Response.json({ ok: true, lines: sitting.transcript.length, room: next.room }, { headers: cors(origin) });
      } catch (e) {
        return Response.json({ ok: false, error: (e as Error).message }, { status: 400, headers: cors(origin) });
      }
    }

    if (url.pathname === "/reset" && req.method === "POST") {
      if (!origin || !ALLOWED.includes(origin)) return new Response("forbidden", { status: 403 });
      if (active) {
        active.data.monk?.close();
        active.data.monk = undefined;
        active.close();
      }
      sitting = reset();
      return Response.json({ ok: true }, { headers: cors(origin) });
    }

    // Updating: the page asks (POST), then watches how it goes (GET) until the new zen answers.
    if (url.pathname === "/update" && req.method === "GET") {
      if (!ours(req, origin)) return new Response("forbidden", { status: 403 });
      return Response.json(updateState(), { headers: cors(origin) });
    }
    if (url.pathname === "/update" && req.method === "POST") {
      if (!ours(req, origin)) return new Response("forbidden", { status: 403 });
      if (INSTALL === "app") {
        if (!canUpdate()) return Response.json({ state: "error", message: "this zen can't replace itself" }, { status: 409, headers: cors(origin) });
        const r = startUpdate({
          force: url.searchParams.has("force"), // pressed, not the automatic way in
          busy: () => !!active, // someone in the room in another window
          beforeRestart: () => active && stopMonk(active),
        });
        return Response.json(r, { status: r.ok ? 200 : 409, headers: cors(origin) });
      }
      // The old Homebrew formula: upgrade, then let launchd restart us.
      if (INSTALL !== "brew") return Response.json({ ok: false, install: INSTALL }, { status: 409, headers: cors(origin) });
      // Homebrew installs: upgrade, then let launchd restart us.
      Bun.spawn(["/bin/sh", "-c", "brew upgrade daniguardiola/tap/zen && brew services restart daniguardiola/tap/zen"], {
        stdio: ["ignore", "inherit", "inherit"],
      });
      return Response.json({ ok: true }, { headers: cors(origin) });
    }

    // Local copy of the web page (works with no network permission prompts).
    const path = join(WEB_DIR, url.pathname === "/" ? "index.html" : url.pathname);
    if (path.startsWith(WEB_DIR) && existsSync(path)) return new Response(Bun.file(path));
    if (existsSync(join(WEB_DIR, "index.html"))) return new Response(Bun.file(join(WEB_DIR, "index.html")));
    return new Response("zen companion is running. The web page is not built here.", { status: 404 });
  },
  websocket: {
    maxPayloadLength: 1 << 24,
    open(ws) {
      if (active && active !== ws) {
        send(active, { type: "replaced" });
        active.close();
      }
      active = ws;
      hello(ws);
      startMonk(ws);
    },
    async message(ws, raw) {
      const c = ws.data;
      if (typeof raw !== "string") return c.voice?.mic(raw as Buffer);
      const m = JSON.parse(raw);
      switch (m.type) {
        case "say": // text mode; `heard` is how much of the reply was revealed
          if (sitting_(ws, String(m.text))) say(ws, String(m.text), m.heard);
          return;
        case "voice":
          if (m.on && !c.voice) {
            send(ws, { type: "voice", state: "loading" });
            const v = new Voice(
              (msg) => send(ws, msg),
              (text) => {
                const heard = c.heard;
                c.heard = undefined;
                if (sitting_(ws, text)) say(ws, text, heard);
              },
              () => {
                // Visitor started talking over the monk: stop feeding TTS for this turn.
                c.muteTurn = c.monk?.turn;
              },
              c.voiceId,
            );
            try {
              c.voice = v; // (set now: if the page goes while the voice wakes, closing it still lets it sleep)
              await v.connect();
              if (c.voice !== v) return v.close(); // turned off, or gone, while it woke
              send(ws, { type: "voice", state: "on" });
            } catch (e) {
              if (c.voice === v) c.voice = undefined;
              voiceGone();
              send(ws, { type: "voice", state: "error", message: String((e as Error).message) });
            }
          } else if (!m.on && c.voice) {
            c.voice.close();
            c.voice = undefined;
            send(ws, { type: "voice", state: "off" });
          }
          return;
        case "audible":
          return c.voice?.setAudible(!!m.on);
        case "voiced":
          return c.voice?.setVoiced(!!m.on);
        case "heard": // after a barge-in, what the visitor actually heard of this turn
          c.heard = String(m.text ?? "");
          return;
        case "rewind": {
          // Return to just after a monk reply: the conversation forks from there.
          stopMonk(ws);
          const ok = c.room === "open" ? rewindVisit(open, c.visit!, Number(m.lines)) : rewind(sitting, Number(m.lines));
          if (!ok) send(ws, { type: "error", message: "nothing to return to there" });
          hello(ws);
          startMonk(ws);
          return;
        }
        case "reset": // the path: begin again
          if (c.room !== "path") return;
          stopMonk(ws);
          sitting = reset();
          hello(ws);
          startMonk(ws);
          return;
        case "voice-id": // a different voice for the monk, from now on
          if (!voices().some((v) => v.id === m.id)) return;
          c.voiceId = m.id;
          c.voice?.setVoice(m.id);
          return;
        // --- the open room ---
        case "forget": {
          if (c.room !== "open") return;
          if (m.id === "all") {
            // Everything: memories, sky, every visit and its conversations.
            stopMonk(ws);
            const sessions = open.visits.flatMap((x) => letVisitGo(open, x.id));
            dropSessions(sessions);
            open = resetOpen();
            c.visit = undefined;
            hello(ws);
            startMonk(ws);
            return;
          }
          if (forget(open, String(m.id))) {
            saveOpen(open);
            scrub(open, () => open); // the notes of earlier visits let go of it too
            send(ws, { type: "forgot", id: m.id });
            // The monk already read its memories this visit: tell it, quietly.
            c.monk?.room.kind === "open" && c.monk.note(`[the visitor asked you to forget this, and it is forgotten: don't bring it up again]`);
          }
          return;
        }
        case "let-go":
          if (c.room === "open" && letGo(open, String(m.id))) send(ws, { type: "let-go", id: m.id });
          return;
        case "let-visit-go": {
          if (c.room !== "open" || m.id === c.visit?.id) return;
          dropSessions(letVisitGo(open, String(m.id)));
          scrub(open, () => open);
          send(ws, { type: "visit-gone", id: m.id });
          return;
        }
        case "visit": {
          // An earlier visit, to read back.
          const v = c.room === "open" && open.visits.some((x) => x.id === m.id) ? loadVisit(String(m.id)) : undefined;
          send(ws, { type: "visit", id: m.id, transcript: v?.transcript ?? [] });
          return;
        }
        case "sitting": // the page has really begun the silent sit
          c.sitUntil = Date.now() + Math.min(20, Math.max(1, Number(m.minutes) || 1)) * 60_000 + 15_000;
          return;
        case "sat": {
          // The silent sit is over: tell the monk how it went.
          if (!c.sitUntil) return;
          c.sitUntil = undefined;
          const min = Math.max(1, Math.round(Number(m.minutes) || 0));
          const words = typeof m.words === "string" && m.words.trim() ? m.words.trim() : "";
          const note =
            m.ended === "visitor"
              ? `[they ended the sit after ${min} minute${min > 1 ? "s" : ""}${words ? `, saying: "${words}"` : ""}]`
              : `[the sit ended after ${min} minute${min > 1 ? "s" : ""}; they stayed silent]`;
          say(ws, note, undefined, true);
          return;
        }
      }
    },
    close(ws) {
      ws.data.monk?.close();
      ws.data.voice?.close();
      if (active === ws) active = undefined;
    },
  },
});

console.log(`zen companion ${pkg.version} on http://127.0.0.1:${server.port}`);
const bye = () => (stopSidecar(), stopFetch(), process.exit(0));
process.on("SIGINT", bye);
// Run by zen.app: if the app goes away (quit, crash, killed), go with it.
if (INSTALL === "app")
  setInterval(() => {
    if (process.ppid === 1) bye();
  }, 2000);
process.on("SIGTERM", bye);
