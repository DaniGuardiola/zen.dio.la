import { query, type McpSdkServerConfigWithInstance, type SDKUserMessage, type Query } from "@anthropic-ai/claude-agent-sdk";
import { DATA_DIR, type Line } from "./state.ts";

export type MonkEvent =
  | { type: "turn"; turn: number }
  | { type: "delta"; turn: number; text: string }
  | { type: "said"; turn: number } // reply text complete, bookkeeping may follow
  | { type: "done"; turn: number; text: string; checkpoint?: number }
  | { type: "glimmer"; id: string }
  | { type: "dissolve"; id: string; name: string; plain: string; theirs: string; remembrance: string }
  | { type: "silence" }
  // open room
  | { type: "remembered"; memory: { id: string; note: string; kind: string; theme?: string } }
  | { type: "forgot"; id: string }
  | { type: "insight"; star: unknown }
  | { type: "bell" }
  | { type: "sit"; minutes: number; focus: string }
  | { type: "bow" }
  | { type: "help" }
  | { type: "error"; message: string };

/** A conversation the monk can resume, rewind and keep checkpoints in. */
export type Conversation = {
  sessionId?: string;
  resumeAt?: string;
  transcript: Line[];
  checkpoints: { lines: number; session: string; at: string }[];
  /** Notes for the monk, waiting for the visitor's next words. */
  notes?: string[];
};

/** What kind of sitting this is: its prompt, its tools, and where it keeps itself. */
export interface Room {
  kind: "path" | "open";
  prompt: string;
  conv: Conversation;
  tools(emit: (e: MonkEvent) => void, monk: Monk): McpSdkServerConfigWithInstance;
  /** Tools the monk calls before speaking (lookups, the bell); the rest come after. */
  preSpeech?: Set<string>;
  /** Extra state saved with each checkpoint, to return to it. */
  snapshot(): Record<string, unknown>;
  save(): void;
  /** A hidden first message for a new conversation, if any. */
  opening(): Promise<string | undefined>;
  /** After each finished reply: a chance to leave quiet notes for the visitor's next turn. */
  after?(reply: string): void;
}

/** Minds the visitor can choose from. The first is the default. */
export const MODELS = [
  { id: "claude-opus-5-5", name: "Opus 5.5", note: "deepest" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", note: "quicker to answer" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", note: "quickest, lightest" },
];
export const DEFAULT_MODEL = process.env.ZEN_MODEL ?? MODELS[0]!.id;

/**
 * In a compiled build the SDK can't find its bundled CLI, so use the visitor's own
 * Claude Code install (they need it signed in anyway). launchd's PATH is minimal,
 * so look in the usual places too.
 */
export function claudeCli(): string | undefined {
  if (process.env.ZEN_CLAUDE) return process.env.ZEN_CLAUDE;
  if (!import.meta.url.includes("$bunfs")) return undefined;
  const home = process.env.HOME ?? "";
  const path = [process.env.PATH, `${home}/.local/bin`, `${home}/.claude/local`, "/opt/homebrew/bin", "/usr/local/bin"].join(":");
  return Bun.which("claude", { PATH: path }) ?? undefined;
}

