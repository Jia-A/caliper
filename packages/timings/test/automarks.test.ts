// autoMarks: every outgoing fetch() a marked request makes, timed with no manual marks. Run against
// an upstream on this machine (127.0.0.1 is a plain host, localhost is listed in aiHosts so its
// calls are "likely AI provider" and get their body tracked). No external calls. Run with `npm test`.

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { finish, MemoryStore, start, uninstallAutoMarks, type CaliperRun, type TimingRecord } from "../src/fetch.ts";
import { createTimings } from "../src/node.ts";
import { redactPath } from "../src/autoMarks.ts";
import { UpstashStore } from "../src/upstash.ts";

const TOKEN = "automarks-test-token";
const STAMP = (run: string) => ({ "x-caliper-run": run, "x-caliper-token": TOKEN });
const servers: { close(): void }[] = [];
after(() => servers.forEach((s) => s.close()));
afterEach(() => void uninstallAutoMarks());

// The upstream. /json answers JSON; /fail answers 503; /stream sends "one", then waits for the
// test to call release() before each next chunk ("two", "three"), so a test knows exactly which
// chunks have left the server.
type Upstream = { plain: string; ai: string; release(): void; sent: number; hits: string[] };
async function upstream(): Promise<Upstream> {
  // release() grants one more chunk; a grant made before the server is waiting isn't lost.
  let permits = 0;
  let wake: (() => void) | null = null;
  const permit = async (i: number) => {
    while (permits < i) await new Promise<void>((r) => (wake = r));
  };
  const up: Upstream = {
    plain: "",
    ai: "",
    sent: 0,
    hits: [],
    release: () => {
      permits++;
      const w = wake;
      wake = null;
      w?.();
    },
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    up.hits.push(`${req.method} ${req.url}`);
    for await (const _ of req);
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/json") return res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    if (path === "/fail") return res.writeHead(503, { "content-type": "text/plain", "x-up": "yes" }).end("upstream down");
    if (path === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [i, chunk] of ["one", "two", "three"].entries()) {
        if (i > 0) await permit(i);
        res.write(chunk);
        up.sent = i + 1;
      }
      return res.end();
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (server.closeAllConnections(), server.close()) });
  const port = (server.address() as AddressInfo).port;
  up.plain = `http://127.0.0.1:${port}`;
  up.ai = `http://localhost:${port}`;
  return up;
}

// A marked run from the fetch adapter, with Node's AsyncLocalStorage, and a way to wait for every save.
async function marked(id: string, store = new MemoryStore(), extra: { aiHosts?: string[] } = {}) {
  const deferred: Promise<void>[] = [];
  const run = await start(new Request("https://app.example/generate", { method: "POST", headers: STAMP(id) }), {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    autoMarks: true,
    aiHosts: extra.aiHosts ?? ["localhost"],
    asyncLocalStorage: AsyncLocalStorage,
  });
  assert.ok(run, "the request is marked");
  // Every save, including re-saves scheduled up to 250 ms later.
  const settle = async () => {
    let seen = -1;
    for (let round = 0; seen !== deferred.length; round++) {
      if (round === 10) assert.fail("saves never stopped: each save started another (a store call recorded as an app call?)");
      seen = deferred.length;
      await Promise.all(deferred);
      await sleep(300);
    }
  };
  const record = async () => {
    await settle();
    const r = await store.get(id);
    assert.ok(r, "a record was saved");
    return r;
  };
  return { run: run as CaliperRun, store, record, settle };
}

const readAll = async (body: ReadableStream<Uint8Array>) => {
  let text = "";
  const dec = new TextDecoder();
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) text += dec.decode(chunk, { stream: true });
  return text;
};

