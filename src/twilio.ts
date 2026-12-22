/**
 * Twilio helpers: webhook signature validation, TwiML generation, and
 * ConversationRelay TwiML and message builders.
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

/** Build the wss:// ConversationRelay WebSocket URL for a request host. */
export function conversationRelayUrl(requestUrl: string, publicBaseUrl?: string): string {
  const u = new URL(publicBaseUrl || requestUrl);
  const scheme = u.protocol === "http:" ? "ws:" : "wss:";
  return `${scheme}//${u.host}/conversation-relay`;
}

export function buildSayHangupTwiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(message)}</Say><Hangup/></Response>`;
}

export function twimlResponse(xml: string, status = 200): Response {
  return new Response(xml, { status, headers: { "Content-Type": "text/xml; charset=utf-8" } });
}

// ---------------------------------------------------------------------------
// ConversationRelay messages
// ---------------------------------------------------------------------------

/** Messages ConversationRelay sends to our WebSocket. */
export type ConversationRelayInbound =
  | {
      type: "setup";
      sessionId?: string;
      callSid?: string;
      from?: string;
      to?: string;
      direction?: string;
      customParameters?: Record<string, string>;
      /** Present when applicationReconnect="true": "initial" or "reconnect". */
      connectionType?: "initial" | "reconnect";
      reconnectAttempt?: number;
    }
  | { type: "prompt"; voicePrompt?: string; lang?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt?: string; durationUntilInterruptMs?: number }
  | { type: "dtmf"; digit?: string }
  | { type: "error"; description?: string }
  | { type: "info"; name?: string; value?: unknown }
  | { type: string; [key: string]: unknown };

export interface ConversationRelayTwimlOptions {
  /** ElevenLabs voice string for the opening persona (Jingle), e.g. "<id>-v4". */
  voice: string;
  params?: Record<string, string>;
  hints?: string;
}

/**
 * TwiML that connects the call to Twilio ConversationRelay (Deepgram STT +
 * ElevenLabs v4 TTS). No welcomeGreeting: the Worker streams Jingle's
 * personalized greeting as soon as the "setup" message arrives.
 */
export function buildConversationRelayTwiml(wsUrl: string, opts: ConversationRelayTwimlOptions): string {
  const attrs: Record<string, string> = {
    url: wsUrl,
    ttsProvider: "ElevenLabs",
    voice: opts.voice,
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
    language: "en-US",
    interruptible: "true",
    echoPromptFiltering: "true",
    applicationReconnect: "true",
    dtmfDetection: "true",
    events: "speaker-events config-updated",
  };
  if (opts.hints) attrs.hints = opts.hints;
  const attrXml = Object.entries(attrs)
    .map(([k, v]) => k + '="' + escapeXml(v) + '"')
    .join(" ");
  const paramXml = Object.entries(opts.params ?? {})
    .map(([k, v]) => '<Parameter name="' + escapeXml(k) + '" value="' + escapeXml(v) + '"/>')
    .join("");
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ' + attrXml + ">" + paramXml + "</ConversationRelay></Connect></Response>";
}

/** Stream one text token to ConversationRelay for TTS. */
export function crTextMessage(token: string, last: boolean): string {
  return JSON.stringify({ type: "text", token, last });
}

/** Play a media URL (e.g. a North Pole sound effect) to the caller. */
export function crPlayMessage(
  source: string,
  opts: { loop?: number; preemptible?: boolean; interruptible?: boolean } = {},
): string {
  return JSON.stringify({
    type: "play",
    source,
    loop: opts.loop ?? 1,
    preemptible: opts.preemptible ?? false,
    ...(opts.interruptible !== undefined ? { interruptible: opts.interruptible } : {}),
  });
}

/** Mid-call voice switch: change the ElevenLabs voice of the active language. */
export function crVoiceConfigMessage(voice: string, language = "en-US"): string {
  return JSON.stringify({ type: "config", language: { code: language, ttsProvider: "ElevenLabs", voice } });
}

/** End the ConversationRelay session; control returns to Twilio, which hangs up. */
export function crEndMessage(handoffData?: Record<string, unknown>): string {
  return JSON.stringify(handoffData ? { type: "end", handoffData: JSON.stringify(handoffData) } : { type: "end" });
}
