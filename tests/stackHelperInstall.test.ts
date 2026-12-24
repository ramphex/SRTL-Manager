import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SocketStackHelper } from "../src/server/lib/stackHelper";
import { stackHelperRequirement } from "../src/shared/stacks";

// The installer, `setup`, `boot enable|disable`, `self-update`, `uninstall` and the helper-update socket
// action, all in a scratch root (SRTL_STACK_HELPER_ROOT) with fake docker and systemctl, and releases
// served from a loopback port (SRTL_STACK_HELPER_TEST_RELEASES).

const repoRoot = path.resolve(import.meta.dirname, "..");
const helperDir = path.join(repoRoot, "host", "stack-helper");
const helperPath = path.join(helperDir, "srtl-stack-helper");
const installerPath = path.join(helperDir, "install.sh");
const fixtures = path.join(repoRoot, "tests", "stackHelperFixtures");
const release = "0.1.9";

function pythonOk(): boolean {
  const result = spawnSync("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)"]);
  return result.status === 0 && spawnSync("curl", ["--version"]).status === 0;
}
const runnable = process.platform !== "win32" && pythonOk();

interface Scratch {
  base: string;
  root: string;
  srtl: string;
  bin: string;
  statePath: string;
  callsPath: string;
  env: NodeJS.ProcessEnv;
  releases: Map<string, Buffer>;
  server: http.Server;
  url: string;
  children: ChildProcess[];
}

const scratches: Scratch[] = [];

afterEach(async () => {
  for (const scratch of scratches.splice(0)) {
    for (const child of scratch.children) if (child.exitCode === null) child.kill("SIGTERM");
    await new Promise((resolve) => scratch.server.close(resolve));
    await fs.rm(scratch.base, { recursive: true, force: true });
  }
});

const originalEnv = "SRTL_IMAGE=example/srtl:1\nSRTL_UID=1000\nSRTL_GID=1000\n# SRTL_STACKS=false\n";

async function makeScratch(options: { override?: boolean; env?: string } = {}): Promise<Scratch> {
  // Short, because the socket path must fit in 104 bytes on macOS.
  const base = await fs.realpath(await fs.mkdtemp("/tmp/srtl-hi-"));
  const root = path.join(base, "root");
  const srtl = path.join(base, "srtl");
  const bin = path.join(base, "bin");
  await fs.mkdir(root);
  await fs.mkdir(srtl);
  await fs.mkdir(bin);
  for (const tool of ["docker", "systemctl", "journalctl"]) await fs.symlink(path.join(fixtures, `fake-${tool}`), path.join(bin, tool));
  await fs.writeFile(path.join(srtl, "docker-compose.yml"), "services:\n  api: {}\n  worker: {}\n");
  if (options.override) await fs.writeFile(path.join(srtl, "docker-compose.override.yml"), "services:\n  api: {}\n");
  await fs.writeFile(path.join(srtl, ".env"), options.env ?? originalEnv, { mode: 0o600 });
  const statePath = path.join(base, "fake-state.json");
  await fs.writeFile(statePath, JSON.stringify({ daemon: true, units: {}, stacks: { [srtl]: { services: ["api", "worker"], containers: [] } } }));
  const callsPath = path.join(base, "calls.jsonl");
  const releases = new Map<string, Buffer>();
  const server = http.createServer((request, response) => {
    const body = releases.get(request.url ?? "");
    if (!body) {
      response.writeHead(404).end("Not Found");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/octet-stream" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    FAKE_DOCKER_STATE: statePath,
    FAKE_DOCKER_CALLS: callsPath,
    SRTL_STACK_HELPER_ROOT: root,
    SRTL_STACK_HELPER_TEST_RELEASES: url,
    SRTL_STACK_HELPER_TEST_TRUSTED: base,
    PYTHONDONTWRITEBYTECODE: "1"
  };
  delete env.SRTL_STACK_HELPER_CONFIG;
  const scratch = { base, root, srtl, bin, statePath, callsPath, env, releases, server, url, children: [] };
  scratches.push(scratch);
  return scratch;
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Publishes a release the way the release workflow does: the helper, the stamped installer and SHA256SUMS. */
async function publish(scratch: Scratch, version: string, helper?: Buffer, sums?: string): Promise<void> {
  const helperData = helper ?? (await fs.readFile(helperPath));
  const installer = Buffer.from((await fs.readFile(installerPath, "utf8")).replace(/^RELEASE="__SRTL_RELEASE__"$/m, `RELEASE="${version}"`));
  expect(installer.toString()).toContain(`RELEASE="${version}"`);
  const sumsText = sums ?? `${sha256(helperData)}  srtl-stack-helper\n${sha256(installer)}  install-stack-helper.sh\n`;
  scratch.releases.set(`/download/v${version}/srtl-stack-helper`, helperData);
  scratch.releases.set(`/download/v${version}/install-stack-helper.sh`, installer);
  scratch.releases.set(`/download/v${version}/SHA256SUMS`, Buffer.from(sumsText));
}

async function helperWithVersion(version: string): Promise<Buffer> {
  const text = await fs.readFile(helperPath, "utf8");
  return Buffer.from(text.replace(/^HELPER_VERSION = "[^"]+"$/m, `HELPER_VERSION = "${version}"`));
}

/** Async, so the release server in this process can answer while it runs. */
function run(scratch: Scratch, command: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    // Detached: a session of its own has no terminal to ask on, as when a script runs the installer.
    const child = spawn(command, args, { env: scratch.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, output });
    });
  });
}

