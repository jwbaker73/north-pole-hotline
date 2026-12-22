import { afterEach, describe, expect, it, vi } from "vitest";
import { addTranscript, addWish, createCallCard, recordVisit, setChildName } from "../src/call-card";
import {
  GUARDRAILS,
  PERSONA_DEFAULTS,
  SILENCE_PROMPTS,
  buildInstructions,
  formatElevenLabsVoice,
  handoffGreetingInstruction,
  openingGreetingInstruction,
} from "../src/personas";
import {
  applyStreamChunk,
  splitSseEvents,
  streamChatCompletion,
  toChatTools,
} from "../src/openai-chat";
import { TOOL_DEFINITIONS } from "../src/tools";
import {
  buildConversationRelayTwiml,
  conversationRelayUrl,
  crEndMessage,
  crPlayMessage,
  crTextMessage,
  crVoiceConfigMessage,
} from "../src/twilio";
import { SOUND_NAMES, soundToWav } from "../src/audio";
import { audioRouteSound } from "../src/audio";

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

  it("allows light ElevenLabs v4 audio tags and requires a spoken goodbye before end_call", () => {
    expect(GUARDRAILS).toContain("[laughs]");
    expect(GUARDRAILS).toMatch(/SAY a warm goodbye out loud/);
    expect(GUARDRAILS).toMatch(/one to three short sentences/);
  });

  it("tells Santa to weave the secret note into the Nice List answer", () => {
    expect(buildInstructions("santa", createCallCard())).toMatch(/Nice List answer/);
  });
});

describe("ElevenLabs voice strings", () => {
  it("appends the model suffix", () => {
    expect(formatElevenLabsVoice("uDsPstFWFBUXjIBimV7s")).toBe("uDsPstFWFBUXjIBimV7s-v4");
    expect(formatElevenLabsVoice("uDsPstFWFBUXjIBimV7s", "v4_turbo")).toBe("uDsPstFWFBUXjIBimV7s-v4_turbo");
    expect(formatElevenLabsVoice("uDsPstFWFBUXjIBimV7s", "eleven_v4")).toBe("uDsPstFWFBUXjIBimV7s-v4");
  });

  it("uses a voice string that already has a suffix as-is", () => {
    expect(formatElevenLabsVoice("uDsPstFWFBUXjIBimV7s-v4-0.35_0.8")).toBe("uDsPstFWFBUXjIBimV7s-v4-0.35_0.8");
  });

  it("has 20-character ElevenLabs IDs for all three personas", () => {
    for (const p of ["jingle", "santa", "sprinkles"] as const) {
      expect(PERSONA_DEFAULTS[p].defaultVoiceId).toMatch(/^[A-Za-z0-9]{20}$/);
    }
  });
});

describe("ConversationRelay TwiML and messages", () => {
  it("builds Connect/ConversationRelay with ElevenLabs, Deepgram and parameters, without welcomeGreeting", () => {
    const xml = buildConversationRelayTwiml("wss://np.example/conversation-relay?callSid=CA1", {
      voice: "ocZQ262SsZb9RIxcQBOj-v4",
      params: { callSid: "CA1", callerHash: "abc" },
    });
    expect(xml).toContain("<Connect><ConversationRelay ");
    expect(xml).toContain('url="wss://np.example/conversation-relay?callSid=CA1"');
    expect(xml).toContain('ttsProvider="ElevenLabs"');
    expect(xml).toContain('voice="ocZQ262SsZb9RIxcQBOj-v4"');
    expect(xml).toContain('transcriptionProvider="Deepgram"');
    expect(xml).toContain('speechModel="nova-3-general"');
    expect(xml).toContain('interruptible="true"');
    expect(xml).toContain('echoPromptFiltering="true"');
    expect(xml).toContain('applicationReconnect="true"');
    expect(xml).toContain('<Parameter name="callerHash" value="abc"/>');
    expect(xml).not.toContain("welcomeGreeting");
  });

  it("derives the wss ConversationRelay URL", () => {
    expect(conversationRelayUrl("https://np.workers.dev/incoming-call")).toBe("wss://np.workers.dev/conversation-relay");
    expect(conversationRelayUrl("http://localhost:8787/incoming-call")).toBe("ws://localhost:8787/conversation-relay");
  });

  it("builds text, play, config voice-switch and end messages", () => {
    expect(JSON.parse(crTextMessage("Ho ", false))).toEqual({ type: "text", token: "Ho ", last: false });
    expect(JSON.parse(crTextMessage("", true))).toEqual({ type: "text", token: "", last: true });
    expect(JSON.parse(crPlayMessage("https://np.example/audio/sleigh_bells.wav"))).toEqual({
      type: "play",
      source: "https://np.example/audio/sleigh_bells.wav",
      loop: 1,
      preemptible: false,
    });
    expect(JSON.parse(crVoiceConfigMessage("uDsPstFWFBUXjIBimV7s-v4"))).toEqual({
      type: "config",
      language: { code: "en-US", ttsProvider: "ElevenLabs", voice: "uDsPstFWFBUXjIBimV7s-v4" },
    });
    expect(JSON.parse(crEndMessage())).toEqual({ type: "end" });
    expect(JSON.parse(crEndMessage({ reason: "goodbye" }))).toEqual({ type: "end", handoffData: '{"reason":"goodbye"}' });
  });
});

