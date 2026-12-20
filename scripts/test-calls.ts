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
  --mock                 Zero-cost mode: starts a local mock OpenAI Realtime server and a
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

// ---------------------------------------------------------------------------
// Simulated Twilio Media Stream
// ---------------------------------------------------------------------------

interface Segment {
  startMs: number;
  endMs: number;
}

class SimulatedCall {
  ws: WebSocket;
  streamSid = "MZ" + crypto.randomBytes(16).toString("hex");
  callSid: string;
  startedAt = 0;
  closed = false;

  /** Assistant/effects audio placed on the playout timeline. */
  playout: Array<{ startMs: number; mulaw: Uint8Array }> = [];
  playoutEndMs = 0;
  /** Caller audio placed on the timeline. */
  callerTrack: Array<{ startMs: number; mulaw: Uint8Array }> = [];
  assistantSegments: Segment[] = [];
  debugEvents: DebugEvent[] = [];
  clearCount = 0;
  marks: string[] = [];
  mediaMessages = 0;

  private pump: ReturnType<typeof setInterval> | null = null;
  private outbound: Uint8Array[] = []; // queued caller frames
  private chunkSeq = 0;

  constructor(wsUrl: string, callSid: string) {
    this.callSid = callSid;
    this.ws = new WebSocket(wsUrl);
  }

  now(): number {
    return this.startedAt ? Date.now() - this.startedAt : 0;
  }

  async connect(customParameters: Record<string, string>): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", () => reject(new Error("WebSocket connection to /media-stream failed")));
    });
    this.startedAt = Date.now();
    this.ws.addEventListener("message", (e) => this.onMessage(String(e.data)));
    this.ws.addEventListener("close", () => {
      this.closed = true;
      if (this.pump) clearInterval(this.pump);
    });
    this.send({ event: "connected", protocol: "Call", version: "1.0.0" });
    this.send({
      event: "start",
      sequenceNumber: "1",
      streamSid: this.streamSid,
      start: {
        streamSid: this.streamSid,
        accountSid: "AC" + "0".repeat(32),
        callSid: this.callSid,
        tracks: ["inbound"],
        customParameters,
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      },
    });
    // Real-time inbound audio: queued caller frames, otherwise silence.
    let nextAt = Date.now();
    this.pump = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      while (nextAt <= now) {
        const frame = this.outbound.shift() ?? new Uint8Array(FRAME_BYTES).fill(0xff);
        this.sendMedia(frame);
        nextAt += 20;
      }
    }, 10);
  }

  private send(obj: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private sendMedia(frame: Uint8Array): void {
    this.chunkSeq++;
    this.send({
      event: "media",
      streamSid: this.streamSid,
      media: {
        track: "inbound",
        chunk: String(this.chunkSeq),
        timestamp: String(this.now()),
        payload: Buffer.from(frame).toString("base64"),
      },
    });
    this.callerTrack.push({ startMs: this.now(), mulaw: frame });
  }

  private onMessage(data: string): void {
    let msg: { event: string; media?: { payload: string }; mark?: { name: string }; [k: string]: unknown };
    try { msg = JSON.parse(data); } catch { return; }
    const now = this.now();
    if (msg.event === "media" && msg.media?.payload) {
      const mulaw = new Uint8Array(Buffer.from(msg.media.payload, "base64"));
      const start = Math.max(now, this.playoutEndMs);
      this.playout.push({ startMs: start, mulaw });
      const durMs = mulaw.length / 8;
      const last = this.assistantSegments[this.assistantSegments.length - 1];
      if (last && start - last.endMs < 400) last.endMs = start + durMs;
      else this.assistantSegments.push({ startMs: start, endMs: start + durMs });
      this.playoutEndMs = start + durMs;
      this.mediaMessages++;
    } else if (msg.event === "clear") {
      this.clearCount++;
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
    } else if (msg.event === "mark" && msg.mark) {
      this.marks.push(msg.mark.name);
      this.send({ event: "mark", streamSid: this.streamSid, mark: { name: msg.mark.name } });
    } else if (msg.event === "northpole.debug") {
      this.debugEvents.push(msg as unknown as DebugEvent);
    }
  }

  /** Queue a caller utterance (μ-law) plus trailing silence so end-of-speech is detected. */
  speak(mulaw: Uint8Array): { startMs: number; endMs: number } {
    const startMs = this.now() + this.outbound.length * 20;
    for (let o = 0; o < mulaw.length; o += FRAME_BYTES) {
      const f = mulaw.subarray(o, o + FRAME_BYTES);
      if (f.length === FRAME_BYTES) this.outbound.push(f);
      else this.outbound.push(concatBytes([f, new Uint8Array(FRAME_BYTES - f.length).fill(0xff)]));
    }
    const endMs = startMs + (mulaw.length / 8);
    for (let i = 0; i < 40; i++) this.outbound.push(new Uint8Array(FRAME_BYTES).fill(0xff)); // 800 ms
    return { startMs, endMs };
  }

  isAssistantPlaying(): boolean {
    return this.playoutEndMs > this.now() + 50;
  }

  async hangUp(): Promise<void> {
    if (!this.closed) {
      this.send({ event: "stop", streamSid: this.streamSid, stop: { callSid: this.callSid } });
      await sleep(200);
      try { this.ws.close(); } catch { /* ignore */ }
    }
    if (this.pump) clearInterval(this.pump);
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
      for (const c of this.callerTrack) {
        if (mulawRms(c.mulaw) > 0.005) place(c.startMs, mulawToPcm16(c.mulaw));
      }
    }
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(mix[i]!)));
    return out;
  }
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
}

