// A watchdog on the steps after a run's measuring (0.7.1). test:marked sometimes hung after a run's
// last Playwright call, until the test killed it at 120 s, and the root cause isn't known yet.
// So these steps never wait forever: past the limit, Caliper stops waiting, says which step and
// which run, and keeps only what was fully measured before it.
//
// PROVISIONAL: 15 s is a guess with room, not a measurement. Those steps take milliseconds in
// every run seen so far (network.stop sleeps 100 ms, then reads the page). Revisit once the hang
// is understood.
//
// Only a step that is waiting can be stopped: a busy loop in Caliper's own code would block the
// watchdog too.
export const STEP_WATCHDOG_MS = 15_000;

export interface WatchedRun {
  label: string; // "run 1 (cold)", "run 2", "the Stop run", or "" for the audit itself
  n: number | null; // the timed run's number, for CALIPER_TEST_HANG
}

export class StepTimeoutError extends Error {
  constructor(
    readonly step: string,
    readonly label: string, // "run 2", "run 1 (cold)", "the Stop run", or "" for the audit itself
    readonly within: string // "within 15 s"
  ) {
    super(`watchdog: ${step}${label ? ` for ${label}` : ""} didn't finish ${within}; stopped waiting.`);
    this.name = "StepTimeoutError";
  }
}

const WITHIN = `within ${STEP_WATCHDOG_MS / 1000} s`;

/**
 * Waits for work, at most STEP_WATCHDOG_MS, or until deadline() (Date.now() ms) when given; a
 * deadline of Infinity pauses the watchdog (a question waiting for the developer's answer).
 * Past it: StepTimeoutError, and the work is left running, its result ignored.
 *
 * Test-only: CALIPER_TEST_HANG=<step>@<run> (or <step> for a step with no run) makes that step
 * never finish, so test/watchdog.test.mjs can show what a hang does.
 */
export function watch<T>(
  step: string,
  run: WatchedRun,
  work: () => Promise<T>,
  deadline?: { at: () => number; within: string }
): Promise<T> {
  const hang = process.env.CALIPER_TEST_HANG;
  const promise = hang && hang === (run.n === null ? step : `${step}@${run.n}`) ? new Promise<T>(() => {}) : work();
  const started = Date.now();
  const at = deadline?.at ?? (() => started + STEP_WATCHDOG_MS);
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const check = () => {
      const left = at() - Date.now();
      if (left <= 0) {
        reject(new StepTimeoutError(step, run.label, deadline?.within ?? WITHIN));
        return;
      }
      timer = setTimeout(check, Math.min(left, 1000));
    };
    check();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/** A step after the run's numbers exist (or after it ended without them): a hang is said, not fatal. True when it stopped waiting. */
export async function watchAfter(step: string, run: WatchedRun, work: () => Promise<unknown>, after: string): Promise<boolean> {
  try {
    await watch(step, run, work);
    return false;
  } catch (err) {
    if (!(err instanceof StepTimeoutError)) throw err;
    console.log(`${run.label ? `${run.label} — ` : ""}watchdog: ${step} didn't finish ${err.within}; stopped waiting. ${after}`);
    return true;
  }
}

// browser.close didn't finish: the browser's pipes keep Node running, so cli.ts exits by itself
// once the output is written.
let leftOpen = false;
export const browserLeftOpen = () => void (leftOpen = true);
export const isBrowserLeftOpen = () => leftOpen;
