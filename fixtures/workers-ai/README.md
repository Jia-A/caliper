# workers-ai fixture

A small Cloudflare Worker for checking caliper-timings' `aiBindings` against the real Workers AI binding
(`env.AI`, no `fetch`): one page with a text box, and three routes on `@cf/ibm-granite/granite-4.0-h-micro`
(the cheapest text model on Workers AI's pricing page on 2026-12-10: $0.017 per M input tokens, $0.112 per
M output tokens), `max_tokens` 300.

- `/api/stream`: `stream: true`, the binding's stream returned straight to the browser (through `watchFirstChunk`).
- `/api/buffered`: `stream: true`, read to its end on the server first, then sent in one piece.
- `/api/once`: no stream; the answer's text sent as one event.
- Pages: `/stream`, `/buffered`, `/once`.
- caliper-timings with `aiBindings: ["AI"]` (no `autoMarks`), `nodejs_als`, `compatibility_date` 2026-11-17, Durable Object store.

Workers AI bindings are always remote, even under `wrangler dev`: every call uses Neurons (free: 10,000 a day).
Needs `wrangler login`.

## Run (local only)

```sh
cp .dev.vars.example .dev.vars          # fill in CALIPER_TOKEN; .dev.vars is gitignored
npm install
npm install --no-save <path to caliper-timings-x.y.z.tgz>   # the packed build under test
npm run dev                             # wrangler dev on http://localhost:8791

CALIPER_TOKEN=… caliper audit http://localhost:8791/stream \
  --prompt "Write about 200 words on the history of measuring tools, in plain prose." \
  --input "#q" --measure "^Ask$" --output "#answer" --stop "^Stop$" --runs 1 \
  --server-timings http://localhost:8791 --server-runs 1 --ghost-tokens --report reports/stream.html
```

## What a run showed (wrangler 4.172.1, local, remote Workers AI binding, 2026-12-10)

One audit per route, `--runs 1 --server-runs 1` (plus `--stop --ghost-tokens` on `/stream` and `/buffered`).

| Route | Pre-Flight | Ghost Tokens | Marked visit's call (ms after arrival) |
|---|---|---|---|
| `/stream` | good, 24 ms | good: Stop and leave, the binding's stream cancelled 0 ms after the client left (`response cancelled`), 0 bytes after | resolved 676, first bytes 1180, end 9958; 134,372 bytes; usage 46 in / 300 out |
| `/buffered` | good, 4 ms | not a valid test (see below); Stop not tested (doesn't stream) | resolved 333, first bytes 790, end 8818; usage 46 / 297 |
| `/once` | good, 3 ms | not run | resolved = end = 7721; usage 46 / 267 (whole answer, no bytes) |

On `/buffered`, Ghost Tokens' walk-away run tested nothing: it leaves 500 ms after the first word, and this
route's first word only arrives once the whole answer has been read and sent (first word at 8583 ms; the
request ended 200 OK at 8759 ms). So the client left after the response had ended.

Checked again by leaving mid-read (a script, not `caliper audit`: Chromium clicks Ask, then goes to
`about:blank` 2078 ms later, while the route is still reading the binding's stream), 2 runs:

| Run | Marked | Server saw the client leave? | The binding call |
|---|---|---|---|
| 1 | no (the script sent no token) | no record | the request ran on to 9513 ms and answered 200 |
| 2 | yes | no: no `clientGone`, no `goneSignals` (neither `request.signal` nor a response cancel) | first bytes 1570, ran to its end at 9025; usage 46 / 282 |

So on this route, with compatibility date 2026-11-17 and `requestSignal: true`, no disconnect signal reached
the server while it was still reading the answer (1 marked run). Why isn't known.
