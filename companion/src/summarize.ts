/**
 * After a visit, the monk keeps what an old teacher would: a few lines about what
 * happened, the images and questions used (so they aren't repeated), and the long arc
 * of the whole relationship. Written in the background by a small model.
 *
 * When the visitor asks the monk to forget something (or lets a visit go), the arc and
 * the summaries are rewritten without it.
 *
 * The state can be replaced while a summary is being written (everything forgotten, a
 * saved zen opened): results only land if it's still the live state.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { claudeCli } from "./monk.ts";
import { DATA_DIR } from "./state.ts";
import { loadVisit, saveOpen, type OpenState, type VisitInfo } from "./open.ts";

const running = new Map<string, Promise<void>>();

const PROMPT = `You keep the notes of an old Zen monk about one visitor, after a visit. Write in plain words, third person ("they"), no diagnosis words, no praise, nothing the visitor asked to forget (listed below). Answer only with JSON:
{"summary": "<at most 80 words: what they brought, what was looked at, what landed or stayed open>",
 "used": ["<the monk's own moves, a few words each: each kind of question it asked (e.g. 'asked what it is like right now'), images, stories and koans it brought, any permission it gave, any help they turned down; never the visitor's own words; at most 8>"],
 "arc": "<at most 150 words: the long arc of all their visits so far, updating the old arc with this visit>"}`;

const SCRUB = `You keep the notes of an old Zen monk about one visitor. The visitor asked the monk to forget some things (listed below). Rewrite the notes so that nothing of those things is left, not even a hint; keep everything else as it is, same style and length. Answer only with JSON: {"arc": "<the arc>", "summaries": {"<id>": "<summary>", ...}} with every summary given, changed or not.`;

async function ask(prompt: string): Promise<Record<string, unknown>> {
  let out = "";
  for await (const m of query({
    prompt,
    options: { model: "claude-haiku-5-5", tools: [], settingSources: [], persistSession: false, cwd: DATA_DIR, pathToClaudeCodeExecutable: claudeCli() },
  }))
    if (m.type === "result" && m.subtype === "success") out = m.result;
  return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
}

const forgetting = (s: OpenState) => (s.forgotten.length ? s.forgotten.map((f) => `"${f}"`).join("; ") : "nothing");

// Summaries and scrubs take turns, one at a time: a scrub always comes after every summary
// written before it, and reads the arc and the summaries as they are by then.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job);
  queue = next.catch(() => {});
  return next;
}

/** Write the summary of a finished visit (once; later calls wait for the same one). */
export function summarize(s: OpenState, info: VisitInfo, live: () => OpenState): Promise<void> {
  if (info.summary || info.lines < 2) return Promise.resolve();
  const busy = running.get(info.id);
  if (busy) return busy;
  const job = inTurn(() => (info.summary ? Promise.resolve() : run(s, info, live))).finally(() => running.delete(info.id));
  running.set(info.id, job);
  return job;
}

async function run(s: OpenState, info: VisitInfo, live: () => OpenState) {
  const v = loadVisit(info.id);
  if (!v?.transcript.length) return;
  const talk = v.transcript.map((l) => `${l.who === "you" ? "visitor" : "monk"}: ${l.text}`).join("\n").slice(-24000);
  const upto = s.forgotten.length;
  try {
    const j = await ask(`${PROMPT}

Asked to forget: ${forgetting(s)}

Old arc: ${s.arc || "(first visit)"}

The visit (${new Date(info.start).toDateString()}):
${talk}`);
    // Still the same state, and the visit still kept? (It may have been let go meanwhile.)
    if (live() !== s || !s.visits.includes(info)) return;
    if (typeof j.summary === "string") info.summary = j.summary.slice(0, 800);
    if (Array.isArray(j.used)) info.used = j.used.filter((x): x is string => typeof x === "string").slice(0, 8);
    if (typeof j.arc === "string" && j.arc.trim()) s.arc = j.arc.slice(0, 1400);
    // Something was forgotten while this was being written: it has to be scrubbed again, this summary too.
    if (s.forgotten.length > upto) s.scrubbed = Math.min(s.scrubbed ?? 0, upto);
    saveOpen(s);
    console.log(`[open] remembered the visit of ${info.id}`);
    if ((s.scrubbed ?? 0) < s.forgotten.length) void scrub(s, live);
  } catch (e) {
    console.warn("[open] could not summarize a visit:", e);
  }
}

/** Rewrite the arc and the summaries without what the visitor asked to forget. (Whatever
 * is forgotten by the time its turn comes is covered: several forgets in a row make one scrub.) */
export function scrub(s: OpenState, live: () => OpenState): Promise<void> {
  return inTurn(async () => {
    if (live() !== s || (s.scrubbed ?? 0) >= s.forgotten.length) return;
    if (!s.arc && !s.visits.some((x) => x.summary)) return void (s.scrubbed = s.forgotten.length);
    const upto = s.forgotten.length;
    const kept = s.visits.filter((x) => x.summary);
    try {
      const j = await ask(`${SCRUB}

Asked to forget: ${forgetting(s)}

Arc: ${s.arc || "(none)"}

Summaries:
${kept.map((x) => `${x.id}: ${x.summary}`).join("\n")}`);
      if (live() !== s) return;
      if (typeof j.arc === "string") s.arc = j.arc.slice(0, 1400);
      const sums = (j.summaries ?? {}) as Record<string, unknown>;
      for (const x of kept) if (typeof sums[x.id] === "string" && s.visits.includes(x)) x.summary = (sums[x.id] as string).slice(0, 800);
      s.scrubbed = upto;
      saveOpen(s);
      console.log("[open] let go of what was forgotten");
    } catch (e) {
      console.warn("[open] could not rewrite the notes:", e);
    }
  });
}

/** Every finished visit without a summary yet; then anything still to forget. */
export async function summarizeAll(s: OpenState, live: () => OpenState, except?: string) {
  for (const info of s.visits) if (info.id !== except && !info.summary && info.lines >= 2) await summarize(s, info, live);
  await scrub(s, live);
}
