// Client disconnect: clientGone / goneVia on the record, and for AI calls still open at that moment,
// bytesAtGone, bytesAfterGone and endAfterGoneMs. Node adapter (response close before it finished)
// and fetch adapter (request.signal abort, counted only while the response wasn't finished).
// Upstream on this machine: localhost is in aiHosts. No external calls. Run with `npm test`.

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { finish, MemoryStore, start, uninstallAutoMarks, type TimingRecord } from "../src/fetch.ts";
import { createTimings } from "../src/node.ts";

const TOKEN = "disconnect-test-token";
const STAMP = (run: string) => ({ "x-caliper-run": run, "x-caliper-token": TOKEN });
const NO_DETECTION = "can't detect client disconnect on this runtime";
const WORKERS_UNCONFIRMED = "client disconnect not confirmed on Workers: needs compatibility date 2026-11-17 or later, or enable_request_signal (pass requestSignal: true once it's on)";
const LATE_ABORT = "request.signal aborted after the response was returned; not counted (Caliper can't see when that body finished)";
const servers: { close(): void }[] = [];
after(() => servers.forEach((s) => s.close()));
afterEach(() => void uninstallAutoMarks());

// An upstream whose /stream sends "one", then one more chunk ("two", "three") per release().
async function upstream() {
  let permits = 0;
  let wake: (() => void) | null = null;
  const up = {
    ai: "",
    sent: 0,
    release() {
      permits++;
      const w = wake;
      wake = null;
      w?.();
    },
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    for await (const _ of req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [i, chunk] of ["one", "two", "three"].entries()) {
      while (permits < i) await new Promise<void>((r) => (wake = r));
      if (res.destroyed) return;
      res.write(chunk);
      up.sent = i + 1;
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (server.closeAllConnections(), server.close()) });
  up.ai = `http://localhost:${(server.address() as AddressInfo).port}/stream`;
  return up;
}

// A node:http app with autoMarks whose route streams the AI reply on to the client. forward: the
// route aborts its AI call when its own client leaves (what an app should do).
async function nodeApp(up: { ai: string }, { forward }: { forward: boolean }) {
  const store = new MemoryStore();
  const timings = createTimings({ token: TOKEN, store, autoMarks: true, aiHosts: ["localhost"] });
  const routeDone: Promise<void>[] = [];
  const app = createServer(async (req, res) => {
    if (await timings.handle(req, res)) return;
    const run = await timings.start(req, res);
    res.on("error", () => {});
    const route = async () => {
      const controller = new AbortController();
      if (forward) res.on("close", () => !res.writableFinished && controller.abort());
      const ai = await fetch(up.ai, { signal: controller.signal });
      res.writeHead(200, { "content-type": "text/plain" });
      try {
        for await (const chunk of ai.body as unknown as AsyncIterable<Uint8Array>) if (!res.destroyed) res.write(chunk);
      } catch {
        // aborted: the route stops
      }
      res.end();
    };
    let done!: () => void;
    routeDone.push(new Promise<void>((r) => (done = r)));
    await (run ? run.track(route) : route());
    done();
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (app.closeAllConnections(), app.close()) });
  return { store, port: (app.address() as AddressInfo).port, routeDone };
}

// A client that reads the first chunk, then leaves (leave: true) or reads to the end.
function client(port: number, id: string, { leave }: { leave: boolean }) {
  return new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/", headers: STAMP(id) }, (res) => {
      let text = "";
      res.on("data", (c) => {
        text += c;
        if (leave) {
          req.destroy();
          resolve(text);
        }
      });
      res.on("end", () => resolve(text));
      res.on("error", () => resolve(text));
    });
    req.on("error", (err) => (leave ? undefined : reject(err)));
    req.end();
  });
}

const settled = async (store: MemoryStore, id: string) => {
  await sleep(400); // the final save, and a re-save at most 250 ms later
  const r = await store.get(id);
  assert.ok(r, "a record was saved");
  return r;
};

