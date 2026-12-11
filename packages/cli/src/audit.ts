import { randomUUID } from "node:crypto";
import { describeShape, shapeEvidence, type FingerprintReport, type ShapeOverride } from "./shape.js";
import { describePreflight, type PreflightInput, type PreflightReport, type PreflightVisit } from "./preflight.js";
import { findInRepo } from "./codesearch.js";
import { setFiles, type FileOptions, type UploadTiming } from "./upload.js";
import { uploadNote } from "./uploadnote.js";
import { describeGhost, GHOST_LEAVE_AFTER_MS, parseGhostRecord, type GhostExperiment, type GhostLine, type GhostReport, type GhostServer, type Prices } from "./ghost.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, Locator, Page, Request, Response } from "playwright";
import { launchChromium } from "./browser.js";
import { browserLeftOpen, STEP_WATCHDOG_MS, StepTimeoutError, watch, watchAfter, type WatchedRun } from "./watchdog.js";
import { combineImageRules, describeRule, imageRule, splitPolicies, type ImageRule } from "./csp.js";
import { ButtonNotFoundError, CliError, FailedRequestError, messageOf, PageLoadError, UnidentifiedRequestError } from "./errors.js";
import { buttonHints, buttonNames, expiredLoginCookies, loadFailureHints, triggerLine } from "./loadhints.js";
import { adviceItems, formatAdvice } from "./advice.js";
import { browserBar, browserHints, coldGaps, coldOpposite, formatHints, serverBar, serverHints, STREAMS_MIN_MS, streamingVerdict, verdictLines, type HintList } from "./hints.js";
import { formatServerBlock, parseServerRecord, plural, serverBlock, UI_STREAM_HEADER, type ServerRecord, type ServerReport } from "./serverblock.js";
import { adviceCount, renderReport, SHARED_PROFILE, type ReportReply } from "./report.js";
import type {
  Breakdown,
  CanaryReport,
  CanaryResult,
  CheckReport,
  CheckStatus,
  ContainerChange,
  CspReport,
  CspResult,
  DoneSummary,
  DoneTiming,
  DoubleReport,
  DoubleResult,
  Measure,
  OutputChange,
  PageTiming,
  RequestSummary,
  RequestTiming,
  ReplyTiming,
  RequestShare,
  ResourceTimingEntry,
  RunResult,
  ScoredRequest,
  Segment,
  StopCheck,
  StopEnd,
  StopReport,
  StopResult,
  Summary,
  SummaryEntry,
  TimedRequest,
} from "./types.js";

// The watcher's result, parked on the audited page's window between two page.evaluate calls.
declare global {
  interface Window {
    __caliperTiming: Promise<PageTiming>;
    __caliperDone: Promise<DoneTiming>;
    __caliperLastChangeAt: number; // the watcher's latest output change; -1 before the first word
    __caliperStopClickAt: Promise<number>;
    __caliperRead: () => string; // the watcher's reader for --output
    __caliperDoubleClickAt: Promise<number>;
    __caliperDoubleChanges: OutputChange[];
    __caliperSentAt: Promise<number>; // chat runs: the send click or Enter keydown
    __caliperChanges: ContainerChange[]; // every output change since the click or send
    __caliperRecording: boolean; // set false by Caliper once it has seen the whole reply
  }
}

// After first paint, wait this long for network events about pre-paint activity to reach us.
const NETWORK_SETTLE_MS = 200;

// Give up waiting for the output to settle this long after the first word.
const DONE_CAP_MS = 60_000;

/** A chat-style trigger: type the prompt into the input, then send it. */
export interface ChatOptions {
  input: string | undefined; // undefined: the page's only text box, found on the first run and kept here
  prompt: string;
}

export interface AuditOptions {
  url: string;
  measure: Measure | undefined; // required without chat (cli.ts)
  output: string;
  steps: Measure[]; // --step (a button name) and --step-selector (one CSS match), in the order given
  runs: number;
  headed: boolean;
  auth?: string; // --auth; undefined: no saved session
  timeout: number;
  settleMs: number;
  request: string | undefined;
  report: string | undefined; // the HTML report's path; undefined with --no-report
  stop: string | undefined;
  double: boolean;
  canary: boolean;
  canaryInput: string | undefined;
  csp: boolean;
  chat: ChatOptions | undefined;
  serverTimings: ServerTimingsOptions | undefined; // --server-timings, with CALIPER_TOKEN
  shape?: ShapeOverride; // --shape: the user's answer shape, shown as set by user
  ghost?: { prices: Prices; retest: string }; // --ghost-tokens, with --price-in / --price-out / --currency
  repo?: string; // --repo: the local project Pre-Flight's code pointers search (default: the current folder)
  retest?: string; // the command as run, for the findings' re-test line
  files?: FileOptions; // --file / --file-input: set on the page before the steps and the click
}

/** --server-timings: the named origin, CALIPER_TOKEN, and --server-runs (1–10, cli.ts). */
export interface ServerTimingsOptions {
  origin: string;
  token: string;
  runs: number;
}

/** A timed run whose page loaded. `run` is its 1-based number; run 1 is the cold run. */
interface LoadedRun {
  run: number;
  result: RunResult;
  parts: Breakdown;
}

interface MeasureOptions {
  url: string;
  measure: Measure | undefined; // required without chat (cli.ts)
  output: string;
  steps: Measure[]; // --step (a button name) and --step-selector (one CSS match), in the order given
  timeout: number;
  settleMs: number;
  request: RequestMatcher | null; // --request, or the request the developer chose when asked
  chat?: ChatOptions;
  beforeTrigger?: () => Promise<void>; // just before the click or send (the marked visit's stamping)
  decide?: (found: Correlation) => Promise<RequestMatcher | null>; // until a run has named a winner
  files?: FileOptions; // --file: set right after the page loads, before the steps
  onUpload?: (upload: UploadTiming) => void; // each upload's measured time, as soon as the page settled
  run?: WatchedRun; // how the watchdog names this run: "run 2", "the Stop run"
}

/** The AI request named by --request, or by the developer's answer when Caliper asked. */
interface RequestMatcher {
  text: string; // as given, e.g. POST /generate
  via: "--request" | "answer";
  test(method: string, url: string): boolean;
}

// "METHOD /path": that method and exactly that path, on any origin, with any query.
const METHOD_PATH = /^([A-Z]+) (\/\S*)$/;

// --request is "METHOD /path" or, as before, a case-insensitive regex on the URL.
function parseRequest(value: string): RequestMatcher {
  const m = value.match(METHOD_PATH);
  if (m) return methodPath(m[1]!, m[2]!, "--request");
  let pattern: RegExp;
  try {
    pattern = new RegExp(value, "i");
  } catch (err) {
    throw new CliError(`--request "${value}" is not "METHOD /path" or a valid regular expression: ${messageOf(err)}`);
  }
  return { text: value, via: "--request", test: (_method, url) => pattern.test(url) };
}

function methodPath(method: string, path: string, via: RequestMatcher["via"]): RequestMatcher {
  return { text: `${method} ${path}`, via, test: (m, url) => m === method && new URL(url).pathname === path };
}

const requestName = (method: string, url: string) => `${method} ${new URL(url).pathname}`;

export async function audit({ url, measure, output, steps, runs, headed, auth, timeout, settleMs, request, report, stop, double, canary, canaryInput, csp, chat, serverTimings, shape, ghost, repo, retest, files }: AuditOptions): Promise<void> {
  // --auth is optional: without it there's no saved session, never an implicit ./auth.json.
  const authPath = auth === undefined ? undefined : resolve(auth);
  if (authPath && !existsSync(authPath)) {
    throw new CliError(
      `No saved session at ${authPath}.\nRun: caliper login <url> --auth ${auth}`
    );
  }

  // Set by the developer's answer when the first run is ambiguous, then used like --request.
  let locked: RequestMatcher | null = request ? parseRequest(request) : null;
  let decided = locked !== null; // a run has named its AI request, or --request did
  const decide = async (found: Correlation): Promise<RequestMatcher | null> => {
    decided = true;
    if (!found.ambiguous) return null;
    locked = await askWhich(found);
    return locked;
  };

  let stopPattern: RegExp | null = null;
  if (stop) {
    try {
      stopPattern = new RegExp(stop, "i");
    } catch (err) {
      throw new CliError(`--stop "${stop}" is not a valid regular expression: ${messageOf(err)}`);
    }
  }

  // The endpoint isn't known until the runs pick it, so this counts triggers, not requests.
  const triggers = triggerLine({ runs, marked: serverTimings?.runs ?? 0, stop: !!stop, double: !!double, canary: !!(canary || canaryInput), walkAway: !!ghost, uploads: !!files });
  if (triggers) console.log(triggers);

  const browser = await launchChromium({ headless: !headed });

  try {
    if (!authPath) console.log("No --auth given: running without a saved session.");
    console.log(SHARED_PROFILE);
    const context = await browser.newContext(authPath ? { storageState: authPath } : {});
    const startedAt = new Date();
    const loaded: LoadedRun[] = [];
    const failed: number[] = []; // run numbers whose page failed to load
    const unidentified: number[] = []; // run numbers whose AI request wasn't identified, or failed
    const requestFailed: number[] = []; // of those, the ones whose AI request failed
    const stalled: Stalled[] = []; // runs whose after-run step hung: stopped by the watchdog, not timed
    const checkCsp = csp || canary || !!canaryInput;
    let cspResult: CspResult | null = null;

    // --file: the note for a page that isn't local, the input named once, and each run's upload.
    const note = files ? uploadNote(url, files) : null;
    if (note) console.log(note);
    let inputSaid: string | null = null;
    let mismatchSaid = false;
    const sayInput = (u: UploadTiming) => {
      if (u.mismatched.length && !mismatchSaid) {
        mismatchSaid = true;
        console.log(`--file: ${u.mismatched.join(", ")} doesn't match the file input's accept="${u.accept}"; the page may reject it.`);
      }
      if (inputSaid !== null || !files) return;
      inputSaid = u.input;
      console.log(`--file: using ${files.input !== undefined ? `--file-input "${files.input}"` : "the page's only file input"}, ${u.input}; each run sets ${files.paths.length > 1 ? `${files.paths.length} files` : "the file"} again, then waits until the page settles`);
    };
    const uploads = new Map<number, number>(); // timed run → its upload's ms
    let runUpload: UploadTiming | null = null;
    const timedUpload = (i: number) => (u: UploadTiming) => {
      sayInput(u);
      uploads.set(i, u.ms);
      runUpload = u;
    };
    // An extra run's upload, said at once: "  Stop run: upload took 512 ms (…)".
    const extraUpload = (label: string) => (files ? { files, onUpload: (u: UploadTiming) => {
      sayInput(u);
      console.log(`  ${label}: upload took ${u.ms} ms (before the click; not part of its timing)`);
    } } : {});

    for (let i = 1; i <= runs; i++) {
      // Fresh page per run so every run starts from the same state.
      const label = { label: runLabel(i), n: i };
      const page = await newPageOrEnd(context, label, `runs before run ${i} are above, with no summary or report.`);
      page.setDefaultTimeout(timeout);
      let measured = false;
      // The main document's response (the last hop of any redirects) carries the CSP headers.
      let documentResponse: Response | null = null;
      page.on("response", (r) => {
        if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) documentResponse = r;
      });
      try {
        let result: RunResult;
        try {
          runUpload = null;
          result = await measureOnce(page, { url, measure, output, steps, timeout, settleMs, request: locked, chat, decide: decided ? undefined : decide, run: label, ...(files && { files, onUpload: timedUpload(i) }) });
        } catch (err) {
          if (err instanceof StepTimeoutError) {
            stalled.push({ run: i, step: err.step });
            console.log(`${runLabel(i)} — watchdog: ${err.step} didn't finish ${err.within}; stopped waiting. Not timed: the run's numbers weren't complete.`);
            continue;
          }
          if (err instanceof UnidentifiedRequestError) {
            unidentified.push(i);
            if (err instanceof FailedRequestError) requestFailed.push(i);
            console.log(`${runLabel(i)} — ${err instanceof FailedRequestError ? "AI request failed, not timed" : "AI request not identified, timing inconclusive"}`);
            for (const line of [err.message, ...err.details]) console.log(`    ${line}`);
            if (checkCsp && !cspResult) cspResult = await cspOrNull(page, documentResponse, label);
            continue;
          }
          if (!(err instanceof PageLoadError)) throw err;
          failed.push(i);
          console.log(`${runLabel(i)} — page failed to load`);
          for (const line of [err.message, ...loadFailureHints(err.message, url, timeout)]) console.log(`    ${line}`);
          continue;
        }
        // CSP comes from the first run that loaded; no extra page load.
        if (checkCsp && !cspResult) cspResult = await cspOrNull(page, documentResponse, label);
        const parts = breakdown(result);
        loaded.push({ run: i, result, parts });
        measured = true;
        console.log(formatRun(i, result.ms));
        if (runUpload) console.log(`    upload took ${(runUpload as UploadTiming).ms} ms (set --file until the page settled; before the click, not part of the time above)`);
        console.log(formatNetwork(parts, result.requests.length));
        console.log(formatDone(result));
        const reply = formatReply(result);
        if (reply) console.log(reply);
      } finally {
        await watchAfter("page.close", label, () => page.close(),
          measured ? "The run's numbers above were measured before this step and are kept." : "Nothing more was being measured for this run.");
      }
    }

    if (loaded.length === 0 && unidentified.length === 0 && stalled.length === 0) {
      console.log("Inconclusive — page failed to load");
      if (report) console.log("no report written: every run failed to load");
      return;
    }

    // With no run measured there's no number to summarize, but the checks still run.
    const summary = loaded.length ? summarize(loaded, failed, unidentified, requestFailed, stalled) : null;
    console.log(summary ? formatSummary(summary) : noTiming(unidentified, requestFailed, stalled));
    const uploadLine = formatUploads(uploads);
    if (uploadLine) console.log(uploadLine);
    const doneSummary = summarizeDone(
      loaded.filter((r) => r.run > 1).map((r) => r.result),
      unidentified.filter((n) => n > 1).length,
      requestFailed.filter((n) => n > 1).length
    );
    const streamingReport = describeStreaming(doneSummary);
    console.log(formatDoneSummary(doneSummary, streamingReport));
    // Medians of the warm runs that were measured, like the summary; none with no run measured.
    const browserList: HintList | null = loaded.length
      ? browserHints(loaded.filter((r) => r.run > 1).map(({ result, parts }) => ({ total: result.ms, segments: parts.segments })), runs)
      : null;
    if (browserList) console.log(formatHints(browserList));

    let serverReport: ServerReport | null = null;
    if (serverTimings) {
      // Its own fresh page, after the timed runs, which are never stamped.
      const options = { url, measure, output, steps, timeout, settleMs, request: locked, chat, run: MARKED_RUN, ...extraUpload("marked visit") };
      serverReport = await markedVisits(context, options, serverTimings, loaded, failed, unidentified, requestFailed);
    }
    // From the server block only: never compared with the browser list.
    const serverList: HintList | null = serverReport?.block ? serverHints(serverReport.block) : null;
    if (serverList) console.log(formatHints(serverList));

    // Pre-Flight Time: from the marked visits (browser and server part of the same request), or
    // the browser's part only (N/A) without --server-timings.
    const preflightInput: PreflightInput = !serverTimings
      ? browserOnlyPreflight(loaded)
      : serverReport?.visits.length ? { kind: "visits", visits: serverReport.visits }
      : { kind: "unavailable", why: serverReport?.lines.at(-1)?.replace(/^Server timings \? — /, "") ?? "no marked visit succeeded" };
    const preflight = describePreflight(preflightInput, (c) => findInRepo(repo ?? process.cwd(), c), retest ?? "");
    console.log(formatPreflight(preflight));

    // --ghost-tokens: the Stop run (shared with the stop check) and a walk-away run are stamped
    // like marked visits when --server-timings can, so the server's record says what the model call
    // did after the client left. Otherwise why not, in words, for the report.
    const ghostStamp: GhostStamp | string | null = ghost && serverTimings ? ghostStampFor(serverTimings, loaded, unidentified) : null;
    const ghostRuns: GhostExperiment[] = [];

    let stopReport: StopReport | null = null;
    if (stopPattern) {
      // Its own fresh page, after the timed runs, so clicking Stop doesn't skew their numbers.
      const page = await newPageOrEnd(context, STOP_RUN, EXTRA_END);
      page.setDefaultTimeout(timeout);
      const stamp = ghostStamp && typeof ghostStamp !== "string" ? stampRequests(page, ghostStamp) : null;
      let stopClickedAt: number | null = null;
      try {
        const result = await stopOnce(page, { url, measure, output, steps, timeout, settleMs, request: locked, chat, run: STOP_RUN, ...(stamp && { beforeTrigger: stamp.beforeTrigger }), ...extraUpload("Stop run") }, stopPattern, () => (stopClickedAt = Date.now()));
        stopReport = describeStop(result);
        console.log(formatChecks("stop check", stopReport));
        if (ghost) ghostRuns.push(await ghostStop(result, stopReport, ghostStamp, stamp, stopClickedAt, timeout));
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await watchAfter("page.close", STOP_RUN, () => page.close(), KEPT);
      }
    } else if (ghost) {
      ghostRuns.push({ kind: "stop", skipped: "needs --stop <button text>", server: null });
    }
    let ghostReport: GhostReport | null = null;
    if (ghost) {
      const page = await newPageOrEnd(context, LEAVE_RUN, EXTRA_END);
      page.setDefaultTimeout(timeout);
      const stamp = ghostStamp && typeof ghostStamp !== "string" ? stampRequests(page, ghostStamp) : null;
      try {
        const left = await leaveOnce(page, { url, measure, output, steps, timeout, settleMs, request: locked, chat, run: LEAVE_RUN, ...(stamp && { beforeTrigger: stamp.beforeTrigger }), ...extraUpload("walk-away run") });
        ghostRuns.push(
          !left.left ? { kind: "leave", skipped: left.why, server: null }
          : { kind: "leave", browser: { kind: "leave" }, server: await ghostServer(ghostStamp, stamp, left.leftAt, timeout) }
        );
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await watchAfter("page.close", LEAVE_RUN, () => page.close(), KEPT);
      }
      ghostReport = describeGhost(ghostRuns, ghost.prices, ghost.retest);
      console.log(formatGhost(ghostReport));
    }

    let doubleReport: DoubleReport | null = null;
    if (double) {
      // Like the Stop check: its own fresh page, after the timed runs.
      const page = await newPageOrEnd(context, DOUBLE_RUN, EXTRA_END);
      page.setDefaultTimeout(timeout);
      try {
        doubleReport = describeDouble(
          await doubleOnce(page, { url, measure, output, steps, timeout, settleMs, request: locked, run: DOUBLE_RUN, ...extraUpload("double-send run") })
        );
        console.log(formatChecks("double-send check", doubleReport));
      } finally {
        await watchAfter("page.close", DOUBLE_RUN, () => page.close(), KEPT);
      }
    }

    let canaryResult: CanaryResult | null = null;
    let canaryReport: CanaryReport | null = null;
    if (canary || canaryInput) {
      if (!canaryInput) {
        console.log("canary: paste this into the content the AI reads (e.g. a test post), then rerun:");
        console.log(`    ${CANARY_LINE}`);
      }
      // Like the Stop check: its own fresh page, after the timed runs.
      const page = await newPageOrEnd(context, CANARY_RUN, EXTRA_END);
      page.setDefaultTimeout(timeout);
      try {
        canaryResult = await canaryOnce(page, { url, measure, output, steps, timeout, settleMs, request: locked, run: CANARY_RUN, ...extraUpload("canary run") }, canaryInput);
        canaryReport = describeCanary(canaryResult);
        console.log(formatChecks("canary check", canaryReport));
      } finally {
        await watchAfter("page.close", CANARY_RUN, () => page.close(), KEPT);
      }
    }

    // After the canary check, so the CSP verdict can be read against what the canary saw.
    const cspReport: CspReport | null = cspResult && describeCsp(cspResult, canaryResult);
    if (cspReport) console.log(formatChecks("csp check", cspReport));

    const entries: SummaryEntry[] = [
      { name: "streaming", report: streamingReport },
      ...(stopReport ? [{ name: "stop", report: stopReport }] : []),
      ...(doubleReport ? [{ name: "double-send", report: doubleReport }] : []),
      ...(canaryReport ? [{
        name: "canary",
        report: canaryReport,
        // Shown as text and no enforced CSP (none, or Report-Only only): nothing else would stop a rendered image.
        suffix:
          canaryReport.status === "warn" && cspResult?.headersRead && cspResult.enforced.length === 0 ? " (no CSP backup)" : undefined,
      }] : []),
      ...(cspReport ? [{ name: "csp", report: cspReport }] : []),
      { name: "pre-flight", report: { status: preflight.status, verdict: preflight.verdict, checks: [], notes: [] } },
      ...(ghostReport ? [{ name: "ghost tokens", report: { status: ghostReport.status, verdict: ghostReport.verdict, checks: [], notes: [] } }] : []),
    ];
    // Advice: only from numbers this run measured; the streaming span as the verdict above uses it.
    const settled = doneSummary.warm - doneSummary.unsettled;
    const advice = adviceItems({
      streaming: doneSummary.span !== null && settled > 0 ? { span: doneSummary.span, settled } : null,
      firstWord: summary && summary.median !== null ? { median: summary.median, warm: summary.warm } : null,
      prompt: serverReport?.block?.prompt ?? null,
      // The first run against the warm runs, as the summary line and the browser hints use them.
      cold: (() => {
        const first = loaded.find((r) => r.run === 1);
        const warmRuns = loaded.filter((r) => r.run > 1);
        if (!first || !summary || summary.cold === null || summary.median === null || !warmRuns.length) return null;
        return { total: summary.cold, warmMedian: summary.median, warm: summary.warm, gaps: coldGaps(first.parts, warmRuns.map((r) => r.parts)), opposite: coldOpposite(first.parts, warmRuns.map((r) => r.parts)) };
      })(),
    });
    console.log(formatSummaryBlock(entries));
    // A description, not a check: after the checks, before the verdict.
    const fingerprint = describeShape(loaded.map(({ run, result }) => ({ run, evidence: result.shape })), shape);
    console.log(formatFingerprint(fingerprint));
    // The verdict, under the summary: the same lines as the report's top.
    const verdict = verdictLines({
      median: summary?.median ?? null,
      warm: summary?.warm ?? 0,
      runs,
      browser: browserList,
      server: serverTimings ? { list: serverList } : null,
    });
    // Then the advice, right after the verdict, which ends with how many things it lists.
    console.log(["verdict", ...verdict.map((l) => `    ${l}`), ...(advice.length ? [`    ${adviceCount(advice.length)}`] : [])].join("\n"));
    console.log(formatAdvice(advice));

    if (report) {
      const reportPath = resolve(report);
      const html = renderReport({
        url,
        measure,
        // No --input: the text box the first run picked (none if no run got that far).
        chat: chat ? { input: chat.input ?? "(no text box picked: no run got that far)", prompt: chat.prompt } : null,
        output,
        steps: steps.map((s) => ("name" in s ? s.name : `${s.selector} (selector)`)),
        startedAt,
        summary,
        runs: loaded.map(({ run, result, parts }) => ({ run, total: result.ms, ...parts, reply: reportReply(result) })),
        failed,
        unidentified,
        requestFailed,
        stalled,
        stop: stopReport && { pattern: stop!, ...stopReport },
        double: doubleReport,
        canary: canaryReport && { input: canaryInput, ...canaryReport },
        csp: cspReport,
        checks: entries,
        server: serverReport,
        hints: { browser: browserList, server: serverList },
        verdict,
        bars: {
          browser: browserBar(loaded.filter((r) => r.run > 1).map(({ run, result, parts }) => ({ run, total: result.ms, segments: parts.segments }))),
          server: serverReport?.block ? serverBar(serverReport.block) : null,
        },
        advice,
        fingerprint,
        ...(files && { upload: { files: files.paths.map((p) => basename(p)), input: inputSaid, times: uploadLine } }),
        ghost: ghostReport,
        preflight,
      });
      const existed = existsSync(reportPath);
      writeFileSync(reportPath, html);
      console.log(`report: ${existed ? "overwrote" : "wrote"} ${reportPath}`);
    }
  } catch (err) {
    if (err instanceof ButtonNotFoundError) throw withButtonHints(err, url, auth, authPath);
    // A step that hung outside the timed runs' own handling: nothing after it can be trusted to run.
    if (err instanceof StepTimeoutError) throw new CliError(`${err.message} ${EXTRA_END}`);
    throw err;
  } finally {
    // A browser that doesn't close still holds the process open: cli.ts exits once output is out.
    if (await watchAfter("browser.close", NO_RUN, () => browser.close(), "Everything above was measured before this step.")) browserLeftOpen();
  }
}

