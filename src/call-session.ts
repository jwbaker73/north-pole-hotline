import { DurableObject } from "cloudflare:workers";
/**
 * NorthPoleCallSession: one Durable Object per phone call.
 *
 * Holds the Twilio Media Streams WebSocket for the whole call and the current
 * upstream OpenAI Realtime WebSocket. Mid-call persona changes (Jingle ->
 * Santa <-> Sprinkles) hot-swap the OpenAI socket, because Realtime locks the
 * voice once a session has produced audio.
 */
import {
  type CallCard,
  type PersonaId,
  addTranscript,
  applyRegistration,
  createCallCard,
  recordVisit,
} from "./call-card";
import type { CallerRegistry } from "./caller-registry";
import {
  type SoundName,
  base64ToBytes,
  chunkMulawBase64,
  concatBytes,
  getSoundClip,
  mulawDurationMs,
  silenceClip,
} from "./audio";
import {
  PERSONA_DEFAULTS,
  SILENCE_PROMPTS,
  handoffGreetingInstruction,
  openingGreetingInstruction,
  timeLimitInstruction,
} from "./personas";
import { executeTool, parseToolArgs } from "./tools";
import {
  type RealtimeServerEvent,
  type VadEagerness,
  buildPersonaSessionUpdate,
  connectOpenAIRealtime,
  functionCallOutput,
  inputAudioAppend,
  responseCreate,
  sendJson,
  truncateItem,
} from "./openai-realtime";
import {
  type TwilioInboundMessage,
  twilioClearMessage,
  twilioMarkMessage,
  twilioMediaMessage,
} from "./twilio";

export interface Env {
  CALL_SESSIONS: DurableObjectNamespace;
  RATE_LIMITER: DurableObjectNamespace;
  CALLER_REGISTRY: DurableObjectNamespace;
  HOTLINE_PHONE_NUMBER?: string;
  REGISTRY_SALT?: string;
  /**
   * "true" lets a test client (scripts/test-calls.ts) receive call events
   * (transcripts, tools, handoffs) as `northpole.debug` WebSocket messages.
   * Leave unset in production.
   */
  TEST_CALL_DEBUG?: string;
  OPENAI_API_KEY?: string;
  /** Optional override of the Realtime WebSocket URL (only for local mock testing). */
  OPENAI_REALTIME_URL?: string;
  TWILIO_AUTH_TOKEN?: string;
  PUBLIC_BASE_URL?: string;
  OPENAI_REALTIME_MODEL?: string;
  VOICE_JINGLE?: string;
  VOICE_SANTA?: string;
  VOICE_SPRINKLES?: string;
  SPEED_JINGLE?: string;
  SPEED_SANTA?: string;
  SPEED_SPRINKLES?: string;
  VAD_EAGERNESS?: string;
  MAX_CALL_SECONDS?: string;
  DAILY_CALL_CAP?: string;
  SILENCE_CHECKIN_SECONDS?: string;
  REQUIRE_TWILIO_SIGNATURE?: string;
}

export function numEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

interface PendingToolCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

interface Upstream {
  gen: number;
  persona: PersonaId;
  ws: WebSocket | null;
  ready: boolean;
  closed: boolean;
}

const TRANSITION_GAP_MS = 150;
const GOODBYE_BELLS_GAP_MS = 200;

export class NorthPoleCallSession extends DurableObject<Env> {
  private twilio: WebSocket | null = null;
  private streamSid: string | null = null;
  private card: CallCard = createCallCard();
  private upstream: Upstream | null = null;
  private genCounter = 0;
  /** Caller audio received before the (new) Realtime session is configured, e.g. during a handoff. */
  private callerAudioBuffer: string[] = [];
  private ended = false;
  private startedAt = 0;
  private debugEnabled = false;

  // Playback tracking (assistant audio queued in Twilio's playout buffer)
  private currentItemId: string | null = null;
  private itemStartMs = 0; // playback timeline position where current item started
  private queuedEndMs = 0; // playback timeline position where queued audio ends
  private fxUntilMs = 0; // playback timeline position where non-assistant audio (effects) ends
  private markSeq = 0;
  private markWaiters = new Map<string, () => void>();

