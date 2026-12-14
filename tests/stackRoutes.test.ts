import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import * as schema from "../src/server/db/schema";
import { listActionAudit } from "../src/server/lib/actionAudit";
import { StackHelperError } from "../src/server/lib/stackHelper";
import { readStackHold, setStackHold } from "../src/server/lib/stackHold";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";
import { readSetupToken } from "./authHelpers";
import { FakeStackHelper, fakeStack } from "./stackFakes";

const password = "fixture-password-123";

interface Harness {
  root: string;
  database: TestDatabaseHandle;
  app: AppContext;
  cookie: string;
  helper: FakeStackHelper;
}

let harness: Harness | null = null;

function stacks() {
  return [
    fakeStack("nas", { kind: "systemd", gate: true, srtlDepends: true, label: "NAS", downAll: false }),
    fakeStack("remote", { gate: true, srtlDepends: true, label: "Remote mount" }),
    fakeStack("media", { label: "Media server" }),
    fakeStack("srtl", { self: true, downAll: false, label: "SRTL" })
  ];
}

async function setup(options: { enabled?: boolean; helper?: FakeStackHelper | null; drainTimeoutMs?: number; activeStreams?: () => Promise<number | null> } = {}): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-stack-routes-"));
  for (const folder of ["links", "local", "remote"]) await fs.mkdir(path.join(root, folder), { recursive: true });
  const database = await createTestDatabase();
  const helper = options.helper === undefined ? new FakeStackHelper(stacks()) : options.helper;
  const app = await createApp(
    {
      rootDir: root,
      databaseUrl: database.databaseUrl,
      autoMigrate: true,
      paths: { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") },
      stacks: { enabled: options.enabled ?? true, socketPath: path.join(root, "helper.sock"), secretFile: null }
    },
    {
      stackHelper: helper,
      stackRouteTiming: { drainMinimumMs: 0, drainPollMs: 10, drainTimeoutMs: options.drainTimeoutMs ?? 2_000, watchPollMs: 10, activeStreams: options.activeStreams ?? (async () => 2) }
    }
  );
  app.app.log.level = "silent";
  await markOnboardingCompleteForExistingInstall(app.database.db);
  const created = await app.app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupToken: readSetupToken(app), username: "fixture", password, confirmPassword: password } });
  const cookie = String(created.headers["set-cookie"]).split(";")[0]!;
  harness = { root, database, app, cookie, helper: helper ?? new FakeStackHelper([]) };
  return harness;
}

afterEach(async () => {
  if (!harness) return;
  await harness.app.app.close();
  await harness.database.cleanup();
  await fs.rm(harness.root, { recursive: true, force: true });
  harness = null;
});

