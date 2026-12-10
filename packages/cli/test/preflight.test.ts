// Pre-Flight Time: from the user's click to the moment the AI call starts = the browser's part
// (click → request sent) + the server's part (request arrival → the first AI call's start), both
// measured. What filled the server's part: each call and manual mark span that started before the
// AI call, ranked; overlapping calls merged, never added up; the time with no outgoing call shown
// apart as the server's own work. Run with `npm run test:preflight`.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findInRepo } from "../src/codesearch.ts";
import { parseServerRecord } from "../src/serverblock.ts";
import { describePreflight, MDN_PROMISE_ALL, PREFLIGHT_GOOD_MS, PREFLIGHT_POOR_MS, type PreflightVisit } from "../src/preflight.ts";

const RETEST = "caliper audit http://localhost:3000 --measure Generate --output '#out' --server-timings http://localhost:3000";
const none = () => [];
const call = (n: number, method: string, host: string, path: string, start: number, headers: number | undefined, ai = false) =>
  ({ n, method, host, path, ai, start, ...(headers !== undefined && { headers }), status: 200 });
// The fixture's server part: auth [0,150] then profile [150,400] in a row; flags [0,400] in
// parallel; nothing outgoing [400,500]; the AI call starts at 500.
const CALLS = [
  call(1, "GET", "127.0.0.1:9001", "/flags", 0, 400),
  call(2, "GET", "127.0.0.1:9001", "/api/session", 2, 150),
  call(3, "GET", "127.0.0.1:9001", "/v1/profile", 152, 400),
  call(4, "POST", "api.openai.com", "/v1/chat/completions", 500, 900, true),
];
const visit = (n: number, calls = CALLS, extra: Partial<PreflightVisit> = {}): PreflightVisit => ({
  visit: n,
  browser: { clickToSentMs: 20, sentToFirstByteMs: 1100, timeToFirstWordMs: 1300 },
  server: { calls, marks: new Map([["firstChunk", 1000]]) },
  ...extra,
});

test("the scale's constants are 300 ms and 1000 ms", () => {
  assert.equal(PREFLIGHT_GOOD_MS, 300);
  assert.equal(PREFLIGHT_POOR_MS, 1000);
});

test("Pre-Flight = browser part + server part; the network beside it, never added in", () => {
  const r = describePreflight({ kind: "visits", visits: [visit(1)] }, none, RETEST);
  assert.equal(r.preflightMs, 520); // 20 + 500
  assert.deepEqual(r.lines.slice(0, 4), [
    { text: "browser: click → AI request sent: 20 ms", label: "measured" },
    { text: "server: request arrived → AI call started: 500 ms", label: "measured" },
    { text: "Pre-Flight Time: 520 ms (browser + server), 40% of the time to first word (1300 ms)", label: "calculated" },
    { text: "plus up to 100 ms on the network (both ways, not split)", label: "calculated" }, // 1100 − 1000
  ]);
  assert.equal(r.score, "needs work");
  assert.equal(r.status, "warn");
});

test("calls and mark spans before the AI call, ranked slowest first, with host + path and share", () => {
  const marks = new Map([["firstChunk", 1000], ["vectorSearchStart", 410], ["vectorSearchEnd", 470], ["call1Start", 0], ["call1End", 400]]);
  const r = describePreflight({ kind: "visits", visits: [visit(1, CALLS, { server: { calls: CALLS, marks } })] }, none, RETEST);
  assert.deepEqual(r.items.map((i) => [i.label, i.ms, i.share]), [
    ["GET 127.0.0.1:9001/flags", 400, 0.31],
    ["GET 127.0.0.1:9001/v1/profile", 248, 0.19],
    ["GET 127.0.0.1:9001/api/session", 148, 0.11],
    ["your mark: vectorSearch", 60, 0.05],
  ]);
  assert.ok(!r.items.some((i) => i.label.includes("chat/completions")), "the AI call itself isn't before itself");
  assert.ok(!r.items.some((i) => i.label.includes("call1")), "autoMarks' own spans aren't listed twice");
});

