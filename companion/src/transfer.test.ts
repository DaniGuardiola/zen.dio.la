import { expect, test } from "bun:test";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each run in its own data folder (state.ts reads it when first loaded).
process.env.ZEN_DATA_DIR = mkdtempSync(join(tmpdir(), "zen-transfer-"));
const { exportAll, importAny } = await import("./transfer.ts");
const { loadOpen, saveOpen, saveVisit, loadVisit, currentVisit, rewindVisit, forget, place, resetOpen } = await import("./open.ts");
const { load } = await import("./state.ts");

function sample() {
  const s = resetOpen();
  const v = currentVisit(s);
  v.transcript.push({ who: "monk", text: "Hello." }, { who: "you", text: "I'm Sam, and I keep snapping at my brother." }, { who: "monk", text: "Snapping. When?" });
  v.checkpoints.push({ lines: 1, session: "", at: "a", memories: [], stars: [] });
  s.memories.push({ id: "m1", kind: "name", note: "your name is Sam", at: "", visit: v.id });
  s.next = 2;
  s.stars.push({ id: "i1", title: "the angry one", theirs: "it's a thing I keep doing", remembrance: "You looked.", theme: "feeling", related: [], at: "", visit: v.id, pos: place(s, "feeling", "i1") });
  saveVisit(s, v);
  return { s, v };
}

test("a whole zen saves and opens again, forget list included", () => {
  const { s } = sample();
  forget(s, "m1");
  saveOpen(s);
  const file = JSON.parse(JSON.stringify(exportAll(load(), s)));
  expect(file.format).toBe(2);
  expect(file.open.state.forgotten).toEqual(["your name is Sam"]);
  expect(file.open.state.scrubbed).toBe(0);
  const back = importAny(file, load(), s);
  expect(back.room).toBe("open");
  expect(back.open.stars.map((x) => x.id)).toEqual(["i1"]);
  expect(back.open.forgotten).toEqual(["your name is Sam"]);
  expect(back.open.visits.length).toBe(1);
  expect(loadVisit(back.open.visits[0]!.id)?.transcript.length).toBe(3);
});

test("a damaged file changes nothing", () => {
  const { s } = sample();
  const before = JSON.stringify(loadOpen());
  const bad = { app: "zen", kind: "zen", format: 2, saved: "", path: { sitting: { transcript: "nope" } }, open: { state: { memories: [null], stars: [], visits: [] } } };
  expect(() => importAny(bad, load(), s)).toThrow();
  expect(JSON.stringify(loadOpen())).toBe(before);
  expect(existsSync(join(process.env.ZEN_DATA_DIR!, "open", "open.json"))).toBe(true);
});

test("junk inside a good file is dropped, not trusted", () => {
  const { s } = sample();
  const file = JSON.parse(JSON.stringify(exportAll(load(), s)));
  file.open.state.memories.push(null, { id: "m9", kind: "evil", note: "x".repeat(5000) });
  file.open.state.stars.push({ id: "i9", pos: [99, -5] });
  const back = importAny(file, load(), s);
  const m9 = back.open.memories.find((m) => m.id === "m9")!;
  expect(m9.kind).toBe("life");
  expect(m9.note.length).toBeLessThanOrEqual(200);
  expect(back.open.stars.find((x) => x.id === "i9")!.pos).toEqual([1, 0]);
});

test("rewinding a visit takes back what was remembered after, never what was forgotten", () => {
  const { s, v } = sample();
  // Checkpoint at line 1 had no memories or stars: rewinding there drops m1 and i1 (added this visit).
  expect(rewindVisit(s, v, 1)).toBe(true);
  expect(s.memories.length).toBe(0);
  expect(s.stars.length).toBe(0);
  expect(v.transcript.length).toBe(1);
});
