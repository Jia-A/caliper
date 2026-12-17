#!/usr/bin/env node
import { isBrowserLeftOpen } from "./watchdog.js";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { SHAPE_VALUES, type ShapeOverride } from "./shape.js";
import { CliError, messageOf } from "./errors.js";
import type { Measure } from "./types.js";

const DEFAULT_REPORT = "caliper-report.html";

const USAGE = `Usage:
  caliper --version (or -v)
      Print the installed version.

  caliper login <url> [--auth auth.json]
      Open a browser, log in by hand, save the session.

  caliper audit <url> (--measure <text> | --measure-selector <css>) --output <selector>
  caliper audit <url> --prompt <text> --output <selector> [--input <selector>]
      [--measure <text> | --measure-selector <css>]
      [--step <text> | --step-selector <css>]... [--runs 3] [--headed] [--auth <path>] [--timeout 60000]
      [--request <"METHOD /path" | regex>] [--report <path> | --no-report] [--settle-ms 2000] [--stop <text>] [--double]
      [--canary] [--canary-input <selector>] [--csp] [--server-timings <origin> [--server-runs 3]]
      [--repo <path>] [--shape stream|all-at-once] [--ghost-tokens [--price-in <n>] [--price-out <n>] [--currency <symbol>]]
      [--file <path>]... [--file-input <selector>]
      Measure time from clicking the --measure button to first painted output,
      and break it down using the AI request (auto-detected, or --request: "POST
      /generate" for that method and exact path, or a regex on the URL; a run where
      none matches, or 2 or more do, is reported as not identified).
      If the first run's pick is unclear (under 95% of the output changes from its
      first body byte, or another request's bytes within 250 ms before 50% or
      more of them: Caliper's own thresholds), Caliper lists the candidates and,
      in an interactive terminal, waits 2 minutes for a number; that request is
      then used for every run. No answer, or no terminal (CI): it stops and says
      which --request to rerun with. Every completed audit writes an HTML report to
      ${DEFAULT_REPORT} in the current directory (--report <path> for another
      path, --no-report for none); the last line says where, or why there's none.
      The answer counts as done at its last change once the output has been
      unchanged for --settle-ms.
      --auth loads a session saved by caliper login; without it there's no saved
      session (an auth.json in the current directory isn't loaded).
      --stop adds one extra run that clicks the Stop button mid-stream and checks
      that the output stops and the browser aborts the AI request.
      --double adds one extra run that clicks the --measure button again mid-stream
      and checks whether the first request is cancelled and the output replaced.
      --canary adds one extra run that checks whether a markdown image the model
      was told to write becomes an image request. --canary-input types that
      instruction into the matching input first (and implies --canary); without
      it, paste the printed line into content the AI reads.
      --csp reads the page's Content-Security-Policy and reports where images may
      load from (on by default with --canary).
      --prompt times a chat-style page instead: Caliper types it into --input (or,
      without --input, the page's only visible text box, which it names; with
      several it lists them) and sends it with the --measure button. Without one:
      a <textarea>'s only form button if it has exactly one (named), else Enter; if
      Enter only adds a line break to a <textarea>, Caliper stops and lists the
      buttons with the flags to pick one.
      --output may then be the message list; the first word is its first new
      visible text after the AI request's first byte, so your own message (an
      avatar or name in it included), images, hidden text and placeholders like
      "Thinking…" don't count. Each run prints what it timed ("first word shows"). Works with --stop
      and --ghost-tokens (their first word is the first change after the reply's first byte); not yet
      combinable with --double or --canary.
      --server-timings <origin> (with CALIPER_TOKEN set) adds --server-runs marked
      visits (default 3, 1 to 10) after the runs: in each, the first request after
      the click that matches the AI request the runs picked (method, origin, path;
      changing path parts as wildcards) gets x-caliper-run (a fresh id per visit)
      and x-caliper-token headers. Only if that request goes to exactly this origin,
      and only after one token pre-check against its /__caliper/timings endpoint;
      otherwise nothing is sent. Then each visit's server record is fetched and
      printed with min · median · max across the visits that succeeded, apart
      from the user timings; --report adds the same lines and numbers in their
      own section. The token is never printed.
      After the checks, "fingerprint" says how the answer arrives, from the AI
      request's data events in the runs: "stream" (a pause of 24 ms or more
      between them: provisional, set from local fixtures only), "all at once" (one
      data event), or "Inconclusive" (many with no such pause: a fast stream and a
      large reply on a slow link look the same; or the runs disagree), with the
      evidence and the content-type. --shape stream|all-at-once sets it instead; it
      then says "set by user" and still shows what was detected.
      "pre-flight" says how long from the click (or send) until the AI call started:
      the browser's part (click → request sent) plus the server's part (request
      arrived → first AI call started, from the marked visits' records; needs
      --server-timings and caliper-timings' autoMarks, else N/A), with the network
      beside it, never added in. It ranks every call and mark span that started
      before the AI call, merges overlapping calls instead of adding them up, shows
      the time with no outgoing call apart, and for the 3 slowest calls points to
      where their host or path appears in --repo <path> (default: the current
      folder; a read-only text search; node_modules, .next, dist, build and .git
      are skipped). Scale (provisional): good up to 300 ms, poor over 1000 ms.
      --ghost-tokens times what the AI keeps generating after the user stops or
      leaves: the --stop run (needs --stop) and one walk-away run that sends the tab
      to about:blank 500 ms after the first word. With --server-timings (and
      caliper-timings' autoMarks on the server) both are marked and the server's
      record says when the model call stopped after the client left: good within
      500 ms, poor at its natural end or past 5000 ms (provisional). Without it, the
      server side is N/A and only the browser's part is shown. Ghost tokens and their
      cost are estimates; --price-in / --price-out are your prices per 1M tokens
      (no built-in prices), --currency a symbol (default $, never converted). Two
      extra runs, no injection: on an app that isn't yours, keep to 3 runs.
      After the timings, "Where to look" lists every segment whose median is over
      its layer's limit: the browser (warm runs) and the server (marked visits)
      as separate lists, with things to check for the biggest one.
      --measure-selector clicks the one element a CSS selector matches instead of a
      button by name, for icon-only buttons with no text or aria-label. It must match
      exactly one element; Caliper prints it before each run. Tested in click runs and
      chat-style runs (--input/--prompt) only. It isn't tested with --stop, --double or
      --canary yet. Not together with --measure.

  --file <path> (repeatable) uploads a file before the click, for upload-then-analyse
      features. Each run (and each extra run: --stop, --double, --ghost-tokens)
      loads the page, sets the files on the page's file input (hidden inputs too),
      waits until the page settles, then clicks the --step buttons and --measure as
      usual. The input is the page's only <input type="file">; with several, Caliper
      stops and lists them: name one with --file-input <selector> (it must match
      exactly one file input). With none, it stops and says which uploads aren't
      supported. Settled is the rule a run's end uses, on the
      whole page: every request the page sent since the files were set has ended, and
      the page has been unchanged for --settle-ms. "upload took" is from setting the
      files to the page's last change or request end (measured), shown on its own
      line per run with cold · median · worst; it is never part of the AI timing.
      Work that changes nothing on the page for longer than --settle-ms isn't
      waited for (raise --settle-ms): the upload time then ends early, and the
      click's wait for a disabled --measure button is in neither number.
      Several --file paths need an input with the multiple attribute. A file that
      doesn't match the input's accept is named as soon as it's set; if --measure then
      stays disabled for --timeout, Caliper stops and says the page may have rejected
      the file. On a page that
      isn't on a local address, Caliper notes that the file is sent to that server
      on every run: on an app that isn't yours, keep to 3 runs. Tested in click runs
      with --stop, --double and --ghost-tokens; not yet with --prompt, --canary or
      --server-timings. Not supported: a file input that only appears after a
      --step (files are set before the steps), in a frame, or an upload done by
      drag-and-drop or the File System Access picker with no file input.

  --step-selector clicks the one element a CSS selector matches, as a step, for a
      button with no name (no text or aria-label); --step and --step-selector run
      in the order given. When a button name matches nothing, the error lists the
      buttons it saw, and those without a name with a selector for each.

  --step, --measure and --stop are button names, matched as case-insensitive regexes.

Example (a chat page on your machine; prints what it typed into and clicked):
  caliper audit http://localhost:3000 --prompt "hello" --output "#messages" --runs 2`;

