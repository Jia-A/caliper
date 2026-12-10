// Pre-Flight Time: from the user's click (or send) to the moment the AI call starts. It's the
// browser's part (click → request sent) plus the server's part (request arrived → the first AI
// call's start), both measured; the network between them can't be split, so it's shown beside it,
// never added in. What filled the server's part: each call (autoMarks) and manual mark span that
// started before the AI call, ranked; calls can overlap, so the time covered is their union, never
// their sum, and the time with no outgoing call is shown apart as the server's own work.
// Not the CORS preflight (the browser's OPTIONS request), which is part of the browser's part.

import type { CheckStatus } from "./types.js";
// The reason when a server record has no AI call (Pre-Flight and Ghost Tokens say the same): a
// fetch() to an AI host (autoMarks), a platform binding's run() (aiBindings), or the app's own
// label (run.aiCall()).
const NO_AI_CALL = "no AI call in the server record (needs autoMarks: true with the model's host as an AI host, aiBindings for a platform binding such as Workers AI's env.AI, or run.aiCall()).";

// PROVISIONAL, not yet calibrated on real apps.
export const PREFLIGHT_GOOD_MS = 300;
export const PREFLIGHT_POOR_MS = 1000;
export const MDN_PROMISE_ALL = "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all";
const MAX_SEARCHED = 3;

// "Looks like" lists, matched against WHOLE path segments, host labels and mark-name words only,
// never substrings: /api/messages is not "me", and "dashboard" is not "db".
const AUTH_SEGMENTS = ["auth", "session", "sessions", "token", "tokens", "verify", "oauth", "oauth2", "me", "login", "userinfo", "whoami", "jwks"];
const AUTH_HOST_LABELS = ["auth", "auth0", "clerk", "login", "oauth", "accounts"];
const DB_HOST_SUFFIXES = ["upstash.io", "supabase.co", "neon.tech", "psdb.cloud", "turso.io", "firestore.googleapis.com", "accelerate.prisma-data.net"];
const DB_MARK_WORDS = ["db", "database", "sql", "query", "postgres", "pg", "prisma", "mysql", "redis", "mongo", "supabase"];

export interface PfCall {
  n?: number;
  method: string;
  host: string;
  path: string;
  ai: boolean;
  start: number;
  headers?: number;
  status?: number;
  errorAt?: number;
  label?: string; // a binding's or aiCall's entry
}

export interface PreflightVisit {
  visit: number;
  browser: { clickToSentMs: number | null; sentToFirstByteMs: number | null; timeToFirstWordMs: number | null };
  server: { calls: PfCall[]; marks: Map<string, number> };
}

export type PreflightInput =
  | { kind: "visits"; visits: PreflightVisit[] }
  | { kind: "browser-only"; clickToSentMs: number | null; sentToFirstByteMs: number | null } // no --server-timings
  | { kind: "unavailable"; why: string }; // --server-timings, but no visit succeeded

export type Score = "good" | "needs work" | "poor" | "N/A";
export interface PfLine {
  text: string;
  label: "measured" | "calculated" | null;
}
export interface PreflightItem {
  label: string;
  kind: "call" | "mark";
  ms: number; // median over the visits it was in
  share: number | null; // of the median time to first word, 2 decimals
  visits: number;
  pointers: string[];
}
export interface PreflightReport {
  status: CheckStatus;
  score: Score;
  verdict: string;
  preflightMs: number | null;
  coveredMs: number | null;
  idleMs: number | null;
  lines: PfLine[];
  items: PreflightItem[];
  timeline: { visit: number; aiStart: number; bars: { label: string; from: number; to: number }[] } | null;
  thingsToCheck: string[];
  fix: string | null;
  readMore: string[];
  retest: string;
  footnotes: string[];
}

type Finder = (call: { host: string; path: string }) => { file: string; line: number }[];

interface Entry {
  key: string;
  label: string;
  kind: "call" | "mark";
  ms: number;
  from: number;
  to: number; // clipped to the AI call's start
  call?: PfCall;
  markName?: string;
}
interface Visit {
  visit: number;
  aiStart: number;
  browserMs: number | null;
  preflightMs: number | null;
  networkMs: number | null;
  ttfwMs: number | null;
  entries: Entry[]; // calls and mark spans that started before the AI call
  calls: Entry[];
  coveredMs: number;
  overlap: boolean;
}

