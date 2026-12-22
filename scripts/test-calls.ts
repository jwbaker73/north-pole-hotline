#!/usr/bin/env node
/**
 * Multi-persona test-call & demo-recording harness for the North Pole Hotline.
 *
 *   npm run test:calls -- --mock --scenario all
 *   npm run test:calls -- --scenario pre-registered-santa
 *   npm run test:calls -- --url https://north-pole-hotline.<subdomain>.workers.dev --scenario demo-rehearsal
 *
 * Run with --help for all options.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CheckContext,
  type DebugEvent,
  type Scenario,
  resolveScenarios,
  validateScenarios,
} from "./lib/scenarios.ts";
import {
  TELEPHONE_RATE,
  concatBytes,
  decodeWav,
  encodeWavPcm16,
  mulawRms,
  mulawToPcm16,
  pcm16BytesToInt16,
  pcm16ToMulawFrames,
  resamplePcm16,
  silenceMulaw,
  synthMockUtterance,
} from "./lib/wav.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FRAME_BYTES = 160; // 20 ms of 8 kHz μ-law

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface Options {
  url: string;
  scenarios: Scenario[];
  mock: boolean;
  keepRegistration: boolean;
  recordCaller: boolean;
  transcribe: boolean;
  authToken?: string;
  outDir: string;
  mockPort: number;
  help: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    url: process.env.TEST_CALL_URL ?? "http://127.0.0.1:8787",
    scenarios: [],
    mock: false,
    keepRegistration: false,
    recordCaller: true,
    transcribe: false,
    outDir: path.join(ROOT, "recordings"),
    mockPort: 18797,
    help: false,
  };
  let scenarioArg: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    switch (a) {
      case "--url": opts.url = next(); break;
      case "--scenario": scenarioArg = next(); break;
      case "--mock": opts.mock = true; break;
      case "--keep-registration": opts.keepRegistration = true; break;
      case "--no-caller-audio": opts.recordCaller = false; break;
      case "--transcribe": opts.transcribe = true; break;
      case "--auth-token": opts.authToken = next(); break;
      case "--out": opts.outDir = path.resolve(next()); break;
      case "--mock-port": opts.mockPort = Number(next()); break;
      case "--help": case "-h": opts.help = true; break;
      default: throw new Error(`Unknown option: ${a}`);
    }
  }
  opts.scenarios = resolveScenarios(scenarioArg);
  opts.url = opts.url.replace(/\/+$/, "");
  return opts;
}

const HELP = `
North Pole Hotline: multi-persona test calls & demo recordings

Usage:
  npm run test:calls -- [options]

Options:
  --url <url>            Worker base URL (default http://127.0.0.1:8787)
  --scenario <name|all>  pre-registered-santa, sibling-workshop, unregistered-cold,
                         guardrails-barge-in, demo-rehearsal, all, or a comma list
  --mock                 Zero-cost mode: starts a local mock OpenAI Chat Completions server and a
                         local wrangler dev wired to it (no API spend)
  --keep-registration    Do not delete test registrations afterwards
  --no-caller-audio      Record only what the caller hears (no caller voice in the WAV)
  --transcribe           Live mode: transcribe the recording with OpenAI to verify speech
  --auth-token <token>   Twilio auth token for signing webhooks (default: TWILIO_AUTH_TOKEN
                         or .dev.vars)
  --out <dir>            Output directory (default recordings/)
  -h, --help             Show this help
`;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function loadDevVars(): Record<string, string> {
  const file = path.join(ROOT, ".dev.vars");
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return out;
}

function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  return crypto.createHmac("sha1", authToken).update(data).digest("base64");
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(300);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Caller voice
// ---------------------------------------------------------------------------

interface VoiceSource {
  label: string;
  synthesize(text: string): Promise<Uint8Array>; // 8 kHz μ-law
  charactersSent: number;
}

class MockVoice implements VoiceSource {
  label = "mock (synthesized tone)";
  charactersSent = 0;
  async synthesize(text: string): Promise<Uint8Array> {
    this.charactersSent += text.length;
    return synthMockUtterance(text);
  }
}

class OpenAIVoice implements VoiceSource {
  label: string;
  charactersSent = 0;
  private apiKey: string;
  private model: string;
  private voice: string;
  private base: string;

  constructor(apiKey: string, model: string, voice: string, base: string) {
    this.apiKey = apiKey;
    this.model = model;
    this.voice = voice;
    this.base = base;
    this.label = `OpenAI TTS (${model}, voice ${voice})`;
  }

  async synthesize(text: string): Promise<Uint8Array> {
    this.charactersSent += text.length;
    const body: Record<string, unknown> = {
      model: this.model,
      voice: this.voice,
      input: text,
      response_format: "pcm", // 24 kHz 16-bit mono PCM
    };
    if (!/^tts-1/.test(this.model)) body.instructions = "Speak like a cheerful, excited young child talking on the phone.";
    const res = await fetch(`${this.base}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`TTS failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const pcm24 = pcm16BytesToInt16(new Uint8Array(await res.arrayBuffer()));
    return pcm16ToMulawFrames(resamplePcm16(pcm24, 24000, TELEPHONE_RATE));
  }
}

class MockServerVoice extends MockVoice {
  private base: string;
  constructor(base: string) {
    super();
    this.base = base;
    this.label = "mock TTS";
  }
  override async synthesize(text: string): Promise<Uint8Array> {
    this.charactersSent += text.length;
    const res = await fetch(`${this.base}/mock/tts`, { method: "POST", body: JSON.stringify({ input: text }) });
    const pcm24 = pcm16BytesToInt16(new Uint8Array(await res.arrayBuffer()));
    return pcm16ToMulawFrames(resamplePcm16(pcm24, 24000, TELEPHONE_RATE));
  }
}

const SANTA_VOICE_PREFIX = "uDsPstFWFBUXjIBimV7s";
const SPRINKLES_VOICE_PREFIX = "eppqEXVumQ3CfdndcIBd";

// ---------------------------------------------------------------------------
// Simulated Twilio ConversationRelay
// ---------------------------------------------------------------------------

interface Segment {
  startMs: number;
  endMs: number;
}

interface RelayOutbound {
  type: string;
  token?: string;
  last?: boolean;
  source?: string;
  loop?: number;
  language?: { code?: string; ttsProvider?: string; voice?: string };
  handoffData?: string;
  event?: string;
  [k: string]: unknown;
}

/** Estimated ElevenLabs speaking rate (matches the Worker's playback estimate). */
const MS_PER_CHAR = 62;
/** How long to keep waiting after a completed reply for a follow-up (e.g. after a tool call). */
const FOLLOW_UP_GRACE_MS = 1800;

