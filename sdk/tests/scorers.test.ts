import test from "node:test";
import assert from "node:assert/strict";
import {
  scorer,
  exactMatch,
  contains,
  retrievalHit,
  llmJudge,
  latencyBudget,
  costBudget,
  parseJudgeReply,
} from "../src/scorers";

test("exactMatch ignores case and extra spaces, and skips items with no expected answer", async () => {
  const s = exactMatch();
  assert.deepEqual(await s.score({ input: "q", output: "  Paris  ", expected: { answer: "paris" } }), {
    score: 1,
    passed: true,
    reason: undefined,
  });
  const bad = await s.score({ input: "q", output: { answer: "Rome" }, expected: { answer: "Paris" } });
  assert.equal(bad?.score, 0);
  assert.equal(bad?.passed, false);
  assert.equal(await s.score({ input: "q", output: "Paris" }), null);
});

test("contains scores the share of required phrases found", async () => {
  const s = contains();
  const expected = { contains: ["auth", "JWT"] };
  assert.equal((await s.score({ input: "q", output: "Uses JWT for auth", expected }))?.score, 1);

  const half = await s.score({ input: "q", output: "Uses JWT tokens", expected });
  assert.equal(half?.score, 0.5);
  assert.equal(half?.passed, false);
  assert.match(half?.reason ?? "", /auth/);

  assert.equal(await s.score({ input: "q", output: "anything", expected: { files: ["a.js"] } }), null);
});

test("retrievalHit matches files by path ending and handles Windows paths", async () => {
  const s = retrievalHit();
  const expected = { files: ["auth.js", "db.js"] };

  const partial = await s.score({ input: "q", output: { sources: ["src/auth.js", "README.md"] }, expected });
  assert.equal(partial?.score, 0.5);
  assert.equal(partial?.passed, false);
  assert.match(partial?.reason ?? "", /db\.js/);

  const full = await s.score({
    input: "q",
    output: { sources: [{ file: "src\\Auth.js" }, { path: "lib/db.js" }] },
    expected,
  });
  assert.equal(full?.score, 1);
  assert.equal(full?.passed, true);

  assert.equal(await s.score({ input: "q", output: { sources: [] }, expected: {} }), null);
});

test("retrievalHit minRecall controls when an item passes", async () => {
  const s = retrievalHit({ minRecall: 0.5 });
  const r = await s.score({
    input: "q",
    output: { sources: ["auth.js"] },
    expected: { files: ["auth.js", "db.js"] },
  });
  assert.equal(r?.score, 0.5);
  assert.equal(r?.passed, true);
});

test("llmJudge reads JSON out of a chatty reply and normalises 1 to 5 into 0 to 1", async () => {
  const s = llmJudge({ judge: async () => 'Sure! {"score": 4, "reason": "good and specific"}' });
  const r = await s.score({ input: { question: "Where is login?" }, output: { answer: "In auth.js" } });
  assert.equal(r?.score, 0.75);
  assert.equal(r?.passed, true);
  assert.equal(r?.reason, "good and specific");

  const low = await llmJudge({ judge: async () => '{"score": 2}' }).score({ input: "q", output: "a" });
  assert.equal(low?.score, 0.25);
  assert.equal(low?.passed, false);
});

test("llmJudge gives 0 when the judge reply cannot be read", async () => {
  const s = llmJudge({ judge: async () => "I think it is pretty good overall" });
  const r = await s.score({ input: "q", output: "a" });
  assert.equal(r?.score, 0);
  assert.equal(r?.passed, false);
  assert.match(r?.reason ?? "", /unreadable/);
});

test("llmJudge prompt contains the question, the answer and the reference", async () => {
  let seen = "";
  const s = llmJudge({
    judge: async (prompt) => {
      seen = prompt;
      return '{"score": 5}';
    },
  });
  await s.score({
    input: { question: "Where is login handled?" },
    output: { answer: "In auth.js" },
    expected: { answer: "auth.js" },
  });
  assert.match(seen, /Where is login handled\?/);
  assert.match(seen, /In auth\.js/);
  assert.match(seen, /Reference answer: auth\.js/);
});

test("parseJudgeReply rejects scores outside 1 to 5 and text with no score", () => {
  assert.equal(parseJudgeReply('{"score": 9}'), null);
  assert.equal(parseJudgeReply('{"score": 0}'), null);
  assert.equal(parseJudgeReply("no numbers here"), null);
  assert.equal(parseJudgeReply('{"score": 3, "reason": "ok"}')?.raw, 3);
});

test("latencyBudget and costBudget pass within budget and shrink the score when over", async () => {
  const lat = latencyBudget(1000);
  assert.equal((await lat.score({ input: 1, output: 1, latencyMs: 800 }))?.passed, true);
  const slow = await lat.score({ input: 1, output: 1, latencyMs: 2000 });
  assert.equal(slow?.score, 0.5);
  assert.equal(slow?.passed, false);
  assert.equal(await lat.score({ input: 1, output: 1 }), null);

  const cost = costBudget(0.01);
  assert.equal((await cost.score({ input: 1, output: 1, costUsd: 0.005 }))?.score, 1);
  assert.equal((await cost.score({ input: 1, output: 1, costUsd: 0.02 }))?.score, 0.5);
});

test("scorer() builds a custom scorer", async () => {
  const short = scorer("short_answer", ({ output }) => ({
    score: String(output).length < 10 ? 1 : 0,
  }));
  assert.equal(short.name, "short_answer");
  assert.deepEqual(await short.score({ input: "q", output: "hi" }), { score: 1 });
});