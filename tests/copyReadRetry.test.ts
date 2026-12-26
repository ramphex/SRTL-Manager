import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../src/server/db/schema";
import { copyReadRetryDelaysMs, copyReadRetryWaitMs, ReadFailureStreak } from "../src/server/jobs/copyReadRetry";
import { isStorageReadFailure, type CopyCommandRunner } from "../src/server/lib/copier";
import { FilesystemTimeoutError, StorageReadError } from "../src/server/lib/filesystemSafety";
import { createLibraryHarness, plainCopyRunner, type LibraryHarness } from "./libraryHarness";

const readError = () => Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });

describe("copy read retry timing", () => {
  it("waits until every file is due, counted from its own failure", () => {
    const now = 10_000_000;
    expect(copyReadRetryWaitMs([], now)).toBe(0);
    expect(copyReadRetryWaitMs([{ item: 1, tries: 1, failedAt: now - 3_600_000 }], now)).toBe(0);
    expect(copyReadRetryWaitMs([{ item: 1, tries: 1, failedAt: now - 100_000 }, { item: 2, tries: 1, failedAt: now - 10_000 }], now)).toBe(copyReadRetryDelaysMs[0] - 10_000);
    expect(copyReadRetryWaitMs([{ item: 1, tries: 2, failedAt: now }], now)).toBe(copyReadRetryDelaysMs[1]);
  });

  it("pauses after three failed reads in a row, again after each further one, and gives up pausing without a good read", () => {
    const streak = new ReadFailureStreak();
    streak.failed();
    streak.failed();
    expect(streak.takePause()).toBe(0);
    streak.failed();
    expect(streak.takePause()).toBeGreaterThan(0);
    expect(streak.takePause()).toBe(0);
    for (let pause = 2; pause <= 6; pause += 1) {
      streak.failed();
      expect(streak.takePause()).toBeGreaterThan(0);
    }
    streak.failed();
    expect(streak.takePause()).toBe(0);
    streak.succeeded();
    for (let failure = 0; failure < 3; failure += 1) streak.failed();
    expect(streak.takePause()).toBeGreaterThan(0);
  });

  it("tells storage that did not answer from a file that is bad or gone", () => {
    expect(isStorageReadFailure(readError())).toBe(true);
    expect(isStorageReadFailure(new Error("Byte compare failed", { cause: readError() }))).toBe(true);
    expect(isStorageReadFailure(new FilesystemTimeoutError("timed out"))).toBe(true);
    expect(isStorageReadFailure(new StorageReadError("ffprobe could not read the file"))).toBe(true);
    expect(isStorageReadFailure(new Error("Source file is missing", { cause: Object.assign(new Error("gone"), { code: "ENOENT" }) }))).toBe(false);
    expect(isStorageReadFailure(new Error("ffmpeg fast validation failed: ffmpeg timed out after 21600 seconds"))).toBe(false);
    expect(isStorageReadFailure(null)).toBe(false);
  });
});

describe("copy jobs on storage that stops answering", () => {
  let library: LibraryHarness;
  let waits: number[];

  beforeEach(async () => {
    library = await createLibraryHarness();
    waits = [];
  });

  afterEach(() => library.close());

  async function addMovies(count: number): Promise<string[]> {
    const names = Array.from({ length: count }, (_, index) => `Film ${String(index + 1).padStart(2, "0")} (2001)`);
    for (const name of names) {
      const source = await library.put(path.join(library.paths.remoteDir, name, `${name}.mkv`), `${name} `.repeat(200));
      await library.link("movies", path.join(name, `${name}.mkv`), source);
    }
    await library.scan();
    await library.app.database.db.update(schema.mediaLinks).set({ storagePolicy: "location_1" });
    return names;
  }

  async function copy(copyFile: CopyCommandRunner["copyFile"], onWait: (ms: number, signal: AbortSignal) => Promise<void> | void = () => undefined, jobStarted: (jobId: number) => void = () => undefined) {
    const linkIds = (await library.links()).map((link) => link.id);
    const jobId = await library.app.jobs.startCopy({ direction: "to_local", linkIds });
    jobStarted(jobId);
    await library.run({
      copyRunner: { ...plainCopyRunner, copyFile },
      copyReadRetryWait: async (ms, signal) => {
        waits.push(ms);
        await onWait(ms, signal);
      }
    });
    return { jobId, ...(await library.job(jobId)) };
  }

  const localCopies = async () => (await fs.readdir(path.join(library.paths.localDir, "movies"), { recursive: true })).filter((name) => name.endsWith(".mkv")).length;

  it("pauses during a bad spell, copies every file once reads work again and ends completed", async () => {
    await addMovies(6);
    let down = true;
    let reads = 0;
    const job = await copy(async (source, temp) => {
      reads += 1;
      if (down) throw readError();
      await fs.copyFile(source, temp);
    }, () => {
      down = false;
    });
    expect(job.status).toBe("completed");
    expect(job.progress).toMatchObject({ copied: 6, failed: 0, current: 6, total: 6 });
    expect(await localCopies()).toBe(6);
    // Three files fail (each read twice), the pause ends the spell, the other three copy, and the three are tried again.
    expect(reads).toBe(6 + 3 + 3);
    expect(waits[0]).toBe(60_000);
    expect(waits).toHaveLength(2);
    expect(job.events).toContain("Reads from storage keep failing; the copy job is paused");
    expect(job.events).toContain("Trying files again whose read failed");
    const operations = await library.app.database.db.select().from(schema.copyOperations);
    expect(operations.every((operation) => operation.stage === "committed" && operation.errorMessage === null)).toBe(true);
  });

  it("fails only the file whose part stays unreadable, and says so", async () => {
    const names = await addMovies(3);
    const job = await copy(async (source, temp) => {
      if (source.includes(names[1]!)) throw readError();
      await fs.copyFile(source, temp);
    });
    expect(job.status).toBe("partially_failed");
    expect(job.progress).toMatchObject({ copied: 2, failed: 1, total: 3 });
    expect(waits).toHaveLength(2);
    expect(job.events).toContain("Storage could not deliver the whole file in 3 tries; part of it may be missing. Last error: EIO: i/o error, read");
    expect(await localCopies()).toBe(2);
  });

  it("does not try a file again that was read but is bad", async () => {
    await addMovies(1);
    let tries = 0;
    const job = await copy(async () => {
      tries += 1;
      throw new Error("Size mismatch after copy");
    });
    expect(job.status).toBe("failed");
    expect(tries).toBe(1);
    expect(waits).toEqual([]);
  });

  it("stops while it waits when the job is cancelled", async () => {
    await addMovies(2);
    let jobId = 0;
    const job = await copy(async () => {
      throw readError();
    }, async (_ms, signal) => {
      await library.app.jobs.terminate(jobId);
      await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
    }, (id) => {
      jobId = id;
    });
    expect(job.status).toBe("cancelled");
    expect(waits).toHaveLength(1);
    expect(await localCopies()).toBe(0);
  });
});