class SimulatedCall {
  ws: WebSocket;
  sessionId = "VX" + crypto.randomBytes(16).toString("hex");
  callSid: string;
  baseUrl: string;
  startedAt = 0;
  closed = false;
  endedByServer = false;
  endAtMs: number | null = null;

  /** Assistant/effects audio placed on the playout timeline. */
  playout: Array<{ startMs: number; mulaw: Uint8Array }> = [];
  playoutEndMs = 0;
  callerTrack: Array<{ startMs: number; mulaw: Uint8Array }> = [];
  assistantSegments: Segment[] = [];
  debugEvents: DebugEvent[] = [];

  /** Completed spoken replies (a reply ends with a text token with last: true). */
  replies: Array<{ text: string; voice: string; startMs: number; endMs: number; completedAtMs: number; interrupted: boolean }> = [];
  currentReplyText = "";
  currentReplyStartMs: number | null = null;
  textTokens = 0;
  lastTokenAtMs = 0;
  plays: Array<{ source: string; atMs: number }> = [];
  configs: Array<{ voice?: string; ttsProvider?: string; atMs: number }> = [];
  interruptsSent: Array<{ utteranceUntilInterrupt: string; atMs: number }> = [];
  promptsSent: Array<{ text: string; atMs: number }> = [];
  relayErrors: string[] = [];
  voice: string;
  voicesUsed: string[] = [];
  setupSent = false;

  private wavCache = new Map<string, Promise<Uint8Array | null>>();

  constructor(wsUrl: string, callSid: string, baseUrl: string, initialVoice: string) {
    this.callSid = callSid;
    this.baseUrl = baseUrl;
    this.voice = initialVoice;
    this.voicesUsed.push(initialVoice);
    this.ws = new WebSocket(wsUrl);
  }

  now(): number {
    return this.startedAt ? Date.now() - this.startedAt : 0;
  }