describe("/audio/*.wav sound effects", () => {
  it("maps routes to known sounds", () => {
    expect(audioRouteSound("/audio/sleigh_bells.wav")).toBe("sleigh_bells");
    expect(audioRouteSound("/audio/page_flip")).toBe("page_flip");
    expect(audioRouteSound("/audio/nope.wav")).toBeNull();
    expect(audioRouteSound("/audio/../x.wav")).toBeNull();
  });

  it("produces a valid 8 kHz mono 16-bit PCM WAV for every sound", () => {
    for (const s of SOUND_NAMES) {
      const wav = soundToWav(s);
      const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
      const str = (o: number, n: number) => String.fromCharCode(...wav.subarray(o, o + n));
      expect(str(0, 4)).toBe("RIFF");
      expect(str(8, 4)).toBe("WAVE");
      expect(v.getUint16(20, true)).toBe(1);
      expect(v.getUint16(22, true)).toBe(1);
      expect(v.getUint32(24, true)).toBe(8000);
      expect(v.getUint16(34, true)).toBe(16);
      expect(v.getUint32(40, true)).toBe(wav.byteLength - 44);
      expect(wav.byteLength).toBeGreaterThan(44 + 8000 * 0.4 * 2);
    }
  });

  it("serves WAV bytes with a RIFF header", async () => {
    const bytes = soundToWav("magic_chime");
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe("RIFF");
  });
});

describe("OpenAI Chat Completions streaming", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("converts flat tool definitions to the nested Chat Completions shape", () => {
    const tools = toChatTools(TOOL_DEFINITIONS) as Array<{ type: string; function: { name: string } }>;
    expect(tools).toHaveLength(8);
    expect(tools.map((t) => t.function.name)).toContain("transfer_to");
    expect(tools.every((t) => t.type === "function")).toBe(true);
  });

  it("splits SSE events and accumulates text and tool calls", () => {
    const { events, rest } = splitSseEvents('data: {"a":1}\n\ndata: [DONE]\n\ndata: {"b"');
    expect(events).toEqual(['{"a":1}', "[DONE]"]);
    expect(rest).toBe('data: {"b"');
    const state = { text: "", calls: new Map(), finishReason: null, usage: null };
    expect(applyStreamChunk({ choices: [{ delta: { content: "Ho " } }] }, state)).toBe("Ho ");
    applyStreamChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "check_", arguments: "{\"a\"" } }] } }] }, state);
    applyStreamChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "nice_list", arguments: ":1}" } }] }, finish_reason: "tool_calls" }] }, state);
    expect(state.text).toBe("Ho ");
    expect(state.calls.get(0)).toEqual({ id: "c1", name: "check_nice_list", args: '{"a":1}' });
    expect(state.finishReason).toBe("tool_calls");
  });

  function sseResponse(chunks: string[]): Response {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  it("streams text deltas in order and returns tool calls", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.stream).toBe(true);
      expect(body.model).toBe("gpt-4o-mini");
      expect(body.tools[0].function.name).toBeDefined();
      return sseResponse([
        'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Let me "}}]}\n\ndata: {"choices":[{"delta":{"content":"check..."}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"check_nice_list","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12}}\n\n',
        "data: [DONE]\n\n",
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const got: string[] = [];
    const res = await streamChatCompletion({
      apiKey: "k",
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "Nice list?" }],
      tools: toChatTools(TOOL_DEFINITIONS),
      onText: (d) => got.push(d),
    });
    expect(got).toEqual(["Let me ", "check..."]);
    expect(res.text).toBe("Let me check...");
    expect(res.toolCalls).toEqual([{ id: "call_1", type: "function", function: { name: "check_nice_list", arguments: "{}" } }]);
    expect(res.usage?.promptTokens).toBe(100);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("reports HTTP errors without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad key", { status: 401 })));
    const res = await streamChatCompletion({ apiKey: "k", model: "gpt-4o-mini", messages: [], tools: [], onText: () => {} });
    expect(res.error).toMatch(/HTTP 401/);
  });

  it("resolves as aborted when the AbortController fires", async () => {
    const ac = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      }),
    );
    const p = streamChatCompletion({ apiKey: "k", model: "gpt-4o-mini", messages: [], tools: [], signal: ac.signal, onText: () => {} });
    ac.abort();
    const res = await p;
    expect(res.aborted).toBe(true);
  });
});


