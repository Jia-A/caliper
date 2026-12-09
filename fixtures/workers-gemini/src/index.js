// A small Cloudflare Worker for real-app checks of caliper-timings on Workers: one page with a text
// box, and two routes that stream an answer from Gemini with plain fetch (no SDK).
//   /api/answer-forward    passes request.signal on to the Gemini call (stops when the user leaves)
//   /api/answer-noforward  doesn't
// Pages: /forward and /noforward (same page, posting to its route).
// Secrets come from .dev.vars (gitignored): GEMINI_API_KEY, CALIPER_TOKEN. The key is never logged.
import { AsyncLocalStorage } from "node:async_hooks";
import { CaliperTimingsDO, DurableObjectStore, finish, handle, start } from "caliper-timings/workers";

export { CaliperTimingsDO };

const MODEL = "gemini-3.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const store = new DurableObjectStore(env.CALIPER_TIMINGS_DO);

    if (url.pathname.startsWith("/__caliper/")) {
      return (await handle(request, { token: env.CALIPER_TOKEN, store })) ?? new Response("Not found", { status: 404 });
    }
    if (request.method === "GET" && (url.pathname === "/forward" || url.pathname === "/noforward")) {
      return new Response(page(url.pathname.slice(1)), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (request.method === "POST" && url.pathname === "/api/answer-forward") return answer(request, env, ctx, store, true);
    if (request.method === "POST" && url.pathname === "/api/answer-noforward") return answer(request, env, ctx, store, false);
    return new Response("Not found", { status: 404 });
  },
};

async function answer(request, env, ctx, store, forward) {
  const run = await start(request, {
    token: env.CALIPER_TOKEN,
    store,
    defer: (p) => ctx.waitUntil(p),
    autoMarks: true,
    asyncLocalStorage: AsyncLocalStorage,
    requestSignal: true, // compatibility_date is 2026-11-17
  });

  const body = await request.json().catch(() => ({}));
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question) return json({ error: "question required" }, 400);
  if (!env.GEMINI_API_KEY) return json({ error: "GEMINI_API_KEY isn't set in .dev.vars" }, 500);

  const call = () =>
    fetch(GEMINI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: question }] }] }),
      ...(forward && { signal: request.signal }),
    });

  let upstream;
  try {
    upstream = await (run ? run.track(call) : call());
  } catch (err) {
    return json({ error: `model call failed (${err?.name ?? "error"})` }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel();
    return json({ error: `model answered ${upstream.status}` }, upstream.status === 429 ? 429 : 502);
  }

  const stream = run ? run.watchFirstChunk(upstream.body) : upstream.body;
  const res = new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  return run ? finish(run, res) : res;
}

const json = (value, status) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function page(route) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Ask (${route})</title>
<style>body{font:16px system-ui;max-width:40rem;margin:2rem auto}#answer{white-space:pre-wrap;margin-top:1rem;min-height:4rem}</style>
</head>
<body>
<h1>Ask (${route})</h1>
<label for="q">Question</label>
<input id="q" type="text" size="50" autocomplete="off">
<button id="ask" type="button">Ask</button>
<button id="stop" type="button">Stop</button>
<div id="answer" aria-live="polite"></div>
<script>
const out = document.getElementById("answer");
let controller = null;
document.getElementById("stop").onclick = () => controller?.abort();
document.getElementById("ask").onclick = async () => {
  controller?.abort();
  controller = new AbortController();
  out.textContent = "";
  try {
    const res = await fetch("/api/answer-${route}", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: document.getElementById("q").value }),
      signal: controller.signal,
    });
    if (!res.ok) { out.textContent = "Error: " + (await res.text()); return; }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value.replace(/\\r/g, "");
      let i;
      while ((i = buf.indexOf("\\n\\n")) >= 0) {
        const event = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of event.split("\\n")) {
          if (!line.startsWith("data:")) continue;
          try {
            const parts = JSON.parse(line.slice(5)).candidates?.[0]?.content?.parts ?? [];
            for (const p of parts) if (typeof p.text === "string" && !p.thought) out.textContent += p.text;
          } catch {}
        }
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") out.textContent += "\\nError: " + err.message;
  }
};
</script>
</body>
</html>`;
}
