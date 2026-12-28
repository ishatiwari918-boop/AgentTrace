import path from "node:path";
import { pathToFileURL } from "node:url";

// The gate tells us where the SDK is and which side we are testing.
const { evaluate, contains } = await import(
  pathToFileURL(path.join(process.env.AGENTTRACE_SDK_DIR, "src", "index.ts")).href
);

const label = process.env.AGENTTRACE_LABEL ?? "base";
const headIsBad = label === "head" && process.env.TOY_HEAD_BAD !== "0";

const facts = [
  ["capital of France?", "Paris"],
  ["capital of Italy?", "Rome"],
  ["capital of Spain?", "Madrid"],
  ["capital of Japan?", "Tokyo"],
  ["capital of Egypt?", "Cairo"],
];
const wrongWhenBad = new Set(["capital of Spain?", "capital of Egypt?"]);

const items = facts.map(([question, answer], i) => ({
  key: `q${i + 1}`,
  input: question,
  expected: { contains: [answer.toLowerCase()] },
}));

await evaluate({
  apiKey: process.env.AGENTTRACE_API_KEY,
  baseUrl: process.env.AGENTTRACE_URL,
  name: label,
  dataset: "toy",
  items,
  task: async (question) => ({
    answer: headIsBad && wrongWhenBad.has(question) ? "I am not sure" : facts.find(([q]) => q === question)[1],
  }),
  scorers: [contains()],
});