test("overlapping calls are merged, never added up; the time with no outgoing call is shown apart", () => {
  const r = describePreflight({ kind: "visits", visits: [visit(1)] }, none, RETEST);
  // Sum of durations: 400 + 148 + 248 = 796, more than the 500 ms there was. The union is 400.
  assert.equal(r.coveredMs, 400);
  assert.equal(r.idleMs, 100);
  assert.ok(r.lines.some((l) => l.label === "calculated" && l.text === "time with some outgoing call: 400 ms of 500 ms (calls overlap: not added up)"));
  assert.ok(r.lines.some((l) => l.label === "calculated" && l.text === "time with no outgoing call: 100 ms — the server's own work (code, database clients that don't use fetch, reading responses)"));
  assert.deepEqual(r.timeline?.bars.map((b) => [b.label, b.from, b.to]), [
    ["GET 127.0.0.1:9001/flags", 0, 400],
    ["GET 127.0.0.1:9001/api/session", 2, 150],
    ["GET 127.0.0.1:9001/v1/profile", 152, 400],
  ]);
  assert.equal(r.timeline?.aiStart, 500);
});

test("several visits: medians per call, how many visits it was in, and the median visit's timeline", () => {
  const slower = CALLS.map((c) => ({ ...c, start: c.start * 2, ...(c.headers !== undefined && { headers: c.headers * 2 }) }));
  const r = describePreflight({ kind: "visits", visits: [visit(1), visit(2, slower), visit(3)] }, none, RETEST);
  assert.equal(r.preflightMs, 520); // median of 520, 1020, 520
  assert.equal(r.items[0]!.visits, 3);
  assert.equal(r.items[0]!.ms, 400); // median of 400, 800, 400
  assert.equal(r.timeline?.visit, 1);
});

test("N/A with the reason: no timings (browser facts still shown), no AI call, a record that couldn't be read", () => {
  const noTimings = describePreflight({ kind: "browser-only", clickToSentMs: 25, sentToFirstByteMs: 900 }, none, RETEST);
  assert.equal(noTimings.score, "N/A");
  assert.equal(noTimings.status, "unknown");
  assert.equal(noTimings.verdict, "N/A — when the AI call starts can't be seen without caliper-timings (--server-timings)");
  assert.deepEqual(noTimings.lines, [
    { text: "browser: click → request sent: 25 ms", label: "measured" },
    { text: "browser: request sent → first byte: 900 ms", label: "measured" },
  ]);
  const noAi = describePreflight({ kind: "visits", visits: [visit(1, CALLS.filter((c) => !c.ai))] }, none, RETEST);
  assert.equal(noAi.verdict, "N/A — no AI call in the server record (needs autoMarks: true with the model's host as an AI host, aiBindings for a platform binding such as Workers AI's env.AI, or run.aiCall()).");
  assert.equal(describePreflight({ kind: "unavailable", why: "pre-check: token rejected" }, none, RETEST).verdict, "N/A — pre-check: token rejected");
});

test("things to check: calls in a row, an auth/session check in every visit; fix, MDN read more", () => {
  const r = describePreflight({ kind: "visits", visits: [visit(1), visit(2)] }, none, RETEST);
  assert.deepEqual(r.thingsToCheck, [
    "GET 127.0.0.1:9001/api/session then GET 127.0.0.1:9001/v1/profile ran one after another: if they don't depend on each other, they could run in parallel (Promise.all).",
    "GET 127.0.0.1:9001/api/session looks like an auth/session check (path segment \"session\") and ran before the AI call in every marked visit (2 of 2): could its result be cached for the conversation?",
  ]);
  assert.equal(r.fix, "Fix: start independent calls together (Promise.all) instead of one after another.");
  assert.deepEqual(r.readMore, [MDN_PROMISE_ALL]);
  assert.equal(r.retest, RETEST);
  assert.ok(!JSON.stringify(r).toLowerCase().includes("the cause"));
});

