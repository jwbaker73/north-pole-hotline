import { DurableObject } from "cloudflare:workers";
import type { Env } from "./call-session";
import {
  type RegisteredChild,
  type RegistrationRecord,
  type RegistryStore,
  allowRegistrationAttempt,
  deleteRegistration,
  lookupRegistration,
  saveRegistration,
} from "./registration";

/**
 * CallerRegistry: one SQLite-backed Durable Object holding parental
 * pre-registrations, keyed by a salted SHA-256 hash of the E.164 phone number.
 * Raw phone numbers are never stored. Records expire automatically.
 */
export class CallerRegistry extends DurableObject<Env> implements RegistryStore {
  private ready = false;

  private ensureTables(): void {
    if (this.ready) return;
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS registrations (caller_hash TEXT PRIMARY KEY, children TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS registration_rates (client_key TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (client_key, window_start))",
    );
    this.ready = true;
  }

  override async fetch(): Promise<Response> {
    return new Response("CallerRegistry is internal only", { status: 404 });
  }

  // --- RegistryStore -------------------------------------------------------

  get(hash: string): RegistrationRecord | null {
    this.ensureTables();
    const row = this.ctx.storage.sql
      .exec<{ children: string; created_at: number; expires_at: number }>(
        "SELECT children, created_at, expires_at FROM registrations WHERE caller_hash = ?",
        hash,
      )
      .toArray()[0];
    if (!row) return null;
    let children: RegisteredChild[] = [];
    try {
      children = JSON.parse(row.children) as RegisteredChild[];
    } catch {
      children = [];
    }
    return { children, createdAt: row.created_at, expiresAt: row.expires_at };
  }

  put(hash: string, record: RegistrationRecord): void {
    this.ensureTables();
    this.ctx.storage.sql.exec(
      "INSERT INTO registrations (caller_hash, children, created_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(caller_hash) DO UPDATE SET children = excluded.children, created_at = excluded.created_at, expires_at = excluded.expires_at",
      hash,
      JSON.stringify(record.children),
      record.createdAt,
      record.expiresAt,
    );
  }

  delete(hash: string): boolean {
    this.ensureTables();
    const existed = this.get(hash) !== null;
    this.ctx.storage.sql.exec("DELETE FROM registrations WHERE caller_hash = ?", hash);
    return existed;
  }

  deleteExpired(now: number): number {
    this.ensureTables();
    const before = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM registrations WHERE expires_at <= ?", now).toArray()[0]?.n ?? 0;
    if (before > 0) this.ctx.storage.sql.exec("DELETE FROM registrations WHERE expires_at <= ?", now);
    return before;
  }

  bumpRate(key: string, windowStart: number): number {
    this.ensureTables();
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT INTO registration_rates (client_key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(client_key, window_start) DO UPDATE SET count = count + 1",
      key,
      windowStart,
    );
    return sql
      .exec<{ count: number }>("SELECT count FROM registration_rates WHERE client_key = ? AND window_start = ?", key, windowStart)
      .toArray()[0]?.count ?? 1;
  }

  deleteRateBefore(windowStart: number): void {
    this.ensureTables();
    this.ctx.storage.sql.exec("DELETE FROM registration_rates WHERE window_start < ?", windowStart);
  }

  // --- RPC API -------------------------------------------------------------

  async save(hash: string, children: RegisteredChild[], ttlMs: number, now: number = Date.now()): Promise<RegistrationRecord> {
    const rec = saveRegistration(this, hash, children, ttlMs, now);
    await this.scheduleCleanup(now);
    return rec;
  }

  async lookup(hash: string, now: number = Date.now()): Promise<RegistrationRecord | null> {
    return lookupRegistration(this, hash, now);
  }

  async remove(hash: string): Promise<boolean> {
    return deleteRegistration(this, hash);
  }

  async allowAttempt(clientKey: string, now: number = Date.now()): Promise<boolean> {
    return allowRegistrationAttempt(this, clientKey, now);
  }

  /** Hourly alarm that purges expired registrations even if nobody calls. */
  private async scheduleCleanup(now: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) await this.ctx.storage.setAlarm(now + 3600_000);
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.deleteExpired(now);
    this.deleteRateBefore(now - 2 * 3600_000);
    const remaining = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM registrations").toArray()[0]?.n ?? 0;
    if (remaining > 0) await this.ctx.storage.setAlarm(now + 3600_000);
  }
}
