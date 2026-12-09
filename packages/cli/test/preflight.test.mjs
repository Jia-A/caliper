// Pre-Flight Time end to end: the built CLI against an app wired with the real caliper-timings
// node adapter (autoMarks on). Before its AI call the route makes 3 calls to a local upstream:
// /flags (400 ms) started first and awaited last (in parallel), then /api/session (150 ms) and
// /v1/profile (250 ms) one after another, then 100 ms of its own work. Fails unless the slowest is
// ranked first, the overlap isn't added up, the idle time is shown, each call points to the right
// line of a fixture project (--repo), and the N/A cases say why. Also: the "Inside the server"
// block names each call's host and path. Run with `npm run test:preflight` (builds first).

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTimings, MemoryStore } from "../../timings/src/node.ts";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auth = fileURLToPath(new URL("./fixtures/empty-auth.json", import.meta.url));
const TOKEN = "preflight-e2e-token-4a2f";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const outputs = [];
const servers = [];
const listen = async (server) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return server.address().port;
};

// The upstream the route calls before the model, and the model (OpenAI-compatible SSE).
const DELAYS = { "/flags": 400, "/api/session": 150, "/v1/profile": 250 };
const upstreamPort = await listen(createServer(async (req, res) => {
  await sleep(DELAYS[req.url] ?? 0);
  res.writeHead(200, { "content-type": "application/json" }).end("{}");
}));
const providerPort = await listen(createServer(async (req, res) => {
  for await (const _ of req);
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (let i = 0; i < 10; i++) {
    await sleep(50);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `w${i} ` } }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}));
const UP = `http://127.0.0.1:${upstreamPort}`;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pre-flight fixture</title></head><body>
<button id="generate">Generate</button><div id="out"></div>
<script>
  const mode = new URLSearchParams(location.search).get("mode") ?? "ai";
  document.getElementById("generate").addEventListener("click", async () => {
    const res = await fetch("/pf/reply?mode=" + mode, { method: "POST", body: "{}" });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) { const { value, done } = await reader.read(); if (done) break; document.getElementById("out").textContent += value.length; }
  });
</script></body></html>`;

const store = new MemoryStore();
const timings = createTimings({ token: TOKEN, store, autoMarks: true, aiHosts: ["localhost"] });
const appPort = await listen(createServer(async (req, res) => {
  if (await timings.handle(req, res)) return;
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/pf") return res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(PAGE);
  if (url.pathname !== "/pf/reply") return res.writeHead(204).end();
  for await (const _ of req);
  const marked = await timings.start(req, res);
  const route = async () => {
    const flags = fetch(`${UP}/flags`).then((r) => r.text());
    await (await fetch(`${UP}/api/session`)).text();
    await (await fetch(`${UP}/v1/profile`)).text();
    await sleep(100); // the server's own work: no outgoing call
    await flags;
    // ?mode=noai: the model's host isn't an AI host (127.0.0.1), so the record has no AI call.
    const model = url.searchParams.get("mode") === "noai" ? `http://127.0.0.1:${providerPort}` : `http://localhost:${providerPort}`;
    const ai = await fetch(`${model}/v1/chat/completions`, { method: "POST", body: "{}" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    for await (const chunk of ai.body) res.write(chunk);
    res.end();
  };
  await (marked ? marked.track(route) : route());
}));
const origin = `http://127.0.0.1:${appPort}`;

// A fixture project: the route's code, with the calls at known lines.
const repo = mkdtempSync(join(tmpdir(), "caliper-pf-repo-"));
writeFileSync(join(repo, "route.js"), [
  "// POST /pf/reply",
  "export async function POST() {",
  "  const flags = fetch(`${UPSTREAM}/flags`).then((r) => r.text());",
  "  await fetch(`${UPSTREAM}/api/session`);",
  "  await fetch(`${UPSTREAM}/v1/profile`);",
  "}",
].join("\n"));
const dir = mkdtempSync(join(tmpdir(), "caliper-pf-"));

async function audit(mode, extra) {
  const report = join(dir, `report-${outputs.length + 1}.html`);
  const args = [cli, "audit", `${origin}/pf?mode=${mode}`, "--measure", "Generate", "--output", "#out", "--request", "POST /pf/reply",
    "--runs", "1", "--auth", auth, "--settle-ms", "500", "--timeout", "15000", "--report", report, ...extra];
  let stdout = "";
  let stderr = "";
  try {
    ({ stdout, stderr } = await run(process.execPath, args, { timeout: 180_000, env: { ...process.env, CALIPER_TOKEN: TOKEN } }));
  } catch (err) {
    ({ stdout = "", stderr = "" } = err);
  }
  outputs.push(`--- ${mode} ${extra.join(" ")}\n${stdout}${stderr}`);
  let html = "";
  try {
    html = readFileSync(report, "utf8");
  } catch {}
  const block = stdout.split(/^pre-flight check$/m)[1]?.split(/^\S/m)[0] ?? "";
  return { stdout, stderr, html, block, verdict: block.split("\n")[1]?.trim() ?? "" };
}

