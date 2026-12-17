// Ghost Tokens: AI output generated after the user hit Stop or left the page, scored by how soon
// the model call stopped after the client left, with tokens and money as the "so what". Every
// number is labelled measured / calculated / estimate. Run with `npm run test:ghost`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CHARS_PER_TOKEN, describeGhost, GHOST_STOP_GOOD_MS, GHOST_STOP_POOR_MS, parseGhostRecord, READ_MORE, type GhostExperiment, type GhostServer } from "../src/ghost.ts";

const RETEST = 'caliper audit http://localhost:3000 --measure "Generate" --output "#out" --stop "Stop" --ghost-tokens';
const NO_PRICE = { in: null, out: null, currency: "$" };
const call = (extra: Record<string, unknown>) => ({ ai: true, method: "POST", host: "api.openai.com", path: "/v1/chat/completions", bodyTracked: true, status: 200, start: 5, headers: 100, ...extra });
const server = (c: Record<string, unknown> | null, extra: Partial<GhostServer> = {}): GhostServer => ({ clientGone: 600, goneVia: "request.signal abort", call: c as GhostServer["call"], problems: [], waitedMs: null, ...extra });
const stop = (s: GhostServer | string | null, browser: Partial<{ cancelledAfterMs: number | null; bytesAfterStop: number | null; bytesTotal: number | null }> = {}): GhostExperiment =>
  ({ kind: "stop", browser: { kind: "stop", cancelledAfterMs: 12, bytesAfterStop: 0, bytesTotal: 5000, ...browser }, server: s });
const leave = (s: GhostServer | string | null): GhostExperiment => ({ kind: "leave", browser: { kind: "leave" }, server: s });

// Aborted 40 ms after the client left; ran on 2600 ms to its natural end; still open.
const ABORTED = call({ error: "aborted", errorAt: 640, bytesAtGone: 900, bytesAfterGone: 0, endAfterGoneMs: 40, format: "openai-chat", textChars: 120, textCharsAfterGone: 0 });
const SLOW_STOP = call({ error: "aborted", errorAt: 2600, bytesAtGone: 900, bytesAfterGone: 3000, endAfterGoneMs: 2000, format: "openai-chat", textChars: 400, textCharsAfterGone: 280 });
const NATURAL = call({ end: 3200, bytesAtGone: 900, bytesAfterGone: 9000, endAfterGoneMs: 2600, format: "openai-chat", usage: { inputTokens: 1200, outputTokens: 500 }, textChars: 2000, textCharsAfterGone: 1600 });
const OPEN = call({ bytesAtGone: 900, format: "openai-chat", textChars: 300, textCharsAfterGone: 100 });

test("the scale's constants are 500 ms and 5000 ms, and the token ratio is 4 characters", () => {
  assert.equal(GHOST_STOP_GOOD_MS, 500);
  assert.equal(GHOST_STOP_POOR_MS, 5000);
  assert.equal(CHARS_PER_TOKEN, 4);
});

test("score by the model call's stop time after the client left", () => {
  const score = (e: GhostExperiment) => describeGhost([e], NO_PRICE, RETEST).parts[0]!;
  assert.deepEqual([score(leave(server(ABORTED))).score, score(leave(server(ABORTED))).why], ["good", "the AI call was aborted 40 ms after the client left"]);
  assert.deepEqual([score(leave(server(SLOW_STOP))).score, score(leave(server(SLOW_STOP))).why], ["needs work", "the AI call was aborted 2000 ms after the client left"]);
  assert.deepEqual([score(leave(server(NATURAL))).score, score(leave(server(NATURAL))).why], ["poor", "the AI call ran to its natural end, 2600 ms after the client left"]);
  assert.deepEqual(
    [score(leave(server(OPEN, { waitedMs: 8000 }))).score, score(leave(server(OPEN, { waitedMs: 8000 }))).why],
    ["poor", "the AI call was still running when Caliper stopped waiting, 8000 ms after the page was left"],
  );
  const late = call({ ...SLOW_STOP, endAfterGoneMs: GHOST_STOP_POOR_MS + 1 });
  assert.equal(score(leave(server(late))).score, "poor", "kept going over GHOST_STOP_POOR_MS");
  const edge = call({ ...ABORTED, endAfterGoneMs: GHOST_STOP_GOOD_MS });
  assert.equal(score(leave(server(edge))).score, "good", "within GHOST_STOP_GOOD_MS counts");
  // The server never saw the client leave, and the call ran on.
  const unseen = server(call({ end: 3200, format: "openai-chat", usage: { outputTokens: 500 }, textChars: 2000 }), { clientGone: null, goneVia: null });
  assert.deepEqual([score(stop(unseen)).score, score(stop(unseen)).why], ["poor", "the AI call ran to its natural end; the server never saw the client leave"]);
});