type OptionsConfig = NonNullable<ParseArgsConfig["options"]>;

// What parseArgs returns for these options, typed per option (string, boolean, string[]…).
type Values<O extends OptionsConfig> = ReturnType<
  typeof parseArgs<{ args: string[]; options: O; allowPositionals: true; strict: true }>
>["values"];

interface Command<O extends OptionsConfig> {
  options: O;
  optionalValues?: Record<string, string>;
  // order: every option as given, in command-line order (for --step / --step-selector).
  run(args: { url: string; values: Values<O>; order: { name: string; value: string | undefined }[] }): Promise<void>;
}

// Keeps each command's option types precise instead of widening them to one shared shape.
function command<const O extends OptionsConfig>(c: Command<O>): Command<O> {
  return c;
}

const COMMANDS = {
  login: command({
    options: {
      auth: { type: "string", default: "auth.json" },
    },
    async run({ url, values }) {
      const { login } = await import("./login.js");
      await login({ url, auth: values.auth });
    },
  }),

  audit: command({
    options: {
      measure: { type: "string" },
      "measure-selector": { type: "string" },
      output: { type: "string" },
      step: { type: "string", multiple: true, default: [] },
      "step-selector": { type: "string", multiple: true, default: [] },
      runs: { type: "string", default: "3" },
      headed: { type: "boolean", default: false },
      auth: { type: "string" },
      timeout: { type: "string", default: "60000" },
      "settle-ms": { type: "string", default: "2000" },
      request: { type: "string" },
      report: { type: "string" },
      "no-report": { type: "boolean", default: false },
      stop: { type: "string" },
      double: { type: "boolean", default: false },
      canary: { type: "boolean", default: false },
      "canary-input": { type: "string" },
      csp: { type: "boolean", default: false },
      input: { type: "string" },
      prompt: { type: "string" },
      "server-timings": { type: "string" },
      "server-runs": { type: "string" },
      shape: { type: "string" },
      "ghost-tokens": { type: "boolean", default: false },
      "price-in": { type: "string" },
      "price-out": { type: "string" },
      currency: { type: "string" },
      repo: { type: "string" },
      file: { type: "string", multiple: true, default: [] },
      "file-input": { type: "string" },
    },
    optionalValues: { report: DEFAULT_REPORT },
    async run({ url, values, order }) {
      // Every audit that stops ends by saying there's no report (unless --no-report), from the
      // flag checks on: a missing --auth file, a bad --stop, no Chromium, an error mid-run.
      try {
        if (values.measure !== undefined && values["measure-selector"] !== undefined) {
          throw new CliError("audit: pass --measure <text> or --measure-selector <css>, not both.");
        }
        const chatRun = values.input !== undefined || values.prompt !== undefined;
        if (!values.measure && !values["measure-selector"] && !chatRun) {
          throw new CliError("audit: --measure <text> or --measure-selector <css> (or --prompt <text> for a chat-style page) is required.");
        }
        if (!values.output) throw new CliError("audit: --output <selector> is required.");
        if (values["no-report"] && values.report !== undefined) throw new CliError("audit: pass --report <path> or --no-report, not both.");
        if (values.input && values.prompt === undefined) throw new CliError("audit: --input needs --prompt <text>.");
        if (chatRun) {
          const clash = (["double", "canary", "canary-input"] as const).find((f) => values[f]);
          if (clash) throw new CliError(`audit: --${clash} can't be combined with --input yet.`);
        }

        if (values["file-input"] !== undefined && values.file.length === 0) throw new CliError("audit: --file-input needs --file.");
        for (const path of values.file) {
          let isFile = false;
          try {
            isFile = statSync(path).isFile();
          } catch {}
          if (!isFile) throw new CliError(`audit: --file "${path}": no such file.`);
        }

        const shape = values.shape;
        if (shape !== undefined && !(SHAPE_VALUES as readonly string[]).includes(shape)) {
          throw new CliError(`audit: --shape must be stream or all-at-once, got "${shape}".`);
        }

        const ghostTokens = values["ghost-tokens"];
        if (!ghostTokens) {
          const stray = (["price-in", "price-out", "currency"] as const).find((f) => values[f] !== undefined);
          if (stray) throw new CliError(`audit: --${stray} needs --ghost-tokens.`);
        }
        if (values["price-in"] !== undefined && values["price-out"] === undefined) {
          throw new CliError("audit: --price-in needs --price-out (ghost tokens are output tokens).");
        }
        const currency = values.currency ?? "$";
        if (!/^\S{1,4}$/u.test(currency)) throw new CliError(`audit: --currency must be a symbol of 1 to 4 characters (e.g. $, €, CHF), got "${currency}".`);

        if (values.repo !== undefined && values["server-timings"] === undefined) throw new CliError("audit: --repo needs --server-timings (code pointers are for the calls the server recorded).");
        const repo = values.repo ?? process.cwd();
        let repoIsDir = false;
        try {
          repoIsDir = statSync(repo).isDirectory();
        } catch {}
        if (!repoIsDir) throw new CliError(`audit: --repo must be a folder, got "${repo}".`);
        // The command as run, for the findings' re-test lines. Single quotes, so a shell takes every
        // argument as it is ($, backticks and ! included). The token is in the environment, never here.
        const retest = `caliper ${process.argv.slice(2).map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ")}`;

        let serverTimings: { origin: string; token: string; runs: number } | undefined;
        if (values["server-runs"] !== undefined && values["server-timings"] === undefined) {
          throw new CliError("audit: --server-runs needs --server-timings <origin>.");
        }
        if (values["server-timings"] !== undefined) {
          const token = process.env.CALIPER_TOKEN;
          if (!token) throw new CliError("audit: --server-timings needs CALIPER_TOKEN set in the environment.");
          serverTimings = { origin: parseOrigin(values["server-timings"]), token, runs: serverRuns(values["server-runs"] ?? "3") };
        }

        const { audit } = await import("./audit.js");
        await audit({
          url,
          measure: values.measure ? { name: values.measure } : values["measure-selector"] ? { selector: values["measure-selector"] } : undefined,
          output: values.output,
          // --step and --step-selector, clicked in the order given.
          steps: order.flatMap((o): Measure[] => (o.name === "step" ? [{ name: o.value! }] : o.name === "step-selector" ? [{ selector: o.value! }] : [])),
          runs: positiveInt(values.runs, "--runs"),
          headed: values.headed,
          auth: values.auth,
          timeout: positiveInt(values.timeout, "--timeout"),
          settleMs: positiveInt(values["settle-ms"], "--settle-ms"),
          request: values.request,
          report: values["no-report"] ? undefined : (values.report ?? DEFAULT_REPORT),
          stop: values.stop,
          double: values.double,
          canary: values.canary,
          canaryInput: values["canary-input"],
          csp: values.csp,
          chat: chatRun ? { input: values.input, prompt: values.prompt! } : undefined,
          serverTimings,
          shape: shape as ShapeOverride | undefined,
          repo,
          retest,
          ...(values.file.length > 0 && { files: { paths: values.file.map((p) => resolve(p)), ...(values["file-input"] !== undefined && { input: values["file-input"] }) } }),
          ...(ghostTokens && { ghost: { prices: { in: price(values["price-in"], "--price-in"), out: price(values["price-out"], "--price-out"), currency }, retest } }),
        });
      } catch (err) {
        if (!values["no-report"]) console.log("no report written: the audit stopped on the error below");
        throw err;
      }
    },
  }),
};

