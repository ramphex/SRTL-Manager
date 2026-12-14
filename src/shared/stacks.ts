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
  docker: boolean;
  stacks: StackRecord[];
  updatesCheckedAt: string | null;
  checkedAt: string;
  operation: StackOperationSummary | null;
  boot: StackBootSettings;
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
