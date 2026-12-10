// Numbers from an AI provider's streamed events (autoMarks, AI calls only): its usage numbers when
// it sends them, and how many characters of answer text arrived. Each complete server-sent event is
// parsed as JSON; text is measured (code points) and dropped at once. Nothing here keeps or logs
// any text: only the counts reach the sink.
//
// Formats, told apart by each event's own shape (so OpenAI-compatible APIs at any host count too):
//   openai-chat       Chat Completions: choices[].delta.content; usage.prompt_tokens / completion_tokens
//                     (sent once, at the end, when the request asks for it: the AI SDK does)
//   openai-responses  Responses API: response.output_text.delta; response.completed → response.usage
//   anthropic         Messages: content_block_delta text_delta; message_start / message_delta usage
//   gemini            streamGenerateContent?alt=sse: candidates[].content.parts[].text; usageMetadata
//   workers-ai        Cloudflare Workers AI (the env.AI binding's stream): told apart by usage.neurons,
//                     or an event with a `response` string and no choices. Text: choices[].delta.content,
//                     or `response` in an event with no choices. Measured (granite-4.0-h-micro, one call,
//                     2026-12-10): every chunk's usage is a delta (prompt 36 on the first, completion 1 per
//                     token after), so they're added up; the last event, { response: "", usage }, holds
//                     the totals and replaces the sum.
// Event shapes are from the providers' documented formats; Gemini and Workers AI also checked against
// the real service.

export type StreamFormat = "openai-chat" | "openai-responses" | "anthropic" | "gemini" | "workers-ai" | "unknown";

export interface EventSink {
  format(format: StreamFormat): void;
  text(chars: number): void;
  // add: the numbers are this event's own share, added to what came before; otherwise they replace it.
  usage(inputTokens: number | undefined, outputTokens: number | undefined, add?: boolean): void;
  tooBig(): void;
}

export const MAX_EVENT_CHARS = 1_000_000;
const ANTHROPIC_TYPES = ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop", "ping"];

const count = (s: string) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};
const tokens = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null;
const isWorkersAi = (o: Record<string, any>) => (isObject(o.usage) && typeof o.usage.neurons === "number") || (typeof o.response === "string" && !Array.isArray(o.choices));

// Workers AI: a streamed event (deltas in choices; or the totals event) or a whole non-streamed answer.
function readWorkersAi(o: Record<string, any>, sink: EventSink, streamed: boolean) {
  const choices = Array.isArray(o.choices) ? o.choices : null;
  for (const c of choices ?? []) {
    const content = c?.delta?.content ?? c?.message?.content;
    if (typeof content === "string") sink.text(count(content));
  }
  if (!choices && typeof o.response === "string") sink.text(count(o.response));
  if (isObject(o.usage)) sink.usage(tokens(o.usage.prompt_tokens), tokens(o.usage.completion_tokens), streamed && choices !== null); // a chunk: a delta
}

// A non-streamed answer object (a binding's result): its numbers when it's a known format; false when it isn't.
export function readResult(result: unknown, sink: EventSink): boolean {
  if (!isObject(result) || !isWorkersAi(result)) return false;
  sink.format("workers-ai");
  readWorkersAi(result, sink, false);
  return true;
}

export function eventReader(sink: EventSink): { push(chunk: Uint8Array): void; end(): void } {
  const decoder = new TextDecoder();
  let buffer = "";
  let format: StreamFormat | null = null;
  let off = false;

  const stop = () => {
    off = true;
    buffer = "";
    sink.tooBig();
  };
  const as = (f: StreamFormat) => {
    if (format === null) {
      format = f;
      sink.format(f);
    }
    return format === f;
  };

  // One parsed event. Only numbers and lengths leave this function.
  const read = (event: unknown) => {
    if (typeof event !== "object" || event === null) return;
    const o = event as Record<string, any>;
    if (format === "workers-ai" || isWorkersAi(o)) {
      if (as("workers-ai")) readWorkersAi(o, sink, true);
      return;
    }
    if (Array.isArray(o.choices) || (typeof o.usage === "object" && o.usage !== null && "completion_tokens" in o.usage)) {
      if (!as("openai-chat")) return;
      for (const c of Array.isArray(o.choices) ? o.choices : []) if (typeof c?.delta?.content === "string") sink.text(count(c.delta.content));
      if (o.usage) sink.usage(tokens(o.usage.prompt_tokens), tokens(o.usage.completion_tokens));
      return;
    }
    if (typeof o.type === "string" && o.type.startsWith("response.")) {
      if (!as("openai-responses")) return;
      if (o.type === "response.output_text.delta" && typeof o.delta === "string") sink.text(count(o.delta));
      const usage = o.response?.usage;
      if ((o.type === "response.completed" || o.type === "response.incomplete") && usage) sink.usage(tokens(usage.input_tokens), tokens(usage.output_tokens));
      return;
    }
    if (typeof o.type === "string" && ANTHROPIC_TYPES.includes(o.type)) {
      if (!as("anthropic")) return;
      if (o.type === "message_start" && o.message?.usage) sink.usage(tokens(o.message.usage.input_tokens), tokens(o.message.usage.output_tokens));
      if (o.type === "content_block_delta" && o.delta?.type === "text_delta" && typeof o.delta.text === "string") sink.text(count(o.delta.text));
      if (o.type === "message_delta" && o.usage) sink.usage(undefined, tokens(o.usage.output_tokens)); // the final, cumulative count
      return;
    }
    if (Array.isArray(o.candidates) || (typeof o.usageMetadata === "object" && o.usageMetadata !== null)) {
      if (!as("gemini")) return;
      for (const c of Array.isArray(o.candidates) ? o.candidates : []) {
        for (const part of Array.isArray(c?.content?.parts) ? c.content.parts : []) if (typeof part?.text === "string") sink.text(count(part.text));
      }
      if (o.usageMetadata) sink.usage(tokens(o.usageMetadata.promptTokenCount), tokens(o.usageMetadata.candidatesTokenCount)); // cumulative
    }
  };

  const handle = (raw: string) => {
    if (raw.length > MAX_EVENT_CHARS) return stop();
    let data = "";
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      data += (data ? "\n" : "") + (line[5] === " " ? line.slice(6) : line.slice(5));
    }
    if (!data || data === "[DONE]") return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return; // not JSON: nothing to count
    }
    read(event);
  };

  return {
    push(chunk) {
      if (off) return;
      buffer += decoder.decode(chunk, { stream: true });
      for (let m = /\r?\n\r?\n/.exec(buffer); m && !off; m = /\r?\n\r?\n/.exec(buffer)) {
        const raw = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        handle(raw);
      }
      if (!off && buffer.length > MAX_EVENT_CHARS) stop();
    },
    end() {
      if (off) return;
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer);
      buffer = "";
      if (format === null) sink.format("unknown");
    },
  };
}
