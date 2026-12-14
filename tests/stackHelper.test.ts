import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SocketStackHelper, StackHelperError } from "../src/server/lib/stackHelper";
import { holdReasonFromStatus } from "../src/server/lib/stackHold";
import type { StackOperationPage } from "../src/shared/stacks";

const run = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");
const helperPath = path.join(repoRoot, "host", "stack-helper", "srtl-stack-helper");
const fakeDocker = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-docker");
const fakeSystemctl = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-systemctl");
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
}
interface FakeState {
  daemon: boolean;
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
  dirs: { remote: string; media: string; srtl: string };
  env: NodeJS.ProcessEnv;
  helper: ChildProcess | null;
  client: SocketStackHelper;
}

function container(dir: string, service: string, extra: Partial<Container> = {}): Container {
  const stack = path.basename(dir);
  return { id: `${stack}-${service}`, service, name: `${stack}-${service}-1`, status: "running", image: `example/${service}:1`, imageId: `sha256:${stack}${service}`, ...extra };
}

async function makeHarness(): Promise<Harness> {
  // Unix socket paths are short on macOS, so the folder lives directly under /tmp.
  // Resolved, because on macOS /tmp is a link and a process's working folder is reported without it.
  const root = await fs.realpath(await fs.mkdtemp("/tmp/srtl-sh-"));
  const dirs = { remote: path.join(root, "stacks", "remote"), media: path.join(root, "stacks", "media"), srtl: path.join(root, "stacks", "srtl") };
  for (const dir of Object.values(dirs)) await fs.mkdir(dir, { recursive: true });
  const mountPath = path.join(root, "mnt", "remote");
  await fs.mkdir(mountPath, { recursive: true });
  await fs.writeFile(path.join(mountPath, "a-title"), "x");
  await fs.writeFile(path.join(root, "mountinfo"), `30 1 0:30 / ${mountPath} rw,relatime - fuse.example remote rw\n`);
  await fs.writeFile(path.join(root, "secret"), `${secret}\n`, { mode: 0o640 });
  const socketPath = path.join(root, "run", "helper.sock");
  const config = `
[helper]
socket = "${socketPath}"
secret_file = "${path.join(root, "secret")}"
state_dir = "${path.join(root, "state")}"
docker = "${fakeDocker}"
systemctl = "${fakeSystemctl}"
mountinfo = "${path.join(root, "mountinfo")}"
step_limit = 4
poll = 0.1
retry_start = 0.5
io_timeout = 5
stop_timeout = 10
update_check_hours = 0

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
  const statePath = path.join(root, "docker-state.json");
  await fs.writeFile(statePath, JSON.stringify(state));
  const callsPath = path.join(root, "calls.jsonl");
  const env = { ...process.env, FAKE_DOCKER_STATE: statePath, FAKE_DOCKER_CALLS: callsPath, PYTHONDONTWRITEBYTECODE: "1" };
  const client = new SocketStackHelper({ socketPath, secretFile: path.join(root, "secret") }, 15_000);
  return { root, configPath, statePath, callsPath, socketPath, dirs, env, helper: null, client };
}

async function startHelper(harness: Harness): Promise<void> {
  const child = spawn("python3", [helperPath, "--config", harness.configPath, "serve"], { env: harness.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  harness.helper = child;
  const deadline = Date.now() + 10_000;
  while (!output.includes("listening on")) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`helper did not start: ${output}`);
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
  const reads = new Set(["info", "ps", "inspect", "image", "is-active", "show", "config"]);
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
      [{ action: "restart", stack: "media", v: 2 }, "bad_request"]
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