test("N/A whenever the server side can't be seen, never a pass", () => {
  const r = describeGhost([stop(null), leave(null)], NO_PRICE, RETEST);
  assert.equal(r.score, "N/A");
  assert.equal(r.status, "unknown");
  assert.equal(r.verdict, "N/A — server-side generation can't be seen without caliper-timings (--server-timings)");
  // Browser facts are still shown, measured.
  assert.deepEqual(r.parts[0]!.lines[0], { text: "browser: cancelled the AI request 12 ms after the Stop click", label: "measured" });
  assert.deepEqual(r.parts[1]!.lines[0], { text: "browser: not visible — Chrome reports nothing for a request once the page is left", label: null });
  const notCancelled = describeGhost([stop(null, { cancelledAfterMs: null, bytesAfterStop: 4200 })], NO_PRICE, RETEST);
  assert.deepEqual(notCancelled.parts[0]!.lines[0], { text: "browser: didn't cancel the AI request; 4200 bytes arrived after Stop", label: "measured" });
  assert.equal(describeGhost([leave(server(null))], NO_PRICE, RETEST).parts[0]!.why, "no AI call in the server record (needs autoMarks: true with the model's host as an AI host, aiBindings for a platform binding such as Workers AI's env.AI, or run.aiCall()).");
  assert.equal(describeGhost([leave("HTTP 404")], NO_PRICE, RETEST).parts[0]!.why, "the server record couldn't be read: HTTP 404");
  const before = server(call({ end: 400, format: "openai-chat", textChars: 50 }));
  assert.equal(describeGhost([leave(before)], NO_PRICE, RETEST).parts[0]!.why, "the AI call finished 200 ms before the server saw the client leave");
  assert.equal(describeGhost([{ kind: "stop", skipped: "needs --stop <button text>", server: null }], NO_PRICE, RETEST).parts[0]!.why, "skipped: needs --stop <button text>");
});

test("a call cancelled just before the server saw the client leave: N/A, stated as measured, never 'already ended when the client left'", () => {
  // As recorded on Cloudflare Workers (wrangler dev): the runtime cancelled the piped model body as the
  // browser left, and request.signal fired 5 ms later. Which caused which isn't in the record.
  const cancelled = server(call({ cancelled: 1531, bytes: 5284, format: "gemini", usage: { inputTokens: 19, outputTokens: 259 }, textChars: 1378 }), { clientGone: 1536 });
  const part = describeGhost([stop(cancelled)], NO_PRICE, RETEST).parts[0]!;
  assert.equal(part.score, "N/A");
  assert.equal(part.why, "the AI call was cancelled 5 ms before the server saw the client leave; the record can't show whether leaving caused it");
  // Same millisecond: still not "after".
  const same = server(call({ cancelled: 1658, format: "gemini", textChars: 1158 }), { clientGone: 1658 });
  assert.equal(describeGhost([leave(same)], NO_PRICE, RETEST).parts[0]!.why, "the AI call was cancelled 0 ms before the server saw the client leave; the record can't show whether leaving caused it");
  const aborted = server(call({ error: "aborted", errorAt: 590, format: "openai-chat", textChars: 10 }));
  assert.equal(describeGhost([leave(aborted)], NO_PRICE, RETEST).parts[0]!.why, "the AI call was aborted 10 ms before the server saw the client leave; the record can't show whether leaving caused it");
  const noTime = server(call({ error: "body failed", format: "openai-chat", textChars: 10 }));
  assert.equal(describeGhost([leave(noTime)], NO_PRICE, RETEST).parts[0]!.why, "the AI call's body had closed before the server saw the client leave");
});

