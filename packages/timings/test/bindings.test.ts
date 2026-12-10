// aiBindings: an AI platform binding's .run() (Workers AI's env.AI), timed for marked requests
// only. The binding below is a stand-in shaped like the real one (measured on wrangler dev 4.172.1:
// `run` lives on the class prototype, a streamed answer is a byte ReadableStream of server-sent
// events, a non-streamed one a plain object). Its events are redacted copies of real lines from
// @cf/ibm-granite/granite-4.0-h-micro (ids and padding removed). No external calls. `npm test`.

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { finish, MemoryStore, start, uninstallAiBindings, uninstallAutoMarks, type CaliperRun, type TimingRecord } from "../src/fetch.ts";

const TOKEN = "bindings-test-token";
const STAMP = (run: string) => ({ "x-caliper-run": run, "x-caliper-token": TOKEN });
const MODEL = "@cf/test-vendor/tiny-model";
afterEach(() => {
  uninstallAiBindings();
  uninstallAutoMarks();
});

// Real event lines, redacted: per-chunk usage is a delta (prompt 36 once, then completion 1 per
// chunk), then a final { response: "", usage } with the totals, then [DONE].
const usage = (p: number, c: number, neurons: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c, prompt_tokens_details: { cached_tokens: 0 }, neurons });
const chunk = (delta: Record<string, unknown>, u: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta, logprobs: null, finish_reason }], usage: u })}\n\n`;
const PIECES = ["Hello", ",", " how", " can", " I"];
const EVENTS = [
  chunk({ role: "assistant", content: "" }, usage(36, 0, 0.0555)),
  ...PIECES.map((t) => chunk({ content: t }, usage(0, 1, 0.0101))),
  chunk({}, usage(0, 1, 0.0101), "stop"),
  `data: ${JSON.stringify({ object: "chat.completion.chunk", model: MODEL, choices: [], usage: usage(0, 0, 0) })}\n\n`,
  `data: ${JSON.stringify({ response: "", usage: usage(36, 6, 0.1157) })}\n\n`,
  "data: [DONE]\n\n",
];
const ALL = EVENTS.join("");
const BYTES = new TextEncoder().encode(ALL).length;
const TEXT_CHARS = PIECES.join("").length;

// The stand-in binding. Each streamed answer counts how often its source was pulled, and records
// a cancel (with its reason) the moment it reaches the source.
type Source = { pulls: number; cancelled: unknown; stream: ReadableStream };
class FakeAi {
  sources: Source[] = [];
  results: object[] = [];
  calls = 0;
  fail: unknown = null;
  syncFail: unknown = null;
  bodyFail: unknown = null;
  stringChunks = false;
  async run(model: string, inputs: { stream?: boolean; messages?: unknown }, _options?: { signal?: AbortSignal }): Promise<unknown> {
    if (this.syncFail) throw this.syncFail;
    this.calls++;
    await sleep(2);
    if (this.fail) throw this.fail;
    if (!inputs?.stream) {
      const r = { object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: PIECES.join("") } }], usage: usage(36, 6, 0.1157) };
      this.results.push(r);
      return r;
    }
    const src: Source = { pulls: 0, cancelled: undefined, stream: null as unknown as ReadableStream };
    let i = 0;
    const enc = new TextEncoder();
    const bodyFail = this.bodyFail;
    const pull = async (c: ReadableStreamDefaultController | ReadableByteStreamController) => {
      src.pulls++;
      await sleep(1);
      if (bodyFail && i === 2) return c.error(bodyFail);
      if (i >= EVENTS.length) {
        c.close();
        (c as ReadableByteStreamController).byobRequest?.respond(0);
        return;
      }
      const e = EVENTS[i++]!;
      c.enqueue((this.stringChunks ? e : enc.encode(e)) as never);
    };
    src.stream = this.stringChunks
      ? new ReadableStream({ pull, cancel: (r) => void (src.cancelled = r) }, { highWaterMark: 0 })
      : new ReadableStream({ type: "bytes", pull, cancel: (r) => void (src.cancelled = r) }, { highWaterMark: 0 });
    this.sources.push(src);
    return src.stream;
  }
  models() {
    return ["untouched"];
  }
}

async function marked(id: string, env: Record<string, unknown>, extra: { autoMarks?: boolean; aiBindings?: string[]; signal?: AbortSignal } = {}) {
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const run = await start(new Request("https://app.example/generate", { method: "POST", headers: STAMP(id), ...(extra.signal && { signal: extra.signal }) }), {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    env,
    aiBindings: extra.aiBindings ?? ["AI"],
    asyncLocalStorage: AsyncLocalStorage,
    ...(extra.autoMarks && { autoMarks: true }),
  });
  assert.ok(run, "the request is marked");
  const record = async (): Promise<TimingRecord> => {
    let seen = -1;
    while (seen !== deferred.length) {
      seen = deferred.length;
      await Promise.all(deferred);
      await sleep(300);
    }
    const r = await store.get(id);
    assert.ok(r, "a record was saved");
    return r;
  };
  return { run: run as CaliperRun, record };
}

const text = async (s: ReadableStream) => {
  let out = "";
  const dec = new TextDecoder();
  for await (const c of s as unknown as AsyncIterable<Uint8Array | string>) out += typeof c === "string" ? c : dec.decode(c, { stream: true });
  return out;
};

test("a streamed binding call is recorded: binding, model, start, resolved, first bytes, end, bytes, tokens", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("stream", env);
  const res = await run.track(async () => {
    const stream = (await env.AI.run(MODEL, { messages: [], stream: true })) as ReadableStream;
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  // The common case: the route hands the stream straight to the runtime.
  assert.equal(await finish(run, res).text(), ALL, "the app's response carries every byte, unchanged");
  const r = await record();
  assert.equal(r.calls?.length, 1);
  const c = r.calls![0]!;
  assert.deepEqual(
    { n: c.n, kind: c.kind, binding: c.binding, model: c.model, ai: c.ai, bodyTracked: c.bodyTracked, bytes: c.bytes, format: c.format, usage: c.usage, textChars: c.textChars },
    { n: 1, kind: "binding", binding: "AI", model: MODEL, ai: true, bodyTracked: true, bytes: BYTES, format: "workers-ai", usage: { inputTokens: 36, outputTokens: 6 }, textChars: TEXT_CHARS },
  );
  assert.equal(c.method, undefined, "a binding call has no method, host or path");
  assert.ok(c.start <= c.resolved! && c.resolved! <= c.firstBytes! && c.firstBytes! <= c.end!, "start ≤ resolved ≤ first bytes ≤ end");
  assert.equal(r.marks.call1Start, c.start);
  assert.equal(r.marks.call1End, c.resolved);
  assert.equal(r.marks.call1BodyStart, c.resolved);
  assert.equal(r.marks.call1BodyEnd, c.end);
  assert.equal(r.problems, undefined);
});

test("no read-ahead: the binding's stream is pulled only as often as the app reads", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run } = await marked("pull", env);
  const stream = (await run.track(() => env.AI.run(MODEL, { stream: true }))) as ReadableStream<Uint8Array>;
  await sleep(20);
  assert.equal(ai.sources[0]!.pulls, 0, "nothing pulled before the app reads");
  const reader = stream.getReader();
  await reader.read();
  await sleep(20);
  assert.equal(ai.sources[0]!.pulls, 1, "one read, one pull");
  await reader.read();
  await sleep(20);
  assert.equal(ai.sources[0]!.pulls, 2, "two reads, two pulls");
  await reader.cancel();
});

test("a byte stream stays a byte stream (BYOB works); a stream of strings passes its strings through", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("types", env);
  const bytes = (await run.track(() => env.AI.run(MODEL, { stream: true }))) as ReadableStream<Uint8Array>;
  const byob = bytes.getReader({ mode: "byob" });
  const { value } = await byob.read(new Uint8Array(4096));
  assert.ok(value instanceof Uint8Array && value.byteLength > 0, "a BYOB read works");
  await byob.cancel();
  ai.stringChunks = true;
  const strings = (await run.track(() => env.AI.run(MODEL, { stream: true }))) as ReadableStream<string>;
  const reader = strings.getReader();
  const first = await reader.read();
  assert.equal(typeof first.value, "string", "string chunks stay strings");
  assert.equal(first.value, EVENTS[0]);
  await reader.cancel();
  finish(run, new Response("x"));
  const r = await record();
  assert.equal(r.calls?.length, 2);
});

test("cancel reaches the binding's stream at once, with the same reason, and is recorded", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("cancel", env);
  const stream = (await run.track(() => env.AI.run(MODEL, { stream: true }))) as ReadableStream<Uint8Array>;
  const reader = stream.getReader();
  for (let i = 0; i < 3; i++) await reader.read(); // the first chunk (prompt 36), then 2 tokens
  const reason = new Error("app stopped");
  const cancelling = reader.cancel(reason);
  assert.equal(ai.sources[0]!.cancelled, reason, "the source saw the cancel before the app's cancel() resolved");
  await cancelling;
  finish(run, new Response("x"));
  const c = (await record()).calls![0]!;
  assert.ok(c.cancelled !== undefined && c.end === undefined, "cancelled, not ended");
  assert.deepEqual(c.usage, { inputTokens: 36, outputTokens: 2 }, "the deltas read so far, added up");
});

test("leaving the page: a forwarded stream cancelled by the runtime is clientGone, with bytesAtGone, and the cancel reaches the source", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("leave", env);
  const res = finish(run, await run.track(async () => new Response(run.watchFirstChunk((await env.AI.run(MODEL, { stream: true })) as ReadableStream))));
  const reader = res.body!.getReader();
  await reader.read();
  await reader.read();
  const reason = new Error("client left");
  const cancelling = reader.cancel(reason);
  assert.equal(ai.sources[0]!.cancelled, reason, "the cancel went straight through to the binding's stream");
  await cancelling;
  const r = await record();
  assert.equal(r.goneVia, "response cancelled");
  const c = r.calls![0]!;
  assert.ok(c.bytesAtGone! > 0, "bytes read before the client left");
  assert.equal(c.bytesAfterGone, 0);
  assert.ok(c.cancelled !== undefined);
});

test("leaving the page: request.signal aborts while the route keeps reading, bytes after are counted", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const ctl = new AbortController();
  const { run, record } = await marked("abort", env, { signal: ctl.signal });
  const stream = (await run.track(() => env.AI.run(MODEL, { stream: true }))) as ReadableStream<Uint8Array>;
  const reader = stream.getReader();
  await reader.read();
  ctl.abort();
  while (!(await reader.read()).done);
  finish(run, new Response("x"));
  const r = await record();
  assert.equal(r.goneVia, "request.signal abort");
  const c = r.calls![0]!;
  assert.ok(c.bytesAtGone! > 0 && c.bytesAfterGone! > 0 && c.end !== undefined, "the call ran on after the client left");
  assert.ok(c.textCharsAfterGone! > 0);
});

test("errors pass through unchanged: a rejected run, a sync throw, and a stream that errors", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("errors", env);
  const boom = new Error("5028: model deprecated");
  ai.fail = boom;
  await assert.rejects(run.track(() => env.AI.run(MODEL, { stream: true })), (e) => e === boom);
  ai.fail = null;
  const sync = new TypeError("bad inputs");
  ai.syncFail = sync;
  await assert.rejects(async () => run.track(() => env.AI.run(MODEL, {})), (e) => e === sync);
  ai.syncFail = null;
  const mid = new Error("stream broke");
  ai.bodyFail = mid;
  const stream = (await run.track(() => env.AI.run(MODEL, { stream: true }))) as ReadableStream;
  await assert.rejects(text(stream), (e) => e === mid);
  finish(run, new Response("x"));
  const r = await record();
  assert.deepEqual(r.calls!.map((c) => c.error), ["request failed", "request failed", "body failed"]);
});

test("an aborted call (its own signal fired) is 'aborted'", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("aborted", env);
  const ctl = new AbortController();
  ctl.abort();
  ai.fail = new Error("whatever the binding throws");
  await assert.rejects(run.track(() => env.AI.run(MODEL, { stream: true }, { signal: ctl.signal })));
  finish(run, new Response("x"));
  assert.equal((await record()).calls![0]!.error, "aborted");
});

test("a non-streamed answer: the very same object, done when it resolves, its token numbers read", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("once", env);
  const result = await run.track(() => env.AI.run(MODEL, { messages: [] }));
  assert.equal(result, ai.results[0], "the app gets the very object the binding returned");
  finish(run, new Response("x"));
  const c = (await record()).calls![0]!;
  assert.equal(c.kind, "binding");
  assert.ok(c.resolved !== undefined && c.firstBytes === c.resolved && c.end === c.resolved);
  assert.deepEqual({ format: c.format, usage: c.usage, textChars: c.textChars, bytes: c.bytes }, { format: "workers-ai", usage: { inputTokens: 36, outputTokens: 6 }, textChars: TEXT_CHARS, bytes: undefined });
});

test("unmarked: outside a marked request the binding answers with its very own result, nothing recorded", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  await marked("installs", env); // the binding is wrapped now
  const stream = await env.AI.run(MODEL, { stream: true });
  assert.equal(stream, ai.sources[0]!.stream, "the very same stream object, not a pass-through");
  const obj = await env.AI.run(MODEL, {});
  assert.equal(obj, ai.results[0]);
});

test("a marked and an unmarked request at the same time never cross-record; two marked keep apart", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  const a = await marked("a", env);
  const b = await marked("b", env);
  await Promise.all([
    a.run.track(async () => text((await env.AI.run(MODEL, { stream: true })) as ReadableStream)),
    (async () => text((await env.AI.run(MODEL, { stream: true })) as ReadableStream))(),
    b.run.track(async () => {
      await env.AI.run(MODEL, {});
      await env.AI.run(MODEL, {});
    }),
  ]);
  finish(a.run, new Response("x"));
  finish(b.run, new Response("x"));
  assert.equal((await a.record()).calls?.length, 1);
  assert.equal((await b.record()).calls?.length, 2);
  assert.equal(ai.calls, 4);
});

test("start() twice doesn't wrap twice; a new env with a new binding object is wrapped too", async () => {
  const ai = new FakeAi();
  const env = { AI: ai };
  await marked("one", env);
  const wrapped = (ai as unknown as { run: unknown }).run;
  const { run, record } = await marked("two", env);
  assert.equal((ai as unknown as { run: unknown }).run, wrapped, "the same wrapper, not a wrapper of it");
  await run.track(() => env.AI.run(MODEL, {}));
  finish(run, new Response("x"));
  assert.equal((await record()).calls?.length, 1, "one call, recorded once");
  const ai2 = new FakeAi();
  const env2 = { AI: ai2 };
  const m = await marked("three", env2);
  await m.run.track(() => env2.AI.run(MODEL, {}));
  finish(m.run, new Response("x"));
  assert.equal((await m.record()).calls?.length, 1);
});

test("only the bindings named are touched; other methods are left as they are", async () => {
  const ai = new FakeAi();
  const other = new FakeAi();
  const env = { AI: ai, OTHER: other };
  const before = { aiModels: ai.models, otherRun: other.run };
  await marked("named", env);
  assert.ok(Object.hasOwn(ai, "run"), "AI.run is wrapped on the binding object");
  assert.equal(other.run, before.otherRun, "OTHER isn't touched");
  assert.equal(Object.hasOwn(other, "run"), false);
  assert.equal(ai.models, before.aiModels, "AI's other methods aren't touched");
});

test("fail-open: a binding that can't be wrapped, or isn't there, is left alone and the record says so", async () => {
  const answer = { response: "fine" };
  const ai = Object.freeze({ run: async (_m: string, _i: object) => answer });
  const env = { AI: ai };
  const { run, record } = await marked("frozen", env, { aiBindings: ["AI", "MISSING"] });
  const r1 = await run.track(() => env.AI.run(MODEL, {}));
  assert.equal(r1, answer, "the app's call still works, untouched");
  finish(run, new Response("x"));
  const r = await record();
  assert.equal(r.calls, undefined, "nothing recorded");
  assert.deepEqual(r.problems, ["aiBindings: AI couldn't be wrapped; its calls aren't recorded", "aiBindings: env has no MISSING with a run() method; not recorded"]);
});

test("aiBindings alone doesn't patch fetch; a model name that looks like a secret is redacted", async () => {
  const realFetch = globalThis.fetch;
  const ai = new FakeAi();
  const env = { AI: ai };
  const { run, record } = await marked("nofetch", env);
  assert.equal(globalThis.fetch, realFetch, "fetch untouched without autoMarks");
  await run.track(() => env.AI.run("@cf/acme/sk-abcdefghijklmnopqrstuvwxyz", {}));
  await run.track(() => env.AI.run("a model with spaces", {}));
  finish(run, new Response("x"));
  const r = await record();
  assert.deepEqual(r.calls!.map((c) => c.model), ["@cf/acme/:redacted", "?"]);
});
