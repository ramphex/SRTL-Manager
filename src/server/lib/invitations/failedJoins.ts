import { and, asc, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { supportsInvites, type InviteServerKind } from "../../../shared/invitations";
import { nowIso, type Db } from "../../db/database";
import * as schema from "../../db/schema";
import { publicErrorMessage } from "../../errors";
import { loadMediaServers, mediaServerClientIdentifier, type MediaServerRecord } from "../mediaServers";
import { WatchSyncError } from "../watchSyncHttp";
import { inviteProviders, JoinRefused, type GrantProgress, type InviteProvider, type ProviderContext, type UndoOutcome } from "./providers";

/**
 * A join is written down before SRTL asks any server for anything, and stays marked until every server has answered.
 * So whatever stops it, there is a record of the account or share it may have left, and the worker undoes it.
 *
 * The marks are values of `pending_ref`, which a finished account never has: `joiningRef` while the join runs, and
 * `undoRef` once it has failed and is being undone.
 */
export const joiningRef = "srtl:joining";
export const undoRef = "srtl:undo";

/** A join still marked as running after this long was interrupted: its requests time out well before. */
export const joinStaleMs = 10 * 60_000;
/** A failed join is undone again every minute for its first hour, then every ten. The worker looks once a minute. */
const undoRetryMs = 50_000;
const undoRetryLaterMs = 10 * 60_000;
const undoRetryFastForMs = 60 * 60_000;
const undosPerSweep = 20;

const notUndoneYet = "This join did not finish and is being undone.";
const leftDisabled = "This join did not finish. SRTL found an account with this name afterwards and disabled it.";

export interface JoinLog {
  error(detail: Record<string, unknown>, message: string): void;
}

type AccountRow = typeof schema.inviteUserAccounts.$inferSelect;
type UserRow = typeof schema.inviteUsers.$inferSelect;

/** What one server was asked for during a join, so a failure undoes exactly that. */
export class GrantStep implements GrantProgress {
  private sent = false;
  private answered = false;

  /** `externalId`: the account's id, when it is known before the server is asked, as a Plex account's is. */
  constructor(private readonly db: Db, private readonly userId: number, readonly server: MediaServerRecord & { kind: InviteServerKind }, public externalId: string | null) {}

  sending(): void {
    this.sent = true;
  }

  async created(externalId: string): Promise<void> {
    this.answered = true;
    this.externalId = externalId;
    await this.db.update(schema.inviteUserAccounts).set({ externalId }).where(and(eq(schema.inviteUserAccounts.userId, this.userId), eq(schema.inviteUserAccounts.serverId, this.server.id)));
  }

  /**
   * "none": the server made nothing, so nothing of that name there is SRTL's. "maybe": its answer was lost, so it may
   * have, even a little later. "made": it did, or it failed after starting, and what is there now is all there will be.
   */
  result(error: unknown): "none" | "maybe" | "made" {
    if (!this.sent) return "none";
    if (this.answered) return "made";
    if (error instanceof JoinRefused) return "none";
    const status = error instanceof WatchSyncError ? error.httpStatus : null;
    if (status !== null && status < 500) return "none";
    return status === 500 ? "made" : "maybe";
  }
}

export async function releaseUse(db: Db, inviteId: number): Promise<void> {
  await db.update(schema.invites).set({ uses: sql`greatest(${schema.invites.uses} - 1, 0)` }).where(eq(schema.invites.id, inviteId));
}

/**
 * Turns a running join into one to undo, and gives its use back to the link. Only the first caller does either, so a
 * join that fails while the worker is already undoing it does not give the use back twice.
 */
async function markFailed(db: Db, userId: number, nothingMade: string[], attemptedAt: string | null): Promise<void> {
  await db.transaction(async (transaction) => {
    const marked = await transaction.update(schema.inviteUserAccounts).set({ state: "remove_failed", pendingRef: undoRef, lastError: notUndoneYet })
      .where(and(eq(schema.inviteUserAccounts.userId, userId), eq(schema.inviteUserAccounts.pendingRef, joiningRef))).returning({ serverId: schema.inviteUserAccounts.serverId });
    for (const serverId of nothingMade) await forgetAccount(transaction, userId, serverId);
    if (!marked.length) return;
    const [user] = await transaction.update(schema.inviteUsers).set({ removalAttemptedAt: attemptedAt }).where(eq(schema.inviteUsers.id, userId)).returning();
    if (user?.inviteId) await releaseUse(transaction, user.inviteId);
  });
}

function forgetAccount(db: Db, userId: number, serverId: string) {
  return db.delete(schema.inviteUserAccounts).where(and(eq(schema.inviteUserAccounts.userId, userId), eq(schema.inviteUserAccounts.serverId, serverId), eq(schema.inviteUserAccounts.pendingRef, undoRef)));
}

/** Closes the record of a failed join: nothing left forgets the person, an account left disabled keeps them listed. */
async function settle(db: Db, userId: number, attemptedAt: string): Promise<void> {
  const left = await db.select().from(schema.inviteUserAccounts).where(eq(schema.inviteUserAccounts.userId, userId));
  if (!left.length) await db.delete(schema.inviteUsers).where(eq(schema.inviteUsers.id, userId));
  else await db.update(schema.inviteUsers).set({ removalAttemptedAt: attemptedAt, ...(left.every((account) => account.state === "removed") ? { removedAt: attemptedAt } : {}) }).where(eq(schema.inviteUsers.id, userId));
}

async function recordUndo(db: Db, userId: number, serverId: string, outcome: UndoOutcome | "wait", attemptedAt: string): Promise<void> {
  if (outcome === "undone" || outcome === "absent") {
    await forgetAccount(db, userId, serverId);
    return;
  }
  const change = outcome === "wait" ? { lastError: notUndoneYet } : { externalId: outcome.disabled, state: "removed", pendingRef: null, lastError: leftDisabled, removedAt: attemptedAt };
  await db.update(schema.inviteUserAccounts).set(change).where(and(eq(schema.inviteUserAccounts.userId, userId), eq(schema.inviteUserAccounts.serverId, serverId), eq(schema.inviteUserAccounts.pendingRef, undoRef)));
}

async function recordUndoFailure(db: Db, userId: number, serverId: string, error: string): Promise<void> {
  await db.update(schema.inviteUserAccounts).set({ lastError: error }).where(and(eq(schema.inviteUserAccounts.userId, userId), eq(schema.inviteUserAccounts.serverId, serverId), eq(schema.inviteUserAccounts.pendingRef, undoRef)));
}

/** The accounts SRTL keeps for anyone else on this server, which a lookup by name must never touch. */
async function otherAccounts(db: Db, userId: number, serverId: string): Promise<Set<string>> {
  const rows = await db.select({ externalId: schema.inviteUserAccounts.externalId }).from(schema.inviteUserAccounts)
    .where(and(eq(schema.inviteUserAccounts.serverId, serverId), ne(schema.inviteUserAccounts.userId, userId)));
  return new Set(rows.flatMap((row) => row.externalId ? [row.externalId] : []));
}

const undoFailed = "The server could not be reached.";

/** Undoes a join that has just failed, as far as the servers allow. What they do not is left to the worker. */
export async function undoFailedJoin(db: Db, userId: number, username: string | null, steps: GrantStep[], error: unknown, log: JoinLog): Promise<void> {
  const report = (failure: unknown, message: string, serverId?: string) => log.error({ err: failure, joinedUserId: userId, ...(serverId ? { serverId } : {}) }, message);
  const attemptedAt = nowIso();
  const results = steps.map((step) => ({ step, result: step.result(error) }));
  let recorded = true;
  try {
    const touched = new Set(results.filter(({ result }) => result !== "none").map(({ step }) => step.server.id));
    const accounts = await db.select({ serverId: schema.inviteUserAccounts.serverId }).from(schema.inviteUserAccounts).where(eq(schema.inviteUserAccounts.userId, userId));
    await markFailed(db, userId, accounts.map((account) => account.serverId).filter((serverId) => !touched.has(serverId)), attemptedAt);
  } catch (failure) {
    // The record still says the join is running, so the worker finds it once it is stale.
    recorded = false;
    report(failure, "Could not record a failed join");
  }
  for (const { step, result } of results.reverse()) {
    if (result === "none") continue;
    const { server } = step;
    try {
      const context: ProviderContext = { server, clientIdentifier: await mediaServerClientIdentifier(db) };
      const provider: InviteProvider = inviteProviders[server.kind];
      const outcome = await provider.undo(context, { externalId: step.externalId, username }, { justFailed: true, others: await otherAccounts(db, userId, server.id) });
      // Nothing there yet does not mean nothing will be: the worker looks again.
      if (recorded) await recordUndo(db, userId, server.id, outcome === "absent" && result === "maybe" ? "wait" : outcome, attemptedAt);
    } catch (failure) {
      report(failure, "Could not undo part of a failed join", server.id);
      if (recorded) await recordUndoFailure(db, userId, server.id, publicErrorMessage(failure, undoFailed)).catch((again: unknown) => report(again, "Could not record a failed join", server.id));
    }
  }
  if (recorded) await settle(db, userId, attemptedAt).catch((failure: unknown) => report(failure, "Could not record a failed join"));
}

/** Tries again to undo one failed join. Returns what is still there. */
export async function retryUndo(db: Db, user: UserRow, log?: JoinLog): Promise<Array<{ serverName: string; error: string }>> {
  const accounts = await db.select().from(schema.inviteUserAccounts).where(and(eq(schema.inviteUserAccounts.userId, user.id), eq(schema.inviteUserAccounts.pendingRef, undoRef)));
  const servers = await loadMediaServers(db);
  const clientIdentifier = await mediaServerClientIdentifier(db);
  const attemptedAt = nowIso();
  const failed: Array<{ serverName: string; error: string }> = [];
  for (const account of accounts) {
    const server = servers.find((entry) => entry.id === account.serverId);
    let error: string;
    if (!server || !supportsInvites(server.kind)) error = "The server was removed from SRTL.";
    else {
      try {
        const outcome = await inviteProviders[server.kind].undo({ server, clientIdentifier }, account, { justFailed: false, others: await otherAccounts(db, user.id, server.id) });
        // A lost request could still arrive after the first look, so only a second look settles that nothing is there.
        const wait = outcome === "absent" && !user.removalAttemptedAt;
        await recordUndo(db, user.id, account.serverId, wait ? "wait" : outcome, attemptedAt);
        if (wait) failed.push({ serverName: server.name, error: notUndoneYet });
        continue;
      } catch (failure) {
        error = publicErrorMessage(failure, undoFailed);
        log?.error({ err: failure, joinedUserId: user.id, serverId: account.serverId }, "Could not undo part of a failed join");
      }
    }
    await recordUndoFailure(db, user.id, account.serverId, error);
    failed.push({ serverName: server?.name ?? account.serverId, error });
  }
  await settle(db, user.id, attemptedAt);
  return failed;
}

/** Treats joins that were running when SRTL stopped as failed. Called when the join page starts, before it serves. */
export async function markInterruptedJoins(db: Db, startedBefore = new Date()): Promise<number> {
  const running = await db.selectDistinct({ userId: schema.inviteUsers.id }).from(schema.inviteUsers)
    .innerJoin(schema.inviteUserAccounts, eq(schema.inviteUserAccounts.userId, schema.inviteUsers.id))
    .where(and(eq(schema.inviteUserAccounts.pendingRef, joiningRef), lte(schema.inviteUsers.joinedAt, startedBefore.toISOString())));
  for (const { userId } of running) await markFailed(db, userId, [], null);
  return running.length;
}

/** Undoes what interrupted and failed joins left behind. The worker calls this every minute. */
export async function finishFailedJoins(db: Db, now = new Date(), log?: JoinLog): Promise<void> {
  await markInterruptedJoins(db, new Date(now.getTime() - joinStaleMs));
  const before = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const due = await db.selectDistinct({ user: schema.inviteUsers }).from(schema.inviteUsers)
    .innerJoin(schema.inviteUserAccounts, eq(schema.inviteUserAccounts.userId, schema.inviteUsers.id))
    .where(and(eq(schema.inviteUserAccounts.pendingRef, undoRef), or(
      isNull(schema.inviteUsers.removalAttemptedAt),
      lte(schema.inviteUsers.removalAttemptedAt, before(undoRetryLaterMs)),
      and(sql`${schema.inviteUsers.joinedAt} > ${before(undoRetryFastForMs)}`, lte(schema.inviteUsers.removalAttemptedAt, before(undoRetryMs)))
    ))).orderBy(asc(schema.inviteUsers.id)).limit(undosPerSweep);
  for (const { user } of due) await retryUndo(db, user, log);
}

export function isJoining(accounts: Array<Pick<AccountRow, "pendingRef">>): boolean {
  return accounts.some((account) => account.pendingRef === joiningRef);
}

export function isUndoing(accounts: Array<Pick<AccountRow, "pendingRef">>): boolean {
  return accounts.some((account) => account.pendingRef === undoRef);
}
