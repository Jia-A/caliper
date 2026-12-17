// Ghost Tokens: AI output generated after the user hit Stop or left the page. Scored by how soon
// the model call stopped after the client left (server side, from caliper-timings' record); tokens
// and money are the "so what" under the score. Every number shown is labelled: measured (read as
// it is), calculated (arithmetic on measured numbers only), estimate (an assumption is involved).
// Without caliper-timings the server side can't be seen: N/A, never a pass.

import type { CheckStatus } from "./types.js";
// The reason when a server record has no AI call (Pre-Flight and Ghost Tokens say the same): a
// fetch() to an AI host (autoMarks), a platform binding's run() (aiBindings), or the app's own label
// (run.aiCall()) is one.
const NO_AI_CALL = "no AI call in the server record (needs autoMarks: true with the model's host as an AI host, aiBindings for a platform binding such as Workers AI's env.AI, or run.aiCall()).";

// PROVISIONAL, not yet calibrated on real apps: the AI call aborted within GHOST_STOP_GOOD_MS of
// the client leaving is good; running to its natural end, or on for more than GHOST_STOP_POOR_MS,
// is poor; anything between needs work.
export const GHOST_STOP_GOOD_MS = 500;
export const GHOST_STOP_POOR_MS = 5000;
// PROVISIONAL: characters per token, only when the provider sent no usage numbers.
export const CHARS_PER_TOKEN = 4;
// When the walk-away run leaves the page: this long after the first word (as the Stop check clicks).
export const GHOST_LEAVE_AFTER_MS = 500;
export const READ_MORE = {
  aiSdk: "https://ai-sdk.dev/docs/advanced/stopping-streams",
  workers: "https://developers.cloudflare.com/changelog/2025-05-22-handle-request-cancellation",
};
const WHAT_IF_SHARES = [0.05, 0.1, 0.2];

export type Score = "good" | "needs work" | "poor" | "N/A";
export type Label = "measured" | "calculated" | "estimate";
export interface GhostLine {
  text: string;
  label: Label | null; // null: not a number (a hint, or what can't be seen)
}

/** The record's AI call, numbers and names only (caliper-timings CallRecord). */
export interface GhostCall {
  method?: string;
  host?: string;
  path?: string;
  status?: number;
  end?: number;
  cancelled?: number;
  error?: string;
  errorAt?: number;
  bytesAtGone?: number;
  bytesAfterGone?: number;
  endAfterGoneMs?: number;
  format?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  textChars?: number;
  textCharsAfterGone?: number;
}

export interface GhostServer {
  runtime?: "workers"; // the record's runtime, only when caliper-timings detected it
  clientGone: number | null;
  goneVia: string | null;
  // Each disconnect signal's own time, when the record kept them (fetch adapter).
  goneSignals?: { requestSignal?: number; responseCancelled?: number };
  call: GhostCall | null; // the AI call open when the client left, else the first AI call
  problems: string[];
  waitedMs: number | null; // the call was still open when Caliper stopped waiting, this long after Stop / leaving
}

export type GhostBrowser =
  // cancelled: the browser ended the request after the click (aborted or failed); when it's left out,
  // a cancelledAfterMs of null means not cancelled.
  | { kind: "stop"; cancelled?: boolean; cancelledAfterMs: number | null; bytesAfterStop: number | null; bytesTotal: number | null }
  | { kind: "leave" };

export interface GhostExperiment {
  kind: "stop" | "leave";
  skipped?: string; // why the run didn't happen
  browser?: GhostBrowser;
  server: GhostServer | string | null; // null: no --server-timings; string: why the record couldn't be read
}

export interface Prices {
  in: number | null; // per 1M input tokens
  out: number | null; // per 1M output tokens
  currency: string; // a symbol, shown as given; never converted
}

export interface GhostPart {
  kind: "stop" | "leave";
  title: string;
  score: Score;
  why: string;
  lines: GhostLine[];
  tokens: number | null; // estimate
  cost: number | null; // estimate, per abandoned answer
}

export interface GhostReport {
  currency: string;
  status: CheckStatus;
  score: Score;
  verdict: string;
  parts: GhostPart[];
  money: GhostLine[];
  whatIf: { share: number; costs: (number | null)[]; texts: string[] }[] | null; // per 1,000 answers; estimate; texts: costs as shown ("–" when none)
  thingsToCheck: string[];
  fix: string | null;
  readMore: string[];
  retest: string;
  footnotes: string[];
}

