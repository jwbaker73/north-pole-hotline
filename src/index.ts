/**
 * North Pole Hotline: Worker entry point.
 *
 *   GET    /               Parental Pre-Registration Portal
 *   POST   /api/register   Save a parental pre-registration
 *   DELETE /api/register   Forget a registered phone number
 *   POST   /incoming-call  Twilio voice webhook -> TwiML <Connect><ConversationRelay>
 *   POST   /twilio/voice   Alias of /incoming-call
 *   GET    /conversation-relay  Twilio ConversationRelay WebSocket -> NorthPoleCallSession DO
 *   GET    /audio/:name.wav     North Pole sound effects for ConversationRelay "play"
 *   GET    /health         Liveness check
 */
import { NorthPoleCallSession, numEnv, type Env } from "./call-session";
import { RateLimiter, dayKey } from "./rate-limiter";
import { CallerRegistry } from "./caller-registry";
import { portalResponse } from "./portal";
import { normalizePhoneE164 } from "./phone";
import { validateRegistration } from "./registration";
import { audioRouteSound, soundToWav } from "./audio";
import { PERSONA_DEFAULTS, formatElevenLabsVoice } from "./personas";
import {
  buildConversationRelayTwiml,
  buildSayHangupTwiml,
  conversationRelayUrl,
  hashCaller,
  twimlResponse,
  verifyTwilioRequest,
} from "./twilio";

export { NorthPoleCallSession, RateLimiter, CallerRegistry };

const BUSY_MESSAGE =
  "Jingle jingle! The North Pole switchboard is very busy with your calls today. Please call back tomorrow. Happy holidays, and bye bye!";

/**
 * Salt for registration hashes. Independent of the Twilio auth token so that
 * rotating the token does not orphan existing registrations. Set REGISTRY_SALT
 * as a secret for stronger protection of the hash.
 */
export function registrySalt(env: Env): string {
  return env.REGISTRY_SALT?.trim() || "north-pole-hotline-registry";
}

export function registryStub(env: Env): DurableObjectStub<CallerRegistry> {
  return env.CALLER_REGISTRY.get(env.CALLER_REGISTRY.idFromName("registry")) as DurableObjectStub<CallerRegistry>;
}

