// --file: set files on the page's file input before the click, and time how long the page took to
// take them in. That time is never part of the AI timing: it ends before the click.
import type { Page, Request } from "playwright";
import { CliError, messageOf } from "./errors.js";

/** --file paths (in order) and --file-input, when given. */
export interface FileOptions {
  paths: string[];
  input?: string;
}

/** One run's upload: which input, and how long until the page's last change it caused (measured). */
export interface UploadTiming {
  input: string; // how the input was named, e.g. `<input type="file" accept="image/*">`
  ms: number;
  accept: string; // the input's accept attribute ("" when it has none)
  // Files that don't match accept, as the browser names and types them: `notes.txt (text/plain)`.
  mismatched: string[];
}

const describe = (el: { id: string; name: string; accept: string; multiple: boolean }) =>
  `<input type="file"${el.id ? ` id="${el.id}"` : ""}${el.name ? ` name="${el.name}"` : ""}${el.accept ? ` accept="${el.accept}"` : ""}${el.multiple ? " multiple" : ""}>`;

/**
 * Sets --file on the page's file input (--file-input, else the page's only one), then waits until
 * the page settles: every request it sent since the files were set has ended and the DOM has been
 * unchanged for settleMs (the rule a run's end uses, on the whole page). The upload time is from
 * setting the files to the later of the last DOM change and the last request end; the quiet wait
 * after it isn't counted. Throws a CliError when the input is missing or ambiguous, or the page
 * hasn't settled within timeout.
 */
export async function setFiles(page: Page, files: FileOptions, settleMs: number, timeout: number): Promise<UploadTiming> {
  const locator = page.locator(files.input !== undefined ? `css=${files.input}` : "input[type=file]");
  let count: number;
  try {
    count = await locator.count();
  } catch (err) {
    throw new CliError(`--file-input "${files.input}" is not a valid CSS selector: ${messageOf(err).split("\n")[0]!.trim()}`);
  }
  const info = await locator.evaluateAll((els) =>
    els.map((el) => ({
      file: el instanceof HTMLInputElement && el.type === "file",
      id: el.id,
      name: el.getAttribute("name") ?? "",
      accept: el.getAttribute("accept") ?? "",
      multiple: el instanceof HTMLInputElement && el.multiple,
    }))
  );
  if (files.input !== undefined) {
    if (count !== 1) throw new CliError(`--file-input "${files.input}" matches ${count} elements; it must match exactly one <input type="file">.`);
    if (!info[0]!.file) throw new CliError(`--file-input "${files.input}" matches an element that isn't an <input type="file">.`);
  } else if (count === 0) {
    // --file-input can't help here: it, too, only finds inputs on the page itself, before any --step.
    throw new CliError(
      `--file: no <input type="file"> on the page after it loaded. Caliper sets --file on the page itself, before any --step: a file input inside a frame, one that only appears after a click, and an upload with no file input (drag-and-drop, the File System Access picker) aren't supported.`
    );
  } else if (count > 1) {
    throw new CliError(`--file: ${count} file inputs on the page, so Caliper won't pick one:\n${info.map((el) => `  ${describe(el)}`).join("\n")}\nName the one to use with --file-input <selector>.`);
  }
  const el = info[0]!;
  if (files.paths.length > 1 && !el.multiple) {
    throw new CliError(`--file was given ${files.paths.length} times, but ${describe(el)} takes one file (no multiple attribute).`);
  }

  // Requests the page sends from here on, and when each ended (Node's clock, like t0).
  const open = new Set<Request>();
  let lastRequestEnd = 0;
  const started = (r: Request) => open.add(r);
  const ended = (r: Request) => {
    if (open.delete(r)) lastRequestEnd = Date.now();
  };
  // Every DOM change, on the page's clock turned into epoch ms (same machine as Node's clock).
  await page.evaluate(() => {
    const w = window as unknown as { __caliperUploadChange: number };
    w.__caliperUploadChange = 0;
    new MutationObserver(() => (w.__caliperUploadChange = performance.timeOrigin + performance.now())).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  });
  page.on("request", started);
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  try {
    const t0 = Date.now();
    try {
      await locator.setInputFiles(files.paths);
    } catch (err) {
      throw new CliError(`Couldn't set --file on ${describe(el)}: ${messageOf(err).split("\n")[0]!.trim()}`);
    }
    const setDone = Date.now();
    // Each file against accept, by the rule the browser's own file picker uses (a MIME type, type/*,
    // or a .extension), from the names and types the browser gave the files.
    const mismatched = await locator.evaluate((input) => {
      const el = input as HTMLInputElement;
      const rules = (el.getAttribute("accept") ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
      if (!rules.length) return [];
      const ok = (f: File) => rules.some((a) => (a.startsWith(".") ? f.name.toLowerCase().endsWith(a) : a.endsWith("/*") ? f.type.startsWith(a.slice(0, -1)) : f.type === a));
      return [...(el.files ?? [])].filter((f) => !ok(f)).map((f) => `${f.name} (${f.type || "no type"})`);
    });
    for (;;) {
      const lastChange = await page.evaluate(() => (window as unknown as { __caliperUploadChange: number }).__caliperUploadChange);
      const last = Math.max(setDone, lastChange, lastRequestEnd);
      const now = Date.now();
      if (open.size === 0 && now - last >= settleMs) return { input: describe(el), ms: Math.max(0, Math.round(last - t0)), accept: el.accept, mismatched };
      if (now - t0 > timeout) {
        throw new CliError(
          `The page didn't settle within ${timeout} ms of setting --file on ${describe(el)}: ` +
            (open.size ? `${open.size} request${open.size > 1 ? "s" : ""} still open (${[...open].map((r) => `${r.method()} ${new URL(r.url()).pathname}`).join(", ")}).` : `it was still changing (settled means unchanged for --settle-ms ${settleMs}).`)
        );
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    page.off("request", started);
    page.off("requestfinished", ended);
    page.off("requestfailed", ended);
  }
}
