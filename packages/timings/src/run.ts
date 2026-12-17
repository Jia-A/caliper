import { installAiBindings, installAutoMarks, isAbort, trackResult, useAls, type AsyncLocalStorageClass, type AsyncLocalStorageLike, type BodyHandling, type CallHandle, type CallInfo, type CallSink } from "./autoMarks.ts";
import { isValidMarkName, isValidRole, isValidSource, type CallRecord, type PromptMessageSize, type PromptPartSize, type TimingRecord, type TimingStore } from "./protocol.ts";

// Cloudflare documents navigator.userAgent === "Cloudflare-Workers" as the way
// to tell code is running on Workers (global_navigator flag, on by default
// since compatibility date 2022-03-21):
// https://developers.cloudflare.com/workers/runtime-apis/web-standards/
export const isWorkers = () =>
  (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === "Cloudflare-Workers";

// A chunk with no bytes (an empty write to flush headers) isn't the first chunk.
export const hasBytes = (chunk: unknown) =>
  typeof chunk === "string" ? chunk.length > 0
  : ArrayBuffer.isView(chunk) ? chunk.byteLength > 0
  : chunk !== undefined && chunk !== null;

export type RunOptions = {
  // When the request reached the route (Date.now() ms); marks are measured from here.
  start?: number;
  // Keeps a save alive after the response is sent (Workers: ctx.waitUntil). The save runs either way.
  defer?: (p: Promise<void>) => void;
  // Time every outgoing fetch() made inside run.track() (SPEC.md, "Calls"). asyncLocalStorage: the
  // AsyncLocalStorage class (null when the runtime has none: nothing is then recorded, and the
  // record says why). aiHosts: more hosts to label "likely AI provider".
  autoMarks?: { asyncLocalStorage: AsyncLocalStorageClass | null; aiHosts?: readonly string[] };
  // Time the run() calls of these AI platform bindings in env (Workers AI's env.AI) made inside
  // run.track(): each binding object is patched once; calls outside a marked run go straight
  // through. Works with or without autoMarks (fetch is patched only with autoMarks).
  aiBindings?: { env: unknown; names: readonly unknown[]; asyncLocalStorage: AsyncLocalStorageClass | null };
};

const MAX_PROBLEMS = 20;
const MAX_CALLS = 100;
const RESAVE_MS = 250; // autoMarks: a record already saved is saved again at most this often
const PART_TYPE = /^[a-z][a-z_-]{0,31}$/; // image, file, tool-call, tool_result, …
const MAX_PROMPT_MESSAGES = 1000;
const MAX_PARTS_PER_MESSAGE = 50;
const utf8 = new TextEncoder();

// Logged, never thrown: nothing the wrapper does may reach the app's request (SPEC.md).
function logFailure(err: unknown) {
  try {
    console.error("Caliper timing record not saved", err);
  } catch {
    // Not even the log: drop it.
  }
}

// One marked request. On Workers, Date.now() is frozen while code runs and only
// advances at I/O, so a span with only computation inside reads 0 ms there.
// No method throws or rejects: a marked request succeeds or fails exactly as unmarked.
export class CaliperRun {
  readonly id: string;
  status: number | null = null;
  readonly #start: number;
  readonly #marks: Record<string, number> = {};
  readonly #problems: string[] = [];
  #prompt: PromptMessageSize[] | null = null;
  readonly #store: TimingStore;
  readonly #defer: (p: Promise<void>) => void;
  #watchingStream = false;
  #saves = 0; // saves started; modelFirstChunk after one saves again
  #lastSave: Promise<void> = Promise.resolve(); // saves run one after another, so the newest lands last
  #lastSaveAt = 0;
  #resavePending = false;
  #calls: CallRecord[] | null = null; // null: autoMarks off
  #autoNames = new Set<string>(); // marks autoMarks set
  #als: AsyncLocalStorageLike | null = null;
  #sink: CallSink | null = null;
  #clientGone: number | null = null;
  #goneVia: string | null = null;
  #goneSignals: { requestSignal?: number; responseCancelled?: number } = {};
  #unconfirmedLine: string | null = null; // shown in the record unless clientGone is recorded
  #returned = false; // fetch adapter: finish() handed the response to the runtime
  #streamOver = false; // the body passed through watchFirstChunk ended

  constructor(id: string, store: TimingStore, { start = Date.now(), defer = () => {}, autoMarks, aiBindings }: RunOptions = {}) {
    this.id = id;
    this.#store = store;
    this.#start = start;
    this.#defer = defer;
    const fetches = autoMarks ? this.#startAutoMarks(autoMarks) : false;
    const bindings = aiBindings ? this.#startAiBindings(aiBindings) : [];
    if (fetches || bindings.length) {
      this.#calls = [];
      this.#sink = { aiHosts: autoMarks?.aiHosts ?? [], fetches, bindings, begin: (info) => this.#beginCall(info), problem: (text) => this.#problem(text) };
    }
  }

  // Patches fetch (once per process) now that a request has passed the token check. Never throws:
  // when it can't, the record says so and no call is recorded. true when fetch is timed.
  #startAutoMarks({ asyncLocalStorage }: NonNullable<RunOptions["autoMarks"]>): boolean {
    try {
      if (!asyncLocalStorage) {
        this.#problem("autoMarks off: AsyncLocalStorage isn't available here (pass asyncLocalStorage, or on Workers enable nodejs_als)");
        return false;
      }
      const als = installAutoMarks(asyncLocalStorage);
      if (!als) {
        this.#problem("autoMarks off: there's no global fetch to time");
        return false;
      }
      this.#als = als;
      return true;
    } catch {
      this.#problem("autoMarks off: fetch couldn't be patched on this runtime");
      return false;
    }
  }

  // Patches each named binding (once per binding object). The names whose calls are timed; never throws.
  #startAiBindings({ env, names, asyncLocalStorage }: NonNullable<RunOptions["aiBindings"]>): string[] {
    try {
      if (!Array.isArray(names) || names.length === 0) return [];
      if (!asyncLocalStorage) {
        this.#problem("aiBindings off: AsyncLocalStorage isn't available here (pass asyncLocalStorage, or on Workers enable nodejs_als)");
        return [];
      }
      this.#als = useAls(asyncLocalStorage);
      const { wrapped, problems } = installAiBindings(env, names);
      for (const p of problems) this.#problem(p);
      return wrapped;
    } catch {
      this.#problem("aiBindings off: the bindings couldn't be patched on this runtime");
      return [];
    }
  }

  // Runs fn so that every fetch() it starts (and anything it schedules) is recorded for this run.
  // Returns what fn returns, and throws what fn throws. Without autoMarks it just calls fn.
  track<T>(fn: () => T): T {
    const als = this.#als;
    const sink = this.#sink;
    if (!als || !sink) return fn();
    let called = false;
    try {
      return als.run(sink, () => {
        called = true;
        return fn();
      });
    } catch (err) {
      if (called) throw err;
      return fn(); // the context couldn't be entered: fn runs untracked
    }
  }

  // The app's own AI call, labelled by the app: fn is called at once and what it returns (or throws)
  // is the app's, the same value, except a ReadableStream, which comes back as an equivalent
  // pass-through stream (see trackResult). Recorded under calls with kind "manual", ai: true, with
  // no autoMarks or AsyncLocalStorage needed. A Response, ReadableStream or async iterable is timed
  // to its first chunk and its end, read only as the app reads it.
  aiCall<T>(name: string, fn: () => T): T {
    let call: CallHandle | null = null;
    try {
      const ok = isValidMarkName(name);
      if (!ok) this.#problem(`aiCall: name ${JSON.stringify(String(name)).slice(0, 80)} rejected — use a letter, then up to 63 letters, digits or _; recorded as "?"`);
      this.#calls ??= [];
      call = this.#beginCall({ kind: "manual", name: ok ? name : "?" });
    } catch {
      call = null;
    }
    if (call === null) return fn();
    const c = call;
    let value: T;
    try {
      value = fn();
    } catch (err) {
      try {
        c.failed("request", isAbort(err));
      } catch {
        // Caliper's part only
      }
      throw err;
    }
    if (typeof (value as PromiseLike<unknown> | null)?.then !== "function") return trackResult(value, c, isAbort) as T;
    return (value as PromiseLike<unknown>).then(
      (v) => trackResult(v, c, isAbort),
      (err: unknown) => {
        try {
          c.failed("request", isAbort(err));
        } catch {
          // Caliper's part only
        }
        throw err;
      },
    ) as T;
  }

  // Marks callNStart now; the handle fills in the rest. callN is sent → headers received;
  // callNBody (AI calls whose body is tracked) is headers → body finished or cancelled.
  #beginCall(info: CallInfo): CallHandle | null {
    const calls = this.#calls;
    if (!calls) return null;
    if (calls.length >= MAX_CALLS) {
      this.#problem(`autoMarks: calls after the first ${MAX_CALLS} not recorded`);
      return null;
    }
    const n = calls.length + 1;
    const at = () => Date.now() - this.#start;
    const ai = info.kind === undefined ? info.ai : true;
    const call: CallRecord =
      info.kind === "binding" ? { n, kind: "binding", binding: info.binding, model: info.model, ai, start: at(), bodyTracked: false }
      : info.kind === "manual" ? { n, kind: "manual", name: info.name, ai, start: at(), bodyTracked: false }
      : { n, method: info.method, host: info.host, path: info.path, ai, start: at(), bodyTracked: false };
    calls.push(call);
    this.#autoMark(`call${n}Start`, call.start);
    let tooBig = false;
    const bodyDone = (t: number) => {
      this.#autoMark(`call${n}BodyEnd`, t);
      this.#afterGone(call, t);
      this.#callChanged();
    };
    return {
      headers: (status: number, body: BodyHandling) => {
        call.headers = at();
        call.status = status;
        this.#autoMark(`call${n}End`, call.headers);
        if (body === "tracked" || body === "empty") {
          call.bodyTracked = true;
          call.bytes = 0;
          this.#autoMark(`call${n}BodyStart`, call.headers);
          if (body === "empty") {
            call.end = call.headers;
            this.#autoMark(`call${n}BodyEnd`, call.end);
          }
        } else if (ai) {
          this.#problem(`call ${n}: body not tracked (the response couldn't be wrapped)`);
        }
        this.#callChanged();
      },
      resolved: (body) => {
        call.resolved = at();
        this.#autoMark(`call${n}End`, call.resolved);
        if (body === "whole") {
          call.firstBytes = call.end = call.resolved;
        } else if (body === "tracked" || body === "empty") {
          call.bodyTracked = true;
          call.bytes = 0;
          this.#autoMark(`call${n}BodyStart`, call.resolved);
          if (body === "empty") {
            call.end = call.resolved;
            this.#autoMark(`call${n}BodyEnd`, call.end);
          }
        } else {
          this.#problem(`call ${n}: result not tracked (it couldn't be wrapped)`);
        }
        this.#callChanged();
      },
      firstChunk: () => {
        if (call.kind !== undefined && call.firstBytes === undefined) call.firstBytes = at();
      },
      bytes: (count: number) => {
        call.bytes = (call.bytes ?? 0) + count;
      },
      format: (format) => {
        if (call.format !== undefined) return;
        call.format = format;
        if (format === "unknown") delete call.textCharsAfterGone; // bytes only: no count was made
      },
      text: (chars: number) => {
        if (tooBig) return;
        call.textChars = (call.textChars ?? 0) + chars;
        if (this.#clientGone !== null) call.textCharsAfterGone = (call.textCharsAfterGone ?? 0) + chars;
      },
      usage: (inputTokens, outputTokens, add) => {
        if (tooBig) return;
        const plus = (prev: number | undefined, v: number | undefined) => (v === undefined ? undefined : add ? (prev ?? 0) + v : v);
        const i = plus(call.usage?.inputTokens, inputTokens);
        const o = plus(call.usage?.outputTokens, outputTokens);
        call.usage = { ...call.usage, ...(i !== undefined && { inputTokens: i }), ...(o !== undefined && { outputTokens: o }) };
      },
      eventTooBig: () => {
        tooBig = true;
        delete call.textChars;
        delete call.textCharsAfterGone;
        delete call.usage;
        this.#problem(`call ${n}: an event over 1 MB; text and usage not counted`);
      },
      end: () => {
        call.end = at();
        bodyDone(call.end);
      },
      cancelled: () => {
        call.cancelled = at();
        bodyDone(call.cancelled);
      },
      failed: (stage: "request" | "body", aborted: boolean) => {
        call.error = aborted ? "aborted" : stage === "request" ? "request failed" : "body failed";
        call.errorAt = at();
        this.#afterGone(call, call.errorAt);
        this.#callChanged();
      },
    };
  }

  // The client left before the response finished, as the adapter detected it (goneVia says how).
  // The first one counts. AI calls whose body is still open note the bytes read so far.
  // signal: the fetch adapter's signal this came from, whose own time is kept in goneSignals.
  clientGone(via: string, signal?: "requestSignal" | "responseCancelled") {
    try {
      const t = Date.now() - this.#start;
      if (signal && this.#goneSignals[signal] === undefined) {
        this.#goneSignals[signal] = t;
        if (this.#clientGone !== null) this.#callChanged();
      }
      if (this.#clientGone !== null) return;
      this.#clientGone = t;
      this.#goneVia = via;
      for (const call of this.#calls ?? []) {
        const open = call.bodyTracked && call.end === undefined && call.cancelled === undefined && call.error === undefined;
        if (open) {
          call.bytesAtGone = call.bytes ?? 0;
          if (call.bodyTracked && call.format !== "unknown") call.textCharsAfterGone = 0; // an event stream may still start counting
        }
      }
      this.#callChanged();
    } catch (err) {
      logFailure(err);
    }
  }

  // The fetch adapter's request.signal fired. Counted only when the response wasn't finished:
  // before finish() returned it, or while a watched stream was still open. After an unwatched body
  // was returned, Caliper can't see when it finished (some runtimes abort after every normal
  // finish), so it isn't counted and the record says so.
  requestAborted() {
    if (!this.#returned || (this.#watchingStream && !this.#streamOver)) this.clientGone("request.signal abort", "requestSignal");
    else if (!this.#watchingStream) {
      this.#problem("request.signal aborted after the response was returned; not counted (Caliper can't see when that body finished)");
      this.#callChanged(); // the record may already be saved
    }
  }

  // Adapter notes, not for apps.
  responseReturned() {
    this.#returned = true;
  }
  noDisconnectDetection() {
    this.#problem("can't detect client disconnect on this runtime");
  }
  disconnectUnconfirmed(line: string) {
    this.#unconfirmedLine = line;
  }

  #afterGone(call: CallRecord, t: number) {
    if (call.bytesAtGone === undefined || this.#clientGone === null) return;
    call.bytesAfterGone = (call.bytes ?? 0) - call.bytesAtGone;
    call.endAfterGoneMs = t - this.#clientGone;
  }

  // A mark the app already set keeps the app's value.
  #autoMark(name: string, ms: number) {
    if (name in this.#marks && !this.#autoNames.has(name)) {
      this.#problem(`autoMarks: the app already marked ${name}; that call's time is only in calls`);
      return;
    }
    this.#autoNames.add(name);
    this.#marks[name] = ms;
  }

  // A record already saved is saved again, at most every RESAVE_MS.
  #callChanged() {
    if (this.#saves === 0 || this.#resavePending) return;
    this.#resavePending = true;
    const wait = Math.max(0, this.#lastSaveAt + RESAVE_MS - Date.now());
    const later = new Promise<void>((resolve) => setTimeout(resolve, wait)).then(() => {
      this.#resavePending = false;
      return this.save();
    });
    try {
      this.#defer(later);
    } catch (err) {
      logFailure(err);
    }
  }

  // autoMarks is on and recording: the adapters save once more when the response ends.
  get tracksCalls() {
    return this.#calls !== null;
  }

  // A name SPEC.md doesn't allow is skipped and reported in the record's problems, never thrown.
  mark(name: string) {
    if (!isValidMarkName(name)) {
      this.#problem(`mark name ${JSON.stringify(name)} rejected — use a letter, then up to 63 letters, digits or _ (e.g. dbStart)`);
      return;
    }
    // The model's first chunk, marked from a per-chunk callback (the AI SDK's onChunk): only the
    // first call counts. A record already saved (at firstChunk, when the app wrote an envelope
    // before the model answered) is saved again with it.
    if (name === "modelFirstChunk") {
      if (name in this.#marks) return;
      this.#marks[name] = Date.now() - this.#start;
      if (this.#saves > 0) void this.save();
      return;
    }
    this.#marks[name] = Date.now() - this.#start;
  }

  // Each message's role and UTF-8 size, never its text; reads the messages and never changes them.
  // options.parts names pieces of a message ({ message: its index, name, text }): each one's size,
  // and whether its text is really inside that message, checked here and then dropped. Call it
  // just before the model call. A later call replaces an earlier one. Never throws.
  prompt(messages: unknown, options?: { parts?: unknown }) {
    try {
      if (!Array.isArray(messages)) {
        this.#problem("prompt not recorded: run.prompt() takes a list of { role, content } messages");
        return;
      }
      const sizes: PromptMessageSize[] = [];
      const contents: unknown[] = []; // only for checking parts, during this call
      const kept = Math.min(messages.length, MAX_PROMPT_MESSAGES);
      for (let i = 0; i < kept; i++) {
        const [size, content] = this.#size(messages[i], i + 1);
        sizes.push(size);
        contents.push(content);
      }
      if (messages.length > kept) {
        this.#problem(`prompt: ${messages.length - kept} more messages not recorded (only the first ${MAX_PROMPT_MESSAGES} are kept)`);
      }
      this.#parts(options, sizes, contents);
      this.#prompt = sizes;
    } catch {
      this.#problem("prompt not recorded: reading the messages failed");
    }
  }

  // Problems name the message by number only: its role or text could be anything. Returns the
  // entry and the message's text (for checking named parts), or undefined when it wasn't measured.
  #size(message: unknown, n: number): [PromptMessageSize, string | undefined] {
    let role: unknown;
    let text: string | null;
    try {
      const m = (message ?? {}) as { role?: unknown; content?: unknown; parts?: unknown };
      role = m.role;
      text = this.#text(m.content, m.parts, n);
    } catch {
      this.#problem(`prompt message ${n}: reading it failed; recorded as "?" with no size`);
      return [{ role: "?", bytes: null }, undefined];
    }
    if (!isValidRole(role)) {
      this.#problem(`prompt message ${n}: role isn't a lowercase name of up to 32 letters or _ (e.g. system, user, assistant); recorded as "?"`);
    }
    return [{ role: isValidRole(role) ? role : "?", bytes: text === null ? null : utf8.encode(text).length }, text ?? undefined];
  }

  // A message's text, or null when it can't be measured (with a problem). content as a string;
  // or a list of parts, as SDKs send them: content: [{ type: "text", text }] (AI SDK model
  // messages, OpenAI, Anthropic), or, with no content, parts: [{ text }] (Gemini). Text parts
  // are joined as they are; any part that isn't text makes the whole message unmeasured, never
  // a partial sum.
  #text(content: unknown, parts: unknown, n: number): string | null {
    if (typeof content === "string") return content;
    const list = Array.isArray(content) ? content : content === undefined && Array.isArray(parts) ? parts : null;
    if (list === null) {
      this.#problem(`prompt message ${n}: content isn't text or a list of text parts; size not measured`);
      return null;
    }
    if (list.length === 0) {
      this.#problem(`prompt message ${n}: no text parts; size not measured`);
      return null;
    }
    let text = "";
    for (let j = 0; j < list.length; j++) {
      const part = list[j] as { type?: unknown; text?: unknown } | null;
      const type = part === null || typeof part !== "object" ? undefined : part.type;
      const value = part === null || typeof part !== "object" ? undefined : part.text;
      if (typeof value === "string" && (type === undefined || type === "text")) {
        text += value;
        continue;
      }
      // A type is shown only when it looks like an SDK's part type (image, tool-call): anything
      // else could be text.
      const named = typeof type === "string" && PART_TYPE.test(type) ? ` is ${JSON.stringify(type)}, not text` : " isn't text";
      this.#problem(`prompt message ${n}: part ${j + 1}${named}; size not measured`);
      return null;
    }
    return text;
  }

  // Named parts, added to their message's entry. Problems name a part by number only: its name
  // or text could be anything. A part that can't be read, or names no message, isn't recorded.
  #parts(options: unknown, sizes: PromptMessageSize[], contents: unknown[]) {
    let parts: unknown;
    try {
      parts = (options as { parts?: unknown } | null | undefined)?.parts;
      if (parts === undefined) return;
      if (!Array.isArray(parts)) {
        this.#problem("prompt parts not recorded: parts must be a list of { message, name, text }");
        return;
      }
    } catch {
      this.#problem("prompt parts not recorded: reading them failed");
      return;
    }
    const dropped = new Map<number, number>(); // message index → parts over the limit
    for (let i = 0; i < parts.length; i++) {
      const n = i + 1;
      let message: unknown, name: unknown, text: unknown, source: unknown;
      try {
        const part = parts[i];
        if (typeof part !== "object" || part === null) {
          this.#problem(`prompt part ${n}: isn't { message, name, text }; not recorded`);
          continue;
        }
        ({ message, name, text, source } = part as { message?: unknown; name?: unknown; text?: unknown; source?: unknown });
      } catch {
        this.#problem(`prompt part ${n}: reading it failed; not recorded`);
        continue;
      }
      if (!Number.isInteger(message) || (message as number) < 0 || (message as number) >= sizes.length) {
        this.#problem(`prompt part ${n}: message isn't the index of one of the messages (0 to ${sizes.length - 1}); not recorded`);
        continue;
      }
      const at = message as number;
      const entry = sizes[at]!;
      if ((entry.parts?.length ?? 0) >= MAX_PARTS_PER_MESSAGE) {
        dropped.set(at, (dropped.get(at) ?? 0) + 1);
        continue;
      }
      if (!isValidRole(name)) this.#problem(`prompt part ${n}: name isn't a lowercase name of up to 32 letters or _; recorded as "?"`);
      const content = contents[at];
      let found: boolean | null = null;
      if (typeof text !== "string") this.#problem(`prompt part ${n}: text isn't a string; size not measured and not checked`);
      else if (typeof content !== "string") this.#problem(`prompt part ${n}: message ${at + 1}'s text wasn't measured, so the part couldn't be checked`);
      else found = content.includes(text);
      if (source !== undefined && !isValidSource(source)) this.#problem(`prompt part ${n}: source isn't "app", "user" or "outside"; recorded without a source`);
      const size: PromptPartSize = { name: isValidRole(name) ? name : "?", bytes: typeof text === "string" ? utf8.encode(text).length : null, found, ...(isValidSource(source) && { source }) };
      (entry.parts ??= []).push(size);
    }
    for (const [at, count] of dropped) {
      this.#problem(`prompt message ${at + 1}: ${count} more parts not recorded (only the first ${MAX_PARTS_PER_MESSAGE} are kept)`);
    }
  }

  // Each problem once; after MAX_PROBLEMS, one line says the rest were dropped.
  #problem(text: string) {
    if (this.#problems.includes(text) || this.#problems.length > MAX_PROBLEMS) return;
    this.#problems.push(this.#problems.length < MAX_PROBLEMS ? text : `more problems not recorded (only the first ${MAX_PROBLEMS} are kept)`);
  }

  // Passes every chunk through unchanged (same bytes, same chunk boundaries), reading the source
  // only when the runtime reads (no read-ahead); it notes when the first chunk with bytes arrives,
  // then saves the record. The runtime cancelling it before it ended is the client leaving
  // ("response cancelled"): noted first, then the cancel goes on to the source (on Workers that
  // source is often the model's own body, so its open call gets bytesAtGone before it's cancelled).
  watchFirstChunk<T>(stream: ReadableStream<T>): ReadableStream<T> {
    this.#watchingStream = true;
    let seen = false;
    const reader = stream.getReader();
    return new ReadableStream<T>(
      {
        pull: async (controller) => {
          let next: Awaited<ReturnType<typeof reader.read>>;
          try {
            next = await reader.read();
          } catch (err) {
            controller.error(err);
            return;
          }
          if (next.done) {
            this.#streamOver = true;
            // autoMarks: one final save, with the calls that finished while the reply streamed.
            if (!seen || this.tracksCalls) void this.save();
            controller.close();
            return;
          }
          if (!seen && hasBytes(next.value)) {
            seen = true;
            this.mark("firstChunk");
            void this.save();
          }
          controller.enqueue(next.value);
        },
        cancel: (reason) => {
          if (!this.#streamOver) this.clientGone("response cancelled", "responseCancelled");
          return reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
  }

  // Never throws and never rejects, whatever the store or defer does: a failure is logged and
  // the record is dropped (it can't carry its own failure).
  save(): Promise<void> {
    let saved: Promise<void>;
    try {
      const problems = [...this.#problems];
      if (this.#unconfirmedLine && this.#clientGone === null && problems.length < MAX_PROBLEMS) problems.push(this.#unconfirmedLine);
      const record: TimingRecord = {
        id: this.id,
        ...(isWorkers() && { runtime: "workers" as const }),
        status: this.status,
        marks: { ...this.#marks },
        ...(this.#clientGone !== null && { clientGone: this.#clientGone, goneVia: this.#goneVia! }),
        ...(this.#clientGone !== null && Object.keys(this.#goneSignals).length && { goneSignals: { ...this.#goneSignals } }),
        ...(problems.length && { problems }),
        ...(this.#calls?.length && { calls: this.#calls.map((c) => ({ ...c })) }),
        ...(this.#prompt && { prompt: { messages: this.#prompt.map((m) => ({ ...m, ...(m.parts && { parts: m.parts.map((p) => ({ ...p })) }) })) } }),
      };
      this.#saves++;
      this.#lastSaveAt = Date.now();
      saved = this.#lastSave.then(() => this.#store.put(this.id, record)).catch(logFailure);
      this.#lastSave = saved;
    } catch (err) {
      logFailure(err);
      saved = Promise.resolve();
    }
    try {
      this.#defer(saved);
    } catch (err) {
      logFailure(err);
    }
    return saved;
  }

  get savesOnStream() {
    return this.#watchingStream;
  }
}