/** Hash a phone number for registration lookup, normalizing to E.164 first. */
export async function hashPhoneForRegistry(phone: string, env: Env): Promise<string | null> {
  const e164 = normalizePhoneE164(phone);
  if (!e164) return null;
  return hashCaller(e164, registrySalt(env));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 10_000) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/health":
        return Response.json({ ok: true, service: "north-pole-hotline" });
      case "/incoming-call":
      case "/twilio/voice":
        if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        return handleIncomingCall(request, env);
      case "/conversation-relay":
        return handleConversationRelay(request, env);
      case "/api/register":
        if (request.method === "POST") return handleRegister(request, env);
        if (request.method === "DELETE") return handleForget(request, env);
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE" } });
      case "/":
        if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
        return portalResponse(env.HOTLINE_PHONE_NUMBER);
      default:
        if (url.pathname.startsWith("/audio/")) return handleAudio(request, url);
        return new Response("Not Found", { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;

// ---------------------------------------------------------------------------
// Parental pre-registration API
// ---------------------------------------------------------------------------

async function handleRegister(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const result = validateRegistration(body);
  if (!result.ok) return json({ ok: false, error: result.error, field: result.field }, 400);

  const registry = registryStub(env);
  // Rate-limit by hashed client IP (never stored in raw form).
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const ipKey = await hashCaller("ip:" + ip, registrySalt(env));
  try {
    if (!(await registry.allowAttempt(ipKey))) {
      return json({ ok: false, error: "Too many registration attempts. Please try again later." }, 429);
    }
  } catch (err) {
    console.error("[north-pole] registration rate limit error", err instanceof Error ? err.message : err);
  }

  const callerHash = await hashCaller(result.value.phoneE164, registrySalt(env));
  const record = await registry.save(callerHash, result.value.children, result.value.ttlMs);
  return json({
    ok: true,
    childrenCount: record.children.length,
    expiresAt: new Date(record.expiresAt).toISOString(),
  });
}

async function handleForget(request: Request, env: Env): Promise<Response> {
  const body = (await readJson(request)) as { phone?: unknown } | null;
  const e164 = normalizePhoneE164(body?.phone);
  if (!e164) return json({ ok: false, error: "Please enter a valid phone number." }, 400);

  const registry = registryStub(env);
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const ipKey = await hashCaller("ip:" + ip, registrySalt(env));
  try {
    if (!(await registry.allowAttempt(ipKey))) {
      return json({ ok: false, error: "Too many requests. Please try again later." }, 429);
    }
  } catch {
    // ignore limiter failures for deletion
  }
  const callerHash = await hashCaller(e164, registrySalt(env));
  const deleted = await registry.remove(callerHash);
  // Do not reveal whether the number was registered.
  void deleted;
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Twilio
// ---------------------------------------------------------------------------

async function handleIncomingCall(request: Request, env: Env): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const params: Record<string, string> = {};
  if (form) {
    for (const [k, v] of form.entries()) if (typeof v === "string") params[k] = v;
  }

  // 1. Verify the request really came from Twilio (when an auth token is configured).
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  const requireSig = (env.REQUIRE_TWILIO_SIGNATURE ?? "true").toLowerCase() !== "false";
  if (authToken) {
    const ok = await verifyTwilioRequest(
      authToken,
      request.headers.get("X-Twilio-Signature"),
      request.url,
      params,
      env.PUBLIC_BASE_URL,
    );
    if (!ok) return new Response("Invalid Twilio signature", { status: 403 });
  } else if (requireSig) {
    console.warn("[north-pole] TWILIO_AUTH_TOKEN not set; rejecting webhook. Set the secret or REQUIRE_TWILIO_SIGNATURE=false for local testing.");
    return new Response("Twilio signature validation is not configured", { status: 403 });
  }

  const callSid = params.CallSid || crypto.randomUUID();
  const caller = params.From || params.Caller || "anonymous";

  // 2. Per-caller daily cap, keyed by a salted SHA-256 hash (no raw numbers stored).
  const cap = numEnv(env.DAILY_CALL_CAP, 10);
  if (cap > 0) {
    try {
      const callerHash = await hashCaller(caller, authToken ?? "north-pole-hotline");
      const limiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(callerHash)) as DurableObjectStub<RateLimiter>;
      const decision = await limiter.checkAndIncrement(cap, dayKey());
      if (!decision.allowed) {
        console.log(`[north-pole] daily cap reached (${decision.count}/${cap})`);
        return twimlResponse(buildSayHangupTwiml(BUSY_MESSAGE));
      }
    } catch (err) {
      // Fail open: a rate limiter hiccup should not take the hotline down.
      console.error("[north-pole] rate limiter error", err instanceof Error ? err.message : err);
    }
  }

  // 3. Opaque registration lookup key: salted hash of the normalized caller
  //    number. Only the hash goes into TwiML, never names or phone numbers.
  const streamParams: Record<string, string> = { callSid };
  const regHash = await hashPhoneForRegistry(caller, env);
  if (regHash) streamParams.callerHash = regHash;

  // 4. Connect the call to Twilio ConversationRelay (Deepgram STT + ElevenLabs v4
  //    TTS), handled by a per-call Durable Object over one WebSocket.
  const wsUrl = `${conversationRelayUrl(request.url, env.PUBLIC_BASE_URL)}?callSid=${encodeURIComponent(callSid)}`;
  return twimlResponse(
    buildConversationRelayTwiml(wsUrl, {
      voice: jingleVoice(env),
      params: streamParams,
      hints: "Santa, Jingle, Sprinkles, North Pole, Nice List, elves, reindeer",
    }),
  );
}

/** Jingle's ElevenLabs voice string (opening persona), e.g. "<id>-v4". */
export function jingleVoice(env: Env): string {
  return formatElevenLabsVoice(
    env.JINGLE_VOICE_ID?.trim() || PERSONA_DEFAULTS.jingle.defaultVoiceId,
    env.ELEVENLABS_MODEL?.trim() || "v4",
  );
}

/** Serve a synthesized North Pole sound effect as 8 kHz 16-bit PCM WAV. */
function handleAudio(request: Request, url: URL): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
  const sound = audioRouteSound(url.pathname);
  if (!sound) return new Response("Not Found", { status: 404 });
  const wav = soundToWav(sound);
  return new Response(request.method === "HEAD" ? null : wav, {
    headers: {
      "Content-Type": "audio/wav",
      "Content-Length": String(wav.byteLength),
      "Cache-Control": "public, max-age=86400",
    },
  });
}

async function handleConversationRelay(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }

  // Twilio signs the WebSocket handshake too. Reject forged connections when possible.
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  const signature = request.headers.get("X-Twilio-Signature");
  if (authToken && signature) {
    const ok = await verifyTwilioRequest(authToken, signature, request.url, {}, env.PUBLIC_BASE_URL);
    if (!ok) return new Response("Invalid Twilio signature", { status: 403 });
  }

  // Key the Durable Object by callSid (passed on the stream URL); fall back to a random UUID.
  const url = new URL(request.url);
  const callSid = url.searchParams.get("callSid")?.trim();
  const id = callSid ? env.CALL_SESSIONS.idFromName(callSid) : env.CALL_SESSIONS.newUniqueId();
  return env.CALL_SESSIONS.get(id).fetch(request);
}
