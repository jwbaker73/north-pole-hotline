/**
 * Pure per-caller daily call cap logic (no Workers runtime imports, unit-testable).
 */

export interface RateLimitDecision {
  allowed: boolean;
  count: number;
  limit: number;
  day: string;
}

/** UTC day key, e.g. "2026-12-20". */
export function dayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Pure decision function: given today's count so far, decide and return the new count. */
export function decideRateLimit(previousCount: number, limit: number, day: string): RateLimitDecision & { newCount: number } {
  const count = Math.max(0, Math.floor(previousCount));
  if (limit <= 0) return { allowed: true, count: count + 1, newCount: count + 1, limit, day };
  if (count >= limit) return { allowed: false, count, newCount: count, limit, day };
  return { allowed: true, count: count + 1, newCount: count + 1, limit, day };
}

