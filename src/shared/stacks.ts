import type { JobType } from "./types";
import type { RequiredMountStatus } from "./mounts";

/** What srtl-stack-helper reports for one container, or for the unit of a systemd stack. */
export interface StackContainer {
  service: string;
  name: string;
  /** Docker's state (running, exited, ...) or systemd's (active, inactive, ...). */
  status: string;
  health: string | null;
  exitCode: number | null;
  image: string | null;
  startedAt: string | null;
  /** True when the registry serves a newer image for this tag; null when unknown or not checked yet. */
  newerImage: boolean | null;
  /** Why newerImage is null: "pinned" for an image fixed to a digest, "unknown" when the registry did not say. */
  updateNote: string | null;
}

export type StackState = "up" | "starting" | "partial" | "down" | "unknown";

export interface StackRecord {
  name: string;
  label: string;
  kind: "compose" | "systemd";
  gate: boolean;
  /** SRTL pauses its file work while this stack is not up. */
  srtlDepends: boolean;
  /** The stack SRTL itself runs in. */
  self: boolean;
  /** Stopped by an ordered stop of everything. */
  downAll: boolean;
  state: StackState;
  problem: string | null;
  containers: StackContainer[];
  /** The paths the helper's mount checks for this stack look at. Missing from helpers before 1.1. */
  mounts?: string[];
}

export type StackOperationAction = "start" | "stop" | "restart" | "update" | "up-all" | "down-all" | "boot" | "unknown";

export interface StackOperationSummary {
  id: string | null;
  action: StackOperationAction;
  stack: string | null;
  source: string;
  state: "running" | "succeeded" | "failed";
  startedAt: string | null;
  finishedAt?: string | null;
  result?: string | null;
}

export interface StackOperationPage extends StackOperationSummary {
  lines: Array<{ at: string; text: string }>;
  next: number;
}

export interface StackBootSettings {
  autostart: boolean;
  holdNextBoot: boolean;
}

export interface StackHelperStatus {
  helperVersion: string;
  /** The socket protocol the helper speaks. Every released helper reports it. */
  protocol?: number;
  docker: boolean;
  stacks: StackRecord[];
  updatesCheckedAt: string | null;
  checkedAt: string;
  operation: StackOperationSummary | null;
  boot: StackBootSettings;
  /** The secret SRTL's worker holds: "full" allows every action and is what helper 2.0 set up. Null when unknown. */
  workerSecret?: "full" | "status" | null;
}

/** Why SRTL is holding its file work, or null when it is not. */
export interface StackHoldState {
  held: boolean;
  reason: string | null;
}

export type StackHelperProblem = "not_configured" | "unreachable" | "rejected";

export interface StacksState {
  /** False when the helper's socket or secret file is not set up for this instance. */
  configured: boolean;
  problem: StackHelperProblem | null;
  message: string | null;
  status: StackHelperStatus | null;
  hold: StackHoldState;
  /** SRTL's required mounts (SRTL_REQUIRED_MOUNTS), each with the stack that holds it when the helper says. */
  mounts: RequiredMountStatus[];
  /** How the helper's version compares with what this SRTL needs, when the helper answered. */
  helper: StackHelperCompatibility | null;
}

/**
 * The helper this SRTL needs: the one published with the same release. Protocol 2 brought the stack list in
 * Settings and the helper's own update. A test keeps the version equal to the helper's HELPER_VERSION.
 */
export const stackHelperRequirement = { protocol: 2, version: "2.1.0" } as const;

export interface StackHelperCompatibility {
  version: string;
  protocol: number;
  requiredVersion: string;
  requiredProtocol: number;
  upToDate: boolean;
  /** The helper can fetch the helper of this SRTL's release itself (protocol 2 or newer). */
  canUpdate: boolean;
  /** One line, run as root on the host, that updates the helper to the one of this SRTL's release. */
  updateCommand: string;
  /** One line, run as root on the host, that gives SRTL's worker its status-only secret; null when it has it. */
  secretCommand: string | null;
}

