// autoMarks: times every outgoing fetch() a marked request makes, with no manual marks (SPEC.md,
// "Calls"). One patch of globalThis.fetch, installed on the first request that passes the token
// check with autoMarks on. A call belongs to the run whose run.track() it started inside
// (AsyncLocalStorage, handed in by the adapter: the core imports nothing). Every call outside a
// track() goes straight to the real fetch.
//
// The rule (SPEC.md): never change the app. The app gets the very Response object, or the very
// error, the real fetch gave. Anything Caliper's part throws is caught, and the call then runs as if
// Caliper weren't installed. Never recorded: headers, bodies, cookies, query strings, fragments,
// credentials in the URL.

export type CallInfo = { method: string; host: string; path: string; ai: boolean };

// How the body was handled: tracked (wrapped, chunks counted), empty (no body: done at headers),
// untracked (left alone: not an AI call, or it couldn't be wrapped).
export type BodyHandling = "tracked" | "empty" | "untracked";

import { eventReader, type StreamFormat } from "./events.ts";

export interface CallHandle {
  format(format: StreamFormat): void;
  text(chars: number): void;
  usage(inputTokens: number | undefined, outputTokens: number | undefined): void;
  eventTooBig(): void;
  headers(status: number, body: BodyHandling): void;
  bytes(n: number): void;
  end(): void;
  cancelled(): void;
  failed(stage: "request" | "body", aborted: boolean): void;
}

// The run's side: what the wrapper reports a call to. Implemented in run.ts.
export interface CallSink {
  readonly aiHosts: readonly string[];
  begin(info: CallInfo): CallHandle | null;
  problem(text: string): void;
}

export type AsyncLocalStorageLike = {
  run<R>(store: CallSink, fn: () => R): R;
  getStore(): CallSink | undefined;
};
export type AsyncLocalStorageClass = new () => AsyncLocalStorageLike;

// "Likely AI provider": a label from the host name, never proof.
export const AI_HOSTS: readonly string[] = [
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "openrouter.ai",
  "api.groq.com",
  "api.mistral.ai",
  "api.together.xyz",
];

let als: AsyncLocalStorageLike | null = null;
let installed: { original: typeof fetch; patched: typeof fetch; state: { on: boolean } } | null = null;

// The fetch Caliper's own network calls use (the Upstash store), so they never pass through the
// wrapper: the one from before the patch, or the global one when nothing is patched.
export function rawFetch(): typeof fetch {
  return installed?.original ?? globalThis.fetch;
}

// Patches fetch once; later calls reuse it. The AsyncLocalStorage instance, or null when there's no
// global fetch to patch. May throw (a runtime that refuses the assignment): the caller catches.
export function installAutoMarks(Als: AsyncLocalStorageClass): AsyncLocalStorageLike | null {
  if (typeof globalThis.fetch !== "function") return null;
  als ??= new Als();
  if (installed === null) {
    const original = globalThis.fetch;
    const state = { on: true };
    const patched = wrapFetch(original, state);
    globalThis.fetch = patched;
    installed = { original, patched, state };
  }
  return als;
}

// Puts the original fetch back. true when it was restored; false when nothing was installed, or
// when something replaced globalThis.fetch after Caliper (that's left alone, and Caliper's wrapper,
// if it's still called through it, passes every call straight through from now on).
export function uninstallAutoMarks(): boolean {
  if (installed === null) return false;
  const { original, patched, state } = installed;
  state.on = false;
  installed = null;
  if (globalThis.fetch !== patched) return false;
  globalThis.fetch = original;
  return true;
}

// The error's own name, as fetch and AbortSignal set it; nothing else is read from it.
const isAbort = (err: unknown) => {
  try {
    return (err as { name?: unknown } | null)?.name === "AbortError";
  } catch {
    return false;
  }
};

function safely(f: () => void) {
  try {
    f();
  } catch {
    // Caliper's part only: dropped.
  }
}