test("Workers: response cancelled first, request.signal later — scored from the earliest, both times shown, measured", () => {
  const raw = {
    id: "w", status: 200, marks: {}, clientGone: 1531, goneVia: "response cancelled", goneSignals: { responseCancelled: 1531, requestSignal: 1536 },
    calls: [call({ n: 1, host: "generativelanguage.googleapis.com", cancelled: 1531, bytes: 5284, bytesAtGone: 5284, bytesAfterGone: 0, endAfterGoneMs: 0, format: "gemini", usage: { inputTokens: 19, outputTokens: 259 }, textChars: 1378, textCharsAfterGone: 0 })],
  };
  const parsed = parseGhostRecord(raw) as GhostServer;
  const part = describeGhost([stop(parsed)], NO_PRICE, RETEST).parts[0]!;
  assert.deepEqual([part.score, part.why], ["good", "the AI call was cancelled 0 ms after the client left"]);
  assert.ok(part.lines.some((l) => l.label === "measured" && l.text === "server: the client left 1531 ms after the request arrived (response cancelled; request.signal abort at 1536 ms)"), part.lines.map((l) => l.text).join("\n"));
  // One signal only: no second time.
  const one = parseGhostRecord({ ...raw, goneSignals: { responseCancelled: 1531 } }) as GhostServer;
  assert.ok(describeGhost([stop(one)], NO_PRICE, RETEST).parts[0]!.lines.some((l) => l.text === "server: the client left 1531 ms after the request arrived (response cancelled)"));
  // Signal first, cancel later.
  const sig = parseGhostRecord({ ...raw, clientGone: 700, goneVia: "request.signal abort", goneSignals: { requestSignal: 700, responseCancelled: 702 } }) as GhostServer;
  assert.ok(describeGhost([stop(sig)], NO_PRICE, RETEST).parts[0]!.lines.some((l) => l.text === "server: the client left 700 ms after the request arrived (request.signal abort; response cancelled at 702 ms)"));
});

test("the overall score is the worse of the two experiments", () => {
  const r = describeGhost([stop(server(ABORTED)), leave(server(NATURAL))], NO_PRICE, RETEST);
  assert.equal(r.score, "poor");
  assert.equal(r.status, "fail");
  assert.equal(describeGhost([stop(server(ABORTED)), leave(server(SLOW_STOP))], NO_PRICE, RETEST).status, "warn");
  assert.equal(describeGhost([stop(server(ABORTED)), leave(server(ABORTED))], NO_PRICE, RETEST).status, "pass");
  assert.equal(describeGhost([stop(server(ABORTED)), leave(null)], NO_PRICE, RETEST).score, "good", "an N/A half doesn't hide the other");
});

test("ghost tokens: the provider's usage split by text share, else characters ÷ 4; always an estimate", () => {
  const withUsage = describeGhost([leave(server(NATURAL))], NO_PRICE, RETEST).parts[0]!;
  assert.equal(withUsage.tokens, 400); // 500 × 1600 / 2000
  assert.deepEqual(
    withUsage.lines.find((l) => l.text.startsWith("~400 ghost tokens")),
    { text: "~400 ghost tokens (the provider's 500 output tokens split by the 1600 of 2000 characters that arrived after the client left)", label: "estimate" },
  );
  const noUsage = describeGhost([leave(server(SLOW_STOP))], NO_PRICE, RETEST).parts[0]!;
  assert.equal(noUsage.tokens, 70); // 280 / 4
  assert.ok(noUsage.lines.some((l) => l.label === "estimate" && l.text === "~70 ghost tokens (280 characters after the client left ÷ 4 per token, provisional)"));
  // Measured inputs are labelled measured.
  for (const text of ["9000 bytes from the provider after the client left", "1600 characters of answer text after the client left", "provider's usage: 500 output tokens, 1200 input tokens"]) {
    assert.deepEqual(withUsage.lines.find((l) => l.text === text), { text, label: "measured" }, text);
  }
  // Aborted with nothing after: 0, still an estimate (in-flight tokens can't be seen).
  assert.equal(describeGhost([leave(server(ABORTED))], NO_PRICE, RETEST).parts[0]!.tokens, 0);
});

test("an unknown stream format: bytes only, no token number", () => {
  const plain = call({ end: 3000, bytesAtGone: 100, bytesAfterGone: 5000, endAfterGoneMs: 2000, format: "unknown" });
  const part = describeGhost([leave(server(plain))], NO_PRICE, RETEST).parts[0]!;
  assert.equal(part.tokens, null);
  assert.ok(part.lines.some((l) => l.text === "5000 bytes from the provider after the client left" && l.label === "measured"));
  assert.ok(part.lines.some((l) => l.text === "tokens can't be counted for this stream format (bytes only)" && l.label === null));
});