/** What the helper answered to helper-update. */
export interface StackHelperUpdateResult {
  from: string;
  to: string;
  protocol: number;
  updated: boolean;
  restarting: boolean;
}

/** The installer attached to this SRTL's release. Safe to run again: it changes only what differs. */
export function stackHelperInstallCommand(appVersion: string): string {
  return `curl -fsSL https://github.com/ramphex/SRTL-Manager/releases/download/v${appVersion}/install-stack-helper.sh | sudo sh`;
}

/** Compares dotted version numbers (2.0.0, 1.12.1). Anything after a dash or plus is ignored. */
export function compareHelperVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[-+]/)[0]!.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}


export function stackHelperCompatibility(status: Pick<StackHelperStatus, "helperVersion" | "protocol" | "workerSecret">, appVersion: string): StackHelperCompatibility {
  const protocol = typeof status.protocol === "number" ? status.protocol : 1;
  const version = typeof status.helperVersion === "string" ? status.helperVersion : "unknown";
  const upToDate = protocol >= stackHelperRequirement.protocol && compareHelperVersions(version, stackHelperRequirement.version) >= 0;
  return {
    version,
    protocol,
    requiredVersion: stackHelperRequirement.version,
    requiredProtocol: stackHelperRequirement.protocol,
    upToDate,
    canUpdate: protocol >= 2,
    updateCommand: protocol >= 2 ? `sudo srtl-stack-helper self-update ${appVersion}` : stackHelperInstallCommand(appVersion),
    secretCommand: upToDate && status.workerSecret === "full" ? "sudo srtl-stack-helper setup" : null
  };
}

/** The limits the helper enforces on a saved stack list. SRTL checks the same before it asks. */
export const stackListLimits = { stacks: 40, mountChecks: 8, labelChars: 60, pathChars: 400, fstypeChars: 200, urlChars: 500 } as const;
export const stackNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const stackSourcePattern = /^(?:compose:[0-9a-f]{16}|systemd:[A-Za-z0-9@._:\\-]{1,200}\.(?:service|mount|automount))$/;