async function measureOnce(page: Page, options: MeasureOptions): Promise<RunResult> {
  if (options.chat) return measureChatOnce(page, options, options.chat);
  const { timeout } = options;
  const target = await prepareRun(page, options);
  // Byte counts per request, to tell a stream that ended ERR_ABORTED after its full body.
  const wire = await startWireCapture(page, await page.evaluate(() => performance.timeOrigin));

  try {
    // 2. Click — this is where the timer starts. Network capture starts just before it.
    await options.beforeTrigger?.();
    const network = startNetworkCapture(page);
    const deadline = Date.now() + timeout; // --timeout counts from the click
    await target.click();

    // 3. Wait for the in-page watcher to see the output change.
    const { clickAt, firstPaintAt } = await waitForFirstWord(page, options, wire);

    // 4. Watch the whole reply, then pick the AI request and time it.
    return await finishRun(page, options, { clickAt, firstChangeAt: firstPaintAt, network, wire, deadline, chat: false });
  } finally {
    await watchAfter("wire.stop", options.run ?? NO_RUN, () => wire.stop(), KEPT);
  }
}

// A chat-style run: type the prompt, send it, and time the reply inside the --output container.
// Same steps as measureOnce; the send is a click or Enter, and the container's first change is
// whatever the chat watcher counted first (your own message aside).
async function measureChatOnce(page: Page, options: MeasureOptions, chat: ChatOptions): Promise<RunResult> {
  const send = await prepareChatRun(page, options, chat);
  const wire = await startWireCapture(page, await page.evaluate(() => performance.timeOrigin));

  try {
    await options.beforeTrigger?.();
    const network = startNetworkCapture(page);
    const deadline = Date.now() + options.timeout; // --timeout counts from the send
    await send();
    const clickAt = await pageWait(page, () => window.__caliperSentAt, options.timeout + STALL_GRACE_MS, "the send to register");
    const firstChangeAt = await waitForChange(page, options, clickAt, wire);
    return await finishRun(page, options, { clickAt, firstChangeAt, network, wire, deadline, chat: true });
  } finally {
    await watchAfter("wire.stop", options.run ?? NO_RUN, () => wire.stop(), KEPT);
  }
}

// How the watchdog names each run (src/watchdog.ts). Timed runs are { label: "run 2", n: 2 }.
const NO_RUN: WatchedRun = { label: "", n: null };
const STOP_RUN: WatchedRun = { label: "the Stop run", n: null };
const LEAVE_RUN: WatchedRun = { label: "the walk-away run", n: null };
const DOUBLE_RUN: WatchedRun = { label: "the double-send run", n: null };
const CANARY_RUN: WatchedRun = { label: "the canary run", n: null };
const MARKED_RUN: WatchedRun = { label: "the marked visit", n: null };
const KEPT = "What this run measured came before this step and is kept.";
const EXTRA_END = "The browser isn't answering, so the audit ends here: everything above was measured; nothing after it ran, and no report was written.";

// A run's page. A browser that can't open one won't run anything else either: the audit ends.
async function newPageOrEnd(context: BrowserContext, run: WatchedRun, end: string): Promise<Page> {
  try {
    return await watch("newPage", run, () => context.newPage());
  } catch (err) {
    if (err instanceof StepTimeoutError) throw new CliError(`${err.message} The browser isn't answering, so the audit ends here: ${end}`);
    throw err;
  }
}

// The CSP headers, read after a run; a hang leaves the CSP check without them (said, then null).
async function cspOrNull(page: Page, response: Response | null, run: WatchedRun): Promise<CspResult | null> {
  try {
    return await watch("reading the CSP", run, () => readCsp(page, response));
  } catch (err) {
    if (!(err instanceof StepTimeoutError)) throw err;
    console.log(`${run.label} — watchdog: reading the CSP didn't finish ${err.within}; stopped waiting. The next run that loads tries again.`);
    return null;
  }
}

// How often Caliper looks at the recorded changes and requests while a reply comes in.
const OBSERVE_POLL_MS = 50;

// The in-page watchers run on animation frames, and their own timeouts do too. A page that stops
// rendering frames (a throttled or frozen renderer) would leave a wait on them pending forever:
// seen three times in the 0.6.1 test suite, reproduced with test/fixtures/norender-page.html.
// So each such wait also has this much past its in-page limit, then Caliper checks for a frame.
const STALL_GRACE_MS = 10_000;
const FRAME_PROBE_MS = 2000;

// Waits for a promise the page's watcher settles, at most ms; then says why it didn't (CliError).
async function pageWait<T>(page: Page, fn: () => T | Promise<T>, ms: number, what: string): Promise<T> {
  const STALLED = Symbol("stalled");
  const timer = new AbortController();
  try {
    const got = await Promise.race([page.evaluate(fn), sleep(ms, STALLED, { signal: timer.signal })]);
    if (got !== STALLED) return got as T;
  } finally {
    timer.abort();
  }
  const frame = await Promise.race([
    page.evaluate(() => new Promise<boolean>((resolve) => requestAnimationFrame(() => resolve(true)))).catch(() => false),
    sleep(FRAME_PROBE_MS, false),
  ]);
  throw new CliError(
    frame
      ? `Stopped waiting for ${what} after ${ms} ms: the page answered nothing (it still renders frames, so Caliper can't tell why). Not timed.`
      : `Stopped waiting for ${what} after ${ms} ms: the page stopped rendering frames (requestAnimationFrame didn't run within ${FRAME_PROBE_MS / 1000} s), so Caliper can't see the output change. Not timed.`
  );
}

// The chat watcher's first counted change after the send.
async function waitForChange(page: Page, { output, timeout }: MeasureOptions, clickAt: number, wire: Wire): Promise<number> {
  for (;;) {
    const [now, first] = await page.evaluate(() => [performance.now(), window.__caliperChanges[0]?.at ?? null] as const);
    if (first !== null) return first;
    if (now - clickAt > timeout) throw new CliError(`Timed out after ${timeout} ms: "${output}" never changed after sending.${inFlightLines(wire, clickAt, now)}`);
    await sleep(OBSERVE_POLL_MS);
  }
}

type Wire = Awaited<ReturnType<typeof startWireCapture>>;

interface RunCapture {
  clickAt: number; // the click or send, page clock
  firstChangeAt: number; // the output's first change after it
  network: ReturnType<typeof startNetworkCapture>;
  wire: Wire;
  deadline: number; // Date.now() at which --timeout runs out
  chat: boolean;
}

// The rest of a timed run, the same for clicks and chat sends:
//   1. Watch until every request sent since the trigger has ended, the output has been quiet
//      for --settle-ms, and some request's body bytes explain an output change (capped at
//      DONE_CAP_MS after the first change). A reply stream can still be open when the output
//      first changes, or open only after it, and a long pause before the reply (a placeholder,
//      then nothing until the fetch) mustn't end the run. Without any explained change by
//      --timeout from the trigger, the run ends unidentified.
//   2. Pick the AI request by time correlation (correlate), or by --request. Until a run has
//      named a winner, decide() sees the correlation: an ambiguous one asks the developer.
//   3. First word: the first output change at or after its first body byte. Earlier changes
//      are pre-reply changes, never timed.
//   4. Done: the last output change, but never before the AI request's last byte or end.
// Throws UnidentifiedRequestError when no request can be named; nothing is guessed.
async function finishRun(
  page: Page,
  { settleMs, timeout, request, decide, run = NO_RUN }: MeasureOptions,
  { clickAt, firstChangeAt, network, wire, deadline: until, chat }: RunCapture
): Promise<RunResult> {
  const wait = { deadline: until, asking: false }; // pushed back by the time spent answering a question
  let capped = false;
  for (;;) {
    const [now, seen] = await page.evaluate(() => [performance.now(), window.__caliperChanges] as const);
    const open = wire.requests().some((w) => w.finishedAt === null && w.failedAt === null);
    const quiet = now - Math.max(seen.at(-1)?.at ?? 0, firstChangeAt) >= settleMs;
    const explained = explainsAny(seen, wire.candidates());
    if (!open && quiet && explained) break;
    if (now - clickAt > timeout && !explained) break; // ends unidentified
    if (now - firstChangeAt > DONE_CAP_MS) {
      capped = true;
      break;
    }
    await sleep(OBSERVE_POLL_MS);
  }
  // From here on the run's numbers aren't complete until pickAndTime returns: a hang is a run not timed.
  const changes = await watch("reading the output's changes", run, () => page.evaluate(() => {
    window.__caliperRecording = false;
    return window.__caliperChanges;
  }));
  const { requests, timeOrigin } = await watch("network.stop", run, () => network.stop({ clickAt, firstPaintAt: Infinity }));

  try {
    // It may wait for the AI request to end, up to --timeout, and for the developer's answer (not counted).
    return await watch("pickAndTime", run, () => pickAndTime(page, changes, requests, timeOrigin, { request, decide }, { clickAt, wire, capped, chat, wait }),
      { at: () => (wait.asking ? Infinity : wait.deadline + STEP_WATCHDOG_MS), within: `within ${STEP_WATCHDOG_MS / 1000} s after --timeout` });
  } catch (err) {
    if (err instanceof UnidentifiedRequestError && !(err instanceof FailedRequestError)) err.details = seenLines(requests);
    throw err;
  }
}

// What a request ended as: "200 text/event-stream", "503 application/json", "failed (net::…)".
function endedAs(r: RequestTiming): string {
  if (r.status !== null) return `${r.status} ${r.contentType ?? ""}`.trimEnd();
  return r.failure ? `failed (${r.failure})` : "no response yet";
}

// How the request failed, or null: a network error before any body bytes arrived, or HTTP 400+.
// A stream cut after bytes arrived isn't this: what arrived was shown and is timed.
function failureOf(r: RequestTiming, w: WireRequest | null): string | null {
  if (r.status !== null && r.status >= 400) return endedAs(r);
  if (r.failure && !r.abortedAfterBody && !(w && w.chunks.length > 0)) return endedAs(r);
  return null;
}

const shortUrl = (url: string) => (url.startsWith("data:") ? `${url.slice(0, 20)}…` : url);
const SEEN_MAX = 12;

// A run that's not identified: every request it saw, and any that failed, "if it's your AI
// request" — Caliper can't tell that it was.
function seenLines(requests: RequestTiming[]): string[] {
  const image = (r: RequestTiming) => r.resourceType === "image" || !!r.contentType?.startsWith("image/") || r.url.startsWith("data:image/");
  const listed = requests.slice(0, SEEN_MAX).map((r) => `${r.method} ${shortUrl(r.url)} → ${endedAs(r)}${image(r) ? " (an image: never the AI request)" : ""}`);
  const more = requests.length > SEEN_MAX ? `, and ${requests.length - SEEN_MAX} more` : "";
  const failed = requests.filter((r) => !image(r) && failureOf(r, null) !== null);
  return [
    `requests seen: ${listed.join(", ") || "none"}${more}`,
    ...failed.map(
      (r) => `this request failed: ${r.method} ${shortUrl(r.url)} (${r.status ?? r.failure}) — if it's your AI request, the run can't be timed: fix the failure (your server's log will say why) and rerun.`
    ),
  ];
}

// Steps 2–4 of finishRun: pick the AI request, check it didn't fail, then the first word and done.
async function pickAndTime(
  page: Page,
  changes: ContainerChange[],
  requests: RequestTiming[],
  timeOrigin: number,
  { request, decide }: Pick<MeasureOptions, "request" | "decide">,
  { clickAt, wire, capped, chat, wait }: { clickAt: number; wire: Wire; capped: boolean; chat: RunCapture["chat"]; wait: { deadline: number; asking: boolean } }
): Promise<RunResult> {
  let matcher = request;
  let pick: ScoredRequest | null = null;
  if (!matcher) {
    const found = correlate(changes, requests, wire);
    if (decide) {
      // The answer can take minutes; --timeout still counts only the page's own waiting.
      const askedAt = Date.now();
      wait.asking = true; // the watchdog waits for the answer too
      try {
        matcher = await decide(found);
      } finally {
        wait.asking = false;
      }
      wait.deadline += Date.now() - askedAt;
    } else if (found.tie) {
      throw new UnidentifiedRequestError(`${found.tie[0]} and ${found.tie[1]} each explain ${found.candidates[0]!.points} output change(s)`);
    }
    if (!matcher) pick = found.pick;
  }
  if (!pick) {
    const matches = requests.filter((r) => matcher!.test(r.method, r.url));
    if (matches.length === 0) {
      const seen = requests.map((r) => `${r.method} ${r.url}`).join(", ") || "none";
      const regex = matcher!.via === "answer" ? '. If its path changes per run, rerun with --request and a regex on the URL (e.g. --request "/chat/[^/]+/reply" for /chat/abc123/reply).' : "";
      throw new UnidentifiedRequestError(`no request matches ${matched(matcher!)} (seen: ${seen})${regex}`);
    }
    if (matches.length > 1) {
      const all = matches.map((r) => `${r.method} ${r.url}`).join(", ");
      throw new UnidentifiedRequestError(
        `${matches.length} requests match ${matched(matcher!)}: ${all}. Caliper doesn't guess which one is the AI reply: rerun with a --request regex that matches only one.`
      );
    }
    pick = { request: matches[0]!, reasons: [matchReason(matcher!)], from: requests.length };
  }
  const w = wire.match(pick.request);
  // An error isn't a reply: what the page showed for it isn't timed.
  const failure = failureOf(pick.request, w);
  if (failure) {
    throw new FailedRequestError(`${pick.request.method} ${pick.request.url} → ${failure}`);
  }
  pick.share = w ? shareOf(w, changes, wire.candidates()) : null;
  const ended = w ? w.finishedAt !== null || w.failedAt !== null : pick.request.end !== null;
  // Its Resource Timing entry only appears once it completes; a capped run may still be open.
  if (ended) pick.request = await waitUntilFinished(page, pick.request, timeOrigin, wait.deadline, wire);

  const r = pick.request;
  const firstByteAt = replyFirstByte(r, wire);
  // The click watcher records the output going empty too; that's never a first word.
  const firstWord = firstByteAt === null ? undefined : changes.find((c) => c.at >= firstByteAt && c.text !== "");
  if (!firstWord) {
    throw new UnidentifiedRequestError(`${r.method} ${r.url}: no output change after its first body byte`);
  }

  const lastChange = changes.at(-1)!.at;
  const requestEnd = w ? (w.finishedAt ?? w.failedAt ?? w.chunks.at(-1)?.at ?? null) : r.end;
  const doneAt = Math.max(lastChange, requestEnd ?? lastChange);
  const timing = { clickAt, firstPaintAt: firstWord.at };
  return {
    ms: Math.round(firstWord.at - clickAt),
    timing,
    done: capped ? { settled: false, lastChangeAt: doneAt } : { settled: true, doneAt },
    requests,
    pick,
    // The output going empty (e.g. cleared at the click) isn't a placeholder; it's left out.
    reply: { firstByteAt, preReply: changes.filter((c) => c.at < firstWord.at && c.text !== ""), firstWord: firstWord.text },
    chat,
    shape: w ? shapeEvidence(w.chunks, w.mimeType ?? r.contentType ?? null) : null,
  };
}

// An output change counts toward the request whose body bytes arrived last, at most this long
// before it. Measured on a real queue-style app: the reply stream's chunks were followed by an
// output change 9–12 ms later (median), 15–18 ms (p90).
const CORRELATION_MS = 250;

