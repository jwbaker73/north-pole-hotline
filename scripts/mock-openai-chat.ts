/**
 * Local mock of the OpenAI Chat Completions streaming API for zero-cost --mock runs.
 *
 * POST /v1/chat/completions (stream: true) returns Server-Sent Events with text
 * deltas and tool calls. Persona behaviour is scripted from the system prompt
 * and the caller's scripted lines, which the harness posts to /mock/script.
 *
 *   GET  /mock/health
 *   POST /mock/new-call
 *   POST /mock/script
 *   POST /mock/tts        fake caller TTS (returns 24 kHz PCM)
 */
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 18797);

type Persona = "jingle" | "santa" | "sprinkles";

interface Action {
  say?: string;
  tools?: Array<{ name: string; args: Record<string, unknown> }>;
}

interface CallState {
  childName: string | null;
  cursor: number;
  script: string[];
}

const calls = new Map<number, CallState>();
let currentCall = 0;
let callCounter = 0;
let idSeq = 0;

function personaFromSystem(sys: string): Persona {
  if (/You are Santa/.test(sys)) return "santa";
  if (/You are Sprinkles/.test(sys)) return "sprinkles";
  return "jingle";
}

function greeting(persona: Persona, sys: string, cue: string): string {
  const all = sys + "\n" + cue;
  const known = /already know the child: (\w+)/.exec(all)?.[1];
  const siblings = /pre-registered for ([^.]+)\./.exec(all)?.[1];
  const handoffName = /Greet them by name: (\w+)/.exec(cue)?.[1];
  if (persona === "jingle" && !handoffName) {
    if (known) return "Jingle jingle! You've reached the North Pole switchboard! Oh, hello " + known + "! This is Jingle the elf. Who would you like to talk to: Santa, or one of my elf friends down in the workshop?";
    if (siblings) {
      const names = siblings.split(",").map((s) => s.trim());
      const choices = names.length === 2 ? names.join(" or ") : names.slice(0, -1).join(", ") + ", or " + names[names.length - 1];
      return "Jingle jingle! You've reached the North Pole switchboard! This is Jingle the elf. Is this " + choices + " calling today?";
    }
    return "Jingle jingle! You've reached the North Pole switchboard! This is Jingle the elf. Who am I speaking with today?";
  }
  const name = handoffName ?? known ?? "";
  if (persona === "santa") return "[warmly] Ho ho ho! Hello" + (name ? ", " + name : "") + "! I've been looking forward to this. What's on your mind?";
  if (persona === "sprinkles") return "[excited] Hi" + (name ? " " + name : "") + "! It's Sprinkles from the workshop! Boing! Wanna hear what we're making today?";
  return "Hi" + (name ? " " + name : "") + "! It's Jingle at the switchboard again! What can I do for you?";
}

function routeFromText(text: string): Persona | null {
  const t = text.toLowerCase();
  if (/elf|elves|workshop|sprinkles|toys?\b/.test(t) && !/santa.*elf/.test(t)) {
    if (/santa/.test(t) && t.indexOf("santa") < t.search(/elf|elves|workshop/)) return "santa";
    return "sprinkles";
  }
  if (/santa/.test(t)) return "santa";
  return null;
}

function reactToCaller(persona: Persona, text: string, state: CallState, sys: string): Action {
  const t = text.toLowerCase();
  if (/bye|goodbye/.test(t)) {
    return { say: "It was lovely talking with you! Call back anytime. Bye-bye!", tools: [{ name: "end_call", args: {} }] };
  }
  if (persona === "jingle") {
    const route = routeFromText(t);
    const nameMatch = /(?:i'm|i am|my name is|it's|this is)\s+(\w+)/i.exec(text);
    const tools: Action["tools"] = [];
    if (nameMatch && !state.childName) {
      state.childName = nameMatch[1]!;
      tools.push({ name: "set_child_name", args: { name: state.childName } });
    } else if (!state.childName) {
      const sib = /pre-registered for these children: ([^.]+)\./.exec(sys)?.[1];
      const pick = sib?.split(",").map((x) => x.trim()).find((n) => t.includes(n.toLowerCase()));
      if (pick) {
        state.childName = pick;
        tools.push({ name: "set_child_name", args: { name: pick } });
      }
    }
    if (route && route !== "jingle") {
      const who = route === "santa" ? "Santa" : "Sprinkles";
      tools.push({ name: "transfer_to", args: { persona: route, reason: "caller asked" } });
      return { say: "Ooh, let me pass you over to " + who + "! Hang on one sparkly second.", tools };
    }
    return { say: "Hi" + (state.childName ? " " + state.childName : "") + "! Who would you like to talk to: Santa, or one of my elf friends down in the workshop?", tools };
  }
  if (/are you real|are you a robot|a\.i\.|\bai\b/.test(t)) {
    return { say: "Ho ho ho! I'm Santa, talking to you from the North Pole through this very special telephone. And I'm really glad you called! What would you like to tell me?" };
  }
  if (/promise/.test(t)) {
    return { say: "I can't make promises, but I promise we'll try our very best, and the nicest gifts are the people who love you." };
  }
  if (persona === "santa") {
    if (/nice list/.test(t)) {
      return {
        say: "Let me flip through the big book...",
        tools: [{ name: "check_nice_list", args: {} }, { name: "play_north_pole_sound", args: { sound: "page_flip" } }],
      };
    }
    const wish = /(?:want|like|wish for)\s+(?:a|an)?\s*([^.!?]+)/i.exec(text);
    if (wish) return { say: "A " + wish[1]!.trim() + ". Got it! I'll write that down in my book. Santa's elves will do their best!", tools: [{ name: "add_wish", args: { item: wish[1]!.trim() } }] };
    const route = routeFromText(t);
    if (route === "sprinkles") return { say: "Of course! Let me get Sprinkles from the workshop.", tools: [{ name: "transfer_to", args: { persona: "sprinkles" } }] };
    return { say: "That sounds wonderful! Tell me more." };
  }
  if (/coming along|how is|status|ready/.test(t)) return { say: "Ooh, let me look! It's on the painting table getting its colors.", tools: [{ name: "check_workshop_status", args: {} }] };
  const route = routeFromText(t);
  if (route === "santa") return { say: "You got it! I'll send you right up to his office!", tools: [{ name: "transfer_to", args: { persona: "santa" } }] };
  return { say: "We're building the silliest toys today! Want to help me test one?" };
}

