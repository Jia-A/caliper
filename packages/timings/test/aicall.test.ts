// run.aiCall(name, fn): the app labels its own AI call (an SDK, a binding Caliper doesn't wrap, a
// socket), recorded under calls with ai: true, with no autoMarks needed. A returned Response,
// ReadableStream or async iterable is timed to its first chunk and end, read only as the app
// reads it. Local only. `npm test`.

import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { finish, MemoryStore, start, type CaliperRun, type TimingRecord } from "../src/fetch.ts";
import { createTimings } from "../src/node.ts";

const TOKEN = "aicall-test-token";
const STAMP = (run: string) => ({ "x-caliper-run": run, "x-caliper-token": TOKEN });
const enc = new TextEncoder();
const EVENTS = ['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n', 'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\n', "data: [DONE]\n\n"];

async function marked(id: string) {
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const run = (await start(new Request("https://app.example/x", { headers: STAMP(id) }), { token: TOKEN, store, defer: (p) => void deferred.push(p) })) as CaliperRun;
  assert.ok(run);
  const record = async (): Promise<TimingRecord> => {
    let seen = -1;
    while (seen !== deferred.length) {
      seen = deferred.length;
      await Promise.all(deferred);
      await sleep(300);
    }
    return (await store.get(id))!;
  };
  return { run, record };
}

// A source that counts its pulls.
function source(chunks: (Uint8Array | string)[]) {
  const s = { pulls: 0, cancelled: undefined as unknown, stream: null as unknown as ReadableStream };
  let i = 0;
  s.stream = new ReadableStream(
    {
      async pull(c) {
        s.pulls++;
        await sleep(1);
        if (i < chunks.length) c.enqueue(chunks[i++]);
        else c.close();
      },
      cancel: (r) => void (s.cancelled = r),
    },
    { highWaterMark: 0 },
  );
  return s;
}

test("a whole answer: the very same value, recorded with name, ai, start, resolved and end", async () => {
  const { run, record } = await marked("whole");
  const answer = { text: "never recorded" };
  const got = await run.aiCall("draftReply", async () => {
    await sleep(5);
    return answer;
  });
  assert.equal(got, answer);
  finish(run, new Response("x"));
  const r = await record();
  const c = r.calls![0]!;
  assert.deepEqual({ n: c.n, kind: c.kind, name: c.name, ai: c.ai }, { n: 1, kind: "manual", name: "draftReply", ai: true });
  assert.ok(c.start <= c.resolved! && c.end === c.resolved && c.firstBytes === c.resolved);
  assert.equal(r.marks.call1Start, c.start);
  assert.equal(r.marks.call1End, c.resolved);
  assert.ok(!JSON.stringify(r).includes("never recorded"));
});

test("a Response: the same object; its event stream's first chunk, end, bytes and tokens", async () => {
  const { run, record } = await marked("response");
  const src = source(EVENTS.map((e) => enc.encode(e)));
  const res = new Response(src.stream, { headers: { "content-type": "text/event-stream" } });
  const got = await run.aiCall("model", async () => res);
  assert.equal(got, res, "the very same Response");
  assert.equal(await got.text(), EVENTS.join(""));
  finish(run, new Response("x"));
  const c = (await record()).calls![0]!;
  assert.ok(c.resolved! <= c.firstBytes! && c.firstBytes! <= c.end!);
  assert.deepEqual({ bytes: c.bytes, format: c.format, usage: c.usage, textChars: c.textChars }, { bytes: enc.encode(EVENTS.join("")).length, format: "openai-chat", usage: { inputTokens: 5, outputTokens: 1 }, textChars: 2 });
});

test("a ReadableStream: returned as an equivalent stream that reads only when read; new Response(it) records first chunk and end", async () => {
  const { run, record } = await marked("stream");
  const src = source(EVENTS.map((e) => enc.encode(e)));
  const stream = await run.aiCall("model", async () => src.stream);
  await sleep(20);
  assert.equal(src.pulls, 0, "nothing read before the app reads");
  const res = finish(run, new Response(stream as ReadableStream));
  assert.equal(await res.text(), EVENTS.join(""));
  const c = (await record()).calls![0]!;
  assert.ok(c.firstBytes !== undefined && c.end !== undefined && c.firstBytes <= c.end);
  assert.equal(c.format, "openai-chat");
});

test("an async iterable: the same object; first chunk and end timed, next() called only as the app iterates; break is a cancel", async () => {
  const { run, record } = await marked("iter");
  let nexts = 0;
  const sdkStream = {
    controller: "kept",
    async *[Symbol.asyncIterator]() {
      for (const t of ["a", "b", "c"]) {
        nexts++;
        await sleep(2);
        yield { delta: t };
      }
    },
  };
  const got = await run.aiCall("model", async () => sdkStream);
  assert.equal(got, sdkStream, "the same object");
  assert.equal(got.controller, "kept");
  assert.equal(nexts, 0);
  for await (const _ of got) break;
  assert.equal(nexts, 1, "one next() for one chunk");
  const again = await run.aiCall("second", async () => ({
    async *[Symbol.asyncIterator]() {
      yield "xy";
      yield "z";
    },
  }));
  let all = "";
  for await (const s of again) all += s;
  assert.equal(all, "xyz");
  finish(run, new Response("x"));
  const [c1, c2] = (await record()).calls!;
  assert.ok(c1!.firstBytes !== undefined && c1!.cancelled !== undefined && c1!.end === undefined, "first: a chunk, then a cancel");
  assert.ok(c2!.firstBytes !== undefined && c2!.end !== undefined && c2!.bytes === 3, "second: ran to its end, 3 bytes of strings");
});

test("errors pass through unchanged and are recorded; a name that isn't one is '?'", async () => {
  const { run, record } = await marked("errors");
  const boom = new Error("rate limited");
  await assert.rejects(run.aiCall("model", async () => Promise.reject(boom)), (e) => e === boom);
  const sync = new TypeError("bad");
  assert.throws(() => run.aiCall("model", () => {
    throw sync;
  }), (e) => e === sync);
  const plain = run.aiCall("bad name!", () => 42);
  assert.equal(plain, 42, "a value that isn't a promise comes back as it is");
  finish(run, new Response("x"));
  const r = await record();
  assert.deepEqual(r.calls!.map((c) => [c.name, c.error]), [["model", "request failed"], ["model", "request failed"], ["?", undefined]]);
  assert.ok(r.problems?.includes('aiCall: name "bad name!" rejected — use a letter, then up to 63 letters, digits or _; recorded as "?"'));
});

test("node adapter: aiCall records with no autoMarks, saved when the response closes", async () => {
  const store = new MemoryStore();
  const timings = createTimings({ token: TOKEN, store });
  const app = createServer(async (req, res) => {
    const run = await timings.start(req, res);
    const answer = run ? await run.aiCall("model", async () => ({ ok: true })) : { ok: true };
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: (app.address() as AddressInfo).port, path: "/", headers: STAMP("node-aicall") }, (res) => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", reject);
    req.end();
  });
  await sleep(100);
  app.close();
  const r = (await store.get("node-aicall"))!;
  assert.equal(r.calls?.[0]?.kind, "manual");
  assert.equal(r.calls?.[0]?.name, "model");
});
