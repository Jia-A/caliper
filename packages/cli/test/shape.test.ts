// The answer-shape fingerprint: stream / all at once / inconclusive, from the AI response's data
// events (CDP Network.dataReceived), with its evidence and the --shape override. The rule's numbers
// come from local fixtures only (SHAPE_GAP_MS is provisional). Run with `npm run test:shape`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyShape, describeShape, SHAPE_GAP_MS, shapeEvidence } from "../src/shape.ts";

const chunksEvery = (n: number, gap: number) => Array.from({ length: n }, (_, i) => ({ at: 1000 + i * gap }));

test("SHAPE_GAP_MS is 24, between the measured 15 ms (throttled JSON) and 31 ms (30 ms-per-token stream)", () => {
  assert.equal(SHAPE_GAP_MS, 24);
});

test("evidence: data events, first → last, longest pause, content-type", () => {
  assert.deepEqual(shapeEvidence([{ at: 10 }, { at: 40 }, { at: 45 }], "text/event-stream"), { events: 3, spreadMs: 35, longestGapMs: 30, contentType: "text/event-stream" });
  assert.deepEqual(shapeEvidence([{ at: 10 }], "application/json"), { events: 1, spreadMs: 0, longestGapMs: 0, contentType: "application/json" });
});

test("classify: a pause ≥ SHAPE_GAP_MS is a stream; one data event is all at once; many with no such pause is inconclusive", () => {
  assert.equal(classifyShape(shapeEvidence(chunksEvery(30, 31), "text/event-stream")), "stream");
  assert.equal(classifyShape(shapeEvidence(chunksEvery(30, 31), "text/plain")), "stream", "timing decides, not the content-type");
  assert.equal(classifyShape(shapeEvidence(chunksEvery(2, SHAPE_GAP_MS), null)), "stream");
  assert.equal(classifyShape(shapeEvidence(chunksEvery(1, 0), "application/json")), "all-at-once");
  assert.equal(classifyShape(shapeEvidence(chunksEvery(1, 0), "text/event-stream")), "all-at-once");
  assert.equal(classifyShape(shapeEvidence(chunksEvery(400, 7.5), "application/json")), "inconclusive", "the throttled 600 KB JSON");
  assert.equal(classifyShape(shapeEvidence(chunksEvery(30, 2), "text/event-stream")), "inconclusive", "a 2 ms-per-token stream");
  assert.equal(classifyShape(shapeEvidence([], "text/event-stream")), "inconclusive", "no body bytes");
});

test("one run: the text and its evidence", () => {
  const one = (chunks: { at: number }[], type: string | null) => describeShape([{ run: 1, evidence: shapeEvidence(chunks, type) }], undefined).arrives;
  assert.equal(one(chunksEvery(14, 246), "text/event-stream"), "stream (14 data events over 3.2 s, longest pause 246 ms, text/event-stream)");
  assert.equal(one(chunksEvery(30, 31), "text/plain"), "stream (30 data events over 899 ms, longest pause 31 ms, text/plain)");
  assert.equal(one(chunksEvery(1, 0), "application/json"), "all at once (1 data event, application/json)");
  assert.equal(one(chunksEvery(1, 0), "text/event-stream"), "all at once (1 data event, though text/event-stream)");
  assert.equal(one(chunksEvery(1, 0), null), "all at once (1 data event, no content-type)");
  assert.equal(
    one(chunksEvery(400, 7.5), "application/json"),
    "Inconclusive — 400 data events over 3.0 s with no pause over 8 ms: a fast stream or a large reply on a slow link look the same here (application/json)",
  );
  assert.equal(one([], "text/event-stream"), "Inconclusive — no body bytes seen for the AI request (text/event-stream)");
});

test("several runs: medians, and how many runs; runs that disagree are inconclusive", () => {
  const ev = (n: number, gap: number, type = "text/event-stream") => shapeEvidence(chunksEvery(n, gap), type);
  assert.equal(
    describeShape([{ run: 1, evidence: ev(10, 100) }, { run: 2, evidence: ev(12, 120) }, { run: 3, evidence: ev(14, 140) }], undefined).arrives,
    "stream (median 12 data events over 1.3 s, longest pause 120 ms, text/event-stream; 3 runs)",
  );
  assert.equal(
    describeShape([{ run: 1, evidence: ev(1, 0, "application/json") }, { run: 2, evidence: ev(1, 0, "application/json") }], undefined).arrives,
    "all at once (1 data event, application/json; 2 runs)",
  );
  assert.equal(
    describeShape([{ run: 1, evidence: ev(10, 100) }, { run: 2, evidence: ev(1, 0) }, { run: 3, evidence: ev(10, 100) }], undefined).arrives,
    "Inconclusive — runs disagree (run 1: stream, run 2: all at once, run 3: stream)",
  );
  assert.equal(
    describeShape([{ run: 1, evidence: ev(10, 100, "text/plain") }, { run: 2, evidence: ev(10, 100) }], undefined).arrives,
    "stream (median 10 data events over 900 ms, longest pause 100 ms, text/plain / text/event-stream; 2 runs)",
  );
  assert.equal(describeShape([{ run: 1, evidence: null }], undefined).arrives, "Inconclusive — no run's AI request was seen on the network");
  assert.equal(describeShape([], undefined).arrives, "Inconclusive — no run's AI request was seen on the network");
});

test("--shape: the user's value, set by user, with what was detected", () => {
  const runs = [{ run: 1, evidence: shapeEvidence(chunksEvery(14, 246), "text/event-stream") }];
  const set = describeShape(runs, "all-at-once");
  assert.equal(set.arrives, "all at once — set by user (detected: stream, 14 data events over 3.2 s, longest pause 246 ms, text/event-stream)");
  assert.equal(set.setByUser, true);
  assert.equal(describeShape(runs, undefined).setByUser, false);
  assert.equal(
    describeShape([{ run: 1, evidence: shapeEvidence(chunksEvery(1, 0), "application/json") }], "stream").arrives,
    "stream — set by user (detected: all at once, 1 data event, application/json)",
  );
  assert.equal(
    describeShape([{ run: 1, evidence: shapeEvidence(chunksEvery(400, 7.5), "application/json") }], "stream").arrives,
    "stream — set by user (detected: inconclusive — 400 data events over 3.0 s with no pause over 8 ms: a fast stream or a large reply on a slow link look the same here (application/json))",
  );
});

test("the footnote names the provisional constant and where its number came from", () => {
  const { footnote } = describeShape([], undefined);
  assert.equal(
    footnote,
    `Provisional: "stream" means at least one pause of ${SHAPE_GAP_MS} ms or more between the AI response's data events (Chrome's Network.dataReceived). ${SHAPE_GAP_MS} ms comes from local fixtures only (a 30 ms-per-token stream paused 31–34 ms; a 600 KB reply on a throttled 1.6 Mbps link, at most 15 ms) and will be recalibrated on real apps.`,
  );
});
