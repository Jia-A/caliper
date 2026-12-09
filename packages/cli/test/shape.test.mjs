// The answer-shape fingerprint, end to end: the built CLI against /shape?kind=… (stream, json,
// buffered SSE), then --shape overriding what was detected, then a bad --shape value. The
// inconclusive outcome is covered in test/shape.test.ts with measured timings: a burst with no
// pause gave 16–17 data events in a plain page but 1 through the CLI, so no fixture pins it here.
// Fails unless the terminal's fingerprint block and the HTML report's Fingerprint section show the
// same line with its evidence, and the report's footnote names the provisional constant.
// Run with `npm run test:shape` (builds first).

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SHAPE_TOKENS, startFixtureServer } from "./fixtures/server.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auth = fileURLToPath(new URL("./fixtures/empty-auth.json", import.meta.url));

const server = await startFixtureServer();
const dir = mkdtempSync(join(tmpdir(), "caliper-shape-"));
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const outputs = [];

async function audit(kind, extra = []) {
  const report = join(dir, `report-${outputs.length + 1}.html`); // one per audit, never reused
  const args = [cli, "audit", `${server.url}/shape?kind=${kind}`, "--measure", "Generate", "--output", "#out", "--request", "POST /shape/reply",
    "--runs", "2", "--auth", auth, "--settle-ms", "500", "--timeout", "15000", "--report", report, ...extra];
  let stdout = "";
  let stderr = "";
  let code = 0;
  try {
    ({ stdout, stderr } = await run(process.execPath, args, { timeout: 120_000 }));
  } catch (err) {
    ({ stdout = "", stderr = "" } = err);
    code = err.code ?? 1;
  }
  outputs.push(`--- ${kind} ${extra.join(" ")}\n${stdout}${stderr}`);
  let html = "";
  try {
    html = readFileSync(report, "utf8");
  } catch {}
  const line = stdout.match(/^fingerprint\n\s+answer arrives\s+(.+)$/m)?.[1] ?? null;
  return { stdout, stderr, code, html, line };
}

const esc = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

try {
  {
    const { line, html } = await audit("stream");
    check(/^stream \(median \d+ data events over [\d.]+ (s|ms), longest pause \d+ ms, text\/event-stream; 2 runs\)$/.test(line ?? ""), `stream: terminal says stream with its evidence (got: ${line})`);
    const events = Number(line?.match(/median (\d+) data events/)?.[1]);
    check(events === SHAPE_TOKENS, `stream: one data event per token (${SHAPE_TOKENS}; got ${events})`);
    check(!!line && html.includes(`<h2 id="fingerprint-h">Fingerprint</h2>`) && html.includes(esc(line)), "stream: the HTML report's Fingerprint section shows the same line");
    check(html.includes("Provisional: &quot;stream&quot; means at least one pause of 24 ms or more") && html.includes("comes from local fixtures only") && html.includes("will be recalibrated on real apps"), "stream: the report's footnote names the provisional 24 ms and where it came from");
  }
  {
    const { line } = await audit("json");
    check(line === "all at once (1 data event, application/json; 2 runs)", `json: all at once (got: ${line})`);
  }
  {
    const { line } = await audit("buffered");
    check(line === "all at once (1 data event, though text/event-stream; 2 runs)", `buffered SSE: all at once, and says it disagrees with its content-type (got: ${line})`);
  }
  {
    const { line, html } = await audit("stream", ["--shape", "all-at-once"]);
    check(/^all at once — set by user \(detected: stream, median \d+ data events over .+; 2 runs\)$/.test(line ?? ""), `--shape all-at-once: set by user, with what was detected (got: ${line})`);
    check(!!line && html.includes(esc(line)), "--shape: the HTML report shows the same line");
  }
  {
    const { code, stderr, html } = await audit("stream", ["--shape", "fast"]);
    check(code !== 0 && stderr.includes('audit: --shape must be stream or all-at-once, got "fast".'), `a bad --shape value is a clear error (got exit ${code}: ${stderr.trim().split("\n")[0]})`);
    check(html === "", "a bad --shape value writes no report");
  }
} finally {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) console.log(outputs.join("\n").replace(/^/gm, "     | "));
process.exitCode = failures.length ? 1 : 0;