  async connect(customParameters: Record<string, string>, setup: Record<string, unknown> = {}): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", () => reject(new Error("WebSocket connection to /conversation-relay failed")));
    });
    this.startedAt = Date.now();
    this.ws.addEventListener("message", (e) => this.onMessage(String(e.data)));
    this.ws.addEventListener("close", () => {
      this.closed = true;
    });
    this.send({
      type: "setup",
      sessionId: this.sessionId,
      accountSid: "AC" + "0".repeat(32),
      callSid: this.callSid,
      from: setup.from ?? "+15550001111",
      to: "+15550009999",
      direction: "inbound",
      callStatus: "RINGING",
      connectionType: "initial",
      customParameters,
    });
    this.setupSent = true;
  }

  send(obj: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private toneFor(voice: string): number {
    if (voice.startsWith(SANTA_VOICE_PREFIX)) return 150;
    if (voice.startsWith(SPRINKLES_VOICE_PREFIX)) return 990;
    return 660;
  }

  private placeAudio(mulaw: Uint8Array, earliestMs = 0): { startMs: number; endMs: number } {
    const now = this.now();
    const start = Math.max(now, this.playoutEndMs, earliestMs);
    this.playout.push({ startMs: start, mulaw });
    const durMs = mulaw.length / 8;
    const last = this.assistantSegments[this.assistantSegments.length - 1];
    if (last && start - last.endMs < 400) last.endMs = start + durMs;
    else this.assistantSegments.push({ startMs: start, endMs: start + durMs });
    this.playoutEndMs = start + durMs;
    return { startMs: start, endMs: start + durMs };
  }

  private fetchWav(source: string): Promise<Uint8Array | null> {
    let p = this.wavCache.get(source);
    if (!p) {
      p = (async () => {
        try {
          // The Worker builds absolute URLs from its public base; fetch via the test base URL.
          const u = new URL(source);
          const res = await fetch(this.baseUrl + u.pathname);
          if (!res.ok) {
            this.relayErrors.push("play source " + u.pathname + " -> HTTP " + res.status);
            return null;
          }
          const wav = decodeWav(new Uint8Array(await res.arrayBuffer()));
          const pcm = resamplePcm16(wav.samples, wav.sampleRate, TELEPHONE_RATE);
          return pcm16ToMulawFrames(pcm);
        } catch (err) {
          this.relayErrors.push("play fetch failed: " + String(err));
          return null;
        }
      })();
      this.wavCache.set(source, p);
    }
    return p;
  }

  private onMessage(data: string): void {
    let msg: RelayOutbound;
    try { msg = JSON.parse(data) as RelayOutbound; } catch { return; }
    if (msg.event === "northpole.debug") {
      this.debugEvents.push(msg as unknown as DebugEvent);
      return;
    }
    switch (msg.type) {
      case "text": {
        const token = typeof msg.token === "string" ? msg.token : "";
        this.textTokens++;
        this.lastTokenAtMs = this.now();
        if (token) {
          if (this.currentReplyStartMs === null) this.currentReplyStartMs = Math.max(this.now(), this.playoutEndMs);
          this.currentReplyText += token;
          const spoken = token.replace(/\[[^\]]*\]/g, "");
          this.placeAudio(toneMulaw(this.toneFor(this.voice), Math.max(20, spoken.length * MS_PER_CHAR)));
        }
        if (msg.last === true) {
          this.replies.push({
            text: this.currentReplyText,
            voice: this.voice,
            startMs: this.currentReplyStartMs ?? this.now(),
            endMs: this.playoutEndMs,
            completedAtMs: this.now(),
            interrupted: false,
          });
          this.currentReplyText = "";
          this.currentReplyStartMs = null;
        }
        break;
      }
      case "play": {
        const source = String(msg.source ?? "");
        this.plays.push({ source, atMs: this.now() });
        void this.fetchWav(source).then((mulaw) => {
          if (mulaw) this.placeAudio(mulaw);
        });
        break;
      }
      case "config": {
        const lang = msg.language ?? {};
        this.configs.push({ voice: lang.voice, ttsProvider: lang.ttsProvider, atMs: this.now() });
        if (lang.voice) {
          this.voice = lang.voice;
          this.voicesUsed.push(lang.voice);
        }
        break;
      }
      case "language": {
        const voice = typeof msg.voice === "string" ? msg.voice : undefined;
        this.configs.push({ voice, ttsProvider: typeof msg.ttsProvider === "string" ? msg.ttsProvider : undefined, atMs: this.now() });
        if (voice) {
          this.voice = voice;
          this.voicesUsed.push(voice);
        }
        break;
      }
      case "end":
        this.endedByServer = true;
        this.endAtMs = this.now();
        // ConversationRelay ends the session and closes the WebSocket.
        setTimeout(() => { try { this.ws.close(); } catch { /* ignore */ } }, 100);
        break;
      default:
        break;
    }
  }

  isAssistantPlaying(): boolean {
    return this.playoutEndMs > this.now() + 50 || this.currentReplyText.length > 0;
  }

  /** ConversationRelay transcribed the caller's utterance and sends a final prompt. */
  speakText(text: string, mulaw: Uint8Array | null): { startMs: number; endMs: number } {
    const startMs = this.now();
    const durMs = mulaw ? mulaw.length / 8 : Math.max(800, text.length * 60);
    if (mulaw) this.callerTrack.push({ startMs, mulaw });
    const endMs = startMs + durMs;
    setTimeout(() => {
      this.promptsSent.push({ text, atMs: this.now() });
      this.send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
    }, durMs + 300);
    return { startMs, endMs: endMs + 300 };
  }

  /** Caller talks over the assistant: ConversationRelay stops TTS and reports the interrupt. */
  interrupt(text: string, mulaw: Uint8Array | null): { startMs: number; endMs: number } {
    const now = this.now();
    const heard = this.currentReplyText || this.replies[this.replies.length - 1]?.text || "";
    const cut = heard.slice(0, Math.max(1, Math.floor(heard.length / 2)));
    // Drop audio that has not played yet.
    this.playout = this.playout
      .map((p) => {
        if (p.startMs >= now) return null;
        const keepBytes = Math.floor((now - p.startMs) * 8);
        return keepBytes < p.mulaw.length ? { startMs: p.startMs, mulaw: p.mulaw.subarray(0, keepBytes) } : p;
      })
      .filter((p): p is { startMs: number; mulaw: Uint8Array } => p !== null);
    this.playoutEndMs = now;
    const last = this.assistantSegments[this.assistantSegments.length - 1];
    if (last && last.endMs > now) last.endMs = now;
    if (this.currentReplyText) {
      this.replies.push({ text: cut, voice: this.voice, startMs: this.currentReplyStartMs ?? now, endMs: now, completedAtMs: now, interrupted: true });
      this.currentReplyText = "";
      this.currentReplyStartMs = null;
    }
    this.interruptsSent.push({ utteranceUntilInterrupt: cut, atMs: now });
    this.send({ type: "interrupt", utteranceUntilInterrupt: cut, durationUntilInterruptMs: 700 });
    return this.speakText(text, mulaw);
  }

  async hangUp(): Promise<void> {
    if (!this.closed) {
      try { this.ws.close(); } catch { /* ignore */ }
      await sleep(200);
    }
  }

  /** Render the recorded call to 16-bit PCM. */
  renderPcm(includeCaller: boolean): Int16Array {
    const endMs = Math.max(this.playoutEndMs, this.now()) + 200;
    const n = Math.ceil((endMs / 1000) * TELEPHONE_RATE);
    const mix = new Float32Array(n);
    const place = (startMs: number, pcm: Int16Array) => {
      const off = Math.round((startMs / 1000) * TELEPHONE_RATE);
      for (let i = 0; i < pcm.length && off + i < n; i++) mix[off + i] = mix[off + i]! + pcm[i]!;
    };
    for (const p of this.playout) place(p.startMs, mulawToPcm16(p.mulaw));
    if (includeCaller) {
      for (const c of this.callerTrack) place(c.startMs, mulawToPcm16(c.mulaw));
    }
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(mix[i]!)));
    return out;
  }
}