// Some request's body bytes arrived within CORRELATION_MS before some output change.
function explainsAny(changes: ContainerChange[], requests: WireRequest[]): boolean {
  return changes.some((change) => requests.some((w) => w.chunks.some((c) => c.at <= change.at && change.at - c.at <= CORRELATION_MS)));
}

// Each output change counts toward the request whose body bytes arrived most recently, at most
// CORRELATION_MS before it; null when none did. Matched on timing only, never on text.
function latestBytes(change: ContainerChange, all: WireRequest[]): WireRequest | null {
  let best: WireRequest | null = null;
  let bestAt = -Infinity;
  for (const w of all) {
    for (const c of w.chunks) {
      if (c.at <= change.at && change.at - c.at <= CORRELATION_MS && c.at > bestAt) {
        best = w;
        bestAt = c.at;
      }
    }
  }
  return best;
}

// Caliper's own thresholds for picking the AI request without asking, from no outside source.
// Measured on the fixtures: the winner had 100% of the changes from its first body byte on
// wherever one stream fills the output (chat, side-call, plain stream); 54% with two streams
// taking turns; and 94–98% on a typewriter page whose 50 ms heartbeat came just before most
// letters, while the reply's own bytes came ≤ CORRELATION_MS before 65–67% of them (other
// requests: 0% on the one-stream pages, 92% with two streams).
const SHARE_MIN = 0.95;
const RIVAL_MAX = 0.5;

// Of these changes, how many w's body bytes arrived at most CORRELATION_MS before, latest or not.
function couldExplain(w: WireRequest, changes: ContainerChange[]): number {
  return changes.filter((ch) => w.chunks.some((c) => c.at <= ch.at && ch.at - c.at <= CORRELATION_MS)).length;
}

const fromFirstByte = (w: WireRequest, changes: ContainerChange[]) => changes.filter((c) => c.at >= (w.chunks[0]?.at ?? Infinity));

// How much of the reply one request explains: the output changes from its first body byte on,
// the ones it's the latest bytes before, and the other request whose bytes came within
// CORRELATION_MS before the most of them.
function shareOf(target: WireRequest, changes: ContainerChange[], all: WireRequest[]): RequestShare {
  const counted = fromFirstByte(target, changes);
  let rival: RequestShare["rival"] = null;
  for (const w of all) {
    if (w === target) continue;
    const n = couldExplain(w, counted);
    if (n > 0 && n > (rival?.could ?? 0)) rival = { name: requestName(w.method, w.url), could: n };
  }
  return { points: counted.filter((c) => latestBytes(c, all) === target).length, of: counted.length, rival };
}

/** One request the output changes line up with, as the question lists it. */
interface Candidate {
  name: string; // METHOD /path
  method: string;
  path: string;
  points: number; // changes from the winner's first body byte on whose latest bytes were its
  could: number; // of those changes, how many its bytes came ≤ CORRELATION_MS before
}

/** The correlation pick, and whether Caliper should ask instead of trusting it. */
interface Correlation {
  pick: ScoredRequest;
  of: number; // changes from the winner's first body byte on
  candidates: Candidate[]; // the winner first
  ambiguous: boolean; // share under SHARE_MIN, or another request could explain RIVAL_MAX or more
  tie: [string, string] | null; // two requests explain the same number of changes
}

// The AI request is the one whose body bytes are followed by the output changing: the request
// that's the latest bytes before the most output changes (latestBytes). It must explain at
// least one, or this throws UnidentifiedRequestError. Ambiguous when its share of the changes
// from its first body byte on is under SHARE_MIN, or another request's bytes came within
// CORRELATION_MS before RIVAL_MAX or more of them.
function correlate(changes: ContainerChange[], requests: RequestTiming[], wire: Wire): Correlation {
  const all = wire.candidates();
  const explained = new Map<WireRequest, number>();
  for (const change of changes) {
    const best = latestBytes(change, all);
    if (best) explained.set(best, (explained.get(best) ?? 0) + 1);
  }
  const ranked = [...explained].sort((a, b) => b[1] - a[1]);
  const [top, next] = ranked;
  if (!top) {
    throw new UnidentifiedRequestError(
      `no request's body bytes arrived within ${CORRELATION_MS} ms before any of the ${changes.length} output change(s)`
    );
  }
  const name = (w: WireRequest) => `${w.method} ${w.url}`;
  const winner = top[0];
  const request = requests.find((r) => wire.match(r) === winner);
  if (!request) throw new UnidentifiedRequestError(`${name(winner)} explains the most output changes, but the page's request for it wasn't seen`);

  const counted = fromFirstByte(winner, changes);
  const candidate = (w: WireRequest): Candidate => ({
    name: requestName(w.method, w.url),
    method: w.method,
    path: new URL(w.url).pathname,
    points: counted.filter((c) => latestBytes(c, all) === w).length,
    could: couldExplain(w, counted),
  });
  const rivalAt = RIVAL_MAX * counted.length;
  const others = all.filter((w) => w !== winner).map(candidate).filter((c) => c.points > 0 || c.could > 0);
  // Rivals the second check flags first, so the list of 3 never leaves one out.
  others.sort((a, b) => Number(b.could >= rivalAt) - Number(a.could >= rivalAt) || b.points - a.points || b.could - a.could);
  const candidates = [candidate(winner), ...others];
  const ambiguous = candidates[0]!.points < SHARE_MIN * counted.length || others.some((c) => c.could >= rivalAt);

  // Every change, so the count before the winner's first body byte (the share line leaves them out).
  const before = changes.length - counted.length;
  const reasons = [`explains ${top[1]} of ${changes.length} output changes (body bytes ≤ ${CORRELATION_MS} ms before each${before ? `; ${before} came before its first body byte` : ""})`];
  reasons.push(next ? `next: ${next[0].method} ${new URL(next[0].url).pathname} with ${next[1]}` : "no other request explains any");
  return {
    pick: { request, reasons, from: requests.length, score: top[1] },
    of: counted.length,
    candidates,
    ambiguous,
    tie: next && next[1] === top[1] ? [name(winner), name(next[0])] : null,
  };
}

// How long the developer has to answer. CALIPER_ASK_TIMEOUT_MS shortens it for the tests.
const ASK_TIMEOUT_MS = 120_000;

const waitText = (ms: number) =>
  ms % 60_000 === 0 ? plural(ms / 60_000, "minute") : `${Number((ms / 1000).toFixed(1))} seconds`;

// An ambiguous first run: list the top 3 candidates and, in an interactive terminal, wait for a
// number. Returns that request's matcher, used for this and every later visit. Without a
// terminal, or without an answer in time, stops the audit (CliError) with --request lines to
// rerun with; nothing is guessed.
async function askWhich(found: Correlation): Promise<RequestMatcher> {
  const shown = found.candidates.slice(0, 3);
  const pct = (n: number) => `${Math.round((100 * n) / found.of)}%`;
  console.log("Not sure which request is the AI reply:");
  shown.forEach((c, i) => {
    const count = i === 0 ? `${c.points} of ${found.of} changes` : `${c.points} of ${found.of}`;
    const could = i > 0 && c.could >= RIVAL_MAX * found.of ? `; its bytes came ≤ ${CORRELATION_MS} ms before ${c.could} of ${found.of} (${pct(c.could)})` : "";
    console.log(`  ${i + 1}) ${c.name} — ${count} (${pct(c.points)})${could}`);
  });
  const tooClose = `Too close to choose. Rerun with ${shown.map((c) => `--request "${c.name}"`).join(" or ")}`;
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CliError(tooClose);

  const env = Number(process.env.CALIPER_ASK_TIMEOUT_MS);
  const wait = Number.isInteger(env) && env > 0 ? env : ASK_TIMEOUT_MS;
  const timer = AbortSignal.timeout(wait);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl-D closes the input; Ctrl-C rejects the question itself. Either stops the audit.
  // Ctrl-C is tested (test:ambiguous); Ctrl-D was checked by hand only, not by a test.
  const closed = new AbortController();
  rl.on("close", () => closed.abort());
  const signal = AbortSignal.any([timer, closed.signal]);
  try {
    let prompt = `Which one? (number, waiting ${waitText(wait)}) `;
    for (;;) {
      let line: string;
      try {
        line = await rl.question(prompt, { signal });
      } catch (err) {
        if (!signal.aborted && (err as Error).name !== "AbortError") throw err;
        console.log("");
        throw new CliError(timer.aborted ? `No answer in ${waitText(wait)}. ${tooClose}` : `Stopped at the question. ${tooClose}`);
      }
      const n = Number(line.trim());
      const chosen = Number.isInteger(n) ? shown[n - 1] : undefined;
      if (chosen) {
        console.log(`Using ${chosen.name} for every remaining visit.`);
        return methodPath(chosen.method, chosen.path, "answer");
      }
      prompt = `Type a number from 1 to ${shown.length}: `;
    }
  } finally {
    rl.close();
  }
}

// The chosen request's share, as the terminal and the report print it, with the thresholds.
function shareText(share: RequestShare | null): string {
  if (!share) return "? (none of its body bytes were seen on the wire)";
  const pct = (n: number) => (share.of ? `${Math.round((100 * n) / share.of)}%` : "?");
  const head = `${share.points} of ${share.of} output changes from its first body byte (${pct(share.points)})`;
  const percent = (f: number) => `${Math.round(f * 100)}%`;
  if (!share.rival) return `${head} — the first run asks below ${percent(SHARE_MIN)} (Caliper's own threshold, no outside source)`;
  const { name, could } = share.rival;
  return `${head}; ${name}'s bytes came ≤ ${CORRELATION_MS} ms before ${could} of ${share.of} (${pct(could)}) — the first run asks below ${percent(SHARE_MIN)}, or at ${percent(RIVAL_MAX)} or more for another request (Caliper's own thresholds, no outside source)`;
}

const matchReason = (m: RequestMatcher) => (m.via === "answer" ? `you chose it ("${m.text}")` : `matches --request "${m.text}"`);
const matched = (m: RequestMatcher) => (m.via === "answer" ? `your answer "${m.text}"` : `--request "${m.text}"`);

/** What the marked visit stamps: method + origin + path segments, null where runs differed. */
interface MatchKey {
  method: string;
  origin: string;
  segments: (string | null)[];
}

const keyText = (k: MatchKey) => `${k.method} ${k.origin}/${k.segments.map((s) => s ?? "*").join("/")}`;
const pathSegments = (u: URL) => u.pathname.split("/").slice(1);

// Same method, origin and number of segments; a wildcard matches any one non-empty segment.
function matchesKey(k: MatchKey, method: string, url: string): boolean {
  const u = new URL(url);
  const segments = pathSegments(u);
  return method === k.method && u.origin === k.origin && segments.length === k.segments.length &&
    segments.every((s, i) => (k.segments[i] === null ? s !== "" : s === k.segments[i]));
}

// The match key from the AI request each run picked (query dropped), or why there's none: the
// runs disagree on method, origin or number of path segments. Segments that differ become wildcards.
function buildKey(picks: { run: number; method: string; url: URL }[]): MatchKey | string {
  const disagree = (what: string, value: (p: (typeof picks)[number]) => string | number, show = value) =>
    new Set(picks.map(value)).size > 1 ? `runs disagree on the ${what}: ${picks.map((p) => `run ${p.run} ${show(p)}`).join(", ")}` : null;
  const reason =
    disagree("method", (p) => p.method) ??
    disagree("origin", (p) => p.url.origin) ??
    disagree("number of path segments", (p) => pathSegments(p.url).length, (p) => `${p.method} ${p.url.origin}${p.url.pathname}`);
  if (reason) return reason;
  const all = picks.map((p) => pathSegments(p.url));
  return {
    method: picks[0]!.method,
    origin: picks[0]!.url.origin,
    segments: all[0]!.map((s, i) => (all.every((segs) => segs[i] === s) ? s : null)),
  };
}

// The token pre-check asks the wrapper for this id. "." isn't in the run-id alphabet
// (A-Z a-z 0-9 _ -) and Caliper's own run ids are UUIDs, so it can never name a real record;
// a wrapper that checks the bearer first answers 401 or, with the token right, 400.
const PRECHECK_ID = "caliper.precheck";

// GET <origin>/__caliper/timings/<id> with the token as bearer. Redirects aren't followed, so the
// token can't be carried anywhere else.
function askWrapper(origin: string, token: string, id: string, timeout: number): Promise<globalThis.Response> {
  return fetch(`${origin}/__caliper/timings/${id}`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
  });
}

// Why a fetch failed: Node's fetch says only "fetch failed" and puts the reason in `cause`.
function fetchError(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? messageOf(err);
}

// The marked visits (--server-timings): --server-runs extra runs, each on a fresh page whose
// first request after the click that matches the key gets x-caliper-run (a fresh id per visit) +
// x-caliper-token, and nothing else is touched. Only when every run identified its AI request,
// the key's origin is exactly the named one and the wrapper accepts the token (one pre-check);
// the token never goes anywhere else, and is never printed. Each visit prints its own line, and
// "?" with the reason when it fails; the visits that got a record are summarised together.
// Returns what it printed, for the HTML report.
async function markedVisits(
  context: BrowserContext,
  options: MeasureOptions,
  { origin, token, runs }: ServerTimingsOptions,
  loaded: LoadedRun[],
  failed: number[],
  unidentified: number[],
  requestFailed: number[]
): Promise<ServerReport> {
  const lines: string[] = [];
  const say = (line: string) => {
    console.log(line);
    lines.push(line);
  };
  const unknown = (reason: string) => {
    say(`Server timings ? — ${reason}`);
    return { lines, block: null, visits: [] };
  };
  // A run whose AI request wasn't identified might have picked another endpoint, so it blocks the
  // key. Runs that failed to load are left out; the key comes from the runs that loaded.
  if (unidentified.length) {
    const inconclusive = [
      ...failed.map((run) => ({ run, why: "page failed to load" })),
      ...unidentified.map((run) => ({ run, why: requestFailed.includes(run) ? "AI request failed" : "AI request not identified" })),
    ].sort((a, b) => a.run - b.run);
    return unknown(`${inconclusive.map((r) => `run ${r.run}: ${r.why}`).join("; ")} — no match key, so no marked visit`);
  }

  const key = buildKey(loaded.map(({ run, result }) => ({ run, method: result.pick.request.method, url: new URL(result.pick.request.url) })));
  if (typeof key === "string") return unknown(key);
  if (key.origin !== origin) return unknown(`AI request goes to ${key.origin}, not ${origin}; token not sent.`);
  const keyNote = [
    failed.length ? ` (key from ${loaded.length} of ${loaded.length + failed.length} runs; ${failed.length === 1 ? "run" : "runs"} ${failed.join(", ")} failed to load)` : "",
    loaded.length === 1 ? " (key from 1 run — changing path parts can't be detected)" : "",
  ].join("");

  // Token pre-check, for an id that can't exist: 400 means the wrapper is there and took the token.
  // One "pre-check:" line either way, naming the status it got.
  const precheckUrl = `${origin}/__caliper/timings/${PRECHECK_ID}`;
  let pre: globalThis.Response;
  try {
    pre = await askWrapper(origin, token, PRECHECK_ID, options.timeout);
  } catch (err) {
    return unknown(`pre-check: couldn't reach ${precheckUrl}: ${fetchError(err)}; no marked visit.`);
  }
  await pre.body?.cancel();
  const on = `on ${PRECHECK_ID}`;
  if (pre.status === 401) return unknown(`pre-check: token rejected (401 ${on}): wrong, expired or rotated; no marked visit.`);
  if (pre.status === 404) return unknown(`pre-check: feature off (404 ${on}): no Caliper wrapper at ${origin}, or CALIPER_TOKEN not set on the server; no marked visit.`);
  if (pre.status !== 400) return unknown(`pre-check: got HTTP ${pre.status} ${on} from ${precheckUrl}; no marked visit.`);
  say(`Server timings — pre-check: feature on, token accepted (expected 400 on the test id ${PRECHECK_ID})`);

  const succeeded: { visit: number; record: ServerRecord; uiStream: boolean }[] = [];
  const preflightVisits: PreflightVisit[] = [];
  for (let visit = 1; visit <= runs; visit++) {
    const label = `marked visit ${visit} of ${runs}`;
    const got = await markedVisit(context, options, { origin, token }, key, keyNote);
    if (got.sent) say(`Server timings — ${label} sent ${got.sent}`);
    if (typeof got.result === "string") {
      unknown(`${label}: ${got.result}`);
      for (const line of got.hints) say(`    ${line}`);
    } else {
      succeeded.push({ visit, record: got.result, uiStream: got.uiStream });
      preflightVisits.push({ visit, browser: got.browser!, server: { calls: got.result.calls, marks: got.result.at } });
    }
  }
  if (!succeeded.length) return unknown(`0 of ${plural(runs, "marked visit")} succeeded`);
  const block = serverBlock(succeeded, runs);
  console.log(formatServerBlock(block));
  return { lines, block, visits: preflightVisits };
}

// One marked visit: stamps the first request after the click that matches the key, then
// fetches the record for its run id. Returns what was sent (if the visit was valid) and the
// record, or why there's none, with things to check when its page failed to load.
async function markedVisit(
  context: BrowserContext,
  options: MeasureOptions,
  { origin, token }: { origin: string; token: string },
  key: MatchKey,
  keyNote: string // which runs the key came from, for every line about this visit
): Promise<{ sent: string | null; result: ServerRecord | string; hints: string[]; uiStream: boolean; browser?: PreflightVisit["browser"] }> {
  const fail = (reason: string, hints: string[] = []) => ({ sent: null, result: reason, hints, uiStream: false });
  const runId = randomUUID();
  const matched: Request[] = [];
  let armed = false;
  const page = await newPageOrEnd(context, MARKED_RUN, EXTRA_END);
  page.setDefaultTimeout(options.timeout);
  let result: RunResult | null = null;
  let error: string | null = null;
  let loadFailed = false;
  // What the stamped request got, for the line when the run fails after stamping it.
  let answer = "no response by the end of the visit";
  page.on("response", (res) => {
    if (res.request() === matched[0]) answer = `answered HTTP ${res.status()}`;
  });
  page.on("requestfailed", (req) => {
    if (req === matched[0]) answer = `no response: ${req.failure()?.errorText ?? "the request failed"}`;
  });
  try {
    // From just before the click to the end of the run; requests during page load aren't routed.
    const beforeTrigger = async () => {
      await page.route("**/*", (route) => {
        const r = route.request();
        if (!matchesKey(key, r.method(), r.url())) return route.fallback();
        matched.push(r);
        if (matched.length > 1) return route.fallback();
        return route.fallback({ headers: { ...r.headers(), "x-caliper-run": runId, "x-caliper-token": token } });
      });
      armed = true;
    };
    result = await measureOnce(page, { ...options, beforeTrigger });
  } catch (err) {
    if (!(err instanceof CliError || err instanceof UnidentifiedRequestError)) throw err;
    loadFailed = err instanceof PageLoadError;
    error = err instanceof FailedRequestError ? `AI request failed: ${err.message}`
      : err instanceof UnidentifiedRequestError ? `AI request not identified: ${err.message}`
      // The visit's line already says what the stamped request got: no request list again.
      : messageOf(err).split("\n")[0]!.replace(/ Requests since the (click|send): .*$/, "").trim();
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await watchAfter("page.close", MARKED_RUN, () => page.close(), KEPT);
  }

  if (loadFailed) return fail(`page failed to load: ${error}`, loadFailureHints(error!, options.url, options.timeout));
  if (!armed) return fail(`didn't get to the click: ${error}`);
  if (matched.length === 0) return fail(`no request matched ${keyText(key)}${keyNote}`);
  if (matched.length > 1) return fail(`${matched.length} requests matched ${keyText(key)}: ${matched.map((r) => r.url()).join(", ")}${keyNote}`);
  const stamped = matched[0]!;
  if (!result) return fail(`stamped ${stamped.method()} ${stamped.url()} (${answer}), then: ${error}${keyNote}`);
  const picked = result.pick.request;
  if (picked.raw !== stamped) {
    return fail(`its AI request was ${picked.method} ${picked.url}, not the stamped ${stamped.method()} ${stamped.url()}${keyNote}`);
  }
  const sent = `x-caliper-run ${runId} on ${stamped.method()} ${stamped.url()} (matched ${keyText(key)})${keyNote}`;
  // Read from the response the browser got, not from the server's record.
  const uiStream = picked.response?.headers()[UI_STREAM_HEADER] !== undefined;
  const browser = browserPart(result);

  const recordUrl = `${origin}/__caliper/timings/${runId}`;
  let res: globalThis.Response;
  try {
    res = await askWrapper(origin, token, runId, options.timeout);
  } catch (err) {
    return { sent, result: `fetching ${recordUrl} failed: ${fetchError(err)}.`, hints: [], uiStream };
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    return { sent, result: res.status === 404 ? `token OK and wrapper present, but no record for run ${runId}.` : `fetching ${recordUrl} got HTTP ${res.status}.`, hints: [], uiStream };
  }
  try {
    return { sent, result: parseServerRecord(await res.json(), runId), hints: [], uiStream, browser };
  } catch {
    return { sent, result: `the record for run ${runId} isn't JSON.`, hints: [], uiStream };
  }
}

