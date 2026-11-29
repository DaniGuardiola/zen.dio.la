/**
 * Save a sitting to a file and open it again later (or on another Mac).
 *
 * The monk's memory is two things: zen's own record (sitting.json) and the Claude
 * conversation it resumes (session transcripts kept by Claude Code). A saved sitting
 * carries both, so the monk remembers everything after an import.
 *
 * Format 2 (a whole zen) holds the path and the open room together; format 1 files
 * (the path alone) still open.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DATA_DIR, save, type Sitting } from "./state.ts";
import { allVisits, saveOpen, writeVisit, resetOpen, MEMORY_KINDS, THEMES, type OpenState, type Visit } from "./open.ts";

export type SavedSitting = {
  app: "zen";
  kind: "sitting";
  format: 1;
  saved: string; // ISO date
  sitting: Sitting;
  /** session id -> its transcript (.jsonl) */
  sessions: Record<string, string>;
};

const projects = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
/** Where Claude Code keeps conversations started in our data folder. */
const ourProject = () => join(projects(), DATA_DIR.replace(/[^a-zA-Z0-9]/g, "-"));
const SESSION = /^[0-9a-f-]{36}$/;

function findSession(id: string): string | undefined {
  const mine = join(ourProject(), `${id}.jsonl`);
  if (existsSync(mine)) return mine;
  // Older installs (or a moved data folder) may have it under another project folder.
  try {
    for (const dir of readdirSync(projects())) {
      const p = join(projects(), dir, `${id}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch {}
  return undefined;
}

/** The conversations these hold (session id -> transcript). */
function sessionsOf(convs: { sessionId?: string; checkpoints: { session: string }[] }[]) {
  const ids = new Set(convs.flatMap((s) => [s.sessionId, ...s.checkpoints.map((c) => c.session)]).filter((x): x is string => !!x && SESSION.test(x)));
  const sessions: Record<string, string> = {};
  for (const id of ids) {
    const p = findSession(id);
    if (p) sessions[id] = readFileSync(p, "utf8");
  }
  return sessions;
}

export function exportSitting(s: Sitting): SavedSitting {
  return { app: "zen", kind: "sitting", format: 1, saved: new Date().toISOString(), sitting: s, sessions: sessionsOf([s]) };
}

export type SavedZen = {
  app: "zen";
  kind: "zen";
  format: 2;
  saved: string;
  path?: { sitting: Sitting; sessions: Record<string, string> };
  open?: { state: OpenState; visits: Visit[]; sessions: Record<string, string> };
};

/** Everything: the path and the open room, with the conversations behind them. */
export function exportAll(s: Sitting, o: OpenState): SavedZen {
  const visits = allVisits();
  return {
    app: "zen",
    kind: "zen",
    format: 2,
    saved: new Date().toISOString(),
    ...(s.transcript.length ? { path: { sitting: s, sessions: sessionsOf([s]) } } : {}),
    // What they asked to forget goes too: the other Mac must keep leaving it out of its notes.
    ...(visits.length || o.memories.length || o.stars.length ? { open: { state: { ...o, scrubbed: 0 }, visits, sessions: sessionsOf(visits) } } : {}),
  };
}

/** Delete conversations zen no longer needs (a visit let go, everything forgotten). */
export function dropSessions(ids: string[]) {
  for (const id of ids) {
    if (!SESSION.test(id)) continue;
    rmSync(join(ourProject(), `${id}.jsonl`), { force: true });
  }
}

function writeSessions(sessions: Record<string, string> | undefined) {
  const dir = ourProject();
  mkdirSync(dir, { recursive: true });
  for (const [id, text] of Object.entries(sessions ?? {})) {
    if (!SESSION.test(id) || typeof text !== "string") continue;
    writeFileSync(join(dir, `${id}.jsonl`), text);
  }
}

const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");

/**
 * Open any saved file: a whole zen (format 2) or a path sitting (format 1). What it
 * replaces is backed up first. Returns the new state, and which room it's mostly about.
 */
export function importAny(data: unknown, current: Sitting, open: OpenState): { sitting: Sitting; open: OpenState; room: "path" | "open" } {
  const d = data as Omit<Partial<SavedZen>, "kind"> & { kind?: string };
  if (d?.app === "zen" && d.kind === "sitting") return { sitting: importSitting(data, current), open, room: "path" };
  if (!d || d.app !== "zen" || d.kind !== "zen") throw new Error("that isn't a saved zen");
  if (d.format !== 2) throw new Error("that was saved by a newer zen; update zen to open it");
  // Check and build everything first; nothing on this Mac changes until all of it is good.
  const path = d.path ? checkSitting(d.path.sitting) : undefined;
  const next = d.open ? checkOpen(d.open) : undefined;
  if (!path && !next) throw new Error("that saved zen is empty");
  backup(current, open);
  let sitting = current;
  if (path) {
    writeSessions(d.path!.sessions);
    save(path);
    sitting = path;
  }
  let o = open;
  if (next) {
    o = Object.assign(resetOpen(), next.state);
    for (const v of next.visits) writeVisit(v);
    writeSessions(d.open!.sessions);
    saveOpen(o);
  }
  return { sitting, open: o, room: next && !path ? "open" : "path" };
}

const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const pos = (p: unknown): [number, number] =>
  Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n)) ? [Math.max(-1, Math.min(1, p[0])), Math.max(0, Math.min(1, p[1]))] : [0, 0.5];

function checkSitting(x: unknown): Sitting {
  const s = x as Sitting;
  if (!obj(s) || !Array.isArray(s.transcript) || !Array.isArray(s.checkpoints) || !Array.isArray(s.order)) throw new Error("that saved zen is damaged");
  return {
    ...s,
    transcript: s.transcript.filter((l) => obj(l) && typeof l.text === "string"),
    checkpoints: s.checkpoints.filter(obj),
    noticed: obj(s.noticed) ? s.noticed : {},
    dissolved: obj(s.dissolved) ? s.dissolved : {},
    commitments: Array.isArray(s.commitments) ? s.commitments : [],
    silence: !!s.silence,
  };
}

/** What's read into the monk's notes is checked: right shapes, sensible sizes. */
function checkOpen(x: NonNullable<SavedZen["open"]>): { state: Partial<OpenState>; visits: Visit[] } {
  const st = x.state as Partial<OpenState>;
  if (!obj(st) || !Array.isArray(st.memories) || !Array.isArray(st.stars) || !Array.isArray(st.visits)) throw new Error("that saved zen is damaged");
  const memories = st.memories
    .filter(obj)
    .slice(0, 60)
    .map((m) => ({
      id: str(m.id, 12),
      kind: (MEMORY_KINDS as readonly string[]).includes(m.kind) ? m.kind : "life",
      note: str(m.note, 200),
      theme: (THEMES as readonly string[]).includes(m.theme ?? "") ? m.theme : undefined,
      at: str(m.at, 40),
      visit: str(m.visit, 40),
      resolvedBy: m.resolvedBy ? str(m.resolvedBy, 12) : undefined,
      pos: m.pos ? pos(m.pos) : undefined,
    }))
    .filter((m) => m.id && m.note);
  const stars = st.stars
    .filter(obj)
    .slice(0, 500)
    .map((s) => ({
      id: str(s.id, 12),
      title: str(s.title, 60),
      theirs: str(s.theirs, 600),
      remembrance: str(s.remembrance, 400),
      theme: (THEMES as readonly string[]).includes(s.theme) ? s.theme : "self",
      related: Array.isArray(s.related) ? s.related.slice(0, 2).map((r) => str(r, 12)) : [],
      resolves: s.resolves ? str(s.resolves, 12) : undefined,
      at: str(s.at, 40),
      visit: str(s.visit, 40),
      pos: pos(s.pos),
    }))
    .filter((s) => s.id);
  const visits = st.visits
    .filter(obj)
    .map((v) => ({ id: str(v.id, 40), start: str(v.start, 40), last: str(v.last, 40), lines: Number(v.lines) || 0, summary: v.summary ? str(v.summary, 800) : undefined, used: Array.isArray(v.used) ? v.used.slice(0, 8).map((u) => str(u, 120)) : undefined }))
    .filter((v) => /^[0-9A-Za-z-]+$/.test(v.id));
  const files = (x.visits ?? []).filter((v): v is Visit => obj(v) && typeof v.id === "string" && /^[0-9A-Za-z-]+$/.test(v.id) && Array.isArray(v.transcript) && Array.isArray(v.checkpoints));
  return {
    state: {
      memories,
      stars,
      visits,
      next: Number(st.next) || memories.length + 1,
      forgotten: Array.isArray(st.forgotten) ? st.forgotten.filter((f) => typeof f === "string").slice(-50).map((f) => str(f, 300)) : [],
      scrubbed: 0,
      arc: str(st.arc, 1400),
    },
    visits: files.map((v) => ({ ...v, transcript: v.transcript.filter((l) => obj(l) && typeof l.text === "string") })),
  };
}

function backup(s: Sitting, o: OpenState) {
  if (!s.transcript.length && !o.visits.length) return;
  const backups = join(DATA_DIR, "backups");
  mkdirSync(backups, { recursive: true });
  writeFileSync(join(backups, `zen-${new Date().toISOString().replace(/[:.]/g, "-")}.zen`), JSON.stringify(exportAll(s, o)));
}

/**
 * Check a saved sitting and make it the current one. Throws with a reason if it isn't one.
 * The sitting it replaces is kept in <data>/backups, so opening a file never loses one.
 */
export function importSitting(data: unknown, current: Sitting, keep = true): Sitting {
  const d = data as Partial<SavedSitting>;
  if (!d || d.app !== "zen" || d.kind !== "sitting" || typeof d.sitting !== "object" || !d.sitting)
    throw new Error("that isn't a saved zen sitting");
  if (d.format !== 1) throw new Error("that sitting was saved by a newer zen; update zen to open it");
  const s = d.sitting as Sitting;
  if (!Array.isArray(s.transcript) || !Array.isArray(s.checkpoints) || !Array.isArray(s.order))
    throw new Error("that saved sitting is damaged");
  if (keep && current.transcript.length) {
    const backups = join(DATA_DIR, "backups");
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, `sitting-${new Date().toISOString().replace(/[:.]/g, "-")}.zen`), JSON.stringify(exportSitting(current)));
  }
  writeSessions(d.sessions);
  const sitting: Sitting = {
    ...s,
    noticed: s.noticed ?? {},
    dissolved: s.dissolved ?? {},
    commitments: s.commitments ?? [],
    silence: !!s.silence,
  };
  save(sitting);
  return sitting;
}
