import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { RequiredMountStatus } from "../../shared/mounts";

/** A mount SRTL's file work needs (SRTL_REQUIRED_MOUNTS). */
export interface RequiredMount {
  path: string;
  /** A folder under the mount that must exist and hold at least one entry, or null. */
  sentinel: string | null;
}

/**
 * Reads SRTL_REQUIRED_MOUNTS: a comma-separated list of absolute paths, each optionally followed by `:` and a
 * folder under it that must exist and not be empty, for example `/mnt/nas,/mnt/remote:library`.
 */
export function parseRequiredMounts(value: string | undefined): RequiredMount[] {
  const mounts: RequiredMount[] = [];
  for (const raw of (value ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const separator = entry.indexOf(":");
    const mountPath = (separator < 0 ? entry : entry.slice(0, separator)).trim();
    const sentinelText = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (!path.isAbsolute(mountPath)) throw new Error(`SRTL_REQUIRED_MOUNTS entries must be absolute paths: ${mountPath || entry}`);
    let sentinel: string | null = null;
    if (separator >= 0) {
      const parts = sentinelText.split("/").filter((part) => part !== "");
      if (!sentinelText || path.isAbsolute(sentinelText) || parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
        throw new Error(`SRTL_REQUIRED_MOUNTS: the folder after ${mountPath}: must be a folder inside it, such as library`);
      }
      sentinel = parts.join("/");
    }
    const resolved = path.resolve(mountPath);
    if (mounts.some((mount) => mount.path === resolved)) throw new Error(`SRTL_REQUIRED_MOUNTS names ${resolved} twice`);
    mounts.push({ path: resolved, sentinel });
  }
  return mounts;
}

/** How long one mount may take to answer before it counts as down. */
export const requiredMountTimeoutMs = 10_000;

/** Checks one mount and returns why it is down, or null when it is up. Must never hang past `timeoutMs`. */
export type MountProbe = (mount: RequiredMount, timeoutMs: number) => Promise<string | null>;

/**
 * Runs in a child process, so a hung NFS or FUSE mount can only ever block that child. The mount must be a real
 * mount point (a plain folder left behind by an unmounted share does not count), and the sentinel folder, when set,
 * must exist and list at least one entry. Reading /proc/self/mountinfo never touches the mount itself.
 * `assumeMounted` lists folders taken as mount points without looking, for tests that cannot mount anything.
 */
export function mountProbeScript(assumeMounted: readonly string[] = []): string {
  return `"use strict";\nconst assumeMounted = ${JSON.stringify(assumeMounted)};\n${probeBody}`;
}

const probeBody = String.raw`const fs = require("node:fs");
const path = require("node:path");
const [mountPath, sentinel] = JSON.parse(process.argv[1]);
const say = (problem) => process.stdout.write(JSON.stringify({ problem }));
const code = (error) => (error && (error.code || error.message)) || String(error);
const decode = (value) => value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));
function isMountPoint(real) {
  if (assumeMounted.includes(real)) return true;
  let info = null;
  try { info = fs.readFileSync("/proc/self/mountinfo", "utf8"); } catch {}
  if (info !== null) return info.split("\n").some((line) => { const fields = line.split(" "); return fields.length > 4 && path.resolve(decode(fields[4])) === real; });
  const here = fs.statSync(real);
  const parent = fs.statSync(path.dirname(real));
  return here.dev !== parent.dev || here.ino === parent.ino;
}
try {
  let real = null;
  try { real = fs.realpathSync(mountPath); } catch (error) { if (error && error.code === "ENOENT") say("Missing"); else throw error; }
  if (real === null) {}
  else if (!isMountPoint(real)) say("Not mounted");
  else if (!fs.statSync(real).isDirectory()) say("Not a folder");
  else if (sentinel) {
    let dir = null;
    try { dir = fs.opendirSync(path.join(real, sentinel)); } catch (error) { say(error && error.code === "ENOENT" ? sentinel + " is missing" : sentinel + " cannot be read (" + code(error) + ")"); }
    if (dir) {
      let entry = null;
      try { entry = dir.readSync(); } finally { dir.closeSync(); }
      say(entry ? null : sentinel + " is empty");
    }
  } else say(null);
} catch (error) {
  say("Cannot be read (" + code(error) + ")");
}
`;

export const notAnswering = "Not answering";

/**
 * A probe that checks each mount in a short-lived child process and kills it at the timeout. A child stuck in the
 * kernel on a dead mount may outlive the kill; until it exits, that mount is reported as not answering without
 * starting another child, so a hung mount never piles up processes. `script` replaces the check, for tests.
 */
export function childProcessMountProbe(options: { script?: string; execPath?: string } = {}): MountProbe {
  const script = options.script ?? mountProbeScript();
  const execPath = options.execPath ?? process.execPath;
  const stuck = new Map<string, ChildProcess>();
  return (mount, timeoutMs) =>
    new Promise((resolve) => {
      if (stuck.has(mount.path)) {
        resolve(notAnswering);
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(execPath, ["-e", script, JSON.stringify([mount.path, mount.sentinel])], { stdio: ["ignore", "pipe", "ignore"], env: {}, windowsHide: true });
      } catch (error) {
        resolve(`Could not be checked (${error instanceof Error ? error.message : String(error)})`);
        return;
      }
      stuck.set(mount.path, child);
      let output = "";
      let settled = false;
      const finish = (problem: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(problem);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(notAnswering);
      }, timeoutMs);
      timer.unref();
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (output.length < 4096) output += chunk;
      });
      child.on("error", (error) => {
        if (stuck.get(mount.path) === child) stuck.delete(mount.path);
        finish(`Could not be checked (${error.message})`);
      });
      child.on("close", () => {
        if (stuck.get(mount.path) === child) stuck.delete(mount.path);
        try {
          const parsed = JSON.parse(output) as { problem?: unknown };
          finish(parsed.problem === null ? null : typeof parsed.problem === "string" && parsed.problem ? parsed.problem.slice(0, 200) : "Could not be checked");
        } catch {
          finish("Could not be checked");
        }
      });
    });
}