/** The one-liner from the docs, against the scratch release server. */
function installFromRelease(scratch: Scratch, version = release): Promise<{ code: number; output: string }> {
  return run(scratch, "sh", ["-c", `curl -fsSL "${scratch.url}/download/v${version}/install-stack-helper.sh" | sh -s -- --srtl-dir "${scratch.srtl}"`]);
}

function installed(scratch: Scratch, ...args: string[]): Promise<{ code: number; output: string }> {
  return run(scratch, "python3", [path.join(scratch.root, "usr/local/sbin/srtl-stack-helper"), ...args]);
}

async function calls(scratch: Scratch): Promise<string[]> {
  const text = await fs.readFile(scratch.callsPath, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; cwd: string })
    .filter((call) => !["is-active", "is-enabled", "show"].includes(call.args[1] ?? "") && call.args[1] !== "version" && !["ps", "inspect"].includes(call.args[0]!))
    .map((call) => `${call.args.join(" ")}${call.args[0] === "compose" ? ` @${path.basename(call.cwd)}` : ""}`);
}

function rawRequest(socketPath: string, payload: string): Promise<{ ok: boolean; error?: string; message?: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let text = "";
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk) => {
      text += chunk.toString();
      if (text.includes("\n")) {
        socket.destroy();
        resolve(JSON.parse(text.slice(0, text.indexOf("\n"))) as { ok: boolean; error?: string; message?: string });
      }
    });
    socket.on("error", reject);
  });
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  );
}

async function filesUnder(folder: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else found.push(path.relative(folder, full));
    }
  };
  await walk(folder);
  return found.sort();
}