/** Async queue feeding the SDK's streaming-input mode. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake?: () => void;
  push(text: string) {
    this.items.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    while (true) {
      while (this.items.length) yield this.items.shift()!;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
}

export const DONE = "Your reply was already delivered. End your turn now, with no further words.";
export const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** Are these words really the visitor's own (said in their last few messages)? */
export function ownWords(transcript: Line[], quoted: string) {
  const recent = transcript.filter((l) => l.who === "you").slice(-4).map((l) => l.text).join(" ");
  const said = new Set(recent.toLowerCase().match(/[a-z']+/g) ?? []);
  const words = quoted.toLowerCase().match(/[a-z']+/g) ?? [];
  const found = words.filter((w) => said.has(w)).length;
  return words.length >= 4 && found / words.length >= 0.7;
}

export class Monk {
  private inbox = new Inbox();
  private q?: Query;
  turn = 0;
  private reply = "";
  generating = false;

  constructor(
    readonly room: Room,
    private emit: (e: MonkEvent) => void,
    private model: string = DEFAULT_MODEL,
  ) {}

  private get conv() {
    return this.room.conv;
  }

  start() {
    const s = this.conv;
    this.q = query({
      prompt: this.inbox,
      options: {
        model: this.model,
        systemPrompt: this.room.prompt,
        tools: [],
        mcpServers: { zen: this.room.tools(this.emit, this) },
        allowedTools: ["mcp__zen__*"],
        settingSources: [],
        strictMcpConfig: true,
        includePartialMessages: true,
        thinking: { type: "disabled" },
        cwd: DATA_DIR,
        resume: s.sessionId,
        // After a rewind: continue from that point on a new branch, leaving the old one intact.
        ...(s.resumeAt ? { resumeSessionAt: s.resumeAt, forkSession: true } : {}),
        pathToClaudeCodeExecutable: claudeCli(),
      },
    });
    this.pump().catch((e) => this.emit({ type: "error", message: String(e?.message ?? e) }));
    // The opening note goes first: anything the visitor says meanwhile waits for it.
    this.opened = this.room
      .opening()
      .then((first) => {
        if (first && !this.closed) return this.say(first, { hidden: true, first: true });
      })
      .catch((e) => this.emit({ type: "error", message: String(e?.message ?? e) }));
  }
  private closed = false;
  private opened: Promise<unknown> = Promise.resolve();

  private async pump() {
    for await (const m of this.q!) {
      const sid = (m as { session_id?: string }).session_id;
      if (sid) this.sid = sid;
      // A fresh sitting: remember its conversation right away. After a rewind, the old
      // conversation and resume point stay until the new branch has a finished turn.
      if (sid && !this.conv.sessionId) {
        this.conv.sessionId = sid;
        this.room.save();
      }
      if ((m.type === "assistant" || m.type === "user") && "uuid" in m && m.uuid) this.lastEntry = m.uuid;
      if (m.type === "stream_event" && !this.interrupting) {
        const ev = m.event;
        if (ev.type === "content_block_start") {
          this.blockStart = true;
          // Once the monk has spoken and moved on to bookkeeping, anything it says
          // after is a repeat: the visitor already heard the reply.
          const lookup = ev.content_block.type === "tool_use" && this.room.preSpeech?.has(ev.content_block.name.replace(/^mcp__zen__/, ""));
          if (ev.content_block.type === "tool_use" && !lookup && this.reply.trim() && !this.spoken) {
            this.spoken = true;
            this.emit({ type: "said", turn: this.turn });
          }
        } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta" && !this.spoken) {
          // A tool call written out as words (it happens): never speak it, nor anything after it.
          let d = ev.delta.text;
          const cut = d.indexOf("<");
          if (cut >= 0) d = d.slice(0, cut);
          // Separate text blocks around tool calls with a space so words don't fuse.
          const t = this.reply && !/\s$/.test(this.reply) && this.blockStart ? " " + d : d;
          this.blockStart = false;
          if (t) {
            this.reply += t;
            this.emit({ type: "delta", turn: this.turn, text: t });
          }
          if (cut >= 0 && this.reply.trim()) {
            this.spoken = true;
            this.emit({ type: "said", turn: this.turn });
          }
        }
      } else if (m.type === "result") {
        if (this.interrupting) {
          this.interrupting();
          this.interrupting = undefined;
        } else this.finish();
      }
    }
  }
  private blockStart = false;
  private sid?: string;
  /** Latest conversation entry; a finished turn's last one is its checkpoint. */
  private lastEntry?: string;
  /** The reply for this turn is complete; only bookkeeping follows. */
  private spoken = false;
  /** Has the visitor begun to hear this turn's reply? */
  get started() {
    return this.spoken || !!this.reply.trim();
  }
  /** Set while waiting for the SDK to close out an interrupted turn. */
  private interrupting?: () => void;

  private finish() {
    if (!this.generating || this.closed) return;
    this.generating = false;
    const t = this.reply.trim();
    if (t) {
      const s = this.conv;
      if (this.sid && this.sid !== s.sessionId) {
        // The branch made by a rewind is real now: it is the conversation from here on.
        s.sessionId = this.sid;
        s.resumeAt = undefined;
      }
      s.transcript.push({ who: "monk", text: t });
      this.room.after?.(t);
      if (this.lastEntry && s.sessionId)
        s.checkpoints.push({ lines: s.transcript.length, session: s.sessionId, at: this.lastEntry, ...this.room.snapshot() });
      this.room.save();
    }
    const cp = this.conv.checkpoints.at(-1);
    this.emit({ type: "done", turn: this.turn, text: t, checkpoint: cp?.lines === this.conv.transcript.length ? cp.lines : undefined });
  }

  /**
   * Send the visitor's words. If the monk is mid-reply, it is interrupted first and
   * told exactly how much of the reply the visitor actually heard (or read).
   */
  async say(words: string, opts: { heard?: string; hidden?: boolean; first?: boolean } = {}) {
    if (!opts.first) await this.opened;
    if (this.closed) return; // (this conversation was put away meanwhile: nothing goes into it now)
    let note = "";
    if (this.generating) {
      this.generating = false;
      const closed = new Promise<void>((r) => (this.interrupting = r));
      await this.q?.interrupt().catch(() => {});
      await Promise.race([closed, new Promise((r) => setTimeout(r, 4000))]);
      this.interrupting = undefined;
      if (this.closed) return;
      const heard = (opts.heard ?? this.reply).trim();
      if (heard) this.conv.transcript.push({ who: "monk", text: heard + " —" });
      note = heard ? `[interrupted: they heard only "${heard}"]\n` : "[interrupted before they heard anything]\n";
    } else if (opts.heard !== undefined && opts.heard.trim() !== this.reply.trim()) {
      // Reply finished generating but the visitor cut off playback partway.
      const s = this.conv;
      const last = s.transcript.at(-1);
      if (last?.who === "monk") {
        if (opts.heard.trim()) last.text = opts.heard.trim() + " —";
        else {
          // Never heard at all: as far as the visitor is concerned it was never said.
          if (s.checkpoints.at(-1)?.lines === s.transcript.length) s.checkpoints.pop();
          s.transcript.pop();
        }
      }
      note = opts.heard.trim()
        ? `[interrupted: they heard only "${opts.heard.trim()}"]\n`
        : "[interrupted before they heard anything]\n";
    }
    const notes = this.conv.notes?.splice(0) ?? [];
    if (notes.length) note = notes.join("\n") + "\n" + note;
    if (!opts.hidden) this.conv.transcript.push({ who: "you", text: words });
    this.room.save();
    this.turn++;
    this.reply = "";
    this.spoken = false;
    this.generating = true;
    this.emit({ type: "turn", turn: this.turn });
    this.inbox.push(note + words);
  }

  /** A quiet note for the monk, given with the visitor's next words (nothing is interrupted).
   * Kept with the conversation, so it still arrives after a reload. */
  note(text: string) {
    if (this.closed) return;
    (this.conv.notes ??= []).push(text);
    this.room.save();
  }

  close() {
    this.closed = true;
    this.q?.close();
  }
}
