// `caliper --version` and `-v` print the package version from package.json, and nothing else.
// Run with `npm run test:version` (builds first).

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failed++;
};
for (const flag of ["--version", "-v"]) {
  let out;
  try {
    out = { ...(await run(process.execPath, [cli, flag])), code: 0 };
  } catch (err) {
    out = { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.code };
  }
  check(out.code === 0 && out.stdout === `${version}\n` && out.stderr === "", `${flag} prints ${version} and exits 0 (got ${JSON.stringify(out.stdout)}, stderr ${JSON.stringify(out.stderr)}, code ${out.code})`);
}
const help = (await run(process.execPath, [cli, "--help"])).stdout;
check(/caliper --version/.test(help), "--help lists --version");
process.exitCode = failed ? 1 : 0;
