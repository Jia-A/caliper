// Ghost Tokens end to end: the built CLI against an app wired with the real caliper-timings node
// adapter (autoMarks on), whose route calls a mock OpenAI-compatible provider that streams 30
// tokens 100 ms apart and sends usage at the end. ?mode=ignore keeps reading after the client
// leaves; ?mode=forward passes the abort on to the provider call; ?mode=plain's provider answers
// text/plain (a format Caliper can't count). Also: no --server-timings (browser only, N/A), no
// price (a hint), the flags' errors, and that no record holds the answer's text.
// Run with `npm run test:ghost` (builds first). Local servers only.

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTimings, MemoryStore } from "../../timings/src/node.ts";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auth = fileURLToPath(new URL("./fixtures/empty-auth.json", import.meta.url));
const TOKEN = "ghost-e2e-token-7d1c";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const outputs = [];

// The provider: /chat streams OpenAI Chat Completions chunks then usage; /plain streams text/plain.
const WORDS = Array.from({ length: 30 }, (_, i) => `word${i} `);
const providerCalls = [];
const provider = createServer(async (req, res) => {
  for await (const _ of req);
  const call = { path: req.url, written: 0, closedEarly: false };
  providerCalls.push(call);
  res.on("close", () => (call.closedEarly = !res.writableFinished));
  const plain = req.url === "/plain";
  res.writeHead(200, { "content-type": plain ? "text/plain" : "text/event-stream" });
  for (const w of WORDS) {
    await sleep(100);
    if (res.destroyed) return;
    res.write(plain ? w : `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: w } }] })}\n\n`);
    call.written++;
  }
  if (!plain) res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`);
  res.end();
});
await new Promise((r) => provider.listen(0, "127.0.0.1", r));
const providerUrl = `http://127.0.0.1:${provider.address().port}`;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Ghost fixture</title></head><body>
<button id="generate">Generate</button> <button id="stop">Stop</button><div id="out"></div>
<script>
  const mode = new URLSearchParams(location.search).get("mode");
  let controller = null;
  document.getElementById("stop").addEventListener("click", () => controller?.abort());
  document.getElementById("generate").addEventListener("click", async () => {
    controller = new AbortController();
    const out = document.getElementById("out");
    try {
      const res = await fetch("/ghost/reply?mode=" + mode, { method: "POST", body: "{}", signal: controller.signal });
      const sse = res.headers.get("content-type").startsWith("text/event-stream");
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!sse) { out.textContent += value; continue; }
        buffer += value;
        const events = buffer.split("\\n\\n");
        buffer = events.pop();
        for (const e of events) {
          const data = e.replace(/^data: /, "");
          if (data === "[DONE]") continue;
          const delta = JSON.parse(data).choices[0]?.delta?.content;
          if (delta) out.textContent += delta;
        }
      }
    } catch {}
  });
</script></body></html>`;

// The app, with the real caliper-timings node adapter.
const store = new MemoryStore();
const timings = createTimings({ token: TOKEN, store, autoMarks: true, aiHosts: ["127.0.0.1"] });
const records = [];
const app = createServer(async (req, res) => {
  if (await timings.handle(req, res)) return;
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/ghost") return res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(PAGE);
  if (url.pathname !== "/ghost/reply") return res.writeHead(204).end();
  for await (const _ of req);
  const mode = url.searchParams.get("mode");
  const marked = await timings.start(req, res);
  if (marked) records.push(marked.id);
  res.on("error", () => {});
  const route = async () => {
    const controller = new AbortController();
    if (mode === "forward") res.on("close", () => !res.writableFinished && controller.abort());
    let up;
    try {
      up = await fetch(`${providerUrl}/${mode === "plain" ? "plain" : "chat"}`, { method: "POST", body: "{}", signal: controller.signal });
    } catch {
      return res.destroy();
    }
    res.writeHead(200, { "content-type": up.headers.get("content-type"), "cache-control": "no-store" });
    try {
      for await (const chunk of up.body) if (!res.destroyed) res.write(chunk);
    } catch {
      // aborted: stop reading
    }
    res.end();
  };
  await (marked ? marked.track(route) : route());
});
await new Promise((r) => app.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${app.address().port}`;
const dir = mkdtempSync(join(tmpdir(), "caliper-ghost-"));