test("the browser didn't cancel and the server never saw it: tokens split by the bytes the browser got after Stop", () => {
  const unseen = server(call({ end: 3200, format: "openai-chat", usage: { outputTokens: 500 }, textChars: 2000 }), { clientGone: null, goneVia: null });
  const part = describeGhost([stop(unseen, { cancelledAfterMs: null, bytesAfterStop: 3000, bytesTotal: 5000 })], NO_PRICE, RETEST).parts[0]!;
  assert.equal(part.tokens, 300);
  assert.ok(part.lines.some((l) => l.label === "estimate" && l.text === "~300 ghost tokens (the provider's 500 output tokens split by the 3000 of 5000 bytes the browser got after Stop)"));
});

test("money: with a price, the cost per abandoned answer and a what-if table, both estimates; without, a hint", () => {
  const priced = describeGhost([stop(server(SLOW_STOP)), leave(server(NATURAL))], { in: 2, out: 10, currency: "€" }, RETEST);
  assert.equal(priced.parts[1]!.cost, 0.004); // 400 × 10 / 1M
  assert.ok(priced.parts[1]!.lines.some((l) => l.label === "estimate" && l.text === "~€0.004 per abandoned answer (~400 tokens × €10 per 1M output tokens)"));
  assert.ok(priced.parts[1]!.lines.some((l) => l.label === "calculated" && l.text === "the whole answer cost €0.0074 (the provider's usage × your prices)")); // (1200×2 + 500×10)/1M
  assert.deepEqual(priced.whatIf, [
    { share: 0.05, costs: [0.035, 0.2], texts: ["€0.035", "€0.2"] },
    { share: 0.1, costs: [0.07, 0.4], texts: ["€0.07", "€0.4"] },
    { share: 0.2, costs: [0.14, 0.8], texts: ["€0.14", "€0.8"] },
  ]);
  assert.ok(priced.footnotes.some((f) => f.startsWith("What-if (estimate): per 1,000 answers")));
  const unpriced = describeGhost([leave(server(NATURAL))], NO_PRICE, RETEST);
  assert.equal(unpriced.parts[0]!.cost, null);
  assert.equal(unpriced.whatIf, null);
  assert.deepEqual(unpriced.money, [{ text: "add --price-out <price per 1M output tokens> (and --currency) to see the cost", label: null }]);
  assert.ok(!JSON.stringify(unpriced).includes("$0"), "no money without a price");
});

test("things to check follow the evidence, never 'the cause'; fix, read more and the re-test command", () => {
  const route = describeGhost([leave(server(NATURAL))], NO_PRICE, RETEST);
  assert.deepEqual(route.thingsToCheck, [
    "The route may not pass the abort on to the model call (with the AI SDK: streamText({ …, abortSignal: req.signal })).",
    "Or the stream is read to the end on purpose (e.g. to save the answer to a database): that's a valid choice, and these ghost tokens are its cost.",
  ]);
  assert.equal(route.fix, "Fix: pass the request's abort signal to the model call, unless finishing the answer is on purpose.");
  assert.deepEqual(route.readMore, [READ_MORE.aiSdk]);
  assert.equal(route.retest, RETEST);

  const platform = describeGhost([stop(server(call({ end: 3200, format: "openai-chat", textChars: 10 }), { clientGone: null, goneVia: null, runtime: "workers", problems: [WORKERS_UNCONFIRMED] }))], NO_PRICE, RETEST);
  assert.equal(platform.thingsToCheck[0], "The browser cancelled the request, but the server got no signal that the user left.");
  assert.equal(platform.thingsToCheck.at(-1), COMPAT_LINE);
  assert.deepEqual(platform.readMore, [READ_MORE.workers]);
  assert.ok(platform.parts[0]!.lines.some((l) => l.text === `server says: ${WORKERS_UNCONFIRMED}`));

  const hides = describeGhost([stop(null, { cancelledAfterMs: null, bytesAfterStop: 4200 })], NO_PRICE, RETEST);
  assert.deepEqual(hides.thingsToCheck, ["The browser didn't cancel the AI request after Stop: the Stop button may only hide the text instead of aborting the request."]);
  assert.deepEqual(hides.readMore, [READ_MORE.aiSdk]);

  const fine = describeGhost([stop(server(ABORTED)), leave(server(ABORTED))], NO_PRICE, RETEST);
  assert.deepEqual(fine.thingsToCheck, []);
  assert.equal(fine.fix, null);
  for (const r of [route, platform, hides, fine]) assert.ok(!JSON.stringify(r).toLowerCase().includes("the cause"));
});