function call(h: Harness, method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) {
  return h.app.app.inject({ method, url, headers: { cookie: h.cookie }, ...(payload ? { payload } : {}) });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function insertRunningJob(h: Harness, type: "copy" | "scan" | "watch_sync", heartbeatAt = new Date().toISOString()): Promise<number> {
  const timestamp = new Date().toISOString();
  const [row] = await h.app.database.db
    .insert(schema.jobs)
    .values({ type, status: "running", createdAt: timestamp, startedAt: timestamp, lockedBy: "other-worker", lockedAt: timestamp, heartbeatAt, progress: "{}" })
    .returning({ id: schema.jobs.id });
  return row!.id;
}

describe("stack routes", () => {
  it("are not there with the feature off", async () => {
    const h = await setup({ enabled: false });
    expect((await call(h, "GET", "/api/stacks")).statusCode).toBe(404);
    expect((await call(h, "POST", "/api/stacks/media/restart", { password })).statusCode).toBe(404);
    expect(h.helper.calls).toEqual([]);
  });

  it("need a signed-in admin", async () => {
    const h = await setup();
    for (const [method, url] of [["GET", "/api/stacks"], ["GET", "/api/stacks/impact"], ["GET", "/api/stacks/stats"], ["GET", "/api/stacks/media/logs"], ["POST", "/api/stacks/media/restart"], ["POST", "/api/stacks/ordered-stop"], ["PUT", "/api/stacks/boot"]] as const) {
      expect((await h.app.app.inject({ method, url, payload: method === "GET" ? undefined : { password } })).statusCode, `${method} ${url}`).toBe(401);
    }
    expect(h.helper.changes()).toEqual([]);
  });

  it("report the stacks and that nothing is held", async () => {
    const h = await setup();
    const response = await call(h, "GET", "/api/stacks");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = response.json();
    expect(body).toMatchObject({ configured: true, problem: null, hold: { held: false, reason: null } });
    expect(body.status.stacks.map((stack: { name: string }) => stack.name)).toEqual(["nas", "remote", "media", "srtl"]);
  });

  it("show a hold while a stack SRTL depends on is down", async () => {
    const h = await setup();
    h.helper.setState("remote", "down");
    expect((await call(h, "GET", "/api/stacks")).json()).toMatchObject({ hold: { held: true, reason: "Remote mount is down" } });
  });

  it("say when the helper is not set up, and hold nothing", async () => {
    const h = await setup();
    h.helper.failWith = new StackHelperError("not_configured", "The stack helper is not set up on this server");
    expect((await call(h, "GET", "/api/stacks")).json()).toEqual({ configured: false, problem: "not_configured", message: "The stack helper is not set up on this server", status: null, hold: { held: false, reason: null }, mounts: [] });
  });

  it("say when the helper does not answer, and hold file work", async () => {
    const h = await setup();
    h.helper.failWith = new StackHelperError("unreachable", "The stack helper did not answer");
    expect((await call(h, "GET", "/api/stacks")).json()).toMatchObject({ configured: true, problem: "unreachable", status: null, hold: { held: true } });
    expect((await call(h, "POST", "/api/stacks/media/restart", { password })).statusCode).toBe(503);
  });

  it("refuse an action without the right password and record it", async () => {
    const h = await setup();
    const missing = await call(h, "POST", "/api/stacks/remote/stop", {});
    expect(missing.statusCode).toBe(400);
    const wrong = await call(h, "POST", "/api/stacks/remote/stop", { password: "not-the-password" });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ code: "wrong_password" });
    expect((await call(h, "PUT", "/api/stacks/boot", { password: "nope", autostart: false })).statusCode).toBe(401);
    expect((await call(h, "POST", "/api/stacks/ordered-stop", { password: "nope" })).statusCode).toBe(401);
    expect(h.helper.changes()).toEqual([]);
    expect(await readStackHold(h.app.database.db)).toBeNull();
    const events = await h.app.database.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.event, "reauthentication_failed"));
    expect(events).toHaveLength(3);
  });

  it("refuse unknown stacks, actions and extra fields before asking the helper", async () => {
    const h = await setup();
    expect((await call(h, "POST", "/api/stacks/elsewhere/restart", { password })).statusCode).toBe(404);
    expect((await call(h, "POST", "/api/stacks/media/remove", { password })).statusCode).toBe(400);
    expect((await call(h, "POST", "/api/stacks/..%2Fetc/restart", { password })).statusCode).toBe(400);
    expect((await call(h, "POST", "/api/stacks/media;rm/restart", { password })).statusCode).toBe(400);
    expect((await call(h, "POST", "/api/stacks/media/restart", { password, args: ["--volumes"] })).statusCode).toBe(400);
    expect((await call(h, "PUT", "/api/stacks/boot", { password })).statusCode).toBe(400);
    expect(h.helper.changes()).toEqual([]);
  });

  it("restart a stack SRTL does not depend on without pausing anything", async () => {
    const h = await setup();
    let holdDuringAct: unknown = "unset";
    h.helper.onAct = async () => {
      holdDuringAct = await readStackHold(h.app.database.db);
    };
    const response = await call(h, "POST", "/api/stacks/media/restart", { password });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ operation: { action: "restart", stack: "media", state: "running" } });
    expect(h.helper.changes()).toEqual([{ action: "restart", stack: "media" }]);
    expect(holdDuringAct).toBeNull();
    const audits = await listActionAudit(h.app.database.db);
    expect(audits.some((audit) => audit.action === "stack.action")).toBe(true);
  });

  it("pause file work before stopping a stack SRTL depends on and resume once it is done", async () => {
    const h = await setup();
    let holdDuringAct: unknown = null;
    h.helper.onAct = async () => {
      holdDuringAct = await readStackHold(h.app.database.db);
    };
    const response = await call(h, "POST", "/api/stacks/remote/stop", { password });
    expect(response.statusCode).toBe(200);
    expect(holdDuringAct).toMatchObject({ action: "stop", stack: "remote", label: "Remote mount" });
    // The hold stays while the helper works...
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await readStackHold(h.app.database.db)).toMatchObject({ action: "stop" });
    expect((await call(h, "GET", "/api/stacks")).json()).toMatchObject({ hold: { held: true, reason: "Stop of Remote mount in progress" } });
    // ...and goes once it is done.
    h.helper.finish();
    await waitFor(async () => (await readStackHold(h.app.database.db)) === null);
  });

  it("wait for running file work to pause before acting", async () => {
    const h = await setup();
    const jobId = await insertRunningJob(h, "copy");
    const request = call(h, "POST", "/api/stacks/remote/restart", { password });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.helper.changes()).toEqual([]);
    expect(await readStackHold(h.app.database.db)).toMatchObject({ action: "restart" });
    // The worker requeues the copy once it sees the hold.
    await h.app.database.db.update(schema.jobs).set({ status: "queued", lockedBy: null, heartbeatAt: null }).where(eq(schema.jobs.id, jobId));
    expect((await request).statusCode).toBe(200);
    expect(h.helper.changes()).toEqual([{ action: "restart", stack: "remote" }]);
  });

  it("change nothing when file work does not pause in time", async () => {
    const h = await setup({ drainTimeoutMs: 100 });
    await insertRunningJob(h, "scan");
    const response = await call(h, "POST", "/api/stacks/remote/update", { password });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "work_not_paused" });
    expect(h.helper.changes()).toEqual([]);
    expect(await readStackHold(h.app.database.db)).toBeNull();
  });

  it("do not wait for jobs whose worker stopped answering or that are not file work", async () => {
    const h = await setup({ drainTimeoutMs: 100 });
    await insertRunningJob(h, "copy", new Date(Date.now() - 5 * 60_000).toISOString());
    await insertRunningJob(h, "watch_sync");
    expect((await call(h, "POST", "/api/stacks/remote/restart", { password })).statusCode).toBe(200);
  });

  it("clear the hold when the helper refuses the action", async () => {
    const h = await setup();
    h.helper.onAct = () => {
      throw new StackHelperError("rejected", "The stack helper refused: busy", "busy");
    };
    const response = await call(h, "POST", "/api/stacks/remote/restart", { password });
    expect(response.statusCode).toBe(409);
    expect(await readStackHold(h.app.database.db)).toBeNull();
  });

  it("refuse a second action while one runs", async () => {
    const h = await setup();
    expect((await call(h, "POST", "/api/stacks/media/update", { password })).statusCode).toBe(200);
    const second = await call(h, "POST", "/api/stacks/media/restart", { password });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: "busy" });
    expect(h.helper.changes()).toEqual([{ action: "update", stack: "media" }]);
  });

  it("start a stack SRTL depends on without pausing", async () => {
    const h = await setup();
    h.helper.setState("remote", "down");
    let holdDuringAct: unknown = "unset";
    h.helper.onAct = async () => {
      holdDuringAct = await readStackHold(h.app.database.db);
    };
    expect((await call(h, "POST", "/api/stacks/remote/start", { password })).statusCode).toBe(200);
    expect(holdDuringAct).toBeNull();
  });

  it("pause file work for an ordered stop and not for an ordered start", async () => {
    const h = await setup();
    let holdDuringAct: unknown = "unset";
    h.helper.onAct = async () => {
      holdDuringAct = await readStackHold(h.app.database.db);
    };
    expect((await call(h, "POST", "/api/stacks/ordered-start", { password })).statusCode).toBe(200);
    expect(holdDuringAct).toBeNull();
    h.helper.finish();
    expect((await call(h, "POST", "/api/stacks/ordered-stop", { password })).statusCode).toBe(200);
    expect(holdDuringAct).toMatchObject({ action: "down-all", stack: null });
    h.helper.finish();
    await waitFor(async () => (await readStackHold(h.app.database.db)) === null);
    expect(h.helper.changes()).toEqual([{ action: "up-all" }, { action: "down-all" }]);
  });

  it("follow an operation's progress", async () => {
    const h = await setup();
    const started = (await call(h, "POST", "/api/stacks/media/restart", { password })).json();
    const page = await call(h, "GET", `/api/stacks/operations/${started.operation.id}?since=0`);
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({ state: "running", lines: [{ text: "working" }] });
    expect((await call(h, "GET", "/api/stacks/operations/not-an-id")).statusCode).toBe(400);
    expect((await call(h, "GET", `/api/stacks/operations/${"f".repeat(16)}`)).statusCode).toBe(404);
  });

  it("count what an action would interrupt", async () => {
    const h = await setup();
    await insertRunningJob(h, "copy");
    await insertRunningJob(h, "scan");
    await insertRunningJob(h, "watch_sync");
    const impact = (await call(h, "GET", "/api/stacks/impact")).json();
    expect(impact).toMatchObject({ runningCopies: 1, activeStreams: 2 });
    expect(impact.pausedJobs.map((job: { type: string }) => job.type).sort()).toEqual(["copy", "scan"]);
  });

  it("say when the media servers did not report streams", async () => {
    const h = await setup({ activeStreams: async () => { throw new Error("timeout"); } });
    expect((await call(h, "GET", "/api/stacks/impact")).json()).toMatchObject({ activeStreams: null });
  });

  it("change the boot settings with the password", async () => {
    const h = await setup();
    const response = await call(h, "PUT", "/api/stacks/boot", { password, autostart: false, holdNextBoot: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ boot: { autostart: false, holdNextBoot: true } });
    expect(h.helper.changes()).toEqual([{ action: "set-autostart", value: false }, { action: "hold-next-boot", value: true }]);
    const audits = await listActionAudit(h.app.database.db);
    expect(audits.some((audit) => audit.action === "stack.boot_settings")).toBe(true);
  });

  it("check for newer images without a password", async () => {
    const h = await setup();
    const response = await call(h, "POST", "/api/stacks/updates/check");
    expect(response.statusCode).toBe(200);
    expect(h.helper.changes()).toEqual([{ action: "check-updates" }]);
  });

  it("read a stack's logs without a password, a hold or an audit entry", async () => {
    const h = await setup();
    h.helper.stacks[2]!.containers = [
      { service: "server", name: "media-server-1", status: "running", health: null, exitCode: null, image: null, startedAt: null, newerImage: null, updateNote: null },
      { service: "helper", name: "media-helper-1", status: "running", health: null, exitCode: null, image: null, startedAt: null, newerImage: null, updateNote: null }
    ];
    const first = await call(h, "GET", "/api/stacks/media/logs");
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toMatchObject({ container: "media-server-1", containers: ["media-server-1", "media-helper-1"] });
    expect((await call(h, "GET", "/api/stacks/media/logs?container=media-helper-1&lines=2000")).json()).toMatchObject({ container: "media-helper-1" });
    expect(h.helper.calls.filter((item) => item.action === "logs")).toEqual([
      { action: "logs", stack: "media", container: null, lines: 200 },
      { action: "logs", stack: "media", container: "media-helper-1", lines: 2000 }
    ]);
    expect(h.helper.changes()).toEqual([]);
    expect(await readStackHold(h.app.database.db)).toBeNull();
    expect(await listActionAudit(h.app.database.db)).toEqual([]);
  });

  it("refuse log reads outside the limits before asking the helper, and pass on an unknown container", async () => {
    const h = await setup();
    for (const url of [
      "/api/stacks/media/logs?lines=0",
      "/api/stacks/media/logs?lines=2001",
      "/api/stacks/media/logs?lines=ten",
      "/api/stacks/media/logs?container=..%2Fx",
      "/api/stacks/media/logs?container=a%20b",
      "/api/stacks/media/logs?follow=1",
      "/api/stacks/Media/logs"
    ]) {
      expect((await call(h, "GET", url)).statusCode, url).toBe(400);
    }
    expect(h.helper.calls.filter((item) => item.action === "logs")).toEqual([]);
    h.helper.stacks[2]!.containers = [{ service: "server", name: "media-server-1", status: "running", health: null, exitCode: null, image: null, startedAt: null, newerImage: null, updateNote: null }];
    const unknown = await call(h, "GET", "/api/stacks/media/logs?container=srtl-api-1");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "unknown_container" });
    expect((await call(h, "GET", "/api/stacks/nope/logs")).statusCode).toBe(404);
  });

  it("report CPU and memory, and say when the helper does not answer", async () => {
    const h = await setup();
    const stats = await call(h, "GET", "/api/stacks/stats");
    expect(stats.statusCode).toBe(200);
    expect(stats.json()).toMatchObject({ docker: true, host: { memoryTotalBytes: 16 * 1024 ** 3 }, stacks: [{ name: "nas" }, { name: "remote" }, { name: "media" }, { name: "srtl" }] });
    h.helper.failWith = new StackHelperError("unreachable", "The stack helper is not running.");
    const down = await call(h, "GET", "/api/stacks/stats");
    expect(down.statusCode).toBe(503);
    expect(h.helper.changes()).toEqual([]);
  });

  it("clear a hold left behind once the helper is idle", async () => {
    const h = await setup();
    await setStackHold(h.app.database.db, { action: "restart", stack: "remote", label: "Remote mount" }, Date.now() - 60_000);
    expect((await call(h, "GET", "/api/stacks")).json()).toMatchObject({ hold: { held: false } });
    expect(await readStackHold(h.app.database.db)).toBeNull();
  });
});