test("'looks like' word lists match whole path segments and mark-name words, never substrings", () => {
  const at = (path: string, host = "127.0.0.1:9001") => [call(1, "GET", host, path, 0, 100), call(2, "POST", "api.openai.com", "/v1/chat/completions", 200, 300, true)];
  const things = (calls: ReturnType<typeof at>, marks = new Map<string, number>()) =>
    describePreflight({ kind: "visits", visits: [visit(1, calls, { server: { calls, marks } })] }, none, RETEST).thingsToCheck.join("\n");
  assert.ok(!things(at("/api/messages")).includes("auth"), "/api/messages isn't auth (\"me\" is a substring only)");
  assert.ok(!things(at("/api/sessionsummary")).includes("auth"));
  assert.ok(!things(at("/v1/tokenizer")).includes("auth"));
  assert.ok(things(at("/api/me")).includes('path segment "me"'));
  assert.ok(things(at("/auth/v1/user")).includes('path segment "auth"'));
  assert.ok(things(at("/x", "my-app.auth0.com")).includes('host "my-app.auth0.com"'));
  assert.ok(!things(at("/x", "notauth0.com")).includes("auth"));
  assert.ok(things(at("/rest/v1/profiles", "abc.supabase.co")).includes("looks like a database call (host abc.supabase.co)"));
  assert.ok(!things(at("/x", "supabase.co.evil.example")).includes("database"));
  const dbMark = new Map([["dbStart", 0], ["dbEnd", 50]]);
  assert.ok(things(at("/x"), dbMark).includes('your mark "db" looks like a database call'));
  const dashboard = new Map([["dashboardStart", 0], ["dashboardEnd", 50]]);
  assert.ok(!things(at("/x"), dashboard).includes("database"), "dashboard isn't db");
});

test("a large share with no outgoing call: mark the server's own work", () => {
  const calls = [call(1, "GET", "127.0.0.1:9001", "/x", 0, 50), call(2, "POST", "api.openai.com", "/v1/chat/completions", 800, 900, true)];
  const r = describePreflight({ kind: "visits", visits: [visit(1, calls, { server: { calls, marks: new Map() } })] }, none, RETEST);
  assert.equal(r.idleMs, 750);
  assert.ok(r.thingsToCheck.some((t) => t.startsWith("Most of the server's part (750 ms) had no outgoing call: add run.mark() spans")));
  assert.equal(r.score, "needs work");
});

test("scale by Pre-Flight ms", () => {
  const at = (aiStart: number) => [call(1, "POST", "api.openai.com", "/v1/chat/completions", aiStart, aiStart + 100, true)];
  const score = (aiStart: number) => describePreflight({ kind: "visits", visits: [visit(1, at(aiStart))] }, none, RETEST).score;
  assert.equal(score(PREFLIGHT_GOOD_MS - 20), "good"); // 20 + 280 = 300
  assert.equal(score(PREFLIGHT_GOOD_MS - 19), "needs work");
  assert.equal(score(PREFLIGHT_POOR_MS - 20), "needs work"); // 1000
  assert.equal(score(PREFLIGHT_POOR_MS - 19), "poor");
  const { footnotes } = describePreflight({ kind: "visits", visits: [visit(1)] }, none, RETEST);
  assert.ok(footnotes.includes(`Scale (provisional, not yet calibrated on real apps): good = Pre-Flight Time up to ${PREFLIGHT_GOOD_MS} ms; poor = over ${PREFLIGHT_POOR_MS} ms; needs work = in between.`));
  assert.ok(footnotes.some((f) => f.includes("not the CORS preflight")));
});