try {
  {
    const { verdict, block, html, stdout } = await audit("ai", ["--server-timings", origin, "--server-runs", "2", "--repo", repo]);
    check(/^(needs work|poor) — Pre-Flight Time \d+ ms \(\d+% of the time to first word\) · slowest before the AI call: GET 127\.0\.0\.1:\d+\/flags \d+ ms$/.test(verdict), `the verdict names the slowest call (got: ${verdict})`);
    const items = [...block.matchAll(/^\s+(\d+) ms\s+\d+%\s+GET 127\.0\.0\.1:\d+(\S+)/gm)].map((m) => [m[2], Number(m[1])]);
    check(items.map((i) => i[0]).join(" ") === "/flags /v1/profile /api/session", `ranked slowest first: /flags, /v1/profile, /api/session (got ${items.map((i) => i[0]).join(", ")})`);
    const ms = Object.fromEntries(items);
    check(ms["/flags"] >= 380 && ms["/v1/profile"] >= 230 && ms["/api/session"] >= 130, `each call's time is about its upstream delay (got ${JSON.stringify(ms)})`);
    const covered = block.match(/time with some outgoing call: (\d+) ms of (\d+) ms \(calls overlap: not added up\)/);
    const sum = items.reduce((s, i) => s + i[1], 0);
    check(!!covered && Number(covered[1]) < sum - 200 && Number(covered[1]) <= Number(covered[2]), `overlap isn't added up: covered ${covered?.[1]} ms of ${covered?.[2]} ms, the calls' sum is ${sum} ms`);
    const idle = Number(block.match(/time with no outgoing call: (\d+) ms — the server's own work/)?.[1]);
    check(idle >= 80, `the 100 ms with no outgoing call is shown (got ${idle} ms)`);
    for (const [path, line] of [["/flags", 3], ["/api/session", 4], ["/v1/profile", 5]]) {
      // The ranked item's row (ms, share, label), then its pointer on the next line.
      const after = block.split(new RegExp(`\\d+ ms\\s+\\d+%\\s+GET 127\\.0\\.0\\.1:\\d+${path.replace(/\//g, "\\/")}\\b`))[1] ?? "";
      check(after.split("\n")[1]?.trim() === `likely made here (text search): route.js:${line}`, `${path} points to route.js:${line} (got: ${after.split("\n")[1]?.trim()})`);
    }
    check(/GET 127\.0\.0\.1:\d+\/api\/session then GET 127\.0\.0\.1:\d+\/v1\/profile ran one after another/.test(block), "things to check: the two calls in a row");
    check(/\/api\/session looks like an auth\/session check \(path segment "session"\) and ran before the AI call in every marked visit \(2 of 2\)/.test(block), "things to check: the auth/session check in every visit");
    check(block.includes("read more: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all"), "read more: MDN Promise.all");
    check(/timeline, marked visit \d \(0 → AI call at \d+ ms\):\n\s+\|[ █]+\| GET/.test(block), "a timeline of the calls");
    check(/^\s+\S pre-flight\s+(needs work|poor) — /m.test(stdout), "a pre-flight line in the summary");
    check(/call\d GET 127\.0\.0\.1:\d+\/api\/session/.test(stdout), "Inside the server: call spans name their method, host and path");
    check(html.includes('<h2 id="preflight-h">Pre-Flight Time</h2>') && html.includes("likely made here (text search): route.js:4") && html.includes('class="pf-bar"'), "the report's section: items, code pointers and the timeline");
  }
  {
    const { verdict, block } = await audit("ai", []);
    check(verdict === "N/A — when the AI call starts can't be seen without caliper-timings (--server-timings)", `no timings: N/A (got: ${verdict})`);
    check(/browser: click → request sent: \d+ ms \(measured\)/.test(block) && /browser: request sent → first byte: \d+ ms \(measured\)/.test(block), "no timings: the browser's part is still shown");
  }
  {
    const { verdict } = await audit("noai", ["--server-timings", origin, "--server-runs", "1", "--repo", repo]);
    check(verdict === "N/A — no AI call in the server record (needs autoMarks: true, with the model's host as an AI host). If your AI call uses a platform binding instead of fetch, auto-marks can't see it yet.", `no AI call: N/A (got: ${verdict})`);
  }
  for (const [args, message] of [
    [["--repo", repo], "audit: --repo needs --server-timings (code pointers are for the calls the server recorded)."],
    [["--server-timings", origin, "--repo", join(repo, "missing")], `audit: --repo must be a folder, got "${join(repo, "missing")}".`],
  ]) {
    let stderr = "";
    try {
      await run(process.execPath, [cli, "audit", `${origin}/pf`, "--measure", "Generate", "--output", "#out", "--no-report", ...args], { env: { ...process.env, CALIPER_TOKEN: TOKEN } });
    } catch (err) {
      stderr = err.stderr ?? "";
    }
    check(stderr.includes(message), `flag error: ${message}`);
  }
} finally {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  rmSync(repo, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) console.log(outputs.join("\n").replace(/^/gm, "     | "));
process.exitCode = failures.length ? 1 : 0;
