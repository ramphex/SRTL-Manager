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
import { FakeStackHelper, fakeDefinition, fakeStack } from "./stackFakes";
import { stackListChange } from "../src/server/routes/stackRoutes";
import type { StackDefinitionInput, StackListSettings, StacksState } from "../src/shared/stacks";

const packageVersion = (JSON.parse(await fs.readFile(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string }).version;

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

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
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
    for (const [method, url] of [["GET", "/api/stacks"], ["GET", "/api/stacks/impact"], ["GET", "/api/stacks/stats"], ["GET", "/api/stacks/media/logs"], ["POST", "/api/stacks/media/restart"], ["POST", "/api/stacks/ordered-stop"], ["PUT", "/api/stacks/boot"], ["GET", "/api/stacks/list"], ["PUT", "/api/stacks/list"], ["POST", "/api/stacks/helper-update"]] as const) {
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
    expect((await call(h, "GET", "/api/stacks")).json()).toEqual({ configured: false, problem: "not_configured", message: "The stack helper is not set up on this server", status: null, hold: { held: false, reason: null }, mounts: [], helper: null });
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

  it("share one count of wrong passwords with every other route that asks for it", async () => {
    const h = await setup();
    const wrong = "not-the-password";
    const attempts = [
      () => call(h, "POST", "/api/stacks/remote/stop", { password: wrong }),
      () => call(h, "PUT", "/api/stacks/boot", { password: wrong, autostart: false }),
      () => call(h, "POST", "/api/stacks/helper-update", { password: wrong }),
      () => call(h, "PUT", "/api/auth/user", { username: "fixture", currentPassword: wrong }),
      () => call(h, "POST", "/api/accounts/transfer-ownership", { targetId: 999, currentPassword: wrong })
    ];
    for (const attempt of attempts) expect((await attempt()).statusCode).toBe(401);
    // Locked on every one of them now, even with the right password.
    for (const attempt of attempts) {
      const locked = await attempt();
      expect(locked.statusCode).toBe(429);
      expect(locked.json()).toMatchObject({ code: "password_prompt_locked" });
      expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect((await call(h, "POST", "/api/stacks/media/restart", { password })).statusCode).toBe(429);
    expect(h.helper.changes()).toEqual([]);
    const events = (await h.app.database.db.select().from(schema.securityEvents)).map((event) => event.event);
    expect(events.filter((event) => event === "reauthentication_failed")).toHaveLength(5);
    expect(events.filter((event) => event === "reauthentication_locked")).toHaveLength(1);

    // Only the prompt is locked: the owner is still signed in here, and a new sign-in has a fresh one.
    expect((await call(h, "GET", "/api/stacks")).statusCode).toBe(200);
    const login = await h.app.app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "fixture", password } });
    expect(login.statusCode).toBe(200);
    const fresh = { ...h, cookie: String(login.headers["set-cookie"]).split(";")[0]! };
    expect((await call(fresh, "POST", "/api/stacks/media/restart", { password })).statusCode).toBeLessThan(300);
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

describe("the stack list in Settings", () => {
  const inputs = (h: Harness): StackDefinitionInput[] =>
    h.helper.stacks.map(fakeDefinition).map(({ kind: _kind, target: _target, project: _project, ...input }) => input);

  it("reads the saved list and what can be added, without a password or an audit entry", async () => {
    const h = await setup();
    const response = await call(h, "GET", "/api/stacks/list");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = response.json() as StackListSettings;
    expect(body).toMatchObject({ configured: true, problem: null, helper: { upToDate: true, version: "2.1.0", protocol: 2 } });
    expect(body.list!.stacks.map((stack) => stack.name)).toEqual(["nas", "remote", "media", "srtl"]);
    expect(body.candidates!.candidates.filter((candidate) => !candidate.usedBy).map((candidate) => candidate.id)).toEqual(["compose:6e65770000000000", "systemd:mnt-backup.mount"]);
    expect(h.helper.changes()).toEqual([]);
    expect(await listActionAudit(h.app.database.db)).toEqual([]);
  });

  it("saves the list with the password, passes only names, flags and picked IDs, and records what changed", async () => {
    const h = await setup();
    const { list } = (await call(h, "GET", "/api/stacks/list")).json() as StackListSettings;
    const stacks = inputs(h);
    // Remove media, add a new project, move srtl first, give nas a mount check and a URL.
    const next: StackDefinitionInput[] = [
      stacks[3]!,
      { ...stacks[0]!, url: "http://127.0.0.1:8080/health", mounts: [{ path: "/mnt/library", fstype: "^nfs4?$", mountpoint: true, notEmpty: true }] },
      stacks[1]!,
      { name: "new", label: "New", source: "compose:6e65770000000000", self: false, gate: false, srtlDepends: false, downAll: true, health: "running", url: null, mounts: [] }
    ];
    const wrong = await call(h, "PUT", "/api/stacks/list", { password: "not-it", revision: list!.revision, stacks: next });
    expect(wrong.statusCode).toBe(401);
    expect(h.helper.changes()).toEqual([]);
    const response = await call(h, "PUT", "/api/stacks/list", { password, revision: list!.revision, stacks: next });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().list.stacks.map((stack: { name: string; target: string }) => [stack.name, stack.target])).toEqual([
      ["srtl", "/srv/stacks/srtl"],
      ["nas", "nas.mount"],
      ["remote", "/srv/stacks/remote"],
      ["new", "/srv/stacks/new"]
    ]);
    const saves = h.helper.changes();
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ action: "save-stacks", revision: list!.revision });
    expect(JSON.stringify(saves[0]!.stacks)).not.toMatch(/"(dir|unit|target|kind|project)"/);
    const audits = await listActionAudit(h.app.database.db);
    const saved = audits.find((audit) => audit.action === "stack.list_saved");
    expect(saved?.summary).toBe("Saved the stack list: added new; removed media; changed nas; changed the order");
  });

  it("refuses a list that names a path, a command or something the helper did not offer", async () => {
    const h = await setup();
    const { list } = (await call(h, "GET", "/api/stacks/list")).json() as StackListSettings;
    const stacks = inputs(h);
    const bad: Array<Record<string, unknown>> = [
      { ...stacks[2]!, dir: "/etc" },
      { ...stacks[2]!, source: "compose:/etc" },
      { ...stacks[2]!, source: "systemd:sshd" },
      { ...stacks[2]!, name: "Media Server" },
      { ...stacks[2]!, url: "file:///etc/passwd" },
      { ...stacks[2]!, mounts: [{ path: "relative", fstype: null, mountpoint: false, notEmpty: false }] },
      { ...stacks[2]!, health: "whatever" }
    ];
    for (const item of bad) {
      const response = await call(h, "PUT", "/api/stacks/list", { password, revision: list!.revision, stacks: [stacks[3]!, item] });
      expect(response.statusCode, JSON.stringify(item)).toBe(400);
    }
    expect(h.helper.changes()).toEqual([]);
    // Well-formed, but not on the host: the helper refuses it.
    const unknown = await call(h, "PUT", "/api/stacks/list", { password, revision: list!.revision, stacks: [stacks[3]!, { ...stacks[2]!, source: "systemd:sshd.service" }] });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ code: "unknown_source" });
  });

  it("refuses a malformed URL check or port, and text a terminal would act on, before the helper is asked", async () => {
    const h = await setup();
    const { list } = (await call(h, "GET", "/api/stacks/list")).json() as StackListSettings;
    const stacks = inputs(h);
    for (const item of [
      { ...stacks[2]!, url: "http://127.0.0.1:99999/" },
      { ...stacks[2]!, url: "http://127.0.0.1:80a/health" },
      { ...stacks[2]!, url: "http://[::1/health" },
      { ...stacks[2]!, label: "a\u001b[2Jb" },
      { ...stacks[2]!, mounts: [{ path: "/mnt/\u001b[2J", fstype: null, mountpoint: false, notEmpty: false }] },
    ]) {
      const response = await call(h, "PUT", "/api/stacks/list", { password, revision: list!.revision, stacks: [stacks[3]!, item] });
      expect(response.statusCode, JSON.stringify(item)).toBe(400);
    }
    expect(h.helper.changes()).toEqual([]);
  });

  it("passes on why the helper refuses a folder or an update", async () => {
    const h = await setup();
    for (const code of ["unsafe_folder", "compose_mismatch"]) {
      h.helper.onAct = () => { throw new StackHelperError("rejected", "/srv/stacks/media can be written by group users.", code); };
      const response = await call(h, "POST", "/api/stacks/media/update", { password });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code, error: "/srv/stacks/media can be written by group users." });
    }
  });

  it("gives the command that takes the full secret away from the worker, once the helper is up to date", async () => {
    const h = await setup();
    const command = async () => ((await call(h, "GET", "/api/stacks")).json() as StacksState).helper!.secretCommand;
    expect(await command()).toBeNull();
    h.helper.workerSecret = "full";
    expect(await command()).toBe("sudo srtl-stack-helper setup");
    h.helper.helperVersion = "2.0.0";
    expect(await command()).toBeNull();
    h.helper.helperVersion = "2.1.0";
    h.helper.workerSecret = "status";
    expect(await command()).toBeNull();
  });

  it("holds file work, and says why, when the helper refuses SRTL's secret", async () => {
    const h = await setup();
    h.helper.failWith = new StackHelperError("not_configured", "The stack helper does not accept SRTL's secret.", "unauthorized");
    expect((await call(h, "GET", "/api/stacks")).json()).toMatchObject({ configured: false, message: "The stack helper does not accept SRTL's secret.", hold: { held: true } });
  });

  it("refuses a save made from an older read", async () => {
    const h = await setup();
    const response = await call(h, "PUT", "/api/stacks/list", { password, revision: "00000000000000ff", stacks: inputs(h) });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "conflict" });
  });

  it("asks for a helper update instead of the list when the helper is too old, and refuses to save", async () => {
    const h = await setup();
    h.helper.helperVersion = "1.2.0";
    h.helper.protocol = 1;
    const body = (await call(h, "GET", "/api/stacks/list")).json() as StackListSettings;
    expect(body).toMatchObject({ configured: true, list: null, candidates: null, helper: { upToDate: false, version: "1.2.0", requiredVersion: "2.1.0" } });
    // A 1.x helper cannot update itself: the installer of this release, run again, does it.
    expect(body.helper!.canUpdate).toBe(false);
    expect(body.helper!.updateCommand).toBe(`curl -fsSL https://github.com/ramphex/SRTL-Manager/releases/download/v${packageVersion}/install-stack-helper.sh | sudo sh`);
    expect(h.helper.calls.map((item) => item.action)).toEqual(["status"]);
    // The Stacks page keeps working and says the same.
    const stacksPage = (await call(h, "GET", "/api/stacks")).json();
    expect(stacksPage).toMatchObject({ helper: { upToDate: false }, status: { stacks: [{ name: "nas" }, { name: "remote" }, { name: "media" }, { name: "srtl" }] } });
    const save = await call(h, "PUT", "/api/stacks/list", { password, revision: "0000000000000001", stacks: inputs(h) });
    expect(save.statusCode).toBe(409);
    expect(save.json()).toMatchObject({ code: "helper_outdated" });
    expect(h.helper.changes()).toEqual([]);
  });

  it("updates a helper that is behind to the helper of this release, with the password and an audit entry", async () => {
    const h = await setup();
    h.helper.helperVersion = "1.9.0";
    const body = (await call(h, "GET", "/api/stacks/list")).json() as StackListSettings;
    expect(body.helper).toMatchObject({ upToDate: false, canUpdate: true, updateCommand: `sudo srtl-stack-helper self-update ${packageVersion}` });
    const wrong = await call(h, "POST", "/api/stacks/helper-update", { password: "not-it" });
    expect(wrong.statusCode).toBe(401);
    expect(h.helper.changes()).toEqual([]);
    // Only the password goes in; anything else is refused before the helper is asked.
    const extra = await call(h, "POST", "/api/stacks/helper-update", { password, url: "https://example.invalid/helper" });
    expect(extra.statusCode).toBe(400);
    expect(h.helper.changes()).toEqual([]);
    const response = await call(h, "POST", "/api/stacks/helper-update", { password });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ result: { from: "1.9.0", to: "9.0.0", updated: true, restarting: true } });
    // SRTL names its own version, nothing else.
    expect(h.helper.changes()).toEqual([{ action: "helper-update", version: packageVersion }]);
    const audits = await listActionAudit(h.app.database.db);
    expect(audits.find((audit) => audit.action === "stack.helper_updated")?.summary).toBe("Updated the stack helper from 1.9.0 to 9.0.0");
    // Up to date now: nothing more to do.
    const again = await call(h, "POST", "/api/stacks/helper-update", { password });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "up_to_date" });
  });

  it("refuses the update for a helper that cannot update itself, and passes on what the helper says", async () => {
    const h = await setup();
    h.helper.helperVersion = "1.2.0";
    h.helper.protocol = 1;
    const old = await call(h, "POST", "/api/stacks/helper-update", { password });
    expect(old.statusCode).toBe(409);
    expect(old.json()).toMatchObject({ code: "helper_outdated" });
    expect(h.helper.changes()).toEqual([]);
    h.helper.protocol = 2;
    // A restart would requeue running file work: the update waits for it.
    const job = await insertRunningJob(h, "scan");
    const running = await call(h, "POST", "/api/stacks/helper-update", { password });
    expect(running.statusCode).toBe(409);
    expect(running.json()).toMatchObject({ code: "file_work_running" });
    expect(h.helper.changes()).toEqual([]);
    await h.app.database.db.update(schema.jobs).set({ status: "completed" }).where(eq(schema.jobs.id, job));
    h.helper.releaseHelperVersion = null;
    const missing = await call(h, "POST", "/api/stacks/helper-update", { password });
    expect(missing.statusCode).toBe(502);
    expect(missing.json()).toMatchObject({ code: "not_published" });
  });

  it("says when the helper is not set up or not answering", async () => {
    const h = await setup();
    h.helper.failWith = new StackHelperError("not_configured", "The stack helper's socket is not there.");
    expect((await call(h, "GET", "/api/stacks/list")).json()).toMatchObject({ configured: false, problem: "not_configured", list: null });
    h.helper.failWith = new StackHelperError("unreachable", "The stack helper is not running.");
    expect((await call(h, "GET", "/api/stacks/list")).json()).toMatchObject({ configured: true, problem: "unreachable", message: "The stack helper is not running.", list: null });
  });

  it("describes a save for the audit", () => {
    const before = [fakeStack("a"), fakeStack("b"), fakeStack("c")].map(fakeDefinition);
    expect(stackListChange(before, before).summary).toBe("Saved the stack list unchanged");
    expect(stackListChange(before, [before[1]!, before[0]!, before[2]!])).toMatchObject({ reordered: true, added: [], removed: [], changed: [] });
    expect(stackListChange(before, [before[0]!, { ...before[1]!, label: "B2" }])).toMatchObject({ removed: ["c"], changed: ["b"], reordered: false });
  });
});