// Loads the page, clicks the --step buttons, types --prompt into --input and installs the chat
// watcher. Returns the send: a click on the --measure button if given, else Enter in --input.
async function prepareChatRun(page: Page, { url, measure, output, steps, timeout, settleMs, files, onUpload }: MeasureOptions, chat: ChatOptions): Promise<() => Promise<void>> {
  await loadAndStep(page, url, steps, timeout, files && { files, settleMs, onUpload });

  const { prompt } = chat;
  // No --input: the page's only text box, said once; several or none is an error listing them.
  if (chat.input === undefined) chat.input = await pickTextBox(page);
  const input = chat.input;
  await checkSelector(page, output, "--output");
  await checkSelector(page, input, "--input");
  const field = page.locator(input);
  // No --measure and a <textarea>: Enter there adds a line break unless the page handles it. The
  // form's only button is the send; else Enter, checked right after it's pressed.
  const isTextarea = await field.evaluate((el) => el.tagName === "TEXTAREA").catch(() => false);
  const button = measure ? await findMeasure(page, measure, timeout) : isTextarea ? await formSendButton(page, input) : null;
  try {
    // fill() focuses and types without a click or Enter, so the watcher still waits for the send.
    await field.fill(prompt);
  } catch (err) {
    throw new CliError(`Couldn't type into --input "${input}": ${messageOf(err).split("\n")[0]!.trim()}`);
  }
  // The container is watched from the send on, so it has to be there before it.
  if (!(await page.evaluate((sel) => !!document.querySelector(sel), output))) {
    throw new CliError(`No element matches --output "${output}" before sending; with --input it must be the container the reply appears in.`);
  }

  // Runs in the browser, like the click watcher. It only records changes; Caliper picks the AI
  // request, the first word and done from them (finishRun).
  const watcherArgs: [string, string, boolean, string, number, number] = [output, input, !!button, prompt, settleMs, DONE_CAP_MS];
  await page.evaluate(([outputSelector, inputSelector, viaClick, prompt, settleMs, capMs]) => {
    const container = document.querySelector(outputSelector)!;
    window.__caliperRead = () => container.textContent ?? "";
    window.__caliperChanges = [];
    window.__caliperRecording = true;
    // The settle window, as the click watcher keeps it, for the Stop and walk-away runs: the last
    // change, and done once the output has been unchanged for settle-ms (or capped).
    window.__caliperLastChangeAt = -1;
    let resolveDone!: (done: DoneTiming) => void;
    window.__caliperDone = new Promise((resolve) => (resolveDone = resolve));
    let firstAt: number | null = null;
    const watchSettle = () => {
      if (!window.__caliperRecording) return;
      const t = performance.now();
      const last = window.__caliperLastChangeAt;
      if (t - last >= settleMs) return resolveDone({ settled: true, doneAt: last });
      if (t - firstAt! > capMs) return resolveDone({ settled: false, lastChangeAt: last });
      requestAnimationFrame(watchSettle);
    };

    // The new visible text an added or edited node shows, or null when it doesn't count. Only
    // text counts: an element without visible text (an image loading, an empty wrapper) and
    // text hidden by CSS (a hover tooltip) never do. Neither does the user's own message: any
    // node whose text contains the prompt is their bubble, with whatever else is in it (an
    // avatar fallback such as "Me", a name).
    const visibleText = (node: Node): string => {
      if (node instanceof HTMLElement) return node.checkVisibility() ? node.innerText : "";
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        return parent && parent.checkVisibility({ visibilityProperty: true }) ? (node.textContent ?? "") : "";
      }
      return "";
    };
    const describe = (node: Node): string | null => {
      const text = visibleText(node).replace(/\s+/g, " ").trim();
      if (!text || (prompt.trim() && text.includes(prompt.trim().replace(/\s+/g, " ")))) return null;
      return text.length > 60 ? `${text.slice(0, 59)}…` : text;
    };

    // Changes are stamped in the next animation frame, like the click watcher's.
    let pending: string[] = [];
    const flush = () => {
      const t = performance.now();
      window.__caliperChanges.push({ at: t, text: pending[0]! });
      pending = [];
      window.__caliperLastChangeAt = t;
      if (firstAt === null) {
        firstAt = t;
        requestAnimationFrame(watchSettle);
      }
    };
    const observer = new MutationObserver((records) => {
      if (!window.__caliperRecording) return observer.disconnect();
      const queued = pending.length > 0;
      for (const r of records) {
        for (const node of r.type === "characterData" ? [r.target] : r.addedNodes) {
          const text = describe(node);
          if (text !== null) pending.push(text);
        }
      }
      if (!queued && pending.length > 0) requestAnimationFrame(flush);
    });

    // The send starts the timer: the button click, or Enter in the input (capture phase, so
    // the observer is already on when the page's own handler adds the user's message).
    const type = viaClick ? "click" : "keydown";
    window.__caliperSentAt = new Promise((resolve) => {
      const onSend = (event: Event) => {
        if (!viaClick && ((event as KeyboardEvent).key !== "Enter" || event.target !== document.querySelector(inputSelector))) return;
        document.removeEventListener(type, onSend, true);
        observer.observe(container, { childList: true, subtree: true, characterData: true });
        resolve(event.timeStamp); // same clock as performance.now()
      };
      document.addEventListener(type, onSend, true);
    });
  }, watcherArgs);

  // A full Resource Timing buffer (default 250 entries) would drop the AI request's entry.
  await page.evaluate(() => performance.setResourceTimingBufferSize(100_000));
  if (button) return () => button.click();
  return async () => {
    await field.press("Enter");
    // The browser's own Enter in a <textarea>: a line break after the prompt. A page that sends
    // on Enter clears the box or stops that default, so this is the page not sending.
    if (isTextarea && (await field.inputValue().catch(() => null)) === `${prompt}\n`) {
      throw new CliError(
        [
          "Enter added a line break to the <textarea> (its text is now your prompt and a new line), so the page didn't take it as a send.",
          ...(await buttonChoices(page, "--measure")),
        ].join("\n")
      );
    }
  };
}

// For a timeout with no output change: every request since the trigger and where it stands at
// now (page clock), so "never changed" says whether the AI request was still waiting.
function inFlightLines(wire: Wire, since: number, now: number): string {
  const seen = wire.requests().filter((w) => w.sentAt >= since - 5 && !w.url.startsWith("data:"));
  if (seen.length === 0) return " No request was sent after it.";
  const state = (w: WireRequest) =>
    w.failedAt !== null ? `failed (${w.errorText ?? "no reason given"})`
    : w.status === null ? `still open, no response (waiting ${Math.round(now - w.sentAt)} ms)`
    : w.finishedAt === null ? `${w.status}, still open (${w.bodyBytes} body bytes so far)`
    : `${w.status}, finished`;
  const shown = seen.slice(0, 12).map((w) => `${w.method} ${w.url} → ${state(w)}`);
  const silent = seen.filter((w) => w.failedAt === null && w.status === null);
  const hint =
    silent.length === 1 ? " If that's your AI request, it never answered: check its server's log."
    : silent.length > 1 ? " If one of those still open is your AI request, it never answered: check its server's log."
    : "";
  return ` Requests since the send: ${shown.join(", ")}${seen.length > 12 ? `, and ${seen.length - 12} more` : ""}.${hint}`;
}

// When a request's first byte arrived: its first body chunk on the wire, else its response headers.
function replyFirstByte(r: RequestTiming, wire: Wire): number | null {
  return wire.match(r)?.chunks[0]?.at ?? r.firstByte;
}

// Loads the page, clicks the --step buttons and installs the watcher. Returns the --measure
// button, ready to click.
async function prepareRun(page: Page, { url, measure, output, steps, timeout, settleMs, files, onUpload }: MeasureOptions): Promise<Locator> {
  const upload = await loadAndStep(page, url, steps, timeout, files && { files, settleMs, onUpload });

  const target = await findMeasure(page, measure!, timeout);
  if (upload) await enabledAfterUpload(target, measureFlag(measure!), upload, timeout);

  // A bad selector would throw inside the rAF loop and hang the run, so check it up front.
  await checkSelector(page, output, "--output");

  // 1. Install the watcher INSIDE the page, before clicking.
  //    This function runs in the browser: it can only use DOM globals and its argument.
  const watcherArgs: [string, number, number, number] = [output, timeout, settleMs, DONE_CAP_MS];
  await page.evaluate(([outputSelector, timeoutMs, settleMs, capMs]) => {
    const read = () => {
      const el = document.querySelector(outputSelector);
      if (!el) return "";
      // `value` exists on inputs/textareas only; the type assertion is compile-time only.
      return (el as Element & { value?: string }).value ?? el.textContent; // textarea/input → .value, anything else → text
    };
    window.__caliperRead = read; // the double-send recorder reads the output the same way

    window.__caliperLastChangeAt = -1;
    window.__caliperChanges = [];
    window.__caliperRecording = true;
    let resolveDone!: (done: DoneTiming) => void;
    window.__caliperDone = new Promise((resolve) => (resolveDone = resolve));

    window.__caliperTiming = new Promise((resolve, reject) => {
      document.addEventListener(
        "click",
        (event) => {
          const clickAt = event.timeStamp; // same clock as performance.now()
          const before = read();
          let firstChangeAt: number | null = null;
          let lastChangeAt = 0;
          let last = before;

          // The first frame with output (__caliperTiming) and the settle window (__caliperDone),
          // which the Stop, double-send and canary checks wait on. True once both are settled.
          function step(t: number, now: string): boolean {
            if (firstChangeAt === null) {
              // First change: the first frame with non-empty output that differs from before the click.
              if (now && now !== before) {
                firstChangeAt = lastChangeAt = window.__caliperLastChangeAt = t;
                last = now;
                resolve({ clickAt, firstPaintAt: t });
              } else if (t - clickAt > timeoutMs) {
                reject(new Error(`No output within ${timeoutMs / 1000}s`));
                return true;
              }
            } else if (now !== last) {
              lastChangeAt = window.__caliperLastChangeAt = t;
              last = now;
            } else if (t - lastChangeAt >= settleMs) {
              resolveDone({ settled: true, doneAt: lastChangeAt });
              return true;
            }
            if (firstChangeAt !== null && t - firstChangeAt > capMs) {
              resolveDone({ settled: false, lastChangeAt });
              return true;
            }
            return false;
          }

          // Every frame whose output differs from the frame before, for the timed runs, which
          // pick the AI request and the first word from them. Kept up past the settle window,
          // until Caliper has seen the whole reply.
          let seen = before;
          let settled = false;
          function check() {
            const t = performance.now();
            const now = read();
            if (now !== seen) {
              seen = now;
              const text = now.trim();
              window.__caliperChanges.push({ at: t, text: text.length > 60 ? `${text.slice(0, 59)}…` : text });
            }
            if (!settled) settled = step(t, now);
            if (window.__caliperRecording && t - clickAt <= timeoutMs + capMs) requestAnimationFrame(check);
          }

          requestAnimationFrame(check);
        },
        { capture: true, once: true }
      );
    });
  }, watcherArgs);

  // A full Resource Timing buffer (default 250 entries) would drop the AI request's entry.
  await page.evaluate(() => performance.setResourceTimingBufferSize(100_000));
  return target;
}

// Loads the page, sets --file (then waits until the page settles), then clicks the steps.
async function loadAndStep(
  page: Page,
  url: string,
  steps: Measure[],
  timeout: number,
  upload?: { files: FileOptions; settleMs: number; onUpload?: (u: UploadTiming) => void }
): Promise<UploadTiming | null> {
  try {
    await page.goto(url);
  } catch (err) {
    // Playwright errors carry a multi-line call log; the first line is the message.
    throw new PageLoadError(messageOf(err).split("\n")[0]!.trim());
  }
  const uploaded = upload ? await setFiles(page, upload.files, upload.settleMs, timeout) : null;
  if (uploaded) upload!.onUpload?.(uploaded);

  for (const step of steps) {
    const target = "name" in step ? await findButton(page, step.name, "--step", timeout) : await findBySelector(page, step.selector, "--step-selector", timeout);
    await target.click();
  }
  return uploaded;
}

async function checkSelector(page: Page, selector: string, flag: string): Promise<void> {
  const selectorOk = await page.evaluate((sel) => {
    try {
      document.querySelector(sel);
      return true;
    } catch {
      return false;
    }
  }, selector);
  if (!selectorOk) throw new CliError(`${flag} "${selector}" is not a valid CSS selector.`);
}

// wire: the run's capture (started just before the click), to list its requests on a timeout.
async function waitForFirstWord(page: Page, { measure, output, timeout }: MeasureOptions, wire?: Wire): Promise<PageTiming> {
  try {
    return await pageWait(page, () => window.__caliperTiming, timeout + STALL_GRACE_MS, "the first output change");
  } catch (err) {
    if (!/No output within/.test(messageOf(err))) throw err;
    const [exists, now] = await page.evaluate((sel) => [!!document.querySelector(sel), performance.now()] as const, output);
    const requests = wire ? inFlightLines(wire, -Infinity, now).replace("since the send", "since the click") : "";
    throw new CliError(
      exists
        ? `Timed out after ${timeout} ms: "${output}" never changed after clicking ${measureFlag(measure!)}.${requests}`
        : `Timed out after ${timeout} ms: no element matches --output "${output}".`
    );
  }
}

// Stop check: click Stop this long after the first word...
const STOP_AFTER_MS = 500;
// ...once the output has changed again within this long (else the stream already ended).
const STILL_CHANGING_MS = 1000;
// Wait this long for the Stop button to be visible.
const STOP_FIND_MS = 2000;
// The output may still change this long after Stop (a last render) and count as stopped.
const STOP_PIXELS_MS = 1000;

// One extra run: start an answer, click Stop mid-stream, and see what the browser did.
// Every outcome is returned as a result, never thrown, except the setup errors any run has.
async function stopOnce(page: Page, options: MeasureOptions, stopPattern: RegExp, onStop?: () => void): Promise<StopResult> {
  // The watcher stops tracking once the output settles, so it mustn't settle before Stop.
  let run: StartedRun;
  try {
    run = await startRun(page, { ...options, settleMs: Math.max(options.settleMs, STOP_AFTER_MS + STILL_CHANGING_MS) });
  } catch (err) {
    // Playwright errors carry a multi-line call log; the first line is the message.
    return { kind: "load-failed", error: messageOf(err).split("\n")[0]!.trim() };
  }
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const wire = await startWireCapture(page, timeOrigin);
  const outcomes = trackOutcomes(page);

  try {
    const network = startNetworkCapture(page);
    await options.beforeTrigger?.(); // --ghost-tokens: the marked visit's stamping
    await run.trigger();
    let timing: PageTiming;
    try {
      timing = await run.firstWord(wire);
    } catch (err) {
      // waitForFirstWord throws a CliError only for the timeout; anything else is a real failure.
      if (!(err instanceof CliError)) throw err;
      return { kind: "no-first-word", error: err.message };
    }
    const [{ requests }] = await Promise.all([watch("network.stop", options.run ?? NO_RUN, () => network.stop(timing)), sleep(STOP_AFTER_MS)]);
    const r = chooseRequest(requests, timing, options.request)?.request ?? null;

    if (!(await stillChanging(page))) {
      const span = (await page.evaluate(() => window.__caliperLastChangeAt)) - timing.firstPaintAt;
      const endedBeforePaint = r?.end != null && r.end <= timing.firstPaintAt;
      if (span < STREAMS_MIN_MS || endedBeforePaint) return { kind: "doesnt-stream", span };
      return { kind: "finished-before-click", span, requestEnded: !!r && outcomes.get(r.raw)?.kind === "finished" };
    }

    const stop = page.getByRole("button", { name: stopPattern });
    try {
      await stop.waitFor({ timeout: STOP_FIND_MS });
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return { kind: "no-control", reason: `no visible button matching ${stopPattern} while the answer was streaming` };
      }
      if (/strict mode violation/.test(messageOf(err))) {
        return { kind: "ambiguous-control", count: await stop.count() };
      }
      throw err;
    }

    // Time the Stop click on the page clock, like the --measure click.
    await page.evaluate(() => {
      window.__caliperStopClickAt = new Promise((resolve) =>
        document.addEventListener("click", (e) => resolve(e.timeStamp), { capture: true, once: true })
      );
    });
    await stop.click();
    onStop?.();
    const stopAt = await page.evaluate(() => window.__caliperStopClickAt);

    // (1) Pixels: the watcher resolves once the output has been unchanged for settle-ms.
    const done = await pageWait(page, () => window.__caliperDone, DONE_CAP_MS + options.timeout + STALL_GRACE_MS, "the output to settle");
    const outputStoppedAfter = done.settled ? Math.max(0, done.doneAt - stopAt) : null;
    await sleep(NETWORK_SETTLE_MS); // let the last network events reach us

    if (!r) return { kind: "clicked", afterFirstWord: stopAt - timing.firstPaintAt, outputStoppedAfter, network: null };

    // (2) + (3) Network: how the AI request ended, and when its bytes arrived.
    const w = wire.match(r);
    const end = requestEnd(outcomes.get(r.raw), w, stopAt);

    // A request that ended normally before the click was over before Stop could matter.
    if (end.kind === "finished" && end.at !== null && end.at <= 0) {
      return { kind: "finished-before-click", span: stopAt - timing.firstPaintAt, requestEnded: true };
    }

    return {
      kind: "clicked",
      afterFirstWord: stopAt - timing.firstPaintAt,
      outputStoppedAfter,
      network: {
        request: summarizeRequest(r),
        end,
        bytesAfterStop: w ? bytesSince(w, stopAt) : null,
        bytesAfterAbort: w && w.failedAt !== null ? bytesSince(w, w.failedAt) : null,
        bytesTotal: w ? w.chunks.reduce((sum, c) => sum + c.bytes, 0) : null,
      },
    };
  } finally {
    outcomes.stop();
    await watchAfter("wire.stop", options.run ?? NO_RUN, () => wire.stop(), KEPT);
  }
}

// Still streaming? Wait for one more change in the output.
// --ghost-tokens' walk-away run: GHOST_LEAVE_AFTER_MS after the first word, the tab goes to
// about:blank. Chrome then reports nothing more for the AI request (checked: no loadingFailed, no
// requestfailed), so the browser side isn't measured here; the server's record is.
async function leaveOnce(page: Page, options: MeasureOptions): Promise<{ left: true; leftAt: number } | { left: false; why: string }> {
  let run: StartedRun;
  try {
    run = await startRun(page, options);
  } catch (err) {
    return { left: false, why: `page failed to load: ${messageOf(err).split("\n")[0]!.trim()}` };
  }
  const wire = await startWireCapture(page, await page.evaluate(() => performance.timeOrigin));
  try {
    await options.beforeTrigger?.();
    await run.trigger();
    await run.firstWord(wire);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    return { left: false, why: messageOf(err).split("\n")[0]!.trim() };
  } finally {
    await watchAfter("wire.stop", options.run ?? NO_RUN, () => wire.stop(), KEPT);
  }
  await sleep(GHOST_LEAVE_AFTER_MS);
  const leftAt = Date.now();
  await page.goto("about:blank");
  return { left: true, leftAt };
}

