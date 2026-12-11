// forward: passes request.signal to the model call and pipes the model's body straight through.
import { finish, start } from "caliper-timings/fetch";
import { options, PROVIDER_URL } from "../../../lib/caliper.js";
export const dynamic = "force-dynamic";
const FORWARD = true;
export async function POST(request) {
  const run = await start(request, options);
  const call = () => fetch(PROVIDER_URL, { method: "POST", body: "{}", ...(FORWARD && { signal: request.signal }) });
  const res = await (run ? run.track(call) : call());
  const body = FORWARD ? res.body : new ReadableStream({
    async start(c) {
      const r = res.body.getReader();
      for (;;) { const { value, done } = await r.read(); if (done) break; try { c.enqueue(value); } catch {} }
      try { c.close(); } catch {}
    },
  });
  const response = new Response(run ? run.watchFirstChunk(body) : body, { headers: { "content-type": "text/event-stream" } });
  return run ? finish(run, response) : response;
}