function toneMulaw(freq: number, ms: number): Uint8Array {
  const n = Math.max(1, Math.round((ms / 1000) * TELEPHONE_RATE));
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / TELEPHONE_RATE;
    const env = Math.min(1, i / 80, (n - i) / 80);
    pcm[i] = Math.round(7000 * env * Math.sin(2 * Math.PI * freq * t) * (0.7 + 0.3 * Math.sin(2 * Math.PI * 5 * t)));
  }
  return pcm16ToMulawFrames(pcm);
}

// ---------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------

interface TurnLatency {
  after: string;
  latencyMs: number | null;
}

interface CheckResult {
  id: string;
  description: string;
  status: "pass" | "fail" | "skipped";
}

interface ScenarioReport {
  scenario: string;
  mode: "mock" | "live";
  url: string;
  startedAt: string;
  durationSec: number;
  callerVoice: string;
  recording: string;
  registered: boolean;
  debugEventsAvailable: boolean;
  personasObserved: string[];
  handoffs: Array<{ from?: string; to?: string; atSec: number }>;
  toolCalls: Array<{ name?: string; persona?: string; atSec: number }>;
  bargeIns: number;
  clearMessagesReceived: number;
  assistantTurns: Array<{ persona: string; text: string; atSec: number }>;
  callerTurns: Array<{ text: string; atSec: number }>;
  turnLatencies: TurnLatency[];
  checks: CheckResult[];
  passed: boolean;
  transcript?: string;
  costEstimate: Record<string, unknown>;
  notes: string[];
  relay?: Record<string, unknown>;
}

interface RunContext {
  opts: Options;
  voice: VoiceSource;
  authToken?: string;
  mockBase?: string;
}

function parseTwimlStream(xml: string): { url: string; params: Record<string, string>; voice: string } | null {
  const m = /<ConversationRelay\b([^>]*)>([\s\S]*?)<\/ConversationRelay>/.exec(xml);
  if (m) {
    const attrs = m[1]!;
    const url = /\burl="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const voice = /\bvoice="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const params: Record<string, string> = {};
    for (const p of m[2]!.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"/g)) params[p[1]!] = p[2]!;
    return { url: url.replace(/&amp;/g, "&"), params, voice };
  }
  return null;
}

function parseTwimlStreamLegacy(xml: string): { url: string; params: Record<string, string> } | null {
  const m = /<Stream url="([^"]+)"[^>]*>([\s\S]*?)<\/Stream>/.exec(xml);
  if (!m) return null;
  const params: Record<string, string> = {};
  for (const p of m[2]!.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"/g)) params[p[1]!] = p[2]!;
  return { url: m[1]!.replace(/&amp;/g, "&"), params };
}

async function registerNumber(ctx: RunContext, phone: string, scenario: Scenario): Promise<void> {
  const res = await fetch(`${ctx.opts.url}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone, children: scenario.register!.children, ttl: scenario.register!.ttl ?? "24h", consent: true }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Registration failed: HTTP ${res.status} ${JSON.stringify(body)}`);
  console.log(`  registered ${scenario.register!.children.map((c) => c.firstName).join(", ")} -> ${JSON.stringify(body)}`);
}

