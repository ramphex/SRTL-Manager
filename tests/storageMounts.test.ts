import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import { setSetting } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { JobWorker } from "../src/server/jobs/jobRunner";
import { settleSourceDeletes } from "../src/server/jobs/sourceDeletes";
import type { CopyCommandRunner } from "../src/server/lib/copier";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import { setAsidePath } from "../src/server/lib/setAsideDelete";
import { storageRootProblem } from "../src/server/lib/storageMounts";
import type { PathsSettings, StoragePolicyKind } from "../src/shared/types";
import { recordSymlinkScan } from "./scanFixtures";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

let root: string;
let paths: PathsSettings;
let ctx: AppContext;
let testDatabase: TestDatabaseHandle;

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const exists = (candidate: string) => fs.lstat(candidate).then(() => true, () => false);

async function put(filePath: string, content = "sample content"): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  return filePath;
}

/** What an unmounted share leaves behind: the same path, as an empty folder. */
async function unmount(folder: string): Promise<void> {
  await fs.rename(folder, `${folder}.real`);
  await fs.mkdir(folder);
}

async function remount(folder: string): Promise<void> {
  await fs.rename(folder, `${folder}.under`);
  await fs.rename(`${folder}.real`, folder);
}

async function recordFile(rootType: "local" | "remote", filePath: string, values: Partial<typeof schema.storageFiles.$inferInsert> = {}): Promise<number> {
  const timestamp = new Date().toISOString();
  const rootPath = rootType === "local" ? paths.localDir : paths.remoteDir;
  const [row] = await ctx.database.db
    .insert(schema.storageFiles)
    .values({ rootType, rootPath, relativePath: path.relative(rootPath, filePath), filePath, sizeBytes: 14, mtimeMs: 1, firstSeenAt: timestamp, lastSeenAt: timestamp, lastChangedAt: timestamp, lastSeenJobId: 1, updatedAt: timestamp, ...values })
    .returning({ id: schema.storageFiles.id });
  return row!.id;
}

async function recordLink(itemName: string, targetPath: string, kind: "local" | "remote", storagePolicy: StoragePolicyKind) {
  const timestamp = new Date().toISOString();
  const relativePath = path.join(itemName, path.basename(targetPath));
  const linkPath = path.join(paths.symlinkDir, "movies", relativePath);
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  await fs.symlink(targetPath, linkPath);
  const [row] = await ctx.database.db
    .insert(schema.mediaLinks)
    .values({ section: "movies", itemName, relativePath, linkPath, targetPath, kind, targetExists: true, isMedia: true, storagePolicy, sizeBytes: 14, firstSeenAt: timestamp, lastSeenAt: timestamp, lastChangedAt: timestamp, lastSeenJobId: 1, updatedAt: timestamp })
    .returning({ id: schema.mediaLinks.id });
  return { id: row!.id, linkPath, targetPath };
}

const plainRunner: CopyCommandRunner = {
  copyFile: (sourcePath, tempPath) => fs.copyFile(sourcePath, tempPath),
  async runCmp(sourcePath, targetPath) {
    const [source, target] = await Promise.all([fs.readFile(sourcePath), fs.readFile(targetPath)]);
    return { status: source.equals(target) ? "pass" : "fail", output: "" };
  },
  runFfmpeg: async () => ({ status: "pass", output: "" })
};

async function runJob(jobId: number, copyRunner: CopyCommandRunner = plainRunner) {
  const worker = new JobWorker(ctx.database.db, { workerId: "storage-mounts", pollIntervalMs: 1, heartbeatIntervalMs: 10, logger: silentLogger, copyRunner });
  while (await worker.runOnce()) { /* run everything queued */ }
  const job = await ctx.jobs.getJob(jobId);
  return { status: job?.status, messages: (await ctx.jobs.listEvents(jobId)).map((event) => event.message) };
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "srtl-storage-mounts-")));
  paths = { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") };
  for (const folder of ["links/movies", "local", "remote"]) await fs.mkdir(path.join(root, folder), { recursive: true });
  testDatabase = await createTestDatabase();
  ctx = await createApp({ rootDir: root, dataDir: path.join(root, "data"), databaseUrl: testDatabase.databaseUrl, autoMigrate: true, paths });
  ctx.app.log.level = "silent";
  await markOnboardingCompleteForExistingInstall(ctx.database.db);
  await setSetting(ctx.database.db, "sections", { sections: ["movies"], sectionTitles: {}, sectionTypes: { movies: "movies" } });
}, 120_000);

