// Token numbers from an AI call's streamed events (autoMarks, AI calls only): the provider's usage
// numbers when it sends them, and how many characters of answer text arrived (in total, and after
// the client left). Numbers only: the answer's text is never stored or logged. Mock providers on
// this machine, in each format's event shapes. Run with `npm test`.

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { finish, MemoryStore, start, uninstallAutoMarks, type TimingRecord } from "../src/fetch.ts";

const TOKEN = "tokens-test-token";
const servers: { close(): void }[] = [];
after(() => servers.forEach((s) => s.close()));
afterEach(() => void uninstallAutoMarks());

// The answer the mocks stream, in 4 pieces: 7 + 6 + 8 + 6 = 27 characters (é and 🚀 are one each).
const SECRET = "SECRET-ANSWER-TEXT";
const PIECES = ["Bonjour", " café ", " rocket ", "🚀 done"];
const CHARS = [...PIECES.join("")].length;

const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const FORMATS: Record<string, { events: (pieces: string[]) => string[]; usage: { inputTokens: number; outputTokens: number } }> = {
  "openai-chat": {
    events: (p) => [
      sse({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
      ...p.map((t) => sse({ choices: [{ index: 0, delta: { content: t } }] })),
      sse({ choices: [], usage: { prompt_tokens: 31, completion_tokens: 9, total_tokens: 40 } }),
      sse("[DONE]"),
    ],
    usage: { inputTokens: 31, outputTokens: 9 },
  },
  "openai-responses": {
    events: (p) => [
      sse({ type: "response.created", response: { id: "r1" } }, "response.created"),
      ...p.map((t) => sse({ type: "response.output_text.delta", delta: t }, "response.output_text.delta")),
      sse({ type: "response.completed", response: { usage: { input_tokens: 32, output_tokens: 10 } } }, "response.completed"),
    ],
    usage: { inputTokens: 32, outputTokens: 10 },
  },
  anthropic: {
    events: (p) => [
      sse({ type: "message_start", message: { usage: { input_tokens: 33, output_tokens: 1 } } }, "message_start"),
      sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start"),
      ...p.map((t) => sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } }, "content_block_delta")),
      sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 11 } }, "message_delta"),
      sse({ type: "message_stop" }, "message_stop"),
    ],
    usage: { inputTokens: 33, outputTokens: 11 },
  },
  gemini: {
    events: (p) => p.map((t, i) => sse({ candidates: [{ content: { parts: [{ text: t }] } }], usageMetadata: { promptTokenCount: 34, candidatesTokenCount: 3 * (i + 1) } })),
    usage: { inputTokens: 34, outputTokens: 12 },
  },
};

// A provider: /<format> streams that format's events one per release() after the first; /plain is
// text/plain; /huge sends one event over 1 MB. Each piece carries SECRET, which must never reach a record.
async function provider() {
  let permits = 0;
  let wake: (() => void) | null = null;
  const p = {
    url: "",
    release(n = 1) {
      permits += n;
      const w = wake;
      wake = null;
      w?.();
    },
  };
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const name = (req.url ?? "/").slice(1);
    if (name === "plain") return res.writeHead(200, { "content-type": "text/plain" }).end(`${SECRET} plain answer`);
    if (name === "huge") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(sse({ choices: [{ delta: { content: "x".repeat(1_100_000) } }] }) + sse({ choices: [{ delta: { content: "after" } }] }));
    }
    const events = FORMATS[name]!.events(PIECES);
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    for (const [i, e] of events.entries()) {
      while (i > 0 && permits < i) await new Promise<void>((r) => (wake = r));
      res.write(e);
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (server.closeAllConnections(), server.close()) });
  p.url = `http://localhost:${(server.address() as AddressInfo).port}`;
  return p;
}

