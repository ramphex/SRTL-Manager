import { eq } from "drizzle-orm";
import type { Db, DbExecutor } from "../db/database";
import { nowIso, setSetting } from "../db/database";
import * as schema from "../db/schema";
import { stackOperationLabels, type StackHelperStatus, type StackHoldState, type StackOperationAction } from "../../shared/stacks";
import { StackHelperError, type StackHelper } from "./stackHelper";
import type { RequiredMountMonitor } from "./requiredMounts";

/**
 * SRTL's own record that it is about to change a stack it depends on. It is written before the
 * helper is asked to act, so the worker has paused its file work before a mount goes away, and it
 * runs out on its own in case SRTL never gets to clear it.
 */
export const stackHoldSettingKey = "stacks.hold";
export const stackHoldLifetimeMs = 30 * 60_000;

export interface StoredStackHold {
  action: StackOperationAction;
  stack: string | null;
  label: string;
  since: string;
  until: string;
}

export async function setStackHold(db: Db, hold: Pick<StoredStackHold, "action" | "stack" | "label">, now = Date.now()): Promise<void> {
  await setSetting(db, stackHoldSettingKey, { ...hold, since: new Date(now).toISOString(), until: new Date(now + stackHoldLifetimeMs).toISOString() } satisfies StoredStackHold);
}

export async function clearStackHold(db: Db): Promise<void> {
  await db.delete(schema.appSettings).where(eq(schema.appSettings.key, stackHoldSettingKey));
}

export async function readStackHold(db: Db | DbExecutor, now = Date.now()): Promise<StoredStackHold | null> {
  const [row] = await (db as Db).select().from(schema.appSettings).where(eq(schema.appSettings.key, stackHoldSettingKey)).limit(1);
  if (!row) return null;
  try {
    const hold = JSON.parse(row.value) as Partial<StoredStackHold>;
    const until = typeof hold.until === "string" ? Date.parse(hold.until) : Number.NaN;
    if (!Number.isFinite(until) || until <= now) return null;
    return {
      action: (hold.action ?? "unknown") as StackOperationAction,
      stack: typeof hold.stack === "string" ? hold.stack : null,
      label: typeof hold.label === "string" ? hold.label : "a stack",
      since: typeof hold.since === "string" ? hold.since : nowIso(),
      until: hold.until as string
    };
  } catch {
    // Unreadable means someone wrote it by hand; holding is the safe reading.
    return { action: "unknown", stack: null, label: "a stack", since: nowIso(), until: new Date(now + 60_000).toISOString() };
  }
}

function storedHoldReason(hold: StoredStackHold): string {
  const action = stackOperationLabels[hold.action] ?? "Stack action";
  return hold.stack ? `${action} of ${hold.label} in progress` : `${action} in progress`;
}

const stateWords: Record<string, string> = { starting: "starting", partial: "partly down", down: "down", unknown: "in an unknown state" };

/** Why the helper's answer means SRTL must wait, or null when every stack SRTL depends on is up. */
export function holdReasonFromStatus(status: StackHelperStatus): string | null {
  const depended = status.stacks.filter((stack) => stack.srtlDepends);
  const operation = status.operation;
  if (operation && operation.state === "running" && operation.action !== "start") {
    const target = operation.stack ? depended.find((stack) => stack.name === operation.stack) : null;
    if (!operation.stack || target) {
      const action = stackOperationLabels[operation.action] ?? "Stack action";
      return target ? `${action} of ${target.label} in progress` : `${action} in progress`;
    }
  }
  const notUp = depended.find((stack) => stack.state !== "up");
  if (notUp) return `${notUp.label} is ${stateWords[notUp.state] ?? notUp.state}`;
  return null;
}

export const helperSilentReason = "The stack helper is not answering, so SRTL cannot tell whether its storage is up";
export const helperRefusedReason = "SRTL cannot read the stack helper's status, so it cannot tell whether its storage is up";

/** Why a failed status holds SRTL's file work, or null when no helper is set up. */
function holdReasonFromError(error: unknown): string | null {
  if (!(error instanceof StackHelperError) || error.problem !== "not_configured") return helperSilentReason;
  return error.absent ? null : helperRefusedReason;
}

