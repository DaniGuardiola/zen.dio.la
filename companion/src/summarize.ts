/**
 * After a visit, the monk keeps what an old teacher would: a few lines about what
 * happened, the images and questions used (so they aren't repeated), and the long arc
 * of the whole relationship. Written in the background by a small model.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { claudeCli } from "./monk.ts";
import { DATA_DIR } from "./state.ts";
import { loadVisit, saveOpen, type OpenState, type VisitInfo } from "./open.ts";

const running = new Map<string, Promise<void>>();

const PROMPT = `You keep the notes of an old Zen monk about one visitor, after a visit. Write in plain words, third person ("they"), no diagnosis words, no praise, nothing the visitor asked to forget (listed below). Answer only with JSON:
{"summary": "<at most 80 words: what they brought, what was looked at, what landed or stayed open>",
 "used": ["<each image, story, koan or question the monk used, a few words each, at most 8>"],
 "arc": "<at most 150 words: the long arc of all their visits so far, updating the old arc with this visit>"}`;

/** Write the summary of a finished visit (once; later calls wait for the same one). */
export function summarize(s: OpenState, info: VisitInfo): Promise<void> {
  if (info.summary || info.lines < 2) return Promise.resolve();
  const busy = running.get(info.id);
  if (busy) return busy;
  const job = run(s, info).finally(() => running.delete(info.id));
  running.set(info.id, job);
  return job;
}

async function run(s: OpenState, info: VisitInfo) {
  const v = loadVisit(info.id);
  if (!v?.transcript.length) return;
  const talk = v.transcript.map((l) => `${l.who === "you" ? "visitor" : "monk"}: ${l.text}`).join("\n").slice(-24000);
  const prompt = `${PROMPT}

Asked to forget: ${s.forgotten.length ? s.forgotten.map((f) => `"${f}"`).join("; ") : "nothing"}

Old arc: ${s.arc || "(first visit)"}

The visit (${new Date(info.start).toDateString()}):
${talk}`;
  let out = "";
  try {
    for await (const m of query({
      prompt,
      options: { model: "claude-haiku-5-5", tools: [], settingSources: [], persistSession: false, cwd: DATA_DIR, pathToClaudeCodeExecutable: claudeCli() },
    }))
      if (m.type === "result" && m.subtype === "success") out = m.result;
    const j = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as { summary?: string; used?: string[]; arc?: string };
    if (typeof j.summary === "string") info.summary = j.summary.slice(0, 800);
    if (Array.isArray(j.used)) info.used = j.used.filter((x) => typeof x === "string").slice(0, 8);
    if (typeof j.arc === "string" && j.arc.trim()) s.arc = j.arc.slice(0, 1400);
    saveOpen(s);
    console.log(`[open] remembered the visit of ${info.id}`);
  } catch (e) {
    console.warn("[open] could not summarize a visit:", e);
  }
}

/** Every finished visit without a summary yet. */
export async function summarizeAll(s: OpenState, except?: string) {
  for (const info of s.visits) if (info.id !== except && !info.summary && info.lines >= 2) await summarize(s, info);
}
