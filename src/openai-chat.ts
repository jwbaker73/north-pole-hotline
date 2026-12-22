/**
 * OpenAI Chat Completions streaming client for ConversationRelay calls.
 *
 * Twilio ConversationRelay handles speech-to-text and text-to-speech, so the
 * Worker only needs text: it streams Chat Completions tokens
 * (POST /v1/chat/completions, stream: true) straight to ConversationRelay and
 * runs the North Pole tool loop (tool calls -> tool results -> follow-up).
 */

export const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** Realtime-style tool definition ({ type, name, description, parameters }). */
export interface FlatFunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: unknown;
}

/** Convert flat Realtime tool definitions to the Chat Completions nested shape. */
export function toChatTools(tools: readonly FlatFunctionTool[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

export interface CompletionResult {
  text: string;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
  aborted: boolean;
  usage: TokenUsage | null;
  error?: string;
}

export interface StreamOptions {
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  tools: Array<Record<string, unknown>>;
  signal?: AbortSignal;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /** Called for every text delta as soon as it arrives. */
  onText: (delta: string) => void;
}

interface ToolCallAcc {
  id: string;
  name: string;
  args: string;
}

/** Parse one SSE "data:" payload and fold it into the accumulators. */
export function applyStreamChunk(
  chunk: Record<string, unknown>,
  state: { text: string; calls: Map<number, ToolCallAcc>; finishReason: string | null; usage: TokenUsage | null },
): string {
  let deltaText = "";
  const choices = Array.isArray(chunk.choices) ? (chunk.choices as Array<Record<string, unknown>>) : [];
  for (const choice of choices) {
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.content === "string" && delta.content) {
      deltaText += delta.content;
    }
    const tcs = Array.isArray(delta.tool_calls) ? (delta.tool_calls as Array<Record<string, unknown>>) : [];
    for (const tc of tcs) {
      const idx = typeof tc.index === "number" ? tc.index : 0;
      const acc = state.calls.get(idx) ?? { id: "", name: "", args: "" };
      if (typeof tc.id === "string" && tc.id) acc.id = tc.id;
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      if (typeof fn.name === "string") acc.name += fn.name;
      if (typeof fn.arguments === "string") acc.args += fn.arguments;
      state.calls.set(idx, acc);
    }
    if (typeof choice.finish_reason === "string") state.finishReason = choice.finish_reason;
  }
  const usage = chunk.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === "object") {
    const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
    state.usage = {
      promptTokens: Number(usage.prompt_tokens ?? 0) || 0,
      completionTokens: Number(usage.completion_tokens ?? 0) || 0,
      cachedTokens: Number(details.cached_tokens ?? 0) || 0,
    };
  }
  state.text += deltaText;
  return deltaText;
}

/** Split an SSE buffer into complete events; returns [data payloads, remainder]. */
export function splitSseEvents(buffer: string): { events: string[]; rest: string } {
  const events: string[] = [];
  let rest = buffer;
  for (;;) {
    const m = /\r?\n\r?\n/.exec(rest);
    if (!m) break;
    const raw = rest.slice(0, m.index);
    rest = rest.slice(m.index + m[0].length);
    const data = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (data) events.push(data);
  }
  return { events, rest };
}

/**
 * Stream one Chat Completions request. Text deltas are delivered to onText
 * immediately. Resolves with the full text and any tool calls. An abort
 * resolves (not rejects) with aborted: true and whatever text arrived.
 */
export async function streamChatCompletion(opts: StreamOptions): Promise<CompletionResult> {
  const state = { text: "", calls: new Map<number, ToolCallAcc>(), finishReason: null as string | null, usage: null as TokenUsage | null };
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 400,
  };
  if (opts.tools.length) {
    body.tools = opts.tools;
    body.tool_choice = "auto";
  }

  const finish = (aborted: boolean, error?: string): CompletionResult => {
    const toolCalls: ChatToolCall[] = [...state.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, c]) => ({
        id: c.id || "call_" + idx,
        type: "function" as const,
        function: { name: c.name, arguments: c.args },
      }))
      .filter((c) => c.function.name);
    return { text: state.text, toolCalls, finishReason: state.finishReason, aborted, usage: state.usage, ...(error ? { error } : {}) };
  };

  let resp: Response;
  try {
    resp = await fetch(opts.baseUrl ?? OPENAI_CHAT_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + opts.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) return finish(true);
    return finish(false, err instanceof Error ? err.message : String(err));
  }
  if (!resp.ok || !resp.body) {
    const detail = await resp.text().catch(() => "");
    return finish(false, "HTTP " + resp.status + " " + detail.slice(0, 300));
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (data: string) => {
    if (data === "[DONE]") return;
    try {
      const delta = applyStreamChunk(JSON.parse(data) as Record<string, unknown>, state);
      if (delta) opts.onText(delta);
    } catch {
      // ignore malformed chunk
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = splitSseEvents(buffer);
      buffer = rest;
      for (const e of events) handle(e);
    }
    buffer += decoder.decode();
    const tail = splitSseEvents(buffer + "\n\n");
    for (const e of tail.events) handle(e);
  } catch (err) {
    if (opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) return finish(true);
    return finish(false, err instanceof Error ? err.message : String(err));
  }
  if (opts.signal?.aborted) return finish(true);
  return finish(false);
}