afterEach(async () => {
  await ctx?.app.close();
  await testDatabase?.cleanup();
  await fs.rm(root, { recursive: true, force: true });
});

describe("storage root check", () => {
  it("accepts a new, empty folder and a plain folder with files in it", async () => {
    await expect(storageRootProblem(ctx.database.db, paths, "local", { nearPath: path.join(paths.localDir, "movies/A/A.mkv") })).resolves.toBeNull();
    await recordFile("local", await put(path.join(paths.localDir, "movies/A/A.mkv")));
    await expect(storageRootProblem(ctx.database.db, paths, "local")).resolves.toBeNull();
  });

  it("refuses a missing root, and an empty one that has files recorded in it", async () => {
    await recordFile("local", await put(path.join(paths.localDir, "movies/A/A.mkv")));
    await unmount(paths.localDir);
    await expect(storageRootProblem(ctx.database.db, paths, "local")).resolves.toMatch(/empty but has files recorded/);
    await fs.mkdir(path.join(paths.localDir, ".srtl-purged"));
    await expect(storageRootProblem(ctx.database.db, paths, "local")).resolves.toMatch(/empty but has files recorded/);
    await fs.rm(paths.localDir, { recursive: true });
    await expect(storageRootProblem(ctx.database.db, paths, "local")).resolves.toMatch(/missing or cannot be read/);
  });

  it("refuses a root whose mount is not the one SRTL was set up with", async () => {
    await put(path.join(paths.localDir, "leftover.txt"));
    const [active] = await ctx.database.db.select().from(schema.pathConfigurations).where(eq(schema.pathConfigurations.status, "active"));
    const identity = JSON.parse(active!.localIdentity) as Record<string, unknown>;
    const mount = { mountPoint: paths.localDir, root: "/", filesystemType: "nfs4", source: "storage.example:/media" };
    await ctx.database.db.update(schema.pathConfigurations).set({ localIdentity: JSON.stringify({ ...identity, mount }) }).where(eq(schema.pathConfigurations.id, active!.id));
    await expect(storageRootProblem(ctx.database.db, paths, "local")).resolves.toMatch(/not the storage SRTL was set up with/);
    await expect(storageRootProblem(ctx.database.db, paths, "remote")).resolves.toBeNull();
  });

  it("refuses a path under a second mount that is down", async () => {
    const lost = path.join(paths.remoteDir, "disk1/A/A.mkv");
    await recordFile("remote", await put(lost));
    await recordFile("remote", await put(path.join(paths.remoteDir, "disk1/B/B.mkv")));
    await recordFile("remote", await put(path.join(paths.remoteDir, "disk2/C/C.mkv")));
    await expect(storageRootProblem(ctx.database.db, paths, "remote", { nearPath: lost, missing: true })).resolves.toBeNull();
    await unmount(path.join(paths.remoteDir, "disk1"));
    await expect(storageRootProblem(ctx.database.db, paths, "remote", { nearPath: lost, missing: true })).resolves.toMatch(/may not be mounted/);
    await expect(storageRootProblem(ctx.database.db, paths, "remote", { nearPath: path.join(paths.remoteDir, "disk2/C/C.mkv"), missing: true })).resolves.toBeNull();
  });
});

