// Per-project rate limit using a token bucket. 1 span costs 1 token.
// RATE_LIMIT_SPANS_PER_SEC=0 (the default) turns it off.
const MAX_BATCH = 500;

export const RATE_LIMIT = Number(process.env.RATE_LIMIT_SPANS_PER_SEC ?? 0);

// The bucket must hold at least one full batch, or a max-size request could never pass.
const CAPACITY = Math.max(RATE_LIMIT * 2, MAX_BATCH);

type Bucket = { tokens: number; last: number };
const buckets = new Map<number, Bucket>();

export function takeTokens(
  projectId: number,
  spans: number,
  now: number = Date.now()
): { ok: true } | { ok: false; retryAfterSec: number } {
  if (RATE_LIMIT <= 0) return { ok: true };

  const bucket = buckets.get(projectId) ?? { tokens: CAPACITY, last: now };
  bucket.tokens = Math.min(CAPACITY, bucket.tokens + ((now - bucket.last) / 1000) * RATE_LIMIT);
  bucket.last = now;
  buckets.set(projectId, bucket);

  if (bucket.tokens >= spans) {
    bucket.tokens -= spans;
    return { ok: true };
  }
  const retryAfterSec = Math.max(1, Math.ceil((spans - bucket.tokens) / RATE_LIMIT));
  return { ok: false, retryAfterSec };
}