import { DurableObject } from "cloudflare:workers";
/**
 * NorthPoleCallSession: one Durable Object per phone call.
 *
 * Holds the Twilio ConversationRelay WebSocket for the whole call.
 * ConversationRelay does speech-to-text (Deepgram) and text-to-speech
 * (ElevenLabs v4); this object runs the conversation: it streams OpenAI Chat
 * Completions text tokens back to ConversationRelay, executes the 8 North Pole
 * tools against the shared Call Card, and switches the ElevenLabs voice
 * mid-call with a "config" message when the phone is passed between
 * Jingle, Santa and Sprinkles.
 */
import {
  type CallCard,
  type PersonaId,
  addTranscript,
  applyRegistration,
  createCallCard,
  personaLabel,
  recordVisit,
} from "./call-card";
import type { CallerRegistry } from "./caller-registry";
import { type SoundName, soundDurationMs } from "./audio";
import {
  PERSONA_DEFAULTS,
  SILENCE_PROMPTS,
  formatElevenLabsVoice,
  handoffGreetingInstruction,
  openingGreetingInstruction,
  timeLimitInstruction,
  buildInstructions,
} from "./personas";
import { TOOL_DEFINITIONS, executeTool, parseToolArgs } from "./tools";
import {
  type ChatMessage,
  type ChatToolCall,
  DEFAULT_OPENAI_MODEL,
  streamChatCompletion,
  toChatTools,
} from "./openai-chat";
import { stripStageDirections, isAudioTag } from "./stage-directions";
import { CALLER_GOODBYE_RE, SPOKEN_GOODBYE_RE, detectFallbackTransfer, shouldSpeakFallbackFarewell } from "./call-helpers";
import {
  type ConversationRelayInbound,
  crEndMessage,
  crPlayMessage,
  crTextMessage,
  crVoiceConfigMessage,
} from "./twilio";

export interface Env {
  CALL_SESSIONS: DurableObjectNamespace;
  RATE_LIMITER: DurableObjectNamespace;
  CALLER_REGISTRY: DurableObjectNamespace;
  HOTLINE_PHONE_NUMBER?: string;
  REGISTRY_SALT?: string;
  /**
   * "true" lets a test client (scripts/test-calls.ts) receive call events
   * (transcripts, tools, handoffs) as "northpole.debug" WebSocket messages.
   * Leave unset in production.
   */
  TEST_CALL_DEBUG?: string;
  OPENAI_API_KEY?: string;
  /** Chat Completions model (default gpt-4o-mini). */
  OPENAI_MODEL?: string;
  /** Optional override of the Chat Completions URL (only for local mock testing). */
  OPENAI_CHAT_URL?: string;
  TWILIO_AUTH_TOKEN?: string;
  PUBLIC_BASE_URL?: string;
  JINGLE_VOICE_ID?: string;
  SANTA_VOICE_ID?: string;
  SPRINKLES_VOICE_ID?: string;
  /** ElevenLabs model suffix appended to voice IDs (default "v4"; e.g. "v4_turbo"). */
  ELEVENLABS_MODEL?: string;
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

/** Estimated ElevenLabs speaking rate, used to know when queued speech has finished playing. */
const MS_PER_SPOKEN_CHAR = 62;
const PLAYBACK_TAIL_MS = 350;
const MAX_TOOL_ROUNDS = 5;
const MAX_HISTORY_MESSAGES = 40;

const DEFAULT_FAREWELLS: Record<PersonaId, string> = {
  jingle: "It was so nice talking with you! Call the North Pole again anytime. Jingle jingle, bye bye!",
  santa: "It was wonderful talking with you. Keep being kind! Merry Christmas, and sweet dreams!",
  sprinkles: "Bye bye! Thanks for visiting the workshop! Come back and see us soon!",
};

const DEFAULT_HANDOFFS: Record<PersonaId, string> = {
  jingle: "Hang on one sparkly second, I'll pass you over to Jingle!",
  santa: "Ooh, let me pass you over to Santa! Hang on one sparkly second...",
  sprinkles: "Ooh, let me pass you over to Sprinkles in the workshop! Hang on one sparkly second...",
};

interface TurnState {
  id: number;
  abort: AbortController;
  persona: PersonaId;
  /** Text streamed to ConversationRelay during this turn (current persona segment). */
  spoken: string;
  interrupted: boolean;
  /** History length before this turn's messages were added. */
  historyStart: number;
}

interface PendingPrompt {
  text: string;
  receivedAt: number;
}

const CHAT_TOOLS = toChatTools(TOOL_DEFINITIONS);

export class NorthPoleCallSession extends DurableObject<Env> {
  private twilio: WebSocket | null = null;
  private sessionId: string | null = null;
  private card: CallCard = createCallCard();
  private persona: PersonaId = "jingle";
  /** Conversation history (without the system prompt, which is rebuilt every request). */
  private history: ChatMessage[] = [];
  private ended = false;
  private setupDone = false;
  private startedAt = 0;
  private debugEnabled = false;
  private publicBase = "";

