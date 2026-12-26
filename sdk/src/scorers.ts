export type ScoreResult = { score: number; passed?: boolean; reason?: string };

export interface ScorerArgs {
  input: unknown;
  output: unknown;
  expected?: unknown;
  metadata?: Record<string, unknown>;
  latencyMs?: number;
  costUsd?: number;
}

export interface Scorer {
  name: string;
  // Return null when the scorer does not apply to this item (it is then skipped).
  score(args: ScorerArgs): ScoreResult | null | Promise<ScoreResult | null>;
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

function asText(value: unknown, keys: string[]): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    for (const k of keys) {
      const v = (value as Record<string, unknown>)[k];
      if (typeof v === "string") return v;
    }
  }
  return JSON.stringify(value);
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const list = value.filter((x): x is string => typeof x === "string" && x !== "");
  return list.length > 0 ? list : null;
}

const normalizeText = (s: string, ignoreCase: boolean): string => {
  const t = s.trim().replace(/\s+/g, " ");
  return ignoreCase ? t.toLowerCase() : t;
};

const normalizePath = (p: string): string => p.replace(/\\/g, "/").toLowerCase();

export function scorer(name: string, fn: Scorer["score"]): Scorer {
  return { name, score: fn };
}

export function exactMatch(
  opts: {
    name?: string;
    ignoreCase?: boolean;
    getOutput?: (output: unknown) => string;
    getExpected?: (expected: unknown) => string | null;
  } = {}
): Scorer {
  const ignoreCase = opts.ignoreCase !== false;
  const getOutput = opts.getOutput ?? ((o) => asText(o, ["answer", "text"]));
  const getExpected =
    opts.getExpected ??
    ((e) => (e === undefined || e === null ? null : asText(e, ["answer", "text"])));
  return {
    name: opts.name ?? "exact_match",
    score({ output, expected }) {
      const want = getExpected(expected);
      if (want === null) return null;
      const ok = normalizeText(getOutput(output), ignoreCase) === normalizeText(want, ignoreCase);
      return { score: ok ? 1 : 0, passed: ok, reason: ok ? undefined : "answer differs from the expected text" };
    },
  };
}

export function contains(
  opts: {
    name?: string;
    ignoreCase?: boolean;
    getOutput?: (output: unknown) => string;
    getPhrases?: (expected: unknown) => string[] | null;
  } = {}
): Scorer {
  const ignoreCase = opts.ignoreCase !== false;
  const getOutput = opts.getOutput ?? ((o) => asText(o, ["answer", "text"]));
  const getPhrases =
    opts.getPhrases ?? ((e) => stringList((e as { contains?: unknown } | null | undefined)?.contains));
  return {
    name: opts.name ?? "contains",
    score({ output, expected }) {
      const phrases = getPhrases(expected);
      if (phrases === null) return null;
      const text = normalizeText(getOutput(output), ignoreCase);
      const missing = phrases.filter((p) => !text.includes(normalizeText(p, ignoreCase)));
      const found = phrases.length - missing.length;
      return {
        score: found / phrases.length,
        passed: missing.length === 0,
        reason: missing.length === 0 ? undefined : `missing: ${missing.slice(0, 5).join(", ")}`,
      };
    },
  };
}

export function retrievalHit(
  opts: {
    name?: string;
    minRecall?: number;
    getRetrieved?: (output: unknown) => string[];
    getExpectedFiles?: (expected: unknown) => string[] | null;
  } = {}
): Scorer {
  const minRecall = opts.minRecall ?? 1;
  const getRetrieved =
    opts.getRetrieved ??
    ((o) => {
      const list = (o as { sources?: unknown } | null | undefined)?.sources;
      if (!Array.isArray(list)) return [];
      return list
        .map((x) => {
          if (typeof x === "string") return x;
          const obj = x as { file?: unknown; path?: unknown } | null;
          return typeof obj?.file === "string" ? obj.file : typeof obj?.path === "string" ? obj.path : "";
        })
        .filter((x) => x !== "");
    });
  const getExpectedFiles =
    opts.getExpectedFiles ?? ((e) => stringList((e as { files?: unknown } | null | undefined)?.files));
  return {
    name: opts.name ?? "retrieval_hit",
    score({ output, expected }) {
      const wanted = getExpectedFiles(expected);
      if (wanted === null) return null;
      const got = getRetrieved(output).map(normalizePath);
      const missing = wanted.filter((w) => {
        const target = normalizePath(w);
        return !got.some((g) => g === target || g.endsWith("/" + target));
      });
      const recall = (wanted.length - missing.length) / wanted.length;
      return {
        score: recall,
        passed: recall >= minRecall,
        reason: missing.length === 0 ? undefined : `not retrieved: ${missing.slice(0, 5).join(", ")}`,
      };
    },
  };
}