async function forgetNumber(ctx: RunContext, phone: string): Promise<void> {
  await fetch(`${ctx.opts.url}/api/register`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone }),
  }).catch(() => undefined);
}

async function dial(ctx: RunContext, phone: string, callSid: string): Promise<{ url: string; params: Record<string, string>; voice: string }> {
  const hookUrl = `${ctx.opts.url}/incoming-call`;
  const params = { CallSid: callSid, From: phone, To: "+15550009999", CallStatus: "ringing", Direction: "inbound" };
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (ctx.authToken) headers["X-Twilio-Signature"] = twilioSignature(ctx.authToken, hookUrl, params);
  const res = await fetch(hookUrl, { method: "POST", headers, body: new URLSearchParams(params).toString() });
  const xml = await res.text();
  if (!res.ok) throw new Error(`/incoming-call failed: HTTP ${res.status} ${xml.slice(0, 200)}`);
  const stream = parseTwimlStream(xml);
  if (!stream) throw new Error(`No <ConversationRelay> in TwiML (call rejected?): DL{xml.slice(0, 200)}`);
  if (/welcomeGreeting=/.test(xml)) throw new Error("TwiML sets welcomeGreeting; Jingle's greeting should be streamed by the Worker instead");
  return stream;
}

/**
 * Wait for a COMPLETE assistant reply after afterMs:
 *  - a spoken reply finished (text token with last: true),
 *  - its playback drained, and
 *  - nothing followed for FOLLOW_UP_GRACE_MS (no new tokens, no reply still being
 *    generated, no sound playing), so post-tool replies such as Santa's Nice List
 *    answer after check_nice_list are fully heard before the next caller line.
 * Also returns early once the server ended the session.
 */
async function waitForReply(call: SimulatedCall, afterMs: number, timeoutMs: number): Promise<{ firstAudioMs: number | null }> {
  const deadline = Date.now() + timeoutMs;
  let firstAudioMs: number | null = null;
  while (Date.now() < deadline) {
    const seg = call.assistantSegments.find((x) => x.startMs >= afterMs - 50);
    if (seg && firstAudioMs === null) firstAudioMs = seg.startMs;
    if (call.endedByServer || call.closed) {
      await sleep(300);
      break;
    }
    const completed = call.replies.filter((r) => r.completedAtMs >= afterMs - 50 && !r.interrupted);
    if (completed.length && call.currentReplyText === "" && !call.isAssistantPlaying()) {
      const lastActivity = Math.max(call.lastTokenAtMs, ...completed.map((r) => r.completedAtMs), call.playoutEndMs);
      if (call.now() - lastActivity > FOLLOW_UP_GRACE_MS) break;
    }
    await sleep(50);
  }
  return { firstAudioMs };
}

async function waitForReplyStart(call: SimulatedCall, afterMs: number, timeoutMs: number): Promise<{ firstAudioMs: number | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !call.closed) {
    const seg = call.assistantSegments.find((x) => x.startMs >= afterMs - 50);
    if (seg) return { firstAudioMs: seg.startMs };
    await sleep(30);
  }
  return { firstAudioMs: null };
}

