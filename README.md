<p align="center">
  <img src="https://raw.githubusercontent.com/Jia-A/caliper/main/.github/assets/logo.svg" width="72" height="72" alt="Caliper logo">
</p>

<h1 align="center">Caliper</h1>

<p align="center">See every step of the wait between a click and your AI feature's first word.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/caliper-ai"><img alt="npm caliper-ai" src="https://img.shields.io/npm/v/caliper-ai?label=caliper-ai&color=4c7656"></a> <a href="https://www.npmjs.com/package/caliper-timings"><img alt="npm caliper-timings" src="https://img.shields.io/npm/v/caliper-timings?label=caliper-timings&color=4c7656"></a>
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-4c7656">
  <img alt="Node version" src="https://img.shields.io/node/v/caliper-ai?color=4c7656">
  <img alt="Browser: Chromium only" src="https://img.shields.io/badge/browser-Chromium%20only-555">
  <img alt="Built with Claude Code" src="https://img.shields.io/badge/built%20with-Claude%20Code-D97757?logo=claude&logoColor=white">
</p>

<p align="center">
  <a href="https://caliper-audit.vercel.app/report">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Jia-A/caliper/main/.github/assets/report-dark.png">
      <img alt="The top of a real Caliper report: Quill's generate button. Verdict: people waited 1514 ms for the first word in the one warm run." src="https://raw.githubusercontent.com/Jia-A/caliper/main/.github/assets/report-light.png" width="860">
    </picture>
  </a>
</p>

## Your AI reply feels slow. Is it the model?

Maybe. Caliper opens your AI feature in a real Chromium, clicks it like a user, and splits the wait from the click to the first word on screen into every step: in the browser, and, if you add its server half, inside your server. Each step is held against its own limit.

## Quick start

```sh
npm install -g caliper-ai
npx playwright@1.64.1 install chromium
caliper audit https://your-app.example.com --measure "^(re)?generate$" --output textarea
```

Every audit that finishes writes `caliper-report.html` in the current directory. The last terminal line says where.

## What you get

| Feature | What it tells you |
|---|---|
| **Timeline** | Every run from the click (or a chat send) to the first word, split into steps, with the one furthest over its limit named. |
| **Inside the server** | With caliper-timings in your app, one marked request reports the steps you mark (a database query, the model call) on your server's clock. |
| **Request Map** | The size of each part of the prompt and who wrote it. Sizes only: the prompt text is never recorded or shown. |
| **Advice** | Next steps that fire only from a number this run measured, and always quote that number and where its threshold comes from. |
| **Checks** | One flag each: whether Stop makes the browser abort the AI request, what a second click does to the first, whether a markdown image the model was told to write becomes a request (a data-leak path), and where your CSP lets images load from. |

## Two packages

| Package | What it is |
|---|---|
| [caliper-ai](https://caliper-audit.vercel.app/docs/cli) | The CLI. Times your AI feature in Chromium from the click to the first word, step by step, and writes an HTML report. |
| [caliper-timings](https://caliper-audit.vercel.app/docs/timings) | Optional, in your server. A request Caliper marks reports the steps you name and the size of each part of the prompt, never its text. Off unless you set your own `CALIPER_TOKEN`. |

## Docs

📖 **Full documentation → https://caliper-audit.vercel.app/docs**

- [Install](https://caliper-audit.vercel.app/docs/install)
- [Your first audit](https://caliper-audit.vercel.app/docs/first-audit)
- [Reading the report](https://caliper-audit.vercel.app/docs/reading-the-report)
- [Flags reference](https://caliper-audit.vercel.app/docs/cli/flags)
- [caliper-timings: install and token setup](https://caliper-audit.vercel.app/docs/timings/install)
- [Upload, then analyse (`--file`)](https://caliper-audit.vercel.app/docs/cli/upload): new in 0.7.1, upload a file before the click, timed apart from the AI timing
- [`caliper --version`](https://caliper-audit.vercel.app/docs/cli/flags): new in 0.7.1, prints the installed version
- [caliper-timings `aiBindings`](https://caliper-audit.vercel.app/docs/timings/ai-calls): new in 0.7.1, times Workers AI's `env.AI.run()` like an AI `fetch()`
- [caliper-timings `run.aiCall(name, fn)`](https://caliper-audit.vercel.app/docs/timings/ai-calls): new in 0.7.1, label your own AI call

**Limits:** Chromium only · HTTP, not WebSockets · timings, not a diagnosis · Pre-Flight Time and Ghost Tokens need caliper-timings to see the AI call: a `fetch()` (autoMarks), Workers AI's `env.AI` (aiBindings, caliper-timings 0.7.1), or one the app labels with `run.aiCall()` · `--file` uploads through the page's own `<input type="file">` only, set before any `--step` (no drag-and-drop-only uploads, no frames) · all runs share one browser profile, so what the app saves (history, galleries, drafts) carries over: run 1 is a first visit · a step after a run that doesn't finish within 15 s (provisional) is stopped by a watchdog: that run is untimed if its numbers weren't complete yet, or the audit ends if the browser stops answering · if the computer sleeps during an audit, that run can show as a timeout or a watchdog stop; if it sleeps while a run waits for the reply, the run can also finish with numbers that leave the sleep out (they come from the browser's clock, which pauses during sleep). Keep the machine awake (macOS: `caffeinate -i`). [Known limits](https://caliper-audit.vercel.app/docs/cli/known-limits)

## How it was built

Built with Claude Code, which wrote most of the design, the implementation and the tests. The problem was chosen first: AI features feel slow, and nobody can say where the time goes. The Request Map came from a question about what fills a prompt. After Caliper worked on its first app, Quill, it was tested on strangers' apps of different kinds; it fell short there, and those findings shaped 0.6.1. Features that didn't serve the core question were left out.

MIT licensed.
