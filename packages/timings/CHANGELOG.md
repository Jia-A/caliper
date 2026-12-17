# Changelog

## 0.7.1 — 2026-12-17

### Added

- **`aiBindings`: Workers AI's `env.AI.run()` timed like an AI `fetch()`.** `start(request, { ..., env, aiBindings: ["AI"], asyncLocalStorage })` (fetch/Workers adapter). Each named binding's `run()` is patched once, on the binding object itself (on Workers `env` is one object shared by every request, measured on `wrangler dev`), marked so it's never wrapped twice; a new binding object is wrapped too. A call records only inside `run.track()` of a marked run that named that binding; every other call goes straight to the original `run()` and gets its very result. A binding that can't be patched is left as it was, with a `problems` line. Works without `autoMarks` (`fetch` isn't patched then). Each call is a `calls` entry with `kind: "binding"`, `binding`, `model`, `ai: true`, `start`, `resolved`, `firstBytes`, `end` / `cancelled` / `error`, `bytes`, `bytesAtGone` and the rest, as for an AI `fetch()`. SPEC v1: optional fields (see "Binding calls and the app's own AI call").
  - A streamed answer (`stream: true` in the inputs) comes back as **an equivalent stream, not the same object**: a runtime reads a stream handed to `new Response()` internally, so the same object can't be observed (measured). Same chunks, boundaries and errors; a byte stream stays a byte stream; nothing is read before the app reads (tested: one pull per read); a cancel reaches the original at once, with its reason (tested, also with the runtime cancelling a `watchFirstChunk` reply). A whole answer comes back as the very same object.
  - Tested with `npm test` (`test/bindings.test.ts`: a stand-in binding shaped like the real one, including a marked and an unmarked request at the same time, and `start()` twice).
  - Run once against the real Workers AI binding (`wrangler dev` 4.172.1, local, remote binding, `@cf/ibm-granite/granite-4.0-h-micro`), with caliper-ai: a stream returned straight (Pre-Flight found the call; Ghost Tokens: on Stop and on leaving, the runtime's cancel reached the binding's stream 0 ms after the client left, 0 bytes after), a stream read to its end on the server first (`request.signal` didn't fire when the page was left while the route was still reading, 1 run: no `clientGone`), and a whole answer.
- **`run.aiCall(name, fn)`: label the AI call yourself** (all adapters; no autoMarks or AsyncLocalStorage needed). Records a `calls` entry with `kind: "manual"`, `name`, `ai: true`. When `fn` returns a `Response` (same object, body tracked as an AI fetch's), a `ReadableStream` (an equivalent stream, as above) or an async iterable (same object, its iteration timed), the first chunk and the end are timed, read only as the app reads. Errors pass through unchanged. Tested with `npm test` (`test/aicall.test.ts`).
- **Token numbers from Workers AI** (`format: "workers-ai"`), streamed or whole. Measured on `@cf/ibm-granite/granite-4.0-h-micro`: each streamed chunk's `usage` is that chunk's own share, so they're added up, and the final `{ response: "", usage }` event's totals replace the sum; a call stopped early shows the tokens up to where it stopped. Tested with `npm test` (`test/workersai.test.ts`, redacted real event lines).

### Changed

- **Known limits:** "manual marks can't flag the AI call" no longer holds: `run.aiCall()` does. Platform bindings other than AI bindings' `run()` (service bindings, D1, KV) still aren't recorded.

## 0.7.0 — 2026-12-10

### Added

- **`autoMarks: true`: every outgoing `fetch()` a marked request makes, timed with no manual marks.** Off by default; with no `CALIPER_TOKEN` nothing changes, and `globalThis.fetch` is patched (once) only when the first request passes the token check. Each call is recorded under the record's new `calls` field (method, host, path without query string, `ai` label, start, headers received, status; for likely AI providers also the body's bytes, end and cancel), and as `call<n>Start`/`call<n>End` (+ `call<n>BodyStart`/`call<n>BodyEnd`) marks, which the current report shows as spans. Calls belong to the run whose new `run.track(fn)` they start inside (AsyncLocalStorage): apps that call `start()` wrap the route's work in `run.track()`. Node adapter: `createTimings({ ..., autoMarks: true, aiHosts })`. Fetch adapter: `start(request, { ..., autoMarks: true, aiHosts, asyncLocalStorage })`, which defaults to `globalThis.AsyncLocalStorage`. `uninstallAutoMarks()` puts the original fetch back. SPEC v1: optional `calls` field (see "Calls").
  - The app gets the same `Response` object or the same error the real fetch gave. An AI call's body is read only as the app reads it (tested: a chunk the server sent but the app hasn't read isn't counted); `clone()`, `bodyUsed` and BYOB readers answer as untracked. A response that can't be wrapped is returned untouched with `bodyTracked: false`. Anything Caliper's part throws leaves the call as if Caliper weren't installed. The Upstash store's own calls bypass it.
  - Tested with `npm test` (`test/automarks.test.ts`, local servers only), and once on Next.js 16.5.0 (`next start`, Node runtime) with the AI SDK 5.0.295's `streamText` and `@ai-sdk/openai` 2.0.145 against a mock OpenAI-compatible server: the provider call was recorded inside the request, with `bytes` equal to the 1429 bytes the mock sent, and its body end, which came after `firstChunk`, saved. Next's own fetch patch was in place; Caliper's wraps it. With no `asyncLocalStorage` passed, Next's `globalThis.AsyncLocalStorage` was used.
- **`clientGone` / `goneVia`: when the client left before the response finished** (Stop, tab closed), on the record. Node adapter: the response closed before it finished. Fetch adapter: `request.signal`'s abort, counted only before `finish()` returned the response or while a `watchFirstChunk` stream was still open. An abort after any other body was returned isn't counted (Deno's legacy abort fires after every normal finish), and `problems` says so. No `request.signal`: `problems` says `can't detect client disconnect on this runtime`. Workers: a record with no `clientGone` says detection wasn't confirmed (compatibility date 2026-11-17 or later, or `enable_request_signal`), unless the app passes `requestSignal: true`. Recorded for every marked request, not only with autoMarks; a record saved before the disconnect is saved again.
  - With autoMarks, each AI call still open at that moment gets `bytesAtGone`, then `bytesAfterGone` and `endAfterGoneMs` when its body stops. A call stopped by its own signal is `error: "aborted"`, whether or not the error is an `AbortError`: Next.js 16 aborts `request.signal` with an error named `ResponseAborted`.
  - Tested with `npm test` (`test/disconnect.test.ts`), and once on Next.js 16.5.0 (`next start`) with the AI SDK's `streamText` against a local mock provider, the client leaving after the first chunk. `request.signal` fired 1–17 ms after `firstChunk` (4 runs). A route that didn't pass the signal on: the provider sent 1101 more bytes over ~800 ms. One that passed it as `abortSignal`: `error: "aborted"`, 0 bytes after, stopped 2 ms after `clientGone`, and the mock saw its connection closed after 2 of 10 writes.
  - A second signal (fetch adapter): `goneVia: "response cancelled"` when the runtime cancels a reply passed through `watchFirstChunk` before it ended. `clientGone` is the earliest of the two signals; `goneSignals` keeps both times (`requestSignal`, `responseCancelled`). It's noted before the cancel reaches the reply's source, so an AI body piped straight through is still open at `clientGone`. `watchFirstChunk` now reads its source only when the runtime reads (no read-ahead); chunks and their boundaries are unchanged.
  - Run once on Cloudflare Workers (`wrangler dev` 4.172.1, local, `nodejs_als`, compatibility date 2026-11-17) with Gemini streamed by `fetch`: in 8 of 8 Stop or leave runs, the runtime cancelled the piped Gemini body 0–5 ms before `request.signal` fired, on a route that passed `request.signal` to the call and one that didn't. `clientGone` is when the server noticed.
- **Token numbers from AI calls' streamed events (autoMarks).** For an AI call whose body is an event stream, each event is read for numbers only: `format` (`openai-chat`, `openai-responses`, `anthropic`, `gemini`, or `unknown` → bytes only), the provider's `usage` (`inputTokens`, `outputTokens`, when sent), `textChars` and `textCharsAfterGone`. The text is measured and dropped at once; nothing stores or logs it (tested: none of the answer's text is in the record or in anything logged). An event over 1 MB stops the count for that call, with a `problems` line. Tested with `npm test` (`test/tokens.test.ts`, mock providers in each format's event shapes), and once against Gemini (`gemini-3.5-flash-lite`, streamed by `fetch` from a local Worker): format `gemini`, its usage and text characters recorded. Gemini sends usage as a running count with every event; the last one read is kept. The other formats aren't checked against real providers yet.
- **Known limits:** only `fetch()` (not `pg`, Prisma, `node:http`, raw sockets). Without AsyncLocalStorage nothing is recorded and `problems` says so (Workers: needs the `nodejs_als` or `nodejs_compat` flag; run locally with `wrangler dev` and `nodejs_als` only). Platform bindings aren't `fetch()` calls, so they aren't recorded yet (e.g. Workers AI's `env.AI.run()`, checked: it never passes through `globalThis.fetch`; service bindings, D1, KV), and `run.mark()` can't label a call as the AI call. A call started inside `track()` belongs to that run, including from timers it set. A call started outside `track()` (e.g. from a stream callback that runs outside it) isn't recorded. Only AI calls' bodies are tracked. `bytes` are after decompression, not bytes on the wire. If something replaces `globalThis.fetch` after Caliper, `uninstallAutoMarks()` leaves it in place and returns `false`. More saves per marked request (every ≤250 ms while calls change).
- **Planned, not built:** a `withTimings(handler)` wrapper that calls `start()` and `run.track()` for the app, so turning on autoMarks needs no change to the route.

## 0.6.3 — 2026-11-30

No code changes.

### Changed

- **Docs: README shortened; full docs moved to the website** (https://caliper-audit.vercel.app/docs/timings). `homepage` now points there.

## 0.6.2 — 2026-11-20

No code changes. Published so the npm page shows the current README.

### Changed

- **README:** a product-page top: a trimmed copy of the tested AI SDK route, a screenshot of a real report's server section, a sequence diagram of what the browser can't see, the measured cost (marked +1.2 ms median to first byte, unmarked no difference; 20 pairs, one machine), what it records and never records, and where it has been run. Next.js is now listed as checked once on Vercel production (caliper-timings 0.6.0, Nov 14, 2026), with which store answered there not recorded. Install and the code samples are unchanged. Images and the SPEC link in the top section use absolute URLs; npm shows the diagram as a code block (it doesn't render Mermaid).

## 0.6.1 — 2026-11-20

### Added

- **`modelFirstChunk`, a reserved mark for the model's first chunk.** On AI SDK apps, `firstChunk` is the `{"type":"start"}` envelope `toUIMessageStreamResponse()` writes before the model answers (2 ms after the model call on the app we tested). Mark the model's own first chunk with `onChunk: () => run?.mark("modelFirstChunk")` in `streamText`. Only the first call counts, and a record already saved at `firstChunk` is saved again with it. Saves now run one after another, so the newest record is the one stored. Caliper (caliper-ai 0.6.1) shows "model call → model's first chunk". SPEC v1: a new reserved name; readers that don't know it show it as a plain mark. Tested with `npm test` (`test/modelchunk.test.ts`).

- **Prompt sizes from SDK message shapes.** `run.prompt()` measures a message whose content is a list of text parts (`content: [{ type: "text", text }]`: AI SDK model messages, OpenAI, Anthropic) or, with no `content`, Gemini's `parts: [{ text }]`, as the sum of its text. 0.6.0 recorded `null` for these, so an AI SDK app passing its model messages got no user-message sizes. A message with any part that isn't text gets `null`, never a partial sum, with a problem naming the part. The README shows what to pass for the AI SDK and the Gemini SDK. Tested with `npm test` (`test/sdkshapes.test.ts`) and end to end in caliper-ai's `npm run test:prompt`.

### Fixed

- **README: the Next.js sample works as written.** It used an undefined `stream` and dropped the response's headers, and each route made its own store while the text said to share one (with `MemoryStore`, two maps: the timings route could 404 on a saved record). It now shows `lib/caliper.js` with the one store, both routes importing it, and an AI SDK route that wraps `toUIMessageStreamResponse()`'s body with its status, status text and headers. That wrapping is tested (`test/fetch.test.ts`: same status, headers and bytes marked or not; the old shape fails it).
- **README: "Set a token, in two places":** what value (`openssl rand -hex 24`), and that the server and the shell running `caliper audit` need the same one, with what each mistake looks like.
- **README: the Chromium install command** is now `npx playwright@1.64.1 install chromium`, the build caliper-ai uses (it was unpinned, which the caliper-ai README warns against).

## 0.6.0 — 2026-11-13

### Added

- **`source` on a named part:** `{ message, name, text, source }` with `source` `"app"`, `"user"` or `"outside"` records who wrote the part, as the app labels it, under the part as `source`. Absent when the app gives none, never a default. Any other value isn't recorded, with a problem naming the part by number. Optional field in SPEC v1; readers that don't know it ignore it.
- **Known limit:** the wrapper records the app's label; it doesn't check it.

## 0.5.0 — 2026-11-13

### Added

- **`caliper-timings/upstash`: Upstash Redis store** for serverless hosts (Vercel and others), over Upstash's REST API with plain `fetch`, no dependency. One key per record (`caliper:timings:<id>`, `SET … EX 600`); `UpstashStore.fromEnv(env)` reads `UPSTASH_REDIS_REST_URL`/`_TOKEN` or Vercel's `KV_REST_API_URL`/`_TOKEN`, and returns `null` without them. Each call gives up after 2 s; failures reject without the token or URL, and never reach the app's request. Tested against a fake Upstash REST server, not Upstash itself. Re-exports `caliper-timings/fetch`.
- **Next.js App Router** in the README, with [examples/next-app-router](https://github.com/Jia-A/caliper/tree/main/examples/next-app-router): route handlers use the fetch adapter as is, `defer: (p) => after(() => p)` keeps the save alive, and the endpoint's folder is `app/%5F_caliper/timings/[id]` (a `_` folder is private). Checked by hand once on Next.js 16.2.6 locally, with memory and with a local stand-in for Upstash; not on Vercel.

## 0.4.0 — 2026-11-12

### Added

- **Named parts in `run.prompt(messages, { parts })`:** each `{ message, name, text }` is recorded under its message as `{ name, bytes, found }`: the name (lowercase, else `"?"`), the text's UTF-8 size, and whether that text is really inside the message (`null` when it couldn't be checked). The text is never recorded. Problems name a part by number only. At most 50 parts per message. Optional `parts` field per message in SPEC v1; readers that don't know it ignore it. Measured: median 5.5 µs per call with 5 parts on a Quill-sized prompt, 3.0 µs without.
- **Known limit:** `found` says the text is inside the message, not where; a piece repeated in the message is found once, and two parts with the same text are both found.

## 0.3.0 — 2026-11-12

### Added

- **`caliper-timings/fetch`: fetch adapter** (Web `Request`/`Response`), for Cloudflare Workers and other fetch-style runtimes: `handle(request, { token, store })` answers the timings endpoint or returns `null`; `start(request, { token, store, defer })` returns a `CaliperRun` or `null`; `finish(run, response)` notes the status, saves a non-streamed reply, and returns the response as it was. The token is passed on every call. Same check order, answers and never-throw rules as the Node adapter, which now shares the endpoint code. Tested with `Request`/`Response` built in Node, not yet inside the Workers runtime.
- **`caliper-timings/workers`: Durable Object store** for Cloudflare Workers, moved from Quill's backend: `CaliperTimingsDO` (one object per run id; the record as a JSON string under `"record"`; deleted by an alarm 10 minutes after the last write) and `DurableObjectStore(namespace)`. Same class name and storage format as Quill's, so its binding and migrations stay. Declares the few Cloudflare methods it uses, so no Cloudflare types are needed; checked against Wrangler's generated types with TypeScript 5.9. Tested with a fake object state, storage and namespace, not the Workers runtime. Re-exports `caliper-timings/fetch`.

## 0.2.0 — 2026-11-12

### Added

- **`run.prompt(messages)`: prompt sizes.** Records each message's role and the size of its text in bytes (UTF-8), in order, in the record's new optional `prompt` field (`{ "messages": [{ "role": "system", "bytes": 2310 }, …] }`). Never the text: a role that isn't a lowercase name of up to 32 letters or `_` is recorded as `"?"`, content that isn't a string gets `bytes: null` (never estimated), and problems name the message by number only. At most 1000 messages. Never throws.
- **SPEC v1: optional `prompt` field** ([Prompt sizes](SPEC.md#prompt-sizes)). Not breaking: a record without it is unchanged. caliper-ai 0.4.0's record reader (from the release commit) was run once on a record with `prompt`: it read the marks and ignored the field.
- `isValidRole` and the `PromptMessageSize` type are exported.
- **Known limit:** a role of up to 32 lowercase letters or `_` is recorded as it is, so text an app puts in a role in that form is recorded too. Message content never is.
- **Tests that `run.prompt()` never carries text or changes the app** (a marker in every part of a prompt; a Proxy that records writes; lists that throw when read; byte-identical responses over HTTP; no reads when unmarked), each checked by breaking the code.
- **Measured cost of `run.prompt()`:** median 2.5 µs per call for a Quill-sized prompt (8184 bytes), 10.0 µs for 40 messages, on Node 22.22 (Apple M2).

## 0.1.0 — 2026-11-04

### Added

- **Core:** `CaliperRun`, `MemoryStore`, `tokenMatches`, `isValidRunId`, `isValidMarkName` and the `TimingRecord` type, ported from Quill's backend. They now use only erasable TypeScript, so Node 22 runs the source directly.
  - **Mark names** are now app-chosen, following SPEC v1: `<name>Start` / `<name>End` pairs, plus the reserved `modelCallSent` and `firstChunk`. An invalid name is skipped and reported in the record's new `problems` field.
  - **Nothing throws into the app's request** (SPEC: never change the app). A store that throws synchronously no longer reaches the request; Quill's version only caught rejections. A store failure on the timings endpoint answers 500.
  - **`MemoryStore`** now also deletes an expired record when a `get` finds it. Before, only the next `put` did.
  - **`watchFirstChunk`** skips chunks with no bytes.
- **`caliper-timings/node`:** `createTimings({ token, store })`, with `handle(req, res)` for the timings endpoint and `start(req, res)` for a route.
- **`SPEC.md`:** the protocol, v1, with the rule that an implementation never changes the app's response or errors, and the `problems` field.
- **First published release.** The package ships the compiled JavaScript and type declarations (`dist/`), with this changelog, the README, SPEC.md and the license.
- **Measured cost** in SPEC.md and the README: on `examples/node-memory`, marked requests median 1.2 ms slower before the first byte (20 pairs), unmarked requests median 0.0 ms against the pre-wiring server (20 pairs). Cause not measured.
