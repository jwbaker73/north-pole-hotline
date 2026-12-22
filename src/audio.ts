/**
 * Original, procedurally synthesized 8 kHz G.711 μ-law sound effects.
 *
 * Every clip is generated from math (oscillators, envelopes, filtered noise),
 * so the project ships no third-party or copyrighted audio assets.
 */

export const SAMPLE_RATE = 8000;
/** μ-law byte that decodes to (near) silence. */
export const MULAW_SILENCE = 0xff;

export type SoundName = "sleigh_bells" | "magic_chime" | "workshop_boing" | "page_flip";
export const SOUND_NAMES: readonly SoundName[] = ["sleigh_bells", "magic_chime", "workshop_boing", "page_flip"];

export function isSoundName(value: unknown): value is SoundName {
  return typeof value === "string" && (SOUND_NAMES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// G.711 μ-law codec
// ---------------------------------------------------------------------------

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

/** Encode one 16-bit linear PCM sample as a G.711 μ-law byte. */
export function linearToMulaw(sample: number): number {
  let pcm = Math.max(-32768, Math.min(32767, Math.round(sample)));
  let sign = 0;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  if (pcm > MULAW_CLIP) pcm = MULAW_CLIP;
  pcm += MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {
    // find segment
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** Decode one G.711 μ-law byte to a 16-bit linear PCM sample. */
export function mulawToLinear(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign ? -sample : sample;
}

/** Encode float samples in [-1, 1] as μ-law bytes, with a soft limiter. */
export function encodeMulaw(samples: Float32Array, gain = 0.8): Uint8Array {
  const out = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.tanh((samples[i] ?? 0) * gain * 1.2) / Math.tanh(1.2);
    out[i] = linearToMulaw(x * 32767);
  }
  return out;
}

/** Duration of a μ-law clip in milliseconds (1 byte = 1 sample at 8 kHz). */
export function mulawDurationMs(bytes: number): number {
  return (bytes / SAMPLE_RATE) * 1000;
}

// ---------------------------------------------------------------------------
// Synthesis helpers
// ---------------------------------------------------------------------------

/** Deterministic PRNG so every generated clip is identical across runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seconds(duration: number): Float32Array {
  return new Float32Array(Math.round(duration * SAMPLE_RATE));
}

/** Short fade in/out to avoid clicks at clip edges. */
function fadeEdges(buf: Float32Array, fadeMs = 8): void {
  const n = Math.min(Math.round((fadeMs / 1000) * SAMPLE_RATE), Math.floor(buf.length / 2));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    buf[i] = (buf[i] ?? 0) * g;
    buf[buf.length - 1 - i] = (buf[buf.length - 1 - i] ?? 0) * g;
  }
}

/** One struck bell: inharmonic partials with independent exponential decays. */
function addBell(buf: Float32Array, startSec: number, freq: number, amp: number, decay: number): void {
  const start = Math.round(startSec * SAMPLE_RATE);
  const partials: Array<[ratio: number, level: number, decayScale: number]> = [
    [1, 1, 1],
    [2.0, 0.45, 1.4],
    [2.76, 0.3, 1.9],
    [5.4, 0.12, 3.2],
  ];
  for (let i = start; i < buf.length; i++) {
    const t = (i - start) / SAMPLE_RATE;
    let v = 0;
    for (const [ratio, level, decayScale] of partials) {
      const f = freq * ratio;
      if (f >= SAMPLE_RATE / 2) continue;
      v += level * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * decay * decayScale);
    }
    const attack = Math.min(1, t / 0.003);
    buf[i] = (buf[i] ?? 0) + amp * attack * v;
  }
}

// ---------------------------------------------------------------------------
// Clips
// ---------------------------------------------------------------------------

/** Jingling sleigh bells, ~0.75 s. Used for the greeting and every handoff. */
export function synthSleighBells(durationSec = 0.75): Float32Array {
  const buf = seconds(durationSec);
  const rand = mulberry32(0x5e16);
  const shakeEvery = 0.075;
  for (let t = 0; t < durationSec - 0.1; t += shakeEvery) {
    const shakeGain = 0.55 + 0.45 * Math.sin((Math.PI * t) / durationSec);
    for (let b = 0; b < 3; b++) {
      const freq = 1750 + rand() * 1500;
      const offset = t + rand() * 0.03;
      addBell(buf, offset, freq, shakeGain * (0.25 + rand() * 0.25), 16 + rand() * 8);
    }
  }
  fadeEdges(buf);
  return buf;
}

/** Sparkly ascending chime ("ta-da"), ~0.9 s. */
export function synthMagicChime(durationSec = 0.9): Float32Array {
  const buf = seconds(durationSec);
  const notes = [1318.5, 1568.0, 2093.0, 2637.0]; // E6 G6 C7 E7
  notes.forEach((f, i) => addBell(buf, i * 0.09, f, 0.5, 5));
  addBell(buf, 0.36, 3136.0, 0.25, 6);
  fadeEdges(buf);
  return buf;
}

/** Cartoon spring "boing" with vibrato, ~0.6 s. */
export function synthWorkshopBoing(durationSec = 0.6): Float32Array {
  const buf = seconds(durationSec);
  let phase = 0;
  for (let i = 0; i < buf.length; i++) {
    const t = i / SAMPLE_RATE;
    const freq = 170 + 330 * Math.exp(-t * 7) + 45 * Math.sin(2 * Math.PI * 14 * t) * Math.exp(-t * 3);
    phase += (2 * Math.PI * freq) / SAMPLE_RATE;
    const env = Math.min(1, t / 0.005) * Math.exp(-t * 4.5);
    buf[i] = env * (Math.sin(phase) + 0.25 * Math.sin(2 * phase));
  }
  fadeEdges(buf);
  return buf;
}

/** Two soft paper "fwip" swishes, ~0.55 s. */
export function synthPageFlip(durationSec = 0.55): Float32Array {
  const buf = seconds(durationSec);
  const rand = mulberry32(0x9a9e);
  const swishes: Array<[start: number, length: number, amp: number]> = [
    [0.0, 0.2, 0.9],
    [0.26, 0.24, 0.7],
  ];
  for (const [start, length, amp] of swishes) {
    const s0 = Math.round(start * SAMPLE_RATE);
    const n = Math.round(length * SAMPLE_RATE);
    let lp = 0;
    let prevLp = 0;
    for (let i = 0; i < n && s0 + i < buf.length; i++) {
      const x = i / n;
      const white = rand() * 2 - 1;
      // One-pole low-pass whose cutoff sweeps up during the swish.
      const alpha = 0.15 + 0.5 * x;
      lp += alpha * (white - lp);
      const highPassed = lp - prevLp * 0.6; // thin out the rumble
      prevLp = lp;
      const env = Math.sin(Math.PI * x) ** 1.5;
      const idx = s0 + i;
      buf[idx] = (buf[idx] ?? 0) + amp * env * highPassed * 2.2;
    }
  }
  fadeEdges(buf);
  return buf;
}

const SYNTHS: Record<SoundName, () => Float32Array> = {
  sleigh_bells: () => synthSleighBells(),
  magic_chime: () => synthMagicChime(),
  workshop_boing: () => synthWorkshopBoing(),
  page_flip: () => synthPageFlip(),
};

const clipCache = new Map<SoundName, Uint8Array>();

/** Get a μ-law encoded clip (cached per isolate). */
export function getSoundClip(name: SoundName): Uint8Array {
  let clip = clipCache.get(name);
  if (!clip) {
    clip = encodeMulaw(SYNTHS[name]());
    clipCache.set(name, clip);
  }
  return clip;
}

/** A clip of μ-law silence. */
export function silenceClip(durationMs: number): Uint8Array {
  return new Uint8Array(Math.round((durationMs / 1000) * SAMPLE_RATE)).fill(MULAW_SILENCE);
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base64 helpers (Workers-safe, chunked to avoid argument limits)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Split μ-law audio into base64 payloads of `frameMs` each (Twilio media messages). */
export function chunkMulawBase64(bytes: Uint8Array, frameMs = 100): string[] {
  const frame = Math.max(1, Math.round((frameMs / 1000) * SAMPLE_RATE));
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += frame) {
    chunks.push(bytesToBase64(bytes.subarray(i, Math.min(bytes.length, i + frame))));
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// WAV output for ConversationRelay "play" messages
// ---------------------------------------------------------------------------

/**
 * Wrap the synthesized clip in a standard 16-bit PCM WAV container (8 kHz mono),
 * which Twilio ConversationRelay can fetch and play via { type: "play" }.
 */
export function soundToWav(name: SoundName): Uint8Array {
  const mulaw = getSoundClip(name);
  const dataLen = mulaw.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataLen, true);
  for (let i = 0; i < mulaw.length; i++) view.setInt16(44 + i * 2, mulawToLinear(mulaw[i]!), true);
  return new Uint8Array(buf);
}

/** Duration of a sound effect in milliseconds. */
export function soundDurationMs(name: SoundName): number {
  return mulawDurationMs(getSoundClip(name).length);
}

/** Parse "/audio/<name>.wav" (or without extension) into a known sound name. */
export function audioRouteSound(pathname: string): SoundName | null {
  const m = /^\/audio\/([a-z_]+)(?:\.wav)?$/.exec(pathname);
  return m && isSoundName(m[1]) ? (m[1] as SoundName) : null;
}
