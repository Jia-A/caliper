<p align="center">
  <img src="https://raw.githubusercontent.com/Jia-A/caliper/main/.github/assets/logo.svg" width="72" height="72" alt="Caliper logo">
</p>

<h1 align="center">caliper-timings</h1>

<p align="center">The server half of <a href="https://github.com/Jia-A/caliper">Caliper</a>: what happened inside one marked request.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/caliper-timings"><img alt="npm caliper-timings" src="https://img.shields.io/npm/v/caliper-timings?label=caliper-timings&color=4c7656"></a>
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-4c7656">
  <img alt="Node version" src="https://img.shields.io/node/v/caliper-timings?color=4c7656">
  <img alt="No runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-555">
  <img alt="Built with Claude Code" src="https://img.shields.io/badge/built%20with-Claude%20Code-D97757?logo=claude&logoColor=white">
</p>

<p align="center">
  <a href="https://caliper-audit.vercel.app/report">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Jia-A/caliper/main/.github/assets/timings-dark.png">
      <img alt="Inside the server, from a real Caliper report: postgres 506 ms over its 100 ms limit, model call to first bytes sent 540 ms over its 450 ms limit, and the Request Map with each prompt part's size and source." src="https://raw.githubusercontent.com/Jia-A/caliper/main/.github/assets/timings-light.png" width="760">
    </picture>
  </a>
</p>

## Quick start

```sh
npm install caliper-timings
export CALIPER_TOKEN=$(openssl rand -hex 24)
```

Put the same value in both places: the server's environment, as `CALIPER_TOKEN`, and the shell that runs `caliper audit`. Then wire it into your server: pick your runtime in the [caliper-timings docs](https://caliper-audit.vercel.app/docs/timings).

## What it records, and what it never records

| Records | Never records |
|---|---|
| The ms of each mark you set, from when `start()` ran | The text of any message or prompt part |
| Each prompt message's role and size in UTF-8 bytes | A role that could be text: anything but a lowercase name is stored as `?` |
| Problems it hit (a bad mark name, an unreadable message), by number only | Anything for a request Caliper didn't mark |
| With `autoMarks: true`: each outgoing `fetch()` call's method, host, path, status and times, and for likely AI providers the body's bytes and when it finished or was cancelled | Headers, bodies, cookies, query strings, or secret-looking path segments of those calls |
| With `aiBindings` (Workers AI's `env.AI`) or `run.aiCall()`: the binding's name and model id, or your label, and the call's times, bytes and token counts | The inputs, the answer's text, or a model id that isn't a plain name |

## Docs

📖 **Full documentation → https://caliper-audit.vercel.app/docs**

- [Install and token setup](https://caliper-audit.vercel.app/docs/timings/install)
- [Node (`node:http`)](https://caliper-audit.vercel.app/docs/timings/node)
- [Next.js App Router (and Vercel)](https://caliper-audit.vercel.app/docs/timings/nextjs)
- [Cloudflare Workers](https://caliper-audit.vercel.app/docs/timings/cloudflare-workers)
- [Privacy](https://caliper-audit.vercel.app/docs/timings/privacy)
- [`aiBindings`](https://caliper-audit.vercel.app/docs/timings/ai-calls): new in 0.7.1, times Workers AI's `env.AI.run()` like an AI `fetch()`
- [`run.aiCall(name, fn)`](https://caliper-audit.vercel.app/docs/timings/ai-calls): new in 0.7.1, label your own AI call

**Limits:** autoMarks see `fetch()` only; `aiBindings` times only AI bindings' `run()` (not service bindings, D1/KV), and hands back a streamed answer as an equivalent stream, not the same object. Label any other AI call with `run.aiCall()`. See [Known limits](https://caliper-audit.vercel.app/docs/timings/known-limits).

[How it was built](https://github.com/Jia-A/caliper#how-it-was-built) · MIT licensed.
