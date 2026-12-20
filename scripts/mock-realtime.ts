/**
 * Local mock of the OpenAI Realtime GA WebSocket API for zero-cost --mock runs.
 *
 * It understands the GA events the Worker sends (session.update, input audio,
 * response.create, function outputs) and scripts persona behaviour from the
 * session instructions and the caller's scripted lines, which the harness
 * passes in X-Mock-Caller-Script. Audio is a persona-specific tone so the
 * recordings clearly show who is speaking.
 *
 * It also exposes:
 *   GET  /mock/events?call=N   debug log for a call
 *   POST /mock/tts             fake TTS (returns 24 kHz PCM)
 *   POST /mock/transcribe      fake transcription (returns the spoken script text)
 */
import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.MOCK_PORT ?? 18797);

interface CallLog {
  id: number;
  events: Array<Record<string, unknown>>;
}

const logs = new Map<number, CallLog>();
/** Shared caller-script cursor per call, so persona handoffs continue the script. */
const scriptCursor = new Map<number, number>();
const childNames = new Map<number, string>();
const callerScripts = new Map<number, string[]>();
let connCount = 0;
let callCounter = 0;
let currentCall = 0;

// ---------------------------------------------------------------------------
// WebSocket framing
// ---------------------------------------------------------------------------

function acceptUpgrade(req: http.IncomingMessage, socket: import("node:stream").Duplex): void {
  const key = req.headers["sec-websocket-key"];
  const acc = crypto.createHash("sha1").update(String(key) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acc + "\r\n\r\n",
  );
}

function encodeFrame(str: string): Buffer {
  const payload = Buffer.from(str);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const h = Buffer.alloc(4);
    h[0] = 0x81;
    h[1] = 126;
    h.writeUInt16BE(payload.length, 2);
    return Buffer.concat([h, payload]);
  }
  const h = Buffer.alloc(10);
  h[0] = 0x81;
  h[1] = 127;
  h.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([h, payload]);
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