/**
 * Whether SRTL holds its scans, copies and purges now. Holds while its own record of a stack
 * action is current, while a required mount is down, while a stack it depends on is not up, and
 * while the installed helper does not answer or refuses SRTL's secret. With no required mounts and the helper off or never
 * set up, nothing is held.
 */
export async function evaluateStackHold(
  db: Db,
  helper: StackHelper | null,
  status?: () => Promise<StackHelperStatus>,
  mounts?: RequiredMountMonitor | null
): Promise<StackHoldState> {
  const stored = await readStackHold(db);
  if (stored) return { held: true, reason: storedHoldReason(stored) };
  const mountReason = mounts ? await mounts.reason() : null;
  if (mountReason) return { held: true, reason: mountReason };
  if (!helper) return { held: false, reason: null };
  try {
    const reason = holdReasonFromStatus(await (status ?? (() => helper.status()))());
    return { held: reason !== null, reason };
  } catch (error) {
    const reason = holdReasonFromError(error);
    return { held: reason !== null, reason };
  }
}

export interface StackHoldMonitorOptions {
  /** How long one answer from the helper is reused. */
  statusTtlMs?: number;
  /** How long SRTL's own record is reused. */
  storedTtlMs?: number;
  now?: () => number;
  onChange?: (reason: string | null) => void;
  /** SRTL's required mounts, checked directly; works with stack management off. */
  mounts?: RequiredMountMonitor | null;
}

/**
 * The worker's view of the hold, asked before every claim and twice a second by every running job,
 * so the helper is asked at most once per `statusTtlMs`, the database once per `storedTtlMs`, and
 * the required mounts as often as their monitor allows. `fresh` asks everything again, for the last
 * look before a scan writes its results.
 */
export class StackHoldMonitor {
  private readonly statusTtlMs: number;
  private readonly storedTtlMs: number;
  private readonly now: () => number;
  private statusCache: { at: number; reason: string | null } | null = null;
  private storedCache: { at: number; reason: string | null } | null = null;
  private statusInFlight: Promise<string | null> | null = null;
  private lastReason: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly helper: StackHelper | null,
    private readonly options: StackHoldMonitorOptions = {}
  ) {
    this.statusTtlMs = options.statusTtlMs ?? 10_000;
    this.storedTtlMs = options.storedTtlMs ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  /** The reason SRTL's file work waits, or null. */
  async reason(options: { fresh?: boolean } = {}): Promise<string | null> {
    if (options.fresh) this.invalidate();
    const reason = (await this.storedReason()) ?? (await this.mountReason(options.fresh === true)) ?? (await this.statusReason());
    if (reason !== this.lastReason) {
      this.lastReason = reason;
      this.options.onChange?.(reason);
    }
    return reason;
  }

  /** Forgets cached answers, so the next call asks again. */
  invalidate(): void {
    this.statusCache = null;
    this.storedCache = null;
  }

  private async mountReason(fresh: boolean): Promise<string | null> {
    const mounts = this.options.mounts;
    if (!mounts?.configured) return null;
    try {
      return await mounts.reason({ fresh });
    } catch {
      return "SRTL could not check its required mounts";
    }
  }

  private async storedReason(): Promise<string | null> {
    const now = this.now();
    if (this.storedCache && now - this.storedCache.at < this.storedTtlMs) return this.storedCache.reason;
    const stored = await readStackHold(this.db, now);
    const reason = stored ? storedHoldReason(stored) : null;
    this.storedCache = { at: now, reason };
    return reason;
  }

  private async statusReason(): Promise<string | null> {
    const helper = this.helper;
    if (!helper) return null;
    const now = this.now();
    if (this.statusCache && now - this.statusCache.at < this.statusTtlMs) return this.statusCache.reason;
    this.statusInFlight ??= (async () => {
      try {
        return holdReasonFromStatus(await helper.status());
      } catch (error) {
        return holdReasonFromError(error);
      }
    })().then((reason) => {
      this.statusCache = { at: this.now(), reason };
      return reason;
    }).finally(() => {
      this.statusInFlight = null;
    });
    return this.statusInFlight;
  }
}