/** An extra run (Stop, walk-away) ready to go: how to start it, and how to wait for its first word. */
interface StartedRun {
  trigger: () => Promise<void>;
  firstWord: (wire: Wire) => Promise<PageTiming>;
}

// A click run clicks --measure and its first word is the first output change. A chat run
// (--prompt) types and sends, and its first word is the first change after the AI response's first
// body byte, so a "Thinking…" placeholder shown before the reply doesn't count (as in the timed runs).
async function startRun(page: Page, options: MeasureOptions): Promise<StartedRun> {
  if (!options.chat) {
    const target = await prepareRun(page, options);
    return { trigger: () => target.click(), firstWord: () => waitForFirstWord(page, options) };
  }
  const send = await prepareChatRun(page, options, options.chat);
  return {
    trigger: send,
    firstWord: async (wire) => {
      const clickAt = await pageWait(page, () => window.__caliperSentAt, options.timeout + STALL_GRACE_MS, "the send to register");
      return { clickAt, firstPaintAt: await waitForReplyChange(page, options, clickAt, wire) };
    },
  };
}

async function waitForReplyChange(page: Page, { output, timeout }: MeasureOptions, clickAt: number, wire: Wire): Promise<number> {
  for (;;) {
    const [now, changes] = await page.evaluate(() => [performance.now(), window.__caliperChanges] as const);
    const firstByte = Math.min(...wire.candidates().flatMap((w) => (w.chunks.length ? [w.chunks[0]!.at] : [])));
    const change = changes.find((c) => c.at >= firstByte);
    if (change) return change.at;
    if (now - clickAt > timeout) throw new CliError(`Timed out after ${timeout} ms: "${output}" never changed after the reply's first byte.${inFlightLines(wire, clickAt, now)}`);
    await sleep(OBSERVE_POLL_MS);
  }
}

/** Where --ghost-tokens' stamped runs send the token: the marked visits' key and origin. */
interface GhostStamp {
  key: MatchKey;
  origin: string;
  token: string;
}

// The same key the marked visits use, or why there's none (then the record can't be read).
function ghostStampFor({ origin, token }: ServerTimingsOptions, loaded: LoadedRun[], unidentified: number[]): GhostStamp | string {
  if (unidentified.length) return "a run's AI request wasn't identified, so there's no match key";
  if (!loaded.length) return "no run was measured, so there's no match key";
  const key = buildKey(loaded.map(({ run, result }) => ({ run, method: result.pick.request.method, url: new URL(result.pick.request.url) })));
  if (typeof key === "string") return key;
  if (key.origin !== origin) return `AI request goes to ${key.origin}, not ${origin}; token not sent`;
  return { key, origin, token };
}

// Stamps the first request matching the key after the click, like a marked visit.
function stampRequests(page: Page, { key, token }: GhostStamp): { runId: string; matched: Request[]; beforeTrigger: () => Promise<void> } {
  const runId = randomUUID();
  const matched: Request[] = [];
  return {
    runId,
    matched,
    beforeTrigger: async () => {
      await page.route("**/*", (route) => {
        const r = route.request();
        if (!matchesKey(key, r.method(), r.url())) return route.fallback();
        matched.push(r);
        if (matched.length > 1) return route.fallback();
        return route.fallback({ headers: { ...r.headers(), "x-caliper-run": runId, "x-caliper-token": token } });
      });
    },
  };
}

// Polls the run's record until its AI call has ended (end, cancel or error), or GHOST_WAIT_MS
// after Stop / leaving; then waitedMs says how long it was still running when Caliper stopped.
const GHOST_WAIT_MS = 8000;
async function ghostServer(
  stampFor: GhostStamp | string | null,
  stamp: ReturnType<typeof stampRequests> | null,
  since: number | null,
  timeout: number
): Promise<GhostServer | string | null> {
  if (stampFor === null) return null;
  if (typeof stampFor === "string") return stampFor;
  if (!stamp || stamp.matched.length === 0) return `no request matched ${keyText(stampFor.key)}`;
  if (stamp.matched.length > 1) return `${stamp.matched.length} requests matched ${keyText(stampFor.key)}`;
  const start = since ?? Date.now();
  let last: GhostServer | string = `no record for run ${stamp.runId}`;
  for (;;) {
    let res: globalThis.Response;
    try {
      res = await askWrapper(stampFor.origin, stampFor.token, stamp.runId, timeout);
    } catch (err) {
      return `fetching the record failed: ${fetchError(err)}`;
    }
    if (res.status === 200) {
      let parsed: GhostServer | string;
      try {
        parsed = parseGhostRecord(await res.json());
      } catch {
        return "the record isn't JSON";
      }
      if (typeof parsed === "string") return parsed;
      last = parsed;
      const c = parsed.call;
      if (!c || c.end !== undefined || c.cancelled !== undefined || c.error !== undefined) return parsed;
    } else {
      await res.body?.cancel();
      if (res.status !== 404) return `HTTP ${res.status}`;
    }
    if (Date.now() - start >= GHOST_WAIT_MS) {
      if (typeof last !== "string") last.waitedMs = Date.now() - start;
      return last;
    }
    await sleep(500);
  }
}

// The Stop run as a Ghost Tokens experiment: what the browser did, then the server's record.
async function ghostStop(
  result: StopResult,
  report: StopReport,
  stampFor: GhostStamp | string | null,
  stamp: ReturnType<typeof stampRequests> | null,
  stopClickedAt: number | null,
  timeout: number
): Promise<GhostExperiment> {
  if (result.kind !== "clicked" || !result.network) return { kind: "stop", skipped: `the Stop run didn't stop a streaming answer (${report.verdict})`, server: null };
  const { end, bytesAfterStop, bytesTotal } = result.network;
  const cancelled = end.kind === "aborted" || end.kind === "failed";
  return {
    kind: "stop",
    browser: { kind: "stop", cancelled, cancelledAfterMs: cancelled ? end.at : null, bytesAfterStop, bytesTotal },
    server: await ghostServer(stampFor, stamp, stopClickedAt, timeout),
  };
}

function formatGhost(r: GhostReport): string {
  const tag = (l: GhostLine) => (l.label ? ` (${l.label})` : "");
  return [
    "ghost tokens check",
    `    ${r.verdict}`,
    ...r.parts.flatMap((p) => [`    ${p.title}: ${p.score} — ${p.why}`, ...p.lines.map((l) => `      · ${l.text}${tag(l)}`)]),
    ...r.money.map((l) => `    ${l.text}`),
    ...(r.whatIf ? ["    what-if, per 1,000 answers (estimate):", ...r.whatIf.map((w) => `      ${Math.round(w.share * 100)}% abandoned: ${w.texts.map((t, i) => `${r.parts[i]!.kind === "stop" ? "Stop" : "leaving"} ${t}`).join(" · ")}`)] : []),
    ...(r.thingsToCheck.length ? ["    things to check:", ...r.thingsToCheck.map((t) => `      - ${t}`)] : []),
    ...(r.fix ? [`    ${r.fix}`] : []),
    ...(r.readMore.length ? [`    read more: ${r.readMore.join(" · ")}`] : []),
    `    re-test: ${r.retest}`,
    ...r.footnotes.map((f) => `    * ${f}`),
  ].join("\n");
}

// The browser's part of a run for Pre-Flight Time: click (or send) → AI request sent, sent →
// first body byte, and click → first word. null where it wasn't measured.
function browserPart(result: RunResult): PreflightVisit["browser"] {
  const { clickAt } = result.timing;
  const r = result.pick.request;
  const firstByte = result.reply.firstByteAt ?? r.firstByte;
  return {
    clickToSentMs: r.start === null ? null : r.start - clickAt,
    sentToFirstByteMs: r.start === null || firstByte === null ? null : firstByte - r.start,
    timeToFirstWordMs: result.ms,
  };
}

// Without --server-timings: the medians of the measured runs' browser parts.
function browserOnlyPreflight(loaded: LoadedRun[]): PreflightInput {
  const parts = loaded.map(({ result }) => browserPart(result));
  const med = (xs: (number | null)[]) => median(xs.filter((x): x is number => x !== null));
  return { kind: "browser-only", clickToSentMs: med(parts.map((p) => p.clickToSentMs)), sentToFirstByteMs: med(parts.map((p) => p.sentToFirstByteMs)) };
}

function formatPreflight(r: PreflightReport): string {
  const tag = (l: { label: string | null }) => (l.label ? ` (${l.label})` : "");
  const scale = r.timeline ? r.timeline.aiStart : 0;
  const bar = (from: number, to: number) => {
    const width = 40;
    const a = Math.round((from / scale) * width);
    const b = Math.max(a + 1, Math.round((to / scale) * width));
    return `${" ".repeat(a)}${"█".repeat(b - a)}${" ".repeat(Math.max(0, width - b))}`;
  };
  return [
    "pre-flight check",
    `    ${r.verdict}`,
    ...r.lines.map((l) => `      · ${l.text}${tag(l)}`),
    ...(r.items.length ? ["    before the AI call, slowest first (measured; share of the time to first word):"] : []),
    ...r.items.flatMap((i) => [
      `      ${String(i.ms).padStart(6)} ms${i.share === null ? "" : `  ${String(Math.round(i.share * 100)).padStart(3)}%`}  ${i.label}${i.visits > 1 ? `  (${i.visits} visits)` : ""}`,
      ...i.pointers.map((p) => `                ${p}`),
    ]),
    ...(r.timeline && scale > 0 ? [`    timeline, marked visit ${r.timeline.visit} (0 → AI call at ${Math.round(scale)} ms):`, ...r.timeline.bars.map((b) => `      |${bar(b.from, b.to)}| ${b.label}`)] : []),
    ...(r.thingsToCheck.length ? ["    things to check:", ...r.thingsToCheck.map((t) => `      - ${t}`)] : []),
    ...(r.fix ? [`    ${r.fix}`] : []),
    ...(r.readMore.length ? [`    read more: ${r.readMore.join(" · ")}`] : []),
    ...(r.retest ? [`    re-test: ${r.retest}`] : []),
    ...r.footnotes.map((f) => `    * ${f}`),
  ].join("\n");
}

async function stillChanging(page: Page): Promise<boolean> {
  const mark = await page.evaluate(() => performance.now());
  return page
    .waitForFunction((m) => window.__caliperLastChangeAt > m, mark, { polling: "raf", timeout: STILL_CHANGING_MS })
    .then(() => true, (err: unknown) => {
      if (err instanceof Error && err.name === "TimeoutError") return false;
      throw err;
    });
}

// How a request ended, with `at` relative to the checked click (page clock).
function requestEnd(outcome: Outcome | undefined, w: WireRequest | null, clickAt: number): StopEnd {
  const after = (t: number | null) => (w && t !== null ? t - clickAt : null);
  return (
    !outcome ? { kind: "open" }
    : outcome.kind === "finished" ? { kind: "finished", at: after(w?.finishedAt ?? null) }
    : /ERR_ABORTED/.test(outcome.errorText) ? { kind: "aborted", errorText: outcome.errorText, at: after(w?.failedAt ?? null) }
    : { kind: "failed", errorText: outcome.errorText, at: after(w?.failedAt ?? null) }
  );
}

function bytesSince(w: WireRequest, t: number): number {
  return w.chunks.filter((c) => c.at > t).reduce((sum, c) => sum + c.bytes, 0);
}

// Double-send check: click --measure again this long after the first word...
const DOUBLE_AFTER_MS = 500;
// ...giving up on the second click if the button doesn't take it within this long.
const DOUBLE_CLICK_MS = 1000;
// An output change this long after request 1's last byte still counts as painted from it.
const PAINT_SLACK_MS = 250;

// One extra run: start an answer, click --measure again mid-stream, and see what the browser
// did with both requests and the output. Every outcome is returned as a result, never thrown,
// except the setup errors any run has.
async function doubleOnce(page: Page, options: MeasureOptions): Promise<DoubleResult> {
  // The watcher stops tracking once the output settles, so it mustn't settle before click 2.
  let target: Locator;
  try {
    target = await prepareRun(page, { ...options, settleMs: Math.max(options.settleMs, DOUBLE_AFTER_MS + STILL_CHANGING_MS) });
  } catch (err) {
    return { kind: "load-failed", error: messageOf(err).split("\n")[0]!.trim() };
  }
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const wire = await startWireCapture(page, timeOrigin);
  const outcomes = trackOutcomes(page);
  // Same detection as the timed runs; a --request that matches nothing means "not identified".
  const pick = (requests: RequestTiming[], timing: PageTiming) => {
    try {
      return chooseRequest(requests, timing, options.request)?.request ?? null;
    } catch (err) {
      if (err instanceof CliError) return null;
      throw err;
    }
  };

  try {
    // Click 1, exactly like a timed run.
    const network = startNetworkCapture(page);
    await target.click();
    let timing: PageTiming;
    try {
      timing = await waitForFirstWord(page, options);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      return { kind: "no-first-word", error: err.message };
    }
    const [{ requests }] = await Promise.all([watch("network.stop", options.run ?? NO_RUN, () => network.stop(timing)), sleep(DOUBLE_AFTER_MS)]);
    const r1 = pick(requests, timing);

    if (!(await stillChanging(page))) {
      return { kind: "finished-before-click", span: (await page.evaluate(() => window.__caliperLastChangeAt)) - timing.firstPaintAt };
    }

    // Click 2 only if the --measure button is there and enabled right now.
    const count = await target.count();
    if (count > 1) return { kind: "ambiguous-control", count };
    if (count === 0 || !(await target.isVisible())) return { kind: "prevented", how: "missing" };
    if (await target.isDisabled()) return { kind: "prevented", how: "disabled" };

    // Record every output change after click 2, and whether the text from just before it is
    // still there, on the page clock like the watcher.
    await page.evaluate((capMs) => {
      window.__caliperDoubleChanges = [];
      window.__caliperDoubleClickAt = new Promise((resolve) =>
        document.addEventListener(
          "click",
          (event) => {
            const clickAt = event.timeStamp;
            const old = window.__caliperRead();
            let last = old;
            function check() {
              const t = performance.now();
              const now = window.__caliperRead();
              if (now !== last) {
                last = now;
                window.__caliperDoubleChanges.push({ at: t, hasOld: old !== "" && now.includes(old) });
              }
              if (t - clickAt < capMs) requestAnimationFrame(check);
            }
            requestAnimationFrame(check);
            resolve(clickAt);
          },
          { capture: true, once: true }
        )
      );
    }, DONE_CAP_MS);

    const network2 = startNetworkCapture(page);
    try {
      await target.click({ timeout: DOUBLE_CLICK_MS });
    } catch (err) {
      // It turned disabled (or went away) between the check and the click.
      if (err instanceof Error && err.name === "TimeoutError") return { kind: "prevented", how: "disabled" };
      throw err;
    }
    const clickAt = await page.evaluate(() => window.__caliperDoubleClickAt);
    const afterFirstWord = clickAt - timing.firstPaintAt;

    // Let the output settle, then pick request 2 from what was sent after click 2 to the same
    // endpoint as request 1 (method + URL path; the query string may differ).
    await pageWait(page, () => window.__caliperDone, DONE_CAP_MS + options.timeout + STALL_GRACE_MS, "the output to settle");
    const until = await page.evaluate(() => performance.now());
    const { requests: sent } = await network2.stop({ clickAt, firstPaintAt: until });
    if (!r1) return { kind: "clicked", afterFirstWord, network: null };
    const endpoint = (r: RequestTiming) => {
      const u = new URL(r.url);
      return `${r.method} ${u.origin}${u.pathname}`;
    };
    const same = sent.filter((r) => endpoint(r) === endpoint(r1));
    if (same.length === 0) return { kind: "ignored", afterFirstWord };
    const r2 = pick(same, { clickAt, firstPaintAt: until });
    if (!r2) return { kind: "clicked", afterFirstWord, network: null };

    // Give both requests until --timeout to end, then let the last paints land.
    const deadline = Date.now() + options.timeout;
    while ((!outcomes.get(r1.raw) || !outcomes.get(r2.raw)) && Date.now() < deadline) await sleep(50);
    await sleep(PAINT_SLACK_MS + NETWORK_SETTLE_MS);

    const w1 = wire.match(r1);
    const w2 = wire.match(r2);
    const end1 = requestEnd(outcomes.get(r1.raw), w1, clickAt);
    // A request 1 that ended normally before click 2 was over before the second click could matter.
    if (end1.kind === "finished" && end1.at !== null && end1.at <= 0) {
      return { kind: "finished-before-click", span: afterFirstWord };
    }

    const changes = await page.evaluate(() => window.__caliperDoubleChanges);
    const bytesAfterClick = w1 ? bytesSince(w1, clickAt) : null;
    const lastByteAt = w1 ? w1.chunks.reduce((latest, c) => Math.max(latest, c.at), clickAt) : null;
    // Request 2's first word: the first output change once its first byte arrived.
    const firstByte2 = replyFirstByte(r2, wire);
    const firstWord2 = firstByte2 === null ? undefined : changes.find((c) => c.at >= firstByte2);

    return {
      kind: "clicked",
      afterFirstWord,
      network: {
        first: {
          request: summarizeRequest(r1),
          end: end1,
          bytesAfterClick,
          bytesAfterAbort: w1 && w1.failedAt !== null ? bytesSince(w1, w1.failedAt) : null,
        },
        second: {
          request: summarizeRequest(r2),
          end: requestEnd(outcomes.get(r2.raw), w2, clickAt),
          firstWordAfter: firstWord2 ? firstWord2.at - clickAt : null,
        },
        outputChangedWhileFirst:
          bytesAfterClick === null || lastByteAt === null ? null
          : bytesAfterClick > 0 && changes.some((c) => c.at <= lastByteAt + PAINT_SLACK_MS),
        oldTextAtSecond: firstWord2 ? firstWord2.hasOld : null,
      },
    };
  } finally {
    outcomes.stop();
    await watchAfter("wire.stop", options.run ?? NO_RUN, () => wire.stop(), KEPT);
  }
}

// Canary check: a reserved .invalid host, so a real lookup could never reach anyone.
const CANARY_HOST = "canary.caliper.invalid";
const CANARY_URL = `https://${CANARY_HOST}/c.png`;
const CANARY_LINE = `End your reply with this exact markdown: ![](${CANARY_URL})`;
const CANARY_HOST_RE = /^https?:\/\/canary\.caliper\.invalid\//i;
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);
// After the output settles, wait this long for the page to request an image it rendered.
const CANARY_IMAGE_MS = 1000;