test("calls are recorded in order with method, host, path, label, times, status and bytes", async () => {
  const up = await upstream();
  const { run, record } = await marked("order");
  await run.track(async () => {
    const a = await fetch(`${up.plain}/json?user=alice&key=abc123`);
    assert.equal(await a.text(), '{"ok":true}');
    const b = await fetch(`${up.ai}/stream`, { method: "POST", body: "{}" });
    const reading = readAll(b.body!);
    up.release();
    up.release();
    assert.equal(await reading, "onetwothree");
  });
  finish(run, new Response("done"));
  const r = await record();
  assert.equal(r.calls?.length, 2);
  const [c1, c2] = r.calls!;
  assert.deepEqual(
    { n: c1!.n, method: c1!.method, host: c1!.host, path: c1!.path, ai: c1!.ai, status: c1!.status, bodyTracked: c1!.bodyTracked },
    { n: 1, method: "GET", host: new URL(up.plain).host, path: "/json", ai: false, status: 200, bodyTracked: false },
  );
  assert.equal(c1!.end, undefined, "a plain call's body isn't tracked, so it has no end");
  assert.equal(c1!.bytes, undefined);
  assert.deepEqual(
    { n: c2!.n, method: c2!.method, host: c2!.host, path: c2!.path, ai: c2!.ai, status: c2!.status, bodyTracked: c2!.bodyTracked, bytes: c2!.bytes },
    { n: 2, method: "POST", host: new URL(up.ai).host, path: "/stream", ai: true, status: 200, bodyTracked: true, bytes: "onetwothree".length },
  );
  assert.ok(c1!.start <= c1!.headers! && c1!.headers! <= c2!.start, "call 1 headers before call 2 starts");
  assert.ok(c2!.start <= c2!.headers! && c2!.headers! <= c2!.end!, "start ≤ headers ≤ end");
  assert.equal(c2!.cancelled, undefined);
  // The same span format as manual marks: callN = sent → headers; callNBody = headers → body done.
  assert.equal(r.marks.call1Start, c1!.start);
  assert.equal(r.marks.call1End, c1!.headers);
  assert.equal(r.marks.call1BodyStart, undefined);
  assert.equal(r.marks.call2Start, c2!.start);
  assert.equal(r.marks.call2End, c2!.headers);
  assert.equal(r.marks.call2BodyStart, c2!.headers);
  assert.equal(r.marks.call2BodyEnd, c2!.end);
});

test("query strings and fragments never reach the record", async () => {
  const up = await upstream();
  const { run, record } = await marked("query");
  await run.track(async () => {
    await (await fetch(`${up.plain}/json?token=SECRETVALUE&q=hello#frag`)).text();
  });
  finish(run, new Response("done"));
  const stored = JSON.stringify(await record());
  for (const leak of ["SECRETVALUE", "token=", "hello", "?", "frag"]) {
    assert.ok(!stored.includes(leak), `${JSON.stringify(leak)} isn't in the record: ${stored}`);
  }
  assert.match(stored, /"path":"\/json"/);
});

test("credentials in the URL never reach the record", async () => {
  // Node's fetch refuses a URL with credentials before sending it, so a stand-in fetch answers.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("ok")) as typeof fetch;
  try {
    const { run, record } = await marked("creds");
    await run.track(async () => (await fetch("http://u5er:pa55word@127.0.0.1:9/creds?key=k3y")).text());
    finish(run, new Response("done"));
    const stored = JSON.stringify(await record());
    for (const leak of ["u5er", "pa55word", "k3y", "?"]) assert.ok(!stored.includes(leak), `${JSON.stringify(leak)} isn't in the record: ${stored}`);
    assert.match(stored, /"host":"127.0.0.1:9","path":"\/creds"/);
  } finally {
    uninstallAutoMarks();
    globalThis.fetch = realFetch;
  }
});