function wrapFetch(real: typeof fetch, state: { on: boolean }): typeof fetch {
  return function fetch(this: unknown, ...args: Parameters<typeof globalThis.fetch>): Promise<Response> {
    let call: CallHandle | null = null;
    let ai = false;
    let signal: AbortSignal | null = null;
    try {
      if (state.on) [call, ai, signal] = begin(args);
    } catch {
      call = null;
    }
    if (call === null) return Reflect.apply(real, this, args);
    const c = call;
    // Stopped by its own signal, whatever the reason it was aborted with (Next.js aborts
    // request.signal with an error named ResponseAborted), or by an AbortError.
    const aborted = (err: unknown) => isAbort(err) || signalFired(signal);
    let pending: Promise<Response>;
    try {
      pending = Reflect.apply(real, this, args);
    } catch (err) {
      safely(() => c.failed("request", aborted(err)));
      throw err;
    }
    return pending.then(
      (res) => {
        try {
          c.headers(res.status, ai ? trackBody(res, c, aborted) : "untracked");
        } catch {
          // Recording failed: the response is still the app's, untouched or tracked.
        }
        return res;
      },
      (err: unknown) => {
        safely(() => c.failed("request", aborted(err)));
        throw err;
      },
    );
  } as typeof fetch;
}

const STANDARD_METHODS = ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"];

const signalFired = (signal: AbortSignal | null) => {
  try {
    return signal?.aborted === true;
  } catch {
    return false;
  }
};

// The call's handle, whether it's an AI call, and its own signal; [null] when it isn't recorded
// (outside a track(), not http(s), over the limit). Throws on anything unexpected: the wrapper then
// passes the call through.
function begin([input, init]: Parameters<typeof fetch>): [CallHandle | null, boolean, AbortSignal | null] {
  const sink = als?.getStore();
  if (!sink) return [null, false, null];
  let url: URL;
  let method: unknown;
  let signal: AbortSignal | null;
  try {
    const req = typeof Request === "function" && input instanceof Request ? input : null;
    url = new URL(req ? req.url : input instanceof URL ? input.href : String(input));
    method = init?.method ?? req?.method ?? "GET";
    signal = init?.signal ?? req?.signal ?? null;
  } catch {
    sink.problem("a call's URL or method couldn't be read; not recorded");
    return [null, false, null];
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return [null, false, null];
  // fetch upper-cases the standard methods; any other is kept as given when it's a plain word
  // (anything else could be text).
  const upper = typeof method === "string" ? method.toUpperCase() : "";
  const shown = STANDARD_METHODS.includes(upper) ? upper : typeof method === "string" && /^[A-Za-z]{1,16}$/.test(method) ? method : "?";
  const hostname = url.hostname;
  const ai = AI_HOSTS.includes(hostname) || sink.aiHosts.some((h) => typeof h === "string" && h.toLowerCase() === hostname);
  // url.host: name and port, never user:password. pathname: no query string, no fragment.
  return [sink.begin({ method: shown, host: url.host, path: redactPath(url.pathname), ai }), ai, signal];
}

// A path segment that looks like a secret becomes :redacted. Measured on Quill's outgoing URLs and
// known secret shapes before it was written. Kept: ids (cuid, uuid, numbers), slugs, model names.
// Redacted: a known key prefix (sk-, ghp_, xoxb-, AIza, bot<id>:, …); or, in any :-separated piece,
// a JWT, 20+ characters mixing lower case, upper case and digits, or 32+ hex digits.
// Missed by design: a lower-case-only token under 32 characters (it looks like a cuid).
const KEY_PREFIX = /^(sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|ghu_|github_pat_|xox[abprs]-|AIza|hf_|glpat-|bot\d+:)/;
const JWT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const LONG = /^[A-Za-z0-9_.~+=-]{20,}$/;
const HEX = /^[0-9a-fA-F]{32,}$/;
const MAX_PATH = 200;

const secretPiece = (p: string) => JWT.test(p) || (LONG.test(p) && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p)) || HEX.test(p);
const secretSegment = (s: string) => KEY_PREFIX.test(s) || s.split(":").some(secretPiece);

export function redactPath(path: string): string {
  const clean = path
    .split("/")
    .map((s) => (secretSegment(s) ? ":redacted" : s))
    .join("/");
  return clean.length > MAX_PATH ? `${clean.slice(0, MAX_PATH)}…` : clean;
}

const BODY_METHODS = ["arrayBuffer", "blob", "bytes", "formData", "json", "text"] as const;

function findGetter(obj: object | null, name: string): ((this: Response) => unknown) | undefined {
  for (let o = obj; o !== null; o = Object.getPrototypeOf(o) as object | null) {
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (d) return d.get as ((this: Response) => unknown) | undefined;
  }
  return undefined;
}

