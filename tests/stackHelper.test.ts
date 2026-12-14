import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SocketStackHelper, StackHelperError } from "../src/server/lib/stackHelper";
import { holdReasonFromStatus } from "../src/server/lib/stackHold";
import type { StackDefinition, StackDefinitionInput, StackOperationPage } from "../src/shared/stacks";

const run = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");
const helperPath = path.join(repoRoot, "host", "stack-helper", "srtl-stack-helper");
const fakeDocker = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-docker");
const fakeSystemctl = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-systemctl");
const fakeJournalctl = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-journalctl");
const secret = "a-test-secret-that-is-long-enough-0123456789";

function pythonVersion(): [number, number] | null {
  const result = spawnSync("python3", ["-c", "import sys; print(sys.version_info[0], sys.version_info[1])"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const [major, minor] = result.stdout.trim().split(" ").map(Number);
  return [major ?? 0, minor ?? 0];
}
const python = pythonVersion();
const hasPython = python !== null && (python[0] > 3 || (python[0] === 3 && python[1] >= 11));

interface Container {
  id: string;
  service: string;
  name: string;
  status: string;
  health?: string;
  exitCode?: number;
  restartPolicy?: string;
  image?: string;
  imageId?: string;
  logs?: string[];
  logFlood?: number;
  cpu?: string;
  mem?: string;
}
interface FakeState {
  daemon: boolean;
  journal?: Record<string, string[]>;
  unitUsage?: Record<string, { cpu?: number; memory?: number; max?: number | string }>;
  stacks: Record<string, { services: string[]; containers: Container[]; delay?: number; fail?: string }>;
  units: Record<string, string>;
  repoDigests?: Record<string, string[]>;
}

interface Harness {
  root: string;
  configPath: string;
  statePath: string;
  callsPath: string;
  socketPath: string;
  dirs: { remote: string; media: string; srtl: string; other: string; outside: string };
  env: NodeJS.ProcessEnv;
  output: string;
  helper: ChildProcess | null;
  client: SocketStackHelper;
}

function container(dir: string, service: string, extra: Partial<Container> = {}): Container {
  const stack = path.basename(dir);
  return { id: `${stack}-${service}`, service, name: `${stack}-${service}-1`, status: "running", image: `example/${service}:1`, imageId: `sha256:${stack}${service}`, ...extra };
}

interface HarnessOptions {
  /** Lines added to [helper]. */
  helperConfig?: (root: string) => string;
  /** More Compose projects and units on the fake host, for discovery. */
  discovery?: boolean;
}

function composeSource(directory: string): string {
  return `compose:${createHash("sha256").update(directory).digest("hex").slice(0, 16)}`;
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  // Unix socket paths are short on macOS, so the folder lives directly under /tmp.
  // Resolved, because on macOS /tmp is a link and a process's working folder is reported without it.
  const root = await fs.realpath(await fs.mkdtemp("/tmp/srtl-sh-"));
  const dirs = { remote: path.join(root, "stacks", "remote"), media: path.join(root, "stacks", "media"), srtl: path.join(root, "stacks", "srtl"), other: path.join(root, "stacks", "other"), outside: path.join(root, "elsewhere", "outside") };
  for (const dir of Object.values(dirs)) await fs.mkdir(dir, { recursive: true });
  const mountPath = path.join(root, "mnt", "remote");
  await fs.mkdir(mountPath, { recursive: true });
  await fs.writeFile(path.join(mountPath, "a-title"), "x");
  await fs.writeFile(path.join(root, "mountinfo"), `30 1 0:30 / ${mountPath} rw,relatime - fuse.example remote rw\n`);
  await fs.writeFile(path.join(root, "secret"), `${secret}\n`, { mode: 0o640 });
  // 16 GiB of memory with 6 GiB available, and 4 GiB of swap with 1 GiB used.
  await fs.writeFile(path.join(root, "meminfo"), "MemTotal:       16777216 kB\nMemFree:          524288 kB\nMemAvailable:    6291456 kB\nSwapTotal:       4194304 kB\nSwapFree:        3145728 kB\n");
  const socketPath = path.join(root, "run", "helper.sock");
  const config = `
[helper]
socket = "${socketPath}"
secret_file = "${path.join(root, "secret")}"
state_dir = "${path.join(root, "state")}"
docker = "${fakeDocker}"
systemctl = "${fakeSystemctl}"
journalctl = "${fakeJournalctl}"
mountinfo = "${path.join(root, "mountinfo")}"
meminfo = "${path.join(root, "meminfo")}"
step_limit = 4
poll = 0.1
retry_start = 0.5
io_timeout = 5
stop_timeout = 10
update_check_hours = 0
${options.helperConfig?.(root) ?? ""}

[[stack]]
name = "nas"
label = "NAS mount"
kind = "systemd"
unit = "test-nas.mount"
gate = true
srtl_depends = true
down_all = false

[[stack]]
name = "remote"
label = "Remote mount"
dir = "${dirs.remote}"
gate = true
srtl_depends = true
health = "running"
[[stack.mounts]]
path = "${mountPath}"
fstype = "^fuse\\\\."
not_empty = true

[[stack]]
name = "media"
label = "Media server"
dir = "${dirs.media}"

[[stack]]
name = "srtl"
label = "SRTL Manager"
dir = "${dirs.srtl}"
self = true
`;
  const configPath = path.join(root, "config.toml");
  await fs.writeFile(configPath, config);
  const state: FakeState = {
    daemon: true,
    units: { "test-nas.mount": "active" },
    stacks: {
      [dirs.remote]: { services: ["mount"], containers: [container(dirs.remote, "mount")] },
      [dirs.media]: { services: ["server"], containers: [container(dirs.media, "server", { health: "healthy" })] },
      [dirs.srtl]: {
        services: ["postgres", "migrate", "api", "worker"],
        containers: [
          container(dirs.srtl, "postgres", { health: "healthy" }),
          container(dirs.srtl, "migrate", { status: "exited", exitCode: 0, restartPolicy: "no" }),
          container(dirs.srtl, "api", { health: "healthy" }),
          container(dirs.srtl, "worker")
        ]
      }
    }
  };
  if (options.discovery) {
    state.stacks[dirs.other] = { services: ["app"], containers: [container(dirs.other, "app", { status: "exited", exitCode: 0 })] };
    state.stacks[dirs.outside] = { services: ["app"], containers: [container(dirs.outside, "app")] };
    Object.assign(state.units, {
      "-.mount": "active",
      "boot.mount": "active",
      "run-user-1000.mount": "active",
      "var-lib-docker.mount": "active",
      "mnt-backup.automount": "active",
      "mnt-archive\\x2dold.mount": "inactive",
      "sshd.service": "active",
      "media-server.service": "active"
    });
  }
  const statePath = path.join(root, "docker-state.json");
  await fs.writeFile(statePath, JSON.stringify(state));
  const callsPath = path.join(root, "calls.jsonl");
  const env = { ...process.env, FAKE_DOCKER_STATE: statePath, FAKE_DOCKER_CALLS: callsPath, PYTHONDONTWRITEBYTECODE: "1" };
  const client = new SocketStackHelper({ socketPath, secretFile: path.join(root, "secret") }, 15_000);
  return { root, configPath, statePath, callsPath, socketPath, dirs, env, helper: null, client, output: "" };
}

async function startHelper(harness: Harness): Promise<void> {
  const child = spawn("python3", [helperPath, "--config", harness.configPath, "serve"], { env: harness.env, stdio: ["ignore", "pipe", "pipe"] });
  harness.output = "";
  child.stdout?.on("data", (chunk: Buffer) => { harness.output += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { harness.output += chunk.toString(); });
  harness.helper = child;
  const deadline = Date.now() + 10_000;
  while (!harness.output.includes("listening on")) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`helper did not start: ${harness.output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function stopHelper(harness: Harness): Promise<void> {
  const child = harness.helper;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
}

async function readState(harness: Harness): Promise<FakeState> {
  return JSON.parse(await fs.readFile(harness.statePath, "utf8")) as FakeState;
}

async function writeState(harness: Harness, change: (state: FakeState) => void): Promise<void> {
  const state = await readState(harness);
  change(state);
  await fs.writeFile(harness.statePath, JSON.stringify(state));
}

async function calls(harness: Harness): Promise<Array<{ args: string[]; cwd: string }>> {
  const text = await fs.readFile(harness.callsPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; cwd: string });
}

/** Calls that change something, as opposed to the reads every status makes. */
async function changingCalls(harness: Harness): Promise<string[]> {
  const reads = new Set(["info", "ps", "inspect", "image", "is-active", "list-units", "show", "config", "logs", "stats", "journalctl"]);
  return (await calls(harness))
    .filter((call) => {
      const args = call.args[0] === "compose" ? call.args.filter((arg) => arg !== "--progress" && arg !== "plain").slice(1) : call.args[0] === "systemctl" ? call.args.slice(1) : call.args;
      return !reads.has(args[0] ?? "");
    })
    .map((call) => `${call.args.join(" ")} @${path.basename(call.cwd)}`);
}

async function rawRequest(socketPath: string, payload: string): Promise<{ ok: boolean; error?: string; message?: string; result?: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let text = "";
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk) => {
      text += chunk.toString();
      if (text.includes("\n")) {
        socket.destroy();
        resolve(JSON.parse(text.slice(0, text.indexOf("\n"))));
      }
    });
    socket.on("error", reject);
  });
}

function request(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ v: 1, secret, ...fields })}\n`;
}

function asInput(stack: StackDefinition): StackDefinitionInput {
  const { kind: _kind, target: _target, project: _project, ...input } = stack;
  return input;
}

async function waitForOperation(harness: Harness, id: string): Promise<StackOperationPage> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const page = await harness.client.operation(id, 0);
    if (page.state !== "running") return page;
    if (Date.now() > deadline) throw new Error(`operation ${id} never finished: ${page.lines.map((line) => line.text).join("\n")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.skipIf(!hasPython)("srtl-stack-helper over its socket", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await makeHarness();
    await startHelper(harness);
  }, 30_000);

  afterAll(async () => {
    await stopHelper(harness);
    await fs.rm(harness.root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await fs.rm(harness.callsPath, { force: true });
  });

  it("reports every stack, its containers, and which ones SRTL depends on", async () => {
    const status = await harness.client.status();
    expect(status.stacks.map((stack) => [stack.name, stack.state, stack.srtlDepends, stack.self])).toEqual([
      ["nas", "up", true, false],
      ["remote", "up", true, false],
      ["media", "up", false, false],
      ["srtl", "up", false, true]
    ]);
    const srtl = status.stacks.find((stack) => stack.name === "srtl")!;
    expect(srtl.containers.map((item) => [item.service, item.status, item.health])).toEqual([
      ["api", "running", "healthy"],
      ["migrate", "exited", null],
      ["postgres", "running", "healthy"],
      ["worker", "running", null]
    ]);
    expect(status.boot).toEqual({ autostart: true, holdNextBoot: false });
    expect(status.operation).toBeNull();
    expect(holdReasonFromStatus(status)).toBeNull();
  });

  it("refuses a wrong or missing secret before reading anything else, and runs nothing", async () => {
    const wrong = path.join(harness.root, "wrong-secret");
    await fs.writeFile(wrong, "x".repeat(40), { mode: 0o640 });
    const outsider = new SocketStackHelper({ socketPath: harness.socketPath, secretFile: wrong });
    await expect(outsider.act("restart", "media")).rejects.toMatchObject({ problem: "not_configured", code: "unauthorized" });
    expect(await rawRequest(harness.socketPath, `${JSON.stringify({ v: 1, action: "restart", stack: "media" })}\n`)).toMatchObject({ ok: false, error: "unauthorized" });
    // Without the secret, even a nonsense action gets the same answer, so it learns nothing.
    expect(await rawRequest(harness.socketPath, `${JSON.stringify({ v: 1, secret: "nope", action: "rm -rf" })}\n`)).toMatchObject({ ok: false, error: "unauthorized" });
    expect(await calls(harness)).toEqual([]);
  });

  it("refuses unknown stacks, injected names and arguments, and anything off the fixed list", async () => {
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ action: "restart", stack: "nope" }, "unknown_stack"],
      [{ action: "restart", stack: "media; rm -rf /" }, "bad_request"],
      [{ action: "restart", stack: "../srtl" }, "bad_request"],
      [{ action: "restart", stack: "media --volumes" }, "bad_request"],
      [{ action: "restart", stack: "MEDIA" }, "bad_request"],
      [{ action: "restart", stack: ["media"] }, "bad_request"],
      [{ action: "restart", stack: "media", args: ["--volumes"] }, "bad_request"],
      [{ action: "restart", stack: "media", dir: "/etc" }, "bad_request"],
      [{ action: "restart", stack: "media", value: true }, "bad_request"],
      [{ action: "down", stack: "media" }, "bad_request"],
      [{ action: "exec", stack: "media" }, "bad_request"],
      [{ action: "status", stack: "media" }, "bad_request"],
      [{ action: "up-all", stack: "media" }, "bad_request"],
      [{ action: "set-autostart", value: "off" }, "bad_request"],
      [{ action: "operation", operation: "../../etc/passwd" }, "bad_request"],
      [{ action: "stop", stack: "srtl" }, "not_allowed"],
      [{ action: "update", stack: "nas" }, "not_allowed"],
      [{ action: "restart", stack: "media", v: 3 }, "bad_request"]
    ];
    for (const [fields, code] of refusals) {
      const answer = await rawRequest(harness.socketPath, request(fields));
      expect(answer, JSON.stringify(fields)).toMatchObject({ ok: false, error: code });
    }
    expect(await rawRequest(harness.socketPath, "this is not json\n")).toMatchObject({ ok: false, error: "bad_request" });
    expect(await rawRequest(harness.socketPath, `${JSON.stringify({ v: 1, secret, action: "status", pad: "x".repeat(20_000) })}\n`)).toMatchObject({ ok: false, error: "bad_request" });
    expect(await changingCalls(harness)).toEqual([]);
  });

  it("restarts one stack with fixed arguments in its own folder, and reports progress", async () => {
    const operation = await harness.client.act("restart", "media");
    expect(operation).toMatchObject({ action: "restart", stack: "media", state: "running" });
    const page = await waitForOperation(harness, operation.id!);
    expect(page.state).toBe("succeeded");
    expect(page.lines.map((line) => line.text)).toContain("Media server: restarting");
    expect(await changingCalls(harness)).toEqual(["compose --progress plain restart -t 10 @media"]);
  });

  it("runs one action at a time", async () => {
    await writeState(harness, (state) => { state.stacks[harness.dirs.media]!.delay = 1; });
    try {
      const first = await harness.client.act("restart", "media");
      await expect(harness.client.act("restart", "remote")).rejects.toMatchObject({ code: "busy" });
      const status = await harness.client.status();
      expect(status.operation).toMatchObject({ action: "restart", stack: "media", state: "running" });
      await waitForOperation(harness, first.id!);
    } finally {
      await writeState(harness, (state) => { delete state.stacks[harness.dirs.media]!.delay; });
    }
  });

  it("updates a stack: pull, then up -d, then reports health", async () => {
    const page = await waitForOperation(harness, (await harness.client.act("update", "media")).id!);
    expect(page.state).toBe("succeeded");
    expect(await changingCalls(harness)).toEqual(["compose --progress plain pull @media", "compose --progress plain up -d --pull never @media"]);
    expect(page.lines.map((line) => line.text)).toContain("  server: healthy");
  });

  it("does not restart anything when the pull fails", async () => {
    await writeState(harness, (state) => { state.stacks[harness.dirs.media]!.fail = "pull"; });
    try {
      const page = await waitForOperation(harness, (await harness.client.act("update", "media")).id!);
      expect(page.state).toBe("failed");
      expect(await changingCalls(harness)).toEqual(["compose --progress plain pull @media"]);
    } finally {
      await writeState(harness, (state) => { delete state.stacks[harness.dirs.media]!.fail; });
    }
  });

  it("stops everything in reverse order, leaving SRTL and stacks marked to stay", async () => {
    const page = await waitForOperation(harness, (await harness.client.orderedStop()).id!);
    expect(page.state).toBe("succeeded");
    expect(await changingCalls(harness)).toEqual(["compose --progress plain stop -t 10 @media", "compose --progress plain stop -t 10 @remote"]);
    const status = await harness.client.status();
    expect(Object.fromEntries(status.stacks.map((stack) => [stack.name, stack.state]))).toEqual({ nas: "up", remote: "down", media: "down", srtl: "up" });
    // SRTL reads this as: hold file work, the remote mount is down.
    expect(holdReasonFromStatus(status)).toBe("Remote mount is down");
  });

  it("starts everything in order: each gate first, then the rest together", async () => {
    await fs.rm(harness.callsPath, { force: true });
    await writeState(harness, (state) => { state.units["test-nas.mount"] = "inactive"; });
    const page = await waitForOperation(harness, (await harness.client.orderedStart()).id!);
    expect(page.state, page.lines.map((line) => line.text).join("\n")).toBe("succeeded");
    expect(await changingCalls(harness)).toEqual(["systemctl start --no-block test-nas.mount @" + path.basename(process.cwd()), "compose --progress plain start @remote", "compose --progress plain start @media"]);
    expect((await harness.client.status()).stacks.every((stack) => stack.state === "up")).toBe(true);
  });

  it("leaves later stacks down when a gate never comes up", async () => {
    await writeState(harness, (state) => {
      state.stacks[harness.dirs.remote]!.containers[0]!.status = "exited";
      state.stacks[harness.dirs.remote]!.fail = "start";
      state.stacks[harness.dirs.media]!.containers[0]!.status = "exited";
    });
    try {
      const page = await waitForOperation(harness, (await harness.client.orderedStart()).id!);
      expect(page.state).toBe("failed");
      expect(page.lines.map((line) => line.text)).toContain("stopped at Remote mount. Left down: Media server");
      expect((await changingCalls(harness)).filter((call) => call.endsWith("@media"))).toEqual([]);
    } finally {
      await writeState(harness, (state) => {
        delete state.stacks[harness.dirs.remote]!.fail;
        state.stacks[harness.dirs.remote]!.containers[0]!.status = "running";
        state.stacks[harness.dirs.media]!.containers[0]!.status = "running";
      });
    }
  });

  it("starts SRTL first, depending on nothing, even when a gate never comes up", async () => {
    await fs.rm(harness.callsPath, { force: true });
    await writeState(harness, (state) => {
      for (const item of state.stacks[harness.dirs.srtl]!.containers) if (item.service !== "migrate") item.status = "exited";
      state.stacks[harness.dirs.remote]!.containers[0]!.status = "exited";
      state.stacks[harness.dirs.remote]!.fail = "start";
      state.stacks[harness.dirs.media]!.containers[0]!.status = "exited";
    });
    try {
      const page = await waitForOperation(harness, (await harness.client.orderedStart()).id!);
      const lines = page.lines.map((line) => line.text);
      expect(page.state).toBe("failed");
      expect(lines).toContain("starting first: SRTL Manager");
      expect(lines.indexOf("starting first: SRTL Manager")).toBeLessThan(lines.findIndex((line) => line.startsWith("Remote mount: begin")));
      expect(lines).toContain("stopped at Remote mount. Left down: Media server");
      const calls = await changingCalls(harness);
      expect(calls[0]).toBe("compose --progress plain start @srtl");
      expect(calls.filter((call) => call.endsWith("@media"))).toEqual([]);
      expect((await harness.client.status()).stacks.find((stack) => stack.name === "srtl")?.state).toBe("up");
    } finally {
      await writeState(harness, (state) => {
        for (const item of state.stacks[harness.dirs.srtl]!.containers) if (item.service !== "migrate") item.status = "running";
        delete state.stacks[harness.dirs.remote]!.fail;
        state.stacks[harness.dirs.remote]!.containers[0]!.status = "running";
        state.stacks[harness.dirs.media]!.containers[0]!.status = "running";
      });
    }
  });

  it("reads the last lines of a stack's container, oldest first and without colour codes, and changes nothing", async () => {
    await writeState(harness, (state) => {
      state.stacks[harness.dirs.media]!.containers[0]!.logs = ["\u001b[32mstarting\u001b[0m server", "\u001b]0;title\u0007listening on 8080\r", "ready"];
      state.stacks[harness.dirs.srtl]!.containers.find((item) => item.service === "api")!.logs = ["api up"];
    });
    const logs = await harness.client.logs("media", null, 200);
    expect(logs).toMatchObject({ stack: "media", container: "media-server-1", containers: ["media-server-1"], truncated: false });
    expect(logs.lines.map((line) => line.text)).toEqual(["starting server", "listening on 8080", "ready"]);
    expect(logs.lines[0]!.at).toBe("2026-12-14T16:00:00.123Z");
    const two = await harness.client.logs("media", null, 2);
    expect(two.lines.map((line) => line.text)).toEqual(["listening on 8080", "ready"]);
    const api = await harness.client.logs("srtl", "srtl-api-1", 50);
    expect(api.containers).toEqual(["srtl-api-1", "srtl-migrate-1", "srtl-postgres-1", "srtl-worker-1"]);
    expect(api.lines.map((line) => line.text)).toEqual(["api up"]);
    const logCalls = (await calls(harness)).filter((call) => call.args[0] === "logs").map((call) => call.args.join(" "));
    expect(logCalls).toEqual(["logs --tail 200 --timestamps -- media-server-1", "logs --tail 2 --timestamps -- media-server-1", "logs --tail 50 --timestamps -- srtl-api-1"]);
    expect(await changingCalls(harness)).toEqual([]);
  });

  it("reads a systemd stack's unit from the journal", async () => {
    await writeState(harness, (state) => { state.journal = { "test-nas.mount": ["systemd[1]: Mounted the NAS."] }; });
    const logs = await harness.client.logs("nas", null, 10);
    expect(logs).toMatchObject({ container: "test-nas.mount", containers: ["test-nas.mount"], lines: [{ at: "2026-12-14T15:00:00.000Z", text: "systemd[1]: Mounted the NAS." }] });
    const journal = (await calls(harness)).find((call) => call.args[0] === "journalctl");
    expect(journal?.args).toEqual(["journalctl", "-u", "test-nas.mount", "-n", "10", "--no-pager", "--no-hostname", "-q", "--utc", "-o", "short-iso-precise"]);
    await expect(harness.client.logs("nas", "other.mount", 10)).rejects.toMatchObject({ code: "unknown_container" });
  });

  it("refuses log reads outside a stack's own containers and outside the line limits", async () => {
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ action: "logs", stack: "media", container: "srtl-api-1" }, "unknown_container"],
      [{ action: "logs", stack: "media", container: "media-server-1; rm -rf /" }, "bad_request"],
      [{ action: "logs", stack: "media", container: "../media-server-1" }, "bad_request"],
      [{ action: "logs", stack: "media", container: "--follow" }, "bad_request"],
      [{ action: "logs", stack: "media", container: 7 }, "bad_request"],
      [{ action: "logs", stack: "media", lines: 0 }, "bad_request"],
      [{ action: "logs", stack: "media", lines: 2001 }, "bad_request"],
      [{ action: "logs", stack: "media", lines: 1.5 }, "bad_request"],
      [{ action: "logs", stack: "media", lines: "200" }, "bad_request"],
      [{ action: "logs", stack: "media", lines: true }, "bad_request"],
      [{ action: "logs", stack: "media", since: 3 }, "bad_request"],
      [{ action: "logs", stack: "media", args: ["--follow"] }, "bad_request"],
      [{ action: "logs", stack: "nope" }, "unknown_stack"],
      [{ action: "logs" }, "bad_request"],
      [{ action: "stats", stack: "media" }, "bad_request"]
    ];
    for (const [fields, code] of refusals) {
      const answer = await rawRequest(harness.socketPath, request(fields));
      expect(answer, JSON.stringify(fields)).toMatchObject({ ok: false, error: code });
    }
    expect((await calls(harness)).filter((call) => call.args[0] === "logs")).toEqual([]);
    const most = await rawRequest(harness.socketPath, request({ action: "logs", stack: "media", lines: 2000 }));
    expect(most.ok).toBe(true);
  });

  it("keeps only the newest part of an oversized log, and cuts very long lines", async () => {
    await writeState(harness, (state) => {
      const server = state.stacks[harness.dirs.media]!.containers[0]!;
      server.logs = [`long ${"y".repeat(10_000)}`];
      server.logFlood = 1999;
    });
    const logs = await harness.client.logs("media", null, 2000);
    expect(logs.truncated).toBe(true);
    expect(logs.lines.length).toBeGreaterThan(100);
    expect(logs.lines.length).toBeLessThan(2000);
    expect(logs.lines.at(-1)!.text.startsWith("flood line 1998 ")).toBe(true);
    expect(logs.lines.every((line) => line.text.startsWith("flood line "))).toBe(true);
    expect(logs.lines.reduce((total, line) => total + line.text.length, 0)).toBeLessThanOrEqual(512 * 1024);
    await writeState(harness, (state) => { delete state.stacks[harness.dirs.media]!.containers[0]!.logFlood; });
    const long = await harness.client.logs("media", null, 5);
    expect(long.truncated).toBe(false);
    expect(long.lines[0]!.text).toHaveLength(4001);
    expect(long.lines[0]!.text.endsWith("\u2026")).toBe(true);
    await writeState(harness, (state) => { delete state.stacks[harness.dirs.media]!.containers[0]!.logs; });
  });

  it("reports CPU and memory per container and per stack, and the host's memory and swap, from one docker stats call", async () => {
    await new Promise((resolve) => setTimeout(resolve, 3_100)); // past the helper's short stats cache
    await writeState(harness, (state) => {
      state.stacks[harness.dirs.media]!.containers[0]!.cpu = "12.50%";
      state.stacks[harness.dirs.media]!.containers[0]!.mem = "256MiB / 16GiB";
      const api = state.stacks[harness.dirs.srtl]!.containers.find((item) => item.service === "api")!;
      api.cpu = "200.00%";
      api.mem = "1GiB / 2GiB";
      state.unitUsage = { "test-nas.mount": { cpu: 1_000_000, memory: 2_097_152 } };
    });
    const stats = await harness.client.stats();
    const again = await harness.client.stats();
    expect(again.checkedAt).toBe(stats.checkedAt);
    expect((await calls(harness)).filter((call) => call.args[0] === "stats")).toHaveLength(1);
    expect(stats.host).toEqual({ memoryTotalBytes: 16 * 1024 ** 3, memoryUsedBytes: 10 * 1024 ** 3, swapTotalBytes: 4 * 1024 ** 3, swapUsedBytes: 1024 ** 3 });
    const byName = Object.fromEntries(stats.stacks.map((stack) => [stack.name, stack]));
    // A limit as large as the host's memory is no limit.
    expect(byName.media).toMatchObject({ cpuPercent: 12.5, memoryBytes: 256 * 1024 ** 2, memoryLimitBytes: null, containers: [{ name: "media-server-1", cpuPercent: 12.5 }] });
    expect(byName.srtl!.containers.find((item) => item.name === "srtl-api-1")).toEqual({ name: "srtl-api-1", cpuPercent: 200, memoryBytes: 1024 ** 3, memoryLimitBytes: 2 * 1024 ** 3 });
    // The stopped migrate container has no row; the rest add up.
    expect(byName.srtl!.containers.map((item) => item.name)).toEqual(["srtl-api-1", "srtl-postgres-1", "srtl-worker-1"]);
    expect(byName.srtl!.cpuPercent).toBe(203);
    expect(byName.nas).toMatchObject({ cpuPercent: null, memoryBytes: 2_097_152, containers: [{ name: "test-nas.mount" }] });
    expect((await calls(harness)).find((call) => call.args[0] === "stats")?.args).toEqual(["stats", "--no-stream", "--no-trunc", "--format", "{{json .}}"]);
    expect(await changingCalls(harness)).toEqual([]);
  });

  it("reports each stack's mount check paths", async () => {
    const status = await harness.client.status();
    expect(Object.fromEntries(status.stacks.map((stack) => [stack.name, stack.mounts]))).toMatchObject({ media: [], srtl: [] });
    expect(status.stacks.find((stack) => stack.name === "remote")?.mounts?.length).toBeGreaterThan(0);
  });

  it("keeps the boot settings, which the command line reads too", async () => {
    expect(await harness.client.setAutostart(false)).toEqual({ autostart: false, holdNextBoot: false });
    expect(await harness.client.holdNextBoot(true)).toEqual({ autostart: false, holdNextBoot: true });
    const { stdout } = await run("python3", [helperPath, "--config", harness.configPath, "autostart"], { env: harness.env });
    expect(stdout.trim()).toBe("auto-start at boot: off");
    expect(await harness.client.setAutostart(true)).toEqual({ autostart: true, holdNextBoot: true });
    expect(await harness.client.holdNextBoot(false)).toEqual({ autostart: true, holdNextBoot: false });
  });
});

describe.skipIf(!hasPython)("srtl-stack-helper on the command line", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await makeHarness();
  });

  afterEach(async () => {
    await fs.rm(harness.root, { recursive: true, force: true });
  });

  const cli = (...args: string[]) => run("python3", [helperPath, "--config", harness.configPath, ...args], { env: harness.env }).then(
    (result) => ({ code: 0, ...result }),
    (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr })
  );

  const stopEverything = () =>
    writeState(harness, (state) => {
      state.units["test-nas.mount"] = "inactive";
      for (const stack of Object.values(state.stacks)) {
        for (const item of stack.containers) if (item.restartPolicy !== "no") item.status = "exited";
      }
    });

  it("starts only SRTL's own stack on a held boot, then clears the hold", async () => {
    await stopEverything();
    expect((await cli("hold-next-boot")).stdout).toContain("no hold on the next boot");
    expect((await cli("hold-next-boot", "on")).stdout).toContain("the next boot is held");
    expect((await cli("hold-next-boot")).stdout).toContain("the next boot is held");
    const boot = await cli("boot");
    expect(boot.code, boot.stdout + boot.stderr).toBe(0);
    expect(boot.stdout).toContain("this boot is held (one time)");
    expect(await changingCalls(harness)).toEqual(["compose --progress plain start @srtl"]);
    expect((await cli("hold-next-boot", "off")).stdout).toContain("no hold");
    expect(JSON.parse(await fs.readFile(path.join(harness.root, "state", "state.json"), "utf8"))).toEqual({ autostart: true, hold_next_boot: false });
  });

  it("clears the hold after one boot, so the next boot starts everything in order", async () => {
    await stopEverything();
    await cli("hold-next-boot", "on");
    await cli("boot");
    await stopEverything();
    await fs.rm(harness.callsPath, { force: true });
    const boot = await cli("boot");
    expect(boot.code, boot.stdout).toBe(0);
    expect((await changingCalls(harness)).map((call) => call.split(" @")[0])).toEqual([
      "systemctl start --no-block test-nas.mount",
      "compose --progress plain start",
      "compose --progress plain start",
      "compose --progress plain start"
    ]);
  });

  it("starts only SRTL while auto-start is off", async () => {
    await stopEverything();
    await cli("autostart", "off");
    const boot = await cli("boot");
    expect(boot.stdout).toContain("auto-start is off");
    expect(await changingCalls(harness)).toEqual(["compose --progress plain start @srtl"]);
  });

  it("refuses an unknown stack and lists the real ones", async () => {
    const result = await cli("restart", "nope");
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("nas, remote, media, srtl");
    expect(await changingCalls(harness)).toEqual([]);
  });

  it("checks without changing anything", async () => {
    await writeState(harness, (state) => { state.stacks[harness.dirs.media]!.containers[0]!.health = "unhealthy"; });
    const result = await cli("check");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("PASS  Remote mount");
    expect(result.stdout).toContain("FAIL  Media server: server: health is unhealthy");
    expect(await changingCalls(harness)).toEqual([]);
  });

  it("refuses a config with an unknown setting or a bad stack name", async () => {
    const original = await fs.readFile(harness.configPath, "utf8");
    await fs.writeFile(harness.configPath, `${original}\n[[stack]]\nname = "Bad Name"\ndir = "/opt/x"\n`);
    expect((await cli("status")).code).toBe(78);
    await fs.writeFile(harness.configPath, original.replace("[helper]", "[helper]\nshell = \"/bin/sh\""));
    const result = await cli("status");
    expect(result.code).toBe(78);
    expect(result.stderr).toContain("unknown setting 'shell'");
  });

  it("prints a stack's logs and refuses unknown containers and line counts off the limits", async () => {
    await writeState(harness, (state) => { state.stacks[harness.dirs.media]!.containers[0]!.logs = ["\u001b[1mone\u001b[0m", "two", "three"]; });
    const result = await cli("logs", "media", "--lines", "2");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Media server: media-server-1");
    expect(result.stdout).toMatch(/ {2}two\n.* {2}three\n$/);
    expect(result.stdout).not.toContain("one");
    expect((await cli("logs", "media", "--container", "srtl-api-1")).code).toBe(64);
    expect((await cli("logs", "media", "--container", "a b")).code).toBe(64);
    expect((await cli("logs", "media", "--lines", "0")).code).toBe(64);
    expect((await cli("logs", "media", "--lines", "2001")).code).toBe(64);
    const unknown = await cli("logs", "nope");
    expect(unknown.code).toBe(64);
    expect(unknown.stderr).toContain("nas, remote, media, srtl");
    expect((await calls(harness)).filter((call) => call.args[0] === "logs").map((call) => call.args.join(" "))).toEqual(["logs --tail 2 --timestamps -- media-server-1"]);
    expect(await changingCalls(harness)).toEqual([]);
  });

  it("prints CPU and memory, and the same as JSON", async () => {
    const text = await cli("stats");
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain("Host memory 10.0 GiB of 16.0 GiB, swap 1.0 GiB of 4.0 GiB");
    expect(text.stdout).toContain("Media server [media]  CPU 1.5%  memory 100.0 MiB of 1.0 GiB");
    const json = await cli("stats", "--json");
    const body = JSON.parse(json.stdout) as { host: { memoryTotalBytes: number }; stacks: Array<{ name: string }> };
    expect(body.host.memoryTotalBytes).toBe(16 * 1024 ** 3);
    expect(body.stacks.map((stack) => stack.name)).toEqual(["nas", "remote", "media", "srtl"]);
  });

  it("refuses to serve with a secret everyone can read", async () => {
    await fs.chmod(path.join(harness.root, "secret"), 0o644);
    const result = await cli("serve");
    expect(result.code).toBe(78);
    expect(result.stderr).toContain("must not be readable or writable by everyone");
  });
});

describe("SRTL's helper client without a helper", () => {
  it("calls a missing secret file or socket not configured, and a dead socket unreachable", async () => {
    const root = await fs.mkdtemp("/tmp/srtl-sh-");
    try {
      await expect(new SocketStackHelper({ socketPath: path.join(root, "x.sock"), secretFile: null }).status()).rejects.toMatchObject({ problem: "not_configured" });
      await fs.writeFile(path.join(root, "secret"), secret);
      await expect(new SocketStackHelper({ socketPath: path.join(root, "x.sock"), secretFile: path.join(root, "secret") }).status()).rejects.toMatchObject({ problem: "not_configured" });
      // A socket file nobody listens on: the helper was installed but is not running.
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(path.join(root, "dead.sock"), resolve));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.writeFile(path.join(root, "dead.sock"), "").catch(() => undefined);
      const dead = new SocketStackHelper({ socketPath: path.join(root, "dead.sock"), secretFile: path.join(root, "secret") }, 2_000);
      const error = await dead.status().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(StackHelperError);
      expect((error as StackHelperError).problem).toBe("unreachable");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasPython)("srtl-stack-helper's stack list", () => {
  let harness: Harness;
  const stackFile = () => path.join(harness.root, "state", "stacks.json");
  const cli = (...args: string[]) => run("python3", [helperPath, "--config", harness.configPath, ...args], { env: harness.env }).then(
    (result) => ({ code: 0, ...result }),
    (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr })
  );

  beforeEach(async () => {
    harness = await makeHarness({
      discovery: true,
      helperConfig: (root) => `allowed_roots = ["${path.join(root, "stacks")}"]\nextra_units = ["media-server.service"]`
    });
  });

  afterEach(async () => {
    await stopHelper(harness);
    await fs.rm(harness.root, { recursive: true, force: true });
  });

  it("imports the [[stack]] tables once on first start, then ignores them", async () => {
    const before = await cli("validate-config");
    expect(before.code, before.stderr).toBe(0);
    expect(before.stdout).toContain("stacks: 4 [[stack]] tables, imported into");
    await startHelper(harness);
    expect(harness.output).toMatch(/imported 4 stacks from .*config\.toml into .*stacks\.json; the \[\[stack\]\] tables in .* are ignored from now on/);
    const saved = JSON.parse(await fs.readFile(stackFile(), "utf8")) as { version: number; importedFrom: string; stacks: Array<{ name: string; dir?: string; unit?: string }> };
    expect(saved.version).toBe(1);
    expect(saved.importedFrom).toBe(harness.configPath);
    expect(saved.stacks.map((stack) => stack.name)).toEqual(["nas", "remote", "media", "srtl"]);
    expect((await fs.stat(stackFile())).mode & 0o777).toBe(0o600);
    const list = await harness.client.listStacks();
    expect(list).toMatchObject({ importedFrom: harness.configPath, savedAt: null, problem: null, limits: { stacks: 40, mountChecks: 8 } });
    expect(list.stacks.find((stack) => stack.name === "remote")).toMatchObject({ kind: "compose", target: harness.dirs.remote, source: composeSource(harness.dirs.remote), gate: true, srtlDepends: true, health: "running" });
    expect(list.stacks.find((stack) => stack.name === "remote")!.mounts[0]).toMatchObject({ fstype: "^fuse\\.", notEmpty: true, mountpoint: false });
    await stopHelper(harness);

    // A later change to the config's [[stack]] tables does nothing.
    const config = await fs.readFile(harness.configPath, "utf8");
    await fs.writeFile(harness.configPath, config.replace('label = "Media server"', 'label = "Renamed in the config"'));
    await startHelper(harness);
    expect(harness.output).not.toContain("imported");
    expect(harness.output).toContain("still has [[stack]] tables");
    expect((await harness.client.status()).stacks.map((stack) => stack.label)).toContain("Media server");
    const after = await cli("validate-config");
    expect(after.stdout).toContain("stacks: 4 in");
    expect(after.stdout).toContain("still has [[stack]] tables");
  });

  it("offers Compose projects inside allowed_roots and mount units, never system mounts or other services", async () => {
    await startHelper(harness);
    const found = await harness.client.stackCandidates();
    expect(found).toMatchObject({ docker: true, systemd: true, allowedRoots: [path.join(harness.root, "stacks")] });
    const byId = Object.fromEntries(found.candidates.map((candidate) => [candidate.id, candidate]));
    expect(byId[composeSource(harness.dirs.other)]).toMatchObject({ kind: "compose", project: "other", target: harness.dirs.other, running: 0, total: 1, usedBy: null });
    expect(byId[composeSource(harness.dirs.media)]).toMatchObject({ usedBy: "media", running: 1, total: 1 });
    expect(byId[composeSource(harness.dirs.outside)]).toBeUndefined();
    expect(found.candidates.filter((candidate) => candidate.kind === "systemd").map((candidate) => [candidate.target, candidate.state, candidate.usedBy])).toEqual([
      ["mnt-archive\\x2dold.mount", "inactive", null],
      ["mnt-backup.automount", "active", null],
      ["test-nas.mount", "active", "nas"],
      ["media-server.service", "active", null]
    ]);
    expect(await changingCalls(harness)).toEqual([]);
    const text = await cli("candidates");
    expect(text.stdout).toContain(`compose  other  ${harness.dirs.other}  0 of 1 running`);
    expect(text.stdout).not.toContain("sshd.service");
  });

  it("saves a new list: adds, removes and reorders, and acts on the new list right away", async () => {
    await startHelper(harness);
    const list = await harness.client.listStacks();
    const [nas, remote, , srtl] = list.stacks.map(asInput);
    const next: StackDefinitionInput[] = [
      srtl!,
      nas!,
      { name: "backup", label: "Backup mount", source: "systemd:mnt-backup.automount", self: false, gate: true, srtlDepends: true, downAll: false, health: "healthy", url: null, mounts: [{ path: "/mnt/backup", fstype: null, mountpoint: true, notEmpty: false }] },
      remote!,
      { name: "other", label: "Other app", source: composeSource(harness.dirs.other), self: false, gate: false, srtlDepends: false, downAll: true, health: "running", url: "http://127.0.0.1:9/health", mounts: [] },
      { name: "media-svc", label: "Media service", source: "systemd:media-server.service", self: false, gate: false, srtlDepends: false, downAll: true, health: "healthy", url: null, mounts: [] }
    ];
    const saved = await harness.client.saveStacks(next, list.revision);
    expect(saved.revision).not.toBe(list.revision);
    expect(saved.savedAt).not.toBeNull();
    expect(saved.importedFrom).toBe(harness.configPath);
    expect(saved.stacks.map((stack) => [stack.name, stack.kind, stack.target])).toEqual([
      ["srtl", "compose", harness.dirs.srtl],
      ["nas", "systemd", "test-nas.mount"],
      ["backup", "systemd", "mnt-backup.automount"],
      ["remote", "compose", harness.dirs.remote],
      ["other", "compose", harness.dirs.other],
      ["media-svc", "systemd", "media-server.service"]
    ]);
    expect(saved.stacks.find((stack) => stack.name === "other")).toMatchObject({ project: "other", health: "running", url: "http://127.0.0.1:9/health" });
    const file = JSON.parse(await fs.readFile(stackFile(), "utf8")) as { stacks: Array<Record<string, unknown>> };
    expect(file.stacks.find((stack) => stack.name === "other")).toMatchObject({ kind: "compose", dir: harness.dirs.other, project: "other", health: "running" });
    expect(file.stacks.find((stack) => stack.name === "backup")).toMatchObject({ kind: "systemd", unit: "mnt-backup.automount", gate: true, mounts: [{ path: "/mnt/backup", mountpoint: true, not_empty: false }] });
    expect(harness.output).toContain("stack list saved");

    // The status and the actions follow the new list without a restart.
    expect((await harness.client.status()).stacks.map((stack) => stack.name)).toEqual(["srtl", "nas", "backup", "remote", "other", "media-svc"]);
    await expect(harness.client.act("restart", "media")).rejects.toMatchObject({ code: "unknown_stack" });
    await fs.rm(harness.callsPath, { force: true });
    const page = await waitForOperation(harness, (await harness.client.act("start", "other")).id!);
    expect(page.lines.map((line) => line.text)).toContain("Other app: starting existing containers");
    expect((await changingCalls(harness))[0]).toBe("compose --progress plain start @other");
    // The command line reads the same list.
    const text = await cli("stacks");
    expect(text.stdout).toMatch(/1\. SRTL Manager \[srtl\] compose .*\/stacks\/srtl \(SRTL\)\n/);
    expect(text.stdout).toContain(" 3. Backup mount [backup] systemd mnt-backup.automount (gate, SRTL depends on it, left up by down-all)");
  });

  it("refuses anything the helper did not offer, a broken rule, or a stale read, and keeps the list", async () => {
    await startHelper(harness);
    const list = await harness.client.listStacks();
    const current = list.stacks.map(asInput);
    const fileBefore = await fs.readFile(stackFile(), "utf8");
    const media = current[2]!;
    const refusals: Array<[unknown[], string, RegExp]> = [
      [[...current, { ...media, name: "outside", source: composeSource(harness.dirs.outside) }], "unknown_source", /not on this host/],
      [[...current, { ...media, name: "sshd", source: "systemd:sshd.service" }], "unknown_source", /not on this host/],
      [[...current, { ...media, name: "root", source: "systemd:-.mount" }], "unknown_source", /not on this host/],
      [[...current, { ...media, name: "boot", source: "systemd:boot.mount" }], "unknown_source", /not on this host/],
      [[...current, { ...media, name: "etc", source: "compose:/etc" }], "bad_request", /not valid/],
      [[{ ...media, dir: "/etc" }], "bad_request", /unknown field 'dir'/],
      [[{ ...media, command: ["sh"] }], "bad_request", /unknown field 'command'/],
      [current.map((stack) => ({ ...stack, self: false })), "bad_request", /exactly one stack/],
      [current.map((stack) => ({ ...stack, self: stack.name === "srtl" || stack.name === "media" })), "bad_request", /only one stack/],
      [current.map((stack) => (stack.name === "srtl" ? { ...stack, gate: true } : stack)), "bad_request", /cannot be a gate/],
      [current.map((stack) => (stack.name === "nas" ? { ...stack, self: true } : { ...stack, self: false })), "bad_request", /must be a compose stack/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, name: "nas" } : stack)), "bad_request", /used twice/],
      [[...current, { ...media, name: "media-two" }], "bad_request", /same folder/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, url: "file:///etc/passwd" } : stack)), "bad_request", /http or https/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, mounts: [{ path: "relative/path", fstype: null, mountpoint: false, notEmpty: false }] } : stack)), "bad_request", /absolute path/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, mounts: [{ path: "/mnt/x", fstype: "(", mountpoint: false, notEmpty: false }] } : stack)), "bad_request", /regular expression/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, mounts: [{ path: "/mnt/x", fstype: null, mountpoint: false, notEmpty: false, run: "x" }] } : stack)), "bad_request", /unknown field/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, health: "never" } : stack)), "bad_request", /health/],
      [current.map((stack) => (stack.name === "media" ? { ...stack, label: "" } : stack)), "bad_request", /label/],
      [Array.from({ length: 41 }, () => media), "bad_request", /1 to 40/],
      [[], "bad_request", /1 to 40/]
    ];
    for (const [stacks, code, message] of refusals) {
      const answer = await rawRequest(harness.socketPath, `${JSON.stringify({ v: 2, secret, action: "save-stacks", revision: list.revision, stacks })}\n`);
      expect(answer, JSON.stringify(stacks).slice(0, 200)).toMatchObject({ ok: false, error: code });
      expect(answer.message, JSON.stringify(stacks).slice(0, 200)).toMatch(message);
    }
    await expect(harness.client.saveStacks(current, "00000000000000ff")).rejects.toMatchObject({ code: "conflict" });
    // The stack list actions need protocol 2; the old actions still answer protocol 1.
    expect(await rawRequest(harness.socketPath, request({ action: "save-stacks", revision: list.revision, stacks: current }))).toMatchObject({ ok: false, error: "bad_request" });
    expect(await rawRequest(harness.socketPath, request({ action: "list-stacks" }))).toMatchObject({ ok: false, error: "bad_request" });
    expect(await rawRequest(harness.socketPath, request({ action: "status" }))).toMatchObject({ ok: true, result: { helperVersion: "2.0.0", protocol: 2 } });
    expect(await rawRequest(harness.socketPath, `${JSON.stringify({ v: 2, secret, action: "save-stacks", revision: "x", stacks: current })}\n`)).toMatchObject({ ok: false, error: "bad_request" });
    expect(await rawRequest(harness.socketPath, `${JSON.stringify({ v: 2, secret, action: "save-stacks", revision: list.revision, stacks: "all" })}\n`)).toMatchObject({ ok: false, error: "bad_request" });
    expect(await fs.readFile(stackFile(), "utf8")).toBe(fileBefore);
    expect(await changingCalls(harness)).toEqual([]);
    // Saving the same list again is fine, and keeps a stack whose project has no containers left.
    await writeState(harness, (state) => { state.stacks[harness.dirs.media]!.containers = []; });
    const again = await harness.client.saveStacks(current, list.revision);
    expect(again.stacks.map((stack) => stack.name)).toEqual(["nas", "remote", "media", "srtl"]);
  });

  it("picks up a list changed on disk, and keeps the old one when the file is broken", async () => {
    await startHelper(harness);
    const file = JSON.parse(await fs.readFile(stackFile(), "utf8")) as { stacks: Array<{ name: string; label: string }> };
    file.stacks[2]!.label = "Changed by hand";
    await fs.writeFile(stackFile(), JSON.stringify(file));
    expect((await harness.client.status()).stacks.map((stack) => stack.label)).toContain("Changed by hand");
    await fs.writeFile(stackFile(), "{ not json");
    const status = await harness.client.status();
    expect(status.stacks.map((stack) => stack.label)).toContain("Changed by hand");
    expect(harness.output).toContain("keeping the 4 stacks already loaded");
    const check = await cli("validate-config");
    expect(check.code).toBe(78);
    expect(check.stderr).toContain("stacks.json cannot be read");
  });

  it("starts with no stacks when neither the config nor a saved list has any", async () => {
    const config = await fs.readFile(harness.configPath, "utf8");
    await fs.writeFile(harness.configPath, config.slice(0, config.indexOf("[[stack]]")));
    expect((await cli("validate-config")).stdout).toContain("stacks: none yet");
    await startHelper(harness);
    expect((await harness.client.status()).stacks).toEqual([]);
    expect((await harness.client.listStacks()).stacks).toEqual([]);
    const found = await harness.client.stackCandidates();
    const srtl = found.candidates.find((candidate) => candidate.target === harness.dirs.srtl)!;
    const saved = await harness.client.saveStacks([{ name: "srtl", label: "SRTL Manager", source: srtl.id, self: true, gate: false, srtlDepends: false, downAll: false, health: "healthy", url: null, mounts: [] }], (await harness.client.listStacks()).revision);
    expect(saved.stacks).toMatchObject([{ name: "srtl", self: true, target: harness.dirs.srtl }]);
    expect((await cli("check")).stdout).toContain("PASS  SRTL Manager");
  });
});