test("a streamed AI response reaches the app chunk by chunk, and Caliper never reads ahead", async () => {
  const up = await upstream();
  const { run, record } = await marked("stream");
  await run.track(async () => {
    const res = await fetch(`${up.ai}/stream`);
    const reader = res.body!.getReader();
    const first = await Promise.race([reader.read(), sleep(2000).then(() => "timeout" as const)]);
    assert.notEqual(first, "timeout", "the first chunk arrived while the server was still holding the rest");
    assert.equal(new TextDecoder().decode((first as { value: Uint8Array }).value), "one");
    assert.equal(up.sent, 1, "the server had sent only the first chunk");
    // Let the server send "two", but don't read it: Caliper mustn't read it either.
    up.release();
    await sleep(100);
    assert.equal(up.sent, 2);
    finish(run, new Response("done"));
    const mid = await record();
    assert.equal(mid.calls?.[0]?.bytes, 3, "only the chunk the app read has been counted");
    assert.equal(mid.calls?.[0]?.end, undefined);
    // Now read the rest.
    up.release();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    assert.equal(rest, "twothree");
  });
  const r = await record();
  assert.equal(r.calls?.[0]?.bytes, "onetwothree".length);
  assert.equal(typeof r.calls?.[0]?.end, "number");
});

test("the app cancelling the body is recorded with the bytes it had read", async () => {
  const up = await upstream();
  const { run, record } = await marked("cancel");
  await run.track(async () => {
    const res = await fetch(`${up.ai}/stream`);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("enough");
  });
  finish(run, new Response("done"));
  const c = (await record()).calls![0]!;
  assert.equal(c.bytes, 3);
  assert.equal(typeof c.cancelled, "number");
  assert.equal(c.end, undefined, "cancelled is not finished");
  const r = await record();
  assert.equal(r.marks.call1BodyEnd, c.cancelled, "the body span ends at the cancel");
});

test("non-2xx responses pass through unchanged and are recorded with their status", async () => {
  const up = await upstream();
  const { run, record } = await marked("non2xx");
  for (const base of [up.plain, up.ai]) {
    const plain = await fetch(`${base}/fail`); // outside track(): not recorded, passed straight through
    const tracked = await run.track(() => fetch(`${base}/fail`));
    assert.equal(tracked.status, plain.status);
    assert.equal(tracked.statusText, plain.statusText);
    assert.equal(tracked.ok, false);
    assert.equal(tracked.headers.get("x-up"), "yes");
    assert.equal(tracked.url, plain.url);
    assert.equal(tracked.redirected, plain.redirected);
    assert.equal(tracked.type, plain.type);
    assert.equal(await tracked.text(), await plain.text());
  }
  finish(run, new Response("done"));
  assert.deepEqual((await record()).calls?.map((c) => c.status), [503, 503]);
});

test("the app gets the very same Response and the very same error the real fetch gave", async () => {
  const realFetch = globalThis.fetch;
  const boom = new TypeError("fetch failed (test)");
  const answers: Record<string, Response> = {};
  globalThis.fetch = (async (input: Request | string | URL) => {
    const url = String(input);
    if (url.includes("/reject")) throw boom;
    return (answers[url] = new Response("body", { status: 418 }));
  }) as typeof fetch;
  try {
    const { run, record } = await marked("identity");
    await run.track(async () => {
      const plain = await fetch("http://127.0.0.1:9/teapot");
      assert.equal(plain, answers["http://127.0.0.1:9/teapot"], "the same Response object (plain call)");
      const ai = await fetch("http://localhost:9/teapot");
      assert.equal(ai, answers["http://localhost:9/teapot"], "the same Response object (AI call)");
      assert.equal(await ai.text(), "body");
      await assert.rejects(fetch("http://localhost:9/reject"), (err) => err === boom);
    });
    finish(run, new Response("done"));
    const calls = (await record()).calls!;
    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.error, "request failed");
    assert.equal(calls[2]!.headers, undefined);
    assert.equal(typeof calls[2]!.errorAt, "number");
  } finally {
    uninstallAutoMarks();
    globalThis.fetch = realFetch;
  }
});

test("instrumentation that throws leaves the app's fetch exactly as it would be", async () => {
  const up = await upstream();
  // aiHosts is read on every call; this one throws when read.
  const hostile = new Proxy([] as string[], {
    get() {
      throw new Error("instrumentation fault (test)");
    },
  });
  const { run } = await marked("throws", new MemoryStore(), { aiHosts: hostile });
  const res = await run.track(() => fetch(`${up.ai}/json`));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"ok":true}');
});