test("node: the client leaves mid-stream while the route keeps reading the AI stream", async () => {
  const up = await upstream();
  const { store, port, routeDone } = await nodeApp(up, { forward: false });
  assert.equal(await client(port, "keepsreading", { leave: true }), "one");
  await sleep(100); // the server notices the close
  up.release();
  up.release();
  await Promise.all(routeDone);
  const r = await settled(store, "keepsreading");
  assert.equal(typeof r.clientGone, "number");
  assert.equal(r.goneVia, "response closed before it finished (node:http)");
  const c = r.calls![0]!;
  assert.equal(c.bytesAtGone, 3, "the app had read 'one' when the client left");
  assert.equal(c.bytesAfterGone, "twothree".length, "the AI kept streaming after the client left");
  assert.equal(typeof c.end, "number");
  assert.equal(c.endAfterGoneMs, c.end! - r.clientGone!);
  assert.ok(c.endAfterGoneMs! >= 0);
});

test("node: the route forwards the abort, so the AI body stops with nothing read after the client left", async () => {
  const up = await upstream();
  const { store, port, routeDone } = await nodeApp(up, { forward: true });
  assert.equal(await client(port, "forwards", { leave: true }), "one");
  await Promise.all(routeDone);
  const r = await settled(store, "forwards");
  assert.equal(typeof r.clientGone, "number");
  const c = r.calls![0]!;
  assert.equal(c.error, "aborted");
  assert.equal(c.bytesAtGone, 3);
  assert.equal(c.bytesAfterGone, 0);
  assert.equal(c.endAfterGoneMs, c.errorAt! - r.clientGone!);
  assert.equal(up.sent, 1, "the upstream never sent more");
});

test("node: a normal finish records no clientGone", async () => {
  const up = await upstream();
  const { store, port, routeDone } = await nodeApp(up, { forward: false });
  const reading = client(port, "normal", { leave: false });
  await sleep(50);
  up.release();
  up.release();
  assert.equal(await reading, "onetwothree");
  await Promise.all(routeDone);
  const r = await settled(store, "normal");
  assert.equal(r.clientGone, undefined);
  assert.equal(r.goneVia, undefined);
  assert.equal(r.calls![0]!.bytesAtGone, undefined);
  assert.equal(r.problems, undefined);
});

// The fetch adapter, with a request whose signal the test controls.
async function fetchRun(id: string, extra: { requestSignal?: boolean; signal?: AbortSignal | null } = {}) {
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const controller = new AbortController();
  let request = new Request("https://app.example/generate", { method: "POST", headers: STAMP(id), signal: controller.signal });
  if (extra.signal === null) {
    // A runtime whose Request has no signal.
    const real = request;
    request = new Proxy(real, {
      get(target, prop) {
        if (prop === "signal") return undefined;
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  }
  const run = await start(request, {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    ...(extra.requestSignal !== undefined && { requestSignal: extra.requestSignal }),
  });
  assert.ok(run);
  const record = async (): Promise<TimingRecord> => {
    await sleep(300);
    await Promise.all(deferred);
    return (await store.get(id))!;
  };
  return { run, controller, record };
}

const slowStream = () => {
  const enc = new TextEncoder();
  let push!: (s: string | null) => void;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      push = (s) => (s === null ? c.close() : c.enqueue(enc.encode(s)));
    },
  });
  return { stream, push: (s: string | null) => push(s) };
};

test("fetch: an abort before the response is returned counts", async () => {
  const { run, controller, record } = await fetchRun("beforefinish");
  await sleep(20);
  controller.abort();
  finish(run, new Response("late"));
  const r = await record();
  assert.equal(typeof r.clientGone, "number");
  assert.equal(r.goneVia, "request.signal abort");
});

