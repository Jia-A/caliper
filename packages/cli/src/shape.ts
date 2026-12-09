// Fingerprint, first axis: does the AI answer arrive as a stream or all at once? Decided from the
// AI response's data events as Chrome's network stack saw them (CDP Network.dataReceived), shown
// with that evidence. The content-type is shown, never the decider: an SSE reply sent in one write
// arrives all at once.
//
// Measured before the rule (local fixtures, 3 runs each): a 30 ms-per-token SSE or text stream
// came in 30 data events with pauses of 31–34 ms; a 2 ms-per-token SSE, 30 events with pauses of
// 2–3 ms; a JSON reply or an SSE reply sent in one write, 1 event; a 600 KB JSON reply sent in one
// write on a throttled 1.6 Mbps link, 400 events over 3 s with pauses of at most 15 ms. So many
// data events alone don't make a stream, and a fast stream and a large reply on a slow link can't
// be told apart by timing: that's "inconclusive", never a guess.

// PROVISIONAL: a pause of at least this long between data events makes a stream. Set between the
// 15 ms (throttled JSON) and 31 ms (30 ms-per-token stream) measured on local fixtures only; to be
// recalibrated on real apps.
export const SHAPE_GAP_MS = 24;

export type ShapeEvidence = { events: number; spreadMs: number; longestGapMs: number; contentType: string | null };
export type Shape = "stream" | "all-at-once" | "inconclusive";
export type ShapeOverride = "stream" | "all-at-once";
export const SHAPE_VALUES: readonly ShapeOverride[] = ["stream", "all-at-once"];

export interface FingerprintReport {
  arrives: string; // "stream (14 data events over 3.2 s, …)", or why it's inconclusive
  setByUser: boolean; // --shape
  footnote: string;
}

export function shapeEvidence(chunks: readonly { at: number }[], contentType: string | null): ShapeEvidence {
  let longestGapMs = 0;
  for (let i = 1; i < chunks.length; i++) longestGapMs = Math.max(longestGapMs, chunks[i]!.at - chunks[i - 1]!.at);
  return {
    events: chunks.length,
    spreadMs: chunks.length ? chunks.at(-1)!.at - chunks[0]!.at : 0,
    longestGapMs,
    contentType,
  };
}

export function classifyShape(e: ShapeEvidence): Shape {
  if (e.events === 1) return "all-at-once";
  if (e.events >= 2 && e.longestGapMs >= SHAPE_GAP_MS) return "stream";
  return "inconclusive";
}

const LABEL: Record<Shape, string> = { stream: "stream", "all-at-once": "all at once", inconclusive: "inconclusive" };
const FOOTNOTE = `Provisional: "stream" means at least one pause of ${SHAPE_GAP_MS} ms or more between the AI response's data events (Chrome's Network.dataReceived). ${SHAPE_GAP_MS} ms comes from local fixtures only (a 30 ms-per-token stream paused 31–34 ms; a 600 KB reply on a throttled 1.6 Mbps link, at most 15 ms) and will be recalibrated on real apps.`;

const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// What was detected over the runs whose AI request was seen: its shape, and the evidence in words
// (without the label).
function detect(runs: readonly { run: number; evidence: ShapeEvidence | null }[]): { shape: Shape; detail: string } {
  const seen = runs.filter((r): r is { run: number; evidence: ShapeEvidence } => r.evidence !== null);
  if (!seen.length) return { shape: "inconclusive", detail: "no run's AI request was seen on the network" };
  const shapes = seen.map((r) => classifyShape(r.evidence));
  if (new Set(shapes).size > 1) {
    return { shape: "inconclusive", detail: `runs disagree (${seen.map((r, i) => `run ${r.run}: ${LABEL[shapes[i]!]}`).join(", ")})` };
  }
  const shape = shapes[0]!;
  const many = seen.length > 1;
  const types = [...new Set(seen.map((r) => r.evidence.contentType ?? "no content-type"))].join(" / ");
  const tail = many ? `; ${seen.length} runs` : "";
  const events = median(seen.map((r) => r.evidence.events));
  const count = `${many ? "median " : ""}${Math.round(events)} data event${events === 1 ? "" : "s"}`;
  const spread = duration(median(seen.map((r) => r.evidence.spreadMs)));
  const longest = Math.round(median(seen.map((r) => r.evidence.longestGapMs)));
  if (shape === "stream") return { shape, detail: `${count} over ${spread}, longest pause ${longest} ms, ${types}${tail}` };
  if (shape === "all-at-once") {
    // An event-stream content-type promises a stream; say so when it arrived in one piece.
    const type = seen.every((r) => r.evidence.contentType?.includes("text/event-stream")) ? "though text/event-stream" : types;
    return { shape, detail: `1 data event, ${type}${tail}` };
  }
  if (events === 0) return { shape, detail: `no body bytes seen for the AI request (${types}${tail})` };
  return {
    shape,
    detail: `${count} over ${spread} with no pause over ${longest} ms: a fast stream or a large reply on a slow link look the same here (${types}${tail})`,
  };
}

export function describeShape(runs: readonly { run: number; evidence: ShapeEvidence | null }[], override: ShapeOverride | undefined): FingerprintReport {
  const { shape, detail } = detect(runs);
  const detected = shape === "inconclusive" ? `Inconclusive — ${detail}` : `${LABEL[shape]} (${detail})`;
  if (!override) return { arrives: detected, setByUser: false, footnote: FOOTNOTE };
  const what = shape === "inconclusive" ? `inconclusive — ${detail}` : `${LABEL[shape]}, ${detail}`;
  return { arrives: `${LABEL[override]} — set by user (detected: ${what})`, setByUser: true, footnote: FOOTNOTE };
}
