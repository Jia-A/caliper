// Ghost Tokens on a real Next.js app (next build + next start), local only: a mock provider streams
// 30 chunks 100 ms apart, and two routes call it. forward passes request.signal to the model call and
// pipes the body through; noforward doesn't, and reads the model's stream to its end itself.
// Caliper's walk-away run (--ghost-tokens, marked with --server-timings) must find:
//   forward    0 bytes from the provider after the client left
//   noforward  more than 0 bytes after the client left
// Uses this repo's caliper-timings (built and packed, installed with --no-save) and CLI (built).
// Run with `npm test` here (npm install first). Prints how long it took.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const started = Date.now();
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failed++; };

// 1. This repo's caliper-timings and CLI, built; the timings package packed and installed here.
sh("npm", ["run", "-s", "build"], join(repo, "packages", "timings"));
sh("npm", ["run", "-s", "build"], join(repo, "packages", "cli"));
const packDir = mkdtempSync(join(tmpdir(), "caliper-timings-pack-"));
sh("npm", ["pack", "--silent", "--pack-destination", packDir], join(repo, "packages", "timings"));
const tgz = join(packDir, readdirSync(packDir).find((f) => f.endsWith(".tgz")));
sh("npm", ["install", "--no-save", "--silent", tgz], here);
sh("npx", ["next", "build"], here);
console.log(`setup (build, pack, install, next build): ${Math.round((Date.now() - started) / 1000)} s`);

// 2. The mock provider and the app, on free ports.
const [providerPort, appPort] = [await freePort(), await freePort()];
const token = randomBytes(16).toString("hex");
const providerLog = [];
const provider = spawn(process.execPath, [join(here, "provider.mjs"), String(providerPort)], { stdio: ["ignore", "pipe", "inherit"] });
provider.stdout.on("data", (d) => providerLog.push(...String(d).trim().split("\n")));
const app = spawn(join(here, "node_modules", ".bin", "next"), ["start", "-p", String(appPort), "-H", "127.0.0.1"], {
  cwd: here, stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, CALIPER_TOKEN: token, PROVIDER_URL: `http://127.0.0.1:${providerPort}/chat` },
});
const origin = `http://127.0.0.1:${appPort}`;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(origin)).ok) break; } catch {}
    if (i > 100) throw new Error("next start didn't answer within 20 s");
    await new Promise((r) => setTimeout(r, 200));
  }

  // 3. One walk-away run per route, marked. No --stop: the walk-away run is what's checked.
  const afterLeaving = {};
  for (const mode of ["forward", "noforward"]) {
    const t = Date.now();
    let stdout = "";
    try {
      stdout = execFileSync(process.execPath, [join(repo, "packages", "cli", "dist", "cli.js"), "audit", `${origin}/?mode=${mode}`,
        "--measure", "^Generate$", "--output", "#out", "--runs", "1", "--server-timings", origin, "--server-runs", "1", "--ghost-tokens", "--no-report"],
        { encoding: "utf8", env: { ...process.env, CALIPER_TOKEN: token }, timeout: 180_000 });
    } catch (err) {
      stdout = err.stdout ?? "";
      console.log(err.stderr ?? "");
    }
    const left = stdout.slice(stdout.indexOf("Left the page (navigated away):"));
    const m = /^\s+· (\d+) bytes from the provider after the client left/m.exec(left);
    afterLeaving[mode] = m ? Number(m[1]) : null;
    console.log(`${mode}: ${left.split("\n")[0].trim()} — ${afterLeaving[mode] ?? "?"} bytes after leaving (${Math.round((Date.now() - t) / 1000)} s)`);
  }
  check(afterLeaving.forward === 0, `forward: 0 bytes from the provider after leaving (got ${afterLeaving.forward})`);
  check(afterLeaving.noforward !== null && afterLeaving.noforward > 0, `noforward: bytes from the provider after leaving > 0 (got ${afterLeaving.noforward})`);
  await new Promise((r) => setTimeout(r, 500)); // the provider's last log lines
  console.log(`provider (every call, in order): ${providerLog.join(" | ")}`);
} finally {
  app.kill();
  provider.kill();
}
console.log(`took ${Math.round((Date.now() - started) / 1000)} s`);
process.exitCode = failed ? 1 : 0;
