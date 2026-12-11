// No silent hang after a run (0.7.1): test:marked sometimes hung after a run's last Playwright call
// until the test killed it at 120 s. Root cause unknown, so every after-run step has a watchdog.
// Here a step is made to never finish (CALIPER_TEST_HANG=<step>@<run>, a test-only hook) and the
// audit must end on its own, name the step and the run, and keep only what was fully measured.
// Run with `npm run test:watchdog` (builds first).

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startFixtureServer } from "./fixtures/server.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auth = fileURLToPath(new URL("./fixtures/empty-auth.json", import.meta.url));
const LIMIT = 60_000; // the 15 s watchdog plus two short runs, with room; a hang is killed here

const server = await startFixtureServer();
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failed++;
};

async function audit(hang, report = null) {
  const started = Date.now();
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, "audit", `${server.url}/stream-nostore`, "--measure", "^generate$",
      "--output", "#out", "--runs", "2", "--auth", auth, "--timeout", "5000", ...(report ? ["--report", report] : ["--no-report"])],
      { timeout: LIMIT, env: { ...process.env, CALIPER_TOKEN: "", CALIPER_TEST_HANG: hang } });
    return { stdout, stderr, code: 0, killed: false, took: Date.now() - started };
  } catch (err) {
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.code, killed: !!err.killed, took: Date.now() - started };
  }
}
const ended = (out) => !out.killed && out.took < LIMIT;
const runLine = (out, n) => out.stdout.split("\n").find((l) => l.startsWith(`run ${n}`)) ?? "(none)";

try {
  // Before the run's numbers exist: the run isn't timed, the next run is.
  let out = await audit("network.stop@1");
  check(ended(out), `network.stop hangs in run 1: the audit ends on its own (took ${out.took} ms)`);
  check(out.stdout.includes(`run 1 (cold) — watchdog: network.stop didn't finish within 15 s; stopped waiting. Not timed: the run's numbers weren't complete.`),
    `names the step and the run (run 1 line: ${runLine(out, 1)})`);
  check(/^run 2 +\d+ ms/m.test(out.stdout), `run 2 is still timed (run 2 line: ${runLine(out, 2)})`);
  check(out.stdout.includes("cold: run 1 stopped by the watchdog"), "the summary says why run 1 has no number");

  // After the numbers exist: they are kept.
  out = await audit("page.close@1");
  check(ended(out), `page.close hangs after run 1: the audit ends on its own (took ${out.took} ms)`);
  check(out.stdout.includes("run 1 (cold) — watchdog: page.close didn't finish within 15 s; stopped waiting. The run's numbers above were measured before this step and are kept."),
    "names the step and the run, keeps the numbers");
  check(/^run 1 \(cold\) +\d+ ms/m.test(out.stdout) && /^run 2 +\d+ ms/m.test(out.stdout) && /cold \d+ ms/.test(out.stdout),
    "run 1 and run 2 both timed, cold in the summary");

  // The browser stops answering for a new page: the audit can't go on, so it ends and says so.
  out = await audit("newPage@2");
  check(ended(out), `newPage hangs for run 2: the audit ends on its own (took ${out.took} ms)`);
  check(out.code === 1 && out.stderr.includes("error: watchdog: newPage for run 2 didn't finish within 15 s; stopped waiting. The browser isn't answering, so the audit ends here: runs before run 2 are above, with no summary or report."),
    `ends with a clear error (stderr: ${out.stderr.trim() || "none"})`);
  check(/^run 1 \(cold\) +\d+ ms/m.test(out.stdout), "run 1's numbers are still printed");

  // Closing the browser at the end. Caliper then exits by itself: the report and the whole terminal
  // output must be written before that exit.
  const dir = mkdtempSync(join(tmpdir(), "caliper-watchdog-"));
  const report = join(dir, "report.html");
  try {
    out = await audit("browser.close", report);
    const WATCHDOG = "watchdog: browser.close didn't finish within 15 s; stopped waiting. Everything above was measured before this step.";
    check(ended(out), `browser.close hangs: the audit ends on its own (took ${out.took} ms)`);
    check(out.stdout.includes(WATCHDOG), "names the step");
    check(out.code === 0, `exit code 0 (got ${out.code})`);
    const lines = out.stdout.trimEnd().split("\n");
    const at = (re) => lines.findIndex((l) => re.test(l));
    const summary = at(/^cold \d+ ms · /);
    const verdict = at(/^verdict$/);
    const wrote = lines.indexOf(`report: wrote ${report}`);
    check(summary >= 0 && verdict > summary && wrote > verdict && lines.at(-1) === WATCHDOG,
      `terminal: summary, verdict, "report: wrote", then the watchdog line last (lines ${summary}, ${verdict}, ${wrote}; last: ${lines.at(-1)})`);
    const html = existsSync(report) ? readFileSync(report, "utf8") : "";
    check(html.trimEnd().endsWith("</html>") && html.includes("<dt>Runs</dt><dd>2"),
      `the report was written whole before the exit (${html.length} bytes, ends with </html>: ${html.trimEnd().endsWith("</html>")})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  await server.close();
}
process.exitCode = failed ? 1 : 0;