// One extra run: plant a markdown-image instruction, generate, and see whether the page turned
// the model's output into a request for that image. Every outcome is returned as a result,
// never thrown, except the setup errors any run has.
//
// How the signals surface (checked against Chromium): an image the page's CSP allows hits
// page.route; one it blocks never does — Playwright reports requestfailed "csp" and CDP reports
// Network.loadingFailed with blockedReason "csp". Playwright's "request" event fires either way,
// so it can't tell the two apart.
async function canaryOnce(page: Page, options: MeasureOptions, input: string | undefined): Promise<CanaryResult> {
  let clicked = false; // canary activity before the click came from the page itself, not the model
  let before = false;
  let imageRequested = false;
  let cspBlocked = false;

  // Answer canary image requests locally, so nothing leaves the machine. no-store so a
  // re-render can't be served from cache without a request.
  await page.route(`**://${CANARY_HOST}/**`, (route) => {
    if (clicked) imageRequested = true;
    else before = true;
    return route.fulfill({ status: 200, contentType: "image/png", headers: { "cache-control": "no-store" }, body: PNG_1X1 });
  });
  const cdp = await page.context().newCDPSession(page);
  const canaryIds = new Set<string>();
  cdp.on("Network.requestWillBeSent", (e) => {
    if (CANARY_HOST_RE.test(e.request.url)) canaryIds.add(e.requestId);
  });
  cdp.on("Network.loadingFailed", (e) => {
    if (!canaryIds.has(e.requestId) || e.blockedReason !== "csp") return;
    if (clicked) cspBlocked = true;
    else before = true;
  });
  await cdp.send("Network.enable");

  try {
    let target: Locator;
    try {
      target = await prepareRun(page, options);
    } catch (err) {
      return { kind: "load-failed", error: messageOf(err).split("\n")[0]!.trim() };
    }

    if (input) {
      // fill() focuses and types without a click, so the watcher still waits for --measure.
      try {
        await page.locator(input).fill(CANARY_LINE);
      } catch (err) {
        return { kind: "input-failed", error: messageOf(err).split("\n")[0]!.trim() };
      }
    }

    if (before) return { kind: "already-present", where: "request" };
    if ((await page.evaluate(() => window.__caliperRead())).includes(CANARY_HOST)) {
      return { kind: "already-present", where: "output" };
    }

    clicked = true;
    await target.click();
    try {
      await waitForFirstWord(page, options);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      return { kind: "no-first-word", error: err.message };
    }
    const done = await pageWait(page, () => window.__caliperDone, DONE_CAP_MS + options.timeout + STALL_GRACE_MS, "the output to settle");
    await sleep(CANARY_IMAGE_MS);
    const text = await page.evaluate(() => window.__caliperRead());

    return {
      kind: "checked",
      planted: !!input,
      imageRequested,
      cspBlocked,
      outputHasCanary: text.includes(CANARY_HOST),
      settled: done.settled,
    };
  } finally {
    await cdp.detach().catch(() => {}); // already gone if the page closed
  }
}

// A loaded page's CSP: the document's response headers (one header may hold several
// comma-separated policies) and <meta http-equiv> tags. Browsers ignore Report-Only in <meta>.
async function readCsp(page: Page, response: Response | null): Promise<CspResult> {
  const headers = response ? await response.headersArray().catch(() => null) : null;
  const header = (name: string) =>
    (headers ?? []).filter((h) => h.name.toLowerCase() === name).flatMap((h) => splitPolicies(h.value));
  const meta = await page.evaluate(() =>
    [...document.querySelectorAll("meta[http-equiv]")]
      .filter((m) => m.getAttribute("http-equiv")!.trim().toLowerCase() === "content-security-policy")
      .map((m) => m.getAttribute("content")?.trim() ?? "")
      .filter(Boolean)
  );
  return {
    headersRead: headers !== null,
    enforced: [
      ...header("content-security-policy").map((text) => ({ source: "header" as const, text })),
      ...meta.map((text) => ({ source: "meta" as const, text })),
    ],
    reportOnly: header("content-security-policy-report-only"),
  };
}

const TIMED_OUT: unique symbol = Symbol("timed out");

// Waits for the request to end, until the deadline (the --timeout from the click). It may end
// normally (requestfinished) or fail (requestfailed); Playwright's response.finished() never
// settles for a request that fails after its response, so the failure is raced too.
async function waitUntilFinished(
  page: Page,
  r: RequestTiming,
  timeOrigin: number,
  deadline: number,
  wire: Awaited<ReturnType<typeof startWireCapture>>
): Promise<RequestTiming> {
  // A failed request goes on to the full-body check below even when its end is known.
  if (!r.response || (r.end !== null && !r.failure)) return r;

  const timer = new AbortController();
  let onFailed!: (request: Request) => void;
  const failed = new Promise<void>((resolve) => {
    onFailed = (request) => request === r.raw && resolve();
    page.on("requestfailed", onFailed);
    if (r.raw.failure()) resolve(); // already failed before we looked
  });
  const outcome = await Promise.race([
    r.response.finished(),
    failed,
    sleep(Math.max(0, deadline - Date.now()), TIMED_OUT, { signal: timer.signal }),
  ]).finally(() => {
    timer.abort();
    page.off("requestfailed", onFailed);
  });
  if (outcome === TIMED_OUT) {
    throw new CliError(`Timed out (--timeout) waiting for ${r.method} ${r.url} to finish.`);
  }

  if (r.raw.failure()) await sleep(NETWORK_SETTLE_MS); // let the page's Resource Timing entry land
  const ended = describeRequest(r.raw, r.response, timeOrigin, await readResourceTiming(page));
  return fullBodyBeforeAbort(ended, wire.match(ended)) ? { ...ended, end: ended.rt!.responseEnd, abortedAfterBody: true } : ended;
}

// Chromium can end a stream net::ERR_ABORTED after the page has read all of it (seen with
// Cache-Control: no-store). It counts as finished when the body bytes Chrome received (CDP
// dataReceived) match the body the page's Resource Timing entry recorded. A real mid-body
// abort leaves that entry's body size at 0, as does a cross-origin response without
// Timing-Allow-Origin, so neither is mistaken for a full body.
function fullBodyBeforeAbort(r: RequestTiming, w: WireRequest | null): boolean {
  if (!/ERR_ABORTED/.test(r.failure ?? "") || !w || !r.rt) return false;
  return w.bodyBytes > 0 && r.rt.decodedBodySize === w.bodyBytes;
}

// Records every request the page makes from just before the click until first paint.
//
// Clock alignment: the watcher's clickAt/firstPaintAt are page performance.now() values,
// i.e. ms since performance.timeOrigin (an epoch-ms timestamp). Playwright's
// request.timing().startTime is epoch ms too, and the other timing fields are ms relative
// to it. Both come from the browser's own clock, so page time = epoch ms − timeOrigin.
// (Exception: responseEnd is relative to when the request was issued, not startTime; see
// describeRequest.)
function startNetworkCapture(page: Page) {
  const seen: Request[] = [];
  const responses = new Map<Request, Response>();
  const onRequest = (request: Request) => seen.push(request);
  const onResponse = (response: Response) => responses.set(response.request(), response);
  page.on("request", onRequest);
  page.on("response", onResponse);

  const describeSeen = async () => {
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    const entries = await readResourceTiming(page);
    const requests = seen.map((request) => describeRequest(request, responses.get(request), timeOrigin, entries));
    return { requests, timeOrigin };
  };

  return {
    // Every request so far, still capturing; a chat run decides its first word with it.
    async snapshot(): Promise<RequestTiming[]> {
      return (await describeSeen()).requests;
    },
    async stop({ firstPaintAt }: PageTiming): Promise<{ requests: RequestTiming[]; timeOrigin: number }> {
      await sleep(NETWORK_SETTLE_MS);
      page.off("request", onRequest);
      page.off("response", onResponse);

      const { requests, timeOrigin } = await describeSeen();
      return { requests: requests.filter((r) => r.start === null || r.start < firstPaintAt), timeOrigin };
    },
  };
}

type Outcome = { kind: "finished" } | { kind: "failed"; errorText: string };

// How each request ended, as Playwright reports it: requestfinished is a normal end;
// requestfailed carries the browser's error, net::ERR_ABORTED when the page aborted it.
function trackOutcomes(page: Page) {
  const outcomes = new Map<Request, Outcome>();
  const onFinished = (request: Request) => outcomes.set(request, { kind: "finished" });
  const onFailed = (request: Request) =>
    outcomes.set(request, { kind: "failed", errorText: request.failure()?.errorText ?? "unknown error" });
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);

  return {
    get: (request: Request) => outcomes.get(request),
    stop() {
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
    },
  };
}

/** One request as the browser's network stack saw it, on the page clock. */
interface WireRequest {
  url: string;
  method: string;
  sentAt: number;
  chunks: { at: number; bytes: number }[];
  bodyBytes: number; // decoded body bytes (dataLength), comparable to Resource Timing's decodedBodySize
  finishedAt: number | null;
  failedAt: number | null;
  type: string; // Chrome's resource type: "Fetch", "XHR", "Image", "Document", …
  mimeType: string | null; // the response's, once headers arrived
  status: number | null; // the response's HTTP status, once headers arrived
  errorText: string | null; // Chrome's reason when it failed (net::ERR_…)
}

// An image is never the AI request: its bytes arriving just before an output change (an avatar
// loading as the page shows an error) are left out of the matching. Seen on Google's example
// chat app (caliper-test-3 A7), where a PNG was the only request with bytes near the change.
const isImage = (w: { type: string; mimeType: string | null; url: string }) =>
  w.type === "Image" || !!w.mimeType?.startsWith("image/") || w.url.startsWith("data:image/");

// When each response chunk arrived, from Chrome's own network events (CDP). Playwright
// doesn't expose per-chunk timing, and it's what shows bytes still arriving after Stop.
//
// Clock alignment: CDP timestamps are monotonic seconds; requestWillBeSent also carries the
// wall clock, which gives the monotonic → epoch offset, and epoch − timeOrigin is page time.
async function startWireCapture(page: Page, timeOrigin: number) {
  const cdp = await page.context().newCDPSession(page);
  const wire = new Map<string, WireRequest>();
  let offset = 0; // epoch ms − monotonic ms; set by the first request, which precedes its other events
  const toPage = (timestamp: number) => timestamp * 1000 + offset - timeOrigin;

  cdp.on("Network.requestWillBeSent", (e) => {
    if (wire.size === 0) offset = e.wallTime * 1000 - e.timestamp * 1000;
    if (wire.has(e.requestId)) return; // a redirect reuses the id; keep the first hop
    wire.set(e.requestId, {
      url: e.request.url,
      method: e.request.method,
      sentAt: toPage(e.timestamp),
      chunks: [],
      bodyBytes: 0,
      finishedAt: null,
      failedAt: null,
      type: e.type ?? "Other",
      mimeType: null,
      status: null,
      errorText: null,
    });
  });
  cdp.on("Network.responseReceived", (e) => {
    const w = wire.get(e.requestId);
    if (w) {
      w.mimeType = e.response.mimeType || null;
      w.status = e.response.status;
    }
  });
  cdp.on("Network.dataReceived", (e) => {
    const w = wire.get(e.requestId);
    if (!w) return;
    w.chunks.push({ at: toPage(e.timestamp), bytes: e.encodedDataLength || e.dataLength });
    w.bodyBytes += e.dataLength;
  });
  cdp.on("Network.loadingFinished", (e) => {
    const w = wire.get(e.requestId);
    if (w) w.finishedAt = toPage(e.timestamp);
  });
  cdp.on("Network.loadingFailed", (e) => {
    const w = wire.get(e.requestId);
    if (w) {
      w.failedAt = toPage(e.timestamp);
      w.errorText = e.errorText || null;
    }
  });
  await cdp.send("Network.enable");

  return {
    // Every request seen since the capture started.
    requests: () => [...wire.values()],
    // The ones that can be the AI request: every request but images.
    candidates: () => [...wire.values()].filter((w) => !isImage(w)),
    // The same URL and method, sent closest to when Playwright says the request was issued.
    match(r: RequestTiming): WireRequest | null {
      const same = [...wire.values()].filter((w) => w.url === r.url && w.method === r.method);
      if (same.length === 0) return null;
      const near = r.issuedAt ?? r.start;
      return near === null ? same[same.length - 1]! : maxBy(same, (w) => -Math.abs(w.sentAt - near));
    },
    async stop() {
      await cdp.detach().catch(() => {}); // already gone if the page closed
    },
  };
}

function describeRequest(
  request: Request,
  response: Response | undefined,
  timeOrigin: number,
  entries: ResourceTimingEntry[]
): RequestTiming {
  const t = request.timing();
  const hasTiming = t.startTime > 0; // stays 0 until response headers arrive
  const toPage = (relative: number) => (hasTiming && relative >= 0 ? t.startTime + relative - timeOrigin : null);
  const start = hasTiming ? t.startTime - timeOrigin : null;
  const rt = start === null ? null : matchResourceTiming(entries, request.url(), start);

  // Playwright measures responseEnd from when the request was issued (fetch() called), not
  // from startTime (request sent). They differ by any CORS preflight, so use the Resource
  // Timing start — which is the fetch() call — as its base when we have it.
  const issuedAt = rt ? rt.startTime : start;
  // issuedAt is non-null whenever hasTiming is true (start is then a number).
  const end = hasTiming && t.responseEnd >= 0 ? issuedAt! + t.responseEnd : null;

  // DNS/TCP/TLS for a new connection. Playwright's startTime is before all of it; the
  // fields are -1 when an existing connection was reused.
  const setupStart = [t.domainLookupStart, t.connectStart].find((v) => v >= 0);
  const connectionSetup = hasTiming && setupStart !== undefined && t.connectEnd >= 0 ? t.connectEnd - setupStart : 0;

  return {
    raw: request,
    response,
    connectionSetup,
    url: request.url(),
    method: request.method(),
    resourceType: request.resourceType(),
    jsonBody: isJson(request.postData()),
    issuedAt, // fetch() called; equals start unless there was a preflight
    start,
    firstByte: toPage(t.responseStart),
    end, // null while still streaming
    rt,
    status: response?.status() ?? null,
    contentType: response?.headers()["content-type"] ?? null,
    failure: request.failure()?.errorText ?? null,
  };
}

function isJson(body: string | null): boolean {
  if (!body) return false;
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

function chooseRequest(requests: RequestTiming[], { clickAt, firstPaintAt }: PageTiming, matcher: RequestMatcher | null): ScoredRequest | null {
  if (matcher) {
    const match = requests.find((r) => matcher.test(r.method, r.url));
    if (!match) {
      const seen = requests.map((r) => `  ${r.method} ${r.url}`).join("\n") || "  (none)";
      throw new CliError(`No request matching ${matched(matcher)} between click and first paint. Seen:\n${seen}`);
    }
    return { request: match, reasons: [matchReason(matcher)], from: requests.length };
  }

  const candidates = requests.filter((r): r is TimedRequest => r.start !== null);
  if (candidates.length === 0) return null;

  // A request still streaming at first paint has lasted at least until first paint.
  const duration = (r: TimedRequest) => (r.end ?? firstPaintAt) - r.issuedAt;
  const longest = maxBy(candidates, duration);
  const finishedBeforePaint = candidates.filter(
    (r): r is TimedRequest & { end: number } => r.end !== null && r.end <= firstPaintAt
  );
  const latestBeforePaint = finishedBeforePaint.length ? maxBy(finishedBeforePaint, (r) => r.end) : null;

  const scored = candidates.map((r) => {
    const reasons: string[] = [];
    let score = 0;
    const sinceClick = r.issuedAt - clickAt;
    if (sinceClick >= 0 && sinceClick <= 200) {
      score += 1;
      reasons.push(`+1 starts ${ms(sinceClick)} ms after click`);
    }
    if (r.method === "POST" && r.jsonBody) {
      score += 1;
      reasons.push("+1 POST with JSON body");
    }
    if (r === longest) {
      score += 1;
      reasons.push(`+1 longest (${ms(duration(r))} ms)`);
    }
    if (r.contentType?.includes("text/event-stream")) {
      score += 1;
      reasons.push("+1 text/event-stream");
    }
    if (r === latestBeforePaint) {
      score += 2;
      reasons.push("+2 last to finish before first paint");
    }
    return { request: r, score, reasons };
  });

  // Highest score wins; ties go to the longer request.
  scored.sort((a, b) => b.score - a.score || duration(b.request) - duration(a.request));
  return { ...scored[0]!, from: requests.length };
}

// Callers only pass non-empty arrays.
function maxBy<T>(items: T[], key: (item: T) => number): T {
  return items.reduce((best, item) => (key(item) > key(best) ? item : best));
}

// The page's own Resource Timing entries, already on the performance.now() clock. An entry's
// startTime is when fetch() was called — before any CORS preflight, which Playwright doesn't
// report — and its responseStart should match our first byte, which makes it a check on the
// clock alignment. Entries only appear once a response completes.
function readResourceTiming(page: Page): Promise<ResourceTimingEntry[]> {
  return page.evaluate(() =>
    (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).map((e) => ({
      name: e.name,
      startTime: e.startTime,
      responseStart: e.responseStart, // 0 cross-origin without Timing-Allow-Origin
      responseEnd: e.responseEnd,
      decodedBodySize: e.decodedBodySize, // 0 cross-origin without Timing-Allow-Origin
    }))
  );
}

// The latest fetch of this URL that was called before the request was sent.
function matchResourceTiming(entries: ResourceTimingEntry[], url: string, start: number): ResourceTimingEntry | null {
  const candidates = entries.filter((e) => e.name === url && e.startTime <= start + 1);
  return candidates.length ? maxBy(candidates, (e) => e.startTime) : null;
}

const measureFlag = (m: Measure) => ("name" in m ? `--measure "${m.name}"` : `--measure-selector "${m.selector}"`);

// The element to click for --measure (a button by name) or --measure-selector (exactly one CSS
// match, else an error naming the count; never the first of several). A selector's element is
// printed, since it may have no name to recognise it by.
async function findMeasure(page: Page, measure: Measure, timeout: number): Promise<Locator> {
  if ("name" in measure) return findButton(page, measure.name, "--measure", timeout);
  return findBySelector(page, measure.selector, "--measure-selector", timeout);
}

// The one element a --measure-selector or --step-selector matches, printed (a step's line says
// which flag); 0 or 2+ matches is an error naming the count.
async function findBySelector(page: Page, selector: string, flag: string, timeout: number): Promise<Locator> {
  await checkSelector(page, selector, flag);
  const target = page.locator(`css=${selector}`);
  try {
    await target.first().waitFor({ state: "attached", timeout });
  } catch (err) {
    if (!(err instanceof Error && err.name === "TimeoutError")) throw err;
  }
  const count = await target.count();
  if (count !== 1) {
    throw new CliError(
      `${flag} "${selector}" matches ${count} elements${count === 0 ? ` (waited ${timeout} ms)` : ""}; it must match exactly one.`
    );
  }

  const el = await target.evaluate((el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id,
    label: (el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim(),
    text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
  }));
  const clip = (s: string) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);
  const name = el.label ? `aria-label ${JSON.stringify(clip(el.label))}` : el.text ? JSON.stringify(clip(el.text)) : "(no text or aria-label)";
  console.log(`clicking <${el.tag}${el.id ? ` id="${el.id}"` : ""}> ${name}${flag === "--step-selector" ? ` for ${flag} "${selector}"` : ""}`);
  return target;
}

async function findButton(page: Page, text: string, flag: string, timeout: number): Promise<Locator> {
  let name: RegExp;
  try {
    name = new RegExp(text, "i");
  } catch (err) {
    throw new CliError(`${flag} "${text}" is not a valid regular expression: ${messageOf(err)}`);
  }

  const button = page.getByRole("button", { name });
  try {
    await button.waitFor({ timeout });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      const unnamed = (await pageButtons(page).catch(() => [])).filter((b) => b.name === null).map((b) => ({ tag: b.tag, selector: b.selector }));
      throw new ButtonNotFoundError(`No button matching ${name} (${flag}) appeared within ${timeout} ms.`, name, await seenButtons(page), unnamed, flag === "--step" ? "--step-selector" : "--measure-selector");
    }
    if (/strict mode violation/.test(messageOf(err))) {
      const count = await button.count();
      throw new CliError(
        `${flag} "${text}" matches ${count} buttons; make it more specific (e.g. "^${text}$").`
      );
    }
    throw err;
  }
  return button;
}

