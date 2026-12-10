// Fetch adapter (Web Request/Response), for runtimes and frameworks that speak fetch: Hono on
// Cloudflare Workers, and others. The token is passed on every call, because on Workers the
// secret is only available inside a request (env). handle() answers only the timings endpoint;
// start() is called first thing in the route to be timed; finish() goes on its response.
import type { AsyncLocalStorageClass } from "./autoMarks.ts";
import { answerTimings, logFailure } from "./endpoint.ts";
import { isValidRunId, RUN_HEADER, TOKEN_HEADER, type TimingStore } from "./protocol.ts";
import { CaliperRun, isWorkers } from "./run.ts";
import { tokenMatches } from "./token.ts";

export * from "./index.ts";

export type FetchTimingsOptions = {
  // The CALIPER_TOKEN secret. Unset or empty: nothing is recorded and handle() answers nothing.
  token: string | undefined;
  store: TimingStore;
};

export type StartOptions = FetchTimingsOptions & {
  // Keeps a save alive after the response is returned (Workers: ctx.waitUntil). The save runs either way.
  defer?: (p: Promise<void>) => void;
  // Time every outgoing fetch() the route makes inside run.track() (SPEC.md, "Calls"). Off by default.
  autoMarks?: boolean;
  // More hosts to label "likely AI provider" (besides the built-in list). A label, not proof.
  aiHosts?: readonly string[];
  // The AsyncLocalStorage class autoMarks needs, e.g. from "node:async_hooks" (Workers: with the
  // nodejs_als or nodejs_compat flag). Default: globalThis.AsyncLocalStorage, where the runtime has one.
  asyncLocalStorage?: AsyncLocalStorageClass;
  // The app confirms request.signal fires when the client disconnects on this runtime. Only read on
  // Cloudflare Workers, where it can't be checked: compatibility date 2026-11-17 or later, or the
  // enable_request_signal flag. Without it, a record with no clientGone says it wasn't confirmed.
  requestSignal?: boolean;
  // Cloudflare Workers: the names of AI bindings in env to time (e.g. ["AI"] for env.AI), with env.
  // Each binding's run() is patched once; it records only inside run.track() of a marked request,
  // and every other call goes straight to the binding. Needs AsyncLocalStorage, like autoMarks;
  // doesn't need autoMarks.
  aiBindings?: readonly string[];
  env?: unknown;
};

// GET /__caliper/timings/:id, checked in SPEC.md's order: the answer, or null for any other
// request and for every request when no secret is set, so the app answers it like any unknown route.
export async function handle(request: Request, { token, store }: FetchTimingsOptions): Promise<Response | null> {
  const answer = await answerTimings(request.method, request.url, request.headers.get("authorization"), token || undefined, store);
  if (!answer) return null;
  return new Response(JSON.stringify(answer.body), {
    status: answer.status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// A CaliperRun when the request carries a valid x-caliper-run and the right x-caliper-token,
// otherwise null, and the request runs unmarked. A malformed id is ignored here; the endpoint
// rejects it with 400 when Caliper asks for it. Marks are measured from this call. Never throws.
export async function start(request: Request, { token, store, defer, autoMarks = false, aiHosts, asyncLocalStorage, requestSignal = false, aiBindings, env }: StartOptions): Promise<CaliperRun | null> {
  try {
    const arrived = Date.now();
    const secret = token || undefined;
    const id = request.headers.get(RUN_HEADER);
    if (id === null || !secret) return null;
    const given = request.headers.get(TOKEN_HEADER);
    if (given === null || !isValidRunId(id)) return null;
    if (!(await tokenMatches(given, secret))) return null;
    const als = asyncLocalStorage ?? (globalThis as { AsyncLocalStorage?: AsyncLocalStorageClass }).AsyncLocalStorage ?? null;
    const run = new CaliperRun(id, store, {
      start: arrived,
      ...(defer && { defer }),
      ...(autoMarks && { autoMarks: { asyncLocalStorage: als, ...(aiHosts && { aiHosts }) } }),
      ...(aiBindings && { aiBindings: { env, names: aiBindings, asyncLocalStorage: als } }),
    });
    watchDisconnect(run, request, requestSignal);
    return run;
  } catch (err) {
    logFailure("Caliper timings off for this request", err);
    return null;
  }
}

// Notes the response's status and returns the response as it was. A streamed reply passed
// through run.watchFirstChunk is saved at its first chunk with bytes; any other reply is saved
// here. Never throws.
export function finish(run: CaliperRun, response: Response): Response {
  try {
    run.responseReturned();
    run.status = response.status;
    if (!run.savesOnStream) void run.save();
  } catch (err) {
    logFailure("Caliper timing record not saved", err);
  }
  return response;
}

const WORKERS_UNCONFIRMED =
  "client disconnect not confirmed on Workers: needs compatibility date 2026-11-17 or later, or enable_request_signal (pass requestSignal: true once it's on)";

// request.signal's abort is the client leaving. No signal: nothing can be detected, and the record
// says so. On Workers the signal may never fire (flag off), which can't be checked from inside.
function watchDisconnect(run: CaliperRun, request: Request, confirmed: boolean) {
  try {
    const signal = request.signal as AbortSignal | undefined;
    if (!signal || typeof signal.addEventListener !== "function") {
      run.noDisconnectDetection();
      return;
    }
    if (isWorkers() && !confirmed) run.disconnectUnconfirmed(WORKERS_UNCONFIRMED);
    if (signal.aborted) run.requestAborted();
    else signal.addEventListener("abort", () => run.requestAborted(), { once: true });
  } catch (err) {
    logFailure("Caliper disconnect watch not set", err);
  }
}