test("fetch: an abort while a watched stream is still open counts", async () => {
  const { run, controller, record } = await fetchRun("midstream");
  const { stream, push } = slowStream();
  const response = finish(run, new Response(run.watchFirstChunk(stream)));
  const reader = response.body!.getReader();
  push("first");
  await reader.read();
  controller.abort();
  push(null);
  while (!(await reader.read()).done);
  const r = await record();
  assert.equal(typeof r.clientGone, "number");
  assert.equal(r.goneVia, "request.signal abort");
});

test("fetch: an abort after a watched stream finished (Deno's legacy abort) doesn't count", async () => {
  const { run, controller, record } = await fetchRun("lateabort");
  const { stream, push } = slowStream();
  const response = finish(run, new Response(run.watchFirstChunk(stream)));
  const reader = response.body!.getReader();
  push("all");
  push(null);
  while (!(await reader.read()).done);
  await sleep(10);
  controller.abort();
  const r = await record();
  assert.equal(r.clientGone, undefined);
  assert.equal(r.problems, undefined);
});

test("fetch: an abort after an unwatched body was returned isn't counted, and the record says why", async () => {
  const { run, controller, record } = await fetchRun("unwatched");
  finish(run, new Response("plain body"));
  await sleep(10);
  controller.abort();
  const r = await record();
  assert.equal(r.clientGone, undefined);
  assert.ok(r.problems?.includes(LATE_ABORT), JSON.stringify(r.problems));
});

test("fetch: a runtime with no request.signal records nothing and says it can't detect a disconnect", async () => {
  const { run, record } = await fetchRun("nosignal", { signal: null });
  finish(run, new Response("ok"));
  const r = await record();
  assert.equal(r.clientGone, undefined);
  assert.ok(r.problems?.includes(NO_DETECTION), JSON.stringify(r.problems));
});

