/**
 * The open room: no game, no end. The visitor comes and talks with the monk about
 * whatever they bring, as often as they like, and the monk remembers them.
 *
 *   open/open.json        what lasts: memories of the visitor, their sky, the long arc,
 *                         and a line for each visit
 *   open/visits/<id>.json one visit: its conversation (resumed while the visit lasts)
 *
 * Each visit is its own Claude conversation, opened with a short note of what the monk
 * remembers, so turns stay quick however long the relationship gets.
 */
import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DATA_DIR, type Line, type Sitting } from "./state.ts";
import { DONE, ownWords, text, type Monk, type MonkEvent, type Room } from "./monk.ts";
import { OPEN_PROMPT } from "./prompt-open.ts";
import { formatTeaching, searchLibrary } from "./library.ts";
import { byId } from "./curriculum.ts";

export const THEMES = ["self", "mind", "feeling", "others", "time", "death", "doing", "practice", "views"] as const;
export type Theme = (typeof THEMES)[number];
export const MEMORY_KINDS = ["name", "life", "working-on", "practice", "asked"] as const;

export type Memory = {
  id: string; // "m12"
  kind: (typeof MEMORY_KINDS)[number];
  note: string; // to the visitor: "you sit ten minutes most mornings"
  theme?: Theme;
  at: string;
  visit: string;
  /** Something they were working through, since seen through (the light that took its place). */
  resolvedBy?: string;
  pos?: [number, number]; // working-on: a faint point in the sky
};

export type Insight = {
  id: string; // "i3"
  title: string;
  theirs: string;
  remembrance: string;
  theme: Theme;
  related: string[];
  resolves?: string;
  at: string;
  visit: string;
  pos: [number, number];
};

export type VisitInfo = { id: string; start: string; last: string; lines: number; summary?: string; used?: string[] };

export type OpenState = {
  memories: Memory[];
  next: number;
  /** Notes the visitor asked to forget, so the next summary leaves them out too. */
  forgotten: string[];
  /** How many of those the arc and summaries have already been rewritten without. */
  scrubbed?: number;
  stars: Insight[];
  arc: string;
  visits: VisitInfo[];
};

export type OpenCheckpoint = { lines: number; session: string; at: string; memories: string[]; stars: string[] };
export type Visit = { id: string; start: string; last: string; sessionId?: string; resumeAt?: string; transcript: Line[]; checkpoints: OpenCheckpoint[]; bell?: boolean; help?: boolean; notes?: string[] };

const DIR = join(DATA_DIR, "open");
const FILE = join(DIR, "open.json");
const VISITS = join(DIR, "visits");
mkdirSync(VISITS, { recursive: true });

const fresh = (): OpenState => ({ memories: [], next: 1, forgotten: [], stars: [], arc: "", visits: [] });

export function loadOpen(): OpenState {
  try {
    return existsSync(FILE) ? { ...fresh(), ...JSON.parse(readFileSync(FILE, "utf8")) } : fresh();
  } catch {
    return fresh();
  }
}

export function saveOpen(s: OpenState) {
  writeFileSync(FILE, JSON.stringify(s, null, 2));
}

const visitFile = (id: string) => join(VISITS, `${id.replace(/[^0-9a-zA-Z-]/g, "")}.json`);

export function loadVisit(id: string): Visit | undefined {
  try {
    return JSON.parse(readFileSync(visitFile(id), "utf8"));
  } catch {
    return undefined;
  }
}

export function saveVisit(s: OpenState, v: Visit) {
  writeFileSync(visitFile(v.id), JSON.stringify(v, null, 2));
  const info = s.visits.find((x) => x.id === v.id);
  if (info) {
    info.last = v.last;
    info.lines = v.transcript.length;
  } else s.visits.push({ id: v.id, start: v.start, last: v.last, lines: v.transcript.length });
  saveOpen(s);
}

/** Forget everything in the open room: memories, sky, visits. */
export function resetOpen(): OpenState {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(VISITS, { recursive: true });
  return fresh();
}

// --- visits ----------------------------------------------------------------------

/** A visit ends after three hours away, or overnight (the day turns at 4 am). */
const AWAY = 3 * 3600_000;
const dayOf = (t: number) => new Date(t - 4 * 3600_000).toDateString();

