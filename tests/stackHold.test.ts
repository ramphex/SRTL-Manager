import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import { first, setSetting } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { JobWorker } from "../src/server/jobs/jobRunner";
import type { AuditCommandRunner } from "../src/server/lib/auditor";
import { StackHelperError } from "../src/server/lib/stackHelper";
import { clearStackHold, evaluateStackHold, helperRefusedReason, helperSilentReason, holdReasonFromStatus, readStackHold, setStackHold, stackHoldLifetimeMs, StackHoldMonitor } from "../src/server/lib/stackHold";
import { isStackHeldJobType } from "../src/shared/stacks";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";
import { FakeStackHelper, fakeStack } from "./stackFakes";

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let tmpDir: string;
let ctx: AppContext;
let testDatabase: TestDatabaseHandle;
let paths: { symlinkDir: string; localDir: string; remoteDir: string };

async function insertLocalLink(name: string): Promise<number> {
  const timestamp = new Date().toISOString();
  const targetPath = path.join(paths.localDir, "movies", `Sample Film ${name}`, `sample-${name}.mkv`);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, `content ${name}`);
  const row = await first(
    ctx.database.db
      .insert(schema.mediaLinks)
      .values({
        section: "movies",
        itemName: `Sample Film ${name}`,
        relativePath: `Sample Film ${name}/sample-${name}.mkv`,
        linkPath: path.join(paths.symlinkDir, "movies", `Sample Film ${name}`, `sample-${name}.mkv`),
        targetPath,
        kind: "local",
        targetExists: true,
        isMedia: true,
        storagePolicy: "location_1",
        resolvedStorageFileId: null,
        sizeBytes: 2_000_000,
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        lastChangedAt: timestamp,
        missingSince: null,
        lastSeenJobId: 1,
        updatedAt: timestamp
      })
      .returning({ id: schema.mediaLinks.id })
  );
  if (!row) throw new Error("Link fixture was not inserted");
  return row.id;
}

const passingRunner: AuditCommandRunner = {
  async runFfmpeg() {
    return { status: "pass", output: "" };
  },
  async runCmp() {
    return { status: "pass", output: "" };
  }
};

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-stack-hold-"));
  paths = { symlinkDir: path.join(tmpDir, "symlinks"), localDir: path.join(tmpDir, "local"), remoteDir: path.join(tmpDir, "remote") };
  await Promise.all(Object.values(paths).map((directory) => fs.mkdir(directory, { recursive: true })));
  testDatabase = await createTestDatabase();
  ctx = await createApp({
    rootDir: tmpDir,
    dataDir: path.join(tmpDir, "data"),
    databaseUrl: testDatabase.databaseUrl,
    apiDocsEnabled: false,
    autoMigrate: true,
    paths,
    jobConcurrency: { workerCount: 1, maxRunningJobs: 1, maxRunningScans: 1, maxRunningAudits: 1, maxRunningCopies: 1, copyFileConcurrency: 1, maxActiveCopyFiles: 1 }
  });
  ctx.app.log.level = "silent";
  const timestamp = new Date().toISOString();
  await setSetting(ctx.database.db, "sections", { sections: ["movies"], sectionTitles: {}, sectionTypes: { movies: "movies" } });
  await ctx.database.db.insert(schema.sections).values({ name: "movies", displayName: null, contentType: "movies", createdAt: timestamp, updatedAt: timestamp }).onConflictDoNothing();
});