// Runs fn with globalThis.navigator replaced, then puts the original back.
async function asWorkers(fn: () => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Cloudflare-Workers" }, configurable: true, writable: true });
  try {
    await fn();
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

test("fetch on Workers: no clientGone adds the 'not confirmed' line, unless requestSignal: true", async () => {
  await asWorkers(async () => {
    const plain = await fetchRun("workers1");
    finish(plain.run, new Response("ok"));
    assert.ok((await plain.record()).problems?.includes(WORKERS_UNCONFIRMED));

    const confirmed = await fetchRun("workers2", { requestSignal: true });
    finish(confirmed.run, new Response("ok"));
    assert.equal((await confirmed.record()).problems, undefined);

    // When the abort does fire, there's nothing to confirm.
    const gone = await fetchRun("workers3");
    gone.controller.abort();
    finish(gone.run, new Response("ok"));
    const r = await gone.record();
    assert.equal(typeof r.clientGone, "number");
    assert.ok(!r.problems?.includes(WORKERS_UNCONFIRMED), JSON.stringify(r.problems));
  });
});

test("fetch: autoMarks AI call open at the abort gets bytesAtGone, then bytesAfterGone when it ends", async () => {
  const up = await upstream();
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const controller = new AbortController();
  const run = (await start(new Request("https://app.example/g", { method: "POST", headers: STAMP("fetchai"), signal: controller.signal }), {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    autoMarks: true,
    aiHosts: ["localhost"],
    asyncLocalStorage: AsyncLocalStorage,
  }))!;
  await run.track(async () => {
    const ai = await fetch(up.ai);
    const reader = ai.body!.getReader();
    await reader.read(); // "one"
    controller.abort(); // the client leaves; the route keeps reading
    up.release();
    up.release();
    while (!(await reader.read()).done);
  });
  finish(run, new Response("done"));
  await sleep(400);
  await Promise.all(deferred);
  const r = (await store.get("fetchai"))!;
  const c = r.calls![0]!;
  assert.equal(c.bytesAtGone, 3);
  assert.equal(c.bytesAfterGone, 8);
  assert.equal(c.endAfterGoneMs, c.end! - r.clientGone!);
});

test("an AI call stopped by its own signal is 'aborted' even when the abort reason isn't an AbortError (Next.js: ResponseAborted)", async () => {
  const up = await upstream();
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const run = (await start(new Request("https://app.example/g", { method: "POST", headers: STAMP("customreason") }), {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    autoMarks: true,
    aiHosts: ["localhost"],
    asyncLocalStorage: AsyncLocalStorage,
  }))!;
  await run.track(async () => {
    const controller = new AbortController();
    const ai = await fetch(up.ai, { signal: controller.signal });
    const reader = ai.body!.getReader();
    await reader.read();
    const reason = new Error("client left");
    reason.name = "ResponseAborted"; // what Next.js 16 aborts request.signal with
    controller.abort(reason);
    await assert.rejects(reader.read(), (err) => err === reason);
  });
  finish(run, new Response("done"));
  await sleep(300);
  await Promise.all(deferred);
  assert.equal((await store.get("customreason"))!.calls![0]!.error, "aborted");
});

// A fetch-adapter route with autoMarks that pipes its AI call's body through watchFirstChunk, as a
// Worker does. The test plays the runtime: it reads the response and cancels it when the client
// leaves, and fires request.signal itself, in the order a runtime does.
async function pipedRoute(id: string) {
  const up = await upstream();
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const controller = new AbortController();
  const run = (await start(new Request("https://app.example/g", { method: "POST", headers: STAMP(id), signal: controller.signal }), {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    autoMarks: true,
    aiHosts: ["localhost"],
    asyncLocalStorage: AsyncLocalStorage,
    requestSignal: true,
  }))!;
  const ai = await run.track(() => fetch(up.ai));
  const response = finish(run, new Response(run.watchFirstChunk(ai.body!)));
  const reader = response.body!.getReader();
  await reader.read(); // "one" reached the client
  const record = async (): Promise<TimingRecord> => {
    await sleep(400);
    await Promise.all(deferred);
    return (await store.get(id))!;
  };
  return { up, controller, reader, record };
}

test("fetch: the runtime cancelling a watched response is the client leaving (response cancelled), noted before the AI body is cancelled", async () => {
  // Cloudflare Workers' order (wrangler dev 4.172.1): the response is cancelled, request.signal fires 0-5 ms later.
  const { controller, reader, record } = await pipedRoute("respcancel");
  await reader.cancel();
  await sleep(5);
  controller.abort();
  const r = await record();
  assert.equal(r.goneVia, "response cancelled");
  assert.equal(r.clientGone, r.goneSignals!.responseCancelled);
  assert.equal(typeof r.goneSignals!.requestSignal, "number");
  assert.ok(r.goneSignals!.requestSignal! >= r.goneSignals!.responseCancelled!, JSON.stringify(r.goneSignals));
  const c = r.calls![0]!;
  assert.equal(c.bytesAtGone, 3, "the AI body was still open when the client left");
  assert.equal(typeof c.cancelled, "number");
  assert.equal(c.bytesAfterGone, 0);
  assert.equal(c.endAfterGoneMs, c.cancelled! - r.clientGone!);
});

test("fetch: request.signal first, then the response cancelled: clientGone is the earliest, both kept", async () => {
  const { controller, reader, record } = await pipedRoute("signalfirst");
  controller.abort();
  await sleep(5);
  await reader.cancel();
  const r = await record();
  assert.equal(r.goneVia, "request.signal abort");
  assert.equal(r.clientGone, r.goneSignals!.requestSignal);
  assert.ok(r.goneSignals!.responseCancelled! >= r.goneSignals!.requestSignal!, JSON.stringify(r.goneSignals));
  assert.equal(r.calls![0]!.bytesAtGone, 3);
});

test("fetch: a watched response read to its end records no clientGone and no goneSignals", async () => {
  const { up, reader, record } = await pipedRoute("readtoend");
  up.release();
  up.release();
  while (!(await reader.read()).done);
  const r = await record();
  assert.equal(r.clientGone, undefined);
  assert.equal(r.goneSignals, undefined);
});