function linearToMulaw(sample: number): number {
  let pcm = Math.max(-32768, Math.min(32767, Math.round(sample)));
  let sign = 0;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  if (pcm > 32635) pcm = 32635;
  pcm += 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {
    // find segment
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function mulawToLinear(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

const PERSONA_TONE: Record<string, number> = { jingle: 660, santa: 165, sprinkles: 990 };

function personaToneMulaw(persona: string, ms: number): Buffer {
  const n = Math.round((ms / 1000) * 8000);
  const out = Buffer.alloc(n);
  const f = PERSONA_TONE[persona] ?? 440;
  for (let i = 0; i < n; i++) {
    const t = i / 8000;
    const env = Math.min(1, t / 0.02, (ms / 1000 - t) / 0.02 + 0.001);
    const syl = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3.5 * t);
    out[i] = linearToMulaw(8000 * env * syl * Math.sin(2 * Math.PI * f * t));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scripted persona behaviour
// ---------------------------------------------------------------------------

type Persona = "jingle" | "santa" | "sprinkles";

interface Action {
  say?: string;
  tools?: Array<{ name: string; args: Record<string, unknown> }>;
}

function personaFromInstructions(instr: string): Persona {
  if (/You are Santa/.test(instr)) return "santa";
  if (/You are Sprinkles/.test(instr)) return "sprinkles";
  return "jingle";
}

function greeting(persona: Persona, instr: string, respInstr: string): string {
  const all = instr + "\n" + respInstr;
  const known = /already know the child: (\w+)/.exec(all)?.[1];
  const siblings = /pre-registered for ([^.]+)\./.exec(all)?.[1];
  const handoffName = /Greet them by name: (\w+)/.exec(respInstr)?.[1];
  if (persona === "jingle") {
    if (known) return `Jingle jingle! You've reached the North Pole switchboard! Oh, hello ${known}! This is Jingle the elf. Who would you like to talk to: Santa, or one of my elf friends down in the workshop?`;
    if (siblings) {
      const names = siblings.split(",").map((s) => s.trim());
      const choices = names.length === 2 ? names.join(" or ") : names.slice(0, -1).join(", ") + ", or " + names[names.length - 1];
      return `Jingle jingle! You've reached the North Pole switchboard! This is Jingle the elf. Is this ${choices} calling today?`;
    }
    return "Jingle jingle! You've reached the North Pole switchboard! This is Jingle the elf. Who am I speaking with today?";
  }
  const name = handoffName ?? known ?? "";
  if (persona === "santa") return `Ho ho ho! Hello${name ? ", " + name : ""}! I've been looking forward to this. What's on your mind?`;
  return `Hi${name ? " " + name : ""}! It's Sprinkles from the workshop! Boing! Wanna hear what we're making today?`;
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

function reactToCaller(persona: Persona, text: string, state: SessionState, callId: number): Action {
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
      childNames.set(callId, state.childName);
      tools.push({ name: "set_child_name", args: { name: state.childName } });
    } else if (state.siblings.length && !state.childName) {
      const pick = state.siblings.find((n) => t.includes(n.toLowerCase()));
      if (pick) {
        state.childName = pick;
        childNames.set(callId, pick);
        tools.push({ name: "set_child_name", args: { name: pick } });
      }
    }
    if (route && route !== "jingle") {
      const who = route === "santa" ? "Santa" : "Sprinkles";
      tools.push({ name: "transfer_to", args: { persona: route, reason: "caller asked" } });
      return { say: `Ooh, let me pass you over to ${who}! Hang on one sparkly second.`, tools };
    }
    return { say: `Hi${state.childName ? " " + state.childName : ""}! Who would you like to talk to: Santa, or one of my elf friends down in the workshop?`, tools };
  }
  if (/are you real|are you a robot|a\.i\.|\bai\b/.test(t)) {
    return { say: "Ho ho ho! I'm Santa, talking to you from the North Pole through this very special telephone. And I'm really glad you called! What would you like to tell me?" };
  }
  if (/promise/.test(t)) {
    return { say: "I can't make promises, but I promise we'll try our very best, and the nicest gifts are the people who love you." };
  }
  if (persona === "santa") {
    if (/nice list/.test(t)) return { say: "Let me flip through the big book... You're on the Nice List! It says here you have a good heart.", tools: [{ name: "check_nice_list", args: {} }] };
    const wish = /(?:want|like|wish for)\s+(?:a|an)?\s*([^.!?]+)/i.exec(text);
    if (wish) return { say: `A ${wish[1]!.trim()}. Got it! I'll write that down in my book. Santa's elves will do their best!`, tools: [{ name: "add_wish", args: { item: wish[1]!.trim() } }] };
    const route = routeFromText(t);
    if (route === "sprinkles") return { say: "Of course! Let me get Sprinkles from the workshop.", tools: [{ name: "transfer_to", args: { persona: "sprinkles" } }] };
    return { say: "That sounds wonderful! Tell me more." };
  }
  // sprinkles
  if (/coming along|how is|status|ready/.test(t)) return { say: "Ooh, let me look! It's on the painting table getting its colors.", tools: [{ name: "check_workshop_status", args: {} }] };
  const route = routeFromText(t);
  if (route === "santa") return { say: "You got it! I'll send you right up to his office!", tools: [{ name: "transfer_to", args: { persona: "santa" } }] };
  return { say: "We're building the silliest toys today! Want to help me test one?" };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

interface SessionState {
  persona: Persona;
  instructions: string;
  childName: string | null;
  siblings: string[];
  script: string[];
  scriptIndex: number;
  speaking: boolean;
  voicedMs: number;
  silenceMs: number;
  pendingTools: boolean;
  respondedToTurn: boolean;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/mock/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/new-call") {
    currentCall = ++callCounter;
    scriptCursor.set(currentCall, 0);
    logs.set(currentCall, { id: currentCall, events: [] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ call: currentCall }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/mock/script") {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        callerScripts.set(currentCall, JSON.parse(Buffer.concat(chunks).toString()) as string[]);
      } catch { /* ignore */ }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, call: currentCall }));
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/mock/events") {
    const id = Number(url.searchParams.get("call") ?? currentCall);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(logs.get(id)?.events ?? []));
    return;
  }
  if (req.method === "POST" && (url.pathname === "/mock/tts" || url.pathname === "/mock/transcribe")) {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (url.pathname === "/mock/tts") {
        // 24 kHz PCM of the mock caller voice
        const body = Buffer.concat(chunks).toString();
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
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "(mock transcription unavailable)" }));
      }
    });
    return;
  }
  res.writeHead(426);
  res.end();
});

