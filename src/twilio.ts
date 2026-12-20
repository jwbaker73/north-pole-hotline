/**
 * Twilio helpers: webhook signature validation, TwiML generation, and
 * Media Streams message builders.
 */

// ---------------------------------------------------------------------------
// Signature validation (https://www.twilio.com/docs/usage/security)
// ---------------------------------------------------------------------------

function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** Compute the expected X-Twilio-Signature for a URL and POST form params. */
export async function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string> = {},
): Promise<string> {
  let data = url;
  for (const key of Object.keys(params).sort()) {
    data += key + params[key];
  }
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data));
  return bytesToBase64(sig);
}

/** Constant-time string comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

export async function validateTwilioSignature(
  authToken: string,
  signature: string | null,
  url: string,
  params: Record<string, string> = {},
): Promise<boolean> {
  if (!signature) return false;
  const expected = await computeTwilioSignature(authToken, url, params);
  return timingSafeEqual(expected, signature);
}

/**
 * Candidate URLs Twilio may have signed. Twilio signs the exact public URL
 * configured on the number. Behind proxies the request URL is normally still
 * correct; PUBLIC_BASE_URL lets you override scheme/host (e.g. tunnels).
 * Twilio notes WebSocket handshakes may be signed with or without a trailing slash.
 */
export function signatureUrlCandidates(requestUrl: string, publicBaseUrl?: string): string[] {
  const u = new URL(requestUrl);
  const candidates = new Set<string>();
  const add = (s: string) => {
    candidates.add(s);
    candidates.add(s.endsWith("/") ? s.slice(0, -1) : s + "/");
  };
  add(u.toString());
  if (publicBaseUrl) {
    const base = new URL(publicBaseUrl);
    add(`${base.protocol}//${base.host}${u.pathname}${u.search}`);
  }
  // Media Streams handshakes may be signed against the wss:// / ws:// URL from the TwiML.
  if (u.protocol === "https:" || u.protocol === "http:") {
    const wsScheme = u.protocol === "https:" ? "wss:" : "ws:";
    add(`${wsScheme}//${u.host}${u.pathname}${u.search}`);
    if (publicBaseUrl) {
      const base = new URL(publicBaseUrl);
      const baseWs = base.protocol === "http:" ? "ws:" : "wss:";
      add(`${baseWs}//${base.host}${u.pathname}${u.search}`);
    }
  }
  return [...candidates];
}

export async function verifyTwilioRequest(
  authToken: string,
  signature: string | null,
  requestUrl: string,
  params: Record<string, string>,
  publicBaseUrl?: string,
): Promise<boolean> {
  if (!signature) return false;
  for (const url of signatureUrlCandidates(requestUrl, publicBaseUrl)) {
    if (await validateTwilioSignature(authToken, signature, url, params)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Caller hashing (no raw phone numbers stored)
// ---------------------------------------------------------------------------

export async function hashCaller(caller: string, salt = ""): Promise<string> {
  const normalized = caller.trim().toLowerCase() || "anonymous";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${normalized}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// TwiML
// ---------------------------------------------------------------------------

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Build the wss:// media stream URL for a request host. */
export function mediaStreamUrl(requestUrl: string, publicBaseUrl?: string): string {
  const u = new URL(publicBaseUrl || requestUrl);
  const scheme = u.protocol === "http:" ? "ws:" : "wss:";
  return `${scheme}//${u.host}/media-stream`;
}

export function buildStreamTwiml(streamUrl: string, params: Record<string, string> = {}): string {
  const paramXml = Object.entries(params)
    .map(([k, v]) => `<Parameter name="${escapeXml(k)}" value="${escapeXml(v)}"/>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${escapeXml(streamUrl)}">${paramXml}</Stream></Connect></Response>`;
}

export function buildSayHangupTwiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(message)}</Say><Hangup/></Response>`;
}

export function twimlResponse(xml: string, status = 200): Response {
  return new Response(xml, { status, headers: { "Content-Type": "text/xml; charset=utf-8" } });
}

// ---------------------------------------------------------------------------
// Media Streams messages (server -> Twilio)
// ---------------------------------------------------------------------------

export function twilioMediaMessage(streamSid: string, base64Mulaw: string): string {
  return JSON.stringify({ event: "media", streamSid, media: { payload: base64Mulaw } });
}

export function twilioMarkMessage(streamSid: string, name: string): string {
  return JSON.stringify({ event: "mark", streamSid, mark: { name } });
}

export function twilioClearMessage(streamSid: string): string {
  return JSON.stringify({ event: "clear", streamSid });
}

/** Messages Twilio sends to us over the Media Stream WebSocket. */
export type TwilioInboundMessage =
  | { event: "connected"; protocol?: string; version?: string }
  | {
      event: "start";
      sequenceNumber?: string;
      streamSid: string;
      start: {
        streamSid: string;
        callSid: string;
        tracks?: string[];
        customParameters?: Record<string, string>;
        mediaFormat?: { encoding: string; sampleRate: number; channels: number };
      };
    }
  | { event: "media"; streamSid: string; media: { track?: string; chunk?: string; timestamp?: string; payload: string } }
  | { event: "dtmf"; streamSid: string; dtmf: { track?: string; digit: string } }
  | { event: "mark"; streamSid: string; mark: { name: string } }
  | { event: "stop"; streamSid: string; stop?: { callSid?: string } };
