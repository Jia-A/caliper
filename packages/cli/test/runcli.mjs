// Runs the CLI for a test and, past the limit, kills it with everything it started (SIGKILL).
// execFile's timeout sends SIGTERM: Playwright catches it to close the browser gracefully, and a
// browser that doesn't answer keeps the CLI waiting. A hung test:marked audit was "killed" at 120 s
// and the test waited until 254 s; with a frozen Chromium and a 20 s limit, 411 s (test:runcli).
// Chromium runs in its own process group, so the whole process tree is found with ps and killed.
// After the CLI exits, the pipes get 2 s, in case some process outside the tree still holds one.
// capture: <path prefix> (diagnosis): at the limit, before the kill, the CLI process is looked at:
// <prefix>.sample.txt, a 2 s native sample (macOS `sample`), then <prefix>.js-stack.txt, its JS
// stack from the inspector (SIGUSR1, then Debugger.pause). A main thread running JS pauses within
// milliseconds; one waiting on I/O or timers doesn't, and the file says so. The CLI is started with
// --inspect-port=0 for this, so the inspector, once opened, listens on a free port, on 127.0.0.1.

import { execFile, execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

export const KILL_AFTER_MS = 120_000;
const PIPE_GRACE_MS = 2000;
const SAMPLE_S = 2;
const PAUSE_WAIT_MS = 3000;
// What Node prints when the inspector opens or a client attaches: not the CLI's output.
const INSPECTOR_LINE = /^(Debugger listening on ws:|For help, see: https:\/\/nodejs\.org\/en\/docs\/inspector|Debugger attached\.)/;

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

// Native stacks of every thread, from macOS `sample`; elsewhere, a line saying there's none.
function sampleTo(pid, file) {
  return new Promise((resolve) =>
    execFile("/usr/bin/sample", [String(pid), String(SAMPLE_S), "-file", file], { timeout: (SAMPLE_S + 8) * 1000 }, (err) => {
      if (err) writeFileSync(file, `no native sample: ${err.message}\n`);
      resolve();
    })
  );
}

// The JS stack of the main thread: open the inspector (SIGUSR1), attach, pause.
async function jsStackTo(pid, stderr, file) {
  const lines = [];
  try {
    process.kill(pid, "SIGUSR1");
    const asked = Date.now();
    let url = null;
    while (!(url = stderr().match(/Debugger listening on (ws:\/\/\S+)/)?.[1]) && Date.now() - asked < 2000) await settle(50);
    if (!url) throw new Error("the inspector didn't open within 2 s of SIGUSR1");
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`couldn't attach to ${url}`));
    });
    const paused = new Promise((resolve) => {
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (d.method === "Debugger.paused") resolve(d.params);
      };
    });
    ws.send(JSON.stringify({ id: 1, method: "Debugger.enable" }));
    ws.send(JSON.stringify({ id: 2, method: "Debugger.pause" }));
    const pausedAt = Date.now();
    const p = await Promise.race([paused, settle(PAUSE_WAIT_MS).then(() => null)]);
    ws.close();
    if (p) {
      lines.push(`paused ${Date.now() - pausedAt} ms after Debugger.pause; the main thread's JS stack, innermost first:`);
      for (const f of p.callFrames) lines.push(`${f.functionName || "(anonymous)"} ${f.url || "(no url)"}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`);
    } else {
      lines.push(`Debugger.pause got no pause within ${PAUSE_WAIT_MS} ms: the main thread wasn't running JS then (a busy loop pauses within milliseconds, test:runcli).`);
    }
  } catch (err) {
    lines.push(`no JS stack: ${err.message}`);
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
}

// Every process under pid, children first found from `ps`.
function tree(pid) {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const all = [pid];
  for (let i = 0; i < all.length; i++) for (const [p, pp] of rows) if (pp === all[i]) all.push(p);
  return all;
}

/** { code, signal, killed, stdout, stderr, took }; never throws for a failing CLI. */
export function runCli(args, { timeout = KILL_AFTER_MS, env = {}, cwd, capture } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, capture ? ["--inspect-port=0", ...args] : args, { cwd, detached: true, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    let killed = false;
    let done = false;
    let captured = [];
    let capturing = Promise.resolve(); // the result waits for a capture under way, so its files exist
    const finish = async (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      await capturing;
      const shown = capture ? stderr.split("\n").filter((l) => !INSPECTOR_LINE.test(l)).join("\n") : stderr;
      resolve({ code: code ?? 1, signal, killed, stdout, stderr: shown, took: Date.now() - started, captured });
    };
    const timer = setTimeout(async () => {
      killed = true;
      if (capture) {
        // Named first: the CLI can exit by itself during the capture, and the result comes then.
        captured = [`${capture}.sample.txt`, `${capture}.js-stack.txt`];
        capturing = sampleTo(child.pid, captured[0]).then(() => jsStackTo(child.pid, () => stderr, captured[1]));
        await capturing;
      }
      let pids = [child.pid];
      try {
        pids = tree(child.pid);
      } catch {}
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      try {
        process.kill(-child.pid, "SIGKILL"); // the CLI's own group too, in case a process left the tree
      } catch {}
    }, timeout);
    child.on("close", finish);
    // A process outside the tree could still hold a pipe: don't wait on it.
    child.on("exit", (code, signal) =>
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, PIPE_GRACE_MS).unref()
    );
  });
}