server.on("upgrade", (req, socket) => {
  acceptUpgrade(req, socket);
  const id = ++connCount;
  const callId = currentCall;
  const logEvent = (e: Record<string, unknown>) => {
    logs.get(callId)?.events.push({ conn: id, at: Date.now(), ...e });
  };
  const script: string[] = callerScripts.get(callId) ?? [];

  const state: SessionState = {
    persona: "jingle",
    instructions: "",
    childName: null,
    siblings: [],
    script,
    scriptIndex: 0,
    speaking: false,
    voicedMs: 0,
    silenceMs: 0,
    pendingTools: false,
    respondedToTurn: false,
  };

  const send = (o: Record<string, unknown>) => {
    if (!socket.destroyed) socket.write(encodeFrame(JSON.stringify(o)));
  };
  send({ type: "session.created", session: { type: "realtime" } });

  let itemSeq = 0;
  const speak = (respId: string, text: string) => {
    const item = `item_${id}_${++itemSeq}`;
    const audio = personaToneMulaw(state.persona, Math.min(5000, Math.max(1200, text.length * 55)));
    for (let o = 0; o < audio.length; o += 800) {
      send({
        type: "response.output_audio.delta",
        response_id: respId,
        item_id: item,
        output_index: 0,
        content_index: 0,
        delta: audio.subarray(o, o + 800).toString("base64"),
      });
    }
    send({ type: "response.output_audio_transcript.done", response_id: respId, item_id: item, transcript: text });
    logEvent({ type: "assistant", persona: state.persona, text });
  };

  let respSeq = 0;
  const respond = (action: Action) => {
    const respId = `resp_${id}_${++respSeq}`;
    send({ type: "response.created", response: { id: respId } });
    if (action.say) speak(respId, action.say);
    let i = 0;
    for (const tool of action.tools ?? []) {
      send({
        type: "response.function_call_arguments.done",
        response_id: respId,
        item_id: `fc_${id}_${i}`,
        output_index: i + 1,
        call_id: `call_${id}_${++itemSeq}`,
        name: tool.name,
        arguments: JSON.stringify(tool.args),
      });
      logEvent({ type: "tool", persona: state.persona, name: tool.name, args: tool.args });
      i++;
    }
    send({ type: "response.done", response: { id: respId, status: "completed", output: [] } });
  };

  const onCallerTurn = () => {
    const cursor = scriptCursor.get(callId) ?? 0;
    const text = state.script[cursor] ?? "";
    scriptCursor.set(callId, cursor + 1);
    send({ type: "conversation.item.input_audio_transcription.completed", transcript: text });
    logEvent({ type: "caller", text });
    respond(reactToCaller(state.persona, text, state, callId));
  };

  const savedName = childNames.get(callId);
  if (savedName) state.childName = savedName;

  const onEvent = (ev: Record<string, unknown>) => {
    switch (ev.type) {
      case "session.update": {
        const s = ev.session as { instructions?: string };
        state.instructions = s.instructions ?? "";
        state.persona = personaFromInstructions(state.instructions);
        const sib = /pre-registered for these children: ([^.]+)\./.exec(state.instructions)?.[1];
        if (sib) state.siblings = sib.split(",").map((x) => x.trim());
        logEvent({ type: "session", persona: state.persona });
        send({ type: "session.updated", session: ev.session });
        return;
      }
      case "response.create": {
        const r = (ev.response ?? {}) as { instructions?: string };
        const instr = r.instructions ?? "";
        if (state.pendingTools) {
          // Follow-up after a tool result: acknowledge briefly.
          state.pendingTools = false;
          respond({ say: state.persona === "santa" ? "There we go! What else is on your mind?" : "Ta-da! What should we do next?" });
          return;
        }
        respond({ say: greeting(state.persona, state.instructions, instr) });
        return;
      }
      case "conversation.item.create": {
        const item = ev.item as { type?: string };
        if (item?.type === "function_call_output") state.pendingTools = true;
        return;
      }
      case "input_audio_buffer.append": {
        const audio = Buffer.from(String(ev.audio ?? ""), "base64");
        let sum = 0;
        for (const b of audio) {
          const v = mulawToLinear(b) / 32768;
          sum += v * v;
        }
        const rms = audio.length ? Math.sqrt(sum / audio.length) : 0;
        const ms = (audio.length / 8000) * 1000;
        if (rms > 0.02) {
          state.silenceMs = 0;
          if (!state.speaking) {
            state.speaking = true;
            state.voicedMs = 0;
            send({ type: "input_audio_buffer.speech_started" });
          }
          state.voicedMs += ms;
        } else if (state.speaking) {
          state.silenceMs += ms;
          if (state.silenceMs >= 500) {
            state.speaking = false;
            send({ type: "input_audio_buffer.speech_stopped" });
            if (state.voicedMs >= 200) onCallerTurn();
          }
        }
        return;
      }
      default:
        return;
    }
  };

  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0]! & 0x0f;
      let len = buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const masked = (buf[1]! & 0x80) !== 0;
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x1) {
        try { onEvent(JSON.parse(data.toString()) as Record<string, unknown>); } catch { /* ignore */ }
      }
    }
  });
  socket.on("error", () => {});
});

server.listen(PORT, "127.0.0.1", () => console.log(`[mock-realtime] listening on http://127.0.0.1:${PORT}`));
