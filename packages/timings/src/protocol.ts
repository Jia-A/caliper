// The wire format of SPEC.md: headers, ids, mark names, the record and where it's read.

export const RUN_HEADER = "x-caliper-run";
export const TOKEN_HEADER = "x-caliper-token";
export const TIMINGS_PATH = "/__caliper/timings/";

export type TimingRecord = {
  id: string;
  // Present only when the runtime was detected; never guessed.
  runtime?: "workers";
  // The response status, or null when it isn't known (e.g. the client left before headers).
  status: number | null;
  // ms since the request reached the route; a mark is absent when the request never got that far.
  marks: Record<string, number>;
  // What the wrapper skipped or couldn't do, in words (a rejected mark name); absent when nothing.
  problems?: string[];
  // Sizes of the messages the app passed to run.prompt(), in order; absent when it wasn't called.
  // Never the text.
  prompt?: { messages: PromptMessageSize[] };
  // Every outgoing fetch() the request made inside run.track(), in call order, with autoMarks on;
  // absent when there were none. Never headers, bodies, cookies or query strings.
  calls?: CallRecord[];
  // The client left before the response finished: when the server noticed (ms since the request
  // reached the route), and how it was detected. Absent when it didn't, or couldn't be detected
  // (problems then says so).
  // clientGone is the earliest of the fetch adapter's signals; goneSignals keeps each one's time
  // (requestSignal: request.signal fired; responseCancelled: the runtime cancelled the response
  // body passed through watchFirstChunk). Absent with the node:http adapter.
  clientGone?: number;
  goneVia?: string;
  goneSignals?: { requestSignal?: number; responseCancelled?: number };
};

// One outgoing fetch() call (autoMarks). Times are ms since the request reached the route, like
// marks; a time is absent when the call never got that far, or when it wasn't observed.
// n: call order, from 1. method: GET, POST, … ("?" when it isn't a plain word). host: name and
// port. path: no query string or fragment; secret-looking segments are ":redacted". ai: the host is
// on the built-in list or in aiHosts — a label, not proof. headers: response headers received.
// status: the response status. bodyTracked: whether the body was observed (AI calls only); when
// false, end, bytes and cancelled are never known. bytes: what the app has read so far, after
// decompression. end: the body finished. cancelled: the app cancelled the body before it finished.
// error / errorAt: the request (before headers) or the body failed, and when; "aborted" when the
// error was an AbortError. bytesAtGone: an AI call whose body was still open when the client left:
// bytes the app had read then. bytesAfterGone / endAfterGoneMs: once that body finished, was
// cancelled or failed: the bytes read after the client left, and how long after it the body stopped.
// kind: absent for a fetch() call (method, host, path); "binding" for a platform binding's run()
// (binding: its name in env, model: the model id); "manual" for run.aiCall() (name: the app's).
// resolved: binding/manual only, when the call's promise resolved; firstBytes: the first chunk the
// app read (a non-streamed answer: when it resolved).
export type CallRecord = {
  n: number;
  kind?: "binding" | "manual";
  method?: string;
  host?: string;
  path?: string;
  binding?: string;
  model?: string;
  name?: string;
  ai: boolean;
  start: number;
  resolved?: number;
  firstBytes?: number;
  headers?: number;
  status?: number;
  bodyTracked: boolean;
  bytes?: number;
  end?: number;
  cancelled?: number;
  error?: "request failed" | "body failed" | "aborted";
  errorAt?: number;
  bytesAtGone?: number;
  bytesAfterGone?: number;
  endAfterGoneMs?: number;
  // AI calls whose body is tracked: the stream's format ("unknown": not an event stream, or no
  // event of a known format: bytes only). usage: the provider's own token numbers, when it sent
  // them (measured; usually once, at the end, so a call stopped early has none). textChars: code
  // points of answer text that arrived; textCharsAfterGone: of those, after the client left.
  // Numbers only: the text itself is never recorded.
  format?: "openai-chat" | "openai-responses" | "anthropic" | "gemini" | "workers-ai" | "unknown";
  usage?: { inputTokens?: number; outputTokens?: number };
  textChars?: number;
  textCharsAfterGone?: number;
};

// role: a lowercase name, or "?" when the app's wasn't one. bytes: the content's UTF-8 length,
// or null when the content wasn't a string. parts: the named parts the app gave for this message,
// absent when none.
export type PromptMessageSize = { role: string; bytes: number | null; parts?: PromptPartSize[] };

// name: a lowercase name, or "?". bytes: the part text's UTF-8 length, or null when it wasn't a
// string. found: whether that text is inside its message's content; null when either wasn't a
// string, so it couldn't be checked. source: who wrote the text, as the app labelled it; absent
// when it didn't (never a default).
export type PromptPartSize = { name: string; bytes: number | null; found: boolean | null; source?: PromptSource };

// app: the developer's own text. user: the person using the feature. outside: anyone else
// (a database, the web, retrieved documents, other users' content).
export type PromptSource = "app" | "user" | "outside";
const SOURCES: readonly unknown[] = ["app", "user", "outside"];
export const isValidSource = (source: unknown): source is PromptSource => SOURCES.includes(source);

export interface TimingStore {
  put(id: string, record: TimingRecord): Promise<void>;
  get(id: string): Promise<TimingRecord | null>;
}

export const RECORD_TTL_MS = 10 * 60 * 1000;

const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const isValidRunId = (id: string) => RUN_ID.test(id);

// Case-sensitive. <name>Start / <name>End is a span called <name>; modelCallSent, modelFirstChunk
// and firstChunk are reserved for the model call.
const MARK_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const isValidMarkName = (name: unknown): name is string => typeof name === "string" && MARK_NAME.test(name);

// Lowercase letters and _, up to 32: system, user, assistant, tool, function_call. Anything else
// could be text, so it's never recorded.
const ROLE = /^[a-z][a-z_]{0,31}$/;
export const isValidRole = (role: unknown): role is string => typeof role === "string" && ROLE.test(role);