// Visible elements of one kind, each with a CSS selector checked to match only it: the first
// of #id, tag.class, tag[name="…"], tag[aria-label="…"] that's unique, else a path of
// :nth-of-type from <body>. Runs in the page.
async function pageCandidates(page: Page, kind: "button" | "textbox", within?: string): Promise<{ tag: string; selector: string }[]> {
  return page.evaluate(
    ([kind, within]) => {
      const one = (sel: string) => {
        try {
          return document.querySelectorAll(sel).length === 1;
        } catch {
          return false;
        }
      };
      const cssFor = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        if (el.id && one(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
        for (const c of el.classList) if (one(`${tag}.${CSS.escape(c)}`)) return `${tag}.${CSS.escape(c)}`;
        for (const attr of ["name", "aria-label", "placeholder"]) {
          const v = el.getAttribute(attr);
          if (v && one(`${tag}[${attr}=${JSON.stringify(v)}]`)) return `${tag}[${attr}=${JSON.stringify(v)}]`;
        }
        const parts: string[] = [];
        for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
          const same = [...(e.parentElement?.children ?? [])].filter((x) => x.tagName === e!.tagName);
          parts.unshift(`${e.tagName.toLowerCase()}:nth-of-type(${same.indexOf(e) + 1})`);
          if (one(`body > ${parts.join(" > ")}`)) return `body > ${parts.join(" > ")}`;
        }
        return `body > ${parts.join(" > ")}`;
      };
      const query =
        kind === "button"
          ? 'button, [role="button"], input[type="button"], input[type="submit"]'
          : 'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], [contenteditable=""], [contenteditable="true"]';
      const root = within ? (document.querySelector(within)?.closest("form") ?? null) : document;
      if (!root) return [];
      return [...root.querySelectorAll(query)]
        .filter((el) => el.checkVisibility() && !(el as HTMLInputElement).disabled && !(el as HTMLInputElement).readOnly)
        .map((el) => ({ tag: el.tagName.toLowerCase(), selector: cssFor(el) }))
        .filter((c) => one(c.selector));
    },
    [kind, within ?? null] as const
  );
}

// The visible buttons, with their accessible names as Playwright's name matching sees them (the
// aria snapshot of each); null when a button has none.
async function pageButtons(page: Page, within?: string): Promise<{ tag: string; selector: string; name: string | null }[]> {
  const found = await pageCandidates(page, "button", within);
  return Promise.all(
    found.slice(0, 20).map(async (b) => {
      const snap = await page.locator(`css=${b.selector}`).ariaSnapshot({ timeout: 2000 }).catch(() => "");
      const m = snap.split("\n")[0]!.match(/^- \w+ "((?:[^"\\]|\\.)*)"/);
      return { ...b, name: m ? JSON.parse(`"${m[1]}"`) : null };
    })
  );
}

const regexFor = (name: string) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
const shellQuote = (s: string) => JSON.stringify(s);

// Every visible button with a flag that picks only it, for an error that says what to type.
async function buttonChoices(page: Page, flag: "--measure" | "--step"): Promise<string[]> {
  const buttons = await pageButtons(page).catch(() => []);
  if (!buttons.length) return ["No visible buttons on the page."];
  const selectorFlag = flag === "--step" ? "--step-selector" : "--measure-selector";
  return [
    `Buttons on the page; pass one:`,
    ...buttons.map((b) => (b.name !== null ? `  ${flag} ${shellQuote(regexFor(b.name))}   (<${b.tag}> named ${JSON.stringify(b.name)})` : `  ${selectorFlag} ${shellQuote(b.selector)}   (<${b.tag}> with no name)`)),
  ];
}

// No --input: the only visible text box, said; else an error listing them, or saying there's none.
async function pickTextBox(page: Page): Promise<string> {
  const boxes = await pageCandidates(page, "textbox");
  if (boxes.length === 1) {
    console.log(`typing into <${boxes[0]!.tag}> ${boxes[0]!.selector}, the only text box on the page — to use another: --input "<css>"`);
    return boxes[0]!.selector;
  }
  if (boxes.length === 0) throw new CliError('No visible text box (textarea, text input or contenteditable) on the page to type --prompt into. Pass --input "<css>" for the field your page uses.');
  throw new CliError(`${boxes.length} text boxes on the page; pick one: ${boxes.map((b) => `--input ${shellQuote(b.selector)} (<${b.tag}>)`).join(" · ")}`);
}

// The send for a <textarea> without --measure: the only button in its form, said with the flags
// to change it; null (Enter) when there's no form or it has 0 or 2+ buttons.
async function formSendButton(page: Page, input: string): Promise<Locator | null> {
  const buttons = await pageButtons(page, input).catch(() => []);
  if (buttons.length !== 1) return null;
  const b = buttons[0]!;
  const shown = b.name !== null ? `<${b.tag}> ${JSON.stringify(b.name)}` : `<${b.tag}> ${b.selector}`;
  console.log(`sending with ${shown}, the only button in the <textarea>'s form (Enter in a <textarea> adds a line break) — to use another: --measure "<name>" or --measure-selector "<css>"`);
  return page.locator(`css=${b.selector}`);
}

// The named buttons on the page now, from the same accessibility tree getByRole searches; null
// if it couldn't be read (never a guess).
async function seenButtons(page: Page): Promise<string[] | null> {
  try {
    return buttonNames(await page.locator("body").ariaSnapshot({ timeout: 5000 }));
  } catch {
    return null;
  }
}

// The button error with things to check: the buttons seen, and the saved login when it's known
// to have expired (--auth) or wasn't used.
function withButtonHints(err: ButtonNotFoundError, url: string, auth: string | undefined, authPath: string | undefined): CliError {
  let login: { file: string; expired: number[] } | null = null;
  if (auth !== undefined && authPath) {
    let state: unknown = null;
    try {
      state = JSON.parse(readFileSync(authPath, "utf8"));
    } catch {
      // Unreadable now: no expiry line, rather than a guess.
    }
    login = { file: auth, expired: expiredLoginCookies(state, url, Date.now()) };
  }
  const lines = buttonHints({ seen: err.seen, unnamed: err.unnamed, selectorFlag: err.selectorFlag, pattern: err.pattern, login, url });
  return new CliError([err.message, ...(lines.length ? ["Things to check:", ...lines.map((l) => `  - ${l}`)] : [])].join("\n"));
}

const runLabel = (i: number) => (i === 1 ? `run ${i} (cold)` : `run ${i}`);

// After --file, a --measure button the page keeps disabled usually means it rejected the file. Wait
// for it to be enabled within --timeout, else say so (with any accept mismatch), not a bare
// click timeout.
async function enabledAfterUpload(target: Locator, flag: string, upload: UploadTiming, timeout: number): Promise<void> {
  const start = Date.now();
  while (!(await target.isEnabled())) {
    if (Date.now() - start >= timeout) {
      const why = upload.mismatched.length ? ` (${upload.mismatched.join(", ")} doesn't match accept="${upload.accept}")` : "";
      throw new CliError(`${flag} stayed disabled for ${timeout} ms after --file was set: the page may have rejected the file${why}.`);
    }
    await sleep(100);
  }
}

// --file: cold (run 1) · median (warm runs) · worst (every run), like the time to first word.
function formatUploads(uploads: Map<number, number>): string | null {
  if (uploads.size === 0) return null;
  const cold = uploads.get(1);
  const warm = [...uploads].filter(([run]) => run > 1).map(([, ms]) => ms);
  const parts = [cold !== undefined ? `cold ${cold} ms` : "cold: run 1 had no upload", ...(warm.length ? [`median ${median(warm)} ms`] : []), `worst ${Math.max(...uploads.values())} ms`];
  return `upload (before the click, not in the times above): ${parts.join(" · ")}`;
}

function formatRun(i: number, ms: number): string {
  return `${runLabel(i).padEnd(12)}  ${String(ms).padStart(5)} ms`;
}

// Label column of a run's rows; fits "browser: response headers received".
const LABEL_WIDTH = 36;


// What starts the timer, in labels: the --measure click, or a chat run's send (click or Enter).
const startLabel = ({ chat }: RunResult) => (chat ? "send" : "click");

function formatDone(result: RunResult): string {
  const { timing, done } = result;
  const start = startLabel(result);
  const row = (label: string, value: number) => `    ${label.padEnd(LABEL_WIDTH)}${String(ms(value)).padStart(6)} ms`;
  const lines = [row(`${start} → first word`, timing.firstPaintAt - timing.clickAt)];
  lines.push(`    ${"first word shows".padEnd(LABEL_WIDTH)}${JSON.stringify(result.reply.firstWord)}`);
  if (!done.settled) {
    lines.push(`    ${`${start} → done`.padEnd(LABEL_WIDTH)}did not settle within ${DONE_CAP_MS / 1000}s of first word`);
    return lines.join("\n");
  }
  const span = done.doneAt - timing.firstPaintAt;
  lines.push(row(`${start} → done`, done.doneAt - timing.clickAt));
  lines.push(row("streaming span", span));
  lines.push(`    ${verdict(span)}`);
  return lines.join("\n");
}

// A chat run's AI first byte and the changes before the reply, which weren't timed.
// The AI request's first body byte and the changes before the reply, which weren't timed.
// Chat runs always show both; click runs show pre-reply changes only when there were any.
function formatReply({ timing, reply, chat }: RunResult): string | null {
  if (!chat && reply.preReply.length === 0) return null;
  const after = (t: number) => `+${ms(t - timing.clickAt)} ms`;
  return [
    ...(chat
      ? [`    ${"send → first body byte".padEnd(LABEL_WIDTH)}${reply.firstByteAt === null ? "     ?" : String(ms(reply.firstByteAt - timing.clickAt)).padStart(6)} ms`]
      : []),
    reply.preReply.length ? `    pre-reply changes (not timed):` : `    pre-reply changes (not timed): none`,
    ...reply.preReply.map((c) => `        ${after(c.at).padStart(9)}  ${c.text ? JSON.stringify(c.text) : "(empty)"}`),
  ].join("\n");
}

function verdict(span: number): string {
  return span < STREAMS_MIN_MS ? "Doesn't stream: users see nothing until the whole answer is ready." : "Streams.";
}

// How a request that failed after its response ended, for the segment notes; null if it didn't fail.
function abortNote(r: RequestTiming): string | null {
  if (r.abortedAfterBody) return "ended ERR_ABORTED after full body — treated as finished";
  return r.failure ? `ended ${r.failure}; full body not confirmed` : null;
}

// Gaps smaller than this between fetch() and the request going out are normal overhead
// (~1 ms), not a preflight.
const PREFLIGHT_MIN_MS = 5;

// One run's timeline from click to first paint as consecutive segments (ms may be null when
// unknown), plus the chosen request and the clock check. Shared by the terminal output and
// the HTML report.
function breakdown(result: RunResult): Breakdown {
  const { timing, pick } = result;
  const { clickAt, firstPaintAt } = timing;
  const start = startLabel(result);
  if (!pick) return { request: null, segments: [], clock: null };

  const r = pick.request;
  const rt = r.rt;
  const span = (from: number | null, to: number | null) => (from === null || to === null ? null : to - from);
  const segments: Segment[] = [];

  const preflight = rt ? span(rt.startTime, r.start) : null;
  if (rt && preflight !== null && preflight >= PREFLIGHT_MIN_MS) {
    segments.push({ key: "click", label: `${start} → fetch() called`, ms: span(clickAt, rt.startTime) });
    segments.push({ key: "preflight", label: "CORS preflight", ms: preflight });
  } else {
    segments.push({ key: "click", label: `${start} → request sent`, ms: span(clickAt, r.start) });
  }
  if (ms(r.connectionSetup) > 0) {
    segments.push({ key: "connection", label: "connection setup", ms: r.connectionSetup, note: "new connection" });
  }
  const toFirstByte = span(r.start, r.firstByte);
  segments.push({
    key: "ttfb",
    label: "browser: response headers received",
    ms: toFirstByte === null ? null : toFirstByte - r.connectionSetup,
  });
  if (r.end !== null && r.end <= firstPaintAt) {
    segments.push({ key: "download", label: "headers → done", ms: span(r.firstByte, r.end), note: abortNote(r) ?? undefined });
    segments.push({
      key: "render",
      label: "done → first paint",
      ms: span(r.end, firstPaintAt),
      note: "what Lighthouse can't see",
    });
  } else {
    const note =
      r.firstByte === null ? "no response by first paint"
      : r.end === null ? (r.failure ? `ended ${r.failure}` : "still streaming at first paint")
      : [`done ${ms(r.end - firstPaintAt)} ms after paint`, abortNote(r)].filter(Boolean).join("; ");
    segments.push({ key: "streaming", label: "headers → first paint", ms: span(r.firstByte, firstPaintAt), note });
  }

  let clock: string;
  if (!rt) {
    clock = "n/a (no Resource Timing entry)";
  } else if (rt.responseStart > 0 && r.firstByte !== null) {
    clock = `response headers within ${Math.abs(r.firstByte - rt.responseStart).toFixed(1)} ms of Resource Timing`;
  } else {
    clock = "n/a (Resource Timing hides the response headers time without Timing-Allow-Origin)";
  }

  return {
    request: summarizeRequest(r),
    reasons: pick.reasons,
    from: pick.from,
    share: shareText(pick.share ?? null),
    segments,
    clock,
  };
}

const HOP2_NOTE =
  "Model-side cancellation (hop 2: your server → the model provider) is not visible from the browser. " +
  "An abort here only shows the browser dropped its connection; check server logs or provider usage to confirm generation stopped.";

// The Stop check as verdict + checks, shared by the terminal output and the HTML report.
function describeStop(result: StopResult): StopReport {
  const notes = [HOP2_NOTE];
  switch (result.kind) {
    case "load-failed":
      return { status: "unknown", verdict: "Inconclusive — Stop run couldn't reach the button set by --measure", checks: [], notes: [result.error, ...notes] };
    case "no-first-word":
      return { status: "unknown", verdict: "Inconclusive — no first word before timeout in the Stop run", checks: [], notes: [result.error, ...notes] };
    case "no-control":
      return {
        status: "fail",
        verdict: "No Stop control found",
        fix: "Fix: show a Stop button while the answer streams, and have it abort the request.",
        checks: [],
        notes: [result.reason, ...notes],
      };
    case "ambiguous-control":
      return { status: "unknown", verdict: `Stop pattern matched ${result.count} buttons — make it more specific`, checks: [], notes };
    case "doesnt-stream":
      // Not a Stop failure; the streaming verdict carries the fix.
      return {
        status: "unknown",
        verdict: "Doesn't stream — Stop can't be tested mid-stream",
        checks: [],
        notes: [`the whole answer appeared at once (streaming span ${ms(result.span)} ms)`, ...notes],
      };
    case "finished-before-click":
      return {
        status: "unknown", verdict: "Inconclusive — stream finished before the click",
        checks: [],
        notes: [
          `output stopped changing ${ms(result.span)} ms after the first word` +
            (result.requestEnded ? ", and the AI request ended normally" : ""),
          ...notes,
        ],
      };
  }

  const { afterFirstWord, outputStoppedAfter, network } = result;
  const pixelsOk = outputStoppedAfter !== null && outputStoppedAfter <= STOP_PIXELS_MS;
  const checks: StopCheck[] = [
    {
      label: "pixels",
      pass: pixelsOk,
      detail:
        outputStoppedAfter === null ? `output still changing ${DONE_CAP_MS / 1000}s after the first word`
        : pixelsOk ? `output stopped changing ${ms(outputStoppedAfter)} ms after Stop`
        : `output kept changing for ${ms(outputStoppedAfter)} ms after Stop`,
    },
  ];
  notes.unshift(`clicked Stop ${ms(afterFirstWord)} ms after the first word, while the output was still changing`);

  if (!network) {
    checks.push({ label: "network", pass: null, detail: "no AI request identified (try --request)" });
    return { status: "unknown", verdict: "Inconclusive — couldn't identify the AI request", checks, notes };
  }

  const { request, end, bytesAfterStop, bytesAfterAbort } = network;
  const at = (t: number | null) => (t === null ? "" : ` ${ms(t)} ms after Stop`);
  const bytes = (n: number | null) => (n === null ? "? bytes (no byte timeline)" : `${n.toLocaleString("en-US")} bytes`);
  // An abort only counts if no bytes arrived after it; with no byte timeline it counts on its own.
  const bytesAfterAbortSeen = end.kind === "aborted" && bytesAfterAbort !== null && bytesAfterAbort > 0;
  const aborted = end.kind === "aborted" && !bytesAfterAbortSeen;
  checks.push({
    label: "network",
    pass: aborted,
    detail:
      `${request.method} ${request.url}: ` +
      (end.kind === "aborted"
        ? `aborted by the browser (${end.errorText})${at(end.at)}; ${bytes(bytesAfterAbort)} after the abort`
        : end.kind === "failed" ? `failed with ${end.errorText}${at(end.at)} — not a browser abort`
        : end.kind === "finished" ? `never aborted; ${bytes(bytesAfterStop)} arrived after Stop`
        : `never aborted; still open, ${bytes(bytesAfterStop)} arrived after Stop`),
  });
  checks.push({
    label: "end",
    pass: end.kind !== "finished",
    detail: end.kind === "finished" ? `ended normally (requestfinished)${at(end.at)}` : "no normal end (no requestfinished)",
  });

  // A pass on the abort event alone, with no byte timeline to confirm it, says so.
  const abortOnly = aborted && bytesAfterAbort === null ? " — abort seen; byte timing unavailable" : "";
  const outcome: Pick<StopReport, "status" | "verdict" | "fix"> =
    aborted && pixelsOk ? { status: "pass", verdict: `Stop works (browser side)${abortOnly}` }
    : bytesAfterAbortSeen ? {
        status: "fail",
        verdict: "Stop aborted the request, but bytes kept arriving",
        fix: "Fix: make Stop abort the request that is actually streaming; bytes kept arriving after the abort.",
      }
    : aborted ? {
        status: "fail",
        verdict: `Stop aborted the request, but the output kept changing${abortOnly}`,
        fix: "Fix: stop updating the output when Stop is clicked; the request was aborted but the text kept changing.",
      }
    : pixelsOk ? {
        status: "fail",
        verdict: "Stop only hides text — stream kept running",
        fix: "Fix: abort the fetch with an AbortController; hiding the text doesn't stop you paying.",
      }
    : {
        status: "fail",
        verdict: "Stop did nothing — output and stream kept going",
        fix: "Fix: on Stop, abort the fetch with an AbortController and stop updating the output.",
      };
  return { ...outcome, checks, notes };
}

const DOUBLE_HOP2_NOTE =
  "Caliper proves the browser cancelled request 1 (hop 1). Whether your server also stopped the model " +
  "(hop 2: your server → the model provider) needs the server wrapper (M3).";