/** Control and invisible characters, which no label, folder or address needs. */
export const stackUnprintablePattern = /[\p{Cc}\p{Cs}\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

/** Why a URL check cannot use this address, in a few words, or null. The helper checks the same. */
export function stackUrlProblem(url: string): string | null {
  if (!/^https?:\/\//.test(url)) return "the URL check must start with http:// or https://";
  const match = /^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::([0-9]{1,5}))?(?:[/?#][\x21-\x7e]*)?$/.exec(url);
  const host = match?.[1] ?? "";
  if (!match || (host.startsWith("[") && !URL.canParse(`http://${host}/`))) return "the URL check is not a valid address";
  if (match[2] !== undefined && (Number(match[2]) < 1 || Number(match[2]) > 65535)) return "the URL check's port must be from 1 to 65535";
  return null;
}

export interface StackMountCheck {
  path: string;
  /** A regular expression the mount's filesystem type must match, or null for any. */
  fstype: string | null;
  /** The path itself must be the mount point. */
  mountpoint: boolean;
  notEmpty: boolean;
}

/** One stack as Settings edit it. The helper resolves `source` to the Compose folder or unit; `target` is shown only. */
export interface StackDefinition {
  name: string;
  label: string;
  source: string;
  kind: "compose" | "systemd";
  target: string;
  project: string | null;
  self: boolean;
  gate: boolean;
  srtlDepends: boolean;
  downAll: boolean;
  health: "healthy" | "running";
  url: string | null;
  mounts: StackMountCheck[];
  /** What keeps the helper from managing it as saved: a broken setting, or a folder others can write to. Helper 2.1 and later. */
  problem?: string | null;
}

/** What SRTL sends to save a stack: everything but the parts the helper fills in from `source`. */
export type StackDefinitionInput = Omit<StackDefinition, "kind" | "target" | "project" | "problem">;

export interface StackList {
  /** Changes with every save; a save made from an older read is refused. */
  revision: string;
  stacks: StackDefinition[];
  importedFrom: string | null;
  importedAt: string | null;
  savedAt: string | null;
  /** Set when the helper's saved list cannot be read and it fell back to another. */
  problem: string | null;
  limits: { stacks: number; mountChecks: number };
}

/** A Compose project or systemd unit the helper found and may manage. */
export interface StackCandidate {
  id: string;
  kind: "compose" | "systemd";
  project: string | null;
  /** The Compose folder, or the unit name. */
  target: string;
  running: number | null;
  total: number | null;
  /** The unit's state, for a systemd candidate. */
  state: string | null;
  /** The stack in the list that already uses it. */
  usedBy: string | null;
  /** Why the helper will not manage it. Helper 2.1 and later. */
  problem?: string | null;
}

export interface StackCandidates {
  docker: boolean;
  systemd: boolean;
  allowedRoots: string[];
  candidates: StackCandidate[];
  checkedAt: string;
}

/** Settings > Stacks: the saved list and what can be added, or why neither is there. */
export interface StackListSettings {
  configured: boolean;
  problem: StackHelperProblem | null;
  message: string | null;
  helper: StackHelperCompatibility | null;
  list: StackList | null;
  candidates: StackCandidates | null;
  candidatesError: string | null;
}

/** The most log lines SRTL asks the helper for, and the default. The helper enforces the same caps. */
export const stackLogMaxLines = 2000;
export const stackLogDefaultLines = 200;

export interface StackLogLine {
  /** When the line was written, in UTC, or null when the line carried no time. */
  at: string | null;
  text: string;
}

/** The last lines of one container of a stack, or of a systemd stack's unit. */
export interface StackLogs {
  stack: string;
  container: string;
  /** Everything this stack's logs can be read from: its containers, or its unit. */
  containers: string[];
  lines: StackLogLine[];
  /** True when the helper's size cap dropped older lines. */
  truncated: boolean;
  checkedAt: string;
}

export interface StackUsage {
  name: string;
  /** Percent of one CPU core, so a busy container on several cores goes past 100. Null when unknown. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  /** Null when there is no limit below the host's memory. */
  memoryLimitBytes: number | null;
}

export interface StackStats {
  checkedAt: string;
  /** False when Docker did not answer, so compose stacks have no figures. */
  docker: boolean;
  host: { memoryTotalBytes: number; memoryUsedBytes: number; swapTotalBytes: number; swapUsedBytes: number } | null;
  stacks: Array<StackUsage & { containers: StackUsage[] }>;
}

/** What would be interrupted by stopping, restarting or updating a stack. */
export interface StackImpact {
  runningCopies: number;
  /** Running jobs SRTL pauses while a stack it depends on is down. */
  pausedJobs: Array<{ id: number; type: JobType }>;
  /** Active Now Playing streams, or null when the media servers could not be asked in time. */
  activeStreams: number | null;
}

export const stackActions = ["start", "stop", "restart", "update"] as const;
export type StackAction = (typeof stackActions)[number];

/**
 * Jobs that read or change files under the library roots. They wait while a stack SRTL depends on
 * is down, so a missing mount is never read as missing files. Watch sync and database backups go on.
 */
export const stackHeldJobTypes: readonly JobType[] = ["scan", "audit", "copy", "symlink_cleanup", "orphan_purge", "orphan_restore", "partial_copy_discard", "path_migration", "arr_disk_check"];

export function isStackHeldJobType(type: JobType): boolean {
  return stackHeldJobTypes.includes(type);
}

export const stackOperationLabels: Record<StackOperationAction, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
  update: "Update",
  "up-all": "Ordered start",
  "down-all": "Ordered stop",
  boot: "Boot start",
  unknown: "Stack action"
};