async function runScenario(ctx: RunContext, scenario: Scenario): Promise<ScenarioReport> {
  const mode = ctx.opts.mock ? "mock" : "live";
  console.log(`\n▶ ${scenario.name} (${mode}): ${scenario.description}`);
  const notes: string[] = [];
  const phone = "+1555" + String(1000000 + crypto.randomInt(8999999)).slice(0, 7);
  const callSid = "CA" + crypto.randomBytes(16).toString("hex");
  const startedWall = new Date();
  let registered = false;

  if (ctx.mockBase) {
    await fetch(`${ctx.mockBase}/mock/new-call`, { method: "POST" });
    const lines = scenario.steps.filter((s) => s.kind === "say" || s.kind === "barge_in").map((s) => (s as { text: string }).text);
    await fetch(`${ctx.mockBase}/mock/script`, { method: "POST", body: JSON.stringify(lines) });
  }

  try {
    if (scenario.register) {
      await registerNumber(ctx, phone, scenario);
      registered = true;
    }
    const stream = await dial(ctx, phone, callSid);
    const wsBase = ctx.opts.url.replace(/^http/, "ws");
    const streamUrl = new URL(stream.url);
    const wsUrl = wsBase + streamUrl.pathname + streamUrl.search;
    const call = new SimulatedCall(wsUrl, callSid, ctx.opts.url, stream.voice);
    await call.connect({ ...stream.params, debug: "1" }, { from: phone });

    const latencies: TurnLatency[] = [];
    let lastCallerEndMs = 0;
    let pendingLatencyLabel: string | null = "greeting";
    const greetingStart = 0;

    for (const [stepIndex, step] of scenario.steps.entries()) {
      if (call.closed || call.endedByServer) {
        break;
      }
      if (step.kind === "wait_reply") {
        // If the next beat is a barge-in, stop as soon as the reply starts so the
        // caller can interrupt it mid-sentence.
        const nextIsBargeIn = scenario.steps[stepIndex + 1]?.kind === "barge_in";
        const { firstAudioMs } = nextIsBargeIn
          ? await waitForReplyStart(call, lastCallerEndMs, step.timeoutMs ?? 25000)
          : await waitForReply(call, lastCallerEndMs, step.timeoutMs ?? 25000);
        if (pendingLatencyLabel) {
          const ref = pendingLatencyLabel === "greeting" ? greetingStart : lastCallerEndMs;
          latencies.push({ after: pendingLatencyLabel + " → " + step.label, latencyMs: firstAudioMs === null ? null : Math.max(0, Math.round(firstAudioMs - ref)) });
          pendingLatencyLabel = null;
        }
        console.log(`  · ${step.label}${firstAudioMs === null ? " (no audio)" : ""}`);
      } else if (step.kind === "say") {
        const audio = await ctx.voice.synthesize(step.text);
        console.log(`  🧒 "${step.text}"`);
        const { endMs } = call.speakText(step.text, audio);
        lastCallerEndMs = endMs;
        pendingLatencyLabel = `"${step.text}"`;
        await sleep(endMs - call.now() + 100);
      } else if (step.kind === "barge_in") {
        // Wait until the assistant is speaking, then talk over it.
        // Prefer interrupting audio that is playing right now; otherwise wait briefly
        // for the next assistant utterance to begin.
        const deadline = Date.now() + 4000;
        while (!call.isAssistantPlaying() && Date.now() < deadline && !call.closed) await sleep(30);
        await sleep(step.afterMs ?? 600);
        const audio = await ctx.voice.synthesize(step.text);
        console.log(`  🧒 (interrupting) "${step.text}"`);
        const { endMs } = call.interrupt(step.text, audio);
        lastCallerEndMs = endMs;
        pendingLatencyLabel = `(barge-in) "${step.text}"`;
        await sleep(Math.max(0, endMs - call.now()) + 100);
      } else if (step.kind === "pause") {
        await sleep(step.ms);
      }
    }
    if (!call.endedByServer) await sleep(1500);
    else await sleep(400);
    const durationSec = call.now() / 1000;
    const pcm = call.renderPcm(ctx.opts.recordCaller);
    await call.hangUp();

    // Debug events (requires TEST_CALL_DEBUG=true on the Worker)
    const events = call.debugEvents;
    const debugAvailable = events.length > 0;
    const t0 = startedWall.getTime();
    void t0;
    const assistantTurns = events
      .filter((e) => e.kind === "assistant_transcript")
      .map((e) => ({ persona: String(e.persona), text: String(e.text ?? ""), atSec: 0 }));
    const callerTurns = events.filter((e) => e.kind === "caller_transcript").map((e) => ({ text: String(e.text ?? ""), atSec: 0 }));
    const handoffs = events.filter((e) => e.kind === "transfer").map((e) => ({ from: e.from, to: e.to, atSec: 0 }));
    const toolCalls = events.filter((e) => e.kind === "tool").map((e) => ({ name: e.name, persona: e.persona, atSec: 0 }));
    const personasObserved = [...new Set(events.filter((e) => e.kind === "persona").map((e) => String(e.persona)))];
    const bargeIns = events.filter((e) => e.kind === "barge_in").length;

    const checkCtx: CheckContext = {
      events,
      assistantLines: assistantTurns.map((t) => ({ persona: t.persona as "jingle", text: t.text })),
      toolCalls: toolCalls.map((t) => String(t.name)),
      transfers: handoffs.map((h) => ({ from: h.from as "jingle", to: h.to as "santa" })),
      bargeIns,
      clearReceived: call.interruptsSent.length,
    };
    const checks: CheckResult[] = scenario.checks.map((c) => ({
      id: c.id,
      description: c.description,
      status: !debugAvailable && c.id !== "barge-in-cleared-audio" ? "skipped" : c.evaluate(checkCtx) ? "pass" : "fail",
    }));
    if (!debugAvailable) {
      notes.push("No debug events received: set TEST_CALL_DEBUG=\"true\" on the Worker to enable transcript/tool/handoff checks.");
    }

    fs.mkdirSync(ctx.opts.outDir, { recursive: true });
    const base = path.join(ctx.opts.outDir, `${timestamp()}-${scenario.name}${mode === "mock" ? "-mock" : ""}`);
    fs.writeFileSync(base + ".wav", encodeWavPcm16(pcm, TELEPHONE_RATE));

    let transcript: string | undefined;
    if (ctx.opts.transcribe && !ctx.opts.mock && process.env.OPENAI_API_KEY) {
      transcript = await transcribeWav(base + ".wav", process.env.OPENAI_API_KEY);
    }

    const usage = events
      .filter((e) => e.kind === "turn_complete" && e.usage)
      .reduce(
        (acc, e) => {
          const u = e.usage as { promptTokens?: number; completionTokens?: number };
          return { promptTokens: acc.promptTokens + (u.promptTokens ?? 0), completionTokens: acc.completionTokens + (u.completionTokens ?? 0) };
        },
        { promptTokens: 0, completionTokens: 0 },
      );
    const assistantAudioSec = call.assistantSegments.reduce((n, s) => n + (s.endMs - s.startMs), 0) / 1000;
    const report: ScenarioReport = {
      scenario: scenario.name,
      mode,
      url: ctx.opts.url,
      startedAt: startedWall.toISOString(),
      durationSec: Math.round(durationSec * 10) / 10,
      callerVoice: ctx.voice.label,
      recording: path.relative(ROOT, base + ".wav"),
      registered,
      debugEventsAvailable: debugAvailable,
      personasObserved,
      handoffs,
      toolCalls,
      bargeIns,
      clearMessagesReceived: call.interruptsSent.length,
      assistantTurns,
      callerTurns,
      turnLatencies: latencies,
      checks,
      passed: checks.every((c) => c.status !== "fail") && call.textTokens > 0 && call.relayErrors.length === 0,
      transcript,
      costEstimate: estimateCost(durationSec, assistantAudioSec, ctx.voice.charactersSent, mode, usage),
      relay: {
        replies: call.replies.map((r) => ({ text: r.text, voice: r.voice, interrupted: r.interrupted, completedAtSec: Math.round(r.completedAtMs / 100) / 10 })),
        voiceSwitches: call.configs,
        plays: call.plays.map((p) => ({ source: new URL(p.source).pathname, atSec: Math.round(p.atMs / 100) / 10 })),
        interruptsSent: call.interruptsSent.length,
        endedByServer: call.endedByServer,
        endAtSec: call.endAtMs === null ? null : Math.round(call.endAtMs / 100) / 10,
        playbackEndedAtSec: Math.round(call.playoutEndMs / 100) / 10,
        errors: call.relayErrors,
      },
      notes,
    };
    fs.writeFileSync(base + ".json", JSON.stringify(report, null, 2) + "\n");
    printReport(report, base);
    return report;
  } finally {
    if (registered && !ctx.opts.keepRegistration) {
      await forgetNumber(ctx, phone);
      console.log("  cleaned up test registration");
    }
  }
}