  // Response / tool state (per upstream generation)
  private activeResponseId: string | null = null;
  private responseDone = true;
  private pendingCalls: PendingToolCall[] = [];
  private pendingTransfer: { persona: PersonaId; reason?: string; from: PersonaId } | null = null;
  private pendingEndCall = false;
  private pendingSounds: SoundName[] = [];
  private toolFollowUpNeeded = false;
  private transferInProgress = false;
  private suppressNextResponse = false;
  private goodbyeRequested = false;

  // Silence handling
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceStage = 0;
  private userSpeaking = false;

  // Timers
  private timers = new Set<ReturnType<typeof setTimeout>>();



  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // accept() (not hibernation API) keeps this object in memory for the call,
    // which we need for timers and the upstream OpenAI socket.
    server.accept();
    // A Durable Object is keyed by callSid and may be reused if the same call
    // reconnects; start fresh if a previous connection already ended.
    if (this.ended) this.resetForNewConnection();
    this.twilio = server;
    this.startedAt = Date.now();

    server.addEventListener("message", (event) => {
      void this.onTwilioMessage(event.data).catch((err) => this.log("twilio message error", err));
    });
    server.addEventListener("close", () => this.cleanup("twilio closed"));
    server.addEventListener("error", () => this.cleanup("twilio error"));