const NUMBER_FIELDS = ["status", "end", "cancelled", "errorAt", "bytesAtGone", "bytesAfterGone", "endAfterGoneMs", "textChars", "textCharsAfterGone"] as const;
const STRING_FIELDS = ["method", "host", "path", "error", "format"] as const;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// The server record as Ghost Tokens reads it, or why it can't be used.
export function parseGhostRecord(raw: unknown): GhostServer | string {
  if (typeof raw !== "object" || raw === null) return "the record isn't an object";
  const r = raw as { runtime?: unknown; clientGone?: unknown; goneVia?: unknown; goneSignals?: unknown; problems?: unknown; calls?: unknown };
  const calls = (Array.isArray(r.calls) ? r.calls : []).filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null && c.ai === true);
  const picked = calls.find((c) => num(c.bytesAtGone) !== undefined) ?? calls[0] ?? null;
  let call: GhostCall | null = null;
  if (picked) {
    call = {};
    for (const f of NUMBER_FIELDS) if (num(picked[f]) !== undefined) call[f] = num(picked[f]);
    for (const f of STRING_FIELDS) if (typeof picked[f] === "string") call[f] = picked[f] as string;
    const u = picked.usage as { inputTokens?: unknown; outputTokens?: unknown } | undefined;
    if (typeof u === "object" && u !== null) {
      call.usage = { ...(num(u.inputTokens) !== undefined && { inputTokens: num(u.inputTokens) }), ...(num(u.outputTokens) !== undefined && { outputTokens: num(u.outputTokens) }) };
    }
  }
  return {
    ...(r.runtime === "workers" && { runtime: "workers" as const }),
    clientGone: num(r.clientGone) ?? null,
    goneVia: typeof r.goneVia === "string" ? r.goneVia : null,
    ...(typeof r.goneSignals === "object" && r.goneSignals !== null && {
      goneSignals: {
        ...(num((r.goneSignals as Record<string, unknown>).requestSignal) !== undefined && { requestSignal: num((r.goneSignals as Record<string, unknown>).requestSignal) }),
        ...(num((r.goneSignals as Record<string, unknown>).responseCancelled) !== undefined && { responseCancelled: num((r.goneSignals as Record<string, unknown>).responseCancelled) }),
      },
    }),
    call,
    problems: Array.isArray(r.problems) ? r.problems.filter((p): p is string => typeof p === "string") : [],
    waitedMs: null,
  };
}

// The start of caliper-timings' problem line on Workers when no disconnect was seen and the app
// didn't pass requestSignal: true.
const WORKERS_UNCONFIRMED = "client disconnect not confirmed on Workers";
const NO_TIMINGS = "server-side generation can't be seen without caliper-timings (--server-timings)";
const round6 = (v: number) => Number(v.toPrecision(6));
export const money = (currency: string, v: number) => `${currency}${v >= 1 ? v.toFixed(2) : String(Number(v.toPrecision(2)))}`;

// The call's body closed before the server noticed the client leave (no bytesAtGone). clientGone is
// when the server noticed, not when the client left: a runtime may cancel the piped model body as
// the client goes and fire request.signal a few ms later (seen on Cloudflare Workers), so this
// says only the order the record shows, never that the call ended before the client left.
function endedBeforeGone(c: GhostCall, clientGone: number): string {
  const seen = "before the server saw the client leave";
  if (c.end !== undefined && c.error === undefined && c.cancelled === undefined) return `the AI call finished ${clientGone - c.end} ms ${seen}`;
  const at = c.cancelled ?? c.errorAt;
  if (at === undefined) return `the AI call's body had closed ${seen}`;
  const verb = c.cancelled !== undefined ? "was cancelled" : c.error === "aborted" ? "was aborted" : "failed";
  return `the AI call ${verb} ${clientGone - at} ms ${seen}; the record can't show whether leaving caused it`;
}

// The fetch adapter's other disconnect signal, when it came too: "; request.signal abort at 1536 ms".
function otherSignal(s: GhostServer): string {
  const g = s.goneSignals;
  if (!g) return "";
  if (s.goneVia === "response cancelled" && g.requestSignal !== undefined) return `; request.signal abort at ${g.requestSignal} ms`;
  if (s.goneVia === "request.signal abort" && g.responseCancelled !== undefined) return `; response cancelled at ${g.responseCancelled} ms`;
  return "";
}