function estimateCost(
  callSec: number,
  assistantSec: number,
  ttsChars: number,
  mode: string,
  usage: { promptTokens: number; completionTokens: number },
): Record<string, unknown> {
  if (mode === "mock") return { estimatedUsd: 0, note: "Mock mode: no OpenAI API usage." };
  // gpt-4o-mini text pricing: $0.15 / 1M input tokens, $0.60 / 1M output tokens.
  const llm = (usage.promptTokens * 0.15 + usage.completionTokens * 0.6) / 1_000_000;
  const tts = (ttsChars * 15) / 1_000_000;
  return {
    estimatedUsd: Math.round((llm + tts) * 100000) / 100000,
    assumptions:
      "Approximate OpenAI spend only: gpt-4o-mini text at $0.15/1M input and $0.60/1M output tokens (summed from the Worker's reported usage), plus test caller TTS at ~$15/1M characters. Twilio ConversationRelay (speech recognition + ElevenLabs voices) is billed by Twilio per minute and is not included.",
    llmPromptTokens: usage.promptTokens,
    llmCompletionTokens: usage.completionTokens,
    callSeconds: Math.round(callSec),
    assistantSpeechSeconds: Math.round(assistantSec),
  };
}

async function transcribeWav(file: string, apiKey: string): Promise<string | undefined> {
  try {
    const form = new FormData();
    form.append("file", new Blob([fs.readFileSync(file)], { type: "audio/wav" }), path.basename(file));
    form.append("model", "gpt-4o-mini-transcribe");
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { text?: string };
    return j.text;
  } catch {
    return undefined;
  }
}

function printReport(r: ScenarioReport, base: string): void {
  console.log(`  recording: ${path.relative(process.cwd(), base + ".wav")}`);
  if (r.personasObserved.length) console.log(`  personas: ${r.personasObserved.join(" → ")}`);
  if (r.handoffs.length) console.log(`  handoffs: ${r.handoffs.map((h) => `${h.from}→${h.to}`).join(", ")}`);
  for (const t of r.assistantTurns) console.log(`  🎙 ${t.persona}: ${t.text}`);
  const lat = r.turnLatencies.filter((l) => l.latencyMs !== null).map((l) => `${l.latencyMs}ms`);
  if (lat.length) console.log(`  reply latencies: ${lat.join(", ")}`);
  for (const c of r.checks) console.log(`  ${c.status === "pass" ? "✔" : c.status === "fail" ? "✘" : "–"} ${c.description}${c.status === "skipped" ? " (skipped)" : ""}`);
  for (const n of r.notes) console.log(`  note: ${n}`);
  console.log(`  report: ${path.relative(process.cwd(), base + ".json")}`);
}

// ---------------------------------------------------------------------------
// Process management for --mock
// ---------------------------------------------------------------------------

