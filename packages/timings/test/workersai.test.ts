// Workers AI's stream reader (numbers only). The lines below are real lines from one streamed call
// to @cf/ibm-granite/granite-4.0-h-micro through env.AI (wrangler dev 4.172.1, 2026-12-10), with
// the id, created time and padding field removed. Measured there: every chunk's usage is a delta
// (prompt 36 on the first chunk, completion 1 per token after), and the last event,
// { response: "", usage }, holds the totals. `npm test`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventReader, readResult, type EventSink, type StreamFormat } from "../src/events.ts";

const M = "@cf/ibm-granite/granite-4.0-h-micro";
const u = (p: number, c: number, neurons: number) => `"usage":{"prompt_tokens":${p},"completion_tokens":${c},"total_tokens":${p + c},"prompt_tokens_details":{"cached_tokens":0},"neurons":${neurons}}`;
const piece = (content: string) =>
  `data: {"object":"chat.completion.chunk","model":"${M}","choices":[{"index":0,"delta":{"content":${JSON.stringify(content)}},"logprobs":null,"finish_reason":null,"token_ids":null}],${u(0, 1, 0.010158330202102661)}}\n\n`;
const WORDS = ["Hello", ",", " how", " can", " I", " assist", " you", " today", "?"];
const LINES = [
  `data: {"object":"chat.completion.chunk","model":"${M}","choices":[{"index":0,"delta":{"role":"assistant","content":""},"logprobs":null,"finish_reason":null}],${u(36, 0, 0.055499762296676636)},"prompt_token_ids":null,"prompt_text":null}\n\n`,
  ...WORDS.map(piece),
  `data: {"object":"chat.completion.chunk","model":"${M}","choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop","stop_reason":null,"token_ids":null}],${u(0, 1, 0.010158330202102661)}}\n\n`,
  `data: {"object":"chat.completion.chunk","model":"${M}","choices":[],${u(0, 0, 0)}}\n\n`,
  `data: {"response":"",${u(36, 10, 0.15708306431770325)}}\n\n`,
  "data: [DONE]\n\n",
];

function collect() {
  const seen = { format: [] as StreamFormat[], text: 0, usage: undefined as { inputTokens?: number; outputTokens?: number } | undefined, tooBig: 0 };
  // The same rule as run.ts: add a delta, replace with a total.
  const sink: EventSink = {
    format: (f) => void seen.format.push(f),
    text: (n) => void (seen.text += n),
    usage: (i, o, add) => {
      const next = { ...seen.usage };
      if (i !== undefined) next.inputTokens = add ? (next.inputTokens ?? 0) + i : i;
      if (o !== undefined) next.outputTokens = add ? (next.outputTokens ?? 0) + o : o;
      seen.usage = next;
    },
    tooBig: () => void seen.tooBig++,
  };
  return { seen, sink };
}
const enc = new TextEncoder();

test("a whole Workers AI stream: format workers-ai, the totals, every character of text", () => {
  const { seen, sink } = collect();
  const r = eventReader(sink);
  for (const l of LINES) r.push(enc.encode(l));
  r.end();
  assert.deepEqual(seen.format, ["workers-ai"]);
  assert.deepEqual(seen.usage, { inputTokens: 36, outputTokens: 10 });
  assert.equal(seen.text, WORDS.join("").length);
});

test("a stream stopped before its totals: the deltas so far are added up, not the last one kept", () => {
  const { seen, sink } = collect();
  const r = eventReader(sink);
  for (const l of LINES.slice(0, 5)) r.push(enc.encode(l)); // the first chunk, then 4 tokens
  assert.deepEqual(seen.usage, { inputTokens: 36, outputTokens: 4 });
  assert.equal(seen.text, WORDS.slice(0, 4).join("").length);
});

test("chunk boundaries anywhere (one byte at a time) give the same numbers", () => {
  const { seen, sink } = collect();
  const r = eventReader(sink);
  for (const b of enc.encode(LINES.join(""))) r.push(new Uint8Array([b]));
  r.end();
  assert.deepEqual(seen.usage, { inputTokens: 36, outputTokens: 10 });
  assert.equal(seen.text, WORDS.join("").length);
});

test("a non-streamed answer object: its totals and its text's length", () => {
  const { seen, sink } = collect();
  const answer = JSON.parse(
    `{"object":"chat.completion","model":"${M}","choices":[{"index":0,"message":{"role":"assistant","content":"Hello! How can I assist you today?","refusal":null},"logprobs":null,"finish_reason":"stop"}],"service_tier":null,${u(36, 10, 0.15708306431770325)},"prompt_logprobs":null}`,
  );
  assert.equal(readResult(answer, sink), true);
  assert.deepEqual(seen.format, ["workers-ai"]);
  assert.deepEqual(seen.usage, { inputTokens: 36, outputTokens: 10 });
  assert.equal(seen.text, "Hello! How can I assist you today?".length);
});

test("an event with a response string and no choices: its text counts (shape not yet seen streaming per chunk)", () => {
  const { seen, sink } = collect();
  const r = eventReader(sink);
  r.push(enc.encode('data: {"response":"Hi"}\n\ndata: {"response":" there"}\n\ndata: [DONE]\n\n'));
  r.end();
  assert.deepEqual(seen.format, ["workers-ai"]);
  assert.equal(seen.text, "Hi there".length);
  assert.equal(seen.usage, undefined);
});

test("unknown shapes stay as they were: OpenAI chat without neurons is openai-chat; an answer of no known shape isn't read", () => {
  const { seen, sink } = collect();
  const r = eventReader(sink);
  r.push(enc.encode('data: {"choices":[{"delta":{"content":"ab"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'));
  r.end();
  assert.deepEqual(seen.format, ["openai-chat"]);
  assert.deepEqual(seen.usage, { inputTokens: 3, outputTokens: 2 });
  const other = collect();
  assert.equal(readResult({ data: [0.1, 0.2] }, other.sink), false);
  assert.deepEqual(other.seen.format, []);
});
