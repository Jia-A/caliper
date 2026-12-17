// Runs the CLI for a test and, past the limit, kills it with everything it started (SIGKILL).
// execFile's timeout sends SIGTERM: Playwright catches it to close the browser gracefully, and a
// browser that doesn't answer keeps the CLI waiting. A hung test:marked audit was "killed" at 120 s
// and the test waited until 254 s; with a frozen Chromium and a 20 s limit, 411 s (test:runcli).
// Chromium runs in its own process group, so the whole process tree is found with ps and killed.
// After the CLI exits, the pipes get 2 s, in case some process outside the tree still holds one.

import { execFileSync, spawn } from "node:child_process";

export const KILL_AFTER_MS = 120_000;
const PIPE_GRACE_MS = 2000;

// Every process under pid, children first found from `ps`.
function tree(pid) {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const all = [pid];
  for (let i = 0; i < all.length; i++) for (const [p, pp] of rows) if (pp === all[i]) all.push(p);
  return all;
}

/** { code, signal, killed, stdout, stderr, took }; never throws for a failing CLI. */
export function runCli(args, { timeout = KILL_AFTER_MS, env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { cwd, detached: true, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    let killed = false;
    let done = false;
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, signal, killed, stdout, stderr, took: Date.now() - started });
    };
    const timer = setTimeout(() => {
      killed = true;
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