afterEach(async () => {
  if (typeof ctx !== "undefined") await ctx.app.close();
  if (typeof testDatabase !== "undefined") await testDatabase.cleanup();
  if (typeof tmpDir !== "undefined") await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("worker pause while a storage stack is down", () => {
  it("holds file work and lets watch sync and backups go on", () => {
    for (const type of ["scan", "audit", "copy", "symlink_cleanup", "orphan_purge", "orphan_restore", "partial_copy_discard", "path_migration", "arr_disk_check"] as const) {
      expect(isStackHeldJobType(type), type).toBe(true);
    }
    expect(isStackHeldJobType("watch_sync")).toBe(false);
    expect(isStackHeldJobType("backup")).toBe(false);
  });

  it("leaves a queued audit and scan unclaimed while held and runs them once the stack is back", async () => {
    let held: string | null = "Remote mount is down";
    const worker = new JobWorker(ctx.database.db, { workerId: "hold-worker", pollIntervalMs: 1, logger: silentLogger, auditRunner: passingRunner, stackHold: async () => held });
    const linkId = await insertLocalLink("Waiting");
    const auditId = await ctx.jobs.startAudit({ mode: "fast", linkIds: [linkId] });
    const scanId = await ctx.jobs.startScan();

    expect(await worker.runOnce()).toBe(false);
    expect(await worker.runOnce()).toBe(false);
    expect(await ctx.jobs.getJob(auditId)).toMatchObject({ status: "queued", lockedBy: null });
    expect(await ctx.jobs.getJob(scanId)).toMatchObject({ status: "queued", lockedBy: null });

    held = null;
    expect(await worker.runOnce()).toBe(true);
    const claimed = [await ctx.jobs.getJob(auditId), await ctx.jobs.getJob(scanId)].filter((job) => job?.status !== "queued");
    expect(claimed.length).toBeGreaterThan(0);
  });

  it("treats a failing check as down", async () => {
    const worker = new JobWorker(ctx.database.db, {
      workerId: "hold-error-worker",
      pollIntervalMs: 1,
      logger: silentLogger,
      auditRunner: passingRunner,
      stackHold: async () => {
        throw new Error("socket closed");
      }
    });
    const auditId = await ctx.jobs.startAudit({ mode: "fast", linkIds: [await insertLocalLink("Error")] });
    expect(await worker.runOnce()).toBe(false);
    expect(await ctx.jobs.getJob(auditId)).toMatchObject({ status: "queued" });
  });

  it("pauses a running audit when the stack goes down, requeues it, and finishes it once the stack is back", async () => {
    let held: string | null = null;
    let started: (() => void) | null = null;
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let slow = true;
    const runner: AuditCommandRunner = {
      runFfmpeg: (_mode, _target, signal) => {
        if (!slow) return Promise.resolve({ status: "pass", output: "" });
        started?.();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("read interrupted")), { once: true });
        });
      },
      async runCmp() {
        return { status: "pass", output: "" };
      }
    };
    const worker = new JobWorker(ctx.database.db, { workerId: "pause-worker", pollIntervalMs: 1, heartbeatIntervalMs: 20, logger: silentLogger, auditRunner: runner, stackHold: async () => held });
    const jobId = await ctx.jobs.startAudit({ mode: "fast", linkIds: [await insertLocalLink("Paused")] });

    const run = worker.runOnce();
    await readStarted;
    held = "Remote mount is down";
    await expect(run).resolves.toBe(true);

    expect(await ctx.jobs.getJob(jobId)).toMatchObject({ status: "queued", lockedBy: null, heartbeatAt: null });
    const events = await ctx.jobs.listEvents(jobId);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ level: "warn", message: "Remote mount is down; job paused and requeued until it is back" })]));
    expect(events.some((event) => event.level === "error")).toBe(false);

    // Still held: the requeued job waits.
    expect(await worker.runOnce()).toBe(false);

    held = null;
    slow = false;
    expect(await worker.runOnce()).toBe(true);
    expect(await ctx.jobs.getJob(jobId)).toMatchObject({ status: "completed" });
  });

  it("cancels rather than requeues a job someone cancelled while the stack went down", async () => {
    let held: string | null = null;
    let started: (() => void) | null = null;
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner: AuditCommandRunner = {
      runFfmpeg: (_mode, _target, signal) => {
        started?.();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("read interrupted")), { once: true });
        });
      },
      async runCmp() {
        return { status: "pass", output: "" };
      }
    };
    const worker = new JobWorker(ctx.database.db, { workerId: "cancel-worker", pollIntervalMs: 1, heartbeatIntervalMs: 20, logger: silentLogger, auditRunner: runner, stackHold: async () => held });
    const jobId = await ctx.jobs.startAudit({ mode: "fast", linkIds: [await insertLocalLink("Cancelled")] });
    const run = worker.runOnce();
    await readStarted;
    await ctx.jobs.cancel(jobId);
    held = "Remote mount is down";
    await expect(run).resolves.toBe(true);
    expect(await ctx.jobs.getJob(jobId)).toMatchObject({ status: "cancelled" });
  });
});

