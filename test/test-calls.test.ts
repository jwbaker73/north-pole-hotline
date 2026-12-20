import { describe, expect, it } from "vitest";
import {
  TELEPHONE_RATE,
  decodeWav,
  encodeWavPcm16,
  mulawToPcm16,
  parseWavHeader,
  pcm16ToMulawFrames,
  resamplePcm16,
  synthMockUtterance,
} from "../scripts/lib/wav.ts";
import { SCENARIOS, SCENARIO_NAMES, resolveScenarios, validateScenarios } from "../scripts/lib/scenarios.ts";

describe("WAV encoding", () => {
  it("writes a valid 8 kHz mono 16-bit PCM header", () => {
    const samples = new Int16Array([0, 1000, -1000, 32767, -32768]);
    const wav = encodeWavPcm16(samples, TELEPHONE_RATE);
    const info = parseWavHeader(wav);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe("WAVE");
    expect(info.format).toBe(1);
    expect(info.channels).toBe(1);
    expect(info.sampleRate).toBe(8000);
    expect(info.bitsPerSample).toBe(16);
    expect(info.dataBytes).toBe(samples.length * 2);
    expect(wav.length).toBe(44 + samples.length * 2);
  });

  it("round-trips samples through decodeWav", () => {
    const samples = Int16Array.from({ length: 1600 }, (_, i) => Math.round(Math.sin(i / 10) * 12000));
    const decoded = decodeWav(encodeWavPcm16(samples, 8000));
    expect(decoded.sampleRate).toBe(8000);
    expect(Array.from(decoded.samples)).toEqual(Array.from(samples));
  });

  it("decodes μ-law to PCM and re-encodes close to the original", () => {
    const pcm = Int16Array.from({ length: 800 }, (_, i) => Math.round(Math.sin(i / 7) * 9000));
    const mulaw = pcm16ToMulawFrames(pcm);
    expect(mulaw.length % 160).toBe(0);
    const back = mulawToPcm16(mulaw);
    for (let i = 0; i < pcm.length; i++) {
      expect(Math.abs(back[i]! - pcm[i]!)).toBeLessThan(Math.max(300, Math.abs(pcm[i]!) * 0.1));
    }
  });

  it("resamples 24 kHz PCM down to 8 kHz at one third the length", () => {
    const src = new Int16Array(2400);
    const out = resamplePcm16(src, 24000, 8000);
    expect(out.length).toBe(800);
  });

  it("produces framed, audible mock caller audio", () => {
    const audio = synthMockUtterance("Hello Santa!");
    expect(audio.length).toBeGreaterThan(0);
    expect(audio.length % 160).toBe(0);
    const pcm = mulawToPcm16(audio);
    expect(Math.max(...Array.from(pcm).map(Math.abs))).toBeGreaterThan(500);
  });
});

describe("scenario configuration", () => {
  it("ships the five required scenarios", () => {
    expect(SCENARIO_NAMES).toEqual([
      "pre-registered-santa",
      "sibling-workshop",
      "unregistered-cold",
      "guardrails-barge-in",
      "demo-rehearsal",
    ]);
  });

  it("validates all built-in scenarios", () => {
    expect(validateScenarios()).toEqual([]);
  });

  it("resolves names, comma lists and 'all'", () => {
    expect(resolveScenarios(undefined).length).toBeGreaterThan(0);
    expect(resolveScenarios("all")).toHaveLength(SCENARIOS.length);
    expect(resolveScenarios("sibling-workshop").map((s) => s.name)).toEqual(["sibling-workshop"]);
    expect(resolveScenarios("demo-rehearsal,unregistered-cold").map((s) => s.name)).toEqual([
      "demo-rehearsal",
      "unregistered-cold",
    ]);
    expect(() => resolveScenarios("nope")).toThrow();
  });

  it("reports broken scenario definitions", () => {
    const broken = [{ ...SCENARIOS[0]!, steps: [], checks: [] }];
    const errors = validateScenarios(broken);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("registers Maya with the golden retriever note in pre-registered-santa", () => {
    const s = SCENARIOS.find((x) => x.name === "pre-registered-santa")!;
    expect(s.register?.children).toEqual([{ firstName: "Maya", secretNote: "has a golden retriever named Biscuit" }]);
  });
});