async function marked(id: string) {
  const store = new MemoryStore();
  const deferred: Promise<void>[] = [];
  const controller = new AbortController();
  const run = (await start(new Request("https://app.example/g", { method: "POST", headers: { "x-caliper-run": id, "x-caliper-token": TOKEN }, signal: controller.signal }), {
    token: TOKEN,
    store,
    defer: (p) => void deferred.push(p),
    autoMarks: true,
    aiHosts: ["localhost"],
    asyncLocalStorage: AsyncLocalStorage,
  }))!;
  const record = async (): Promise<TimingRecord> => {
    finish(run, new Response("done"));
    await sleep(350);
    await Promise.all(deferred);
    return (await store.get(id))!;
  };
  return { run, record, leave: () => controller.abort() };
}

const readAll = async (res: Response) => {
  const reader = res.body!.getReader();
  while (!(await reader.read()).done);
};

for (const [format, { usage }] of Object.entries(FORMATS)) {
  test(`${format}: the format, the provider's usage numbers and the answer's character count`, async () => {
    const p = await provider();
    const { run, record } = await marked(`fmt-${format}`);
    await run.track(async () => {
      const res = await fetch(`${p.url}/${format}`);
      p.release(99);
      await readAll(res);
    });
    const c = (await record()).calls![0]!;
    assert.equal(c.format, format);
    assert.deepEqual(c.usage, usage);
    assert.equal(c.textChars, CHARS);
    assert.equal(c.textCharsAfterGone, undefined, "the client never left");
  });
}

test("characters that arrived after the client left are counted apart", async () => {
  const p = await provider();
  const { run, record, leave } = await marked("aftergone");
  await run.track(async () => {
    const res = await fetch(`${p.url}/openai-chat`);
    const reader = res.body!.getReader();
    p.release(1); // after the role event (sent at once): "Bonjour" only
    let seen = "";
    while (!seen.includes("Bonjour")) seen += new TextDecoder().decode((await reader.read()).value);
    leave();
    p.release(99);
    while (!(await reader.read()).done);
  });
  const c = (await record()).calls![0]!;
  assert.equal(c.textChars, CHARS);
  assert.equal(c.textCharsAfterGone, CHARS - "Bonjour".length);
  assert.deepEqual(c.usage, FORMATS["openai-chat"]!.usage);
});

test("a body that isn't an event stream: format unknown, bytes only, no token numbers", async () => {
  const p = await provider();
  const { run, record } = await marked("plain");
  await run.track(async () => readAll(await fetch(`${p.url}/plain`)));
  const c = (await record()).calls![0]!;
  assert.equal(c.format, "unknown");
  assert.equal(c.usage, undefined);
  assert.equal(c.textChars, undefined);
  assert.equal(c.bytes, `${SECRET} plain answer`.length);
});

test("an event over 1 MB stops the count for that call, and the record says so", async () => {
  const p = await provider();
  const { run, record } = await marked("huge");
  await run.track(async () => readAll(await fetch(`${p.url}/huge`)));
  const r = await record();
  const c = r.calls![0]!;
  assert.equal(c.textChars, undefined, "no partial count");
  assert.ok(r.problems?.includes("call 1: an event over 1 MB; text and usage not counted"), JSON.stringify(r.problems));
});

test("the answer's text is never stored or logged", async () => {
  const p = await provider();
  const logged: unknown[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...args: unknown[]) => void logged.push(args);
  try {
    const { run, record } = await marked("notext");
    await run.track(async () => {
      for (const format of Object.keys(FORMATS)) {
        const res = await fetch(`${p.url}/${format}`);
        p.release(99);
        await readAll(res);
      }
      await readAll(await fetch(`${p.url}/plain`));
    });
    const stored = JSON.stringify(await record());
    for (const piece of [...PIECES.map((t) => t.trim()), SECRET, "rocket", "café", "🚀"]) {
      assert.ok(!stored.includes(piece), `${JSON.stringify(piece)} isn't in the record`);
    }
    assert.ok(!JSON.stringify(logged).includes("Bonjour"), "nothing logged carries the text");
  } finally {
    Object.assign(console, original);
  }
});