describe("stack hold", () => {
  const stacks = () => [fakeStack("nas", { gate: true, srtlDepends: true, label: "NAS", downAll: false }), fakeStack("remote", { gate: true, srtlDepends: true, label: "Remote mount" }), fakeStack("media")];

  it("names the first stack SRTL depends on that is not up, and ignores the others", async () => {
    const helper = new FakeStackHelper(stacks());
    expect(holdReasonFromStatus(await helper.status())).toBeNull();
    helper.setState("media", "down");
    expect(holdReasonFromStatus(await helper.status())).toBeNull();
    helper.setState("remote", "down");
    expect(holdReasonFromStatus(await helper.status())).toBe("Remote mount is down");
    helper.setState("remote", "partial");
    expect(holdReasonFromStatus(await helper.status())).toBe("Remote mount is partly down");
  });

  it("holds while the helper restarts or updates a depended stack or stops everything, not while it starts one", async () => {
    const helper = new FakeStackHelper(stacks());
    await helper.act("restart", "remote");
    expect(holdReasonFromStatus(await helper.status())).toBe("Restart of Remote mount in progress");
    helper.finish();
    await helper.act("update", "media");
    expect(holdReasonFromStatus(await helper.status())).toBeNull();
    helper.finish();
    await helper.orderedStop();
    expect(holdReasonFromStatus(await helper.status())).toBe("Ordered stop in progress");
    helper.finish();
    await helper.act("start", "remote");
    expect(holdReasonFromStatus(await helper.status())).toBeNull();
  });

  it("keeps SRTL's own record until it is cleared or runs out", async () => {
    const db = ctx.database.db;
    await setStackHold(db, { action: "restart", stack: "remote", label: "Remote mount" });
    expect(await readStackHold(db)).toMatchObject({ action: "restart", stack: "remote" });
    expect(await evaluateStackHold(db, null)).toEqual({ held: true, reason: "Restart of Remote mount in progress" });
    expect(await readStackHold(db, Date.now() + stackHoldLifetimeMs + 1)).toBeNull();
    await clearStackHold(db);
    expect(await readStackHold(db)).toBeNull();
    // A record someone broke by hand holds for a minute instead of being ignored.
    await ctx.database.db.insert(schema.appSettings).values({ key: "stacks.hold", value: "{not json", updatedAt: new Date().toISOString() });
    expect(await readStackHold(db)).toMatchObject({ action: "unknown" });
  });

  it("holds when the installed helper is silent and not when it was never set up", async () => {
    const db = ctx.database.db;
    const helper = new FakeStackHelper(stacks());
    expect(await evaluateStackHold(db, null)).toEqual({ held: false, reason: null });
    expect(await evaluateStackHold(db, helper)).toEqual({ held: false, reason: null });
    helper.failWith = new StackHelperError("unreachable", "The stack helper did not answer");
    expect(await evaluateStackHold(db, helper)).toEqual({ held: true, reason: helperSilentReason });
    helper.failWith = new StackHelperError("not_configured", "The stack helper is not set up");
    expect(await evaluateStackHold(db, helper)).toEqual({ held: false, reason: null });
    // A helper that is there but refuses SRTL says nothing about the storage either.
    for (const code of ["unauthorized", "unavailable", "secret_unreadable", "socket_denied"]) {
      helper.failWith = new StackHelperError("not_configured", "The stack helper does not accept SRTL's secret", code);
      expect(await evaluateStackHold(db, helper), code).toEqual({ held: true, reason: helperRefusedReason });
      expect(await new StackHoldMonitor(db, helper).reason(), code).toBe(helperRefusedReason);
    }
  });

  it("asks the helper at most once per interval and reports each change once", async () => {
    let now = 1_000_000;
    const helper = new FakeStackHelper(stacks());
    const changes: Array<string | null> = [];
    const monitor = new StackHoldMonitor(ctx.database.db, helper, { statusTtlMs: 10_000, storedTtlMs: 1_000, now: () => now, onChange: (reason) => changes.push(reason) });

    expect(await monitor.reason()).toBeNull();
    helper.setState("nas", "down");
    expect(await monitor.reason()).toBeNull();
    expect(helper.calls.filter((call) => call.action === "status")).toHaveLength(1);

    now += 10_001;
    expect(await monitor.reason()).toBe("NAS is down");
    expect(await monitor.reason()).toBe("NAS is down");
    expect(helper.calls.filter((call) => call.action === "status")).toHaveLength(2);

    // SRTL's own record counts within a second, ahead of the helper's cached answer.
    helper.setState("nas", "up");
    await setStackHold(ctx.database.db, { action: "stop", stack: "remote", label: "Remote mount" }, now);
    now += 1_001;
    expect(await monitor.reason()).toBe("Stop of Remote mount in progress");

    await clearStackHold(ctx.database.db);
    monitor.invalidate();
    expect(await monitor.reason()).toBeNull();

    helper.failWith = new StackHelperError("unreachable", "The stack helper did not answer");
    monitor.invalidate();
    expect(await monitor.reason()).toBe(helperSilentReason);
    expect(changes).toEqual(["NAS is down", "Stop of Remote mount in progress", null, helperSilentReason]);
  });
});
