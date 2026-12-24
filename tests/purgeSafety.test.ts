import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../src/server/db/schema";
import { expireHeldOrphans } from "../src/server/jobs/orphanPurge";
import { createLibraryHarness, exists, remount, unmount, type LibraryHarness } from "./libraryHarness";

let library: LibraryHarness;
const day = 86_400_000;

beforeEach(async () => {
  library = await createLibraryHarness();
}, 120_000);

afterEach(async () => {
  await library?.close();
});

async function bothRootsInUse(): Promise<void> {
  await library.put(path.join(library.paths.localDir, "movies/K (2000)/K.mkv"));
  await library.put(path.join(library.paths.remoteDir, "K.2000/K.mkv"));
}

describe("purging with the storage unmounted", () => {
  it.each(["local", "remote"] as const)("does not take a damaged %s file for deleted, and keeps its symlink", async (rootType) => {
    await bothRootsInUse();
    const rootPath = rootType === "local" ? library.paths.localDir : library.paths.remoteDir;
    const file = await library.put(path.join(rootPath, rootType === "local" ? "movies/A (2000)/A.mkv" : "A.2000/A.mkv"));
    const link = await library.link("movies", "A (2000)/A.mkv", file);
    await library.scan();
    const row = await library.fileAt(file);
    await library.app.database.db
      .update(schema.storageFiles)
      .set(rootType === "local" ? { integrity: "hollow" } : { headerStatus: "fail", headerCheckedAt: new Date().toISOString(), headerCheckedSizeBytes: row.sizeBytes, headerCheckedMtimeMs: row.mtimeMs })
      .where(eq(schema.storageFiles.id, row.id));
    const jobId = await library.app.jobs.startDamagedFilePurge([row.id], "hold", true);
    await unmount(rootPath);
    await library.run();
    await remount(rootPath);
    const job = await library.job(jobId);
    expect(job).toMatchObject({ status: "failed", progress: { failed: 1, alreadyMissing: 0 } });
    expect(job.events).toContain("may not be mounted. Nothing was changed.");
    await expect(exists(file)).resolves.toBe(true);
    await expect(exists(link)).resolves.toBe(true);
    expect((await library.fileAt(file)).missingSince).toBeNull();
    // Nothing goes looking for a new copy of a file that is still there.
    expect((await library.app.database.db.select().from(schema.reRequests)).filter((request) => request.status !== "skipped")).toEqual([]);
  });

  it("does not take an orphan or a leftover folder for deleted", async () => {
    await bothRootsInUse();
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    const leftover = path.dirname(await library.put(path.join(library.paths.localDir, "movies/B (2000)/B.srt")));
    await fs.utimes(leftover, new Date(Date.now() - 3 * day), new Date(Date.now() - 3 * day));
    await library.scan();
    const row = await library.fileAt(file);
    const [folder] = await library.app.database.db.select().from(schema.storageLeftoverFolders);
    const jobId = await library.app.jobs.startOrphanPurge("local", [row.id], "delete", [folder!.id], true);
    await unmount(library.paths.localDir);
    await library.run();
    await remount(library.paths.localDir);
    await expect(library.job(jobId)).resolves.toMatchObject({ status: "failed", progress: { failed: 2, alreadyMissing: 0 } });
    expect((await library.fileAt(file)).missingSince).toBeNull();
    await expect(library.app.database.db.select().from(schema.storageLeftoverFolders)).resolves.toHaveLength(1);
  });

  it("still records a file that was deleted by hand as already missing", async () => {
    await bothRootsInUse();
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    await library.scan();
    const jobId = await library.app.jobs.startOrphanPurge("local", [(await library.fileAt(file)).id], "delete");
    await fs.rm(path.dirname(file), { recursive: true });
    await library.run();
    await expect(library.job(jobId)).resolves.toMatchObject({ status: "completed", progress: { failed: 0, alreadyMissing: 1 } });
    expect((await library.fileAt(file)).missingSince).not.toBeNull();
  });

  it("does not count a held file as expired until it could be deleted", async () => {
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    await library.scan();
    await library.app.jobs.startOrphanPurge("local", [(await library.fileAt(file)).id], "hold");
    await library.run();
    const operations = () => library.app.database.db.select().from(schema.orphanPurgeOperations);
    const heldPath = (await operations())[0]!.heldPath!;
    await unmount(library.paths.localDir);
    const errors: string[] = [];
    await expect(expireHeldOrphans(library.app.database.db, library.paths, Date.now() + 400 * day, (error) => errors.push(String(error)))).resolves.toBe(0);
    expect(errors).toEqual([expect.stringContaining("may not be mounted")]);
    expect((await operations())[0]!.stage).toBe("held");
    await remount(library.paths.localDir);
    await expect(expireHeldOrphans(library.app.database.db, library.paths, Date.now() + 400 * day)).resolves.toBe(1);
    await expect(exists(heldPath)).resolves.toBe(false);
  });
});