function scorePart(e: GhostExperiment): { score: Score; why: string } {
  const na = (why: string) => ({ score: "N/A" as const, why });
  if (e.skipped) return na(`skipped: ${e.skipped}`);
  if (e.server === null) return na(NO_TIMINGS);
  if (typeof e.server === "string") return na(`the server record couldn't be read: ${e.server}`);
  const { call: c, clientGone, waitedMs } = e.server;
  if (!c) return na(NO_AI_CALL);
  const stopped = c.error !== undefined || c.cancelled !== undefined;
  const natural = !stopped && c.end !== undefined;
  const where = e.kind === "stop" ? "Stop" : "the page was left";
  const stillOpen = (ms: number) => ({ score: (ms > GHOST_STOP_POOR_MS ? "poor" : "needs work") as Score, why: `the AI call was still running when Caliper stopped waiting, ${ms} ms after ${where}` });
  if (clientGone === null) {
    if (natural) return { score: "poor", why: "the AI call ran to its natural end; the server never saw the client leave" };
    if (!stopped && waitedMs !== null) return stillOpen(waitedMs);
    return na("the AI call stopped, but the server didn't record the client leaving");
  }
  if (c.bytesAtGone === undefined) return na(endedBeforeGone(c, clientGone));
  if (natural) return { score: "poor", why: `the AI call ran to its natural end, ${c.endAfterGoneMs} ms after the client left` };
  if (stopped && c.endAfterGoneMs !== undefined) {
    const ms = c.endAfterGoneMs;
    const verb = c.error === "aborted" ? "was aborted" : c.cancelled !== undefined ? "was cancelled" : "failed";
    const clean = c.error === "aborted" || c.cancelled !== undefined;
    const score: Score = clean && ms <= GHOST_STOP_GOOD_MS ? "good" : ms > GHOST_STOP_POOR_MS ? "poor" : "needs work";
    return { score, why: `the AI call ${verb} ${ms} ms after the client left` };
  }
  if (waitedMs !== null) return stillOpen(waitedMs);
  return na("the AI call's end wasn't recorded");
}

function ghostTokens(e: GhostExperiment, s: GhostServer): { tokens: number | null; line: GhostLine } | null {
  const c = s.call;
  if (!c) return null;
  if (c.format === "unknown") return { tokens: null, line: { text: "tokens can't be counted for this stream format (bytes only)", label: null } };
  const out = c.usage?.outputTokens;
  const tokenLine = (tokens: number, how: string) => ({ tokens, line: { text: `~${tokens} ghost tokens (${how})`, label: "estimate" as const } });
  if (s.clientGone !== null) {
    const after = c.textCharsAfterGone;
    if (after === undefined) return null;
    if (out !== undefined && c.textChars) return tokenLine(Math.round((out * after) / c.textChars), `the provider's ${out} output tokens split by the ${after} of ${c.textChars} characters that arrived after the client left`);
    return tokenLine(Math.round(after / CHARS_PER_TOKEN), `${after} characters after the client left ÷ ${CHARS_PER_TOKEN} per token, provisional`);
  }
  const b = e.browser;
  if (b?.kind === "stop" && b.cancelledAfterMs === null && !b.cancelled && b.bytesAfterStop !== null && b.bytesTotal && out !== undefined) {
    return tokenLine(Math.round((out * b.bytesAfterStop) / b.bytesTotal), `the provider's ${out} output tokens split by the ${b.bytesAfterStop} of ${b.bytesTotal} bytes the browser got after Stop`);
  }
  return null;
}

