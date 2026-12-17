// --file's note for a page that isn't on this machine. Its own module, with no runtime imports
// from the CLI, so the unit test can load it as it is.
import { basename } from "node:path";
import type { FileOptions } from "./upload.js";

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/;

// The one-line note for an app that isn't on this machine: the file leaves it. Caliper can't tell
// whose app a URL is, only whether its host is a local address.
export function uploadNote(url: string, files: FileOptions): string | null {
  const host = new URL(url).hostname;
  if (LOCAL_HOST.test(host)) return null;
  const names = files.paths.map((p) => basename(p)).join(", ");
  return `Note: --file sends ${names} to ${host}'s server on every run (it isn't a local address). On an app that isn't yours, keep to 3 runs.`;
}
