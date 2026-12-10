# Caliper server timings protocol, v1

A server that implements this lets [Caliper](https://github.com/Jia-A/caliper) read timings from inside one marked request: how long the request waited on the database, on the model, or on any other step the app chooses to mark. Any language can implement it. `caliper-timings` is the reference implementation (JavaScript).

The feature is off unless the server has a secret configured, so it can stay deployed in production, dark.

## The rule: never change the app

**An implementation must never change the response or error behaviour of the app's request.** A marked request must succeed or fail exactly as it would unmarked: same status, headers, bytes and errors.

Every failure inside the implementation is caught there and never reaches the app's request. That includes a store that throws or rejects, a save that fails, a bad mark name, or a request it can't parse. When the record can still carry it, the failure is noted in the record's `problems` (below). Otherwise it's dropped; the reference logs it to the server's error log.

A failure on Caliper's own read of the timings endpoint answers that request with 500. The app's requests are unaffected.

### Measured cost

The rule covers status, headers, bytes and errors, not time. This is what the reference implementation (`caliper-timings/node`) measured in time, on [`examples/node-memory`](https://github.com/Jia-A/caliper/tree/main/examples/node-memory): a single-process `node:http` app on 127.0.0.1, Node 22.22, one macOS machine. The client is `examples/node-memory/measure.mjs`, timing on its own clock from sending the request to the first body chunk arriving, one request at a time, each on a new connection.

- **Marked requests: about 1.2 ms slower before the first byte.** 20 marked and 20 unmarked requests to the same server, alternating, compared in pairs: the marked one was later by median 1.2 ms (min 0.1, max 4.1). The difference is already there when the headers arrive (paired median 1.4 ms); between headers and first chunk it's 0.1 ms. What causes it hasn't been measured.
- **`run.prompt()`: microseconds per call, measured on its own.** On Node 22.22 (Apple M2), 50 batches of 1000 calls each: a Quill-sized prompt (2 messages, 8184 bytes) took median 2.5 µs per call (min 2.4, max 4.6), and a 40-message chat (500 bytes each) median 10.0 µs (min 9.7, max 10.5). That's the call alone, not a request's time end to end, and it was measured on one machine, not on Workers. An unmarked request doesn't call it: with `run?.prompt(messages)`, `run` is `null`, so the list isn't even built (tested).
- **Unmarked requests: no difference measured.** 20 unmarked requests to the wired server (`CALIPER_TOKEN` set) alternated with 20 to the same app before it was wired: paired difference median 0.0 ms (min −2.3, max 5.4).

That is one app, one machine and 20 pairs each. Other runtimes, frameworks, stores and loads haven't been measured.

## Secret

The server has a secret, `CALIPER_TOKEN`. Without one (unset or empty), the feature doesn't exist: nothing is recorded, and the endpoint below answers like any unknown route (404).

## Marking a request

Caliper adds two headers to one request:

| Header | Value |
|---|---|
| `x-caliper-run` | the run id: 1–64 characters of `A-Z a-z 0-9 _ -` (`^[A-Za-z0-9_-]{1,64}$`) |
| `x-caliper-token` | the secret |

The server records timings for that request only when all of these hold:

- a secret is configured;
- the run id is valid;
- the token equals the secret. The comparison should be constant-time. The reference hashes both sides with SHA-256 and compares the digests byte by byte.

In every other case the request runs exactly like an unmarked one: same status, headers and bytes, no error, nothing recorded. A bad id or token on the request is silent; the endpoint reports it later.

## Marks

A mark is a name and the number of milliseconds since the server's route received the request. It's a finite number; the reference records whole milliseconds from `Date.now()`.

- **Names** are case-sensitive and match `^[A-Za-z][A-Za-z0-9_]{0,63}$`: a letter, then up to 63 letters, digits or `_`. A mark with any other name is skipped, never thrown, and reported in `problems`.
- **Spans** are chosen by the app. Any pair `<name>Start` / `<name>End` is one span, called `<name>`: `dbStart` / `dbEnd` is the span `db`, and `vectorSearchStart` / `vectorSearchEnd` is the span `vectorSearch`. `<name>` must be at least one character, and the suffix must be exactly `Start` or `End`.
- **Reserved:** `modelCallSent` (just before the model call is sent), `firstChunk` (the first response chunk with bytes leaves the server) and `modelFirstChunk` (the model's first chunk reaches the app; added in caliper-timings 0.6.1). A wrapper keeps `modelFirstChunk`'s first value, so an app can mark it from a callback that runs on every chunk; if the record was already saved, the wrapper saves it again with the mark, and saves land in order. A reader shows the model span to `modelFirstChunk` when it's recorded. Caliper's report shows `firstChunk` as "server: first bytes sent" and the span between them as "model call → first bytes sent". `firstChunk` is the server's first write to the browser: if the app writes anything before the model's reply (a heartbeat, an envelope), it marks that write. Only the labels changed; the field names are as above.
- **No span** when only one of the pair is recorded, or when `<name>End` is earlier than `<name>Start`. Caliper then shows the marks as they are and says why there's no span. It never estimates one.
- **A step the request never reached has no mark.** Marks are never zero-filled or estimated. Marking the same name twice keeps the later value.
- Other names are allowed, and Caliper shows them under their own name. Caliper computes spans only from pairs and the reserved model pair, never between unrelated marks.

## Record

```json
{
  "id": "3f1c…",
  "status": 200,
  "marks": { "dbStart": 1, "dbEnd": 301, "modelCallSent": 301, "firstChunk": 402 },
  "runtime": "workers"
}
```

| Field | |
|---|---|
| `id` | the run id from `x-caliper-run` |
| `status` | the response status, or `null` when it isn't known (e.g. the client left before headers were sent) |
| `marks` | name → ms, as above; may be empty |
| `runtime` | optional, see below |
| `prompt` | optional, added in caliper-timings 0.2.0: the sizes of the prompt's messages, see [Prompt sizes](#prompt-sizes). Leave it out when the app didn't report a prompt. |
| `calls` | optional, added with autoMarks: the outgoing `fetch()` calls the request made, and (0.7.1) AI binding calls and the app's own `aiCall()`, see [Calls](#calls). Leave it out when there were none or none was timed. |
| `clientGone`, `goneVia`, `goneSignals` | optional: the client left before the response finished, see [Client disconnect](#client-disconnect). Leave them out when it didn't, or when it couldn't be detected. |
| `problems` | optional: a list of strings, in words, saying what the implementation skipped or couldn't do for this request. The reference writes `mark name "db-start" rejected — use a letter, then up to 63 letters, digits or _ (e.g. dbStart)`, keeps each one once and at most 20, then adds one line saying more were dropped. Leave the field out when there's nothing to report. Caliper prints each one as given, with control characters escaped and anything past 200 characters cut. A `problems` that isn't a list of strings makes Caliper reject the record. |

**When it's saved:** for a streamed response, at the first chunk with bytes, so marks made after that aren't in the record. For any other response, when it finishes or the connection closes.

Records should expire. The reference keeps them for 10 minutes after the last write.

### Prompt sizes

`prompt` is `{ "messages": [ { "role": "system", "bytes": 2310 }, { "role": "user", "bytes": 5874 } ] }`: one entry per message the app passed to the model, in order, as the app reported them just before the model call.

- **`role`** is the message's role when it matches `^[a-z][a-z_]{0,31}$` (`system`, `user`, `assistant`, `tool`, …), and `"?"` otherwise, so text can never reach the record through it.
- **`bytes`** is the length of the message's text in UTF-8, or `null` when the text wasn't a string (a list of parts, an image). It's never estimated. It's the size of the text, not of the request to the model, and not tokens.
- **A role can still carry a little text.** A role is recorded when it matches the pattern above, so up to 32 lowercase letters or `_` that the app puts in a role (`ignoreallpreviousinstructions`) are recorded and shown as they are. Anything with a space, a capital, a digit or punctuation becomes `"?"`.
- **Never the text.** No part of a message's content is recorded, and `problems` about the prompt name a message by its number only (`prompt message 2: …`), never by its role or text.
- At most 1000 messages are recorded; `problems` then says how many weren't.
- **Named parts** (optional, added in caliper-timings 0.4.0): a message's entry may carry `parts`, `[{ "name": "article", "bytes": 2911, "found": true }, …]`, in the order the app gave them. Each is a piece of that message the app named: `name` follows the same rule as `role` (else `"?"`); `bytes` is the UTF-8 length of the piece's text, or `null` when it wasn't a string; `found` is whether that text is inside the message's text, checked when it's recorded, or `null` when either wasn't a string. The piece's text is never recorded. `found` says the text is somewhere in the message, not where: a piece repeated in the message is found once. At most 50 parts per message. A message with no parts has no `parts` field. Readers that don't know `parts` ignore it.
- **Part source** (optional, added in caliper-timings 0.6.0): a part may carry `source`, who wrote its text as the app labelled it: `"app"` (the developer's own text), `"user"` (the person using the feature) or `"outside"` (anyone else: a database, the web, retrieved documents, other users' content). It's absent when the app gave none; it's never filled in by role or by name. Any other value isn't recorded, and `problems` says so, naming the part by number only. It's the app's claim, not checked by the wrapper. Readers that don't know `source` ignore it.
- When the app passes something that isn't a list, there's no `prompt`, and `problems` says so.

Older readers ignore the field, and a record without it is still valid: v1 is unchanged for servers that don't report a prompt.

### Calls

With autoMarks on (an option of the reference implementation), the server times every outgoing `fetch()` the marked request makes, with no marks from the app. `calls` lists them in the order they started:

```json
{ "n": 1, "method": "POST", "host": "api.openai.com", "path": "/v1/chat/completions", "ai": true,
  "start": 8, "headers": 60, "status": 200, "bodyTracked": true, "bytes": 1429, "end": 433 }
```

- **Times** are ms since the request reached the route, like marks. `start`: the call was made. `headers`: its response headers arrived. `end`: its body finished. `cancelled`: the app cancelled the body before it finished. `error` (`"request failed"` before headers, `"body failed"` after, or `"aborted"` when the error is an `AbortError` or the call's own signal had fired) with `errorAt`. A time is absent when the call never got that far or it wasn't observed. Never estimated.
- **`host`** is the name and port; **`path`** has no query string or fragment, and a segment that looks like a secret is `:redacted`. The reference redacts a segment with a known key prefix (`sk-`, `ghp_`, `xoxb-`, `AIza`, `bot<id>:`, …), or with a `:`-separated piece that is a JWT, 20+ characters mixing lower case, upper case and digits, or 32+ hex digits. User names and passwords in the URL, headers, bodies and cookies are never recorded.
- **`ai`** is a label from the host: `true` when it's on the built-in list (`api.openai.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `openrouter.ai`, `api.groq.com`, `api.mistral.ai`, `api.together.xyz`) or one the app added. It's a hint, not proof that the call went to a model.
- **The body** is observed only for `ai` calls (`bodyTracked: true`): `bytes` is what the app has read so far, after decompression, and `end` or `cancelled` says how it stopped. Bytes reach the app as they arrive; the server reads nothing the app hasn't asked for. For other calls, and when an AI call's response couldn't be wrapped (then `problems` says so), `bodyTracked` is `false` and `bytes`, `end` and `cancelled` are absent.
- **Token numbers** (AI calls whose body is tracked): when the body is an event stream (`text/event-stream`), each complete event is read as JSON for numbers only. `format` is `"openai-chat"` (Chat Completions and compatible APIs), `"openai-responses"`, `"anthropic"` or `"gemini"`, told apart by each event's shape, or `"unknown"` (not an event stream, or no event of a known format: bytes only). `usage` is `{ inputTokens, outputTokens }` as the provider sent them (measured: a provider sends them at the end of the call, or as a running count with every event, as Gemini does, and the last one read is kept; Workers AI sends per-chunk deltas instead, which are summed: see `format: "workers-ai"` below; so a call stopped early has none, or the count up to where it stopped). `textChars` is how many characters (code points) of answer text arrived, and `textCharsAfterGone` how many of them after `clientGone`. An event over 1 MB stops the count for that call (`problems` says so). The text itself is never recorded or logged.
- **Marks:** each call also sets `call<n>Start` and `call<n>End` (sent → headers: the span `call<n>`), and, when its body is tracked, `call<n>BodyStart` and `call<n>BodyEnd` (headers → finished or cancelled: the span `call<n>Body`). Readers that don't know `calls` show these as ordinary spans. A name the app already marked keeps the app's value, and `problems` says so.
- At most 100 calls per request; `problems` then says the rest weren't recorded.
- **Saving:** a record already saved (at the first chunk of a streamed reply) is saved again when a call changes, at most every 250 ms, and once more when the response ends.
- **Never the app's calls to its own store:** the reference's Upstash store calls bypass autoMarks.

#### Binding calls and the app's own AI call

Two more kinds of entry (caliper-timings 0.7.1), both `ai: true` (readers treat them as the AI call exactly like an AI `fetch()`), with no `method`, `host` or `path`:

```json
{ "n": 1, "kind": "binding", "binding": "AI", "model": "@cf/ibm-granite/granite-4.0-h-micro", "ai": true,
  "start": 5, "resolved": 961, "firstBytes": 1347, "end": 1578, "bodyTracked": true, "bytes": 5441,
  "format": "workers-ai", "usage": { "inputTokens": 36, "outputTokens": 10 }, "textChars": 34 }
```

- **`kind: "binding"`**: a platform binding's `run(model, inputs, options?)`, with the reference's `aiBindings` option (e.g. `["AI"]` for Workers AI's `env.AI`). `binding` is its name in `env`; `model` the model id the app passed, when it's a plain name (letters, digits, `@ . _ : / + -`, up to 128), with a secret-looking piece `:redacted` as in paths, else `"?"`.
- **`kind: "manual"`**: the app's own AI call, `run.aiCall(name, fn)`. `name` is the app's (a mark name), or `"?"` when it isn't one (`problems` says so).
- **Times:** `start`: the call was made. `resolved`: its promise resolved (`call<n>End`). `firstBytes`: the first chunk the app read. `end` / `cancelled` / `error` with `errorAt` as for `fetch()` (`"request failed"` is the call itself failing, `"body failed"` the stream failing after). A whole answer (not a stream) has `firstBytes` and `end` equal to `resolved`, and no `bytes`.
- **A stream** (`ReadableStream`) is tracked like an AI body: `bodyTracked`, `bytes`, `bytesAtGone` and the rest, read only as the app reads. The reference hands the app **an equivalent stream, not the same object** (measured on `wrangler dev`: a runtime reads a stream given to `new Response()` internally, so the same object couldn't be observed): same chunks, chunk boundaries and errors, a byte stream stays a byte stream, and a cancel goes straight to the original with its reason. A `Response` and an async iterable come back as the same object, with their body or iteration timed.
- **Calls outside a marked request** go straight to the binding: the same result object, nothing else done.

Token numbers, `format: "workers-ai"`: told apart by `usage.neurons`, or an event with a `response` string and no `choices`. Text: `choices[].delta.content` (or `message.content` in a whole answer), or `response` in an event with no `choices`. Measured on `@cf/ibm-granite/granite-4.0-h-micro` (2026-12-10): every streamed chunk's `usage` is **that chunk's own share** (prompt 36 on the first, completion 1 per token after), not a running count, so they're added up; the last event, `{ "response": "", "usage": … }`, holds the totals, which replace the sum. A call stopped early shows the tokens up to where it stopped.

#### Known limits

- **Token numbers come from the providers' documented event shapes**; only Gemini's (`gemini-3.5-flash-lite`, 2026-12-09) and Workers AI's (`@cf/ibm-granite/granite-4.0-h-micro`, 2026-12-10) were checked against the real service. A format Caliper doesn't know is bytes only. Workers AI models that stream `{ "response": … }` per chunk weren't seen (the one tried was deprecated); their text counts, their usage rule is unchecked.
- **Redaction misses a lower-case-only token under 32 characters**, such as a 25-character lower-case API key: it can't be told apart from an id like a cuid, so it's kept. Redacting it would also hide every cuid.
- Only `fetch()` calls are recorded: not `pg`, Prisma, `node:http` or raw sockets.
- **Platform bindings aren't `fetch()` calls** (Workers AI's `env.AI.run()` never passes through `globalThis.fetch`, checked). Only AI bindings named in `aiBindings`, and only their `run()`, are recorded; service bindings, D1 and KV aren't. Anything else can be labelled with `run.aiCall()`.
- **aiBindings patches the binding object** (once, on the object itself; `env` is one object shared by every request on Workers, measured), so a call records only inside `run.track()` of a run that named it. A binding that can't be patched (frozen) is left alone, and `problems` says so.
- **A streamed binding or aiCall result comes back as an equivalent stream, not the same object** (see above). An async iterable's chunks aren't read for token numbers, and its `bytes` count only byte and string chunks.
- Without AsyncLocalStorage nothing is recorded, and `problems` says so.
- Cloudflare Workers: run locally only (`wrangler dev` 4.172.1, `nodejs_als`, compatibility date 2026-11-17, `request.signal` and response cancel both seen), not deployed and not with `nodejs_compat`. `aiBindings` was run there against the real Workers AI binding (remote), `@cf/ibm-granite/granite-4.0-h-micro` only: a stream returned straight, a stream read to its end on the server first, and a whole answer. On a route still reading the binding's stream before it returned a response, `request.signal` didn't fire when the page was left (1 run), so no `clientGone` was recorded. Not yet tested: Next.js patching `fetch` after the reference has. Next.js patching first was tested once.

### Client disconnect

`clientGone` is when the server noticed the client had left before the response finished (Stop clicked, tab closed): ms since the request reached the route, like marks. `goneVia` says how it was detected:

- `"response closed before it finished (node:http)"`: the response closed before everything was written out.
- `"request.signal abort"`: the incoming request's signal fired. It counts only before the response was returned, or while a reply passed through `watchFirstChunk` was still streaming. After any other body has been returned, the server can't see when that body finished (some runtimes abort the signal after every normal finish), so it isn't counted and `problems` says so.
- `"response cancelled"`: the runtime cancelled a reply passed through `watchFirstChunk` before it ended. It's noted before the cancel goes on to the reply's source, so when that source is an AI call's body (piped straight through), the call is still open at `clientGone`. On Cloudflare Workers (`wrangler dev` 4.172.1) this came 0–5 ms before `request.signal` fired, in 8 of 8 Stop or leave runs.

With the fetch adapter, `clientGone` is the earliest of the two, `goneVia` names that one, and `goneSignals` keeps each one's own time: `{ "requestSignal": 1536, "responseCancelled": 1531 }` (either may be absent).

It's when the server *noticed*, which can be after the client left. A request whose runtime has no `request.signal` gets no `clientGone`, and `problems` says `can't detect client disconnect on this runtime`. On Cloudflare Workers the signal only fires with a compatibility date of 2026-11-17 or later, or the `enable_request_signal` flag, which code can't check from inside: a Workers record with no `clientGone` says it wasn't confirmed, unless the app passes `requestSignal: true` to confirm the flag is on.

With autoMarks, each AI call whose body was still open at `clientGone` gets `bytesAtGone` (bytes the app had read by then). When that body finishes, is cancelled or fails, it gets `bytesAfterGone` (bytes read after the client left) and `endAfterGoneMs` (how long after `clientGone` it stopped). An app that passes the abort on to its model call shows `error: "aborted"`, `bytesAfterGone: 0` and a small `endAfterGoneMs`. One that doesn't shows the bytes the model kept sending.

### `runtime`

Include it only when the server has detected where it runs. Never guess or default it. The only value defined so far is `"workers"`: Cloudflare Workers, detected by `navigator.userAgent === "Cloudflare-Workers"`. On Workers, `Date.now()` only advances at I/O, so a span with only computation inside can read 0 ms. When the record says `"workers"`, Caliper prints a note saying so. Without the field, Caliper prints no runtime note.

## Endpoint

`GET /__caliper/timings/:id` with `Authorization: Bearer <secret>`.

The checks run in this order, and the first one that fails decides the answer:

| # | Check | Answer |
|---|---|---|
| 1 | no secret configured | **404**, like any unknown route |
| 2 | bearer missing, not in the `Bearer <token>` form, or wrong | **401**, before the store is read |
| 3 | id malformed | **400** |
| 4 | no record for the id, or it expired | **404** |
| 5 | otherwise | **200**, the record as JSON |

Caliper's token pre-check depends on this order. Before any marked request it asks for the id `caliper.precheck`. The `.` makes that id invalid, so it can never name a record: with the right token the answer is 400, with a wrong one 401, and with the feature off 404.

A failure reading the store (step 4) answers **500**.

The reference answers 401, 400, 404 and 500 with a JSON body `{ "error": { "code": …, "message": … } }`. The codes are `UNAUTHORIZED`, `INVALID_RUN_ID`, `NOT_FOUND` and `STORE_ERROR`, and every answer carries `cache-control: no-store`. Caliper reads only the status, so the bodies are informative.

The endpoint must not redirect. Caliper doesn't follow redirects, so the token can't be carried anywhere else.

## Cross-origin

If the page calls the API on another origin, the CORS preflight must allow the `x-caliper-run` and `x-caliper-token` request headers. Caliper hasn't been tested against a cross-origin API yet.