// A price per 1M tokens: a number ≥ 0 (a decimal point, no thousands separators), or null when not given.
function price(value: string | undefined, flag: string): number | null {
  if (value === undefined) return null;
  if (!/^\d+(\.\d+)?$/.test(value)) throw new CliError(`audit: ${flag} must be a price per 1M tokens like 2.50 (no currency sign), got "${value}".`);
  return Number(value);
}

// parseArgs has no optional-value options, so a bare `--flag` (followed by nothing, another
// flag, or the <url>) becomes `--flag=<default>`.
function withOptionalValues(args: string[], defaults: Record<string, string>): string[] {
  return args.map((arg, i) => {
    const name = arg.startsWith("--") ? arg.slice(2) : null;
    if (name === null || !(name in defaults)) return arg;
    const next = args[i + 1];
    const takesNext = next !== undefined && !next.startsWith("-") && !/^[a-z][a-z\d+.-]*:\/\//i.test(next);
    return takesNext ? arg : `${arg}=${defaults[name]}`;
  });
}

// An http(s) origin and nothing else (a trailing "/" is fine), normalized the way the browser
// writes it: lowercase host, no default port.
function parseOrigin(value: string): string {
  const fail = () => new CliError(`audit: --server-timings must be an origin like https://api.example.com (scheme, host and optional port), got "${value}".`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw fail();
  }
  const extra = url.pathname !== "/" || url.search || url.hash || url.username || url.password || value.includes("?") || value.includes("#");
  if (!/^https?:$/.test(url.protocol) || extra) throw fail();
  return url.origin;
}

