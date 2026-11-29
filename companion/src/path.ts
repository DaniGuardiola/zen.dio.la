/**
 * The path: the original game. The visitor arrives holding views about self and world;
 * the monk dissolves them one by one through prasaṅga, each a light in the sky, and in
 * the end even the lights are let go.
 */
import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { PATH, SILENCE, CORE_IDS } from "./curriculum.ts";
import { MONK_PROMPT } from "./prompt.ts";
import { save, type Sitting } from "./state.ts";
import { DONE, ownWords, text, type MonkEvent, type Room } from "./monk.ts";

const viewId = z.enum(PATH.map((n) => n.id) as [string, ...string[]]);

export function pathRoom(s: Sitting, opts: { write?: boolean } = {}): Room {
  const remaining = () => CORE_IDS.filter((id) => !s.dissolved[id]);
  return {
    kind: "path",
    prompt: MONK_PROMPT,
    conv: s,
    save: () => save(s),
    snapshot: () => ({
      noticed: structuredClone(s.noticed),
      dissolved: structuredClone(s.dissolved),
      order: [...s.order],
      commitments: [...s.commitments],
      silence: s.silence,
    }),
    opening: async () => (s.sessionId ? undefined : opts.write ? "[the visitor sits down; they will write rather than speak]" : "[the visitor sits down]"),
    tools: (emit: (e: MonkEvent) => void) =>
      createSdkMcpServer({
        name: "zen",
        version: "0.1.0",
        tools: [
          tool(
            "search_teachings",
            "Search all teaching notes and sources for a word or idea.",
            { query: z.string() },
            async ({ query }) => {
              const words = query.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
              const hits = [...PATH, { ...SILENCE, view: "", insight: "", consequences: [], pitfalls: [] }]
                .flatMap((n) =>
                  [
                    ...n.sources.map((x) => `[${n.id}] ${x.ref}: ${x.gist}`),
                    ...n.consequences.map((c) => `[${n.id}] consequence: ${c}`),
                    ...n.pitfalls.map((p) => `[${n.id}] pitfall: ${p}`),
                  ].filter((line) => words.some((w) => line.toLowerCase().includes(w))),
                )
                .slice(0, 12);
              return text(hits.length ? hits.join("\n") : "Nothing in the notes covers this. Say so honestly if it matters.");
            },
          ),
          tool(
            "notice_view",
            "The visitor has expressed or clearly holds this view.",
            { view_id: viewId, their_words: z.string() },
            async ({ view_id, their_words }) => {
              if (!s.noticed[view_id]) emit({ type: "glimmer", id: view_id });
              s.noticed[view_id] = their_words;
              save(s);
              return text(`Noted. ${DONE}`);
            },
          ),
          tool(
            "remember_commitment",
            "Record a premise the visitor has granted, in their words.",
            { statement: z.string() },
            async ({ statement }) => {
              s.commitments.push(statement);
              save(s);
              return text(`Commitments so far:\n${s.commitments.map((c) => `- ${c}`).join("\n")}\n\n${DONE}`);
            },
          ),
          tool(
            "dissolve_view",
            "The visitor has genuinely seen through this view and said the insight in their own words (check the signs in the notes).",
            {
              view_id: viewId,
              their_words: z.string().describe("The visitor's own words stating the insight, quoted from their recent messages."),
              how_they_saw_it: z.string(),
              remembrance: z
                .string()
                .describe(
                  "Shown to the visitor when they look back at this light: how they got there in this conversation. Second person, past tense, quiet. " +
                    "At most 30 words. Mostly what they did and said (their examples, their words in quotes); at most a light touch on where it led. Never 'you saw', 'you learned', 'you realised', 'you understood', no lesson or moral, no doctrine words.",
                ),
            },
            async ({ view_id, their_words, how_they_saw_it, remembrance }) => {
              // The light has to be earned in the visitor's own words, not the monk's.
              if (!ownWords(s.transcript, their_words))
                return text(
                  "Not yet: the visitor hasn't put this in their own words. Name the insight plainly, say why it matters, and ask them to say it themselves. " +
                    DONE,
                );
              if (!s.dissolved[view_id]) {
                s.order.push(view_id);
                const n = PATH.find((x) => x.id === view_id)!;
                emit({ type: "dissolve", id: view_id, name: n.name, plain: n.plain, theirs: their_words, remembrance });
              }
              s.dissolved[view_id] = how_they_saw_it;
              s.seen = { ...s.seen, [view_id]: their_words };
              s.remembered = { ...s.remembered, [view_id]: remembrance };
              save(s);
              const left = remaining();
              return text(
                left.length
                  ? `Seen through. Stay with it: let it land before anything new. Still held somewhere: ${left.join(", ")}. ${DONE}`
                  : "Every view on the path is seen through. When the visitor stops holding even the middle, you may enter_silence.",
              );
            },
          ),
          tool("enter_silence", "End the sitting. Only when every non-optional view is dissolved.", {}, async () => {
            const left = remaining();
            if (left.length) return text(`Not yet. Still held: ${left.join(", ")}.`);
            s.silence = true;
            save(s);
            emit({ type: "silence" });
            return text("The lights go out. Say almost nothing.");
          }),
        ],
      }),
  };
}