async function audit(mode, extra) {
  const report = join(dir, `report-${outputs.length + 1}.html`);
  const args = [cli, "audit", `${origin}/ghost?mode=${mode}`, "--measure", "Generate", "--stop", "Stop", "--output", "#out", "--request", "POST /ghost/reply",
    "--runs", "1", "--auth", auth, "--settle-ms", "500", "--timeout", "15000", "--report", report, "--ghost-tokens", ...extra];
  let stdout = "";
  let stderr = "";
  let code = 0;
  try {
    ({ stdout, stderr } = await run(process.execPath, args, { timeout: 180_000, env: { ...process.env, CALIPER_TOKEN: TOKEN } }));
  } catch (err) {
    ({ stdout = "", stderr = "" } = err);
    code = err.code ?? 1;
  }
  outputs.push(`--- ${mode} ${extra.join(" ")}\n${stdout}${stderr}`);
  let html = "";
  try {
    html = readFileSync(report, "utf8");
  } catch {}
  const block = stdout.split(/^ghost tokens check$/m)[1]?.split(/^\S/m)[0] ?? "";
  const verdict = block.split("\n")[1]?.trim() ?? "";
  // A part's lines ("· …") under its title line; its ghost tokens, or NaN when it has none.
  const lines = block.split("\n");
  const partOf = (label) => {
    const i = lines.findIndex((l) => l.trimStart().startsWith(label));
    const out = [];
    for (let j = i + 1; i >= 0 && j < lines.length && lines[j].startsWith("      ·"); j++) out.push(lines[j]);
    return out.join("\n");
  };
  const tokens = (label) => Number(partOf(label).match(/~(\d+) ghost tokens/)?.[1] ?? NaN);
  return { stdout, stderr, code, html, block, verdict, tokens };
}

const SERVER = ["--server-timings", null, "--server-runs", "1"];
const withServer = () => SERVER.map((a) => a ?? origin);