describe.skipIf(!runnable)("installing srtl-stack-helper", () => {
  it("keeps SRTL's required helper version equal to the helper's own", async () => {
    const text = await fs.readFile(helperPath, "utf8");
    expect(text).toMatch(new RegExp(`^HELPER_VERSION = "${stackHelperRequirement.version.replace(/\./g, "\\.")}"$`, "m"));
    expect(text).toMatch(new RegExp(`^PROTOCOL_VERSION = ${stackHelperRequirement.protocol}$`, "m"));
  });

  it("installs from a release with one command, changes nothing the second time, and uninstalls back to the start", async () => {
    const scratch = await makeScratch();
    await publish(scratch, release);
    const first = await installFromRelease(scratch);
    expect(first.code, first.output).toBe(0);
    expect(first.output).toContain("sha256 matches SHA256SUMS");
    expect(first.output).toContain("The ordered start at boot stays off");

    // The helper, its config, its secret and its service.
    const sbin = path.join(scratch.root, "usr/local/sbin/srtl-stack-helper");
    expect(await fs.readFile(sbin)).toEqual(await fs.readFile(helperPath));
    expect((await fs.stat(sbin)).mode & 0o777).toBe(0o755);
    const config = await fs.readFile(path.join(scratch.root, "etc/srtl-stack-helper/config.toml"), "utf8");
    expect(config).toMatch(/^socket_group = 1000$/m);
    expect(config).not.toContain("[[stack]]");
    const secretFile = path.join(scratch.root, "etc/srtl-stack-helper/secret");
    expect((await fs.stat(secretFile)).mode & 0o777).toBe(0o640);
    expect((await fs.readFile(secretFile, "utf8")).trim().length).toBeGreaterThanOrEqual(32);
    expect(await fs.readFile(path.join(scratch.root, "etc/systemd/system/srtl-stack-helper.service"), "utf8")).toBe(await fs.readFile(path.join(helperDir, "srtl-stack-helper.service"), "utf8"));
    expect(await exists(path.join(scratch.root, "etc/systemd/system/srtl-stack-boot.service"))).toBe(false);
    expect(await exists(path.join(scratch.root, "etc/systemd/system/docker.service.d"))).toBe(false);

    // SRTL: its own compose file untouched, a separate one for the helper, three lines in .env.
    expect(await fs.readFile(path.join(scratch.srtl, "docker-compose.yml"), "utf8")).toBe("services:\n  api: {}\n  worker: {}\n");
    const stacksCompose = await fs.readFile(path.join(scratch.srtl, "docker-compose.stacks.yml"), "utf8");
    const statusSecretFile = path.join(scratch.root, "etc/srtl-stack-helper/status-secret");
    for (const [service, file] of [["api", secretFile], ["worker", statusSecretFile]]) expect(stacksCompose).toContain(`  ${service}:\n    volumes:\n      - ${scratch.root}/run/srtl-stack-helper:/run/srtl-stack-helper:ro\n      - ${file}:/run/secrets/srtl-stack-helper:ro\n`);
    expect((await fs.stat(statusSecretFile)).mode & 0o777).toBe(0o640);
    expect((await fs.readFile(statusSecretFile, "utf8")).trim().length).toBeGreaterThanOrEqual(32);
    expect(await fs.readFile(statusSecretFile, "utf8")).not.toBe(await fs.readFile(secretFile, "utf8"));
    const env = await fs.readFile(path.join(scratch.srtl, ".env"), "utf8");
    expect(env.startsWith(originalEnv)).toBe(true);
    expect(env).toMatch(/^COMPOSE_FILE=docker-compose\.yml:docker-compose\.stacks\.yml$/m);
    expect(env).toMatch(/^SRTL_STACKS=true$/m);
    expect(env).toMatch(/^SRTL_STACK_HELPER_SECRET_FILE=\/run\/secrets\/srtl-stack-helper$/m);
    expect((await fs.stat(path.join(scratch.srtl, ".env"))).mode & 0o777).toBe(0o600);
    const backups = (await fs.readdir(scratch.srtl)).filter((name) => name.startsWith(".env.pre-stack-helper-"));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(scratch.srtl, backups[0]!), "utf8")).toBe(originalEnv);
    expect(await calls(scratch)).toEqual(["systemctl daemon-reload", "systemctl enable --now srtl-stack-helper.service", "compose up -d @srtl"]);

    // The installed config is valid as it stands.
    const valid = await installed(scratch, "validate-config");
    expect(valid.code, valid.output).toBe(0);
    expect(valid.output).toContain("stacks: none yet");

    // Again: nothing changes, SRTL is not restarted, the secret stays.
    const secretBefore = await fs.readFile(secretFile, "utf8");
    await fs.rm(scratch.callsPath);
    const second = await installFromRelease(scratch);
    expect(second.code, second.output).toBe(0);
    expect(second.output).toContain("Nothing to change");
    expect(await fs.readFile(secretFile, "utf8")).toBe(secretBefore);
    expect(await fs.readFile(path.join(scratch.srtl, ".env"), "utf8")).toBe(env);
    expect(await calls(scratch)).toEqual(["systemctl enable srtl-stack-helper.service"]);

    // Uninstall: .env as it was, the helper's files gone, SRTL applied again.
    await fs.rm(scratch.callsPath);
    const removed = await installed(scratch, "uninstall", "--yes");
    expect(removed.code, removed.output).toBe(0);
    expect(await fs.readFile(path.join(scratch.srtl, ".env"), "utf8")).toBe(originalEnv);
    expect(await exists(path.join(scratch.srtl, "docker-compose.stacks.yml"))).toBe(false);
    expect(await filesUnder(scratch.root)).toEqual([]);
    expect(await calls(scratch)).toEqual([
      "compose up -d @srtl",
      "systemctl disable --now srtl-stack-boot.service",
      "systemctl disable --now srtl-stack-helper.service",
      "systemctl daemon-reload"
    ]);
  });

  it("installs nothing when the helper does not match SHA256SUMS, or the release has no helper", async () => {
    const scratch = await makeScratch();
    await publish(scratch, release, await helperWithVersion("6.6.6"), `${"0".repeat(64)}  srtl-stack-helper\n`);
    const tampered = await installFromRelease(scratch);
    expect(tampered.code).not.toBe(0);
    expect(tampered.output).toContain("does not match SHA256SUMS");
    // A release with the installer but no helper.
    await publish(scratch, "0.1.8");
    scratch.releases.delete("/download/v0.1.8/srtl-stack-helper");
    const missing = await installFromRelease(scratch, "0.1.8");
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain("could not download");
    expect(await filesUnder(scratch.root)).toEqual([]);
    expect(await fs.readFile(path.join(scratch.srtl, ".env"), "utf8")).toBe(originalEnv);
    expect(await calls(scratch)).toEqual([]);
  });

  it("refuses a folder that is not SRTL's, and a copy of the script without a release", async () => {
    const scratch = await makeScratch({ env: "SOMETHING=1\n" });
    const noGid = await run(scratch, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", scratch.srtl]);
    expect(noGid.code).not.toBe(0);
    expect(noGid.output).toContain("no numeric SRTL_GID");
    const plain = await run(scratch, "sh", [installerPath, "--srtl-dir", scratch.srtl]);
    expect(plain.code).not.toBe(0);
    expect(plain.output).toContain("has no release in it");
    expect(await filesUnder(scratch.root)).toEqual([]);
  });

  it("keeps the override file and an existing COMPOSE_FILE, and gives them back on uninstall", async () => {
    const withOverride = await makeScratch({ override: true });
    expect((await run(withOverride, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", withOverride.srtl])).code).toBe(0);
    expect(await fs.readFile(path.join(withOverride.srtl, ".env"), "utf8")).toMatch(/^COMPOSE_FILE=docker-compose\.yml:docker-compose\.override\.yml:docker-compose\.stacks\.yml$/m);

    const ownList = `${originalEnv}COMPOSE_FILE=docker-compose.yml:extra.yml\nSRTL_STACKS=false\n`;
    const custom = await makeScratch({ env: ownList });
    const result = await run(custom, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", custom.srtl, "--no-restart"]);
    expect(result.code, result.output).toBe(0);
    const env = await fs.readFile(path.join(custom.srtl, ".env"), "utf8");
    expect(env).toMatch(/^COMPOSE_FILE=docker-compose\.yml:extra\.yml:docker-compose\.stacks\.yml$/m);
    expect(env).toMatch(/^SRTL_STACKS=true$/m);
    expect(env.match(/^SRTL_STACKS=/gm)).toHaveLength(1);
    expect(await calls(custom)).not.toContain("compose up -d @srtl");
    expect((await installed(custom, "uninstall", "--yes", "--no-restart")).code).toBe(0);
    expect(await fs.readFile(path.join(custom.srtl, ".env"), "utf8")).toBe(ownList);
  });

  it("turns the ordered start at boot on and off, writing Docker's drop-in from docker.service", async () => {
    const scratch = await makeScratch();
    expect((await run(scratch, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", scratch.srtl, "--no-restart"])).code).toBe(0);
    const dockerd = path.join(scratch.base, "usr-bin", "dockerd");
    await fs.mkdir(path.dirname(dockerd));
    // Like Docker 24 to 29: the help hides the deprecated flag, and an unknown flag fails even with --version.
    const fakeDockerd = (accepted: string) => `#!/bin/sh
version=
for arg in "$@"; do
  case "$arg" in
    --help) echo '  --debug'; exit 0 ;;
    --version) version=1 ;;
    ${accepted}) ;;
    *) echo "unknown flag: $arg" >&2; exit 125 ;;
  esac
done
[ -n "$version" ] || { echo started >> "${scratch.base}/dockerd-started"; exit 1; }
echo 'Docker version 29.0.0'
`;
    await fs.writeFile(dockerd, fakeDockerd("--restart=false"), { mode: 0o755 });
    const fragment = path.join(scratch.base, "docker.service");
    await fs.writeFile(fragment, `[Unit]\nDescription=Docker\n\n[Service]\nType=notify\n# ExecStart=/not/this\nExecStart=${dockerd} -H fd:// \\\n    --containerd=/run/containerd/containerd.sock\nExecReload=/bin/kill -s HUP $MAINPID\n`);
    const dropinDir = path.join(scratch.root, "etc/systemd/system/docker.service.d");
    const state = JSON.parse(await fs.readFile(scratch.statePath, "utf8")) as Record<string, unknown>;
    state.docker = { fragment, dropinDir };
    await fs.writeFile(scratch.statePath, JSON.stringify(state));
    await fs.rm(scratch.callsPath, { force: true });

    const enable = await installed(scratch, "boot", "enable");
    expect(enable.code, enable.output).toBe(0);
    expect(enable.output).toContain("takes effect at the next boot");
    const dropin = await fs.readFile(path.join(dropinDir, "zz-srtl-no-autostart.conf"), "utf8");
    expect(dropin).toContain(`[Service]\nExecStart=\nExecStart=${dockerd} -H fd:// --containerd=/run/containerd/containerd.sock --restart=false\n`);
    expect(await fs.readFile(path.join(scratch.root, "etc/systemd/system/srtl-stack-boot.service"), "utf8")).toBe(await fs.readFile(path.join(helperDir, "srtl-stack-boot.service"), "utf8"));
    expect(await calls(scratch)).toEqual(["systemctl daemon-reload", "systemctl enable srtl-stack-boot.service"]);
    const status = await installed(scratch, "boot", "status");
    expect(status.output).toContain("ordered start at boot: on");
    expect(status.output).toContain("matches docker.service");
    // Docker restarted nothing: enabling only changes what happens at the next boot.
    expect((await calls(scratch)).some((call) => call.includes("restart"))).toBe(false);

    await fs.rm(scratch.callsPath);
    const disable = await installed(scratch, "boot", "disable");
    expect(disable.code, disable.output).toBe(0);
    expect(await exists(dropinDir)).toBe(false);
    expect(await exists(path.join(scratch.root, "etc/systemd/system/srtl-stack-boot.service"))).toBe(false);
    expect(await calls(scratch)).toEqual(["systemctl disable srtl-stack-boot.service", "systemctl daemon-reload"]);

    // A Docker without --restart: nothing is written.
    await fs.writeFile(dockerd, fakeDockerd("--debug"), { mode: 0o755 });
    const refused = await installed(scratch, "boot", "enable");
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("does not accept --restart=false");
    expect(await exists(path.join(scratch.base, "dockerd-started"))).toBe(false);
    expect(await exists(dropinDir)).toBe(false);
    expect(await exists(path.join(scratch.root, "etc/systemd/system/srtl-stack-boot.service"))).toBe(false);

    // Docker already started with --restart=false by another drop-in: only the boot unit is added.
    const own = path.join(scratch.base, "own.conf");
    await fs.writeFile(own, `[Service]\nExecStart=\nExecStart=${dockerd} -H fd:// --restart=false\n`);
    state.docker = { fragment, dropinDir, dropins: [own] };
    await fs.writeFile(scratch.statePath, JSON.stringify(state));
    const already = await installed(scratch, "boot", "enable");
    expect(already.code, already.output).toBe(0);
    expect(already.output).toContain("already runs dockerd with --restart=false");
    expect(await exists(path.join(dropinDir, "zz-srtl-no-autostart.conf"))).toBe(false);
    expect(await exists(path.join(scratch.root, "etc/systemd/system/srtl-stack-boot.service"))).toBe(true);
  });

  it("updates itself from a release on the command line, after checking the sha256, and never downgrades", async () => {
    const scratch = await makeScratch();
    expect((await run(scratch, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", scratch.srtl, "--no-restart"])).code).toBe(0);
    const sbin = path.join(scratch.root, "usr/local/sbin/srtl-stack-helper");
    const original = await fs.readFile(sbin);

    await publish(scratch, "0.1.8", await helperWithVersion("2.1.1"), `${"1".repeat(64)}  srtl-stack-helper\n`);
    const tampered = await installed(scratch, "self-update", "0.1.8");
    expect(tampered.code).toBe(1);
    expect(tampered.output).toContain("does not match the sha256");
    expect(await fs.readFile(sbin)).toEqual(original);

    await publish(scratch, "0.1.7", await helperWithVersion("1.0.0"));
    const older = await installed(scratch, "self-update", "0.1.7");
    expect(older.code).toBe(1);
    expect(older.output).toContain("older than the installed");
    expect(await fs.readFile(sbin)).toEqual(original);

    expect((await installed(scratch, "self-update", "../../etc")).code).toBe(1);
    expect((await installed(scratch, "self-update", "0.2.0")).output).toContain("is not published");

    const newer = await helperWithVersion("2.1.1");
    await publish(scratch, release, newer);
    await fs.rm(scratch.callsPath, { force: true });
    const updated = await installed(scratch, "self-update", release);
    expect(updated.code, updated.output).toBe(0);
    expect(updated.output).toContain("updated: 2.1.0 -> 2.1.1");
    expect(await fs.readFile(sbin)).toEqual(newer);
    expect(await fs.readdir(path.join(scratch.root, "var/lib/srtl-stack-helper/backups"))).toContain("srtl-stack-helper-2.1.0");
    // The fake reports the service as running after setup, so it is restarted onto the new file.
    expect(await calls(scratch)).toEqual(["systemctl restart srtl-stack-helper.service"]);
    expect((await installed(scratch, "version")).output).toContain("srtl-stack-helper 2.1.1");
  });

  it("updates itself when SRTL asks over the socket, taking nothing from the request but a release version", async () => {
    const scratch = await makeScratch();
    expect((await run(scratch, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", scratch.srtl, "--no-restart"])).code).toBe(0);
    const sbin = path.join(scratch.root, "usr/local/sbin/srtl-stack-helper");
    const child = spawn("python3", [sbin, "serve"], { env: scratch.env, stdio: ["ignore", "pipe", "pipe"] });
    scratch.children.push(child);
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const deadline = Date.now() + 10_000;
    while (!output.includes("listening on")) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`helper did not start: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const client = new SocketStackHelper({ socketPath: path.join(scratch.root, "run/srtl-stack-helper/helper.sock"), secretFile: path.join(scratch.root, "etc/srtl-stack-helper/secret") }, 30_000);
    expect(await client.status()).toMatchObject({ helperVersion: "2.1.0", protocol: 2 });

    // Only a release version, only on protocol 2, and nothing besides it.
    const secret = (await fs.readFile(path.join(scratch.root, "etc/srtl-stack-helper/secret"), "utf8")).trim();
    const socketPath = path.join(scratch.root, "run/srtl-stack-helper/helper.sock");
    for (const [payload, message] of [
      [{ v: 2, action: "helper-update", version: release, url: "https://example.invalid/helper" }, "Unknown field"],
      [{ v: 2, action: "helper-update", version: release, repository: "someone/else" }, "Unknown field"],
      [{ v: 1, action: "helper-update", version: release }, "Unknown action"],
      [{ v: 2, action: "helper-update", version: "../../tmp" }, "not a release version"],
      [{ v: 2, action: "helper-update", version: "latest" }, "not a release version"],
      [{ v: 2, action: "helper-update" }, "not a release version"]
    ] as const) {
      const answer = await rawRequest(socketPath, `${JSON.stringify({ secret, ...payload })}\n`);
      expect(answer, JSON.stringify(payload)).toMatchObject({ ok: false, error: "bad_request" });
      expect(answer.message).toContain(message);
    }
    // Not published: nothing changes.
    await expect(client.updateHelper("0.2.0")).rejects.toMatchObject({ code: "not_published" });
    expect(await fs.readFile(sbin)).toEqual(await fs.readFile(helperPath));
    const newer = await helperWithVersion("2.1.1");
    await publish(scratch, release, newer);
    await fs.rm(scratch.callsPath, { force: true });
    const result = await client.updateHelper(release);
    expect(result).toEqual({ from: "2.1.0", to: "2.1.1", protocol: 2, updated: true, restarting: true });
    expect(await fs.readFile(sbin)).toEqual(newer);
    // systemd restarts it onto the new file, a moment after the answer.
    const restartBy = Date.now() + 5_000;
    while (!(await calls(scratch)).includes("systemctl restart --no-block srtl-stack-helper.service")) {
      if (Date.now() > restartBy) throw new Error(`no restart: ${(await calls(scratch)).join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 30_000);

  it("moves an install from helper 2.0 to a status-only secret for the worker, with one command and no lost settings", async () => {
    const scratch = await makeScratch();
    const etc = path.join(scratch.root, "etc/srtl-stack-helper");
    const stacksCompose = path.join(scratch.srtl, "docker-compose.stacks.yml");
    expect((await run(scratch, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", scratch.srtl])).code).toBe(0);
    // As 2.0.0 left it: one secret, mounted into both services, and no folders chosen.
    await fs.rm(path.join(etc, "status-secret"));
    await fs.writeFile(stacksCompose, (await fs.readFile(stacksCompose, "utf8")).replaceAll("/status-secret:", "/secret:"));
    const config = (await fs.readFile(path.join(etc, "config.toml"), "utf8")).replace(/^allowed_roots = .*$/m, "allowed_roots = []");
    await fs.writeFile(path.join(etc, "config.toml"), config);
    const secretBefore = await fs.readFile(path.join(etc, "secret"), "utf8");
    const envBefore = await fs.readFile(path.join(scratch.srtl, ".env"), "utf8");
    await fs.rm(scratch.callsPath);

    // SRTL's folder comes from the record of the first setup.
    const moved = await installed(scratch, "setup");
    expect(moved.code, moved.output).toBe(0);
    const compose = await fs.readFile(stacksCompose, "utf8");
    expect(compose).toMatch(new RegExp(`  api:\\n(?:.*\\n){2}      - ${etc}/secret:`));
    expect(compose).toMatch(new RegExp(`  worker:\\n(?:.*\\n){2}      - ${etc}/status-secret:`));
    expect(await fs.readFile(path.join(etc, "secret"), "utf8")).toBe(secretBefore);
    expect(await fs.readFile(path.join(scratch.srtl, ".env"), "utf8")).toBe(envBefore);
    expect(await calls(scratch)).toContain("compose up -d @srtl");
    // The folders stay as they were, and the output says how to limit them.
    expect(await fs.readFile(path.join(etc, "config.toml"), "utf8")).toBe(config);
    expect(moved.output).toContain(`setup --allowed-roots ${scratch.base}`);
  });

  it("applies SRTL's compose file again while the worker still runs with the full secret", async () => {
    const scratch = await makeScratch();
    expect((await run(scratch, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", scratch.srtl, "--no-restart"])).code).toBe(0);
    const state = JSON.parse(await fs.readFile(scratch.statePath, "utf8")) as { stacks: Record<string, { containers: unknown[] }> };
    state.stacks[scratch.srtl]!.containers = ["api", "worker"].map((service) => ({ id: service, service, name: `srtl-${service}-1`, status: "running", sources: [path.join(scratch.root, "etc/srtl-stack-helper/secret")] }));
    await fs.writeFile(scratch.statePath, JSON.stringify(state));
    await fs.rm(scratch.callsPath, { force: true });
    const again = await installed(scratch, "setup");
    expect(again.code, again.output).toBe(0);
    expect(await calls(scratch)).toContain("compose up -d @srtl");
  });

  it.each(["sh", "dash"].filter((shell) => spawnSync(shell, ["-c", "true"]).status === 0))("installs from SRTL's folder with nothing passed and no terminal, under %s", async (shell) => {
    const scratch = await makeScratch();
    const result = await run(scratch, "sh", ["-c", `cd "${scratch.srtl}" && ${shell} "${installerPath}" --helper-file "${helperPath}" --no-restart`]);
    expect(result.code, result.output).toBe(0);
    expect(await exists(path.join(scratch.srtl, "docker-compose.stacks.yml"))).toBe(true);
  });

  it("limits Compose projects to folders: a default without a terminal, a flag, or an answer", async () => {
    const roots = async (scratch: Scratch) => /^allowed_roots = (.*)$/m.exec(await fs.readFile(path.join(scratch.root, "etc/srtl-stack-helper/config.toml"), "utf8"))?.[1];
    // No terminal: the folder SRTL's own folder is in.
    const plain = await makeScratch();
    expect((await run(plain, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", plain.srtl, "--no-restart"])).code).toBe(0);
    expect(await roots(plain)).toBe(JSON.stringify([plain.base]));

    // A flag: SRTL's folder is added when it is elsewhere. On an installed helper it changes that one line.
    const apps = path.join(plain.base, "apps");
    await fs.mkdir(apps);
    const configPath = path.join(plain.root, "etc/srtl-stack-helper/config.toml");
    await fs.appendFile(configPath, "poll = 7\n");
    const before = await fs.readFile(configPath, "utf8");
    await fs.rm(plain.callsPath, { force: true });
    const flagged = await run(plain, "sh", [installerPath, "--helper-file", helperPath, "--srtl-dir", plain.srtl, "--no-restart", "--allowed-roots", apps]);
    expect(flagged.code, flagged.output).toBe(0);
    expect(await fs.readFile(configPath, "utf8")).toBe(before.replace(/^allowed_roots = .*$/m, `allowed_roots = ["${apps}", "${plain.srtl}"]`));
    expect(await calls(plain)).toContain("systemctl restart srtl-stack-helper.service");
    for (const bad of ["relative", path.join(plain.base, "nope"), ","]) {
      const refused = await installed(plain, "setup", "--no-restart", "--allowed-roots", bad);
      expect(refused.code, bad).toBe(1);
    }

    // A terminal: it asks, and takes the answer.
    const asked = await makeScratch();
    const answerDir = path.join(asked.base, "compose");
    await fs.mkdir(answerDir);
    const terminal = `import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
seen = b""
sent = False
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    seen += data
    if not sent and b"SRTL may manage" in seen:
        os.write(fd, sys.argv[1].encode() + b"\\n")
        sent = True
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))`;
    const answered = await run(asked, "python3", ["-c", terminal, answerDir, "sh", installerPath, "--helper-file", helperPath, "--srtl-dir", asked.srtl, "--no-restart"]);
    expect(answered.code, answered.output).toBe(0);
    expect(answered.output).toContain(`separated by commas [${asked.base}]`);
    expect(await roots(asked)).toBe(`["${answerDir}", "${asked.srtl}"]`);
  });

  it("never leaves a copy of .env that others can read, not even for a moment", async () => {
    const scratch = await makeScratch();
    // The group may read .env itself; the backups are root's alone.
    await fs.chmod(path.join(scratch.srtl, ".env"), 0o640);
    // Looks at every other file made from .env each time Python opens, renames or changes the mode of anything.
    const watch = `import os, runpy, sys
folder, script = sys.argv[1], sys.argv[2]
sys.argv = sys.argv[2:]
busy = False
def hook(event, _args):
    global busy
    if busy or event not in ("open", "os.chmod", "os.chown", "os.rename", "os.utime", "os.setxattr", "shutil.copymode", "shutil.copystat"):
        return
    busy = True
    try:
        for name in os.listdir(folder):
            if ".env" in name and name != ".env":
                mode = os.stat(os.path.join(folder, name)).st_mode & 0o777
                if mode & 0o077 and not (name.endswith(".tmp") and mode == 0o640):
                    sys.__stdout__.write(f"READABLE {name} {mode:o}\\n")
    finally:
        busy = False
sys.addaudithook(hook)
os.umask(0o022)
runpy.run_path(script, run_name="__main__")`;
    const watched = (...args: string[]) => run(scratch, "python3", ["-c", watch, scratch.srtl, helperPath, ...args]);
    const installedNow = await watched("setup", "--srtl-dir", scratch.srtl, "--no-restart");
    expect(installedNow.code, installedNow.output).toBe(0);
    const removed = await watched("uninstall", "--yes", "--no-restart");
    expect(removed.code, removed.output).toBe(0);
    expect(installedNow.output + removed.output).not.toContain("READABLE");
    const copies = (await fs.readdir(scratch.srtl)).filter((name) => name.startsWith(".env."));
    expect(copies).toHaveLength(2);
    for (const copy of copies) expect((await fs.stat(path.join(scratch.srtl, copy))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(scratch.srtl, ".env"))).mode & 0o777).toBe(0o640);
  });
});
