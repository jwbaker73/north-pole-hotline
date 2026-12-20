/**
 * OpenAI Realtime API (GA) helpers.
 *
 * Schema verified against https://developers.openai.com/api/reference/resources/realtime/
 * (GA interface: session.type "realtime", nested audio.input / audio.output,
 * response.output_audio.delta). Do not use the retired beta event names
 * (response.audio.delta, top-level input_audio_format, OpenAI-Beta header).
 */
import type { CallCard, PersonaId } from "./call-card";
import { TOOL_DEFINITIONS } from "./tools";
import { type PromptContext, buildInstructions } from "./personas";

export const OPENAI_REALTIME_URL = "https://api.openai.com/v1/realtime";

export type VadEagerness = "low" | "medium" | "high" | "auto";

export interface SessionConfigOptions {
  model: string;
  voice: string;
  speed?: number;
  eagerness?: VadEagerness;
  instructions: string;
}

/** Build the GA `session.update` event for a phone-call session using G.711 μ-law. */
export function buildSessionUpdate(opts: SessionConfigOptions): Record<string, unknown> {
  return {
    type: "session.update",
    session: {
      type: "realtime",
      model: opts.model,
      output_modalities: ["audio"],
      instructions: opts.instructions,
      audio: {
        input: {
          format: { type: "audio/pcmu" },
          turn_detection: {
            type: "semantic_vad",
            eagerness: opts.eagerness ?? "low",
            create_response: true,
            interrupt_response: true,
          },
          transcription: { model: "gpt-realtime-whisper" },
        },
        output: {
          format: { type: "audio/pcmu" },
          voice: opts.voice,
          ...(opts.speed ? { speed: opts.speed } : {}),
        },
      },
      tools: TOOL_DEFINITIONS,
      tool_choice: "auto",
    },
  };
}

export function buildPersonaSessionUpdate(
  persona: PersonaId,
  card: CallCard,
  opts: Omit<SessionConfigOptions, "instructions">,
  ctx: PromptContext = {},
): Record<string, unknown> {
  return buildSessionUpdate({ ...opts, instructions: buildInstructions(persona, card, ctx) });
}

export function inputAudioAppend(base64Mulaw: string): Record<string, unknown> {
  return { type: "input_audio_buffer.append", audio: base64Mulaw };
}

export function responseCreate(instructions?: string): Record<string, unknown> {
  return instructions ? { type: "response.create", response: { instructions } } : { type: "response.create" };
}

export function functionCallOutput(callId: string, output: unknown): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) },
  };
}

export function truncateItem(itemId: string, audioEndMs: number): Record<string, unknown> {
  return {
    type: "conversation.item.truncate",
    item_id: itemId,
    content_index: 0,
    audio_end_ms: Math.max(0, Math.floor(audioEndMs)),
  };
}

export interface RealtimeServerEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * Open an outbound WebSocket to the OpenAI Realtime API from Cloudflare Workers.
 * Workers cannot use `new WebSocket()` for outbound connections; instead we
 * fetch with an Upgrade header and take the socket from the response.
 */
export async function connectOpenAIRealtime(
  apiKey: string,
  model: string,
  baseUrl: string = OPENAI_REALTIME_URL,
): Promise<WebSocket> {
  const url = `${baseUrl}?model=${encodeURIComponent(model)}`;
  const resp = await fetch(url, {
    headers: {
      Upgrade: "websocket",
      Authorization: `Bearer ${apiKey}`,
    },
  });
  const ws = resp.webSocket;
  if (!ws) {
    throw new Error(`OpenAI Realtime WebSocket upgrade failed (HTTP ${resp.status})`);
  }
  ws.accept();
  return ws;
}

export function sendJson(ws: WebSocket | null | undefined, payload: unknown): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