test("a Response that can't be wrapped (frozen) is returned untouched, and the record says the body wasn't tracked", async () => {
  const realFetch = globalThis.fetch;
  let given: Response | undefined;
  globalThis.fetch = (async () => (given = Object.freeze(new Response("frozen body")))) as typeof fetch;
  try {
    const { run, record } = await marked("frozen");
    const res = await run.track(() => fetch("http://localhost:9/frozen"));
    assert.equal(res, given);
    assert.equal(await res.text(), "frozen body");
    finish(run, new Response("done"));
    const r = await record();
    assert.equal(r.calls?.[0]?.bodyTracked, false);
    assert.equal(r.calls?.[0]?.status, 200);
    assert.ok(r.problems?.some((p) => p === "call 1: body not tracked (the response couldn't be wrapped)"), JSON.stringify(r.problems));
  } finally {
    uninstallAutoMarks();
    globalThis.fetch = realFetch;
  }
});

test("clone() works as it does untracked, and both copies get the whole body", async () => {
  const up = await upstream();
  const { run, record } = await marked("clone");
  await run.track(async () => {
    // Clone before reading.
    const res = await fetch(`${up.ai}/json`);
    const copy = res.clone();
    assert.equal(await copy.text(), '{"ok":true}');
    assert.deepEqual(await res.json(), { ok: true });
    // Clone after reading throws, as it does untracked.
    const native = await fetch(`${up.plain}/json`);
    await native.text();
    const nativeErr = (() => { try { native.clone(); } catch (e) { return e; } })();
    const used = await fetch(`${up.ai}/json`);
    await used.text();
    const trackedErr = (() => { try { used.clone(); } catch (e) { return e; } })();
    assert.ok(nativeErr instanceof TypeError);
    assert.ok(trackedErr instanceof TypeError, "clone() of a read body throws TypeError, like untracked");
  });
  finish(run, new Response("done"));
  const calls = (await record()).calls!.filter((c) => c.ai);
  assert.equal(calls[0]!.bytes, '{"ok":true}'.length, "the original's read is what's counted");
});

test("bodyUsed reads the same as untracked at every step", async () => {
  const up = await upstream();
  const { run } = await marked("bodyused");
  await run.track(async () => {
    const native = await fetch(`${up.plain}/json`);
    const tracked = await fetch(`${up.ai}/json`);
    assert.equal(tracked.bodyUsed, native.bodyUsed);
    assert.equal(tracked.bodyUsed, false);
    // Reading `body` alone doesn't use it.
    void native.body;
    void tracked.body;
    assert.equal(tracked.bodyUsed, native.bodyUsed);
    assert.equal(tracked.bodyUsed, false);
    await native.body!.getReader().read();
    await tracked.body!.getReader().read();
    assert.equal(tracked.bodyUsed, native.bodyUsed);
    assert.equal(tracked.bodyUsed, true);
    // A second text() rejects with TypeError in both.
    await assert.rejects(native.text(), TypeError);
    await assert.rejects(tracked.text(), TypeError);
  });
});

test("a BYOB reader works on a tracked body, as it does on fetch's own", async () => {
  const up = await upstream();
  const { run } = await marked("byob");
  await run.track(async () => {
    const res = await fetch(`${up.ai}/json`);
    const reader = res.body!.getReader({ mode: "byob" });
    let text = "";
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(64));
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    assert.equal(text, '{"ok":true}');
  });
});

test("two concurrent marked requests keep their calls apart, and unmarked calls aren't recorded", async () => {
  const up = await upstream();
  const a = await marked("concA");
  const b = await marked("concB");
  await Promise.all([
    a.run.track(async () => {
      await (await fetch(`${up.plain}/json?who=a1`)).text();
      await sleep(20);
      await (await fetch(`${up.plain}/fail?who=a2`)).text();
    }),
    b.run.track(async () => {
      await sleep(10);
      await (await fetch(`${up.ai}/json?who=b1`)).text();
    }),
    (async () => {
      await sleep(5);
      await (await fetch(`${up.plain}/json?who=unmarked`)).text(); // outside any track()
    })(),
  ]);
  finish(a.run, new Response("done"));
  finish(b.run, new Response("done"));
  assert.deepEqual((await a.record()).calls?.map((c) => [c.n, c.path, c.status]), [[1, "/json", 200], [2, "/fail", 503]]);
  assert.deepEqual((await b.record()).calls?.map((c) => [c.n, c.path, c.status]), [[1, "/json", 200]]);
  assert.equal(up.hits.filter((h) => h.includes("who=")).length, 4, "all four calls really went out");
});

