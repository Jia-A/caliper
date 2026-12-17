// --file: set files on the page's file input before the click. /upload is an upload-then-analyse
// page (upload-page.html): its file input is hidden behind a label, it takes ?prepare ms to read the
// file and enable "Analyse", and the answer's first word comes ~UPLOAD_FIRST_MS after the click.
// The upload time must be its own measured line, never part of the time to first word.
// Run with `npm run test:upload` (builds first).

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFixtureServer, UPLOAD_FIRST_MS } from "./fixtures/server.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auth = fileURLToPath(new URL("./fixtures/empty-auth.json", import.meta.url));
const png = fileURLToPath(new URL("./fixtures/upload-sample.png", import.meta.url));
const pdf = fileURLToPath(new URL("./fixtures/upload-sample.pdf", import.meta.url));
const PREPARE_MS = 1500;
const SHARED = "All runs share one browser profile: anything the app saves (history, galleries, drafts) carries over from run 1 to later runs. Run 1 is a first visit; later runs include what earlier runs saved.";

let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failed++;
};
const audit = async (args, settleMs = 500) => {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, "audit", ...args, "--auth", auth, ...(args.includes("--report") ? [] : ["--no-report"]), "--settle-ms", String(settleMs), "--timeout", "15000"], { timeout: 180_000 });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.code ?? 1 };
  }
};
const uploads = (stdout) => [...stdout.matchAll(/upload took (\d+) ms/g)].map((m) => Number(m[1]));
const firstWords = (stdout) => [...stdout.matchAll(/^run \d+[^\n]*?(\d+) ms$/gm)].map((m) => Number(m[1]));

