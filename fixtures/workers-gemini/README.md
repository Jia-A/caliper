# workers-gemini fixture

A small Cloudflare Worker for checking caliper-timings on Workers against a real provider: one page with a
text box, and two routes that stream from Gemini (`gemini-3.5-flash-lite`) with plain `fetch`.

- `/api/answer-forward` passes `request.signal` to the Gemini call; `/api/answer-noforward` doesn't.
- Pages: `/forward` and `/noforward`.
- caliper-timings with `autoMarks: true`, `nodejs_als`, `compatibility_date` 2026-11-17, Durable Object store.

## Run (local only)

```sh
cp .dev.vars.example .dev.vars          # fill in GEMINI_API_KEY and CALIPER_TOKEN; .dev.vars is gitignored
npm install
npm install --no-save <path to caliper-timings-x.y.z.tgz>   # the packed build under test
npm run dev                             # wrangler dev on http://localhost:8790

CALIPER_TOKEN=… caliper audit http://localhost:8790/forward \
  --prompt "Write about 300 words on the history of measuring tools, in plain prose." \
  --input "#q" --measure "^Ask$" --output "#answer" --stop "^Stop$" \
  --server-timings http://localhost:8790 --ghost-tokens --report reports/forward.html
```

## What a run showed (wrangler 4.172.1, local, 2026-12-09)

When the browser left (Stop or navigating away), the runtime cancelled the Gemini body that the route had
piped back, 0–5 ms before `request.signal` fired, on **both** routes, so this fixture can't tell them apart.
A route that reads the model's body itself instead of piping it through wasn't tested.
