import { describe, expect, it } from "vitest";
import {
  SAMPLE_RATE,
  SOUND_NAMES,
  base64ToBytes,
  bytesToBase64,
  chunkMulawBase64,
  encodeMulaw,
  getSoundClip,
  linearToMulaw,
  mulawDurationMs,
  mulawToLinear,
  synthSleighBells,
} from "../src/audio";

describe("G.711 mu-law codec", () => {
  it("matches known reference values", () => {
    expect(linearToMulaw(0)).toBe(0xff);
    expect(linearToMulaw(32767)).toBe(0x80);
    expect(linearToMulaw(-32768)).toBe(0x00);
  });

  it("round-trips with small quantization error", () => {
    for (const s of [0, 100, -100, 1000, -1000, 8000, -8000, 20000, -20000, 32000, -32000]) {
      const back = mulawToLinear(linearToMulaw(s));
      expect(Math.abs(back - s)).toBeLessThanOrEqual(Math.max(8, Math.abs(s) * 0.07));
    }
  });

  it("base64 helpers round-trip", () => {
    const bytes = new Uint8Array(10000).map((_, i) => i % 256);
    expect([...base64ToBytes(bytesToBase64(bytes))]).toEqual([...bytes]);
  });
});

describe("synthesized sound effects", () => {
  it("produces every clip at a sensible length", () => {
    for (const name of SOUND_NAMES) {
      const clip = getSoundClip(name);
      const ms = mulawDurationMs(clip.length);
      expect(ms).toBeGreaterThan(300);
      expect(ms).toBeLessThanOrEqual(1500);
    }
  });

  it("sleigh bells transition clip is about 0.75 s", () => {
    expect(mulawDurationMs(getSoundClip("sleigh_bells").length)).toBeCloseTo(750, 0);
  });

  it("clips are audible and not clipped to silence", () => {
    for (const name of SOUND_NAMES) {
      const pcm = [...getSoundClip(name)].map(mulawToLinear);
      const peak = Math.max(...pcm.map(Math.abs));
      expect(peak).toBeGreaterThan(3000);
      expect(peak).toBeLessThanOrEqual(32767);
    }
  });

  it("starts and ends near silence to avoid clicks", () => {
    for (const name of SOUND_NAMES) {
      const clip = getSoundClip(name);
      expect(Math.abs(mulawToLinear(clip[0]!))).toBeLessThan(500);
      expect(Math.abs(mulawToLinear(clip[clip.length - 1]!))).toBeLessThan(500);
    }
  });

  it("is deterministic", () => {
    expect([...encodeMulaw(synthSleighBells())]).toEqual([...getSoundClip("sleigh_bells")]);
  });

  it("chunks into 100 ms Twilio frames", () => {
    const clip = getSoundClip("sleigh_bells");
    const chunks = chunkMulawBase64(clip, 100);
    expect(chunks.length).toBe(Math.ceil(clip.length / (SAMPLE_RATE / 10)));
    const joined = chunks.flatMap((c) => [...base64ToBytes(c)]);
    expect(joined.length).toBe(clip.length);
  });
});
