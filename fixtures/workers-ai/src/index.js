// A small Cloudflare Worker for real-app checks of caliper-timings' aiBindings: one page with a
// text box, and three routes that answer through the Workers AI binding (env.AI), no fetch:
//   /api/stream    stream: true, the binding's stream returned straight to the browser
//   /api/buffered  stream: true, read to its end on the server first, then sent in one piece
//   /api/once      no stream: the whole answer object, sent as one event
// Pages: /stream, /buffered, /once (same page, posting to its route; the page reads events).
// Secrets come from .dev.vars (gitignored): CALIPER_TOKEN.
import { AsyncLocalStorage } from "node:async_hooks";
import { CaliperTimingsDO, DurableObjectStore, finish, handle, start } from "caliper-timings/workers";

export { CaliperTimingsDO };

// The cheapest text model on Workers AI's pricing page (2026-12-10): $0.017 per M input tokens,
// $0.112 per M output tokens.
const MODEL = "@cf/ibm-granite/granite-4.0-h-micro";
const MAX_TOKENS = 300;
const ROUTES = ["stream", "buffered", "once"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const store = new DurableObjectStore(env.CALIPER_TIMINGS_DO);

    if (url.pathname.startsWith("/__caliper/")) {
      return (await handle(request, { token: env.CALIPER_TOKEN, store })) ?? new Response("Not found", { status: 404 });
    }
    const route = url.pathname.replace(/^\/(api\/)?/, "");
    if (!ROUTES.includes(route)) return new Response("Not found", { status: 404 });
    if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
      return new Response(page(route), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (request.method === "POST" && url.pathname.startsWith("/api/")) return answer(request, env, ctx, store, route);
    return new Response("Not found", { status: 404 });
  },
};

async function answer(request, env, ctx, store, route) {
  const run = await start(request, {
    token: env.CALIPER_TOKEN,
    store,
    defer: (p) => ctx.waitUntil(p),
    env,
    aiBindings: ["AI"],
    asyncLocalStorage: AsyncLocalStorage,
    requestSignal: true, // compatibility_date is 2026-11-17
  });

  const body = await request.json().catch(() => ({}));
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question) return json({ error: "question required" }, 400);

  const messages = [{ role: "user", content: question }];
  run?.prompt(messages);
  const work = async () => {
    if (route === "once") {
      const result = await env.AI.run(MODEL, { messages, max_tokens: MAX_TOKENS });
      // One event in the shape the page reads; the answer object itself stays on the server.
      const text = result?.choices?.[0]?.message?.content ?? result?.response ?? "";
      return new Response(`data: ${JSON.stringify({ response: text })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    const stream = await env.AI.run(MODEL, { messages, max_tokens: MAX_TOKENS, stream: true });
    if (route === "buffered") {
      const all = await new Response(stream).text();
      return new Response(all, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(run ? run.watchFirstChunk(stream) : stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  };

  let res;
  try {
    res = await (run ? run.track(work) : work());
  } catch (err) {
    // The binding's own error message can carry ids: only its code is passed on.
    const code = /^\d{4}/.exec(String(err?.message ?? ""))?.[0];
    res = json({ error: `model call failed${code ? ` (${code})` : ""}` }, 502);
  }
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
    const res = await fetch("/api/${route}", {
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
          if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
          try {
            const e = JSON.parse(line.slice(5));
            const t = e.choices?.[0]?.delta?.content ?? (e.choices ? "" : e.response);
            if (typeof t === "string") out.textContent += t;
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
