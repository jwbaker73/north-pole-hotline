import { describe, expect, it } from "vitest";
import { addTranscript, addWish, createCallCard, recordVisit, setChildName } from "../src/call-card";
import {
  GUARDRAILS,
  SILENCE_PROMPTS,
  buildInstructions,
  handoffGreetingInstruction,
  openingGreetingInstruction,
} from "../src/personas";
import {
  buildPersonaSessionUpdate,
  functionCallOutput,
  responseCreate,
  truncateItem,
} from "../src/openai-realtime";

describe("persona prompts", () => {
  it("includes kid-safe guardrails in every persona", () => {
    for (const p of ["jingle", "santa", "sprinkles"] as const) {
      const text = buildInstructions(p, createCallCard());
      expect(text).toContain(GUARDRAILS);
      expect(text).toMatch(/NEVER promise a specific gift/);
      expect(text).toMatch(/NEVER ask for personal information/);
      expect(text).toMatch(/Are you real/);
    }
  });

  it("gives each persona a distinct identity", () => {
    const card = createCallCard();
    expect(buildInstructions("jingle", card)).toContain("Jingle, the switchboard elf");
    expect(buildInstructions("santa", card)).toContain("You are Santa Claus");
    expect(buildInstructions("sprinkles", card)).toContain("Sprinkles, Chief Toy-Builder");
  });

  it("Jingle keeps Jeff's Santa / workshop routing", () => {
    const text = buildInstructions("jingle", createCallCard());
    expect(text).toContain("Santa, or one of my elf friends down in the workshop");
    expect(openingGreetingInstruction()).toContain("Who am I speaking with today?");
  });

  it("includes the shared Call Card", () => {
    const card = createCallCard();
    setChildName(card, "Maya");
    addWish(card, "red bike");
    expect(buildInstructions("sprinkles", card)).toContain("red bike");
    expect(buildInstructions("sprinkles", card)).toContain("Maya");
  });

  it("handoff greeting uses the child's name and never asks who is calling", () => {
    const card = createCallCard();
    setChildName(card, "Maya");
    const santa = handoffGreetingInstruction("santa", "jingle", card, false);
    expect(santa).toContain("Maya");
    expect(santa).toContain("Never ask who is calling");
    expect(santa).toContain("Ho ho ho");
  });

  it("returning persona welcomes the child back and recalls wishes", () => {
    const card = createCallCard();
    setChildName(card, "Maya");
    addWish(card, "red bike");
    const back = handoffGreetingInstruction("santa", "sprinkles", card, true);
    expect(back).toContain("Welcome back, Maya");
    expect(back).toContain("red bike");
  });

  it("handoff instructions include the earlier transcript", () => {
    const card = createCallCard();
    addTranscript(card, "caller", "I want a red bike");
    recordVisit(card, "santa");
    const text = buildInstructions("sprinkles", card, { handoff: { from: "santa", reason: "wants an elf" } });
    expect(text).toContain("I want a red bike");
    expect(text).toContain("wants an elf");
  });

  it("silence flow ends with a warm goodbye on the third check-in", () => {
    expect(SILENCE_PROMPTS).toHaveLength(3);
    expect(SILENCE_PROMPTS[2]).toMatch(/goodbye/);
    expect(SILENCE_PROMPTS[2]).toContain("end_call");
  });
});

describe("OpenAI Realtime GA event schema", () => {
  it("builds a GA session.update with pcmu audio and semantic VAD", () => {
    const ev = buildPersonaSessionUpdate("santa", createCallCard(), { model: "gpt-realtime-2.1", voice: "cedar", speed: 0.9 }) as any;
    expect(ev.type).toBe("session.update");
    expect(ev.session.type).toBe("realtime");
    expect(ev.session.audio.input.format).toEqual({ type: "audio/pcmu" });
    expect(ev.session.audio.output.format).toEqual({ type: "audio/pcmu" });
    expect(ev.session.audio.output.voice).toBe("cedar");
    expect(ev.session.audio.input.turn_detection.type).toBe("semantic_vad");
    expect(ev.session.audio.input.turn_detection.interrupt_response).toBe(true);
    expect(ev.session.output_modalities).toEqual(["audio"]);
    expect(ev.session.tools.length).toBeGreaterThan(5);
    // No beta-era top-level fields
    expect(ev.session.voice).toBeUndefined();
    expect(ev.session.input_audio_format).toBeUndefined();
    expect(ev.session.modalities).toBeUndefined();
  });

  it("builds truncate, function output and response.create events", () => {
    expect(truncateItem("item_1", 1234.9)).toEqual({
      type: "conversation.item.truncate",
      item_id: "item_1",
      content_index: 0,
      audio_end_ms: 1234,
    });
    expect(functionCallOutput("call_1", { ok: true })).toEqual({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: '{"ok":true}' },
    });
    expect(responseCreate()).toEqual({ type: "response.create" });
    expect(responseCreate("hi")).toEqual({ type: "response.create", response: { instructions: "hi" } });
  });
});