function visitId(t: number) {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** The visit to sit in now: the last one if it's still going, else a new one. */
export function currentVisit(s: OpenState, now = Date.now()): Visit {
  const last = s.visits.at(-1);
  if (last) {
    const t = Date.parse(last.last);
    if (now - t < AWAY && dayOf(t) === dayOf(now)) {
      const v = loadVisit(last.id);
      if (v) return v;
    }
  }
  const at = new Date(now).toISOString();
  let id = visitId(now);
  for (let n = 2; s.visits.some((x) => x.id === id); n++) id = `${visitId(now)}-${n}`;
  return { id, start: at, last: at, transcript: [], checkpoints: [] };
}

/** Return a visit to one of its checkpoints. What was remembered or lit after it goes too. */
export function rewindVisit(s: OpenState, v: Visit, lines: number): boolean {
  const i = v.checkpoints.findIndex((c) => c.lines === lines);
  if (i < 0) return false;
  const c = v.checkpoints[i]!;
  v.transcript = v.transcript.slice(0, c.lines);
  v.checkpoints = v.checkpoints.slice(0, i + 1);
  // Only what this visit added after that point; a forgotten memory never comes back.
  s.memories = s.memories.filter((m) => m.visit !== v.id || c.memories.includes(m.id));
  s.stars = s.stars.filter((x) => x.visit !== v.id || c.stars.includes(x.id));
  for (const m of s.memories) if (m.resolvedBy && !s.stars.some((x) => x.id === m.resolvedBy)) m.resolvedBy = undefined;
  v.sessionId = c.session;
  v.resumeAt = c.at;
  saveVisit(s, v);
  return true;
}

// --- the sky -----------------------------------------------------------------------

/** Each theme has its own part of the sky; its lights gather around it as they come. */
const ANCHORS: Record<Theme, [number, number]> = {
  self: [0, 0.62],
  mind: [-0.38, 0.78],
  views: [0.38, 0.78],
  feeling: [-0.7, 0.5],
  others: [0.7, 0.5],
  time: [-0.88, 0.18],
  death: [0.88, 0.18],
  doing: [-0.42, 0.2],
  practice: [0.42, 0.2],
};

function seed(id: string) {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}

/** A place for a new point near its theme, on a sunflower spiral, clear of the others. */
export function place(s: OpenState, theme: Theme, id: string): [number, number] {
  const [ax, ay] = ANCHORS[theme];
  const taken = [...s.stars.map((x) => x.pos), ...s.memories.flatMap((m) => (m.pos && !m.resolvedBy ? [m.pos] : []))];
  const j = seed(id);
  for (let k = 0; k < 400; k++) {
    const r = 0.07 * Math.sqrt(k + 0.5);
    const a = k * 2.39996 + j * 6.28;
    const p: [number, number] = [ax + Math.cos(a) * r * 1.3, ay + Math.sin(a) * r];
    if (p[0] < -1 || p[0] > 1 || p[1] < 0 || p[1] > 1) continue;
    if (taken.every(([x, y]) => Math.hypot(x - p[0], (y - p[1]) * 1.3) > 0.075)) return [round(p[0]), round(p[1])];
  }
  return [round(ax + (j - 0.5) * 0.2), round(ay)];
}
const round = (n: number) => Math.round(n * 1000) / 1000;

/** The sky as the page draws it: lights, and faint points for what they're working through. */
export function openSky(s: OpenState) {
  return {
    stars: s.stars.map(({ id, title, theirs, remembrance, theme, related, at, pos }) => ({ id, title, theirs, remembrance, theme, related, at, pos })),
    threads: s.memories.filter((m) => m.kind === "working-on" && m.pos && !m.resolvedBy).map(({ id, note, theme, pos }) => ({ id, note, theme, pos })),
  };
}

// --- remembering -----------------------------------------------------------------------

const ago = (ms: number) => {
  const min = Math.round(ms / 60000);
  if (min < 90) return `${min} minutes`;
  const h = Math.round(min / 60);
  if (h < 36) return `${h} hours`;
  const d = Math.round(h / 24);
  return d < 14 ? `${d} days` : d < 60 ? `${Math.round(d / 7)} weeks` : `${Math.round(d / 30)} months`;
};

function when(t: number) {
  const d = new Date(t);
  const h = d.getHours();
  const day = (x: Date) => x.toLocaleDateString("en-US", { weekday: "long" });
  const clock = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  // Small hours belong to the night before: 2 am on a Sunday is late Saturday night.
  if (h < 5) return `Late ${day(new Date(t - 5 * 3600_000))} night, past midnight (${clock})`;
  return `${day(d)} ${h < 12 ? "morning" : h < 17 ? "afternoon" : h < 22 ? "evening" : "night"} (${clock})`;
}

/** What the monk remembers, for the first note of a visit. */
function memoryNote(s: OpenState) {
  const live = s.memories.filter((m) => !m.resolvedBy);
  return live.length ? live.map((m) => `- ${m.id} (${m.kind}${m.theme ? `, ${m.theme}` : ""}): ${m.note}`).join("\n") : "- nothing yet";
}

/** The hidden note that opens a new visit: the time, what the monk remembers, how things stand. */
export function openingNote(s: OpenState, v: Visit, opts: { write?: boolean; fromPath?: Sitting } = {}): string {
  const now = Date.now();
  const before = s.visits.filter((x) => x.id !== v.id && x.lines > 0);
  const prev = before.at(-1);
  const out = ["[the visitor sits down]"];
  out.push(
    `[${when(now)}. ${prev ? `They last came ${ago(now - Date.parse(prev.last))} ago. You have sat together ${before.length + 1} times.` : "Their first visit to the open room."}]`,
  );
  if (opts.write) out.push("[They will write rather than speak.]");
  if (s.memories.length) out.push(`[What you remember about them]\n${memoryNote(s)}`);
  if (s.arc) out.push(`[The long arc, in your words]\n${s.arc}`);
  const recent = before.filter((x) => x.summary).slice(-4);
  if (recent.length)
    out.push(`[The last few visits, oldest first]\n${recent.map((x) => `- ${new Date(x.start).toDateString()}: ${x.summary}`).join("\n")}`);
  const used = [...new Set(before.slice(-3).flatMap((x) => x.used ?? []))];
  if (used.length) out.push(`[Images, stories and questions you've used lately; find fresh ones]\n${used.join(" · ")}`);
  const lastHello = prev && loadVisit(prev.id)?.transcript.find((l) => l.who === "monk")?.text;
  if (lastHello) out.push(`[They have been here before: greet them as someone you know. Your greeting last time, word for word, so you open differently: "${lastHello}"]`);
  if (s.stars.length) out.push(`[Lights in their sky, things they have seen through]\n${s.stars.map((x) => `- ${x.id} ${x.title}: "${x.theirs}"`).join("\n")}`);
  if (prev && now - Date.parse(prev.last) < 12 * 3600_000) {
    const tail = loadVisit(prev.id)?.transcript.slice(-4) ?? [];
    if (tail.length) out.push(`[How last time ended, word for word]\n${tail.map((l) => `${l.who === "you" ? "them" : "you"}: ${l.text}`).join("\n")}`);
  }
  const p = opts.fromPath;
  if (p?.silence) {
    const seen = p.order.map((id) => `- ${byId(id)?.name ?? id}: "${p.seen?.[id] ?? ""}"`).join("\n");
    out.push(`[They have just walked the whole path with you, view by view, to the silence at the end, and stayed. In their own words, along the way:]\n${seen}`);
  }
  return out.join("\n\n");
}

/** Keyword search over earlier visits: what was said, and the summaries. */
function recall(s: OpenState, q: string, current: string) {
  const words = q.toLowerCase().match(/[a-z']{3,}/g) ?? [];
  if (!words.length) return [];
  const hits: { score: number; line: string }[] = [];
  for (const info of s.visits) {
    if (info.id === current) continue;
    const date = new Date(info.start).toDateString();
    const lines = [...(info.summary ? [{ who: "summary", text: info.summary }] : []), ...(loadVisit(info.id)?.transcript ?? [])];
    for (const l of lines) {
      const t = l.text.toLowerCase();
      const score = words.filter((w) => t.includes(w)).length;
      if (score) hits.push({ score, line: `[${date}] ${l.who === "you" ? "they said" : l.who === "monk" ? "you said" : "summary"}: ${l.text.slice(0, 300)}` });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 8).map((h) => h.line);
}

// --- the room ----------------------------------------------------------------------------

const theme = z.enum(THEMES);

// Habits the prompt alone doesn't break: caught after each reply, and mentioned to the monk quietly.
const HOUR = /\b(tonight|this hour|so late|up late|this late|midnight|in the morning|\d{1,2} ?(am|pm|o'clock)|past (one|two|three|four|five))\b/i;
const PERMIT = /\b(don't (need|have) to|doesn't have to|no need to|as long as you like|nobody (here )?(is going to|will) tell you)\b/i;
const SWAP: Record<string, string> = { i: "you", me: "you", my: "your", mine: "yours", "i'm": "you're", "i've": "you've", "i'd": "you'd", am: "are", myself: "yourself" };
const toks = (t: string, swap = false) => (t.toLowerCase().match(/[a-z']+/g) ?? []).map((w) => (swap ? (SWAP[w] ?? w) : w));
const STOP = new Set("the a an and or but so of to in on at for with it its it's is was be that this then just you your you're he she they his her them their what how who".split(" "));
/** A statement (not a question) that opens by naming back two or more of their words. */
function opensWithTheirs(reply: string, theirs: string) {
  const first = reply.trim().split(/(?<=[.?!])\s/)[0] ?? "";
  if (first.endsWith("?")) return false;
  const said = new Set(toks(theirs, true).filter((w) => !STOP.has(w)));
  return toks(first.split(/[,;:]/)[0] ?? "").filter((w) => !STOP.has(w) && said.has(w)).length >= 2;
}

/** Does the reply repeat a run of n of their words (their "I" heard as "you")? */
function echoes(reply: string, theirs: string, n = 5) {
  const a = toks(reply);
  const b = ` ${toks(theirs, true).join(" ")} `;
  for (let i = 0; i + n <= a.length; i++) if (b.includes(` ${a.slice(i, i + n).join(" ")} `)) return true;
  return false;
}

export function openRoom(s: OpenState, v: Visit, opts: { write?: boolean; fromPath?: Sitting; prepare?: () => Promise<void> } = {}): Room {
  const touch = () => {
    v.last = new Date().toISOString();
    saveVisit(s, v);
  };
  const visitorTurns = () => v.transcript.filter((l) => l.who === "you").length;
  let lastInsightTurn = -99;
  let parted = false;
  let helpShown = !!v.help;
  let sitTurn = -1;
  let savedTurn = -1;
  let hourNamed = v.transcript.some((l) => l.who === "monk" && HOUR.test(l.text));
  let permitted = false;
  let nudged = false;
  let echoed = false;
  return {
    kind: "open",
    prompt: OPEN_PROMPT,
    conv: v,
    preSpeech: new Set(["search_library", "recall_past", "ring_bell", "show_help_lines"]),
    save: touch,
    after: (reply) => {
      const notes: string[] = [];
      const theirs = v.transcript.filter((l) => l.who === "you").at(-1)?.text ?? "";
      const echo = !!theirs && (echoes(reply, theirs) || opensWithTheirs(reply, theirs));
      if (echo && echoed) notes.push("[Twice now you've said their words back. Not this time: answer, ask, or say a plain thing of your own.]");
      echoed = echo;
      if (HOUR.test(reply)) {
        notes.push(hourNamed ? "[You named the hour again. Leave it alone now.]" : "[You've named the hour; it's spent for this visit, even if they say it.]");
        hourNamed = true;
      }
      if (PERMIT.test(reply)) {
        if (permitted) notes.push("[That was a second permission or reassurance. No more this visit.]");
        permitted = true;
      }
      if (!nudged && !helpShown && visitorTurns() >= 5 && !s.memories.some((m) => m.visit === v.id)) {
        nudged = true;
        notes.push("[Nothing kept yet this visit. If there is one thing they'd be glad you remembered, what they're working through or how they want to be met, save it after you speak; if not, leave it.]");
      }
      if (notes.length) (v.notes ??= []).push(...notes);
    },
    snapshot: () => ({ memories: s.memories.map((m) => m.id), stars: s.stars.map((x) => x.id) }),
    opening: async () => {
      if (!v.sessionId) {
        // e.g. the last visit's summary, if it isn't written yet (never long: the visitor waits)
        await Promise.race([opts.prepare?.(), Bun.sleep(6000)]);
        return openingNote(s, v, opts);
      }
      // Back in a visit already under way (a reload, a moment away).
      const away = Date.now() - Date.parse(v.last);
      if (opts.fromPath?.silence && !v.transcript.length) return openingNote(s, v, opts);
      return away > 20 * 60_000 ? `[the visitor sits down again, after ${ago(away)} away]` : undefined;
    },
    tools: (emit: (e: MonkEvent) => void, monk: Monk) =>
      createSdkMcpServer({
        name: "zen",
        version: "0.2.0",
        tools: [
          tool(
            "search_library",
            "Search the teaching library (suttas, Mahayana and Madhyamaka texts, Chan and Zen records, koans, practices, and notes on boundaries). Use it before naming any text, teacher, koan or story that isn't in the core list, and say only what a result supports. Call it before you speak.",
            { query: z.string(), kind: z.enum(["teaching", "text", "koan", "practice", "story", "inquiry", "boundary"]).optional() },
            async ({ query, kind }) => {
              const hits = searchLibrary(query, { kind, limit: 5 });
              return text(hits.length ? hits.map(formatTeaching).join("\n\n") : "Nothing in the library covers this. If it matters, say honestly that you don't know.");
            },
          ),
          tool(
            "recall_past",
            "Search what was said in earlier visits, when they refer back to something or you need to check. Call it before you speak.",
            { query: z.string() },
            async ({ query }) => {
              const hits = recall(s, query, v.id);
              return text(hits.length ? hits.join("\n") : "Nothing in earlier visits matches. Don't pretend to remember.");
            },
          ),
          tool(
            "ring_bell",
            "A bell sounds in the room. Call it before you speak, then say almost nothing (perhaps 'Who heard that?'). At most once a visit.",
            {},
            async () => {
              if (monk.started) return text("Too late: they've heard your words. The bell comes before you speak, or not at all. " + DONE);
              if (v.bell) return text("The bell has already rung this visit. Just speak.");
              v.bell = true;
              touch();
              emit({ type: "bell" });
              return text("The bell is ringing. Say very little, or nothing.");
            },
          ),
          tool(
            "show_help_lines",
            "Puts crisis help lines on their screen (988 in the US, Samaritans in the UK and Ireland, findahelpline.com for everywhere else), to stay there. Call it before you speak, whenever they speak of wanting to die, of harming themselves or someone else, or of being in danger. Then you needn't read numbers or web addresses aloud: say they're on the screen.",
            {},
            async () => {
              helpShown = true;
              v.help = true; // (stays up through a reload)
              touch();
              emit({ type: "help" });
              return text("The lines are on their screen now.");
            },
          ),
          tool(
            "remember_about_visitor",
            "Keep something about the visitor between visits: only what they'd be glad you remembered. One short line addressed to them ('you sit ten minutes most mornings'). They see it appear. Call after you have spoken.",
            {
              note: z.string().describe("One plain line, about 20 words, under 160 characters, second person."),
              kind: z.enum(MEMORY_KINDS),
              theme: theme.optional().describe("Needed for working-on: what it's about."),
              replaces: z.string().optional().describe("The id of a memory this one updates."),
            },
            async ({ note, kind, theme, replaces }) => {
              note = note.trim();
              if (note.length > 160) return text(`Too long. One short line, at most 160 characters. ${DONE}`);
              if (kind === "working-on" && !theme) return text("Give working-on memories a theme.");
              if (savedTurn === visitorTurns() && !replaces) return text(`Already saved one this turn. ${DONE}`);
              if (!replaces && visitorTurns() < 4 && !s.memories.length)
                return text(`Too early: wait until what they're working through is clear, then say it from their side. ${DONE}`);
              if (sitTurn === visitorTurns()) return text(`Save it after the sit, on a later turn. ${DONE}`);
              if (/\b(friend (said|told|suggested)|came because|found (you|this|the room)|recommended)\b/i.test(note))
                return text(`Leave out how they found you; the note keeps that. Say what they're working through. ${DONE}`);
              if (/\b\d{1,2}\s?(am|pm)\b|\b(ago|tonight|yesterday|recently|(last|this) (night|week|month|year|spring|summer|autumn|fall|winter))\b/i.test(note))
                return text(`No times in a note ("3am", "four months ago", "tonight"); it keeps when it was saved. Say it again without them.`);
              const old = replaces ? s.memories.find((m) => m.id === replaces) : undefined;
              // The same thing again: update it rather than keep two.
              const words = (t: string) => new Set(t.toLowerCase().match(/[a-z']{3,}/g) ?? []);
              const mine = words(note);
              const twin = !old && s.memories.find((m) => [...words(m.note)].filter((w) => mine.has(w)).length >= 0.7 * Math.max(1, mine.size));
              if (twin) return text(`You already remember that as ${twin.id}: "${twin.note}". If it has changed, call again with replaces: "${twin.id}"; otherwise leave it. ${DONE}`);
              if (!old && s.memories.length >= 40) return text(`Memory is full. Replace one (replaces: id), or let it be. ${DONE}`);
              const m: Memory = { id: old?.id ?? `m${s.next++}`, kind, note, theme, at: new Date().toISOString(), visit: v.id };
              if (kind === "working-on") m.pos = old?.pos ?? place(s, theme!, m.id);
              s.memories = old ? s.memories.map((x) => (x === old ? m : x)) : [...s.memories, m];
              touch();
              savedTurn = visitorTurns();
              emit({ type: "remembered", memory: m });
              return text(`Remembered.\n${memoryNote(s)}\n\n${DONE}`);
            },
          ),
          tool(
            "forget_about_visitor",
            "Forget a memory only when they ask you to ('all' to forget everything you remember about them). Never to tidy a duplicate or fix your own note: use remember_about_visitor with replaces for that. Call after you have spoken, saying only a word or two.",
            { memory_id: z.string() },
            async ({ memory_id }) => {
              const gone = memory_id === "all" ? s.memories : s.memories.filter((m) => m.id === memory_id);
              if (!gone.length) return text(`There's no memory ${memory_id}.\n${memoryNote(s)}`);
              for (const m of gone) forget(s, m.id, emit);
              touch();
              return text(`Forgotten. Don't bring it up again. ${DONE}`);
            },
          ),
          tool(
            "mark_insight",
            "A new light in their sky: ONLY when they themselves have seen through something they held and said it in their own words (their_words must quote them, from their last few messages). Not for agreeing with you, repeating a teaching, or a pleasant thought; not for a practical or efficiency realisation, an answer to your own leading question, or something the same message takes back. It loosens a view they hold about themselves or the world. Rare: a few a week, not a few a visit. When in doubt, don't. Call after you have spoken; never mention lights or the sky.",
            {
              title: z.string().describe("2-4 lowercase words, shown under the light, e.g. 'the angry one', 'nothing to defend'."),
              their_words: z.string().describe("Their own words stating what they saw, quoted from their recent messages."),
              remembrance: z
                .string()
                .describe(
                  "Shown when they look back at this light: how they got there. Second person, past tense, quiet, at most 30 words. Mostly what they did and said (their examples, their words in quotes). Never 'you saw', 'you learned', 'you realised', no lesson or moral, no doctrine words.",
                ),
              theme,
              related: z.array(z.string()).max(2).optional().describe("Ids of earlier lights this one grew from."),
              resolves: z.string().optional().describe("The id of a working-on memory this sees through."),
            },
            async ({ title, their_words, remembrance, theme, related, resolves }) => {
              if (!ownWords(v.transcript, their_words))
                return text("Not yet: they haven't put this in their own words. If it's really there, let them say it. " + DONE);
              const turn = visitorTurns();
              const today = s.stars.filter((x) => x.visit === v.id).length;
              if (turn - lastInsightTurn < 8 || today >= 2) return text(`Too soon. Let it settle; if it's real it will still be true next time. ${DONE}`);
              lastInsightTurn = turn;
              const id = `i${s.stars.length ? Math.max(...s.stars.map((x) => Number(x.id.slice(1)) || 0)) + 1 : 1}`;
              const thread = resolves ? s.memories.find((m) => m.id === resolves && m.kind === "working-on") : undefined;
              const star: Insight = {
                id,
                title: title.toLowerCase().slice(0, 40),
                theirs: their_words,
                remembrance,
                theme,
                related: (related ?? []).filter((r) => s.stars.some((x) => x.id === r)),
                resolves: thread?.id,
                at: new Date().toISOString(),
                visit: v.id,
                pos: thread?.pos ?? place(s, theme, id),
              };
              if (thread) thread.resolvedBy = id;
              s.stars.push(star);
              touch();
              emit({ type: "insight", star });
              return text(`A light. Stay with it; let it land before anything new. ${DONE}`);
            },
          ),
          tool(
            "sit_together",
            "Sit in silence with them for a few minutes, after you have given one short instruction and they have agreed. Call after you have spoken. A note tells you when the sit ends.",
            { minutes: z.number().min(1).max(20), focus: z.enum(["breath", "sound", "body", "open", "koan"]) },
            async ({ minutes, focus }) => {
              if (sitTurn === visitorTurns()) return text("Already sitting. Say nothing more. " + DONE);
              sitTurn = visitorTurns();
              emit({ type: "sit", minutes: Math.round(minutes), focus });
              return text("The sit begins when your words end. Say nothing more.");
            },
          ),
          tool(
            "part_ways",
            "Ends the whole visit, not your turn: only after they have said goodbye or that they're leaving, and you have said a short farewell. Never after asking them something. Once per visit.",
            {},
            async () => {
              if (parted) return text(DONE);
              // Loose on purpose: a real goodbye is never refused; a turn that merely ended is.
              const said = v.transcript.findLast((l) => l.who === "you")?.text ?? "";
              if (!/\b(bye|goodbye|good ?night|see you|later|leav|going|head(ing)? (off|out|home|to bed)|bed|sleep|stop here|that's all|enough for|thank)/i.test(said))
                return text("They haven't said goodbye; the visit goes on. Don't call part_ways until they do.");
              if (helpShown && !/\b(bye|goodbye|good ?night|see you|leaving|going to (bed|sleep)|head(ing)? (off|home|to bed))\b/i.test(said))
                return text("After help lines, wait for a clear goodbye; thanks is not one. Let them stay.");
              parted = true;
              emit({ type: "bow" });
              return text(DONE);
            },
          ),
        ],
      }),
  };
}

/** Forget one memory, everywhere it shows. */
export function forget(s: OpenState, id: string, emit?: (e: MonkEvent) => void) {
  const m = s.memories.find((x) => x.id === id);
  if (!m) return false;
  s.memories = s.memories.filter((x) => x !== m);
  // Only hidden from the summaries if nothing still remembered says the same.
  if (!s.memories.some((x) => x.note.trim() === m.note.trim())) s.forgotten.push(m.note);
  emit?.({ type: "forgot", id });
  return true;
}

/** Let a light go (the visitor's choice). */
export function letGo(s: OpenState, id: string) {
  const star = s.stars.find((x) => x.id === id);
  if (!star) return false;
  s.stars = s.stars.filter((x) => x !== star);
  for (const x of s.stars) x.related = x.related.filter((r) => r !== id);
  for (const m of s.memories) if (m.resolvedBy === id) m.resolvedBy = undefined;
  saveOpen(s);
  return true;
}

/** Let a whole visit go: its conversation, its summary. Returns the sessions it used. */
export function letVisitGo(s: OpenState, id: string): string[] {
  const v = loadVisit(id);
  rmSync(visitFile(id), { force: true });
  const info = s.visits.find((x) => x.id === id);
  if (info?.summary) s.forgotten.push(`a whole visit: ${info.summary}`);
  s.visits = s.visits.filter((x) => x.id !== id);
  saveOpen(s);
  return [...new Set([v?.sessionId, ...(v?.checkpoints ?? []).map((c) => c.session)].filter((x): x is string => !!x))];
}

/** Every visit on disk (for saving the room to a file). */
export function allVisits(): Visit[] {
  return readdirSync(VISITS)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(VISITS, f), "utf8")) as Visit];
      } catch {
        return [];
      }
    });
}

export function writeVisit(v: Visit) {
  writeFileSync(visitFile(v.id), JSON.stringify(v, null, 2));
}
