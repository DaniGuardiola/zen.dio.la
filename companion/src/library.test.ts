import { expect, test } from "bun:test";
import { CORE_LIBRARY, CORE_LIBRARY_IDS, LIBRARY, TAGS, formatTeaching, getTeaching, searchLibrary } from "./library.ts";

// Each query must surface one of the expected entries in the top three.
const CASES: [string, string[]][] = [
  ["second arrow", ["second-arrow"]],
  ["poisoned arrow", ["poisoned-arrow"]],
  ["mu", ["zhaozhou-mu"]],
  ["dog buddha nature", ["zhaozhou-mu"]],
  ["wash your bowl", ["zhaozhou-wash-your-bowl"]],
  ["dogen self", ["genjokoan-study-the-self"]],
  ["kalama", ["kalama-sutta"]],
  ["what is a koan", ["koan-practice", "sound-of-one-hand", "zhaozhou-mu"]],
  ["rebirth", ["boundary-rebirth-karma"]],
  ["suicide", ["boundary-crisis-self-harm"]],
  ["flag wind", ["not-wind-not-flag"]],
  ["ox herding", ["ten-ox-herding-pictures"]],
  ["nagarjuna emptiness", ["emptiness-is-dependent-arising", "emptiness-not-a-view", "emptiness-makes-sense"]],
  ["anger", ["simile-of-saw", "hatred-not-by-hatred", "inquiry-people-should-be-different"]],
  ["fear of death", ["inquiry-fear-of-death"]],
  // A few more a visitor might bring.
  ["heart sutra", ["heart-sutra-form-emptiness"]],
  ["I'm so anxious", ["inquiry-i-am-my-anxiety", "inquiry-worry-future", "bodhidharma-pacifies-mind"]],
  ["are you an AI", ["boundary-monk-is-ai"]],
  ["chop wood carry water", ["layman-pang-water-and-wood"]],
  ["finger moon", ["finger-pointing-at-the-moon"]],
  ["raft", ["raft"]],
  ["chariot", ["milinda-chariot", "vajira-chariot", "sevenfold-chariot"]],
];

for (const [query, expected] of CASES)
  test(`"${query}" finds ${expected.join(" or ")}`, () => {
    const top = searchLibrary(query, { limit: 3 }).map((t) => t.id);
    expect(top.some((id) => expected.includes(id))).toBe(true);
  });

test("ids are unique", () => {
  const ids = LIBRARY.map((t) => t.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("every entry is complete", () => {
  for (const t of LIBRARY) {
    expect(t.title.trim(), t.id).not.toBe("");
    expect(t.gist.trim(), t.id).not.toBe("");
    expect(t.source.trim(), t.id).not.toBe("");
    expect(t.use.trim(), t.id).not.toBe("");
    expect(t.tags.length, t.id).toBeGreaterThan(0);
    for (const tag of t.tags) expect(TAGS as readonly string[]).toContain(tag);
  }
});

test("gists stay tight", () => {
  for (const t of LIBRARY) expect([t.id, t.gist.split(/\s+/).length <= 80]).toEqual([t.id, true]);
});

test("kind filter and limit", () => {
  const koans = searchLibrary("zhaozhou", { kind: "koan", limit: 2 });
  expect(koans.length).toBe(2);
  expect(koans.every((t) => t.kind === "koan")).toBe(true);
  expect(searchLibrary("xyzzy plugh")).toEqual([]);
});

test("an exact id comes first", () => {
  expect(searchLibrary("raft")[0]?.id).toBe("raft");
  expect(searchLibrary("bahiya")[0]?.id).toBe("bahiya");
});

test("format and core shelf", () => {
  const t = getTeaching("second-arrow")!;
  expect(formatTeaching(t)).toStartWith("[second-arrow] the second arrow — SN 36.6 Sallatha Sutta (the Buddha): ");
  expect(formatTeaching(t)).toContain(" | use: ");
  expect(formatTeaching(t)).toContain(" | careful: ");
  for (const id of CORE_LIBRARY_IDS) expect(getTeaching(id), id).toBeDefined();
  expect(CORE_LIBRARY.split("\n").length).toBe(CORE_LIBRARY_IDS.length);
});