// Tracks an AI call's body on the same Response object: `body` and the read methods are replaced on
// this one object, so the app reads through a pass-through stream. Nothing is read until the app
// reads. clone() and bodyUsed are the object's own (native) ones: the source stream is only touched
// when the app reads, so they answer exactly as untracked. "untracked" (and the object left as it
// was) when any of it can't be applied.
function trackBody(res: Response, call: CallHandle, aborted: (err: unknown) => boolean): BodyHandling {
  const proto = Object.getPrototypeOf(res) as Record<string, unknown> | null;
  const bodyOf = findGetter(proto, "body");
  if (!bodyOf || !Object.isExtensible(res)) return "untracked";
  if (bodyOf.call(res) === null) return "empty";
  let contentType = "";
  try {
    contentType = res.headers.get("content-type") ?? "";
  } catch {
    // unreadable: counted as not an event stream
  }

  let source: unknown = null;
  let wrapped: ReadableStream<Uint8Array> | null = null;
  // The stream for the body as it is now: clone() swaps the object's stream for a new one, and then
  // `body` is a new object, as it is untracked.
  const current = (): ReadableStream<Uint8Array> | null => {
    const src = bodyOf.call(res) as ReadableStream<Uint8Array> | null;
    if (src === null) return null;
    if (src !== source) {
      source = src;
      try {
        wrapped = passThrough(src, call, aborted, contentType);
      } catch {
        wrapped = src; // can't wrap here: the app reads the real stream, uncounted
      }
    }
    return wrapped;
  };

  const own: string[] = [];
  try {
    Object.defineProperty(res, "body", { get: current, configurable: true, enumerable: false });
    own.push("body");
    for (const name of BODY_METHODS) {
      const native = proto?.[name];
      if (typeof native !== "function") continue;
      Object.defineProperty(res, name, {
        value: function (this: unknown, ...args: unknown[]) {
          if (this !== res) return Reflect.apply(native, this, args);
          const src = bodyOf.call(res) as ReadableStream<Uint8Array> | null;
          // Used, locked or no body: the native method gives the native answer.
          if (src === null || res.bodyUsed || src.locked) return Reflect.apply(native, res, args);
          const body = current();
          // The app locked the tracked stream (getReader) without reading: the native method on a
          // locked body, for the native error.
          if (body !== src && body?.locked) {
            const locked = new Response("x");
            locked.body!.getReader();
            return Reflect.apply(native, locked, args);
          }
          // Read through the tracked stream; content-type kept for blob() and formData().
          return Reflect.apply(native, new Response(body, { headers: res.headers }), args);
        },
        configurable: true,
        writable: true,
        enumerable: false,
      });
      own.push(name);
    }
  } catch {
    for (const name of own) safely(() => delete (res as unknown as Record<string, unknown>)[name]);
    return "untracked";
  }
  return "tracked";
}

// Passes the source's chunks through as the reader asks for them: highWaterMark 0, so nothing is
// read ahead, and each chunk reaches the app as it arrives, same bytes and same boundaries. A byte
// stream, like fetch's own, so BYOB readers still work. Errors are the source's own errors.
// An event stream's chunks also go through eventReader (numbers only), just before they're passed
// on: enqueue hands the chunk's buffer to the app, so it can't be read after. Anything else is
// format "unknown", bytes only.
function passThrough(src: ReadableStream<Uint8Array>, call: CallHandle, aborted: (err: unknown) => boolean, contentType: string): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let events: ReturnType<typeof eventReader> | null = null;
  if (/^\s*text\/event-stream/i.test(contentType)) {
    events = eventReader({
      format: (f) => call.format(f),
      text: (n) => call.text(n),
      usage: (i, o) => call.usage(i, o),
      tooBig: () => call.eventTooBig(),
    });
  } else {
    safely(() => call.format("unknown"));
  }
  const parse = (f: () => void) => {
    try {
      f();
    } catch {
      events = null; // the count stops; the app's stream doesn't
    }
  };
  let over = false;
  const last = (f: () => void) => {
    if (over) return;
    over = true;
    safely(f);
  };
  return new ReadableStream(
    {
      type: "bytes",
      async pull(controller: ReadableByteStreamController) {
        reader ??= src.getReader();
        let next: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
        try {
          next = await reader.read();
        } catch (err) {
          last(() => call.failed("body", aborted(err)));
          throw err;
        }
        if (next.done) {
          parse(() => events?.end());
          last(() => call.end());
          controller.close();
          controller.byobRequest?.respond(0);
          return;
        }
        if (next.value.byteLength === 0) return; // a byte stream carries no empty chunks (nor does fetch's)
        const n = next.value.byteLength;
        const chunk = next.value;
        parse(() => events?.push(chunk));
        safely(() => call.bytes(n));
        controller.enqueue(next.value);
      },
      cancel(reason: unknown) {
        last(() => call.cancelled());
        return (reader ?? src).cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