export function buildJudgePrompt(args: {
  question: string;
  answer: string;
  reference: string | null;
  criteria: string;
}): string {
  return [
    "You are grading an answer from an AI assistant.",
    `Question: ${args.question}`,
    ...(args.reference ? [`Reference answer: ${args.reference}`] : []),
    `Answer to grade: ${args.answer}`,
    `Criteria: ${args.criteria}`,
    "Give an integer score from 1 (wrong or useless) to 5 (excellent).",
    'Reply with only JSON: {"score": <1-5>, "reason": "<one short sentence>"}',
  ].join("\n");
}

export function parseJudgeReply(text: string): { raw: number; reason: string } | null {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 1 && n <= 5;
  const braces = text.match(/\{[\s\S]*\}/);
  if (braces) {
    try {
      const obj = JSON.parse(braces[0]) as { score?: unknown; reason?: unknown };
      if (valid(obj.score)) {
        return { raw: obj.score, reason: typeof obj.reason === "string" ? obj.reason.slice(0, 500) : "" };
      }
    } catch {
      // fall through to the looser match below
    }
  }
  const loose = text.match(/"score"\s*:\s*([1-5](?:\.\d+)?)/);
  if (loose) return { raw: Number(loose[1]), reason: "" };
  return null;
}

export function llmJudge(opts: {
  judge: (prompt: string) => Promise<string>;
  name?: string;
  criteria?: string;
  passAt?: number;
  getQuestion?: (input: unknown) => string;
  getAnswer?: (output: unknown) => string;
  getReference?: (expected: unknown) => string | null;
}): Scorer {
  const criteria = opts.criteria ?? "The answer is correct, specific and directly answers the question.";
  const passAt = opts.passAt ?? 0.75;
  const getQuestion = opts.getQuestion ?? ((i) => asText(i, ["question", "text", "input"]));
  const getAnswer = opts.getAnswer ?? ((o) => asText(o, ["answer", "text"]));
  const getReference =
    opts.getReference ??
    ((e) => (e === undefined || e === null ? null : asText(e, ["answer", "text"]) || null));
  return {
    name: opts.name ?? "llm_judge",
    async score({ input, output, expected }) {
      const prompt = buildJudgePrompt({
        question: getQuestion(input),
        answer: getAnswer(output),
        reference: getReference(expected),
        criteria,
      });
      const reply = await opts.judge(prompt);
      const parsed = parseJudgeReply(reply);
      if (!parsed) return { score: 0, passed: false, reason: "judge returned an unreadable reply" };
      const score = clamp01((parsed.raw - 1) / 4);
      return { score, passed: score >= passAt, reason: parsed.reason || undefined };
    },
  };
}

export function latencyBudget(maxMs: number, opts: { name?: string } = {}): Scorer {
  return {
    name: opts.name ?? "latency_budget",
    score({ latencyMs }) {
      if (latencyMs === undefined) return null;
      const ok = latencyMs <= maxMs;
      return {
        score: ok ? 1 : clamp01(maxMs / latencyMs),
        passed: ok,
        reason: ok ? undefined : `${Math.round(latencyMs)} ms is over the ${maxMs} ms budget`,
      };
    },
  };
}

export function costBudget(maxUsd: number, opts: { name?: string } = {}): Scorer {
  return {
    name: opts.name ?? "cost_budget",
    score({ costUsd }) {
      if (costUsd === undefined) return null;
      const ok = costUsd <= maxUsd;
      return {
        score: ok ? 1 : clamp01(maxUsd / costUsd),
        passed: ok,
        reason: ok ? undefined : `$${costUsd} is over the $${maxUsd} budget`,
      };
    },
  };
}