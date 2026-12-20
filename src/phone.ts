/**
 * Phone number normalization to E.164 so the same number typed in different
 * formats by a parent, or sent by Twilio, always maps to the same hash.
 */

/**
 * Normalize a phone number to E.164.
 *
 * - Explicit international numbers ("+44 20 7946 0958") keep their country code.
 * - "00" international prefix is treated like "+".
 * - Common US/Canada formats ("(555) 123-4567", "555.123.4567", "1-555-123-4567")
 *   become "+1XXXXXXXXXX".
 * - Returns null when the input cannot be a valid phone number.
 */
export function normalizePhoneE164(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  // Drop extensions such as "x123" or "ext. 12".
  s = s.replace(/\s*(?:x|ext\.?|extension)\s*\d+\s*$/i, "");
  // Allow only digits and common separators (plus a leading +).
  if (!/^\+?[\d\s().\-\/]+$/.test(s)) return null;
  const hadPlus = s.startsWith("+");
  let digits = s.replace(/\D/g, "");
  if (!hadPlus && digits.startsWith("00")) {
    digits = digits.slice(2);
    return isValidE164Digits(digits) ? `+${digits}` : null;
  }
  if (hadPlus) {
    return isValidE164Digits(digits) ? `+${digits}` : null;
  }
  if (digits.length === 10 && /^[2-9]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1") && /^[2-9]/.test(digits.slice(1))) return `+${digits}`;
  return null;
}

function isValidE164Digits(digits: string): boolean {
  // E.164: country code cannot start with 0; max 15 digits; require at least 8.
  return /^[1-9]\d{7,14}$/.test(digits);
}
