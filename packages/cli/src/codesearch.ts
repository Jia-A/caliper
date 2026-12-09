// "Code points, the run proves": where a call's host or path appears in the user's own project, by
// plain text search. Read-only and local: files are read, never changed, and nothing leaves the
// machine. A match is where the call is likely made, never proof that it is.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", ".git"]);
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES = 20_000;
export const MAX_POINTERS = 3;

export interface CodeMatch {
  file: string; // relative to the repo, with /
  line: number; // 1-based
}

// Every text file under repo, skipping SKIP_DIRS, files over 1 MB and binary files (a NUL byte).
// Cached per repo for the run: the walk happens once.
const cache = new Map<string, { file: string; lines: string[] }[]>();
function files(repo: string): { file: string; lines: string[] }[] {
  const hit = cache.get(repo);
  if (hit) return hit;
  const out: { file: string; lines: string[] }[] = [];
  const walk = (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable: skipped
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        if (statSync(path).size > MAX_FILE_BYTES) continue;
        const text = readFileSync(path, "utf8");
        if (text.includes("\u0000")) continue;
        out.push({ file: relative(repo, path).split(sep).join("/"), lines: text.split(/\r?\n/) });
      } catch {
        // unreadable: skipped
      }
    }
  };
  walk(repo);
  out.sort((a, b) => a.file.localeCompare(b.file));
  cache.set(repo, out);
  return out;
}

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?$/.test(host);
const idLike = (s: string) => /^\d+$/.test(s) || /^[0-9a-f-]{16,}$/i.test(s) || /^[a-z0-9]{20,}$/i.test(s) || s === ":redacted";

// Up to MAX_POINTERS lines, from the strongest kind of match that has any: host and path on one
// line, then the whole path, then the path's most distinctive part (its longest part that isn't an
// id), then the host alone. A local host (localhost, 127.0.0.1) is never searched for.
export function findInRepo(repo: string, { host, path }: { host: string; path: string }): CodeMatch[] {
  const all = files(repo);
  const hostName = isLocal(host) ? null : host.replace(/:\d+$/, "");
  const fullPath = path && path !== "/" && !path.includes(":redacted") ? path : null;
  const part = path
    .split("/")
    .filter((s) => s.length >= 3 && !idLike(s))
    .sort((a, b) => b.length - a.length)[0] ?? null;
  const tiers: ((line: string) => boolean)[] = [
    ...(hostName && fullPath ? [(l: string) => l.includes(hostName) && l.includes(fullPath)] : []),
    ...(fullPath ? [(l: string) => l.includes(fullPath)] : []),
    ...(part && part !== fullPath?.slice(1) ? [(l: string) => l.includes(`/${part}`)] : []),
    ...(hostName ? [(l: string) => l.includes(hostName)] : []),
  ];
  for (const matches of tiers) {
    const found: CodeMatch[] = [];
    for (const { file, lines } of all) {
      for (let i = 0; i < lines.length && found.length < MAX_POINTERS; i++) if (matches(lines[i]!)) found.push({ file, line: i + 1 });
      if (found.length >= MAX_POINTERS) break;
    }
    if (found.length) return found;
  }
  return [];
}
