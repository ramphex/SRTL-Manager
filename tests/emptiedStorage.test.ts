import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setSetting } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { expireHeldOrphans, restoreHeldOrphans } from "../src/server/jobs/orphanPurge";
import { storageRootProblem } from "../src/server/lib/storageMounts";
import { createLibraryHarness, exists, remount, unmount, type LibraryHarness } from "./libraryHarness";

let library: LibraryHarness;
let linked: string;

beforeEach(async () => {
  library = await createLibraryHarness();
  linked = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
  await library.link("movies", "A (2000)/A.mkv", linked);
  await library.put(path.join(library.paths.localDir, "shows/B (2001)/B.mkv"));
  await library.put(path.join(library.paths.remoteDir, "K.2000/K.mkv"));
}, 120_000);

afterEach(async () => {
  await library?.close();
});

const problem = () => storageRootProblem(library.app.database.db, library.paths, "local");
const present = async () => (await library.files()).filter((file) => file.missingSince === null).map((file) => file.filePath);
async function emptyLocal() {
  for (const name of await fs.readdir(library.paths.localDir)) await fs.rm(path.join(library.paths.localDir, name), { recursive: true });
}

it("lets a person say that storage was emptied on purpose, from any scan that stopped over it", async () => {
  await library.scan();
  await emptyLocal();
  for (const failed of [await library.scan(), await library.scan({ scanLocal: false, scanRemote: false })]) {
    expect(failed.status).toBe("failed");
    expect(failed.message).toContain("If it was emptied on purpose, confirm it and scan again.");
    expect((await library.job(failed.jobId)).progress.emptiedStorage).toEqual(["local"]);
  }
  expect(await present()).toHaveLength(3);
  await expect(problem()).resolves.toContain("may not be mounted");

  // Whatever that scan covered, the confirmed one settles the whole storage in one job.
  const jobIds = await library.app.jobs.startScanJobs({ scanSymlinks: true, scanLocal: false, scanRemote: false, symlinkSections: ["movies"], confirmEmptyStorage: ["local"] }, "per_folder");
  await library.run();
  expect((await library.job(jobIds[0]!)).status).toBe("completed");
  expect(await present()).toEqual([path.join(library.paths.remoteDir, "K.2000/K.mkv")]);
  await expect(problem()).resolves.toBeNull();
  expect((await library.scan()).status).toBe("completed");
});

it("does not wait for purged files that were held there, and still restores them if the storage turns up again", async () => {
  await library.scan();
  const filePath = path.join(library.paths.localDir, "shows/B (2001)/B.mkv");
  await library.app.jobs.startOrphanPurge("local", [(await library.fileAt(filePath)).id], "hold");
  await library.run();
  await library.app.database.db.update(schema.storageFiles).set({ missingSince: new Date().toISOString() }).where(eq(schema.storageFiles.rootType, "local"));
  await unmount(library.paths.localDir);
  await expect(problem()).resolves.toContain("holds purged files");
  const failed = await library.scan({ scanSymlinks: false, scanRemote: false });
  expect((await library.job(failed.jobId)).progress.emptiedStorage).toEqual(["local"]);
  expect((await library.scan({ confirmEmptyStorage: ["local"] })).status).toBe("completed");
  await expect(problem()).resolves.toBeNull();
  expect((await library.scan()).status).toBe("completed");

  // The end of the holding period does not write it off either, even once there are other files on the storage.
  await library.put(path.join(library.paths.localDir, "movies/New/New.mkv"));
  const later = Date.now() + 30 * 86_400_000;
  expect(await expireHeldOrphans(library.app.database.db, library.paths, later)).toBe(0);
  const [held] = await library.app.database.db.select().from(schema.orphanPurgeOperations);
  expect(held!.stage).toBe("held");
  await remount(library.paths.localDir);
  expect(await restoreHeldOrphans(library.app.database.db, library.paths, [held!.id])).toEqual({ restored: 1, errors: [] });
  await expect(exists(filePath)).resolves.toBe(true);
});

it("expects files held after the storage was confirmed as emptied", async () => {
  await library.scan();
  await emptyLocal();
  await library.scan({ confirmEmptyStorage: ["local"] });
  const file = await library.put(path.join(library.paths.localDir, "shows/C (2001)/C.mkv"));
  await library.scan();
  await library.app.jobs.startOrphanPurge("local", [(await library.fileAt(file)).id], "hold");
  await library.run();
  await unmount(library.paths.localDir);
  await expect(problem()).resolves.toContain("holds purged files");
});

it.each([
  // What SRTL recorded about local storage when it was set up. Before 0.1.2 that was the device, without the mount.
  ["keeps the remote source of a copy to it when nothing about the storage was recorded", () => ({ available: false }), false],
  ["deletes the remote source of a copy to it when it is the storage that was set up", (recorded: object) => recorded, true],
  ["deletes the remote source of a copy to it when only its device was recorded, and it is the same", (recorded: object) => ({ ...recorded, mount: null }), true]
] as const)("%s", async (_name, recordedAs, proven) => {
  const { db } = library.app.database;
  const source = await library.put(path.join(library.paths.remoteDir, "C.2002/C.mkv"));
  const link = await library.link("movies", "C (2002)/C.mkv", source);
  await setSetting(db, "advancedSettings", { cleanup: { deleteRemoteSourceAfterCopy: true, holdDays: 7, reRequestsPerMinute: 6 }, copy: { byteCompare: true } });
  await library.scan();
  const [active] = await db.select().from(schema.pathConfigurations).where(eq(schema.pathConfigurations.status, "active"));
  await db.update(schema.pathConfigurations).set({ localIdentity: JSON.stringify(recordedAs(JSON.parse(active!.localIdentity) as object)) }).where(eq(schema.pathConfigurations.id, active!.id));
  await unmount(library.paths.localDir);
  expect((await library.scan({ confirmEmptyStorage: ["local"] })).status).toBe("completed");
  await db.update(schema.mediaLinks).set({ storagePolicy: "location_1" }).where(eq(schema.mediaLinks.linkPath, link));
  const row = (await library.links()).find((candidate) => candidate.linkPath === link)!;
  const jobId = await library.app.jobs.startCopy({ direction: "to_local", linkIds: [row.id] });
  await library.run();
  const job = await library.job(jobId);
  expect(job.status).toBe("completed");
  expect(job.events.includes("Kept remote source")).toBe(!proven);
  await expect(exists(source)).resolves.toBe(!proven);
});

it("changes nothing for storage that is back, and nothing for storage that is another one", async () => {
  await library.scan();
  await unmount(library.paths.localDir);
  await remount(library.paths.localDir);
  expect((await library.scan({ confirmEmptyStorage: ["local"] })).status).toBe("completed");
  expect(await present()).toHaveLength(3);
  await expect(exists(linked)).resolves.toBe(true);

  const [active] = await library.app.database.db.select().from(schema.pathConfigurations).where(eq(schema.pathConfigurations.status, "active"));
  expect(active).toBeTruthy();
  const localIdentity = JSON.stringify({ ...JSON.parse(active!.localIdentity), mount: { mountPoint: library.paths.localDir, root: "/", filesystemType: "nfs4", source: "storage.example:/share" } });
  await library.app.database.db.update(schema.pathConfigurations).set({ localIdentity }).where(eq(schema.pathConfigurations.id, active!.id));
  await emptyLocal();
  const refused = await library.scan({ confirmEmptyStorage: ["local"] });
  expect(refused.status).toBe("failed");
  expect((await library.job(refused.jobId)).progress.emptiedStorage).toBeUndefined();
  expect(await present()).toHaveLength(3);
});
