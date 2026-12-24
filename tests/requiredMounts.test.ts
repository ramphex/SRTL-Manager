import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import { first, setSetting } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { JobWorker } from "../src/server/jobs/jobRunner";
import type { CopyCommandRunner } from "../src/server/lib/copier";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import {
  childProcessMountProbe,
  mountProbeScript,
  notAnswering,
  parseRequiredMounts,
  RequiredMountMonitor,
  requiredMountReason,
  runOnceMountsUp,
  stackForMount,
  type MountProbe
} from "../src/server/lib/requiredMounts";
import { evaluateStackHold, StackHoldMonitor } from "../src/server/lib/stackHold";
import type { RequiredMountsHealth } from "../src/shared/mounts";
import type { StacksState } from "../src/shared/stacks";
import { readSetupToken } from "./authHelpers";
import { FakeStackHelper, fakeStack } from "./stackFakes";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** A probe whose answer the test sets; counts how often it was asked. */
function switchableProbe(initial: string | null = null): MountProbe & { problem: string | null; calls: number } {
  const probe = (async () => {
    probe.calls += 1;
    return probe.problem;
  }) as unknown as MountProbe & { problem: string | null; calls: number };
  probe.problem = initial;
  probe.calls = 0;
  return probe;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("SRTL_REQUIRED_MOUNTS", () => {
  it("reads paths with an optional sentinel folder", () => {
    expect(parseRequiredMounts(undefined)).toEqual([]);
    expect(parseRequiredMounts(" ")).toEqual([]);
    expect(parseRequiredMounts("/mnt/nas, /mnt/remote:library ,/srv/media/:tv/shows/")).toEqual([
      { path: "/mnt/nas", sentinel: null },
      { path: "/mnt/remote", sentinel: "library" },
      { path: "/srv/media", sentinel: "tv/shows" }
    ]);
  });

  it("refuses relative paths, escaping sentinels and repeats", () => {
    expect(() => parseRequiredMounts("mnt/nas")).toThrow("absolute");
    expect(() => parseRequiredMounts("/mnt/nas:")).toThrow("folder inside it");
    expect(() => parseRequiredMounts("/mnt/nas:/etc")).toThrow("folder inside it");
    expect(() => parseRequiredMounts("/mnt/nas:../etc")).toThrow("folder inside it");
    expect(() => parseRequiredMounts("/mnt/nas,/mnt/nas/")).toThrow("twice");
  });
});

describe("the mount check", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "srtl-mounts-")));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("calls a plain empty folder not mounted, and a missing one missing", async () => {
    const probe = childProcessMountProbe();
    await fs.mkdir(path.join(dir, "nas"));
    await expect(probe({ path: path.join(dir, "nas"), sentinel: null }, 5_000)).resolves.toBe("Not mounted");
    await expect(probe({ path: path.join(dir, "gone"), sentinel: null }, 5_000)).resolves.toBe("Missing");
  });

  it("takes the root folder for a mount point", async () => {
    await expect(childProcessMountProbe()({ path: "/", sentinel: null }, 5_000)).resolves.toBeNull();
  });

  it("needs the sentinel folder to exist and hold an entry", async () => {
    const mount = path.join(dir, "remote");
    await fs.mkdir(mount);
    const probe = childProcessMountProbe({ script: mountProbeScript([mount]) });
    await expect(probe({ path: mount, sentinel: "library" }, 5_000)).resolves.toBe("library is missing");
    await fs.mkdir(path.join(mount, "library"));
    await expect(probe({ path: mount, sentinel: "library" }, 5_000)).resolves.toBe("library is empty");
    await fs.writeFile(path.join(mount, "library", "sample.mkv"), "x");
    await expect(probe({ path: mount, sentinel: "library" }, 5_000)).resolves.toBeNull();
    await expect(probe({ path: mount, sentinel: null }, 5_000)).resolves.toBeNull();
  });

  it("gives up on a check that hangs, at the timeout, without blocking the caller", async () => {
    const hanging = childProcessMountProbe({ script: "setInterval(() => {}, 1000)" });
    const started = Date.now();
    await expect(hanging({ path: "/mnt/sample", sentinel: null }, 300)).resolves.toBe(notAnswering);
    expect(Date.now() - started).toBeLessThan(3_000);

    const monitor = new RequiredMountMonitor([{ path: "/mnt/sample", sentinel: null }], { probe: hanging, timeoutMs: 300 });
    await expect(monitor.reason()).resolves.toBe("Storage mount /mnt/sample is down (not answering)");
  });

  it("reports a check that could not run as down", async () => {
    const probe = childProcessMountProbe({ execPath: path.join(dir, "no-such-node") });
    await expect(probe({ path: "/", sentinel: null }, 2_000)).resolves.toMatch(/^Could not be checked/);
  });
});