const NO_TIMINGS = "when the AI call starts can't be seen without caliper-timings (--server-timings)";
const label = (c: PfCall) => c.label ?? `${c.method} ${c.host}${c.path}`;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round = (v: number) => Math.round(v);

function analyze(v: PreflightVisit): Visit | string {
  const ai = v.server.calls.filter((c) => c.ai).sort((a, b) => a.start - b.start)[0];
  if (!ai) return NO_AI_CALL;
  const aiStart = ai.start;
  const seen = new Map<string, number>();
  const keyOf = (l: string) => {
    const k = (seen.get(l) ?? 0) + 1;
    seen.set(l, k);
    return `${l}#${k}`;
  };
  const calls: Entry[] = v.server.calls
    .filter((c) => c !== ai && !c.ai && c.start < aiStart)
    .sort((a, b) => a.start - b.start)
    .map((c) => {
      const end = c.headers ?? c.errorAt ?? aiStart;
      return { key: keyOf(label(c)), label: label(c), kind: "call", ms: end - c.start, from: c.start, to: Math.min(end, aiStart), call: c };
    });
  const marks: Entry[] = [];
  for (const [name, start] of v.server.marks) {
    const span = /^(.+)Start$/.exec(name)?.[1];
    if (!span || /^call\d+(Body)?$/.test(span)) continue; // autoMarks' own spans are the calls above
    const end = v.server.marks.get(`${span}End`);
    if (end === undefined || end < start || start >= aiStart) continue;
    const l = `your mark: ${span}`;
    marks.push({ key: keyOf(l), label: l, kind: "mark", ms: end - start, from: start, to: Math.min(end, aiStart), markName: span });
  }
  // The union of the calls' intervals, clipped to the AI call's start: overlap is counted once.
  let covered = 0;
  let reach = -Infinity;
  for (const c of [...calls].sort((a, b) => a.from - b.from)) {
    const from = Math.max(c.from, reach);
    if (c.to > from) covered += c.to - from;
    reach = Math.max(reach, c.to);
  }
  const sum = calls.reduce((s, c) => s + Math.max(0, c.to - c.from), 0);
  const firstChunk = v.server.marks.get("firstChunk");
  const b = v.browser;
  return {
    visit: v.visit,
    aiStart,
    browserMs: b.clickToSentMs,
    preflightMs: b.clickToSentMs === null ? null : b.clickToSentMs + aiStart,
    networkMs: b.sentToFirstByteMs !== null && firstChunk !== undefined ? Math.max(0, b.sentToFirstByteMs - firstChunk) : null,
    ttfwMs: b.timeToFirstWordMs,
    entries: [...calls, ...marks],
    calls,
    coveredMs: covered,
    overlap: sum > covered,
  };
}