    return new Response(null, { status: 101, webSocket: client });
  }

  // -------------------------------------------------------------------------
  // Config
  // -------------------------------------------------------------------------

  private get model(): string {
    return this.env.OPENAI_REALTIME_MODEL?.trim() || "gpt-realtime-2.1";
  }

  private voiceFor(p: PersonaId): string {
    const v = { jingle: this.env.VOICE_JINGLE, santa: this.env.VOICE_SANTA, sprinkles: this.env.VOICE_SPRINKLES }[p];
    return v?.trim() || PERSONA_DEFAULTS[p].defaultVoice;
  }

  private speedFor(p: PersonaId): number {
    const v = { jingle: this.env.SPEED_JINGLE, santa: this.env.SPEED_SANTA, sprinkles: this.env.SPEED_SPRINKLES }[p];
    const n = numEnv(v, PERSONA_DEFAULTS[p].defaultSpeed);
    return Math.min(1.5, Math.max(0.25, n));
  }

  private eagerness(): VadEagerness {
    const v = this.env.VAD_EAGERNESS?.trim() as VadEagerness | undefined;
    return v && ["low", "medium", "high", "auto"].includes(v) ? v : "low";
  }

  // -------------------------------------------------------------------------
  // Twilio -> us
  // -------------------------------------------------------------------------

  private async onTwilioMessage(data: unknown): Promise<void> {
    if (typeof data !== "string") return;
    let msg: TwilioInboundMessage;
    try {
      msg = JSON.parse(data) as TwilioInboundMessage;
    } catch {
      return;
    }
    switch (msg.event) {
      case "start": {
        this.streamSid = msg.start.streamSid || msg.streamSid;
        this.debugEnabled =
          (this.env.TEST_CALL_DEBUG ?? "").toLowerCase() === "true" && msg.start.customParameters?.debug === "1";
        this.startedAt = Date.now();
        this.log(`call started persona=jingle`);
        this.scheduleMaxDuration();
        await this.loadRegistration(msg.start.customParameters?.callerHash);
        if (this.ended) break;
        await this.openUpstream("jingle");
        break;
      }
      case "media": {
        if (msg.media?.payload) {
          const up = this.upstream;
          if (up?.ready) sendJson(up.ws, inputAudioAppend(msg.media.payload));
          else this.bufferCallerAudio(msg.media.payload);
        }
        break;
      }
      case "mark": {
        const name = msg.mark?.name;
        const waiter = name ? this.markWaiters.get(name) : undefined;
        if (name && waiter) {
          this.markWaiters.delete(name);
          waiter();
        }
        break;
      }
      case "stop":
        this.cleanup("twilio stop");
        break;
      default:
        break;
    }
  }

  /**
   * Look up a parental pre-registration by the opaque caller hash passed as a
   * stream parameter, and hydrate the Call Card. Failures fall back to the
   * normal (unregistered) flow.
   */
  private resetForNewConnection(): void {
    this.ended = false;
    this.card = createCallCard();
    this.upstream = null;
    this.callerAudioBuffer = [];
    this.streamSid = null;
    this.currentItemId = null;
    this.queuedEndMs = 0;
    this.fxUntilMs = 0;
    this.itemStartMs = 0;
    this.silenceStage = 0;
    this.userSpeaking = false;
    this.goodbyeRequested = false;
    this.pendingTransfer = null;
    this.pendingEndCall = false;
    this.pendingSounds = [];
    this.transferInProgress = false;
    this.resetResponseState();
  }

  private async loadRegistration(callerHash: string | undefined): Promise<void> {
    if (!callerHash || !/^[0-9a-f]{64}$/.test(callerHash) || !this.env.CALLER_REGISTRY) return;
    try {
      const registry = this.env.CALLER_REGISTRY.get(
        this.env.CALLER_REGISTRY.idFromName("registry"),
      ) as DurableObjectStub<CallerRegistry>;
      const record = await registry.lookup(callerHash);
      if (!record) return;
      const mode = applyRegistration(this.card, record.children);
      this.debug("registration", { mode, children: record.children.map((c) => c.firstName) });
      this.log(`pre-registration found: ${mode} (${record.children.length} child/children)`);
    } catch (err) {
      this.log("registration lookup failed; continuing unregistered", err);
    }
  }

  // -------------------------------------------------------------------------
  // Upstream OpenAI Realtime
  // -------------------------------------------------------------------------

  private async openUpstream(persona: PersonaId, handoff?: { from: PersonaId; reason?: string }): Promise<void> {
    const gen = ++this.genCounter;
    const up: Upstream = { gen, persona, ws: null, ready: false, closed: false };
    this.upstream = up;
    this.resetResponseState();

    this.debug("persona", { persona, voice: this.voiceFor(persona), handoff: Boolean(handoff) });
    const apiKey = this.env.OPENAI_API_KEY;
    if (!apiKey) {
      this.log("OPENAI_API_KEY is not configured");
      this.endCall("missing api key");
      return;
    }
    let ws: WebSocket;
    try {
      ws = await connectOpenAIRealtime(apiKey, this.model, this.env.OPENAI_REALTIME_URL?.trim() || undefined);
    } catch (err) {
      this.log("failed to connect to OpenAI", err);
      this.endCall("openai connect failed");
      return;
    }
    if (this.ended || up.gen !== this.genCounter) {
      try { ws.close(1000, "superseded"); } catch { /* ignore */ }
      return;
    }
    up.ws = ws;

    ws.addEventListener("message", (event) => {
      if (up.gen !== this.genCounter || this.ended) return;
      if (typeof event.data !== "string") return;
      let ev: RealtimeServerEvent;
      try {
        ev = JSON.parse(event.data) as RealtimeServerEvent;
      } catch {
        return;
      }
      void this.onOpenAIEvent(up, ev, handoff).catch((err) => this.log("openai event error", err));
    });
    ws.addEventListener("close", () => {
      up.closed = true;
      if (up.gen === this.genCounter && !this.ended && !this.transferInProgress) {
        this.log("OpenAI socket closed unexpectedly");
        this.endCall("openai closed");
      }
    });
    ws.addEventListener("error", (e) => this.log("OpenAI socket error", e));

    sendJson(
      ws,
      buildPersonaSessionUpdate(
        persona,
        this.card,
        { model: this.model, voice: this.voiceFor(persona), speed: this.speedFor(persona), eagerness: this.eagerness() },
        handoff ? { handoff } : {},
      ),
    );
  }

  private bufferCallerAudio(payload: string): void {
    this.callerAudioBuffer.push(payload);
    // Keep at most ~10 seconds of 20 ms Twilio frames.
    if (this.callerAudioBuffer.length > 500) this.callerAudioBuffer.shift();
  }

  private flushCallerAudio(ws: WebSocket | null): void {
    const frames = this.callerAudioBuffer;
    this.callerAudioBuffer = [];
    for (const f of frames) sendJson(ws, inputAudioAppend(f));
  }

  private resetResponseState(): void {
    this.activeResponseId = null;
    this.responseDone = true;
    this.pendingCalls = [];
    this.toolFollowUpNeeded = false;
    this.suppressNextResponse = false;
  }

  private async onOpenAIEvent(up: Upstream, ev: RealtimeServerEvent, handoff?: { from: PersonaId; reason?: string }): Promise<void> {
    switch (ev.type) {
      case "session.updated": {
        if (up.ready) return;
        up.ready = true;
        this.flushCallerAudio(up.ws);
        if (handoff) {
          const visitedBefore = this.card.visitedPersonas.includes(up.persona);
          recordVisit(this.card, up.persona);
          sendJson(up.ws, responseCreate(handoffGreetingInstruction(up.persona, handoff.from, this.card, visitedBefore)));
        } else {
          recordVisit(this.card, up.persona);
          sendJson(up.ws, responseCreate(openingGreetingInstruction(this.card)));
        }
        return;
      }
      case "response.created": {
        this.activeResponseId = (ev.response as { id?: string } | undefined)?.id ?? null;
        this.responseDone = false;
        this.clearSilenceTimer();
        return;
      }
      case "response.output_audio.delta": {
        const delta = typeof ev.delta === "string" ? ev.delta : "";
        const itemId = typeof ev.item_id === "string" ? ev.item_id : null;
        if (!delta || !this.streamSid) return;
        this.sendTwilio(twilioMediaMessage(this.streamSid, delta));
        const durMs = mulawDurationMs(base64ToBytes(delta).length);
        const now = this.playbackNow();
        if (itemId && itemId !== this.currentItemId) {
          this.currentItemId = itemId;
          this.itemStartMs = Math.max(now, this.queuedEndMs, this.fxUntilMs);
          this.queuedEndMs = this.itemStartMs;
        }
        this.queuedEndMs = Math.max(this.queuedEndMs, now) + durMs;
        return;
      }
      case "response.output_audio_transcript.done": {
        if (typeof ev.transcript === "string") {
          addTranscript(this.card, up.persona, ev.transcript);
          this.debug("assistant_transcript", { persona: up.persona, text: ev.transcript });
        }
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        if (typeof ev.transcript === "string") {
          addTranscript(this.card, "caller", ev.transcript);
          this.debug("caller_transcript", { text: ev.transcript });
        }
        return;
      }
      case "input_audio_buffer.speech_started": {
        this.userSpeaking = true;
        this.silenceStage = 0;
        this.clearSilenceTimer();
        this.handleBargeIn();
        return;
      }
      case "input_audio_buffer.speech_stopped": {
        this.userSpeaking = false;
        return;
      }
      case "response.function_call_arguments.done": {
        const callId = typeof ev.call_id === "string" ? ev.call_id : "";
        const name = typeof ev.name === "string" ? ev.name : "";
        if (!callId || !name) return;
        this.pendingCalls.push({ callId, name, args: parseToolArgs(typeof ev.arguments === "string" ? ev.arguments : "") });
        return;
      }
      case "response.done": {
        this.responseDone = true;
        await this.onResponseDone();
        return;
      }
      case "error": {
        const e = ev.error as { message?: string; code?: string } | undefined;
        this.log(`OpenAI error: ${e?.code ?? ""} ${e?.message ?? ""}`);
        return;
      }
      default:
        return;
    }
  }

  private async onResponseDone(): Promise<void> {
    const up = this.upstream;
    if (!up || this.ended) return;

    const calls = this.pendingCalls;
    this.pendingCalls = [];
    for (const call of calls) {
      const result = executeTool(call.name, call.args, this.card, { dayIndex: Math.floor(Date.now() / 86400_000) });
      sendJson(up.ws, functionCallOutput(call.callId, result.output));
      switch (result.effect.kind) {
        case "transfer":
          if (!this.pendingTransfer) {
            this.pendingTransfer = { persona: result.effect.persona, reason: result.effect.reason, from: up.persona };
          }
          break;
        case "sound":
          this.pendingSounds.push(result.effect.sound);
          this.toolFollowUpNeeded = true;
          break;
        case "end_call":
          this.pendingEndCall = true;
          break;
        default:
          this.toolFollowUpNeeded = true;
      }
      this.log(`tool ${call.name} -> ${result.effect.kind}`);
      this.debug("tool", { name: call.name, args: call.args, effect: result.effect.kind, persona: up.persona });
    }

    if (this.pendingEndCall) {
      this.pendingEndCall = false;
      this.toolFollowUpNeeded = false;
      await this.finishWithGoodbye();
      return;
    }

    if (this.pendingTransfer) {
      const transfer = this.pendingTransfer;
      this.pendingTransfer = null;
      this.toolFollowUpNeeded = false;
      await this.performTransfer(transfer);
      return;
    }

    if (this.pendingSounds.length) {
      const sounds = this.pendingSounds;
      this.pendingSounds = [];
      await this.waitForPlaybackDrain();
      if (this.ended) return;
      for (const s of sounds) this.playSound(s);
    }

    if (this.toolFollowUpNeeded) {
      this.toolFollowUpNeeded = false;
      if (!this.userSpeaking) sendJson(up.ws, responseCreate());
      return;
    }

    if (this.suppressNextResponse) {
      this.suppressNextResponse = false;
      await this.finishWithGoodbye();
      return;
    }

    this.armSilenceTimer();
  }

  // -------------------------------------------------------------------------
  // Barge-in
  // -------------------------------------------------------------------------

  private handleBargeIn(): void {
    if (!this.streamSid) return;
    const now = this.playbackNow();
    const assistantPlaying = this.currentItemId !== null && this.queuedEndMs > now;
    if (!assistantPlaying && this.queuedEndMs <= now && this.fxUntilMs <= now) return;
    this.sendTwilio(twilioClearMessage(this.streamSid));
    this.debug("barge_in", { assistantPlaying });
    this.markWaiters.clear();
    if (assistantPlaying && this.currentItemId) {
      const heardMs = Math.max(0, now - this.itemStartMs);
      sendJson(this.upstream?.ws, truncateItem(this.currentItemId, heardMs));
    }
    this.currentItemId = null;
    this.queuedEndMs = now;
    this.fxUntilMs = now;
  }

  // -------------------------------------------------------------------------
  // Transfers
  // -------------------------------------------------------------------------

  private async performTransfer(transfer: { persona: PersonaId; reason?: string; from: PersonaId }): Promise<void> {
    if (this.transferInProgress || this.ended) return;
    this.transferInProgress = true;
    this.clearSilenceTimer();
    this.log(`transfer ${transfer.from} -> ${transfer.persona}`);
    this.debug("transfer", { from: transfer.from, to: transfer.persona });

    // 1. Let the current persona's handoff line finish playing.
    await this.waitForPlaybackDrain(8000);
    if (this.ended) return;

    // 2. Sleigh-bell transition.
    this.playSound("sleigh_bells");
    const bellsMs = mulawDurationMs(getSoundClip("sleigh_bells").length) + TRANSITION_GAP_MS;

    // 3. Close the old Realtime session.
    const old = this.upstream;
    this.genCounter++; // invalidate old handlers immediately
    if (old?.ws) {
      try { old.ws.close(1000, "handoff"); } catch { /* ignore */ }
    }

    // 4. Open the new persona while the bells play.
    const opening = this.openUpstream(transfer.persona, { from: transfer.from, reason: transfer.reason });
    await Promise.all([opening, this.delay(bellsMs)]);
    this.transferInProgress = false;
  }

  // -------------------------------------------------------------------------
  // Audio out to Twilio
  // -------------------------------------------------------------------------

  private playbackNow(): number {
    return Date.now() - this.startedAt;
  }

  private sendTwilio(payload: string): void {
    if (this.twilio && this.twilio.readyState === WebSocket.OPEN) {
      try { this.twilio.send(payload); } catch { /* ignore */ }
    }
  }

  private playSound(sound: SoundName): void {
    this.playClip(getSoundClip(sound));
  }

  private playClip(clip: Uint8Array): void {
    if (!this.streamSid) return;
    for (const chunk of chunkMulawBase64(clip, 100)) {
      this.sendTwilio(twilioMediaMessage(this.streamSid, chunk));
    }
    const now = this.playbackNow();
    this.fxUntilMs = Math.max(now, this.queuedEndMs, this.fxUntilMs) + mulawDurationMs(clip.length);
    this.queuedEndMs = Math.max(this.queuedEndMs, this.fxUntilMs);
  }

  /** Resolve when Twilio has finished playing everything queued (via a mark), with a time fallback. */
  private waitForPlaybackDrain(maxWaitMs = 15000): Promise<void> {
    if (!this.streamSid) return Promise.resolve();
    const name = `drain-${++this.markSeq}`;
    const remaining = Math.max(0, this.queuedEndMs - this.playbackNow());
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.markWaiters.delete(name);
        resolve();
      };
      this.markWaiters.set(name, finish);
      this.sendTwilio(twilioMarkMessage(this.streamSid!, name));
      this.setTimer(finish, Math.min(maxWaitMs, remaining + 1500));
    });
  }

  // -------------------------------------------------------------------------
  // Silence, time limit, goodbye
  // -------------------------------------------------------------------------

  private armSilenceTimer(): void {
    this.clearSilenceTimer();
    if (this.ended || this.userSpeaking || this.transferInProgress) return;
    const checkin = Math.max(3, numEnv(this.env.SILENCE_CHECKIN_SECONDS, 8)) * 1000;
    const remainingPlayback = Math.max(0, this.queuedEndMs - this.playbackNow());
    this.silenceTimer = this.setTimer(() => {
      this.silenceTimer = null;
      void this.onSilence();
    }, remainingPlayback + checkin);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer);
      this.timers.delete(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private async onSilence(): Promise<void> {
    if (this.ended || this.userSpeaking || !this.responseDone || this.transferInProgress) return;
    const stage = Math.min(this.silenceStage, SILENCE_PROMPTS.length - 1);
    this.silenceStage++;
    const prompt = SILENCE_PROMPTS[stage]!;
    if (stage === SILENCE_PROMPTS.length - 1) this.suppressNextResponse = true;
    this.log(`silence check-in stage ${stage + 1}`);
    sendJson(this.upstream?.ws, responseCreate(prompt));
    if (this.suppressNextResponse) {
      // Safety net in case the model never finishes the goodbye.
      this.setTimer(() => { if (this.suppressNextResponse) void this.finishWithGoodbye(); }, 12000);
    }
  }

  private scheduleMaxDuration(): void {
    const maxSec = Math.max(30, numEnv(this.env.MAX_CALL_SECONDS, 300));
    const warnMs = Math.max(5000, (maxSec - 20) * 1000);
    this.setTimer(() => {
      if (this.ended || this.goodbyeRequested) return;
      this.goodbyeRequested = true;
      this.suppressNextResponse = true;
      this.clearSilenceTimer();
      this.log("max call duration approaching, saying goodbye");
      sendJson(this.upstream?.ws, responseCreate(timeLimitInstruction()));
    }, warnMs);
    this.setTimer(() => this.endCall("max duration reached"), maxSec * 1000);
  }

  private async finishWithGoodbye(): Promise<void> {
    if (this.ended) return;
    this.goodbyeRequested = true;
    this.suppressNextResponse = false;
    this.clearSilenceTimer();
    await this.waitForPlaybackDrain(20000);
    if (this.ended) return;
    this.playClip(concatBytes([silenceClip(GOODBYE_BELLS_GAP_MS), getSoundClip("sleigh_bells")]));
    await this.waitForPlaybackDrain(6000);
    this.endCall("goodbye");
  }

  private endCall(reason: string): void {
    if (this.ended) return;
    this.log(`ending call: ${reason}`);
    // Closing the Media Stream WebSocket ends <Connect><Stream>; with no further
    // TwiML verbs, Twilio hangs up the call.
    try { this.twilio?.close(1000, reason); } catch { /* ignore */ }
    this.cleanup(reason);
  }

  private cleanup(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.log(`cleanup: ${reason}`);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.silenceTimer = null;
    this.markWaiters.clear();
    if (this.upstream?.ws) {
      try { this.upstream.ws.close(1000, "call ended"); } catch { /* ignore */ }
    }
    // Drop all call state (including the Call Card) from memory.
    this.card = createCallCard();
  }

  // -------------------------------------------------------------------------
  // Utils
  // -------------------------------------------------------------------------

  private setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => this.setTimer(resolve, ms));
  }

  /** Send a debug event to the test client, only when TEST_CALL_DEBUG is enabled. */
  private debug(kind: string, data: Record<string, unknown>): void {
    if (!this.debugEnabled || !this.streamSid) return;
    this.sendTwilio(JSON.stringify({ event: "northpole.debug", streamSid: this.streamSid, kind, at: Date.now(), ...data }));
  }

  private log(message: string, err?: unknown): void {
    if (err !== undefined) console.log(`[north-pole] ${message}`, err instanceof Error ? err.message : err);
    else console.log(`[north-pole] ${message}`);
  }
}
