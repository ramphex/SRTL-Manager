/**
 * Mounted storage can go through a spell in which every read fails, for example while its cache is full or its source is
 * overloaded, and then work again minutes later. A copy that failed on a read is therefore tried again after the rest of
 * the job, and a run of failed reads pauses the job instead of failing file after file.
 */

/** How long after a failed read the file is tried again; one entry per later try. */
export const copyReadRetryDelaysMs = [150_000, 330_000];
/** Failed reads in a row, with nothing copied in between, that start a pause. */
const failuresBeforePause = 3;
const pauseMs = 60_000;
/** Pauses in a row without a single good read. After these the job goes on, so storage that is down cannot hold it for hours. */
const maximumPauses = 6;

export interface DeferredCopy<T> {
  item: T;
  /** Tries so far. */
  tries: number;
  failedAt: number;
}

/** How long to wait until all of these files may be tried again. */
export function copyReadRetryWaitMs(deferred: readonly DeferredCopy<unknown>[], now: number): number {
  const due = deferred.map(({ tries, failedAt }) => failedAt + (copyReadRetryDelaysMs[tries - 1] ?? 0));
  return due.length === 0 ? 0 : Math.max(0, Math.max(...due) - now);
}

export class ReadFailureStreak {
  private failures = 0;
  private pauses = 0;

  failed(): void {
    this.failures += 1;
  }

  /** Any file that was read to the end shows that storage answers again. */
  succeeded(): void {
    this.failures = 0;
    this.pauses = 0;
  }

  /** The pause to take before the next file, or 0. After a pause one more failed read is enough for the next one. */
  takePause(): number {
    if (this.failures < failuresBeforePause || this.pauses >= maximumPauses) return 0;
    this.pauses += 1;
    this.failures = failuresBeforePause - 1;
    return pauseMs;
  }
}

export function minutesText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}