describe("RequiredMountMonitor", () => {
  it("checks all mounts together, reuses the answer, and asks again when told to", async () => {
    const probe = switchableProbe();
    let now = 1_000;
    const monitor = new RequiredMountMonitor(parseRequiredMounts("/mnt/nas,/mnt/remote:library"), { probe, ttlMs: 5_000, now: () => now });
    expect(await monitor.reason()).toBeNull();
    expect(probe.calls).toBe(2);
    probe.problem = "Not mounted";
    expect(await monitor.reason()).toBeNull();
    expect(probe.calls).toBe(2);
    expect(await monitor.reason({ fresh: true })).toBe("Storage mount /mnt/nas is down (not mounted)");
    now += 6_000;
    expect((await monitor.statuses()).map((status) => status.up)).toEqual([false, false]);
  });

  it("does nothing with no mounts set", async () => {
    const probe = switchableProbe("Not mounted");
    const monitor = new RequiredMountMonitor([], { probe });
    expect(monitor.configured).toBe(false);
    expect(await monitor.reason({ fresh: true })).toBeNull();
    expect(probe.calls).toBe(0);
  });

  it("names the first mount that is down", () => {
    const checkedAt = "2026-12-01T15:00:00.000Z";
    expect(requiredMountReason([{ path: "/a", sentinel: null, up: true, problem: null, checkedAt }])).toBeNull();
    expect(requiredMountReason([{ path: "/a", sentinel: null, up: true, problem: null, checkedAt }, { path: "/b", sentinel: "lib", up: false, problem: "lib is empty", checkedAt }])).toBe("Storage mount /b is down (lib is empty)");
  });

  it("matches a mount to the stack whose checks cover it", () => {
    const stacks = [{ name: "nas", mounts: ["/mnt/storage/nas"] }, { name: "remote", mounts: ["/mnt/remote/store", "/mnt/remote/store/library"] }, { name: "media" }];
    expect(stackForMount("/mnt/storage/nas", stacks)).toBe("nas");
    expect(stackForMount("/mnt/remote/store", stacks)).toBe("remote");
    expect(stackForMount("/mnt/remote/store/library/tv", stacks)).toBe("remote");
    expect(stackForMount("/mnt/other", stacks)).toBeNull();
  });

  it("runs work at once when the mounts are up, and otherwise once they come up", async () => {
    const probe = switchableProbe();
    const monitor = new RequiredMountMonitor([{ path: "/mnt/nas", sentinel: null }], { probe });
    let runs = 0;
    const now = await runOnceMountsUp(monitor, async () => { runs += 1; });
    expect(now.done()).toBe(true);
    expect(runs).toBe(1);

    probe.problem = "Not mounted";
    const waits: string[] = [];
    let fail = true;
    const errors: unknown[] = [];
    const later = await runOnceMountsUp(monitor, async () => {
      if (fail) {
        fail = false;
        throw new Error("database busy");
      }
      runs += 1;
    }, { pollMs: 10, onWaiting: (reason) => waits.push(reason), onError: (error) => errors.push(error) });
    expect(later.done()).toBe(false);
    expect(waits).toEqual(["Storage mount /mnt/nas is down (not mounted)"]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(runs).toBe(1);
    probe.problem = null;
    await waitFor(() => later.done());
    expect(runs).toBe(2);
    expect(errors).toHaveLength(1);
    later.stop();
  });

  it("feeds the hold, with stack management off", async () => {
    const probe = switchableProbe("Not mounted");
    const mounts = new RequiredMountMonitor([{ path: "/mnt/nas", sentinel: null }], { probe, ttlMs: 0 });
    const changes: Array<string | null> = [];
    const hold = new StackHoldMonitor(null as never, null, { mounts, storedTtlMs: 60_000, onChange: (reason) => changes.push(reason) });
    // No database: the stored hold is read once and cached as absent.
    (hold as unknown as { storedCache: { at: number; reason: null } }).storedCache = { at: Date.now(), reason: null };
    expect(await hold.reason()).toBe("Storage mount /mnt/nas is down (not mounted)");
    probe.problem = null;
    expect(await hold.reason()).toBeNull();
    expect(changes).toEqual(["Storage mount /mnt/nas is down (not mounted)", null]);
  });
});

describe("worker and API with required mounts", () => {
  let root: string;
  let ctx: AppContext;
  let testDatabase: TestDatabaseHandle;
  let probe: ReturnType<typeof switchableProbe>;
  let mounts: RequiredMountMonitor;
  let paths: { symlinkDir: string; localDir: string; remoteDir: string };

  async function startApp(options: { helper?: FakeStackHelper | null; stacks?: boolean } = {}) {
    ctx = await createApp(
      {
        rootDir: root,
        dataDir: path.join(root, "data"),
        databaseUrl: testDatabase.databaseUrl,
        autoMigrate: true,
        anonymousRequestsPerMinute: 100_000,
        paths,
        stacks: { enabled: options.stacks ?? false, socketPath: path.join(root, "helper.sock"), secretFile: null },
        jobConcurrency: { workerCount: 1, maxRunningJobs: 1, maxRunningScans: 1, maxRunningAudits: 1, maxRunningCopies: 1, copyFileConcurrency: 1, maxActiveCopyFiles: 1 }
      },
      { requiredMounts: mounts, storagePathsPollMs: 20, stackRouteTiming: { drainMinimumMs: 0, drainPollMs: 10, drainTimeoutMs: 2_000, watchPollMs: 10, activeStreams: async () => 0 }, ...(options.helper !== undefined ? { stackHelper: options.helper } : {}) }
    );
    ctx.app.log.level = "silent";
  }

  async function signIn(): Promise<string> {
    await markOnboardingCompleteForExistingInstall(ctx.database.db);
    const setup = await ctx.app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupToken: readSetupToken(ctx), username: "alex_03", password: "owner-password-1234", confirmPassword: "owner-password-1234" } });
    expect(setup.statusCode).toBe(200);
    return String(setup.headers["set-cookie"]).split(";")[0]!;
  }

  async function insertLink(itemName: string, kind: "local" | "remote") {
    const timestamp = new Date().toISOString();
    const relativePath = path.join(itemName, `${itemName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.mkv`);
    const sourcePath = path.join(kind === "local" ? paths.localDir : paths.remoteDir, "movies", relativePath);
    const linkPath = path.join(paths.symlinkDir, "movies", relativePath);
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.writeFile(sourcePath, `content of ${itemName}`);
    await fs.symlink(sourcePath, linkPath);
    const row = await first(
      ctx.database.db
        .insert(schema.mediaLinks)
        .values({
          section: "movies",
          itemName,
          relativePath,
          linkPath,
          targetPath: sourcePath,
          kind,
          targetExists: true,
          isMedia: true,
          storagePolicy: "location_1",
          resolvedStorageFileId: null,
          sizeBytes: Buffer.byteLength(`content of ${itemName}`),
          firstSeenAt: timestamp,
          lastSeenAt: timestamp,
          lastChangedAt: timestamp,
          missingSince: null,
          lastSeenJobId: 1,
          updatedAt: timestamp
        })
        .returning({ id: schema.mediaLinks.id })
    );
    return { id: row!.id, sourcePath, linkPath, destinationPath: path.join(kind === "local" ? paths.remoteDir : paths.localDir, "movies", relativePath) };
  }

  function holdFor(db: AppContext["database"]["db"]) {
    const hold = new StackHoldMonitor(db, null, { mounts });
    return (options?: { fresh?: boolean }) => hold.reason(options);
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-required-mounts-"));
    paths = { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") };
    await Promise.all(Object.values(paths).map((folder) => fs.mkdir(folder, { recursive: true })));
    // Something under each storage root, as on a real mount.
    await fs.writeFile(path.join(paths.localDir, "keep.txt"), "x");
    await fs.writeFile(path.join(paths.remoteDir, "keep.txt"), "x");
    testDatabase = await createTestDatabase();
    probe = switchableProbe();
    mounts = new RequiredMountMonitor([{ path: paths.localDir, sentinel: null }, { path: paths.remoteDir, sentinel: "movies" }], { probe, ttlMs: 0 });
  }, 120_000);

  afterEach(async () => {
    if (typeof ctx !== "undefined") await ctx.app.close();
    await testDatabase.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("requeues a copy whose mount drops mid-transfer, marks nothing missing, and finishes it once the mount is back", async () => {
    await startApp();
    await setSetting(ctx.database.db, "sections", { sections: ["movies"], sectionTitles: {}, sectionTypes: { movies: "movies" } });
    const link = await insertLink("Sample Remote Film", "remote");
    let transferStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { transferStarted = resolve; });
    let stall = true;
    const runner: CopyCommandRunner = {
      async copyFile(sourcePath, tempPath, _progress, signal) {
        if (stall) {
          transferStarted();
          await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("read interrupted")), { once: true }));
        }
        await fs.copyFile(sourcePath, tempPath);
      },
      async runCmp(sourcePath, targetPath) {
        const [source, target] = await Promise.all([fs.readFile(sourcePath), fs.readFile(targetPath)]);
        return { status: source.equals(target) ? "pass" : "fail", output: "" };
      },
      async runFfmpeg() {
        return { status: "pass", output: "" };
      }
    };
    const worker = new JobWorker(ctx.database.db, { workerId: "mount-copy-worker", pollIntervalMs: 1, heartbeatIntervalMs: 20, logger: silentLogger, copyRunner: runner, stackHold: holdFor(ctx.database.db) });
    const jobId = await ctx.jobs.startCopy({ direction: "to_local", linkIds: [link.id] });

    const run = worker.runOnce();
    await started;
    probe.problem = "Not mounted";
    await expect(run).resolves.toBe(true);

    expect(await ctx.jobs.getJob(jobId)).toMatchObject({ status: "queued", lockedBy: null });
    const events = await ctx.jobs.listEvents(jobId);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ level: "warn", message: `Storage mount ${paths.localDir} is down (not mounted); job paused and requeued until it is back` })]));
    expect(events.some((event) => event.level === "error")).toBe(false);
    const row = await first(ctx.database.db.select().from(schema.mediaLinks).where(eq(schema.mediaLinks.id, link.id)).limit(1));
    expect(row).toMatchObject({ targetExists: true, missingSince: null, targetPath: link.sourcePath });
    const operations = await ctx.database.db.select().from(schema.copyOperations).where(eq(schema.copyOperations.jobId, jobId));
    expect(operations.filter((operation) => operation.resultStatus === "failed")).toEqual([]);
    expect(await fs.readlink(link.linkPath)).toBe(link.sourcePath);

    // Still down: the requeued copy waits.
    expect(await worker.runOnce()).toBe(false);

    probe.problem = null;
    stall = false;
    for (let attempt = 0; attempt < 5 && (await ctx.jobs.getJob(jobId))?.status !== "completed"; attempt += 1) await worker.runOnce();
    expect(await ctx.jobs.getJob(jobId)).toMatchObject({ status: "completed" });
    expect(await fs.readFile(link.destinationPath, "utf8")).toBe("content of Sample Remote Film");
  });

  it("stops a scan before it writes anything when a mount dropped since it started, and runs it once the mount is back", async () => {
    await startApp();
    await setSetting(ctx.database.db, "sections", { sections: ["movies"], sectionTitles: {}, sectionTypes: { movies: "movies" } });
    const timestamp = new Date().toISOString();
    await ctx.database.db.insert(schema.sections).values({ name: "movies", displayName: null, contentType: "movies", createdAt: timestamp, updatedAt: timestamp }).onConflictDoNothing();
    const kept = await insertLink("Sample Kept Film", "local");
    const vanished = await insertLink("Sample Vanished Film", "local");
    // What an unmounted share looks like to a scan: the file under the link is gone.
    await fs.rm(path.dirname(vanished.sourcePath), { recursive: true });

    // Up while the scan is claimed and walks; down at the last look before it writes.
    let calls = 0;
    const scanProbe: MountProbe = async () => {
      calls += 1;
      return calls <= 2 ? null : "Not answering";
    };
    const scanMounts = new RequiredMountMonitor(mounts.mounts, { probe: scanProbe, ttlMs: 60 * 60_000 });
    const hold = new StackHoldMonitor(ctx.database.db, null, { mounts: scanMounts });
    const worker = new JobWorker(ctx.database.db, { workerId: "mount-scan-worker", pollIntervalMs: 1, heartbeatIntervalMs: 20, logger: silentLogger, stackHold: (options) => hold.reason(options) });
    const jobId = await ctx.jobs.startScan();
    expect(await worker.runOnce()).toBe(true);

    expect(await ctx.jobs.getJob(jobId)).toMatchObject({ status: "queued", lockedBy: null });
    expect((await ctx.jobs.listEvents(jobId)).map((event) => event.message)).toContain(`Storage mount ${paths.localDir} is down (not answering); job paused and requeued until it is back`);
    for (const id of [kept.id, vanished.id]) {
      expect(await first(ctx.database.db.select().from(schema.mediaLinks).where(eq(schema.mediaLinks.id, id)).limit(1))).toMatchObject({ targetExists: true, missingSince: null });
    }
    expect((await ctx.database.db.select().from(schema.scanRuns)).map((run) => [run.status, run.errorMessage])).toEqual([["cancelled", `Storage mount ${paths.localDir} is down (not answering); job paused`]]);

    // While down, the scan is not claimed again.
    expect(await worker.runOnce()).toBe(false);
  });

  it("leaves queued file work alone while a mount is down and claims it once it is back", async () => {
    await startApp();
    probe.problem = "movies is empty";
    const worker = new JobWorker(ctx.database.db, { workerId: "mount-queue-worker", pollIntervalMs: 1, logger: silentLogger, stackHold: holdFor(ctx.database.db) });
    const scanId = await ctx.jobs.startScan();
    expect(await worker.runOnce()).toBe(false);
    expect(await ctx.jobs.getJob(scanId)).toMatchObject({ status: "queued", lockedBy: null });
    probe.problem = null;
    expect(await worker.runOnce()).toBe(true);
    expect((await ctx.jobs.getJob(scanId))?.status).not.toBe("queued");
  });

  it("serves the API while a mount is down and checks the storage paths only once it is up", async () => {
    probe.problem = "Not mounted";
    await startApp();
    const live = await ctx.app.inject({ method: "GET", url: "/api/health/live" });
    expect(live.statusCode).toBe(200);
    expect(await ctx.database.db.select().from(schema.pathConfigurations)).toEqual([]);
    expect(await ctx.database.db.select().from(schema.pathMigrations)).toEqual([]);

    probe.problem = null;
    await waitFor(async () => (await ctx.database.db.select().from(schema.pathConfigurations)).length > 0);
    expect(await ctx.database.db.select().from(schema.pathConfigurations)).toEqual([expect.objectContaining({ status: "active", localDir: paths.localDir })]);
    expect(await ctx.database.db.select().from(schema.pathMigrations)).toEqual([]);
  });

  it("shows the mounts in the health answer, with paths only for settings managers", async () => {
    await startApp();
    const owner = await signIn();
    probe.problem = "Not mounted";
    const response = await ctx.app.inject({ method: "GET", url: "/api/health", remoteAddress: "192.0.2.10", headers: { cookie: owner } });
    expect(response.statusCode).toBe(200);
    const storage = response.json<{ storage: RequiredMountsHealth }>().storage;
    expect(storage).toMatchObject({ configured: 2, down: 2 });
    expect(storage.mounts?.map((mount) => [mount.path, mount.up, mount.problem])).toEqual([[paths.localDir, false, "Not mounted"], [paths.remoteDir, false, "Not mounted"]]);

    // A local health check with no session gets the counts only.
    const local = await ctx.app.inject({ method: "GET", url: "/api/health" });
    expect(local.json<{ storage: RequiredMountsHealth }>().storage).toEqual({ configured: 2, down: 2 });
  });

  it("puts each mount next to its stack on the Stacks page and holds while one is down", async () => {
    const helper = new FakeStackHelper([
      { ...fakeStack("nas", { gate: true, label: "NAS" }), mounts: [paths.localDir] },
      { ...fakeStack("remote", { gate: true, label: "Remote mount" }), mounts: [paths.remoteDir, path.join(paths.remoteDir, "movies")] },
      fakeStack("media")
    ]);
    await startApp({ helper, stacks: true });
    const owner = await signIn();
    probe.problem = null;
    let state = (await ctx.app.inject({ method: "GET", url: "/api/stacks", headers: { cookie: owner } })).json<StacksState>();
    expect(state.mounts.map((mount) => [mount.path, mount.stack, mount.up])).toEqual([[paths.localDir, "nas", true], [paths.remoteDir, "remote", true]]);
    expect(state.hold).toEqual({ held: false, reason: null });

    probe.problem = "movies is empty";
    state = (await ctx.app.inject({ method: "GET", url: "/api/stacks", headers: { cookie: owner } })).json<StacksState>();
    expect(state.hold).toEqual({ held: true, reason: `Storage mount ${paths.localDir} is down (movies is empty)` });
    expect(await evaluateStackHold(ctx.database.db, null, undefined, mounts)).toMatchObject({ held: true });

    // Restarting a stack that holds a required mount pauses SRTL's work first, even without srtl_depends.
    probe.problem = null;
    const restart = await ctx.app.inject({ method: "POST", url: "/api/stacks/nas/restart", headers: { cookie: owner }, payload: { password: "owner-password-1234" } });
    expect(restart.statusCode).toBe(200);
    expect(helper.calls).toContainEqual({ action: "restart", stack: "nas" });
  });
});