  // Turn state
  private turnSeq = 0;
  private turn: TurnState | null = null;
  private queue: Promise<void> = Promise.resolve();
  private queuedPrompts: PendingPrompt[] = [];
  private promptTimer: ReturnType<typeof setTimeout> | null = null;

  // Playback estimate (wall-clock ms when everything queued for the caller finishes)
  private playbackEndAt = 0;
  private agentSpeaking = false;
  private lastAgentSpeakingOffAt = 0;

  // Ending
  private endRequested = false;
  private endReason = "";
  private goodbyeRequested = false;

  // Silence handling
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceStage = 0;
  private callerSpeaking = false;
  /** Last time the caller started speaking or a prompt arrived. */
  private lastCallerActivityAt = 0;
  private silenceCueActive = false;

  private timers = new Set<ReturnType<typeof setTimeout>>();

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // accept() (not hibernation API) keeps this object in memory for the call,
    // which we need for timers and in-flight OpenAI streams.
    server.accept();

    const url = new URL(request.url);
    const proto = request.headers.get("X-Forwarded-Proto") ?? (url.protocol === "https:" ? "https" : "http");
    this.publicBase = (this.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "")) || proto + "://" + url.host;

    const previous = this.twilio;
    this.twilio = server;

    server.addEventListener("message", (event) => {
      if (this.twilio !== server) return;
      void this.onRelayMessage(event.data).catch((err) => this.log("conversationrelay message error", err));
    });
    server.addEventListener("close", () => {
      if (this.twilio === server) this.cleanup("conversationrelay closed");
    });
    server.addEventListener("error", () => {
      if (this.twilio === server) this.cleanup("conversationrelay error");
    });
    if (previous && previous !== server) {
      // applicationReconnect opened a new socket; the old one is gone.
      try { previous.close(1000, "reconnected"); } catch { /* ignore */ }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  // -------------------------------------------------------------------------
  // Config
  // -------------------------------------------------------------------------

  private get model(): string {
    return this.env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;
  }

  voiceFor(p: PersonaId): string {
    const v = { jingle: this.env.JINGLE_VOICE_ID, santa: this.env.SANTA_VOICE_ID, sprinkles: this.env.SPRINKLES_VOICE_ID }[p];
    return formatElevenLabsVoice(v?.trim() || PERSONA_DEFAULTS[p].defaultVoiceId, this.env.ELEVENLABS_MODEL?.trim() || "v4");
  }

  // -------------------------------------------------------------------------
  // ConversationRelay -> us
  // -------------------------------------------------------------------------

  private async onRelayMessage(data: unknown): Promise<void> {
    if (typeof data !== "string") return;
    let msg: ConversationRelayInbound;
    try {
      msg = JSON.parse(data) as ConversationRelayInbound;
    } catch {
      return;
    }
    switch (msg.type) {
      case "setup":
        await this.onSetup(msg as Extract<ConversationRelayInbound, { type: "setup" }>);
        break;
      case "prompt": {
        this.lastCallerActivityAt = Date.now();
        const m = msg as { voicePrompt?: string; last?: boolean };
        // partialPrompts is off, so prompts are final; ignore partials defensively.
        if (m.last === false) break;
        const text = (m.voicePrompt ?? "").trim();
        if (!text) break;
        this.onPrompt(text);
        break;
      }
      case "interrupt": {
        const m = msg as { utteranceUntilInterrupt?: string; durationUntilInterruptMs?: number };
        this.onInterrupt(m.utteranceUntilInterrupt ?? "", m.durationUntilInterruptMs);
        break;
      }
      case "dtmf":
        this.debug("dtmf", { digit: (msg as { digit?: string }).digit ?? "" });
        break;
      case "error":
        this.log("ConversationRelay error: " + ((msg as { description?: string }).description ?? ""));
        this.debug("relay_error", { description: (msg as { description?: string }).description ?? "" });
        break;
      case "info": {
        const m = msg as { name?: string; value?: unknown };
        if (m.name === "configUpdated") {
          this.log("ConversationRelay configUpdated");
          this.debug("config_updated", { value: m.value });
        }
        break;
      }
      case "agentSpeaking": {
        const on = (msg as { state?: string; speaking?: boolean; agentSpeaking?: string });
        const state = String(on.agentSpeaking ?? on.state ?? on.speaking ?? "");
        if (/on|true|start/i.test(state)) this.agentSpeaking = true;
        else {
          this.agentSpeaking = false;
          this.lastAgentSpeakingOffAt = Date.now();
        }
        break;
      }
      case "clientSpeaking": {
        const m = msg as { clientSpeaking?: string; state?: string };
        const state = String(m.clientSpeaking ?? m.state ?? "");
        if (/on|true|start/i.test(state)) {
          this.callerSpeaking = true;
          this.lastCallerActivityAt = Date.now();
          this.clearSilenceTimer();
        } else {
          this.callerSpeaking = false;
        }
        break;
      }
      default:
        break;
    }
  }

  private async onSetup(msg: Extract<ConversationRelayInbound, { type: "setup" }>): Promise<void> {
    this.sessionId = msg.sessionId ?? this.sessionId;
    const params = msg.customParameters ?? {};
    this.debugEnabled = (this.env.TEST_CALL_DEBUG ?? "").toLowerCase() === "true" && params.debug === "1";

    if (msg.connectionType === "reconnect" && this.setupDone && !this.ended) {
      // ConversationRelay re-established the socket after a drop and will replay
      // buffered events; keep the conversation state and do not greet again.
      this.log("ConversationRelay reconnected (attempt " + (msg.reconnectAttempt ?? "?") + ")");
      this.debug("reconnect", { attempt: msg.reconnectAttempt ?? null });
      return;
    }
    if (this.ended) this.resetForNewCall();
    this.setupDone = true;
    this.startedAt = Date.now();
    this.persona = "jingle";
    this.log("call started persona=jingle");
    this.scheduleMaxDuration();
    await this.loadRegistration(params.callerHash);
    if (this.ended) return;
    recordVisit(this.card, "jingle");
    this.debug("persona", { persona: "jingle", voice: this.voiceFor("jingle"), handoff: false });
    this.enqueue(() => this.runTurn({ cue: openingGreetingInstruction(this.card), latencyFrom: Date.now() }));
  }

  /**
   * Look up a parental pre-registration by the opaque caller hash passed as a
   * <Parameter>, and hydrate the Call Card. Failures fall back to the normal
   * (unregistered) flow.
   */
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
      this.log("pre-registration found: " + mode + " (" + record.children.length + " child/children)");
    } catch (err) {
      this.log("registration lookup failed; continuing unregistered", err);
    }
  }

  private resetForNewCall(): void {
    this.ended = false;
    this.card = createCallCard();
    this.history = [];
    this.persona = "jingle";
    this.silenceStage = 0;
    this.goodbyeRequested = false;
    this.endRequested = false;
    this.playbackEndAt = 0;
    this.queuedPrompts = [];
  }

  // -------------------------------------------------------------------------
  // Caller turns
  // -------------------------------------------------------------------------

  private onPrompt(text: string): void {
    if (this.ended || this.endRequested) return;
    this.clearSilenceTimer();
    this.silenceStage = 0;
    this.callerSpeaking = false;
    const receivedAt = Date.now();
    // If the assistant is still generating or speaking, the caller may simply be
    // continuing their thought (a pause split one sentence into two prompts).
    // Collect prompts briefly and answer them together.
    this.queuedPrompts.push({ text, receivedAt });
    if (this.promptTimer !== null) return;
    const busy = this.turn !== null || this.isPlaybackActive();
    const wait = busy ? 700 : 0;
    this.promptTimer = this.setTimer(() => {
      this.promptTimer = null;
      const prompts = this.queuedPrompts;
      this.queuedPrompts = [];
      if (!prompts.length || this.ended || this.endRequested) return;
      // The caller is talking: a silence check-in that is still being generated is stale.
      if (this.turn && this.silenceCueActive) {
        this.turn.interrupted = true;
        this.turn.abort.abort();
        if (this.turn.spoken.trim()) this.endSpokenTurn();
      }
      const combined = prompts.map((p) => p.text).join(" ");
      const at = prompts[prompts.length - 1]!.receivedAt;
      // Caller spoke over the assistant: stop generating; ConversationRelay has
      // already stopped playback (it sends "interrupt" with what was heard).
      if (this.turn) this.turn.abort.abort();
      this.enqueue(() => this.runTurn({ callerText: combined, latencyFrom: at }));
    }, wait);
  }

  private onInterrupt(heard: string, durationMs?: number): void {
    const turn = this.turn;
    this.debug("barge_in", { utteranceUntilInterrupt: heard, durationUntilInterruptMs: durationMs ?? null, persona: this.persona });
    this.playbackEndAt = Date.now();
    if (turn) {
      turn.interrupted = true;
      turn.abort.abort();
    }
    // Keep only what the child actually heard in the conversation history.
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i]!;
      if (m.role === "user") break;
      if (m.role === "assistant" && m.content) {
        const trimmed = heard.trim();
        m.content = (trimmed || m.content) + " [interrupted by the caller]";
        break;
      }
    }
    this.log("caller interrupted");
  }

  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(job).catch((err) => this.log("turn error", err));
  }

  // -------------------------------------------------------------------------
  // LLM turn + tool loop
  // -------------------------------------------------------------------------

  private buildMessages(cue?: string): ChatMessage[] {
    const handoffFrom = this.handoffFrom;
    const system = buildInstructions(this.persona, this.card, handoffFrom ? { handoff: { from: handoffFrom } } : {});
    const msgs: ChatMessage[] = [{ role: "system", content: system }, ...this.history.slice(-MAX_HISTORY_MESSAGES)];
    if (cue) msgs.push({ role: "system", content: cue });
    return msgs;
  }

  private handoffFrom: PersonaId | null = null;

  private async runTurn(input: {
    callerText?: string;
    cue?: string;
    latencyFrom: number;
    silenceCue?: boolean;
    forceEndReason?: string;
  }): Promise<void> {
    if (this.ended || this.endRequested) return;
    // A silence check-in that waited in the queue while the caller spoke is stale.
    if (input.silenceCue && (this.queuedPrompts.length || this.promptTimer !== null || this.lastCallerActivityAt > input.latencyFrom)) {
      return;
    }
    const apiKey = this.env.OPENAI_API_KEY;
    if (!apiKey) {
      this.log("OPENAI_API_KEY is not configured");
      this.endSession("missing api key");
      return;
    }
    if (input.callerText) {
      addTranscript(this.card, "caller", input.callerText);
      this.debug("caller_transcript", { text: input.callerText });
      this.history.push({ role: "user", content: input.callerText });
    }

    const turn: TurnState = {
      id: ++this.turnSeq,
      abort: new AbortController(),
      persona: this.persona,
      spoken: "",
      interrupted: false,
      historyStart: this.history.length,
    };
    this.turn = turn;
    let cue = input.cue;
    let firstTokenAt: number | null = null;
    let transfer: { persona: PersonaId; reason?: string } | null = null;
    let endCall: { farewell?: string } | null = null;
    let sounds: SoundName[] = [];
    let usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    let failed = false;
    let roundNeedsSeparator = false;

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const result = await streamChatCompletion({
        apiKey,
        model: this.model,
        baseUrl: this.env.OPENAI_CHAT_URL?.trim() || undefined,
        messages: this.buildMessages(cue),
        tools: CHAT_TOOLS,
        signal: turn.abort.signal,
        onText: (delta) => {
          if (turn.interrupted || this.ended) return;
          if (firstTokenAt === null) {
            firstTokenAt = Date.now();
            this.debug("first_token", { latencyMs: firstTokenAt - input.latencyFrom, persona: this.persona });
          }
          if (roundNeedsSeparator) {
            roundNeedsSeparator = false;
            if (turn.spoken && !/\s$/.test(turn.spoken) && !/^[\s.,!?;:]/.test(delta)) {
              this.sendText(" ");
              turn.spoken += " ";
            }
          }
          this.sendText(delta);
          turn.spoken += delta;
        },
      });
      cue = undefined;
      roundNeedsSeparator = true;
      if (result.usage) {
        usage = {
          promptTokens: usage.promptTokens + result.usage.promptTokens,
          completionTokens: usage.completionTokens + result.usage.completionTokens,
          cachedTokens: usage.cachedTokens + result.usage.cachedTokens,
        };
      }
      if (result.aborted || turn.interrupted) {
        this.turn = null;
        return;
      }
      if (result.error) {
        this.log("OpenAI error: " + result.error);
        this.debug("openai_error", { error: result.error });
        failed = true;
        break;
      }

      if (result.toolCalls.length === 0) {
        if (result.text.trim()) {
          this.history.push({ role: "assistant", content: result.text });
          addTranscript(this.card, this.persona, result.text);
          this.debug("assistant_transcript", { persona: this.persona, text: result.text });
        }
        break;
      }

      // Record the assistant tool-call message, then execute each tool.
      const calls: ChatToolCall[] = result.toolCalls;
      this.history.push({ role: "assistant", content: result.text || null, tool_calls: calls });
      if (result.text.trim()) {
        addTranscript(this.card, this.persona, result.text);
        this.debug("assistant_transcript", { persona: this.persona, text: result.text });
      }
      let needsFollowUp = false;
      for (const call of calls) {
        const args = parseToolArgs(call.function.arguments);
        const res = executeTool(call.function.name, args, this.card, { dayIndex: Math.floor(Date.now() / 86400_000) });
        this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(res.output) });
        this.log("tool " + call.function.name + " -> " + res.effect.kind);
        this.debug("tool", { name: call.function.name, args, effect: res.effect.kind, persona: this.persona });
        switch (res.effect.kind) {
          case "transfer":
            transfer ??= { persona: res.effect.persona, ...(res.effect.reason ? { reason: res.effect.reason } : {}) };
            break;
          case "sound":
            sounds.push(res.effect.sound);
            needsFollowUp = true;
            break;
          case "end_call":
            endCall = res.effect.farewell ? { farewell: res.effect.farewell } : {};
            break;
          default:
            needsFollowUp = true;
        }
      }
      if (transfer || endCall) break;
      if (!needsFollowUp || round === MAX_TOOL_ROUNDS) break;
      // Loop: the model now speaks the post-tool reply (e.g. the Nice List answer).
    }

    if (turn.interrupted || this.ended) {
      this.turn = null;
      return;
    }

    if (failed && !turn.spoken.trim()) {
      const oops = "Oh jingle bells, my book got stuck for a second! Could you say that one more time?";
      this.sendText(oops);
      turn.spoken += oops;
    }

    // Safety net 1: the call is ending (max duration or final silence check-in)
    // and the persona spoke a goodbye without calling end_call. Pass the live
    // turn so finishWithGoodbye does NOT speak a second fallback farewell.
    if (!endCall && input.forceEndReason) {
      endCall = {};
    }

    // Safety net 2: the child said goodbye and the persona said goodbye, but
    // the model forgot to call end_call. End cleanly after the spoken goodbye.
    if (!endCall && !transfer && input.callerText && CALLER_GOODBYE_RE.test(input.callerText) && SPOKEN_GOODBYE_RE.test(turn.spoken)) {
      this.log("caller and persona said goodbye without end_call; ending after goodbye");
      this.debug("goodbye_fallback", { persona: this.persona });
      endCall = {};
    }

    // Safety net 3: the persona verbally promised a handoff (e.g. "Let me get
    // Santa, click.") or the caller explicitly asked Jingle for Santa/Sprinkles
    // without the model calling transfer_to. Perform the real voice switch.
    if (!endCall && !transfer) {
      const fallbackTransfer = detectFallbackTransfer(this.persona, input.callerText, turn.spoken);
      if (fallbackTransfer) {
        this.log("transfer fallback triggered (" + fallbackTransfer.reason + ") -> " + fallbackTransfer.persona);
        this.debug("transfer_fallback", { from: this.persona, to: fallbackTransfer.persona, reason: fallbackTransfer.reason });
        transfer = fallbackTransfer;
      }
    }

    if (endCall) {
      await this.finishWithGoodbye(turn, endCall.farewell, input.forceEndReason ?? "end_call");
      this.turn = null;
      return;
    }

    if (transfer) {
      await this.performTransfer(turn, transfer, input.latencyFrom);
      this.turn = null;
      return;
    }

    // Sound effects play after the spoken reply.
    this.endSpokenTurn();
    if (sounds.length) {
      for (const s of sounds) this.playSound(s);
      sounds = [];
    }
    this.debug("turn_complete", { persona: this.persona, spoken: turn.spoken, usage });
    this.turn = null;

    this.armSilenceTimer();
  }

  // -------------------------------------------------------------------------
  // Output to ConversationRelay
  // -------------------------------------------------------------------------

  private sendRelay(payload: string): void {
    if (this.twilio && this.twilio.readyState === WebSocket.OPEN) {
      try { this.twilio.send(payload); } catch { /* ignore */ }
    }
  }

  private spokenChars(text: string): number {
    return text.replace(/\[[^\]]*\]/g, "").length;
  }

  private sendText(token: string): void {
    if (!token) return;
    const stripped = stripStageDirections(token, this.bracketCarry);
    this.bracketCarry = stripped.carry;
    token = stripped.text;
    if (!token) return;
    this.sendRelay(crTextMessage(token, false));
    const now = Date.now();
    this.playbackEndAt = Math.max(this.playbackEndAt, now) + this.spokenChars(token) * MS_PER_SPOKEN_CHAR;
  }

  /** Close the current spoken reply with the final empty token (last: true). */
  private endSpokenTurn(): void {
    if (this.bracketCarry.text) {
      // Never leave a dangling "[" unspoken-but-buffered across turns.
      const rest = this.bracketCarry.text;
      this.bracketCarry = { text: "" };
      if (!/^\[[^\]]*$/.test(rest) || isAudioTag(rest.slice(1))) this.sendRelay(crTextMessage(rest, false));
    }
    this.sendRelay(crTextMessage("", true));
    this.playbackEndAt += PLAYBACK_TAIL_MS;
  }

  private audioUrl(sound: SoundName): string {
    return this.publicBase + "/audio/" + sound + ".wav";
  }

  private playSound(sound: SoundName, opts: { interruptible?: boolean } = {}): void {
    this.sendRelay(crPlayMessage(this.audioUrl(sound), { loop: 1, preemptible: false, ...opts }));
    const now = Date.now();
    this.playbackEndAt = Math.max(this.playbackEndAt, now) + soundDurationMs(sound) + 150;
    this.debug("play", { sound, source: this.audioUrl(sound) });
  }

  private isPlaybackActive(): boolean {
    return this.agentSpeaking || this.playbackEndAt > Date.now();
  }

  /** Wait until queued speech/sounds should have finished playing. */
  private async waitForPlayback(extraMs = 0, maxMs = 30000): Promise<void> {
    const until = Math.min(this.playbackEndAt + extraMs, Date.now() + maxMs);
    const ms = until - Date.now();
    if (ms > 0) await this.delay(ms);
  }

  // -------------------------------------------------------------------------
  // Transfers: finish handoff line -> sleigh bells -> config voice switch -> new greeting
  // -------------------------------------------------------------------------

  private async performTransfer(
    turn: TurnState,
    transfer: { persona: PersonaId; reason?: string },
    latencyFrom: number,
  ): Promise<void> {
    const from = this.persona;
    const to = transfer.persona;
    this.clearSilenceTimer();
    if (!turn.spoken.trim()) {
      const line = DEFAULT_HANDOFFS[to];
      this.sendText(line);
      turn.spoken += line;
      this.history.push({ role: "assistant", content: line });
      addTranscript(this.card, from, line);
      this.debug("assistant_transcript", { persona: from, text: line });
    }
    // 1. Finish the current persona's handoff line.
    this.endSpokenTurn();
    this.debug("turn_complete", { persona: from, spoken: turn.spoken, handoff: true });
    this.log("transfer " + from + " -> " + to);
    this.debug("transfer", { from, to });

    // 2. Sleigh-bell transition (played after the handoff line finishes).
    this.playSound("sleigh_bells", { interruptible: false });

    // 3. Switch the ElevenLabs voice for everything sent after this message.
    const voice = this.voiceFor(to);
    this.sendRelay(crVoiceConfigMessage(voice));
    this.debug("voice_switch", { from, to, ttsProvider: "ElevenLabs", voice });

    // 4. New persona, same shared Call Card.
    const visitedBefore = this.card.visitedPersonas.includes(to);
    this.persona = to;
    recordVisit(this.card, to);
    this.handoffFrom = from;
    this.debug("persona", { persona: to, voice, handoff: true });

    const next: TurnState = {
      id: ++this.turnSeq,
      abort: new AbortController(),
      persona: to,
      spoken: "",
      interrupted: false,
      historyStart: this.history.length,
    };
    this.turn = next;
    let cue: string | undefined = handoffGreetingInstruction(to, from, this.card, visitedBefore);
    let firstTokenAt: number | null = null;
    for (let round = 0; round <= 2; round++) {
      const result = await streamChatCompletion({
        apiKey: this.env.OPENAI_API_KEY!,
        model: this.model,
        baseUrl: this.env.OPENAI_CHAT_URL?.trim() || undefined,
        messages: this.buildMessages(cue),
        tools: CHAT_TOOLS,
        signal: next.abort.signal,
        onText: (delta) => {
          if (next.interrupted || this.ended) return;
          if (firstTokenAt === null) {
            firstTokenAt = Date.now();
            this.debug("first_token", { latencyMs: firstTokenAt - latencyFrom, persona: to, handoff: true });
          }
          this.sendText(delta);
          next.spoken += delta;
        },
      });
      cue = undefined;
      if (result.aborted || next.interrupted || this.ended) return;
      if (result.toolCalls.length === 0) {
        if (result.text.trim()) {
          this.history.push({ role: "assistant", content: result.text });
          addTranscript(this.card, to, result.text);
          this.debug("assistant_transcript", { persona: to, text: result.text });
        }
        break;
      }
      // The new persona should greet, not act; record tool calls so history stays valid.
      this.history.push({ role: "assistant", content: result.text || null, tool_calls: result.toolCalls });
      if (result.text.trim()) {
        addTranscript(this.card, to, result.text);
        this.debug("assistant_transcript", { persona: to, text: result.text });
      }
      for (const c of result.toolCalls) {
        const res = executeTool(c.function.name, parseToolArgs(c.function.arguments), this.card, {
          dayIndex: Math.floor(Date.now() / 86400_000),
        });
        this.history.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(res.output) });
        this.debug("tool", { name: c.function.name, args: parseToolArgs(c.function.arguments), effect: res.effect.kind, persona: to });
      }
      if (result.text.trim()) break;
    }
    if (!next.spoken.trim() && !next.interrupted) {
      const name = this.card.childName ? ", " + this.card.childName : "";
      const fallback =
        to === "santa"
          ? "Ho ho ho! Hello" + name + "! What's on your mind today?"
          : to === "sprinkles"
            ? "Hi" + name + "! It's Sprinkles from the workshop! What should we build today?"
            : "Hi" + name + "! It's Jingle at the switchboard again! What can I do for you?";
      this.sendText(fallback);
      next.spoken += fallback;
      this.history.push({ role: "assistant", content: fallback });
      this.debug("assistant_transcript", { persona: to, text: fallback });
    }
    this.endSpokenTurn();
    this.debug("turn_complete", { persona: to, spoken: next.spoken, handoffGreeting: true });
    this.armSilenceTimer();
  }

  // -------------------------------------------------------------------------
  // Silence, time limit, goodbye
  // -------------------------------------------------------------------------

  private armSilenceTimer(): void {
    this.clearSilenceTimer();
    if (this.ended || this.endRequested || this.callerSpeaking) return;
    const checkin = Math.max(3, numEnv(this.env.SILENCE_CHECKIN_SECONDS, 12)) * 1000;
    const remaining = Math.max(0, this.playbackEndAt - Date.now());
    this.silenceTimer = this.setTimer(() => {
      this.silenceTimer = null;
      void this.onSilence();
    }, remaining + checkin);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer);
      this.timers.delete(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private async onSilence(): Promise<void> {
    if (this.ended || this.endRequested || this.callerSpeaking || this.turn || this.queuedPrompts.length) return;
    if (this.promptTimer !== null) return;
    const sinceCaller = Date.now() - this.lastCallerActivityAt;
    if (this.lastCallerActivityAt && sinceCaller < 3000) {
      this.armSilenceTimer();
      return;
    }
    const stage = Math.min(this.silenceStage, SILENCE_PROMPTS.length - 1);
    this.silenceStage++;
    const prompt = SILENCE_PROMPTS[stage]!;
    const isFinalSilence = stage === SILENCE_PROMPTS.length - 1;
    this.log("silence check-in stage " + (stage + 1));
    this.silenceCueActive = true;
    this.enqueue(async () => {
      try {
        await this.runTurn({
          cue: prompt,
          latencyFrom: Date.now(),
          silenceCue: true,
          ...(isFinalSilence ? { forceEndReason: "silence_goodbye" } : {}),
        });
      } finally {
        this.silenceCueActive = false;
      }
    });
  }

  private scheduleMaxDuration(): void {
    const maxSec = Math.max(30, numEnv(this.env.MAX_CALL_SECONDS, 300));
    const warnMs = Math.max(5000, (maxSec - 20) * 1000);
    this.setTimer(() => {
      if (this.ended || this.endRequested || this.goodbyeRequested) return;
      this.goodbyeRequested = true;
      this.clearSilenceTimer();
      this.log("max call duration approaching, saying goodbye");
      if (this.turn) this.turn.abort.abort();
      this.enqueue(() => this.runTurn({ cue: timeLimitInstruction(), latencyFrom: Date.now(), forceEndReason: "max_duration" }));
    }, warnMs);
    this.setTimer(() => {
      if (this.ended) return;
      void this.forceEnd("max duration reached");
    }, maxSec * 1000);
  }

  /**
   * Make sure a warm goodbye has been spoken and finished (last: true), play the
   * goodbye sleigh bells, and only then end the ConversationRelay session.
   */
  private async finishWithGoodbye(turn: TurnState | null, farewell: string | undefined, reason: string): Promise<void> {
    if (this.ended || this.endRequested) return;
    this.endRequested = true;
    this.goodbyeRequested = true;
    this.clearSilenceTimer();

    if (shouldSpeakFallbackFarewell(turn?.spoken)) {
      const text = farewell?.trim() || DEFAULT_FAREWELLS[this.persona];
      this.sendText(text);
      if (turn) turn.spoken += text;
      this.history.push({ role: "assistant", content: text });
      addTranscript(this.card, this.persona, text);
      this.debug("assistant_transcript", { persona: this.persona, text, farewell: true });
    }
    this.endSpokenTurn();
    this.debug("turn_complete", { persona: this.persona, spoken: turn?.spoken ?? "", goodbye: true });

    // Wait for the goodbye to finish playing before hanging up.
    await this.waitForPlayback(400, 30000);
    if (this.ended) return;
    this.playSound("sleigh_bells");
    await this.waitForPlayback(300, 8000);
    this.endSession(reason);
  }

  private async forceEnd(reason: string): Promise<void> {
    if (this.ended) return;
    if (this.turn) this.turn.abort.abort();
    this.endSession(reason);
  }

  private endSession(reason: string): void {
    if (this.ended) return;
    this.endRequested = true;
    this.endReason = reason;
    this.log("ending call: " + reason);
    // { type: "end" } ends the ConversationRelay session and returns control to
    // Twilio; with no further TwiML after <Connect>, the call hangs up.
    this.sendRelay(crEndMessage({ reason }));
    this.debug("end", { reason });
    this.setTimer(() => {
      try { this.twilio?.close(1000, reason); } catch { /* ignore */ }
      this.cleanup(reason);
    }, 5000);
    this.ended = true;
  }

  private cleanup(reason: string): void {
    if (this.cleaned) return;
    this.cleaned = true;
    this.ended = true;
    this.log("cleanup: " + reason);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.silenceTimer = null;
    this.promptTimer = null;
    this.turn?.abort.abort();
    this.turn = null;
    // Drop all call state (including the Call Card and history) from memory.
    this.card = createCallCard();
    this.history = [];
  }

  private cleaned = false;
  /** Unclosed "[" fragment held back until the closing bracket arrives. */
  private bracketCarry = { text: "" };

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
    if (!this.debugEnabled) return;
    this.sendRelay(JSON.stringify({ event: "northpole.debug", sessionId: this.sessionId, kind, at: Date.now(), ...data }));
  }

  private log(message: string, err?: unknown): void {
    if (err !== undefined) console.log("[north-pole] " + message, err instanceof Error ? err.message : err);
    else console.log("[north-pole] " + message);
  }
}

export { personaLabel };

export { detectFallbackTransfer };