const server = await startFixtureServer();
try {
  // The page's only file input is found and used; the upload is timed apart from the answer.
  // --settle-ms 2000 outlasts the page's PREPARE_MS of reading the file with nothing on screen.
  const one = await audit([`${server.url}/upload?prepare=${PREPARE_MS}`, "--file", png, "--measure", "^Analyse$", "--output", "#out", "--runs", "2"], 2000);
  check(one.code === 0, `one input: the audit completes (stderr: ${one.stderr.trim() || "none"})`);
  check(one.stdout.includes('--file: using the page\'s only file input, <input type="file" id="file">'), "one input: names the input it found");
  const up = uploads(one.stdout);
  check(up.length === 2, `one input: an upload line per run (got ${up.length})`);
  check(up.length === 2 && up.every((ms) => ms >= PREPARE_MS && ms < PREPARE_MS + 1500), `one input: each upload took the page's ${PREPARE_MS} ms or a little more (got ${up.join(", ")})`);
  const fw = firstWords(one.stdout);
  check(fw.length === 2 && fw.every((ms) => ms >= UPLOAD_FIRST_MS && ms < PREPARE_MS), `one input: the time to first word leaves the upload out (got ${fw.join(", ")}; upload ${PREPARE_MS} ms)`);
  check(/upload \(before the click, not in the times above\): cold \d+ ms · median \d+ ms · worst \d+ ms/.test(one.stdout), "one input: a cold · median · worst line for the upload");
  check(!one.stdout.includes("Note: --file sends"), "a local page: no note that the file leaves the machine");
  check(one.stdout.split(SHARED).length === 2, `shared profile: said once in the terminal (${one.stdout.split(SHARED).length - 1} times)`);

  // Known limit: work that changes nothing on the page for longer than --settle-ms isn't waited
  // for. The upload time then ends early; the click still waits for the button to be enabled, and
  // that wait is in neither number.
  const short = await audit([`${server.url}/upload?prepare=${PREPARE_MS}`, "--file", png, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"], 500);
  const shortUp = uploads(short.stdout);
  const shortFw = firstWords(short.stdout);
  check(short.code === 0 && shortUp.length === 1 && shortUp[0] < PREPARE_MS && shortFw.length === 1 && shortFw[0] < PREPARE_MS,
    `limit: silent work longer than --settle-ms ends the upload time early, and stays out of the first word (upload ${shortUp.join(", ")}; first word ${shortFw.join(", ")})`);

  // No file input: a clear stop, asking for --file-input.
  const none = await audit([`${server.url}/upload?inputs=0`, "--file", png, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  // The help says an input in a frame or added by a click isn't supported: the error mustn't send
  // the user to --file-input for those.
  check(none.code !== 0 && none.stderr.includes("--file: no <input type=\"file\"> on the page after it loaded. Caliper sets --file on the page itself, before any --step: a file input inside a frame, one that only appears after a click, and an upload with no file input (drag-and-drop, the File System Access picker) aren't supported."),
    `no input: stops and says which uploads aren't supported (stderr: ${none.stderr.trim()})`);
  check(!none.stderr.includes("--file-input"), "no input: doesn't suggest --file-input");
  check(uploads(none.stdout).length === 0 && firstWords(none.stdout).length === 0, "no input: no number");

  // Several file inputs: Caliper won't pick one; it lists them.
  const two = await audit([`${server.url}/upload?inputs=2`, "--file", png, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(two.code !== 0 && two.stderr.includes('--file: 2 file inputs on the page, so Caliper won\'t pick one:\n  <input type="file" id="file">\n  <input type="file" id="other-file">\nName the one to use with --file-input <selector>.'),
    `two inputs: stops, lists both, asks for --file-input (stderr: ${two.stderr.trim()})`);

  // --file-input picks one of them (and the report says so).
  const reportPath = join(mkdtempSync(join(tmpdir(), "caliper-upload-")), "report.html");
  const picked = await audit([`${server.url}/upload?inputs=2`, "--file", png, "--file-input", "#other-file", "--measure", "^Analyse$", "--output", "#out", "--runs", "1", "--report", reportPath]);
  const html = picked.code === 0 ? readFileSync(reportPath, "utf8") : "";
  check(/<dt>Upload<\/dt><dd class="wrap"><code>upload-sample\.png<\/code> set on <code>&lt;input type=&quot;file&quot; id=&quot;other-file&quot;&gt;<\/code> after the page loaded, before the steps and the click; upload \(before the click, not in the times above\): cold \d+ ms · worst \d+ ms<\/dd>/.test(html),
    "--file-input: the report's Upload row names the file, the input and the upload time");
  check(html.split(SHARED).length === 2, "shared profile: said once in the HTML report");
  check(picked.code === 0 && picked.stdout.includes('--file: using --file-input "#other-file", <input type="file" id="other-file">') && uploads(picked.stdout).length === 1,
    `--file-input: uses the named input (stderr: ${picked.stderr.trim() || "none"})`);

  // --file-input on something that isn't a file input.
  const wrong = await audit([`${server.url}/upload`, "--file", png, "--file-input", "#analyse", "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(wrong.code !== 0 && wrong.stderr.includes('--file-input "#analyse" matches an element that isn\'t an <input type="file">.'), `--file-input on a button: a clear error (stderr: ${wrong.stderr.trim()})`);

  // A --file that doesn't exist: stopped before any browser starts.
  const missing = await audit([`${server.url}/upload`, "--file", "/nonexistent/stamp.png", "--measure", "^Analyse$", "--output", "#out"]);
  check(missing.code !== 0 && missing.stderr.includes('--file "/nonexistent/stamp.png": no such file.'), `missing file: a clear error (stderr: ${missing.stderr.trim()})`);
  // --file-input without --file.
  const lone = await audit([`${server.url}/upload`, "--file-input", "#file", "--measure", "^Analyse$", "--output", "#out"]);
  check(lone.code !== 0 && lone.stderr.includes("--file-input needs --file."), `--file-input alone: a clear error (stderr: ${lone.stderr.trim()})`);

  // The extra runs re-upload too: --stop, --double and --ghost-tokens' walk-away run.
  const extras = await audit([`${server.url}/upload?prepare=300`, "--file", png, "--measure", "^Analyse$", "--output", "#out", "--runs", "1", "--stop", "^Stop$", "--double", "--ghost-tokens"]);
  check(extras.stdout.includes("This audit triggers the AI feature up to 5 times (1 timed + 1 Stop check + 2 double-send + 1 walk-away), and uploads --file 4 times (once per page load)."),
    "--stop --double --ghost-tokens with --file: the opening line counts every run and every upload");
  check(extras.code === 0, `--stop --double --ghost-tokens with --file: completes (stderr: ${extras.stderr.trim() || "none"})`);
  const labels = [...extras.stdout.matchAll(/^ {2}(\S[^:\n]*): upload took \d+ ms/gm)].map((m) => m[1]);
  check(uploads(extras.stdout).length === 4 && ["Stop run", "double-send run", "walk-away run"].every((l) => labels.includes(l)),
    `--stop --double --ghost-tokens with --file: every extra run re-uploads, each said (got ${uploads(extras.stdout).length}: ${labels.join(", ")})`);
  check(/stop check\s+\S/.test(extras.stdout) && /double-send check\s+\S/.test(extras.stdout) && /ghost tokens check\s+\S/.test(extras.stdout), "--stop --double --ghost-tokens with --file: each check reports");
  // Coverage. The first word the page shows says what it sent: "<n> files, <bytes> bytes:".
  const firstWordShows = (stdout) => /first word shows\s+"([^"]*)"/.exec(stdout)?.[1] ?? "";
  const ACCEPT = encodeURIComponent("image/*,application/pdf");
  const scratch = mkdtempSync(join(tmpdir(), "caliper-upload-files-"));

  // A PDF on an input that accepts images and PDFs.
  const asPdf = await audit([`${server.url}/upload?accept=${ACCEPT}`, "--file", pdf, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(asPdf.code === 0 && uploads(asPdf.stdout).length === 1 && firstWordShows(asPdf.stdout).startsWith(`1 file, ${statSync(pdf).size} bytes`),
    `PDF: uploaded and timed (upload ${uploads(asPdf.stdout).join(", ")} ms; page sent "${firstWordShows(asPdf.stdout)}"; stderr: ${asPdf.stderr.trim() || "none"})`);

  // Two files on a multiple input: both reach the page.
  const both = await audit([`${server.url}/upload?multiple=1`, "--file", png, "--file", pdf, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(both.code === 0 && both.stdout.includes("each run sets 2 files again") && firstWordShows(both.stdout).startsWith(`2 files, ${statSync(png).size + statSync(pdf).size} bytes`),
    `two files on a multiple input: both sent (page sent "${firstWordShows(both.stdout)}"; stderr: ${both.stderr.trim() || "none"})`);
  // Two files on an input without multiple: stopped before setting anything.
  const notMultiple = await audit([`${server.url}/upload`, "--file", png, "--file", pdf, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(notMultiple.code !== 0 && notMultiple.stderr.includes('--file was given 2 times, but <input type="file" id="file"> takes one file (no multiple attribute).'),
    `two files, no multiple: a clear error (stderr: ${notMultiple.stderr.trim()})`);

  // A ~20 MB file, generated here and never committed.
  const big = join(scratch, "big-20mb.bin");
  writeFileSync(big, randomBytes(20 * 1024 * 1024));
  const large = await audit([`${server.url}/upload`, "--file", big, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(large.code === 0 && uploads(large.stdout).length === 1 && firstWordShows(large.stdout).startsWith(`1 file, ${20 * 1024 * 1024} bytes`),
    `20 MB file: uploaded and timed (upload ${uploads(large.stdout).join(", ")} ms; page sent "${firstWordShows(large.stdout)}"; stderr: ${large.stderr.trim() || "none"})`);

  // A file whose type doesn't match accept: the page rejects it and keeps Analyse disabled. Caliper
  // says so, with the mismatch, instead of a bare timeout.
  const txt = join(scratch, "notes.txt");
  writeFileSync(txt, "plain text, not an image\n");
  const rejected = await audit([`${server.url}/upload?accept=${ACCEPT}`, "--file", txt, "--measure", "^Analyse$", "--output", "#out", "--runs", "1"]);
  check(rejected.stdout.includes('--file: notes.txt (text/plain) doesn\'t match the file input\'s accept="image/*,application/pdf"; the page may reject it.'),
    `type mismatch: said as soon as the file is set (stdout: ${rejected.stdout.split("\n").filter((l) => l.includes("--file")).join(" | ")})`);
  check(rejected.code !== 0 && rejected.stderr.includes('--measure "^Analyse$" stayed disabled for 15000 ms after --file was set: the page may have rejected the file (notes.txt (text/plain) doesn\'t match accept="image/*,application/pdf").'),
    `type mismatch: a clear stop, not a bare timeout (stderr: ${rejected.stderr.trim()})`);
  check(!rejected.stderr.includes("locator.click"), "type mismatch: no bare Playwright timeout");
  // A matching file: no mismatch note.
  check(!asPdf.stdout.includes("doesn't match"), "PDF on an input that accepts PDFs: no mismatch note");
} finally {
  await server.close();
}

process.exitCode = failed ? 1 : 0;
