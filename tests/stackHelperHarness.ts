import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { SocketStackHelper } from "../src/server/lib/stackHelper";
import type { StackDefinition, StackDefinitionInput, StackOperationPage } from "../src/shared/stacks";

// srtl-stack-helper in a scratch folder, with fake docker, systemctl and journalctl.

export const run = promisify(execFile);
export const repoRoot = path.resolve(import.meta.dirname, "..");
export const helperPath = path.join(repoRoot, "host", "stack-helper", "srtl-stack-helper");
const fakeDocker = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-docker");
const fakeSystemctl = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-systemctl");
const fakeJournalctl = path.join(repoRoot, "tests", "stackHelperFixtures", "fake-journalctl");
export const secret = "a-test-secret-that-is-long-enough-0123456789";
export const statusSecret = "a-status-secret-that-is-long-enough-0123456789";

export function pythonVersion(): [number, number] | null {
  const result = spawnSync("python3", ["-c", "import sys; print(sys.version_info[0], sys.version_info[1])"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const [major, minor] = result.stdout.trim().split(" ").map(Number);
  return [major ?? 0, minor ?? 0];
}
const python = pythonVersion();
export const hasPython = python !== null && (python[0] > 3 || (python[0] === 3 && python[1] >= 11));

export interface Container {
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
  /** When Docker made it, extra or changed labels, and the host side of its bind mounts. */
  created?: string;
  labels?: Record<string, string>;
  sources?: string[];
}
export interface FakeState {
  daemon: boolean;
  journal?: Record<string, string[]>;
  unitUsage?: Record<string, { cpu?: number; memory?: number; max?: number | string }>;
  stacks: Record<string, { services: string[]; containers: Container[]; delay?: number; fail?: string; project?: string; configProject?: string }>;
  units: Record<string, string>;
  repoDigests?: Record<string, string[]>;
}

export interface Harness {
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

export function container(dir: string, service: string, extra: Partial<Container> = {}): Container {
  const stack = path.basename(dir);
  return { id: `${stack}-${service}`, service, name: `${stack}-${service}-1`, status: "running", image: `example/${service}:1`, imageId: `sha256:${stack}${service}`, ...extra };
}

export interface HarnessOptions {
  /** Lines added to [helper]. */
  helperConfig?: (root: string) => string;
  /** More Compose projects and units on the fake host, for discovery. */
  discovery?: boolean;
}

export function composeSource(directory: string): string {
  return `compose:${createHash("sha256").update(directory).digest("hex").slice(0, 16)}`;
}

export async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  // Unix socket paths are short on macOS, so the folder lives directly under /tmp.
  // Resolved, because on macOS /tmp is a link and a process's working folder is reported without it.
  const root = await fs.realpath(await fs.mkdtemp("/tmp/srtl-sh-"));
  const dirs = { remote: path.join(root, "stacks", "remote"), media: path.join(root, "stacks", "media"), srtl: path.join(root, "stacks", "srtl"), other: path.join(root, "stacks", "other"), outside: path.join(root, "elsewhere", "outside") };
  for (const dir of Object.values(dirs)) {
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o755);
    await fs.writeFile(path.join(dir, "docker-compose.yml"), "services: {}\n", { mode: 0o644 });
  }
  const mountPath = path.join(root, "mnt", "remote");
  await fs.mkdir(mountPath, { recursive: true });
  await fs.writeFile(path.join(mountPath, "a-title"), "x");
  await fs.writeFile(path.join(root, "mountinfo"), `30 1 0:30 / ${mountPath} rw,relatime - fuse.example remote rw\n`);
  await fs.writeFile(path.join(root, "secret"), `${secret}\n`, { mode: 0o640 });
  await fs.writeFile(path.join(root, "status-secret"), `${statusSecret}\n`, { mode: 0o640 });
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
  const env = { ...process.env, FAKE_DOCKER_STATE: statePath, FAKE_DOCKER_CALLS: callsPath, PYTHONDONTWRITEBYTECODE: "1", SRTL_STACK_HELPER_TEST_TRUSTED: root };
  const client = new SocketStackHelper({ socketPath, secretFile: path.join(root, "secret") }, 15_000);
  return { root, configPath, statePath, callsPath, socketPath, dirs, env, helper: null, client, output: "" };
}

export async function startHelper(harness: Harness): Promise<void> {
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

export async function stopHelper(harness: Harness): Promise<void> {
  const child = harness.helper;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
}

export async function readState(harness: Harness): Promise<FakeState> {
  return JSON.parse(await fs.readFile(harness.statePath, "utf8")) as FakeState;
}

export async function writeState(harness: Harness, change: (state: FakeState) => void): Promise<void> {
  const state = await readState(harness);
  change(state);
  await fs.writeFile(harness.statePath, JSON.stringify(state));
}

export async function calls(harness: Harness): Promise<Array<{ args: string[]; cwd: string }>> {
  const text = await fs.readFile(harness.callsPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; cwd: string });
}

/** Calls that change something, as opposed to the reads every status makes. */
export async function changingCalls(harness: Harness): Promise<string[]> {
  const reads = new Set(["info", "ps", "inspect", "image", "is-active", "list-units", "show", "config", "logs", "stats", "journalctl"]);
  return (await calls(harness))
    .filter((call) => {
      const args = call.args[0] === "compose" ? call.args.slice(1).filter((arg, index, all) => arg !== "--progress" && arg !== "plain" && arg !== "-f" && all[index - 1] !== "-f") : call.args[0] === "systemctl" ? call.args.slice(1) : call.args;
      return !reads.has(args[0] ?? "");
    })
    .map((call) => `${call.args.map((arg) => (arg.startsWith(`${call.cwd}/`) ? path.relative(call.cwd, arg) : arg)).join(" ")} @${path.basename(call.cwd)}`);
}

export async function rawRequest(socketPath: string, payload: string): Promise<{ ok: boolean; error?: string; message?: string; result?: unknown }> {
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

export function request(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ v: 1, secret, ...fields })}\n`;
}

export function asInput(stack: StackDefinition): StackDefinitionInput {
  const { kind: _kind, target: _target, project: _project, problem: _problem, ...input } = stack;
  return input;
}

export async function waitForOperation(harness: Harness, id: string): Promise<StackOperationPage> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const page = await harness.client.operation(id, 0);
    if (page.state !== "running") return page;
    if (Date.now() > deadline) throw new Error(`operation ${id} never finished: ${page.lines.map((line) => line.text).join("\n")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The helper's command line, against the same config and state. */
export function cliFor(harness: () => Harness) {
  return (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    run("python3", [helperPath, "--config", harness().configPath, ...args], { env: harness().env }).then(
      (result) => ({ code: 0, ...result }),
      (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr })
    );
}