try {
  {
    const { verdict, block, html, tokens, stdout } = await audit("ignore", [...withServer(), "--price-out", "10", "--price-in", "2", "--currency", "€"]);
    check(verdict.startsWith("poor — "), `ignore: scored poor (got: ${verdict})`);
    check(/ran to its natural end, \d+ ms after the client left/.test(block), "ignore: the AI call ran to its natural end after the client left (measured)");
    const stop = tokens("Stop");
    const left = tokens("Left");
    check(stop > 0 && left > 0, `ignore: ghost tokens after Stop and after leaving are > 0 (got ${stop}, ${left})`);
    check(/provider's usage: 30 output tokens, 50 input tokens \(measured\)/.test(block), "ignore: the provider's usage is shown as measured");
    check(/~€[\d.]+ per abandoned answer .*\(estimate\)/.test(block), "ignore: a cost per abandoned answer, as an estimate, in €");
    check(/the whole answer cost €[\d.]+ .*\(calculated\)/.test(block), "ignore: the whole answer's cost, calculated");
    check(block.includes("what-if, per 1,000 answers (estimate):") && /5% abandoned: Stop €/.test(block), "ignore: the what-if table");
    check(block.includes("The route may not pass the abort on to the model call") && block.includes("that's a valid choice"), "ignore: things to check name the route and the deliberate choice");
    check(block.includes("read more: https://ai-sdk.dev/docs/advanced/stopping-streams"), "ignore: read more links the AI SDK page");
    check(/re-test: caliper audit 'http:\/\/127\.0\.0\.1:\d+\/ghost\?mode=ignore' .*--request 'POST \/ghost\/reply' .*--ghost-tokens .*--currency '€'$/m.test(block) && !stdout.includes(TOKEN), "ignore: the re-test command, single-quoted for a shell, never the token");
    check(/^\s+✗ ghost tokens\s+poor — /m.test(stdout), "ignore: a ghost tokens line in the summary");
    check(html.includes('<h2 id="ghost-h">Ghost tokens</h2>') && html.includes("(measured)") && html.includes("(estimate)") && html.includes("(calculated)") && html.includes("What-if per 1,000 answers (estimate)"), "ignore: the report's section with labelled numbers and the what-if table");
    check(html.indexOf("<h3>Measured</h3>") < html.indexOf("<h3>Things to check</h3>") && html.indexOf("<h3>Things to check</h3>") < html.indexOf('class="fix"') && html.indexOf('class="fix"') < html.indexOf("<h3>Read more</h3>") && html.indexOf("<h3>Read more</h3>") < html.indexOf("<h3>Re-test</h3>"), "ignore: the report's order is Measured → Things to check → Fix → Read more → Re-test");
  }
  {
    const before = providerCalls.length;
    const { verdict, block, tokens } = await audit("forward", withServer());
    check(verdict.startsWith("good — "), `forward: scored good (got: ${verdict})`);
    check(/the AI call was aborted \d+ ms after the client left/.test(block), "forward: the AI call was aborted after the client left");
    const left = tokens("Left");
    check(left <= 2, `forward: ghost tokens after leaving ≈ 0 (got ${left})`);
    check(providerCalls.slice(before).filter((c) => c.closedEarly).length >= 2, "forward: the provider saw its connection closed early in the Stop and the walk-away runs");
    check(block.includes("add --price-out <price per 1M output tokens> (and --currency) to see the cost") && !/[$€]\d/.test(block), "no price: a hint, and no money");
  }
  {
    const { block } = await audit("plain", withServer());
    check(block.includes("tokens can't be counted for this stream format (bytes only)") && /\d+ bytes from the provider after the client left \(measured\)/.test(block), "unknown format: bytes only, said plainly");
  }
  {
    const { verdict, block, stdout } = await audit("ignore", []);
    check(verdict === "N/A — server-side generation can't be seen without caliper-timings (--server-timings)", `no timings: N/A (got: ${verdict})`);
    check(/browser: cancelled the AI request \d+ ms after the Stop click \(measured\)/.test(block), "no timings: the browser's part of Stop is still shown");
    check(block.includes("browser: not visible — Chrome reports nothing for a request once the page is left"), "no timings: leaving says the browser can't see it");
    check(/^\s+\? ghost tokens\s+N\/A/m.test(stdout) && !/✓ ghost tokens/.test(stdout), "no timings: never a pass");
  }
  for (const [args, message] of [
    [["--price-out", "10"], "audit: --price-out needs --ghost-tokens."],
    [["--ghost-tokens", "--price-in", "2"], "audit: --price-in needs --price-out (ghost tokens are output tokens)."],
    [["--ghost-tokens", "--price-out", "ten"], 'audit: --price-out must be a price per 1M tokens like 2.50 (no currency sign), got "ten".'],
    [["--ghost-tokens", "--price-out", "1", "--currency", "dollars"], 'audit: --currency must be a symbol of 1 to 4 characters (e.g. $, €, CHF), got "dollars".'],
  ]) {
    let stderr = "";
    try {
      await run(process.execPath, [cli, "audit", `${origin}/ghost?mode=ignore`, "--measure", "Generate", "--output", "#out", "--no-report", ...args]);
    } catch (err) {
      stderr = err.stderr ?? "";
    }
    check(stderr.includes(message), `flag error: ${message}`);
  }
  {
    const stored = JSON.stringify(await Promise.all(records.map((id) => store.get(id))));
    check(records.length >= 8 && !/word\d/.test(stored), `no stored record holds the answer's text (${records.length} records)`);
  }
} finally {
  app.closeAllConnections();
  app.close();
  provider.closeAllConnections();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) console.log(outputs.join("\n").replace(/^/gm, "     | "));
process.exitCode = failures.length ? 1 : 0;
