# next-ghost fixture

A small Next.js app (App Router, `next build` + `next start`) for checking Ghost Tokens end to end on a real
framework, local only. A mock OpenAI-compatible provider (`provider.mjs`) streams 30 chunks 100 ms apart, with
usage at the end. Two routes call it, with caliper-timings' autoMarks on:

- `/api/forward`: passes `request.signal` to the model call and pipes the model's body straight through.
- `/api/noforward`: no signal on the model call, and reads the model's stream to its end itself.
- Page: `/?mode=forward` or `/?mode=noforward` (Generate, Stop, `#out`).

Not a dependency of either package. It uses this repo's caliper-timings (built, packed, installed with
`--no-save`) and CLI (built).

## Run

```sh
npm install
npm test
```

`test.mjs` runs one marked walk-away run (`--ghost-tokens --server-timings`) per route and checks:
forward = 0 bytes from the provider after the client left; noforward = more than 0. It isn't in the
packages' pre-commit list: it builds both packages and the Next app first (see "took" in its output).