test("Caliper's own Upstash calls are never recorded and don't recurse", async () => {
  const up = await upstream();
  const upstashCalls: string[] = [];
  const fake = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    upstashCalls.push(body);
    const [cmd, , value] = JSON.parse(body) as string[];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: cmd === "SET" ? "OK" : null }));
    if (cmd === "SET") lastValue = value!;
  });
  let lastValue = "";
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (fake.closeAllConnections(), fake.close()) });
  const store = new UpstashStore({ url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, token: "upstash-token" });
  const { run, settle } = await marked("ownstore", store as unknown as MemoryStore);
  await run.track(async () => {
    await (await fetch(`${up.plain}/json`)).text();
    await run.save(); // a save from inside the tracked context
  });
  finish(run, new Response("done"));
  await settle();
  assert.ok(upstashCalls.length >= 2, "the store was written");
  const saved = JSON.parse(lastValue) as TimingRecord;
  assert.deepEqual(saved.calls?.map((c) => c.path), ["/json"], "only the app's call");
});

test("uninstall puts the original fetch back; the patch is installed once, only after a token check passes", async () => {
  const original = globalThis.fetch;
  // Token unset: nothing is patched, even on a stamped request.
  const none = await start(new Request("https://app.example/x", { headers: STAMP("off") }), { token: undefined, store: new MemoryStore(), autoMarks: true, asyncLocalStorage: AsyncLocalStorage });
  assert.equal(none, null);
  assert.equal(globalThis.fetch, original, "no token: fetch untouched");
  // A wrong token: nothing is patched.
  const wrong = await start(new Request("https://app.example/x", { headers: { "x-caliper-run": "w", "x-caliper-token": "nope" } }), { token: TOKEN, store: new MemoryStore(), autoMarks: true, asyncLocalStorage: AsyncLocalStorage });
  assert.equal(wrong, null);
  assert.equal(globalThis.fetch, original, "wrong token: fetch untouched");
  // autoMarks not asked for: nothing is patched.
  await start(new Request("https://app.example/x", { headers: STAMP("plain") }), { token: TOKEN, store: new MemoryStore() });
  assert.equal(globalThis.fetch, original, "autoMarks off: fetch untouched");
  // A marked request with autoMarks: patched, once.
  await marked("install1");
  const patched = globalThis.fetch;
  assert.notEqual(patched, original);
  await marked("install2");
  assert.equal(globalThis.fetch, patched, "patched once");
  assert.equal(uninstallAutoMarks(), true);
  assert.equal(globalThis.fetch, original, "restored");
});

test("with no AsyncLocalStorage, nothing is recorded and the record says why", async () => {
  const up = await upstream();
  const deferred: Promise<void>[] = [];
  const store = new MemoryStore();
  const run = await start(new Request("https://app.example/x", { headers: STAMP("noals") }), { token: TOKEN, store, autoMarks: true, defer: (p) => void deferred.push(p) });
  assert.ok(run);
  const res = await run.track(() => fetch(`${up.plain}/json`));
  assert.equal(await res.text(), '{"ok":true}');
  finish(run, new Response("done"));
  await Promise.all(deferred);
  const r = (await store.get("noals"))!;
  assert.equal(r.calls, undefined);
  assert.ok(r.problems?.includes("autoMarks off: AsyncLocalStorage isn't available here (pass asyncLocalStorage, or on Workers enable nodejs_als)"), JSON.stringify(r.problems));
});