function describePart(e: GhostExperiment, prices: Prices): GhostPart {
  const { score, why } = scorePart(e);
  const lines: GhostLine[] = [];
  const measured = (text: string) => lines.push({ text, label: "measured" });
  const b = e.browser;
  if (b?.kind === "stop") {
    if (b.cancelledAfterMs !== null) measured(`browser: cancelled the AI request ${Math.round(b.cancelledAfterMs)} ms after the Stop click`);
    else if (b.cancelled) lines.push({ text: "browser: cancelled the AI request (when wasn't measured)", label: "measured" });
    else measured(`browser: didn't cancel the AI request; ${b.bytesAfterStop ?? "?"} bytes arrived after Stop`);
  } else if (b?.kind === "leave") {
    lines.push({ text: "browser: not visible — Chrome reports nothing for a request once the page is left", label: null });
  }
  let tokens: number | null = null;
  let cost: number | null = null;
  const s = e.server;
  if (s !== null && typeof s !== "string") {
    measured(s.clientGone !== null ? `server: the client left ${s.clientGone} ms after the request arrived (${s.goneVia ?? "?"}${otherSignal(s)})` : "server: didn't see the client leave");
    for (const p of s.problems) lines.push({ text: `server says: ${p}`, label: null });
    const c = s.call;
    if (c) {
      if (c.bytesAfterGone !== undefined) measured(`${c.bytesAfterGone} bytes from the provider after the client left`);
      if (c.textCharsAfterGone !== undefined) measured(`${c.textCharsAfterGone} characters of answer text after the client left`);
      const u = c.usage;
      if (u && (u.outputTokens !== undefined || u.inputTokens !== undefined)) {
        measured(`provider's usage: ${[u.outputTokens !== undefined && `${u.outputTokens} output tokens`, u.inputTokens !== undefined && `${u.inputTokens} input tokens`].filter(Boolean).join(", ")}`);
      }
      const t = ghostTokens(e, s);
      if (t) {
        lines.push(t.line);
        tokens = t.tokens;
      }
      if (tokens !== null && prices.out !== null) {
        cost = round6((tokens * prices.out) / 1e6);
        lines.push({ text: `~${money(prices.currency, cost)} per abandoned answer (~${tokens} tokens × ${prices.currency}${prices.out} per 1M output tokens)`, label: "estimate" });
      }
      if (prices.in !== null && prices.out !== null && u?.inputTokens !== undefined && u.outputTokens !== undefined) {
        const whole = round6((u.inputTokens * prices.in + u.outputTokens * prices.out) / 1e6);
        // A stopped call's usage is what was counted before it stopped (Gemini's running count, or
        // Workers AI's deltas summed with no final total), not a whole answer.
        const stoppedEarly = c.cancelled !== undefined || c.error !== undefined;
        lines.push({
          text: stoppedEarly
            ? `the usage the provider reported before the call stopped cost ${money(prices.currency, whole)} (the provider's usage × your prices); not a whole answer's cost`
            : `the whole answer cost ${money(prices.currency, whole)} (the provider's usage × your prices)`,
          label: "calculated",
        });
      }
    }
  }
  return { kind: e.kind, title: e.kind === "stop" ? "Stop" : "Left the page (navigated away)", score, why, lines, tokens, cost };
}

const RANK: Record<Score, number> = { "N/A": 0, good: 1, "needs work": 2, poor: 3 };
const STATUS: Record<Score, CheckStatus> = { good: "pass", "needs work": "warn", poor: "fail", "N/A": "unknown" };