describe("copying with the destination storage unmounted", () => {
  it("fails before creating a folder and leaves the link and the source alone", async () => {
    await recordFile("local", await put(path.join(paths.localDir, "movies/K/K.mkv")));
    const link = await recordLink("A", await put(path.join(paths.remoteDir, "A/A.mkv")), "remote", "location_1");
    await setSetting(ctx.database.db, "advancedSettings", { cleanup: { deleteRemoteSourceAfterCopy: true, holdDays: 7, reRequestsPerMinute: 6 }, copy: { byteCompare: true } });
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    await unmount(paths.localDir);
    const job = await runJob(jobId);
    expect(job.status).toBe("failed");
    expect(job.messages.join("\n")).toMatch(/Local storage is empty but has files recorded in it; it may not be mounted\. Nothing was changed\./);
    await expect(fs.readdir(paths.localDir)).resolves.toEqual([]);
    await expect(fs.readlink(link.linkPath)).resolves.toBe(link.targetPath);
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it("does not switch the link when the storage goes away during the transfer", async () => {
    await recordFile("local", await put(path.join(paths.localDir, "movies/K/K.mkv")));
    const link = await recordLink("A", await put(path.join(paths.remoteDir, "A/A.mkv")), "remote", "location_1");
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    // The verified copy is there; then the mount drops and leaves an empty folder where the copy was.
    const job = await runJob(jobId, {
      ...plainRunner,
      async runFfmpeg() {
        await unmount(paths.localDir);
        return { status: "pass", output: "" };
      }
    });
    expect(job.status).toBe("failed");
    await expect(fs.readlink(link.linkPath)).resolves.toBe(link.targetPath);
    await remount(paths.localDir);
    await expect(exists(path.join(paths.localDir, "movies/A/A.mkv"))).resolves.toBe(false);
  });

  it("still copies into a brand-new, empty local folder", async () => {
    const link = await recordLink("A", await put(path.join(paths.remoteDir, "A/A.mkv")), "remote", "location_1");
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    await expect(runJob(jobId)).resolves.toMatchObject({ status: "completed" });
    await expect(fs.readlink(link.linkPath)).resolves.toBe(path.join(paths.localDir, "movies/A/A.mkv"));
  });
});

describe("deleting the remote source after a copy", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A link SRTL has scanned, so it is tied to the inventory row of its source like every real one. */
  async function scannedLink(name: string) {
    const sourcePath = await put(path.join(paths.remoteDir, name, `${name}.mkv`));
    const sourceId = await recordFile("remote", sourcePath);
    const link = await recordLink(name, sourcePath, "remote", "location_1");
    await ctx.database.db.update(schema.mediaLinks).set({ resolvedStorageFileId: sourceId }).where(eq(schema.mediaLinks.id, link.id));
    return { ...link, sourceId };
  }

  beforeEach(async () => {
    await recordFile("local", await put(path.join(paths.localDir, "movies/K/K.mkv")));
    await setSetting(ctx.database.db, "advancedSettings", { cleanup: { deleteRemoteSourceAfterCopy: true, holdDays: 7, reRequestsPerMinute: 6 }, copy: { byteCompare: true } });
    await recordSymlinkScan(ctx.database.db);
  });

  it("deletes the source of a link that a scan tied to it, and unties the link", async () => {
    const link = await scannedLink("A");
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    const job = await runJob(jobId);
    expect(job).toMatchObject({ status: "completed", messages: expect.arrayContaining(["Deleted remote source after verified copy"]) });
    await expect(exists(link.targetPath)).resolves.toBe(false);
    await expect(fs.readFile(link.linkPath, "utf8")).resolves.toBe("sample content");
    const [row] = await ctx.database.db.select().from(schema.mediaLinks).where(eq(schema.mediaLinks.id, link.id));
    expect(row).toMatchObject({ kind: "local", resolvedStorageFileId: null });
  });

  it("ties the link to the inventory row of the local copy when there is one", async () => {
    const link = await scannedLink("A");
    const localId = await recordFile("local", await put(path.join(paths.localDir, "movies/A/A.mkv")));
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id], localConflictStrategy: "replace" });
    await expect(runJob(jobId)).resolves.toMatchObject({ status: "completed" });
    const [row] = await ctx.database.db.select().from(schema.mediaLinks).where(eq(schema.mediaLinks.id, link.id));
    expect(row!.resolvedStorageFileId).toBe(localId);
  });

  /** Runs the copy and changes something after the link was switched, before the job finishes. */
  async function copyThen(change: (link: Awaited<ReturnType<typeof scannedLink>>) => Promise<void>) {
    const link = await scannedLink("A");
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    const worker = new JobWorker(ctx.database.db, {
      workerId: "storage-mounts",
      pollIntervalMs: 1,
      heartbeatIntervalMs: 10,
      logger: silentLogger,
      copyRunner: plainRunner,
      copiedTitles: () => change(link)
    });
    await ctx.database.db.execute(`update jobs set options = (options::jsonb || '{"radarrMonitoring": true}'::jsonb)::text where id = ${jobId}`);
    while (await worker.runOnce()) { /* run everything queued */ }
    return { link, messages: (await ctx.jobs.listEvents(jobId)).map((event) => event.message).join("\n") };
  }

  it("keeps the source when the local storage goes away before the delete", async () => {
    const { link, messages } = await copyThen(() => unmount(paths.localDir));
    expect(messages).toMatch(/Kept remote source .*may not be mounted/);
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it("keeps the source when the copy is gone, has another size, or is not what the link opens", async () => {
    const copy = path.join(paths.localDir, "movies/A/A.mkv");
    const { link, messages } = await copyThen(() => fs.truncate(copy, 3));
    expect(messages).toMatch(/Kept remote source .*does not have the size/);
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it("keeps the source when the link no longer points to the copy", async () => {
    const { link, messages } = await copyThen(async ({ linkPath, targetPath }) => {
      await fs.unlink(linkPath);
      await fs.symlink(targetPath, linkPath);
    });
    expect(messages).toMatch(/Kept remote source .*symlink does not point to the copy/);
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it("keeps the source when no recent symlink scan vouches that nothing else links to it", async () => {
    await ctx.database.db.delete(schema.scanRuns);
    const link = await scannedLink("A");
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    expect((await runJob(jobId)).messages.join("\n")).toMatch(/Kept remote source/);
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it.each([["directly", (source: string) => source], ["through its folder", (source: string) => path.dirname(source)]])("keeps the source when a link made since the last scan uses it %s", async (_how, target) => {
    const { link, messages } = await copyThen(async ({ targetPath }) => {
      await fs.mkdir(path.join(paths.symlinkDir, "movies/New"), { recursive: true });
      await fs.symlink(target(targetPath), path.join(paths.symlinkDir, "movies/New/New"));
    });
    expect(messages).toMatch(/Kept remote source .*New still points to it/);
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it("keeps the source when the library cannot be read, or is not there", async () => {
    await scannedLink("B");
    await scannedLink("C");
    const { link, messages } = await copyThen(() => unmount(path.join(paths.symlinkDir, "movies")));
    expect(messages).toContain("Kept remote source");
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  it("reads the library once for a job, however many sources it deletes", async () => {
    const links = [await scannedLink("A"), await scannedLink("B"), await scannedLink("C")];
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: links.map((link) => link.id) });
    const read = vi.spyOn(fs, "readdir");
    expect((await runJob(jobId)).messages.filter((message) => message === "Deleted remote source after verified copy")).toHaveLength(3);
    expect(read.mock.calls.filter(([folder]) => folder === path.join(paths.symlinkDir, "movies"))).toHaveLength(1);
  });

  it("keeps the only copy when the remote storage also contains the local one", async () => {
    const link = await scannedLink("A");
    const copy = path.join(paths.localDir, "movies/A/A.mkv");
    // Storage that combines others shows the same file twice, with nothing in common but what happens to it.
    const twin = (file: unknown) => (path.dirname(String(file)) === path.dirname(link.targetPath) ? path.join(path.dirname(copy), path.basename(String(file))) : null);
    const [rename, unlink] = [fs.rename.bind(fs), fs.unlink.bind(fs)];
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (twin(from)) await rename(twin(from)!, twin(to)!);
    });
    vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
      await unlink(file);
      if (twin(file)) await unlink(twin(file)!);
    });
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    expect((await runJob(jobId)).messages.join("\n")).toMatch(/Kept remote source .*the copy and the source are the same file/);
    await expect(fs.readFile(copy, "utf8")).resolves.toBe("sample content");
    await expect(fs.readFile(link.targetPath, "utf8")).resolves.toBe("sample content");
    await expect(fs.readdir(path.dirname(link.targetPath))).resolves.toEqual(["A.mkv"]);
  });

  it("keeps the source on storage that cannot rename", async () => {
    const link = await scannedLink("A");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from) === link.targetPath) throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
      await rename(from, to);
    });
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    expect(await runJob(jobId)).toMatchObject({ status: "completed", messages: expect.arrayContaining([expect.stringMatching(/Kept remote source .*could not rename it/)]) });
    await expect(exists(link.targetPath)).resolves.toBe(true);
  });

  /** What a worker that crashed in the middle of the delete leaves behind: a queued job, and a source with its set-aside name. */
  async function crashedDelete(name = "A") {
    const link = await scannedLink(name);
    const rename = fs.rename.bind(fs);
    const block = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from) === link.targetPath) throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
      await rename(from, to);
    });
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    await runJob(jobId);
    block.mockRestore();
    const [operation] = await ctx.database.db.update(schema.copyOperations).set({ sourceDeletePending: true }).where(eq(schema.copyOperations.jobId, jobId)).returning();
    const asidePath = setAsidePath(link.targetPath, operation!.id);
    await fs.rename(link.targetPath, asidePath);
    await ctx.database.db.update(schema.jobs).set({ status: "queued", finishedAt: null }).where(eq(schema.jobs.id, jobId));
    return { link, jobId, asidePath, operationId: operation!.id };
  }

  const isPending = async (jobId: number) => (await ctx.database.db.select().from(schema.copyOperations).where(eq(schema.copyOperations.jobId, jobId)))[0]!.sourceDeletePending;

  it("picks up a delete that a crash interrupted, and says so", async () => {
    const { link, jobId } = await crashedDelete();
    const { messages } = await runJob(jobId);
    expect(messages).toContain("Put back a remote source that was being deleted when the worker stopped");
    expect(messages).toContain("Deleted remote source after verified copy");
    await expect(fs.readdir(path.dirname(link.targetPath))).resolves.toEqual([]);
    await expect(fs.readFile(link.linkPath, "utf8")).resolves.toBe("sample content");
    await expect(isPending(jobId)).resolves.toBe(false);
  });

  it("puts the source back when the job is terminated before it could continue", async () => {
    const { link, jobId } = await crashedDelete();
    await ctx.jobs.terminate(jobId);
    const { status, messages } = await runJob(jobId);
    expect(status).toBe("cancelled");
    expect(messages).toContain("Put back a remote source whose delete was cut short");
    await expect(fs.readdir(path.dirname(link.targetPath))).resolves.toEqual(["A.mkv"]);
    await expect(isPending(jobId)).resolves.toBe(false);
  });

  it("keeps looking for a source it could not find while the storage is away, and stops once it is there", async () => {
    const { link, jobId, asidePath, operationId } = await crashedDelete();
    await recordFile("remote", await put(path.join(paths.remoteDir, "K/K.mkv")));
    await ctx.jobs.terminate(jobId);
    const long = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await ctx.database.db.update(schema.copyOperations).set({ updatedAt: long }).where(eq(schema.copyOperations.id, operationId));
    await unmount(paths.remoteDir);
    await runJob(jobId);
    await expect(isPending(jobId)).resolves.toBe(true);

    await remount(paths.remoteDir);
    await fs.rename(asidePath, link.targetPath);
    await runJob(jobId);
    await expect(isPending(jobId)).resolves.toBe(false);
  });

  describe("with storage that answers late", () => {
    beforeEach(() => vi.stubEnv("SRTL_FILESYSTEM_TIMEOUT_MS", "1000"));
    afterEach(() => vi.unstubAllEnvs());
    const late = () => new Promise((resolve) => setTimeout(resolve, 1_400));

    it("gives the source its name back when the rename finishes after the delete was given up", async () => {
      const link = await scannedLink("A");
      const rename = fs.rename.bind(fs);
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (String(from) === link.targetPath) await late();
        await rename(from, to);
      });
      const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
      expect((await runJob(jobId)).messages.join("\n")).toMatch(/Kept remote source .*did not answer in time/);
      await late();
      await expect(fs.readdir(path.dirname(link.targetPath))).resolves.toEqual(["A.mkv"]);
    });

    it("finds such a source on the next run when the worker stopped before the rename finished", async () => {
      const link = await scannedLink("A");
      const rename = fs.rename.bind(fs);
      let aside = "";
      const block = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (String(from) !== link.targetPath) return rename(from, to);
        aside = String(to);
        await new Promise(() => undefined);
      });
      const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
      expect((await runJob(jobId)).status).toBe("completed");
      block.mockRestore();
      await fs.rename(link.targetPath, aside);
      await runJob(jobId);
      await expect(fs.readdir(path.dirname(link.targetPath))).resolves.toEqual(["A.mkv"]);
    });

    it("stops at the first interrupted delete it gets no answer for, and never gives up on it for that", async () => {
      const crashed: Awaited<ReturnType<typeof crashedDelete>>[] = [];
      for (const name of ["A", "B"]) {
        const one = await crashedDelete(name);
        await ctx.jobs.terminate(one.jobId);
        crashed.push(one);
      }
      // Running the second job gave the first source its name back.
      await fs.rename(crashed[0]!.link.targetPath, crashed[0]!.asidePath);
      const updatedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
      await ctx.database.db.update(schema.copyOperations).set({ sourceDeletePending: true, updatedAt });
      const lstat = fs.lstat.bind(fs) as (...args: unknown[]) => Promise<never>;
      const asked: string[] = [];
      vi.spyOn(fs, "lstat").mockImplementation(((...args: unknown[]) => {
        if (!crashed.some(({ asidePath }) => asidePath === args[0])) return lstat(...args);
        asked.push(String(args[0]));
        return new Promise(() => undefined);
      }) as never);
      await expect(settleSourceDeletes(ctx.database.db, paths)).resolves.toBe(0);
      expect(asked).toHaveLength(1);
      for (const { jobId } of crashed) await expect(isPending(jobId)).resolves.toBe(true);
      vi.restoreAllMocks();
      await expect(settleSourceDeletes(ctx.database.db, paths)).resolves.toBe(2);
    });

    it("closes a copy that opened too late", async () => {
      const link = await scannedLink("A");
      const copy = path.join(paths.localDir, "movies/A/A.mkv");
      const open = fs.open.bind(fs);
      const opened: Awaited<ReturnType<typeof fs.open>>[] = [];
      vi.spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
        const deleting = String(file) === copy && !(await exists(link.targetPath));
        if (deleting) await late();
        const handle = await open(file, ...rest);
        if (deleting) opened.push(handle);
        return handle;
      });
      const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
      expect((await runJob(jobId)).messages.join("\n")).toMatch(/Kept remote source .*timed out/);
      await late();
      expect(opened.map((handle) => handle.fd)).toEqual([-1]);
      await expect(exists(link.targetPath)).resolves.toBe(true);
    });
  });

  it("runs new jobs while storage does not answer for an interrupted delete", async () => {
    const { link, jobId: crashedId, asidePath } = await crashedDelete();
    await ctx.jobs.terminate(crashedId);
    const lstat = fs.lstat.bind(fs) as (...args: unknown[]) => Promise<never>;
    let answer = () => undefined as void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: unknown[]) => {
      if (args[0] === asidePath) await answered;
      return lstat(...args);
    }) as never);
    const jobId = await ctx.jobs.startScan({ scanSymlinks: true, scanLocal: false, scanRemote: false });
    const worker = new JobWorker(ctx.database.db, { workerId: "storage-mounts", pollIntervalMs: 10, logger: silentLogger, copyRunner: plainRunner });
    const run = worker.start();
    try {
      await vi.waitFor(async () => expect((await ctx.jobs.getJob(jobId))?.finishedAt).toBeTruthy(), { timeout: 9_000, interval: 50 });
      answer();
      await vi.waitFor(() => expect(exists(link.targetPath)).resolves.toBe(true), { timeout: 5_000, interval: 50 });
    } finally {
      answer();
      worker.stop();
      await run;
    }
  }, 30_000);

  it("deletes the source after a restart when the worker stopped while it read the library", async () => {
    const link = await scannedLink("A");
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });
    const worker = new JobWorker(ctx.database.db, { workerId: "storage-mounts", pollIntervalMs: 1, logger: silentLogger, copyRunner: plainRunner });
    const readdir = fs.readdir.bind(fs) as typeof fs.readdir;
    const stop = vi.spyOn(fs, "readdir").mockImplementation((async (folder: string, options: never) => {
      if (folder === path.join(paths.symlinkDir, "movies")) worker.stop();
      return readdir(folder, options);
    }) as never);
    await worker.runOnce();
    stop.mockRestore();
    expect((await ctx.jobs.getJob(jobId))?.status).toBe("queued");
    await expect(exists(link.targetPath)).resolves.toBe(true);

    const { status, messages } = await runJob(jobId);
    expect(status).toBe("completed");
    expect(messages).toContain("Deleted remote source after verified copy");
    expect(messages.join("\n")).not.toContain("Kept remote source");
    await expect(exists(link.targetPath)).resolves.toBe(false);
  });
});