import { detectFallbackTransfer, shouldSpeakFallbackFarewell } from "../src/call-helpers";

describe("detectFallbackTransfer", () => {
  it("catches Jingle promising to get Santa without calling transfer_to", () => {
    expect(
      detectFallbackTransfer("jingle", "When is Santa coming on the line?", "Oh, I got carried away! Let me get Santa, click."),
    ).toEqual({ persona: "santa", reason: "spoken_handoff_fallback" });
    expect(
      detectFallbackTransfer("jingle", "Sure!", "Hang on one sparkly second, I'll pass you over to Santa!"),
    ).toEqual({ persona: "santa", reason: "spoken_handoff_fallback" });
  });

  it("catches Santa promising to get Sprinkles without calling transfer_to", () => {
    expect(
      detectFallbackTransfer("santa", "Yes please!", "Of course! Sprinkles is down in the workshop. Let me get her..."),
    ).toEqual({ persona: "sprinkles", reason: "spoken_handoff_fallback" });
  });

  it("triggers caller_request_fallback when caller explicitly asks Jingle for Santa or Sprinkles", () => {
    expect(
      detectFallbackTransfer("jingle", "When is Santa coming on the line?", "Oh, we're having so much fun!"),
    ).toEqual({ persona: "santa", reason: "caller_request_fallback" });
    expect(
      detectFallbackTransfer("jingle", "Santa", "Ooh, wonderful!"),
    ).toEqual({ persona: "santa", reason: "caller_request_fallback" });
    expect(
      detectFallbackTransfer("jingle", "I want to talk to Sprinkles", "She's super busy!"),
    ).toEqual({ persona: "sprinkles", reason: "caller_request_fallback" });
  });

  it("does not false-positive on normal Jingle questions or wish mentions", () => {
    expect(
      detectFallbackTransfer("jingle", "My name is Maya", "Hi Maya! Who would you like to talk to: Santa, or one of my elf friends down in the workshop?"),
    ).toBeNull();
    expect(
      detectFallbackTransfer("jingle", "I want a red bike from Santa", "Ooh, a red bike sounds awesome! Would you like to talk to Santa or the workshop?"),
    ).toBeNull();
  });
});

describe("shouldSpeakFallbackFarewell", () => {
  it("suppresses fallback farewell when the model already spoke a goodbye", () => {
    expect(shouldSpeakFallbackFarewell("Merry Christmas, bye bye!")).toBe(false);
    expect(shouldSpeakFallbackFarewell("   ")).toBe(true);
    expect(shouldSpeakFallbackFarewell(null)).toBe(true);
    expect(shouldSpeakFallbackFarewell(undefined)).toBe(true);
  });
});
