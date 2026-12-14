/** One of SRTL's required mounts (SRTL_REQUIRED_MOUNTS) as it was last checked. */
export interface RequiredMountStatus {
  path: string;
  /** A folder under the mount that must exist and hold at least one entry, or null. */
  sentinel: string | null;
  up: boolean;
  /** A short reason when the mount is down, such as "Not mounted" or "Not answering". */
  problem: string | null;
  checkedAt: string;
  /** The stack whose helper checks cover this path, on the Stacks page; null when none does. */
  stack?: string | null;
}

/** What the dashboard's health answer says about the required mounts. */
export interface RequiredMountsHealth {
  configured: number;
  down: number;
  /** Each mount's state; only for people who may manage settings. */
  mounts?: RequiredMountStatus[];
}
