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
import { allVisits, saveOpen, writeVisit, resetOpen, type OpenState, type Visit } from "./open.ts";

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
    ...(visits.length || o.memories.length || o.stars.length ? { open: { state: o, visits, sessions: sessionsOf(visits) } } : {}),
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
  backup(current, open);
  let sitting = current;
  if (d.path) sitting = importSitting({ app: "zen", kind: "sitting", format: 1, saved: d.saved, ...d.path }, current, false);
  let o = open;
  if (d.open) {
    const st = d.open.state as Partial<OpenState>;
    if (!st || !Array.isArray(st.memories) || !Array.isArray(st.stars) || !Array.isArray(st.visits)) throw new Error("that saved zen is damaged");
    o = resetOpen();
    // What's read into the monk's notes is checked: right shapes, sensible sizes.
    o.memories = st.memories.slice(0, 60).map((m) => ({ ...m, id: str(m.id, 12), note: str(m.note, 200), kind: m.kind, at: str(m.at, 40), visit: str(m.visit, 40) }));
    o.stars = st.stars.slice(0, 500).map((x) => ({ ...x, title: str(x.title, 60), theirs: str(x.theirs, 600), remembrance: str(x.remembrance, 400), related: Array.isArray(x.related) ? x.related.slice(0, 2) : [] }));
    o.visits = st.visits.map((x) => ({ id: str(x.id, 40), start: str(x.start, 40), last: str(x.last, 40), lines: Number(x.lines) || 0, summary: x.summary ? str(x.summary, 800) : undefined, used: Array.isArray(x.used) ? x.used.slice(0, 8).map((u) => str(u, 120)) : undefined }));
    o.next = Number(st.next) || o.memories.length + 1;
    o.forgotten = Array.isArray(st.forgotten) ? st.forgotten.slice(-50).map((f) => str(f, 300)) : [];
    o.arc = str(st.arc, 1400);
    for (const v of d.open.visits ?? []) if (v && typeof v.id === "string" && Array.isArray(v.transcript)) writeVisit(v);
    writeSessions(d.open.sessions);
    saveOpen(o);
  }
  return { sitting, open: o, room: d.open && !d.path ? "open" : "path" };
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