test("code pointers: where the slowest calls' host or path appears, up to 3, never 'the cause'", () => {
  const repo = mkdtempSync(join(tmpdir(), "caliper-repo-"));
  try {
    mkdirSync(join(repo, "src"));
    mkdirSync(join(repo, "node_modules", "lib"), { recursive: true });
    mkdirSync(join(repo, ".next"));
    writeFileSync(join(repo, "src", "route.ts"), ["import x from 'y';", "", "const flags = await fetch(`${BASE}/flags`);", "const session = await fetch(`${BASE}/api/session`);", ""].join("\n"));
    writeFileSync(join(repo, "src", "profile.ts"), "export const getProfile = () => fetch(BASE + '/v1/profile');\n");
    writeFileSync(join(repo, "node_modules", "lib", "x.js"), "fetch('/api/session')\n");
    writeFileSync(join(repo, ".next", "built.js"), "fetch('/api/session')\n");
    const found = (path: string) => findInRepo(repo, { host: "127.0.0.1:9001", path });
    assert.deepEqual(found("/api/session"), [{ file: "src/route.ts", line: 4 }]);
    assert.deepEqual(found("/v1/profile"), [{ file: "src/profile.ts", line: 1 }]);
    assert.deepEqual(found("/nowhere"), []);
    const r = describePreflight({ kind: "visits", visits: [visit(1)] }, (c) => findInRepo(repo, c), RETEST);
    const session = r.items.find((i) => i.label.endsWith("/api/session"))!;
    assert.deepEqual(session.pointers, ["likely made here (text search): src/route.ts:4"]);
    const flags = r.items.find((i) => i.label.endsWith("/flags"))!;
    assert.deepEqual(flags.pointers, ["likely made here (text search): src/route.ts:3"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("code pointers: no match says so; only the 3 slowest calls are searched", () => {
  let searched = 0;
  const r = describePreflight({ kind: "visits", visits: [visit(1)] }, () => (searched++, []), RETEST);
  assert.equal(searched, 3);
  assert.deepEqual(r.items[0]!.pointers, ["no match in the code searched (the URL may come from an env var or an SDK)"]);
});

test("nothing before the AI call: no timeline (no heading with no bars under it)", () => {
  // As on a real Workers run: the AI call was the route's first call, 1 ms after arrival.
  const calls = [call(1, "POST", "generativelanguage.googleapis.com", "/v1beta/models/m:streamGenerateContent", 1, 685, true)];
  const r = describePreflight({ kind: "visits", visits: [visit(1, calls, { server: { calls, marks: new Map([["firstChunk", 687]]) } })] }, none, RETEST);
  assert.equal(r.score, "good");
  assert.deepEqual(r.items, []);
  assert.equal(r.timeline, null);
  const two = describePreflight({ kind: "visits", visits: [1, 2].map((n) => visit(n, calls, { server: { calls, marks: new Map([["firstChunk", 687]]) } })) }, none, RETEST);
  assert.equal(two.timeline, null);
  assert.ok(two.lines.some((l) => l.text === "the gaps are marked visit 1's (the median Pre-Flight Time)"), two.lines.map((l) => l.text).join("\n"));
});

test("a binding or aiCall entry is the AI call, exactly like an AI fetch: Pre-Flight ends at its start", () => {
  const records = [
    { kind: "binding", binding: "AI", model: "@cf/vendor/model", ai: true },
    { kind: "manual", name: "draftReply", ai: true },
  ];
  for (const extra of records) {
    const raw = { id: "run1", status: 200, marks: { firstChunk: 1000 }, calls: [...CALLS.slice(0, 3), { n: 4, start: 500, resolved: 700, bodyTracked: true, ...extra }] };
    const parsed = parseServerRecord(raw, "run1");
    assert.ok(typeof parsed !== "string");
    assert.equal(parsed.calls.length, 4, "the entry isn't dropped for having no method, host or path");
    const r = describePreflight({ kind: "visits", visits: [visit(1, parsed.calls, { server: { calls: parsed.calls, marks: parsed.at } })] }, none, RETEST);
    assert.equal(r.preflightMs, 520);
    assert.deepEqual(r.items.map((i) => i.label), ["GET 127.0.0.1:9001/flags", "GET 127.0.0.1:9001/v1/profile", "GET 127.0.0.1:9001/api/session"]);
  }
  const p = parseServerRecord({ id: "r", marks: {}, calls: [{ n: 1, kind: "binding", binding: "AI", model: "@cf/v/m", ai: true, start: 3 }, { n: 2, kind: "manual", name: "model", ai: true, start: 4 }, { n: 3, kind: "binding", ai: true, start: 5 }] }, "r");
  assert.ok(typeof p !== "string");
  assert.deepEqual(p.calls.map((c) => c.label), ["env.AI.run(@cf/v/m)", 'aiCall("model")'], "a binding entry with no binding or model name is left out");
});