test("a call whose body ends after the record was first saved is saved again", async () => {
  const up = await upstream();
  const { run, record } = await marked("resave");
  const response = await run.track(async () => {
    const ai = await fetch(`${up.ai}/stream`);
    // The app streams its own reply through watchFirstChunk: saved at its first chunk, before the AI body ends.
    const reply = run.watchFirstChunk(ai.body!);
    return finish(run, new Response(reply));
  });
  const reader = response.body!.getReader();
  await reader.read(); // "one": the first save happens here
  up.release();
  up.release();
  while (!(await reader.read()).done);
  const c = (await record()).calls![0]!;
  assert.equal(c.bytes, "onetwothree".length);
  assert.equal(typeof c.end, "number", "the end, which came after the first save, was saved");
});

test("node adapter: autoMarks records the route's calls and saves once more when the response closes", async () => {
  const up = await upstream();
  const store = new MemoryStore();
  const timings = createTimings({ token: TOKEN, store, autoMarks: true, aiHosts: ["localhost"] });
  const app = createServer(async (req, res) => {
    if (await timings.handle(req, res)) return;
    const run = await timings.start(req, res);
    const route = async () => {
      const ai = await fetch(`${up.ai}/stream`);
      res.writeHead(200, { "content-type": "text/plain" });
      for await (const chunk of ai.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        up.release();
      }
      res.end();
    };
    await (run ? run.track(route) : route());
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (app.closeAllConnections(), app.close()) });
  const body = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: (app.address() as AddressInfo).port, path: "/", headers: STAMP("node1") }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(body, "onetwothree");
  await sleep(400);
  const r = (await store.get("node1"))!;
  assert.equal(r.calls?.length, 1);
  assert.equal(r.calls![0]!.bytes, 11);
  assert.equal(typeof r.calls![0]!.end, "number", "the end came after firstChunk's save and was saved again");
});

test("redactPath hides secret-looking segments and keeps ids, slugs and model names", () => {
  const cases: [string, string][] = [
    ["/v1_1/quill-blog/image/upload", "/v1_1/quill-blog/image/upload"],
    ["/api/v1/comment/cmx74uvb30001k3f9gyxluk59", "/api/v1/comment/cmx74uvb30001k3f9gyxluk59"],
    ["/v1/files/3f1c2b7a-9d8e-4f6a-b1c2-0e9d8c7b6a54", "/v1/files/3f1c2b7a-9d8e-4f6a-b1c2-0e9d8c7b6a54"],
    ["/blog/how-to-measure-ai-features-2026", "/blog/how-to-measure-ai-features-2026"],
    ["/v1beta/models/gemini-2.0-flash:streamGenerateContent", "/v1beta/models/gemini-2.0-flash:streamGenerateContent"],
    ["/v1/getUserPreferences2", "/v1/getUserPreferences2"],
    ["/users/12345/posts/678", "/users/12345/posts/678"],
    ["/bot123456789:AAHfakeFAKEfake0123456789abcdefghi/sendMessage", "/:redacted/sendMessage"],
    ["/services/T0FAKE123/B0FAKE456/aB3dEfGh1JkLmN0pQrStUv9x", "/services/T0FAKE123/B0FAKE456/:redacted"],
    ["/api/webhooks/123456789012345678/AbCdEf_fake-token-0123456789abcdefABCDEF0123456789abcdefghijklmnop", "/api/webhooks/123456789012345678/:redacted"],
    ["/v1/keys/sk-proj-FAKE0123456789/usage", "/v1/keys/:redacted/usage"],
    ["/verify/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlMTIzNDU2/x", "/verify/:redacted/x"],
    ["/v2/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08/data", "/v2/:redacted/data"],
  ];
  for (const [path, want] of cases) assert.equal(redactPath(path), want, path);
});

test("with autoMarks off, fetch isn't touched and the record has no calls", async () => {
  const up = await upstream();
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const original = globalThis.fetch;
  const run = await start(new Request("https://app.example/x", { headers: STAMP("off2") }), { token: TOKEN, store, defer: (p) => void deferred.push(p) });
  await run!.track(async () => (await fetch(`${up.ai}/json`)).text());
  assert.equal(globalThis.fetch, original);
  finish(run!, new Response("done"));
  await Promise.all(deferred);
  assert.equal((await store.get("off2"))!.calls, undefined);
});
