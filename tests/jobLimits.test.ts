import fs from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../src/server/db/schema";
import { AdmissionError, ConflictError } from "../src/server/errors";
import { admissionErrorFrom, jobErrorMessage } from "../src/server/jobs/jobErrors";
import { maxQueuedAuditsPerUser } from "../src/server/jobs/jobRunner";
import { restoreHeldOrphan } from "../src/server/jobs/orphanPurge";
import { createLibraryHarness, exists, unmount, type LibraryHarness } from "./libraryHarness";

let library: LibraryHarness;

beforeEach(async () => {
  library = await createLibraryHarness();
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await library?.close();
});

describe("queueing audits", () => {
  it("refuses a second library audit, and the same scope twice, while one waits", async () => {
    const jobs = library.app.jobs;
    const first = await jobs.startAudit("fast");
    await expect(jobs.startAudit({ mode: "fast", targets: ["local"], sections: ["movies"] })).rejects.toThrow(`already waiting as job #${first}`);
    await jobs.startAudit({ mode: "fast", section: "movies", itemName: "A (2000)" });
    await expect(jobs.startAudit({ mode: "fast", section: "movies", itemName: "A (2000)" })).rejects.toThrow("The same audit is already waiting");
    await jobs.startAudit({ mode: "deep", section: "movies", itemName: "A (2000)" });
    await jobs.startAudit({ mode: "fast", section: "movies", itemName: "B (2000)" });
    await library.run();
    await expect(jobs.startAudit("fast")).resolves.toBeGreaterThan(first);
  });

  it("limits how many one person can have waiting, not everyone else", async () => {
    const jobs = library.app.jobs;
    for (let index = 0; index < maxQueuedAuditsPerUser; index += 1) await jobs.startAudit({ mode: "fast", section: "movies", itemName: `Title ${index}` }, 7);
    await expect(jobs.startAudit({ mode: "fast", section: "movies", itemName: "One more" }, 7)).rejects.toThrow("audits waiting");
    await expect(jobs.startAudit({ mode: "fast", section: "movies", itemName: "One more" }, 8)).resolves.toBeGreaterThan(0);
  });
});

describe("what a failure tells people", () => {
  it("keeps SQL and its values out of job messages", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure: unknown = await library.app.database.db.execute(sql`select ${"private value"}::integer from media_links_gone`).catch((error: unknown) => error);
    const message = jobErrorMessage(new Error("Copy failed", { cause: failure }));
    expect(jobErrorMessage(failure)).toBe("A database request failed. The server log has the details.");
    expect(message).toBe("A database request failed. The server log has the details.");
    expect(String(log.mock.calls[0]![0])).toContain("media_links_gone");
    expect(String(log.mock.calls)).not.toContain("private value");
    expect(jobErrorMessage(new Error("File changed after it was inventoried"))).toBe("File changed after it was inventoried");
  });

  it("keeps them out of a real job that fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const jobId = await library.app.jobs.startAudit("fast");
    await library.app.database.db.execute(sql`alter table media_links rename to media_links_away`);
    await library.run();
    const job = await library.job(jobId);
    expect(job.status).toBe("failed");
    expect(job.events).toContain("A database request failed");
    expect(job.events).not.toMatch(/Failed query|media_links|select /);
  });

  it("only passes on refusals written for the person asking", () => {
    const written = new ConflictError("Not now");
    expect(admissionErrorFrom(written, "Generic")).toBe(written);
    const other = admissionErrorFrom(new Error("/private/path is odd"), "Generic");
    expect(other).toBeInstanceOf(AdmissionError);
    expect(other).toMatchObject({ message: "Generic", detail: "/private/path is odd" });
  });
});

