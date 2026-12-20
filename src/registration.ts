/**
 * Parental pre-registration: validation and pure storage logic for the
 * CallerRegistry. Parents register a phone number, 1-3 children's first names
 * and optional "Santa's secret notes". Raw phone numbers are never stored;
 * records are keyed by a salted SHA-256 hash of the E.164 number.
 */
import { scrubPII } from "./call-card";
import { normalizePhoneE164 } from "./phone";

export interface RegisteredChild {
  firstName: string;
  secretNote?: string;
}

export interface RegistrationRecord {
  children: RegisteredChild[];
  createdAt: number;
  expiresAt: number;
}

export const MAX_CHILDREN = 3;
export const MAX_FIRST_NAME_CHARS = 30;
export const MAX_SECRET_NOTE_CHARS = 160;
export const HOUR_MS = 3600_000;
export const TTL_24H_MS = 24 * HOUR_MS;
export const TTL_7D_MS = 7 * 24 * HOUR_MS;

/** Registration requests allowed per client IP per hour. */
export const REGISTER_RATE_LIMIT_PER_HOUR = 10;

/** Parse the portal's TTL choice ("24h" | "7d", or hours as a number). Defaults to 24h. */
export function parseTtl(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return TTL_24H_MS;
  if (raw === "24h" || raw === 24 || raw === "24") return TTL_24H_MS;
  if (raw === "7d" || raw === 168 || raw === "168") return TTL_7D_MS;
  return null;
}

/** Clean a child's first name: first word only, letters/marks/'/- , max 30 chars. */
export function cleanChildFirstName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const first = raw.trim().split(/\s+/)[0] ?? "";
  const cleaned = first.replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, MAX_FIRST_NAME_CHARS);
  if (!cleaned || !/\p{L}/u.test(cleaned)) return null;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Clean a secret note: trim, strip control chars, scrub PII-looking text, cap at 160 chars. */
export function cleanSecretNote(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const stripped = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!stripped) return undefined;
  const scrubbed = scrubPII(stripped).slice(0, MAX_SECRET_NOTE_CHARS).trim();
  return scrubbed || undefined;
}

export interface ValidRegistration {
  phoneE164: string;
  children: RegisteredChild[];
  ttlMs: number;
}

export type RegistrationValidation =
  | { ok: true; value: ValidRegistration }
  | { ok: false; error: string; field?: string };

/** Validate a POST /api/register body. */
export function validateRegistration(body: unknown): RegistrationValidation {
  if (!body || typeof body !== "object") return { ok: false, error: "Please send the registration form." };
  const b = body as Record<string, unknown>;

  if (b.consent !== true) {
    return { ok: false, error: "A parent or guardian must check the consent box.", field: "consent" };
  }
  const phoneE164 = normalizePhoneE164(b.phone);
  if (!phoneE164) {
    return { ok: false, error: "Please enter a valid phone number, like (555) 123-4567.", field: "phone" };
  }
  const ttlMs = parseTtl(b.ttl ?? b.ttlHours);
  if (ttlMs === null) {
    return { ok: false, error: "Please choose 24 hours or 7 days.", field: "ttl" };
  }
  if (!Array.isArray(b.children)) {
    return { ok: false, error: "Please add at least one child's first name.", field: "children" };
  }
  const rows = b.children.filter((c) => {
    // Ignore fully blank extra rows from the form.
    if (!c || typeof c !== "object") return false;
    const r = c as Record<string, unknown>;
    return !(typeof r.firstName !== "string" || r.firstName.trim() === "") || (typeof r.secretNote === "string" && r.secretNote.trim() !== "");
  });
  if (rows.length < 1) return { ok: false, error: "Please add at least one child's first name.", field: "children" };
  if (rows.length > MAX_CHILDREN) return { ok: false, error: "You can register up to 3 children.", field: "children" };

  const children: RegisteredChild[] = [];
  for (const c of rows) {
    const r = (c ?? {}) as Record<string, unknown>;
    const firstName = cleanChildFirstName(r.firstName);
    if (!firstName) return { ok: false, error: "Each child needs a first name (letters only).", field: "children" };
    if (children.some((x) => x.firstName.toLowerCase() === firstName.toLowerCase())) continue; // dedupe
    const secretNote = cleanSecretNote(r.secretNote);
    children.push(secretNote ? { firstName, secretNote } : { firstName });
  }
  return { ok: true, value: { phoneE164, children, ttlMs } };
}

// ---------------------------------------------------------------------------
// Storage abstraction (SQLite in the Durable Object, Map in unit tests)
// ---------------------------------------------------------------------------

export interface RegistryStore {
  get(hash: string): RegistrationRecord | null;
  put(hash: string, record: RegistrationRecord): void;
  delete(hash: string): boolean;
  deleteExpired(now: number): number;
  bumpRate(key: string, windowStart: number): number;
  deleteRateBefore(windowStart: number): void;
}

export class MemoryRegistryStore implements RegistryStore {
  records = new Map<string, RegistrationRecord>();
  rates = new Map<string, number>();

  get(hash: string): RegistrationRecord | null {
    return this.records.get(hash) ?? null;
  }
  put(hash: string, record: RegistrationRecord): void {
    this.records.set(hash, record);
  }
  delete(hash: string): boolean {
    return this.records.delete(hash);
  }
  deleteExpired(now: number): number {
    let n = 0;
    for (const [k, v] of this.records) {
      if (v.expiresAt <= now) {
        this.records.delete(k);
        n++;
      }
    }
    return n;
  }
  bumpRate(key: string, windowStart: number): number {
    const k = `${key}|${windowStart}`;
    const n = (this.rates.get(k) ?? 0) + 1;
    this.rates.set(k, n);
    return n;
  }
  deleteRateBefore(windowStart: number): void {
    for (const k of this.rates.keys()) {
      const w = Number(k.split("|").pop());
      if (w < windowStart) this.rates.delete(k);
    }
  }
}

export function isExpired(record: RegistrationRecord, now: number): boolean {
  return record.expiresAt <= now;
}

/** Save (or replace) a registration for a hashed caller. */
export function saveRegistration(
  store: RegistryStore,
  hash: string,
  children: RegisteredChild[],
  ttlMs: number,
  now: number = Date.now(),
): RegistrationRecord {
  store.deleteExpired(now);
  const record: RegistrationRecord = { children, createdAt: now, expiresAt: now + ttlMs };
  store.put(hash, record);
  return record;
}

/** Look up a registration; expired records are deleted and treated as missing. */
export function lookupRegistration(store: RegistryStore, hash: string, now: number = Date.now()): RegistrationRecord | null {
  const rec = store.get(hash);
  if (!rec) return null;
  if (isExpired(rec, now)) {
    store.delete(hash);
    return null;
  }
  return rec;
}

export function deleteRegistration(store: RegistryStore, hash: string): boolean {
  return store.delete(hash);
}

/** Count a registration attempt for a hashed client key; returns false when over the limit. */
export function allowRegistrationAttempt(
  store: RegistryStore,
  clientKey: string,
  now: number = Date.now(),
  limit: number = REGISTER_RATE_LIMIT_PER_HOUR,
): boolean {
  const windowStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  store.deleteRateBefore(windowStart - HOUR_MS);
  const count = store.bumpRate(clientKey, windowStart);
  return count <= limit;
}