export function describeGhost(experiments: GhostExperiment[], prices: Prices, retest: string): GhostReport {
  const parts = experiments.map((e) => describePart(e, prices));
  const worst = parts.reduce<GhostPart | null>((w, p) => (RANK[p.score] > (w ? RANK[w.score] : 0) ? p : w), null);
  const score = worst?.score ?? "N/A";

  // Things to check, from the evidence only, in the order found; the fix follows the first.
  const things: string[] = [];
  const fixes: string[] = [];
  const links = new Set<string>();
  const add = (thing: string[], fix: string | null, link: string | null) => {
    if (things.includes(thing[0]!)) return;
    things.push(...thing);
    if (fix) fixes.push(fix);
    if (link) links.add(link);
  };
  experiments.forEach((e, i) => {
    const part = parts[i]!;
    const notCancelled = (b: GhostExperiment["browser"]) => b?.kind === "stop" && b.cancelledAfterMs === null && !b.cancelled;
    if (notCancelled(e.browser)) {
      add(["The browser didn't cancel the AI request after Stop: the Stop button may only hide the text instead of aborting the request."],
        "Fix: make Stop abort the request (with the AI SDK: useChat's stop()), not only hide the text.", READ_MORE.aiSdk);
    }
    const s = e.server;
    if (s === null || typeof s === "string" || !s.call) return;
    if (s.clientGone === null && (e.kind === "leave" || (e.browser?.kind === "stop" && !notCancelled(e.browser)))) {
      // No disconnect signal reached the server. Several things can cause that and the record can't
      // tell them apart, so they're listed as things to check and no fix is named. The Workers
      // compatibility date is listed only when the record shows Workers and says request.signal
      // wasn't confirmed on (the app didn't pass requestSignal: true).
      const seen = e.kind === "stop" ? "The browser cancelled the request" : "The page was left";
      const compat = s.runtime === "workers" && s.problems.some((p) => p.startsWith(WORKERS_UNCONFIRMED));
      add([
        `${seen}, but the server got no signal that the user left.`,
        "Is the answer collected on the server before it's sent? A runtime can cancel an answer streamed straight through when the user leaves; an answer collected first isn't cancelled that way.",
        "Does the runtime fire request.signal for this kind of route?",
        "Is the model call given an abort signal?",
        "The record can't show which of these, if any, is why.",
        ...(compat ? ["On Cloudflare Workers, request.signal needs a compatibility date of 2026-11-17 or later, or enable_request_signal; this app's server record says neither was confirmed."] : []),
      ], null, compat ? READ_MORE.workers : null);
    }
    if (s.clientGone !== null && (part.score === "poor" || part.score === "needs work")) {
      add([
        "The route may not pass the abort on to the model call (with the AI SDK: streamText({ …, abortSignal: req.signal })).",
        "Or the stream is read to the end on purpose (e.g. to save the answer to a database): that's a valid choice, and these ghost tokens are its cost.",
      ], "Fix: pass the request's abort signal to the model call, unless finishing the answer is on purpose.", READ_MORE.aiSdk);
    }
  });

  // The verdict: score and why, then tokens and cost.
  const counted = parts.filter((p) => p.tokens !== null);
  const tokenText = counted.length
    ? ` · ${counted.map((p, i) => `~${p.tokens}${i === 0 ? " ghost tokens" : ""} ${p.kind === "stop" ? "after Stop" : "after leaving"}`).join(", ")} (estimate)`
    : "";
  const costs = parts.flatMap((p) => (p.cost === null ? [] : [p.cost]));
  const costText = costs.length ? ` · ${costs.length > 1 ? "up to " : ""}~${money(prices.currency, Math.max(...costs))} per abandoned answer (estimate)` : "";
  const firstNa = parts.find((p) => !p.why.startsWith("skipped")) ?? parts[0];
  const verdict = score === "N/A" ? `N/A — ${firstNa?.why ?? NO_TIMINGS}` : `${score} — ${worst!.kind === "stop" ? "Stop" : "left the page"}: ${worst!.why}${tokenText}${costText}`;

  const whatIf = costs.length
    ? WHAT_IF_SHARES.map((share) => {
        const row = parts.map((p) => (p.cost === null ? null : round6(1000 * share * p.cost)));
        return { share, costs: row, texts: row.map((c) => (c === null ? "–" : money(prices.currency, c))) };
      })
    : null;
  const footnotes = [
    `Scale (provisional, not yet calibrated on real apps): good = the AI call was aborted within ${GHOST_STOP_GOOD_MS} ms of the client leaving; poor = it ran to its natural end or kept going over ${GHOST_STOP_POOR_MS} ms; needs work = in between.`,
    `Ghost tokens are an estimate: a provider's usage arrives at the end of a call, as a running count with every event (Gemini), or as per-chunk deltas that are summed, with a final total (Workers AI), so the tokens after the client left are the call's usage split by the share of text (or of bytes) that arrived after it, or characters ÷ ${CHARS_PER_TOKEN} (provisional) without usage. Tokens the provider generated but never sent can't be seen.`,
    `"Stop" clicks the --stop button and "left the page (navigated away)" sends the tab to about:blank, each ${GHOST_LEAVE_AFTER_MS} ms after the first word.`,
    ...(whatIf ? ["What-if (estimate): per 1,000 answers, if 5%, 10% or 20% of them are abandoned at the same point as in this test."] : []),
  ];
  return {
    currency: prices.currency,
    status: STATUS[score],
    score,
    verdict,
    parts,
    money: prices.out === null ? [{ text: "add --price-out <price per 1M output tokens> (and --currency) to see the cost", label: null }] : [],
    whatIf,
    thingsToCheck: things,
    fix: fixes[0] ?? null,
    readMore: [...links],
    retest,
    footnotes,
  };
}
