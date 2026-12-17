// `npm run test:all` runs the suite CLAUDE.md lists before any commit, in its order, and on macOS
// under `caffeinate -i`: an idle sleep in the middle of a run made test:marked look hung (0.7.1).
// Fails unless --dry-run (the plan, nothing run):
//   - lists every package's scripts exactly as CLAUDE.md's "Before any commit" line names them;
//   - on macOS, says it runs under caffeinate -i, and pmset shows caffeinate's assertion for its pid;
//   - elsewhere (CALIPER_TEST_ALL_PLATFORM=linux stands in), says it's a plain run.
// A failing script makes test:all exit 1 and name it (a fake CLAUDE.md with a script that fails).
// Run with `npm run test:runner` (repo root).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./test-all.mjs", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
let failed = 0;
const check = (ok, what, out = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) {
    failed++;
    if (out) console.log(out.replace(/^/gm, "     | "));
  }
};
// Without the marker test:all sets inside its caffeinate run: run from test:all, the runner under
// test would otherwise skip caffeinate, and the macOS check would test nothing.
const { CALIPER_TEST_ALL_AWAKE: _, ...outer } = process.env;
const run = (args, env = {}, cwd = root) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env: { ...outer, ...env } });

// The list, as CLAUDE.md has it: "typecheck + test:a, test:b (packages/cli); typecheck + test (packages/timings)".
const line = readFileSync(join(root, "CLAUDE.md"), "utf8").split("\n").find((l) => l.startsWith("- Before any commit:"));
const want = line.replace("- Before any commit:", "").replace(/\.\s*$/, "").split(";").map((g) => {
  const [, names, dir] = g.trim().match(/^(.*)\((.+)\)$/);
  return `${dir.trim() === "repo root" ? "." : dir.trim()}: ${names.split(/[+,]/).map((n) => n.trim()).join(", ")}`;
});

const plan = run(["--dry-run"]);
const out = plan.stdout + plan.stderr;
check(plan.status === 0, `dry run exits 0 (got ${plan.status})`, out);
for (const w of want) check(out.split("\n").includes(w), `dry run lists "${w.slice(0, 60)}…"`, out);
if (process.platform === "darwin") {
  check(/under caffeinate -i: the Mac can't idle-sleep during the suite \(pmset: caffeinate holds PreventUserIdleSystemSleep for pid \d+\)/.test(out),
    "macOS: runs under caffeinate -i, and pmset shows its assertion for the runner's pid", out);
}
const linux = run(["--dry-run"], { CALIPER_TEST_ALL_PLATFORM: "linux" });
check((linux.stdout + linux.stderr).includes("plain run (not macOS)"), "elsewhere: a plain run", linux.stdout + linux.stderr);

// A failing script: exit 1, named. A fake repo: CLAUDE.md + one package whose `bad` script fails.
const fake = mkdtempSync(join(tmpdir(), "caliper-test-all-"));
mkdirSync(join(fake, "pkg"));
writeFileSync(join(fake, "CLAUDE.md"), "# x\n- Before any commit: good + bad (pkg).\n");
writeFileSync(join(fake, "pkg", "package.json"), JSON.stringify({ name: "pkg", scripts: { good: "node -e 0", bad: "node -e \"console.log('broken here'); process.exit(3)\"" } }));
const bad = run([], { CALIPER_TEST_ALL_PLATFORM: "linux" }, fake);
const badOut = bad.stdout + bad.stderr;
check(bad.status === 1, `a failing script: exit 1 (got ${bad.status})`, badOut);
check(/^PASS pkg good /m.test(badOut) && /^FAIL pkg bad /m.test(badOut), "a failing script: each script's own line", badOut);
check(badOut.includes("broken here"), "a failing script: its output is shown", badOut);
check(/^test:all: 1 of 2 failed — pkg bad$/m.test(badOut), "a failing script: the summary names it", badOut);
rmSync(fake, { recursive: true, force: true });
process.exitCode = failed ? 1 : 0;
