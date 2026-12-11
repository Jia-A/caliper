// noforward: no signal on the model call, and reads the model's stream to its end itself (as an SDK that
// consumes the provider stream does), whatever happens to the response.
import { finish, start } from "caliper-timings/fetch";
import { options, PROVIDER_URL } from "../../../lib/caliper.js";
export const dynamic = "force-dynamic";
const FORWARD = false;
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