const WORKERS_UNCONFIRMED = "client disconnect not confirmed on Workers: needs compatibility date 2026-11-17 or later, or enable_request_signal (pass requestSignal: true once it's on)";
const COMPAT_LINE = "On Cloudflare Workers, request.signal needs a compatibility date of 2026-11-17 or later, or enable_request_signal; this app's server record says neither was confirmed.";

test("no disconnect signal reached the server: say so plainly, list what to check, name no single reason", () => {
  // As measured on a Workers route that reads the model's stream to its end before answering, with
  // requestSignal: true: the page was left mid-read, no goneSignals, the call ran to its end.
  const ranOn = server(call({ end: 9025, format: "workers-ai", usage: { inputTokens: 46, outputTokens: 282 }, textChars: 1500 }), { clientGone: null, goneVia: null, runtime: "workers" });
  const r = describeGhost([leave(ranOn)], NO_PRICE, RETEST);
  assert.deepEqual(r.thingsToCheck, [
    "The page was left, but the server got no signal that the user left.",
    "Is the answer collected on the server before it's sent? A runtime can cancel an answer streamed straight through when the user leaves; an answer collected first isn't cancelled that way.",
    "Does the runtime fire request.signal for this kind of route?",
    "Is the model call given an abort signal?",
    "The record can't show which of these, if any, is why.",
  ]);
  assert.equal(r.fix, null, "no fix is named when the record can't tell which one it is");
  assert.deepEqual(r.readMore, []);
  const text = JSON.stringify(r);
  assert.ok(!text.includes("compatibility date"), "Workers, but the app confirmed request.signal is on: the date isn't relevant");
  assert.ok(!text.includes("may not pass the disconnect on"), "the old fixed recipe is gone");

  // Not on Workers (no runtime in the record): never a Workers line, even with a Workers-like problem.
  const elsewhere = describeGhost([leave(server(ranOn.call, { clientGone: null, goneVia: null, problems: [WORKERS_UNCONFIRMED] }))], NO_PRICE, RETEST);
  assert.ok(!elsewhere.thingsToCheck.includes(COMPAT_LINE));
  // Workers and the record says request.signal wasn't confirmed: the date is relevant.
  const unconfirmed = describeGhost([leave(server(ranOn.call, { clientGone: null, goneVia: null, runtime: "workers", problems: [WORKERS_UNCONFIRMED] }))], NO_PRICE, RETEST);
  assert.equal(unconfirmed.thingsToCheck.at(-1), COMPAT_LINE);
  assert.deepEqual(unconfirmed.readMore, [READ_MORE.workers]);
});

test("parseGhostRecord keeps the record's runtime, only when it's one it knows", () => {
  assert.equal((parseGhostRecord({ runtime: "workers" }) as GhostServer).runtime, "workers");
  assert.equal((parseGhostRecord({ runtime: "deno" }) as GhostServer).runtime, undefined);
  assert.equal((parseGhostRecord({}) as GhostServer).runtime, undefined);
});

test("the verdict line: score, why, tokens and cost", () => {
  const r = describeGhost([stop(server(SLOW_STOP)), leave(server(NATURAL))], { in: null, out: 10, currency: "$" }, RETEST);
  assert.equal(r.verdict, "poor — left the page: the AI call ran to its natural end, 2600 ms after the client left · ~70 ghost tokens after Stop, ~400 after leaving (estimate) · up to ~$0.004 per abandoned answer (estimate)");
});