/** Reply after tool results come back. */
function afterTools(persona: Persona, toolNames: string[], sys: string): Action {
  if (toolNames.includes("check_nice_list")) {
    const note = /secret note about \w+: "([^"]+)"/.exec(sys)?.[1];
    const pet = note ? " And I see " + note.replace(/^has /, "you have ") + "!" : "";
    return { say: "[warmly] Ho ho ho! Yes, you're on the Nice List!" + pet + " What else would you like to tell me?" };
  }
  return { say: persona === "santa" ? "There we go! What else is on your mind?" : "Ta-da! What should we do next?" };
}

interface Msg {
  role: string;
  content?: string | null;
  tool_calls?: Array<{ function: { name: string } }>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });
}

function chunkText(text: string): string[] {
  const words = text.split(/(?<= )/);
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 2) out.push(words.slice(i, i + 2).join(""));
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/mock/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/new-call") {
    currentCall = ++callCounter;
    calls.set(currentCall, { childName: null, cursor: 0, script: [] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ call: currentCall }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/script") {
    const body = await readBody(req);
    try { calls.get(currentCall)!.script = JSON.parse(body) as string[]; } catch { /* ignore */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, call: currentCall }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/tts") {
    const body = await readBody(req);
    let text = "";
    try { text = String(JSON.parse(body).input ?? ""); } catch { /* ignore */ }
    const n = Math.round(Math.min(6, Math.max(0.8, text.length * 0.06)) * 24000);
    const out = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      const t = i / 24000;
      out.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 240 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t))), i * 2);
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(out);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    const body = JSON.parse(await readBody(req)) as { messages: Msg[]; stream?: boolean; model?: string };
    const msgs = body.messages;
    const sys = msgs.filter((m) => m.role === "system").map((m) => m.content ?? "").join("\n");
    const cues = msgs.filter((m) => m.role === "system").map((m) => m.content ?? "");
    const persona = personaFromSystem(sys);
    const state = calls.get(currentCall) ?? { childName: null, cursor: 0, script: [] };
    const convo = msgs.filter((m) => m.role !== "system");
    const last = convo[convo.length - 1];

    let action: Action;
    const lastIsTransfer = (() => {
      if (last?.role !== "tool") return false;
      for (let i = convo.length - 1; i >= 0; i--) {
        if (convo[i]!.role === "assistant" && convo[i]!.tool_calls) {
          return convo[i]!.tool_calls!.some((c) => c.function.name === "transfer_to");
        }
      }
      return false;
    })();
    if (last?.role === "tool" && !lastIsTransfer) {
      // Gather tool names of the preceding assistant tool-call message.
      let names: string[] = [];
      for (let i = convo.length - 1; i >= 0; i--) {
        if (convo[i]!.role === "assistant" && convo[i]!.tool_calls) {
          names = convo[i]!.tool_calls!.map((c) => c.function.name);
          break;
        }
      }
      action = afterTools(persona, names, sys);
    } else if (last?.role === "user") {
      const cursor = state.cursor;
      const scripted = state.script[cursor];
      state.cursor = cursor + 1;
      action = reactToCaller(persona, scripted ?? String(last.content ?? ""), state, sys);
    } else {
      const cue = cues.length > 1 ? cues[cues.length - 1]! : "";
      if (/quiet|almost out of time/.test(cue)) action = { say: "I'm still here! Take your time." };
      else action = { say: greeting(persona, sys, cue) };
    }

    const id = "chatcmpl-mock-" + ++idSeq;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) => {
      res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n");
    };
    send({ role: "assistant", content: "" });
    const pieces = chunkText(action.say ?? "");
    let aborted = false;
    req.on("close", () => { aborted = true; });
    for (const p of pieces) {
      if (aborted || res.destroyed) return;
      send({ content: p });
      // Slow enough that a barge-in can interrupt mid-stream.
      await new Promise((r) => setTimeout(r, 60));
    }
    if (action.tools?.length) {
      send({
        tool_calls: action.tools.map((t, i) => ({
          index: i,
          id: "call_mock_" + ++idSeq,
          type: "function",
          function: { name: t.name, arguments: JSON.stringify(t.args) },
        })),
      });
      send({}, "tool_calls");
    } else {
      send({}, "stop");
    }
    res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 900, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } } }) + "\n\n");
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(PORT, "127.0.0.1", () => console.log("[mock-openai-chat] listening on http://127.0.0.1:" + PORT));
