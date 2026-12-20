import { DurableObject } from "cloudflare:workers";
import type { Env } from "./call-session";

/**
 * Per-caller daily call cap. Keyed by a SHA-256 hash of the caller number, so
 * raw phone numbers are never stored.
 */

export { dayKey, decideRateLimit, type RateLimitDecision } from "./rate-limit";
import { dayKey, decideRateLimit, type RateLimitDecision } from "./rate-limit";

export class RateLimiter extends DurableObject<Env> {

  override async fetch(): Promise<Response> {
    return new Response("RateLimiter is internal only", { status: 404 });
  }

  private ensureTable(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS daily_calls (day TEXT PRIMARY KEY, count INTEGER NOT NULL)",
    );
  }

  /** Count one call attempt for `day` and report whether it is allowed. */
  async checkAndIncrement(limit: number, day: string = dayKey()): Promise<RateLimitDecision> {
    this.ensureTable();
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ count: number }>("SELECT count FROM daily_calls WHERE day = ?", day).toArray()[0];
    const decision = decideRateLimit(row?.count ?? 0, limit, day);
    if (decision.allowed) {
      sql.exec(
        "INSERT INTO daily_calls (day, count) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET count = excluded.count",
        day,
        decision.newCount,
      );
      // Keep only recent days.
      sql.exec("DELETE FROM daily_calls WHERE day < ?", dayKey(new Date(Date.now() - 3 * 86400_000)));
    }
    const { newCount: _n, ...rest } = decision;
    return rest;
  }
}