const MAX_SERVER_RUNS = 10;

function serverRuns(value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > MAX_SERVER_RUNS) {
    throw new CliError(`audit: --server-runs must be a whole number from 1 to ${MAX_SERVER_RUNS}, got "${value}".`);
  }
  return n;
}

function positiveInt(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new CliError(`${flag} must be a positive integer, got "${value}".`);
  }
  return n;
}

async function runCommand<O extends OptionsConfig>(name: string, command: Command<O>, rest: string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: withOptionalValues(rest, command.optionalValues ?? {}),
      options: { ...command.options, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (err) {
    throw new CliError(`${name}: ${messageOf(err)}\n\n${USAGE}`);
  }

  // TypeScript can't evaluate parseArgs' result type for a generic O, so name the two views
  // we need: the extra --help flag, and the command's own options.
  const { positionals } = parsed;
  if ((parsed.values as { help?: boolean }).help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1) {
    throw new CliError(`${name}: expected exactly one <url>, got ${positionals.length}.\n\n${USAGE}`);
  }

  const order = (parsed.tokens ?? []).flatMap((t) => (t.kind === "option" ? [{ name: t.name, value: t.value }] : []));
  await command.run({ url: positionals[0]!, values: parsed.values as Values<O>, order });
}

async function main(argv: string[]): Promise<void> {
  const [name, ...rest] = argv;

  if (!name || name === "--help" || name === "-h" || name === "help") {
    console.log(USAGE);
    return;
  }
  if (name === "--version" || name === "-v") {
    // package.json sits next to dist/ in the published package, so the version can't drift.
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    console.log(version);
    return;
  }

  if (!Object.hasOwn(COMMANDS, name)) throw new CliError(`Unknown command "${name}".\n\n${USAGE}`);
  const key = name as keyof typeof COMMANDS;
  // Each branch keeps its command's own option types.
  if (key === "login") await runCommand(name, COMMANDS.login, rest);
  else await runCommand(name, COMMANDS.audit, rest);
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  if (err instanceof CliError) {
    console.error(`error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
}
// The watchdog stopped waiting for browser.close: the browser still holds the process open. Exit
// once stdout and stderr are written (a write callback runs after its data is flushed).
if (isBrowserLeftOpen()) {
  await new Promise((done) => process.stdout.write("", done));
  await new Promise((done) => process.stderr.write("", done));
  process.exit();
}