test("a stopped call's usage (a running count, as Gemini sends) is priced as what was counted before it stopped, never as the whole answer", () => {
  // Gemini sends usageMetadata with every event, so a call cancelled mid-answer still carries usage.
  const stopped = server(call({ cancelled: 1531, bytesAtGone: 5000, bytesAfterGone: 284, endAfterGoneMs: 5, format: "gemini", usage: { inputTokens: 19, outputTokens: 259 }, textChars: 1378, textCharsAfterGone: 60 }), { clientGone: 1526 });
  const part = describeGhost([stop(stopped)], { in: 0.3, out: 2.5, currency: "$" }, RETEST).parts[0]!;
  assert.ok(!part.lines.some((l) => l.text.startsWith("the whole answer cost")), part.lines.map((l) => l.text).join("\n"));
  assert.ok(part.lines.some((l) => l.label === "calculated" && l.text === "the usage the provider reported before the call stopped cost $0.00065 (the provider's usage × your prices); not a whole answer's cost"));
  const aborted = server(call({ ...ABORTED, usage: { inputTokens: 10, outputTokens: 20 } }));
  assert.ok(describeGhost([leave(aborted)], { in: 1, out: 1, currency: "$" }, RETEST).parts[0]!.lines.some((l) => l.text.startsWith("the usage the provider reported before the call stopped cost")));
  const { footnotes } = describeGhost([stop(stopped)], NO_PRICE, RETEST);
  assert.ok(!footnotes.some((f) => f.includes("once per call")), "Gemini sends a running count, not once per call");
  assert.ok(footnotes.some((f) => f.startsWith("Ghost tokens are an estimate: a provider's usage arrives at the end of a call, as a running count with every event (Gemini), or as per-chunk deltas that are summed, with a final total (Workers AI),")), footnotes.join("\n"));
});

test("footnotes: the provisional scale and how tokens are estimated", () => {
  const { footnotes } = describeGhost([leave(server(NATURAL))], NO_PRICE, RETEST);
  assert.ok(footnotes.includes(`Scale (provisional, not yet calibrated on real apps): good = the AI call was aborted within ${GHOST_STOP_GOOD_MS} ms of the client leaving; poor = it ran to its natural end or kept going over ${GHOST_STOP_POOR_MS} ms; needs work = in between.`));
  assert.ok(footnotes.some((f) => f.startsWith("Ghost tokens are an estimate:") && f.includes("Tokens the provider generated but never sent can't be seen.")));
  assert.ok(footnotes.some((f) => f.includes("left the page (navigated away)")));
});

test("parseGhostRecord: the server record's clientGone and its first AI call, numbers only", () => {
  const raw = { id: "x", status: 200, marks: {}, clientGone: 600, goneVia: "request.signal abort", problems: ["p"], calls: [{ n: 1, ai: false, method: "GET", host: "db", path: "/q", bodyTracked: false, start: 1 }, { ...NATURAL, n: 2 }] };
  const parsed = parseGhostRecord(raw);
  assert.ok(typeof parsed !== "string");
  assert.equal(parsed.clientGone, 600);
  assert.equal(parsed.goneVia, "request.signal abort");
  assert.equal(parsed.call?.endAfterGoneMs, 2600);
  assert.deepEqual(parsed.call?.usage, { inputTokens: 1200, outputTokens: 500 });
  assert.deepEqual(parsed.problems, ["p"]);
  assert.equal(parseGhostRecord({ id: "x", marks: {} }).toString(), "[object Object]");
  assert.equal((parseGhostRecord({ id: "x", marks: {} }) as GhostServer).call, null);
  assert.equal(parseGhostRecord("nope"), "the record isn't an object");
});

test("a binding call (Workers AI's env.AI) is read as the AI call, exactly like an AI fetch", () => {
  const raw = { id: "x", marks: {}, clientGone: 600, goneVia: "response cancelled", calls: [{ n: 1, kind: "binding", binding: "AI", model: "@cf/v/m", ai: true, start: 5, resolved: 90, firstBytes: 120, bodyTracked: true, bytes: 4000, cancelled: 610, bytesAtGone: 900, bytesAfterGone: 0, endAfterGoneMs: 10, format: "workers-ai", usage: { inputTokens: 36, outputTokens: 7 }, textChars: 30, textCharsAfterGone: 0 }] };
  const parsed = parseGhostRecord(raw);
  assert.ok(typeof parsed !== "string");
  assert.deepEqual({ cancelled: parsed.call?.cancelled, bytesAtGone: parsed.call?.bytesAtGone, format: parsed.call?.format, usage: parsed.call?.usage }, { cancelled: 610, bytesAtGone: 900, format: "workers-ai", usage: { inputTokens: 36, outputTokens: 7 } });
  const r = describeGhost([stop(parsed)], NO_PRICE, RETEST);
  assert.equal(r.score, "good");
});

test("no AI call: the reason names all three ways to label one", () => {
  const r = describeGhost([stop(server(null))], NO_PRICE, RETEST);
  assert.match(r.verdict, /no AI call in the server record \(needs autoMarks: true with the model's host as an AI host, aiBindings for a platform binding such as Workers AI's env\.AI, or run\.aiCall\(\)\)/);
});