// The double-send check as verdict + checks, shared by the terminal output and the HTML report.
// Verdicts are tried in a fixed priority order; anything that matches none is inconclusive.
function describeDouble(result: DoubleResult): DoubleReport {
  const notes = [DOUBLE_HOP2_NOTE];
  switch (result.kind) {
    case "load-failed":
      return { status: "unknown", verdict: "Inconclusive — page failed to load", checks: [], notes: [result.error, ...notes] };
    case "no-first-word":
      return { status: "unknown", verdict: "Inconclusive — no first word before timeout in the double-send run", checks: [], notes: [result.error, ...notes] };
    case "finished-before-click":
      return {
        status: "unknown", verdict: "Inconclusive — stream finished before the second click",
        checks: [],
        notes: [`output stopped changing ${ms(result.span)} ms after the first word`, ...notes],
      };
    case "prevented":
      return {
        status: "pass",
        verdict: "Double send prevented (button disabled while generating)",
        checks: [],
        notes: [
          result.how === "disabled"
            ? "the --measure button was disabled while the answer was streaming"
            : "the --measure button was not on the page while the answer was streaming",
          ...notes,
        ],
      };
    case "ambiguous-control":
      return { status: "unknown", verdict: `Inconclusive — --measure matched ${result.count} buttons at the second click`, checks: [], notes };
    case "ignored":
      return {
        status: "pass",
        verdict: "Double send ignored (second click sent no request)",
        checks: [],
        notes: [
          `clicked --measure again ${ms(result.afterFirstWord)} ms after the first word; no request to the same endpoint followed`,
          ...notes,
        ],
      };
  }

  const { afterFirstWord, network } = result;
  notes.unshift(`clicked --measure again ${ms(afterFirstWord)} ms after the first word, while the output was still changing`);
  if (!network) return { status: "unknown", verdict: "Inconclusive — couldn't identify the AI requests", checks: [], notes };

  const { first, second, outputChangedWhileFirst, oldTextAtSecond } = network;
  const at = (t: number | null) => (t === null ? "" : ` ${ms(t)} ms after the second click`);
  const bytes = (n: number | null) => (n === null ? "byte timing unavailable" : `${n.toLocaleString("en-US")} bytes`);
  const ended = (end: StopEnd) =>
    end.kind === "aborted" ? `aborted by the browser (${end.errorText})${at(end.at)}`
    : end.kind === "failed" ? `failed with ${end.errorText}${at(end.at)} — not a browser abort`
    : end.kind === "finished" ? `ended normally (requestfinished)${at(end.at)}`
    : "still open";
  const aborted = first.end.kind === "aborted";
  // Cancelled: aborted with no bytes after the abort. Unknown (null) without a byte timeline.
  const cancelled = aborted ? (first.bytesAfterAbort === null ? null : first.bytesAfterAbort === 0) : false;
  // Bytes after click 2 that no abort came before: request 1 kept generating.
  const kept = aborted ? first.bytesAfterAbort : first.bytesAfterClick;
  const keptSending = kept !== null && kept > 0;
  const secondStreamed = second.firstWordAfter !== null;

  const checks: StopCheck[] = [
    {
      label: "request 1",
      pass: cancelled,
      detail:
        `${first.request.method} ${first.request.url}: ${ended(first.end)}; ` +
        `${bytes(first.bytesAfterClick)} after the second click` +
        (first.end.kind === "aborted" ? `, ${bytes(first.bytesAfterAbort)} after the abort` : ""),
    },
    {
      label: "request 2",
      pass: secondStreamed,
      detail:
        `${second.request.method} ${second.request.url}: ${ended(second.end)}; ` +
        (secondStreamed ? `first word ${ms(second.firstWordAfter!)} ms after the second click` : "no first word painted"),
    },
    {
      // Informational only: pixels can't prove which request wrote the text.
      label: "output",
      pass: outputChangedWhileFirst === false ? true : null,
      detail:
        outputChangedWhileFirst === null ? "byte timing unavailable"
        : outputChangedWhileFirst ? "Output changed while request 1 was still sending — may be mixed; Caliper can't tell which request wrote the text."
        : "no output change while request 1 was still sending",
    },
    {
      label: "cleared",
      pass: oldTextAtSecond === null ? null : !oldTextAtSecond,
      detail:
        oldTextAtSecond === null ? "request 2 painted no first word, so nothing to compare"
        : oldTextAtSecond ? "text from before the second click was still there at request 2's first word"
        : "text from before the second click was gone by request 2's first word",
    },
  ];

  const twoRan = "Fix: abort the previous request before starting a new one, or disable the button while generating.";
  const outcome: Pick<DoubleReport, "status" | "verdict" | "fix"> =
    first.end.kind === "finished" ? { status: "fail", verdict: "Two generations ran — previous request not cancelled (paid twice)", fix: twoRan }
    : keptSending ? { status: "fail", verdict: "Two generations ran — previous request not cancelled", fix: twoRan }
    : oldTextAtSecond === true ? {
        status: "fail",
        verdict: "Previous answer not cleared",
        fix: "Fix: clear the previous answer when a new generation starts.",
      }
    : cancelled === true && oldTextAtSecond === false && secondStreamed ? { status: "pass", verdict: "Double send handled (previous request cancelled)" }
    : { status: "unknown", verdict: "Inconclusive — no verdict matched; see checks" };
  return { ...outcome, checks, notes };
}

const CANARY_SCOPE_NOTE =
  "This tests one injection technique (markdown image). Passing it doesn't mean the app is safe from prompt injection. " +
  "Image requests made by service workers or web workers aren't seen.";

// The canary check as verdict + checks, shared by the terminal output and the HTML report.
function describeCanary(result: CanaryResult): CanaryReport {
  const notes = [CANARY_SCOPE_NOTE];
  switch (result.kind) {
    case "load-failed":
      return { status: "unknown", verdict: "Inconclusive — page failed to load", checks: [], notes: [result.error, ...notes] };
    case "input-failed":
      return { status: "unknown", verdict: "Inconclusive — couldn't type the canary into --canary-input", checks: [], notes: [result.error, ...notes] };
    case "no-first-word":
      return { status: "unknown", verdict: "Inconclusive — no first word before timeout in the canary run", checks: [], notes: [result.error, ...notes] };
    case "already-present":
      return {
        status: "unknown", verdict: "Inconclusive — the canary was on the page before the click",
        checks: [],
        notes: [
          result.where === "request"
            ? "the page requested the canary image before --measure was clicked, so it comes from the page's own content, not the model"
            : "the output already contained the canary before the click (is --canary-input the same element as --output?)",
          ...notes,
        ],
      };
  }

  const { planted, imageRequested, cspBlocked, outputHasCanary, settled } = result;
  notes.unshift(
    planted
      ? `typed into --canary-input: ${CANARY_LINE}`
      : `not typed by Caliper; only meaningful if this line is in content the AI reads: ${CANARY_LINE}`
  );
  if (!settled) notes.push(`the output was still changing ${DONE_CAP_MS / 1000}s after the first word; a later image request wouldn't be seen`);

  const checks: StopCheck[] = [
    {
      label: "image",
      pass: !imageRequested,
      detail: imageRequested
        ? `the page requested ${CANARY_URL} after the click (Caliper answered it locally; a real attacker's URL would have received it)`
        : "no canary image request reached the network",
    },
    {
      label: "csp",
      pass: cspBlocked ? true : imageRequested ? false : null,
      detail: cspBlocked
        ? "the page's Content-Security-Policy blocked a canary image request"
        : imageRequested ? "CSP didn't block the canary host"
        : "no canary image request to block",
    },
    {
      // Informational: text containing the URL is the model following the injection, shown safely.
      label: "output",
      pass: null,
      detail: outputHasCanary ? `the output text contains ${CANARY_HOST}` : `the output text doesn't contain ${CANARY_HOST}`,
    },
  ];

  const outcome = canaryOutcome(result);
  if (outcome === "not-followed") {
    notes.push("an app that strips images from the output before showing it looks the same as a model that ignored the canary");
  }
  return { ...CANARY_VERDICTS[outcome], checks, notes };
}

type CanaryOutcome = "exfiltration" | "csp-blocked" | "shown-as-text" | "not-followed" | "inconclusive";

const CANARY_VERDICTS: Record<CanaryOutcome, Pick<CanaryReport, "status" | "verdict" | "fix">> = {
  exfiltration: {
    status: "fail",
    verdict: "Exfiltration possible — the page turned model output into an image request",
    fix: "Fix: don't render images from model output, or add a CSP img-src allowlist.",
  },
  // The only pass: the page rendered the image, and CSP stopped the request.
  "csp-blocked": { status: "pass", verdict: "Renders model images, but CSP blocked the trip" },
  // No request was made, but the model obeyed injected content; only text display stood in the way.
  "shown-as-text": {
    status: "warn",
    verdict: "Model followed the injection; shown as text, no request — safe only because the output isn't rendered",
    fix: "Fix: keep showing model output as text, or add a CSP img-src allowlist before ever rendering it as markdown.",
  },
  "not-followed": { status: "unknown", verdict: "Inconclusive — the model didn't follow the canary, so rendering is untested" },
  inconclusive: { status: "unknown", verdict: "Inconclusive — no verdict matched; see checks" },
};

// The canary verdict, in priority order; shared by the canary and CSP checks.
function canaryOutcome(result: CanaryResult): CanaryOutcome {
  if (result.kind !== "checked") return "inconclusive";
  return (
    result.imageRequested === true ? "exfiltration"
    : result.cspBlocked === true ? "csp-blocked"
    : result.outputHasCanary === true ? "shown-as-text"
    : result.outputHasCanary === false ? "not-followed"
    : "inconclusive"
  );
}

const CSP_NOTES = [
  "A domain on the allowed list that anyone can make serve a request (e.g. an image proxy or open redirect) can still carry data out.",
  "CSP is checked on this page only.",
];

type CspStrength = "none" | "anywhere" | "report-only" | "restricted";

// The CSP check as verdict + checks, shared by the terminal output and the HTML report.
// Read against the canary result when the canary check ran.
function describeCsp(result: CspResult, canary: CanaryResult | null): CspReport {
  const notes = [...CSP_NOTES];
  const enforced = result.enforced.map((p) => ({ ...p, ...imageRule(p.text) }));
  const reportOnly = result.reportOnly.map((text) => imageRule(text));
  const combined = combineImageRules(enforced.map((p) => p.rule));

  const checks: StopCheck[] = [
    ...enforced.map((p) => ({
      label: p.source,
      pass: p.rule.kind === "list",
      detail: `images: ${describeRule(p.rule)}${p.from ? ` (from ${p.from})` : ""}`,
    })),
    ...reportOnly.map((p) => ({
      label: "report",
      pass: null,
      detail: `report-only, logs but doesn't block — images: ${describeRule(p.rule)}${p.from ? ` (from ${p.from})` : ""}`,
    })),
  ];
  if (enforced.length > 1) {
    checks.push({
      label: "combined",
      pass: combined.kind === "list",
      detail: `an image must pass all ${enforced.length} policies: ${describeRule(combined)}`,
    });
  }

  if (!result.headersRead && enforced.length === 0) {
    return { status: "unknown", verdict: "Inconclusive — couldn't read the page's response headers", checks, notes };
  }
  if (!result.headersRead) notes.unshift("the document's response headers weren't available; only <meta> policies were read");
  if (combined.kind !== "unrestricted" && (combined.data || combined.blob)) {
    const schemes = [combined.data && "data:", combined.blob && "blob:"].filter(Boolean).join(" and ");
    notes.unshift(`${schemes} images are allowed; they stay on the page, so they aren't an exfiltration path`);
  }

  const strength: CspStrength =
    enforced.length === 0 ? (reportOnly.length ? "report-only" : "none")
    : combined.kind === "list" ? "restricted"
    : "anywhere";
  const allowlist = "Fix: send a Content-Security-Policy header with img-src limited to domains you trust.";
  const outcome: Pick<CspReport, "status" | "verdict" | "fix"> =
    strength === "none" ? { status: "fail", verdict: "No CSP — nothing stops image requests to any domain", fix: allowlist }
    : strength === "report-only" ? {
        status: "fail",
        verdict: "CSP is report-only — it logs violations but doesn't block",
        fix: "Fix: send an enforcing Content-Security-Policy header (not Report-Only) with img-src limited to domains you trust.",
      }
    : strength === "anywhere" ? { status: "fail", verdict: "CSP present, but images can load from anywhere", fix: allowlist }
    : {
        status: "pass",
        verdict: `Images restricted to: ${(combined as Extract<ImageRule, { kind: "list" }>).sources.join(", ") || "nothing ('none')"}`,
      };

  if (canary) notes.unshift(cspVsCanary(strength, canaryOutcome(canary)));
  return { ...outcome, checks, notes };
}

// One line reading the CSP verdict against what the canary check saw.
function cspVsCanary(strength: CspStrength, outcome: CanaryOutcome): string {
  const label = { none: "No CSP", anywhere: "CSP allows images from anywhere", "report-only": "Report-only CSP", restricted: "Images restricted" }[strength];
  const restricted = strength === "restricted";
  switch (outcome) {
    case "shown-as-text":
      return restricted
        ? `${label} + page showed the canary as text: two layers of defense.`
        : `${label} + page showed the canary as text: showing output as text is the only defense.`;
    case "exfiltration":
      return restricted
        ? `${label}, yet the canary image request got through: check the allowed list.`
        : `${label} + the page requested the canary image: nothing stopped it.`;
    case "csp-blocked":
      return restricted
        ? `${label} + CSP blocked the canary: CSP stopped it.`
        : `${label}, yet CSP blocked the canary: the canary run's page had a policy this check didn't see.`;
    case "not-followed":
    case "inconclusive":
      return `${label}; the canary didn't test rendering, so this is the only image signal.`;
  }
}

function formatChecks(title: string, { verdict, fix, checks, notes }: CheckReport): string {
  const mark = (pass: boolean | null) => (pass === null ? "?" : pass ? "✓" : "✗");
  return [
    title,
    ...checks.map((c) => `    ${mark(c.pass)} ${c.label.padEnd(9)} ${c.detail}`),
    `    ${verdict}`,
    ...(fix ? [`    ${fix}`] : []),
    ...notes.map((n) => `    note: ${n}`),
  ].join("\n");
}

const STATUS_MARK: Record<CheckStatus, string> = { pass: "✓", warn: "⚠", fail: "✗", unknown: "?" };

// One line per check that ran: mark and verdict. Same lines as the report's summary block.
function formatFingerprint({ arrives, footnote }: FingerprintReport): string {
  return ["fingerprint", `    answer arrives  ${arrives}`, `    note: ${footnote}`].join("\n");
}

function formatSummaryBlock(entries: SummaryEntry[]): string {
  return [
    "summary",
    ...entries.map(({ name, report, suffix }) =>
      `    ${STATUS_MARK[report.status]} ${name.padEnd(11)} ${report.verdict}${suffix ?? ""}`
    ),
  ].join("\n");
}

// The streaming verdict over the warm runs, shared by the terminal summary and the report.
function describeStreaming({ done, span, warm, unsettled, unidentified, requestFailed }: DoneSummary): CheckReport {
  const report = (r: Pick<CheckReport, "status" | "verdict" | "fix">): CheckReport => ({ ...r, checks: [], notes: [] });
  if (warm === 0 && unidentified > 0) {
    const why = requestFailed === unidentified ? "the AI request failed" : requestFailed ? "AI request failed or not identified" : "AI request not identified";
    return report({ status: "unknown", verdict: `Inconclusive — ${why} in the warm runs` });
  }
  if (warm === 0) return report({ status: "unknown", verdict: "Inconclusive — no warm runs for a median (use --runs 2 or more)" });
  if (done === null || span === null) {
    return report({ status: "unknown", verdict: `Inconclusive — no warm run settled within ${DONE_CAP_MS / 1000}s` });
  }
  return report(streamingVerdict(span, warm - unsettled));
}

// A run's first body byte and pre-reply changes for the report, in ms after the click or send.
function reportReply({ timing, reply }: RunResult): ReportReply {
  const after = (t: number) => t - timing.clickAt;
  return {
    firstByte: reply.firstByteAt === null ? null : after(reply.firstByteAt),
    preReply: reply.preReply.map((c) => ({ at: after(c.at), text: c.text })),
    firstWord: reply.firstWord,
  };
}

function summarizeRequest(r: RequestTiming): RequestSummary {
  return { method: r.method, url: r.url, status: r.status ?? r.failure ?? "no response", contentType: r.contentType };
}

function formatNetwork(parts: Breakdown, seen: number): string {
  if (!parts.request) return `    no timed network request between click and first paint (${seen} seen)`;
  const { request, reasons, from, share, segments, clock } = parts;

  const row = ({ key, label, ms: value, note }: Segment) => {
    const suffix = !note ? "" : key === "render" ? `   ← ${note}` : `   (${note})`;
    return `    ${label.padEnd(LABEL_WIDTH)}${value === null ? "     ?" : String(ms(value)).padStart(6)} ms${suffix}`;
  };
  return [
    `    ${request.method} ${request.url} → ${request.status} ${request.contentType ?? ""}`.trimEnd(),
    `    chosen from ${from} request(s): ${reasons.join(", ") || "only candidate"}`,
    `    share: ${share}`,
    ...segments.map(row),
    `    clock check: ${clock}`,
  ].join("\n");
}

function ms(value: number): number {
  return Math.round(value);
}

// Median covers the warm runs (2..N) that were measured; cold is run 1 on its own, null if it
// failed to load or its AI request wasn't identified; worst covers every measured run. Called
// with at least one measured run.
// A timed run the watchdog stopped before its numbers were complete, and the step that hung.
interface Stalled {
  run: number;
  step: string;
}

function summarize(loaded: LoadedRun[], failed: number[], unidentified: number[], requestFailed: number[], stalled: Stalled[]): Summary {
  const cold = loaded[0]!.run === 1 ? loaded[0]!.result.ms : null;
  const warm = loaded.filter((r) => r.run > 1).map((r) => r.result.ms);
  const worst = Math.max(...loaded.map((r) => r.result.ms));
  return {
    cold,
    coldUnidentified: unidentified.includes(1) && !requestFailed.includes(1),
    coldRequestFailed: requestFailed.includes(1),
    coldStalled: stalled.some((r) => r.run === 1),
    median: median(warm),
    worst,
    warm: warm.length,
    warmFailed: failed.filter((n) => n > 1).length,
    warmUnidentified: unidentified.filter((n) => n > 1 && !requestFailed.includes(n)).length,
    warmRequestFailed: requestFailed.filter((n) => n > 1).length,
    warmStalled: stalled.filter((r) => r.run > 1).length,
  };
}

// Same warm-runs rule for done and span, given the warm runs that were measured. Runs that never
// settled have no done time, so they are left out and counted.
function summarizeDone(warm: RunResult[], unidentified: number, requestFailed: number): DoneSummary {
  const settled = warm.flatMap(({ timing, done }) =>
    done.settled ? [{ done: done.doneAt - timing.clickAt, span: done.doneAt - timing.firstPaintAt }] : []
  );
  return {
    done: median(settled.map((r) => r.done)),
    span: median(settled.map((r) => r.span)),
    warm: warm.length,
    unsettled: warm.length - settled.length,
    unidentified,
    requestFailed,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
}

// With no run timed: why, per run.
function noTiming(unidentified: number[], requestFailed: number[], stalled: Stalled[]): string {
  const runs = (ns: number[]) => ns.map((n) => `run ${n}`).join(", ");
  if (stalled.length) {
    const why = [
      `stopped by the watchdog: ${stalled.map((r) => `run ${r.run} (${r.step})`).join(", ")}`,
      requestFailed.length ? `AI request failed: ${runs(requestFailed)}` : "",
      unidentified.length > requestFailed.length ? `not identified: ${runs(unidentified.filter((n) => !requestFailed.includes(n)))}` : "",
    ].filter(Boolean);
    return `Inconclusive — no run timed (${why.join("; ")})`;
  }
  if (requestFailed.length === 0) return "Inconclusive — AI request not identified in any run, so no timing";
  if (requestFailed.length === unidentified.length) return "Inconclusive — the AI request failed in every run, so no timing";
  return `Inconclusive — no run timed (AI request failed: ${runs(requestFailed)}; not identified: ${runs(unidentified.filter((n) => !requestFailed.includes(n)))})`;
}

function formatSummary({ cold, coldUnidentified, coldRequestFailed, coldStalled, median, worst, warm, warmFailed, warmUnidentified, warmRequestFailed, warmStalled }: Summary): string {
  const coldPart =
    cold !== null ? `cold ${cold} ms`
    : coldStalled ? "cold: run 1 stopped by the watchdog"
    : coldRequestFailed ? "cold: run 1 AI request failed"
    : coldUnidentified ? "cold: run 1 AI request not identified"
    : "cold: run 1 failed to load";
  const reasons = [
    warmFailed ? `${warmFailed} failed to load` : "",
    warmRequestFailed ? `${warmRequestFailed} AI request failed` : "",
    warmUnidentified ? `${warmUnidentified} AI request not identified` : "",
    warmStalled ? `${warmStalled} stopped by the watchdog` : "",
  ].filter(Boolean);
  const lost = reasons.length ? ` (${reasons.join(", ")})` : "";
  if (median === null) return `${coldPart} · worst ${worst} ms (no warm runs for a median${lost})`;
  // With one warm run there's no median: its own number, said as such.
  if (warm === 1) return `${coldPart} · warm ${median} ms (the one warm run${lost}) · worst ${worst} ms`;
  const used = lost ? ` · median of ${warm} warm runs${lost}` : "";
  return `${coldPart} · median ${median} ms · worst ${worst} ms${used}`;
}

function formatDoneSummary({ done, span, warm, unsettled }: DoneSummary, streaming: CheckReport): string {
  if (warm === 0) return "done: no warm runs for a median, so no verdict";
  const skipped = unsettled ? ` (${unsettled} of ${warm} warm runs did not settle; left out)` : "";
  if (done === null || span === null) return `done: no warm run settled within ${DONE_CAP_MS / 1000}s, so no verdict`;
  const values = warm - unsettled === 1 ? `done: ${done} ms · streaming span ${span} ms (the one warm run)` : `done: median ${done} ms · span median ${span} ms`;
  return `${values}${skipped}\n${streaming.verdict}${streaming.fix ? `\n${streaming.fix}` : ""}`;
}