function segmentWord(c: PfCall): string | null {
  const seg = c.path.split("/").map((s) => s.toLowerCase()).find((s) => AUTH_SEGMENTS.includes(s));
  if (seg) return `path segment "${seg}"`;
  const host = c.host.replace(/:\d+$/, "").toLowerCase();
  if (host.split(".").some((l) => AUTH_HOST_LABELS.includes(l))) return `host "${host}"`;
  return null;
}
const dbHost = (c: PfCall) => {
  const host = c.host.replace(/:\d+$/, "").toLowerCase();
  return DB_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`)) ? host : null;
};
const markWords = (name: string) => name.split(/(?=[A-Z])|[_-]/).map((w) => w.toLowerCase()).filter(Boolean);

export function describePreflight(input: PreflightInput, find: Finder, retest: string): PreflightReport {
  const base = (score: Score, verdict: string, lines: PfLine[] = []): PreflightReport => ({
    status: score === "N/A" ? "unknown" : score === "good" ? "pass" : score === "poor" ? "fail" : "warn",
    score,
    verdict,
    preflightMs: null,
    coveredMs: null,
    idleMs: null,
    lines,
    items: [],
    timeline: null,
    thingsToCheck: [],
    fix: null,
    readMore: [],
    retest,
    footnotes: FOOTNOTES,
  });
  if (input.kind === "browser-only") {
    const lines: PfLine[] = [
      ...(input.clickToSentMs !== null ? [{ text: `browser: click → request sent: ${round(input.clickToSentMs)} ms`, label: "measured" as const }] : []),
      ...(input.sentToFirstByteMs !== null ? [{ text: `browser: request sent → first byte: ${round(input.sentToFirstByteMs)} ms`, label: "measured" as const }] : []),
    ];
    return base("N/A", `N/A — ${NO_TIMINGS}`, lines);
  }
  if (input.kind === "unavailable") return base("N/A", `N/A — ${input.why}`);

  const analyzed = input.visits.map(analyze);
  const visits = analyzed.filter((v): v is Visit => typeof v !== "string");
  if (!visits.length) return base("N/A", `N/A — ${analyzed.find((v): v is string => typeof v === "string") ?? NO_AI_CALL}`);
  const withPf = visits.filter((v) => v.preflightMs !== null);
  if (!withPf.length) return base("N/A", "N/A — the browser's part (click → request sent) wasn't measured in any marked visit");

  const pf = median(withPf.map((v) => v.preflightMs!));
  // The median visit draws the timeline and the gaps: the first visit whose Pre-Flight Time is the
  // median one (the lower middle with an even count).
  const sorted = [...withPf].sort((a, b) => a.preflightMs! - b.preflightMs!);
  const middle = sorted[(sorted.length - 1) >> 1]!.preflightMs;
  const mid = withPf.find((v) => v.preflightMs === middle)!;
  const ttfws = visits.flatMap((v) => (v.ttfwMs === null ? [] : [v.ttfwMs]));
  const ttfw = ttfws.length ? median(ttfws) : null;
  const nets = visits.flatMap((v) => (v.networkMs === null ? [] : [v.networkMs]));
  const many = withPf.length > 1;
  const pct = ttfw ? `, ${round((pf / ttfw) * 100)}% of the time to first word (${round(ttfw)} ms)` : "";
  const serverMs = median(withPf.map((v) => v.aiStart));
  const idle = mid.aiStart - mid.coveredMs;

  const lines: PfLine[] = [
    { text: `browser: click → AI request sent: ${round(median(withPf.map((v) => v.browserMs!)))} ms`, label: "measured" },
    { text: `server: request arrived → AI call started: ${round(serverMs)} ms`, label: "measured" },
    { text: `Pre-Flight Time: ${round(pf)} ms (browser + server)${pct}${many ? `; median of ${withPf.length} marked visits` : ""}`, label: "calculated" },
    ...(nets.length ? [{ text: `plus up to ${round(median(nets))} ms on the network (both ways, not split)`, label: "calculated" as const }] : []),
    { text: `time with some outgoing call: ${round(mid.coveredMs)} ms of ${round(mid.aiStart)} ms${mid.overlap ? " (calls overlap: not added up)" : ""}`, label: "calculated" },
    { text: `time with no outgoing call: ${round(idle)} ms — the server's own work (code, database clients that don't use fetch, reading responses)`, label: "calculated" },
    ...(many ? [{ text: `${mid.calls.length ? "the timeline and the gaps are" : "the gaps are"} marked visit ${mid.visit}'s (the median Pre-Flight Time)`, label: null }] : []),
  ];

  // Items: per key, the median over the visits it was in; slowest first.
  const byKey = new Map<string, { entry: Entry; ms: number[] }>();
  for (const v of visits) for (const e of v.entries) {
    const g = byKey.get(e.key) ?? { entry: e, ms: [] };
    g.ms.push(e.ms);
    byKey.set(e.key, g);
  }
  const ranked = [...byKey.values()]
    .map((g) => ({ entry: g.entry, ms: round(median(g.ms)), visits: g.ms.length }))
    .sort((a, b) => b.ms - a.ms || a.entry.label.localeCompare(b.entry.label));
  let searched = 0;
  const items: PreflightItem[] = ranked.map(({ entry, ms, visits: n }) => {
    let pointers: string[] = [];
    if (entry.kind === "call" && searched < MAX_SEARCHED) {
      searched++;
      const found = find({ host: entry.call!.host, path: entry.call!.path });
      pointers = found.length
        ? found.map((m) => `likely made here (text search): ${m.file}:${m.line}`)
        : ["no match in the code searched (the URL may come from an env var or an SDK)"];
    }
    return { label: entry.label, kind: entry.kind, ms, share: ttfw ? Math.round((ms / ttfw) * 100) / 100 : null, visits: n, pointers };
  });

  // Things to check, from the evidence only, in this order; the fix follows the first.
  const things: string[] = [];
  const fixes: string[] = [];
  const links: string[] = [];
  const chain: Entry[] = [];
  const flush = () => {
    if (chain.length >= 2) {
      things.push(`${chain.map((c) => c.label).join(" then ")} ran one after another: if they don't depend on each other, they could run in parallel (Promise.all).`);
      fixes.push("Fix: start independent calls together (Promise.all) instead of one after another.");
      if (!links.includes(MDN_PROMISE_ALL)) links.push(MDN_PROMISE_ALL);
    }
    chain.length = 0;
  };
  for (const c of mid.calls) {
    const prev = chain.at(-1);
    if (prev && c.from >= prev.to) chain.push(c);
    else {
      flush();
      chain.push(c);
    }
  }
  flush();
  const inVisits = (key: string) => visits.filter((v) => v.entries.some((e) => e.key === key)).length;
  const where = (key: string) => {
    const k = inVisits(key);
    return visits.length === 1 ? "in the marked visit" : k === visits.length ? `in every marked visit (${k} of ${visits.length})` : `in ${k} of ${visits.length} marked visits`;
  };
  for (const c of mid.calls) {
    const why = segmentWord(c.call!);
    if (!why) continue;
    things.push(`${c.label} looks like an auth/session check (${why}) and ran before the AI call ${where(c.key)}: could its result be cached for the conversation?`);
    fixes.push("Fix: cache the auth/session check's result for the conversation, or run it alongside the other calls.");
  }
  for (const e of mid.entries) {
    const host = e.kind === "call" ? dbHost(e.call!) : null;
    const word = e.kind === "mark" && markWords(e.markName!).some((w) => DB_MARK_WORDS.includes(w));
    if (!host && !word) continue;
    const what = host ? `${e.label} looks like a database call (host ${host})` : `your mark "${e.markName}" looks like a database call`;
    things.push(`${what} before the AI call (${round(e.ms)} ms): does the model need its result first?`);
    fixes.push("Fix: if the model doesn't need its result, start the AI call without waiting for it (or run them together).");
  }
  if (idle > mid.aiStart / 2) {
    things.push(`Most of the server's part (${round(idle)} ms) had no outgoing call: add run.mark() spans around the work before the model call to see inside it (code, or database clients that don't use fetch).`);
    fixes.push("Fix: mark the work before the model call with run.mark() spans to see what fills it.");
  }

  const score: Score = pf <= PREFLIGHT_GOOD_MS ? "good" : pf > PREFLIGHT_POOR_MS ? "poor" : "needs work";
  const slowest = items[0] ? ` · slowest before the AI call: ${items[0].label} ${items[0].ms} ms` : "";
  return {
    ...base(score, `${score} — Pre-Flight Time ${round(pf)} ms${ttfw ? ` (${round((pf / ttfw) * 100)}% of the time to first word)` : ""}${slowest}`, lines),
    preflightMs: round(pf),
    coveredMs: round(mid.coveredMs),
    idleMs: round(idle),
    items,
    // No calls before the AI call: nothing to draw, so no timeline (and no heading for it).
    timeline: mid.calls.length ? { visit: mid.visit, aiStart: mid.aiStart, bars: mid.calls.map((c) => ({ label: c.label, from: c.from, to: c.to })) } : null,
    thingsToCheck: things,
    fix: fixes[0] ?? null,
    readMore: links,
  };
}

const FOOTNOTES = [
  `Scale (provisional, not yet calibrated on real apps): good = Pre-Flight Time up to ${PREFLIGHT_GOOD_MS} ms; poor = over ${PREFLIGHT_POOR_MS} ms; needs work = in between.`,
  "Pre-Flight Time is the browser's part (click or send → AI request sent) plus the server's part (request arrived → AI call started), both measured. The network between them can't be split, so it's shown beside it, never added in. It's not the CORS preflight.",
  "A plain call's time runs from when it was made to its response headers (its body isn't tracked), so the time with no outgoing call includes reading those bodies.",
  "Code pointers are a plain text search of the local project (--repo), read-only: where a call is likely made, not proof.",
];