interface RunContext {
  opts: Options;
  voice: VoiceSource;
  authToken?: string;
  mockBase?: string;
}

function parseTwimlStream(xml: string): { url: string; params: Record<string, string> } | null {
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

async function dial(ctx: RunContext, phone: string, callSid: string): Promise<{ url: string; params: Record<string, string> }> {
  const hookUrl = `${ctx.opts.url}/incoming-call`;
  const params = { CallSid: callSid, From: phone, To: "+15550009999", CallStatus: "ringing", Direction: "inbound" };
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (ctx.authToken) headers["X-Twilio-Signature"] = twilioSignature(ctx.authToken, hookUrl, params);
  const res = await fetch(hookUrl, { method: "POST", headers, body: new URLSearchParams(params).toString() });
  const xml = await res.text();
  if (!res.ok) throw new Error(`/incoming-call failed: HTTP ${res.status} ${xml.slice(0, 200)}`);
  const stream = parseTwimlStream(xml);
  if (!stream) throw new Error(`No <Stream> in TwiML (call rejected?): ${xml.slice(0, 200)}`);
  return stream;
}

/** Wait for the assistant to reply and finish speaking (playout drained + short quiet). */
async function waitForReply(call: SimulatedCall, afterMs: number, timeoutMs: number): Promise<{ firstAudioMs: number | null }> {
  const deadline = Date.now() + timeoutMs;
  let firstAudioMs: number | null = null;
  let sawAudio = false;
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    if (call.closed) break;
    const seg = call.assistantSegments.find((s) => s.startMs >= afterMs - 50);
    if (seg && !sawAudio) {
      sawAudio = true;
      firstAudioMs = seg.startMs;
    }
    if (sawAudio && !call.isAssistantPlaying()) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince > 1200) break;
    } else {
      quietSince = null;
    }
    // If debug says the call ended, stop early.
    await sleep(50);
  }
  return { firstAudioMs };
}

async function waitForReplyStart(call: SimulatedCall, afterMs: number, timeoutMs: number): Promise<{ firstAudioMs: number | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !call.closed) {
    const seg = call.assistantSegments.find((s) => s.startMs >= afterMs - 50);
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
    const call = new SimulatedCall(wsUrl, callSid);
    await call.connect({ ...stream.params, debug: "1" });

    const latencies: TurnLatency[] = [];
    let lastCallerEndMs = 0;
    let pendingLatencyLabel: string | null = "greeting";
    const greetingStart = 0;

    for (const [stepIndex, step] of scenario.steps.entries()) {
      if (call.closed) {
        notes.push("Call ended before all steps ran.");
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
        const { endMs } = call.speak(audio);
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
        const { endMs } = call.speak(audio);
        lastCallerEndMs = endMs;
        pendingLatencyLabel = `(barge-in) "${step.text}"`;
        await sleep(Math.max(0, endMs - call.now()) + 100);
      } else if (step.kind === "pause") {
        await sleep(step.ms);
      }
    }
    await sleep(1500);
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
      clearReceived: call.clearCount,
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
      clearMessagesReceived: call.clearCount,
      assistantTurns,
      callerTurns,
      turnLatencies: latencies,
      checks,
      passed: checks.every((c) => c.status !== "fail") && call.mediaMessages > 0,
      transcript,
      costEstimate: estimateCost(durationSec, assistantAudioSec, ctx.voice.charactersSent, mode),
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

function estimateCost(callSec: number, assistantSec: number, ttsChars: number, mode: string): Record<string, unknown> {
  if (mode === "mock") return { estimatedUsd: 0, note: "Mock mode: no OpenAI API usage." };
  // Rough estimate: Realtime audio ≈ 1 input token / 100 ms, ≈ 1 output token / 50 ms.
  const inTokens = callSec * 10;
  const outTokens = assistantSec * 20;
  const realtime = (inTokens * 32 + outTokens * 64) / 1_000_000;
  const tts = (ttsChars * 15) / 1_000_000;
  return {
    estimatedUsd: Math.round((realtime + tts) * 10000) / 10000,
    assumptions: "Approximate. gpt-realtime-2.1 audio at $32/1M input and $64/1M output tokens, assuming ~10 input tokens/s of call audio and ~20 output tokens/s of assistant speech; caller TTS at tts-1 $15/1M characters. Text tokens for instructions are not included. Check the OpenAI usage dashboard for actual spend.",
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
    spawnLogged(process.execPath, ["scripts/mock-realtime.ts"], path.join(opts.outDir, "mock-realtime.log"), { MOCK_PORT: String(mockPort) });
    if (!(await waitForHttp(`${mockBase}/mock/health`, 10000))) throw new Error("Mock Realtime server did not start");

    const workerPort = await freePort(8790);
    const persist = path.join(ROOT, ".wrangler", "test-calls-state");
    fs.rmSync(persist, { recursive: true, force: true });
    spawnLogged(
      path.join(ROOT, "node_modules", ".bin", "wrangler"),
      [
        "dev", "--local", "--port", String(workerPort), "--inspector-port", String(workerPort + 1000),
        "--persist-to", persist,
        "--var", `OPENAI_REALTIME_URL:${mockBase}/v1/realtime`,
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