describe("free space before a copy", () => {
  async function queueCopy(): Promise<{ jobId: number; copy: string }> {
    await library.put(path.join(library.paths.localDir, "movies/K (2000)/K.mkv"));
    const source = await library.put(path.join(library.paths.remoteDir, "A.2000/A.mkv"));
    await library.link("movies", "A (2000)/A.mkv", source);
    await library.scan();
    const db = library.app.database.db;
    await db.update(schema.mediaLinks).set({ storagePolicy: "location_1" });
    const [link] = await db.select().from(schema.mediaLinks);
    return { jobId: await library.app.jobs.startCopy({ direction: "to_local", linkIds: [link!.id] }), copy: path.join(library.paths.localDir, "movies/A (2000)/A.mkv") };
  }
  const statfs = (values: { bsize: number; blocks: number; bavail: number }) => vi.spyOn(fs, "statfs").mockResolvedValue({ type: 0, bfree: values.bavail, files: 0, ffree: 0, ...values } as never);

  it("refuses one that would not fit and leaves the library as it was", async () => {
    const { jobId, copy } = await queueCopy();
    statfs({ bsize: 4096, blocks: 1_000_000, bavail: 10_000 });
    await library.run();
    const job = await library.job(jobId);
    expect(job.status).toBe("failed");
    expect(job.events).toContain("Not enough free space");
    await expect(exists(path.dirname(copy))).resolves.toBe(false);
    expect((await library.links())[0]!.kind).toBe("remote");
  });

  it.each([{ bsize: 0, blocks: 0, bavail: 0 }, { bsize: 4096, blocks: 0, bavail: 0 }])("does not hold up storage that reports no usable numbers", async (values) => {
    const { jobId, copy } = await queueCopy();
    statfs(values);
    await library.run();
    expect((await library.job(jobId)).status).toBe("completed");
    await expect(exists(copy)).resolves.toBe(true);
  });
});

describe("restoring a held file with its symlink", () => {
  async function held(): Promise<{ operationId: number; file: string; link: string }> {
    const db = library.app.database.db;
    await library.put(path.join(library.paths.localDir, "movies/K (2000)/K.mkv"));
    await library.put(path.join(library.paths.remoteDir, "K.2000/K.mkv"));
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    const link = await library.link("movies", "A (2000)/A.mkv", file);
    await library.scan();
    const row = await library.fileAt(file);
    await db.update(schema.storageFiles).set({ integrity: "hollow" }).where(eq(schema.storageFiles.id, row.id));
    await library.app.jobs.startDamagedFilePurge([row.id], "hold");
    await library.run();
    await expect(exists(link)).resolves.toBe(false);
    const [operation] = await db.select().from(schema.orphanPurgeOperations);
    return { operationId: operation!.id, file, link };
  }

  it("creates no folder outside the library when a folder on the way was replaced", async () => {
    const { operationId, file, link } = await held();
    const outside = path.join(library.root, "outside");
    await fs.mkdir(outside);
    await fs.rm(path.join(library.paths.symlinkDir, "movies"), { recursive: true });
    await fs.symlink(outside, path.join(library.paths.symlinkDir, "movies"));
    await expect(restoreHeldOrphan(library.app.database.db, library.paths, operationId)).rejects.toThrow("could not be restored safely");
    await expect(fs.readdir(outside)).resolves.toEqual([]);
    await expect(exists(file)).resolves.toBe(false);
    await expect(exists(link)).resolves.toBe(false);
  });

  it("waits for the library to be there", async () => {
    const { operationId, file } = await held();
    await unmount(library.paths.symlinkDir);
    await expect(restoreHeldOrphan(library.app.database.db, library.paths, operationId)).rejects.toThrow("may not be mounted");
    await expect(exists(file)).resolves.toBe(false);
    await fs.rmdir(library.paths.symlinkDir);
    await fs.rename(`${library.paths.symlinkDir}.real`, library.paths.symlinkDir);
    await restoreHeldOrphan(library.app.database.db, library.paths, operationId);
    await expect(exists(file)).resolves.toBe(true);
  });
});
