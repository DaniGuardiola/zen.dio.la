import { expect, test } from "bun:test";
import { Voice } from "./voice.ts";

/** A Voice with no speech process: feed it what the speech process and the page would say. */
function voice() {
  const said: string[] = [];
  const page: string[] = [];
  const v = new Voice(
    (m) => page.push((m as { type: string }).type),
    (t) => said.push(t),
    () => {},
  );
  const speech = (m: object) => (v as unknown as { onSpeech(m: object): void }).onSpeech(m);
  /** The monk says a sentence of reply `turn`; the page plays it. */
  const monk = (turn: number, text: string) => {
    speech({ type: "audio", id: `${turn}:0`, sr: 24000, pcm: "", words: [], text });
    v.setAudible(true);
  };
  const hear = (utt: number, text: string) => {
    speech({ type: "stt", kind: "start", text: "", utt });
    speech({ type: "stt", kind: "final", text, utt });
  };
  return { v, said, page, monk, hear };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a one-word answer in the pause after his question is heard, even a word he used", async () => {
  const { v, said, page, monk, hear } = voice();
  v.setVoiced(true);
  monk(1, "Let me put it simply. Who turns around?");
  v.setVoiced(false); // his last word is over; the pause after it is still playing
  hear(0, "Me");
  await wait(1600);
  expect(said).toEqual(["Me"]);
  expect(page).toContain("barge"); // the rest of the pause is cut, he listens
});

test("his own voice coming back through the mic is not an answer", async () => {
  const { v, said, monk, hear } = voice();
  v.setVoiced(true);
  monk(1, "Let me put it simply.");
  hear(0, "simply");
  hear(1, "put it simply");
  await wait(1600);
  expect(said).toEqual([]);
});

test("echo is only of this reply: a word from an earlier one is an answer", async () => {
  const { v, said, monk, hear } = voice();
  v.setVoiced(true);
  monk(1, "Tea?");
  monk(2, "Who are you?");
  v.setVoiced(false);
  hear(0, "Tea");
  await wait(1600);
  expect(said).toEqual(["Tea"]);
});

test("a sound while thinking, or a word over him, is not a turn; going on makes it one", async () => {
  const { v, said, monk, hear } = voice();
  v.setVoiced(true);
  monk(1, "Sit for a while, and notice the breath.");
  hear(0, "Yeah"); // a nod over his voice
  await wait(3300);
  expect(said).toEqual([]);
  v.setVoiced(false);
  v.setAudible(false);
  hear(1, "Hmm...");
  await wait(1600);
  expect(said).toEqual([]);
  // ...then they go on: the next final carries the whole utterance.
  hear(1, "Hmm... I think it's fear.");
  await wait(900);
  expect(said).toEqual(["Hmm... I think it's fear."]);
}, 10000);

test("an older page that never says 'voiced': echo is judged by 'audible', as before", async () => {
  const { said, monk, hear } = voice();
  monk(1, "Let me put it simply.");
  hear(0, "Me");
  await wait(3300);
  expect(said).toEqual([]);
});

test("a final with no words at all is nothing", async () => {
  const { said, hear } = voice();
  hear(0, "…");
  await wait(1600);
  expect(said).toEqual([]);
});

test("numbers are words", async () => {
  const { said, hear } = voice();
  hear(0, "5.");
  await wait(900);
  expect(said).toEqual(["5."]);
});

test("the echo of his last words is caught even when it's heard after he's done", async () => {
  const { v, said, monk } = voice();
  const speech = (m: object) => (v as unknown as { onSpeech(m: object): void }).onSpeech(m);
  v.setVoiced(true);
  monk(1, "Let me put it simply.");
  speech({ type: "stt", kind: "start", text: "", utt: 0 }); // began over his voice
  v.setVoiced(false);
  v.setAudible(false);
  speech({ type: "stt", kind: "final", text: "Put it simply.", utt: 0 });
  await wait(1600);
  expect(said).toEqual([]);
});

test("a nod, then the echo of his voice: both let go, nothing stuck to what they say next", async () => {
  const { v, said, monk, hear } = voice();
  v.setVoiced(true);
  monk(1, "Let me put it simply.");
  hear(0, "Yeah");
  hear(0, "Yeah put it simply");
  await wait(3300);
  v.setVoiced(false);
  v.setAudible(false);
  hear(1, "What do you mean?");
  await wait(900);
  expect(said).toEqual(["What do you mean?"]);
}, 10000);

test("a 'hmm' just after they spoke doesn't cut off the monk's reply", async () => {
  const { said, page, hear } = voice();
  hear(0, "I don't know.");
  await wait(900);
  expect(said).toEqual(["I don't know."]);
  hear(1, "Hmm.");
  await wait(3300);
  expect(said).toEqual(["I don't know."]);
  expect(page).not.toContain("barge");
}, 10000);

test("a nod while his reply is still coming doesn't stop him", async () => {
  const { v, said, page, monk, hear } = voice();
  v.feed(1, "Sit for a while. ");
  v.setVoiced(true);
  monk(1, "Sit for a while.");
  v.setVoiced(false); // the next sentence hasn't arrived yet
  hear(0, "Yeah");
  await wait(1600);
  expect(said).toEqual([]);
  expect(page).not.toContain("barge");
});
