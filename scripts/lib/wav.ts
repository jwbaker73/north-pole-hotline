/**
 * Audio helpers for the test-call harness: WAV encoding, resampling,
 * μ-law framing and simple voice-activity measurement.
 */
import { linearToMulaw, mulawToLinear } from "../../src/audio.ts";

export const TELEPHONE_RATE = 8000;

/** Encode 16-bit mono PCM samples as a RIFF/WAVE file. */
export function encodeWavPcm16(samples: Int16Array, sampleRate = TELEPHONE_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i]!, true);
  return new Uint8Array(buf);
}

export interface WavInfo {
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataBytes: number;
}

/** Parse a WAV header (used by tests and validation). */
export function parseWavHeader(bytes: Uint8Array): WavInfo {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (o: number) => String.fromCharCode(bytes[o]!, bytes[o + 1]!, bytes[o + 2]!, bytes[o + 3]!);
  if (bytes.length < 44 || str(0) !== "RIFF" || str(8) !== "WAVE") throw new Error("Not a WAV file");
  return {
    format: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bitsPerSample: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
  };
}

/** Decode G.711 μ-law bytes to 16-bit linear PCM. */
export function mulawToPcm16(mulaw: Uint8Array): Int16Array {
  const out = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i++) out[i] = mulawToLinear(mulaw[i]!);
  return out;
}

/** Decode little-endian 16-bit PCM bytes. */
export function pcm16BytesToInt16(bytes: Uint8Array): Int16Array {
  const n = Math.floor(bytes.length / 2);
  const out = new Int16Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** Parse a WAV file (e.g. TTS "wav" output) into mono PCM samples. */
export function decodeWav(bytes: Uint8Array): { samples: Int16Array; sampleRate: number } {
  const info = parseWavHeader(bytes);
  if (info.format !== 1 || info.bitsPerSample !== 16) throw new Error("Only 16-bit PCM WAV is supported");
  // Find the data chunk (it may not be at offset 36).
  let offset = 12;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const size = view.getUint32(offset + 4, true);
    if (id === "data") {
      const end = Math.min(bytes.length, offset + 8 + (size || bytes.length));
      let samples = pcm16BytesToInt16(bytes.subarray(offset + 8, end));
      if (info.channels === 2) {
        const mono = new Int16Array(Math.floor(samples.length / 2));
        for (let i = 0; i < mono.length; i++) mono[i] = Math.round(((samples[i * 2] ?? 0) + (samples[i * 2 + 1] ?? 0)) / 2);
        samples = mono;
      }
      return { samples, sampleRate: info.sampleRate };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("WAV data chunk not found");
}

/** Resample PCM with linear interpolation. */
export function resamplePcm16(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const n = Math.floor(samples.length / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = Math.round((samples[i0] ?? 0) * (1 - frac) + (samples[i1] ?? 0) * frac);
  }
  return out;
}

/** Encode PCM to μ-law and pad to a whole number of 20 ms frames (160 bytes). */
export function pcm16ToMulawFrames(samples: Int16Array): Uint8Array {
  const padded = Math.ceil(samples.length / 160) * 160;
  const out = new Uint8Array(padded).fill(0xff);
  for (let i = 0; i < samples.length; i++) out[i] = linearToMulaw(samples[i]!);
  return out;
}

export function silenceMulaw(durationMs: number): Uint8Array {
  return new Uint8Array(Math.round((durationMs / 1000) * TELEPHONE_RATE)).fill(0xff);
}

/** Root-mean-square level of μ-law audio, normalized to 0..1. */
export function mulawRms(mulaw: Uint8Array): number {
  if (mulaw.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < mulaw.length; i++) {
    const s = mulawToLinear(mulaw[i]!) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / mulaw.length);
}

/** Concatenate byte arrays. */
export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * A deterministic, speech-like caller utterance for --mock mode: a voiced
 * buzz with syllable-rate amplitude modulation. Loud enough for the mock
 * server's energy-based voice detection.
 */
export function synthMockUtterance(text: string): Uint8Array {
  const durationSec = Math.min(6, Math.max(0.8, text.length * 0.06));
  const n = Math.round(durationSec * TELEPHONE_RATE);
  const pcm = new Int16Array(n);
  const f0 = 220 + (text.length % 5) * 15;
  for (let i = 0; i < n; i++) {
    const t = i / TELEPHONE_RATE;
    const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    const v = Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(2 * Math.PI * f0 * 2 * t) + 0.2 * Math.sin(2 * Math.PI * f0 * 3 * t);
    pcm[i] = Math.round(9000 * syllable * v);
  }
  return pcm16ToMulawFrames(pcm);
}
