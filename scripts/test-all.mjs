// npm run test:all — the suite CLAUDE.md lists before any commit, in its order, each script with
// `npm run -s <script>` in its package. Run from the repo root: the list is read from ./CLAUDE.md's
// "- Before any commit:" line, e.g. "typecheck + test:a, test:b (packages/cli); typecheck + test
// (packages/timings); test:runner (repo root)", so the list lives in one place.
//
// On macOS it runs under `caffeinate -i`, so the Mac can't idle-sleep during the suite: an idle
// sleep in the middle of test:marked made an audit look hung (0.7.1, pmset log). Elsewhere, a plain
// run. CALIPER_TEST_ALL_PLATFORM=<platform> stands in for process.platform (the runner's own test).
//
// Every script runs, even after a failure; each gets one PASS/FAIL line with its time, a failing
// one its output too; then a summary. Exit 1 when any failed. --dry-run prints the plan only.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const platform = process.env.CALIPER_TEST_ALL_PLATFORM || process.platform;
const dryRun = process.argv.includes("--dry-run");
const AWAKE = "CALIPER_TEST_ALL_AWAKE"; // set inside the caffeinate run

if (platform === "darwin" && !process.env[AWAKE]) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync("caffeinate", ["-i", process.execPath, self, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, [AWAKE]: "1" } });
  if (r.error) {
    console.error(`test:all: couldn't start caffeinate (${r.error.message})`);
    process.exit(1);
  }
  process.exit(r.status ?? 1);
}

function plan() {
  const line = readFileSync("CLAUDE.md", "utf8").split("\n").find((l) => l.startsWith("- Before any commit:"));
  if (!line) throw new Error('CLAUDE.md has no "- Before any commit:" line');
  return line.replace("- Before any commit:", "").replace(/\.\s*$/, "").split(";").map((group) => {
    const m = group.trim().match(/^(.*)\((.+)\)$/);
    if (!m) throw new Error(`can't read "${group.trim()}" (want: scripts (directory))`);
    const dir = m[2].trim();
    return { dir: dir === "repo root" ? "." : dir, scripts: m[1].split(/[+,]/).map((s) => s.trim()).filter(Boolean) };
  });
}

// caffeinate keeps the command in its own process and holds the assertion from a forked process
// "on behalf of" it; pmset lists that assertion with this process's pid.
function how() {
  if (platform !== "darwin") return "plain run (not macOS)";
  let held = false;
  try {
    const out = execFileSync("pmset", ["-g", "assertions"], { encoding: "utf8" });
    held = new RegExp(`\\(caffeinate\\): [^\\n]*PreventUserIdleSystemSleep[^\\n]*\\n\\s*Details: caffeinate asserting on behalf of [^\\n]*\\(pid ${process.pid}\\)`).test(out);
  } catch {}
  return `under caffeinate -i: the Mac can't idle-sleep during the suite (${held ? `pmset: caffeinate holds PreventUserIdleSystemSleep for pid ${process.pid}` : "pmset shows no caffeinate assertion for this process"})`;
}

const groups = plan();
console.log(`test:all — ${how()}`);
for (const g of groups) console.log(`${g.dir}: ${g.scripts.join(", ")}`);
if (dryRun) process.exit(0);

const run = (dir, script) =>
  new Promise((resolve) => {
    const child = spawn("npm", ["run", "-s", script], { cwd: join(process.cwd(), dir), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => resolve({ code: 1, out: `${out}${err.message}\n` }));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });

const failed = [];
let total = 0;
for (const { dir, scripts } of groups) {
  const name = dir === "." ? "root" : dir.split("/").pop();
  for (const script of scripts) {
    total++;
    const started = Date.now();
    const { code, out } = await run(dir, script);
    const took = `${Math.round((Date.now() - started) / 1000)} s`;
    if (code === 0) {
      console.log(`PASS ${name} ${script} ${took}`);
    } else {
      failed.push(`${name} ${script}`);
      console.log(`FAIL ${name} ${script} ${took} (exit ${code})`);
      console.log(out.trimEnd().replace(/^/gm, "     | "));
    }
  }
}
console.log(failed.length ? `test:all: ${failed.length} of ${total} failed — ${failed.join(", ")}` : `test:all: all ${total} passed`);
process.exitCode = failed.length ? 1 : 0;