function lowerFirst(text: string): string {
  return text ? text[0]!.toLowerCase() + text.slice(1) : text;
}

/** Why SRTL's file work waits for its mounts, or null when every one is up. */
export function requiredMountReason(statuses: RequiredMountStatus[]): string | null {
  const down = statuses.find((status) => !status.up);
  return down ? `Storage mount ${down.path} is down (${lowerFirst(down.problem ?? "down")})` : null;
}

export interface RequiredMountMonitorOptions {
  probe?: MountProbe;
  timeoutMs?: number;
  /** How long one round of checks is reused. */
  ttlMs?: number;
  now?: () => number;
}

/** Checks SRTL's required mounts, all at once, at most once per `ttlMs` unless asked for a fresh answer. */
export class RequiredMountMonitor {
  private readonly probe: MountProbe;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private cache: { at: number; statuses: RequiredMountStatus[] } | null = null;
  private inFlight: Promise<RequiredMountStatus[]> | null = null;

  constructor(readonly mounts: readonly RequiredMount[], options: RequiredMountMonitorOptions = {}) {
    this.probe = options.probe ?? childProcessMountProbe();
    this.timeoutMs = options.timeoutMs ?? requiredMountTimeoutMs;
    this.ttlMs = options.ttlMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  get configured(): boolean {
    return this.mounts.length > 0;
  }

  async statuses(options: { fresh?: boolean } = {}): Promise<RequiredMountStatus[]> {
    if (!this.configured) return [];
    if (!options.fresh && this.cache && this.now() - this.cache.at < this.ttlMs) return this.cache.statuses;
    this.inFlight ??= Promise.all(
      this.mounts.map(async (mount): Promise<RequiredMountStatus> => {
        let problem: string | null;
        try {
          problem = await this.probe(mount, this.timeoutMs);
        } catch (error) {
          problem = `Could not be checked (${error instanceof Error ? error.message : String(error)})`;
        }
        return { path: mount.path, sentinel: mount.sentinel, up: problem === null, problem, checkedAt: new Date(this.now()).toISOString() };
      })
    )
      .then((statuses) => {
        this.cache = { at: this.now(), statuses };
        return statuses;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  async reason(options: { fresh?: boolean } = {}): Promise<string | null> {
    return requiredMountReason(await this.statuses(options));
  }
}

export interface DeferredUntilMountsUp {
  /** True once the work has run successfully. */
  done(): boolean;
  stop(): void;
}

/**
 * Runs `work` once every required mount is up. With no required mounts, or all of them up now, it runs right away
 * and its error is thrown, as before; otherwise it runs at the first check that finds them up, and a failure is
 * retried at the next check. SRTL checks its storage paths this way, so a mount that is not there yet is never
 * taken for a moved storage root.
 */
export async function runOnceMountsUp(
  monitor: RequiredMountMonitor | null,
  work: () => Promise<void>,
  options: { pollMs?: number; onWaiting?: (reason: string) => void; onReady?: () => void; onError?: (error: unknown) => void } = {}
): Promise<DeferredUntilMountsUp> {
  const firstReason = monitor?.configured ? await monitor.reason({ fresh: true }) : null;
  if (!firstReason) {
    await work();
    return { done: () => true, stop: () => undefined };
  }
  options.onWaiting?.(firstReason);
  let finished = false;
  let running = false;
  const timer = setInterval(() => {
    if (finished || running) return;
    running = true;
    void (async () => {
      if (await monitor!.reason({ fresh: true })) return;
      await work();
      finished = true;
      clearInterval(timer);
      options.onReady?.();
    })()
      .catch((error: unknown) => options.onError?.(error))
      .finally(() => {
        running = false;
      });
  }, options.pollMs ?? 5_000);
  timer.unref();
  return { done: () => finished, stop: () => clearInterval(timer) };
}

/** The stack, from the helper's answer, whose mount checks cover a required mount: same path, or one inside the other. */
export function stackForMount(mountPath: string, stacks: ReadonlyArray<{ name: string; mounts?: string[] }>): string | null {
  const inside = (child: string, parent: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  let best: { name: string; length: number } | null = null;
  for (const stack of stacks) {
    for (const stackMount of stack.mounts ?? []) {
      if (inside(mountPath, stackMount) || inside(stackMount, mountPath)) {
        const length = path.relative(stackMount, mountPath) === "" ? Number.MAX_SAFE_INTEGER : stackMount.length;
        if (!best || length > best.length) best = { name: stack.name, length };
      }
    }
  }
  return best?.name ?? null;
}