const children: ChildProcess[] = [];

function spawnLogged(cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv = {}): ChildProcess {
  const out = fs.openSync(logFile, "w");
  const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", out, out], env: { ...process.env, ...env }, detached: false });
  children.push(child);
  return child;
}

function killChildren(): void {
  for (const c of children) {
    try { c.kill("SIGTERM"); } catch { /* ignore */ }
  }
}

async function freePort(start: number): Promise<number> {
  const net = await import("node:net");
  for (let p = start; p < start + 50; p++) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(false));
      s.listen(p, "127.0.0.1", () => s.close(() => resolve(true)));
    });
    if (ok) return p;
  }
  throw new Error("No free port found");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    console.log(HELP);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  const scenarioErrors = validateScenarios();
  if (scenarioErrors.length) {
    console.error("Invalid scenario definitions:\n" + scenarioErrors.join("\n"));
    return 2;
  }

  const devVars = loadDevVars();
  const apiKey = process.env.OPENAI_API_KEY || devVars.OPENAI_API_KEY;
  let authToken = opts.authToken ?? process.env.TWILIO_AUTH_TOKEN ?? devVars.TWILIO_AUTH_TOKEN;
  if (authToken === "your-twilio-auth-token") authToken = undefined;

  let voice: VoiceSource;
  let mockBase: string | undefined;

  if (opts.mock) {
    const mockPort = await freePort(opts.mockPort);
    mockBase = `http://127.0.0.1:${mockPort}`;
    fs.mkdirSync(opts.outDir, { recursive: true });
    spawnLogged(process.execPath, ["scripts/mock-openai-chat.ts"], path.join(opts.outDir, "mock-openai-chat.log"), { MOCK_PORT: String(mockPort) });
    if (!(await waitForHttp(`${mockBase}/mock/health`, 10000))) throw new Error("Mock OpenAI Chat server did not start");

    const workerPort = await freePort(8790);
    const persist = path.join(ROOT, ".wrangler", "test-calls-state");
    fs.rmSync(persist, { recursive: true, force: true });
    spawnLogged(
      path.join(ROOT, "node_modules", ".bin", "wrangler"),
      [
        "dev", "--local", "--port", String(workerPort), "--inspector-port", String(workerPort + 1000),
        "--persist-to", persist,
        "--var", `OPENAI_CHAT_URL:${mockBase}/v1/chat/completions`,
        "--var", "TEST_CALL_DEBUG:true",
        "--var", "DAILY_CALL_CAP:0",
        "--var", "REQUIRE_TWILIO_SIGNATURE:false",
        "--var", "OPENAI_API_KEY:mock-key",
      ],
      path.join(opts.outDir, "wrangler-mock.log"),
    );
    opts.url = `http://127.0.0.1:${workerPort}`;
    if (!(await waitForHttp(`${opts.url}/health`, 60000))) throw new Error("wrangler dev did not start; see recordings/wrangler-mock.log");
    voice = new MockServerVoice(mockBase);
    console.log(`Mock mode: worker ${opts.url}, mock OpenAI ${mockBase}`);
  } else {
    if (!(await waitForHttp(`${opts.url}/health`, 5000))) {
      throw new Error(`Worker not reachable at ${opts.url}. Start it with "npm run dev" or pass --url https://...`);
    }
    if (!apiKey) throw new Error("OPENAI_API_KEY is required for live caller voice synthesis (or use --mock).");
    process.env.OPENAI_API_KEY = apiKey;
    voice = new OpenAIVoice(
      apiKey,
      process.env.TEST_TTS_MODEL ?? "gpt-4o-mini-tts",
      process.env.TEST_TTS_VOICE ?? "nova",
      process.env.OPENAI_TTS_BASE ?? "https://api.openai.com/v1",
    );
    console.log(`Live mode: worker ${opts.url}, caller voice ${voice.label}`);
  }

  const reports: ScenarioReport[] = [];
  for (const scenario of opts.scenarios) {
    try {
      reports.push(await runScenario({ opts, voice, authToken, mockBase }, scenario));
    } catch (err) {
      console.error(`  ✘ ${scenario.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      reports.push({ scenario: scenario.name, passed: false } as ScenarioReport);
    }
  }

  console.log("\nSummary");
  for (const r of reports) {
    const failed = (r.checks ?? []).filter((c) => c.status === "fail").length;
    const skipped = (r.checks ?? []).filter((c) => c.status === "skipped").length;
    console.log(`  ${r.passed ? "✔" : "✘"} ${r.scenario}${failed ? ` (${failed} failed)` : ""}${skipped ? ` (${skipped} skipped)` : ""}`);
  }
  return reports.every((r) => r.passed) ? 0 : 1;
}

process.on("SIGINT", () => { killChildren(); process.exit(130); });

main()
  .then((code) => { killChildren(); process.exit(code); })
  .catch((err) => { console.error(err instanceof Error ? err.message : err); killChildren(); process.exit(1); });
