// The test harness ends a hung audit at its 120 s limit, not later (0.7.1). A hung test:marked
// audit was "killed" at 120 s and the test waited until 254 s. execFile's timeout sends SIGTERM;
// Playwright catches it to close the browser gracefully, and a browser that doesn't answer keeps
// that close, and the CLI, waiting. Reproduced here: an audit waits on purpose (a page that never
// renders a frame, --timeout 600000) and its Chromium is frozen (SIGSTOP) at 10 s. With execFile
// and a 20 s limit the result came after 411 s, when Chromium was killed by hand. runCli must
// give the result by ~125 s, with no Chromium left. A safety release at 240 s kills the frozen
// Chromium, so a harness that waits makes this test fail rather than hang.
// Before that, quick checks: every test that runs an audit goes through runCli (a scan of
// test/*.test.mjs), and a hung process is looked at before the kill (capture; a spinning node
// process stands in for the CLI). RUNCLI_QUICK=1 runs only the quick checks.
// Run with `npm run test:runcli` (builds first). Takes about two minutes.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtureServer } from "./fixtures/server.mjs";
import { KILL_AFTER_MS, runCli } from "./runcli.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auth = fileURLToPath(new URL("./fixtures/empty-auth.json", import.meta.url));
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failed++;
};
const chromium = () => {
  try {
    return execFileSync("pgrep", ["-f", "chrome-headless-shell|headless_shell"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
};
const signal = (pids, sig) => pids.forEach((pid) => { try { process.kill(pid, sig); } catch {} });

// Every test that runs an audit goes through runCli, so a hang ends at the limit. Not yet moved
// (their own limits, 60–180 s): listed here, and the list fails once one of them has moved.
const NOT_YET = ["browser", "compose", "ghost", "preflight", "stall", "upload", "watchdog"];
const testDir = fileURLToPath(new URL(".", import.meta.url));
const viaExecFile = readdirSync(testDir).filter((f) => f.endsWith(".test.mjs"))
  .filter((f) => /\bexecFile\b/.test(readFileSync(join(testDir, f), "utf8").replace(/^\s*\/\/.*$/gm, "")))
  .map((f) => f.replace(/\.test\.mjs$/, ""))
  .filter((name) => name !== "runcli" && name !== "version"); // runcli: pgrep only; version: no browser
const moved = viaExecFile.filter((n) => !NOT_YET.includes(n));
check(moved.length === 0, `audits run through runCli (still on execFile: ${moved.join(", ") || "none"})`);
const gone = NOT_YET.filter((n) => !viaExecFile.includes(n));
check(gone.length === 0, `the not-yet-moved list is current (already moved: ${gone.join(", ") || "none"})`);

// A hung audit is looked at before it's killed (capture): the JS stack (inspector, Debugger.pause)
// and a native sample (macOS `sample`), so a busy loop in Caliper's own code shows where it spins.
// A process spinning in a named function stands in for the CLI.
const capDir = mkdtempSync(join(tmpdir(), "caliper-runcli-"));
const spin = await runCli(["-e", "function spinHere() { for (;;) {} } spinHere()"], { timeout: 3000, capture: join(capDir, "spin") });
const capJs = existsSync(join(capDir, "spin.js-stack.txt")) ? readFileSync(join(capDir, "spin.js-stack.txt"), "utf8") : "";
const capNative = existsSync(join(capDir, "spin.sample.txt")) ? readFileSync(join(capDir, "spin.sample.txt"), "utf8") : "";
check(spin.killed, `capture: the spinning process was killed at the limit (killed: ${spin.killed})`);
check(/^spinHere \(no url\):1:\d+$/m.test(capJs), `capture: the JS stack names the spinning function (got: ${capJs.split("\n").slice(0, 3).join(" | ") || "no file"})`);
check(/com\.apple\.main-thread/.test(capNative), `capture: the native sample covers the main thread (${capNative ? `${capNative.split("\n").length} lines` : "no file"})`);
check(spin.took < 3000 + 10_000, `capture: done and killed within 10 s of the limit (took ${spin.took} ms)`);
check(!/Debugger listening|inspector/i.test(spin.stderr), "capture: the inspector's own lines aren't in the stderr the checks see");
// It exits by itself while being looked at (test:marked run 4: the Mac woke from sleep and the audit
// finished during the sample): the files written are still named.
const exited = await runCli(["-e", "const end = Date.now() + 4000; while (Date.now() < end) {}"], { timeout: 3000, capture: join(capDir, "gone") });
check(exited.captured?.length === 2 && exited.captured.every((f) => existsSync(f)),
  `capture: a process that exits during the capture still names its files (captured: ${JSON.stringify(exited.captured)})`);
rmSync(capDir, { recursive: true, force: true });
if (process.env.RUNCLI_QUICK) process.exit(failed ? 1 : 0);

const before = new Set(chromium());
let frozen = [];
const freeze = setTimeout(() => {
  frozen = chromium().filter((pid) => !before.has(pid)); // only this audit's Chromium
  signal(frozen, "SIGSTOP");
}, 10_000);
const release = setTimeout(() => signal(frozen, "SIGKILL"), 240_000);
const server = await startFixtureServer();
let out;
let left = [];
try {
  out = await runCli([cli, "audit", `${server.url}/norender`, "--measure", "^generate$", "--output", "#out", "--runs", "1",
    "--auth", auth, "--timeout", "600000", "--no-report"]);
} finally {
  clearTimeout(freeze);
  clearTimeout(release);
  await new Promise((r) => setTimeout(r, 1000));
  left = chromium().filter((pid) => !before.has(pid)); // counted before the cleanup below
  signal([...frozen, ...left], "SIGKILL"); // none left if runCli did its job
  await server.close();
}
check(frozen.length > 0, `the audit's Chromium was frozen (${frozen.length} processes)`);
check(out.killed, `the audit was hung and killed at the limit (killed: ${out.killed})`);
check(out.took < KILL_AFTER_MS + 5000, `the result came by ${(KILL_AFTER_MS + 5000) / 1000} s (took ${out.took} ms)`);
check(left.length === 0, `no Chromium left behind (${left.length} left)`);
process.exitCode = failed ? 1 : 0;
