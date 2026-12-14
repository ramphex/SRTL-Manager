import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  inviteLimits,
  inviteServerKinds,
  inviteStatus,
  jellyfinPasswordLimits,
  jellyfinUsernamePattern,
  supportsInvites,
  type InvitationsState,
  type InviteCreateInput,
  type InviteGrant,
  type InviteLibrary,
  type InviteRecord,
  type InviteServer,
  type InviteServerKind,
  type JoinedAccountState,
  type JoinedUser,
  type JoinInvite,
  type JoinPlexStart,
  type JoinPlexStatus,
  type JoinRequest,
  type JoinResult
} from "../../../shared/invitations";
import { getJsonSetting, nowIso, setSetting, type Db } from "../../db/database";
import * as schema from "../../db/schema";
import { AppError, publicErrorMessage } from "../../errors";
import { loadMediaServers, mediaServerClientIdentifier, mediaServerIdSchema, type MediaServerRecord } from "../mediaServers";
import { PlexTvClient } from "../plexClient";
import { openSecret, sealSecret, secretPurposes } from "../secretBox";
import { hashMatches, isCodeShaped, newInviteCode, newTicket, secretHash } from "./codes";
import { inviteProviders, JoinRefused, type GrantedAccount, type JoinIdentity } from "./providers";

const settingKey = "invitations";
const dayMs = 24 * 60 * 60_000;
/** A server that refused to remove access is asked again after this long. */
export const removalRetryMs = 60 * 60_000;
/** Plex sign-ins one invite may have waiting at a time. */
const pendingSignInsPerInvite = 20;

export const defaultGetStarted = "";

/** The same answer for a code that does not exist, has expired, is used up or was revoked. */
export class InviteInvalid extends AppError {
  constructor() {
    super("This invite link is not valid.", 404, { code: "invite_invalid" });
  }
}

class InviteNotFound extends AppError {
  constructor(message: string) {
    super(message, 404);
  }
}

interface StoredGrant { serverId: string; libraryIds: string[]; libraryNames: string[] }
type InviteRow = typeof schema.invites.$inferSelect;
type UserRow = typeof schema.inviteUsers.$inferSelect;
type AccountRow = typeof schema.inviteUserAccounts.$inferSelect;

function parseGrants(raw: string): StoredGrant[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is StoredGrant => Boolean(entry) && typeof entry.serverId === "string" && Array.isArray(entry.libraryIds)) : [];
  } catch {
    return [];
  }
}

// --- Admin side ---

const optionalCount = (max: number, message: string) => z.number().int().min(1, message).max(max, message).nullable();
export const inviteCreateSchema = z.object({
  label: z.string().trim().max(inviteLimits.maxLabelLength, `Use at most ${inviteLimits.maxLabelLength} characters for the label.`).optional(),
  validDays: optionalCount(inviteLimits.maxValidDays, `Links last 1 to ${inviteLimits.maxValidDays} days.`),
  maxUses: optionalCount(inviteLimits.maxUses, `Allow 1 to ${inviteLimits.maxUses} uses.`),
  accountDays: optionalCount(inviteLimits.maxAccountDays, `Access lasts 1 to ${inviteLimits.maxAccountDays} days.`),
  grants: z.array(z.object({
    serverId: mediaServerIdSchema,
    libraryIds: z.array(z.string().min(1).max(200)).min(1, "Choose at least one library on each server.").max(inviteLimits.maxLibraries)
  })).min(1, "Choose at least one server.").max(inviteServerKinds.length)
});
export const getStartedSchema = z.object({ text: z.string().max(inviteLimits.getStartedMaxLength, `Use at most ${inviteLimits.getStartedMaxLength} characters.`) });

function isReady(server: MediaServerRecord): boolean {
  return Boolean(server.token);
}

async function inviteServerRecords(db: Db): Promise<Array<MediaServerRecord & { kind: InviteServerKind }>> {
  return (await loadMediaServers(db)).filter((server): server is MediaServerRecord & { kind: InviteServerKind } => supportsInvites(server.kind));
}

export async function listInviteLibraries(db: Db, serverId: string): Promise<InviteLibrary[]> {
  const server = (await inviteServerRecords(db)).find((entry) => entry.id === serverId);
  if (!server) throw new InviteNotFound("This server no longer exists. Reload the page.");
  if (!isReady(server)) throw new AppError(server.kind === "plex" ? "Sign in with Plex for this server in Settings > Media servers first." : "Enter a Jellyfin API key for this server in Settings > Media servers first.");
  return inviteProviders[server.kind].libraries({ server, clientIdentifier: await mediaServerClientIdentifier(db) });
}

export async function createInvite(db: Db, input: InviteCreateInput, actor: string | null): Promise<InviteRecord> {
  const draft = inviteCreateSchema.parse(input);
  const servers = await inviteServerRecords(db);
  const grants: StoredGrant[] = [];
  const kinds = new Set<InviteServerKind>();
  for (const grant of draft.grants) {
    const server = servers.find((entry) => entry.id === grant.serverId);
    if (!server) throw new AppError("A chosen server no longer exists. Reload the page.");
    // One server of each kind keeps the join page to one Plex sign-in and one Jellyfin account.
    if (kinds.has(server.kind)) throw new AppError("Choose at most one server of each kind.");
    kinds.add(server.kind);
    const libraries = await listInviteLibraries(db, server.id);
    const ids = [...new Set(grant.libraryIds)];
    const names = ids.map((id) => libraries.find((library) => library.id === id)?.name);
    if (names.some((name) => name === undefined)) throw new AppError(`A chosen library is no longer on ${server.name}. Reload the libraries.`);
    grants.push({ serverId: server.id, libraryIds: ids, libraryNames: names as string[] });
  }
  const code = newInviteCode();
  const createdAt = nowIso();
  const [row] = await db.insert(schema.invites).values({
    codeHash: secretHash(code),
    code: sealSecret(code, secretPurposes.inviteCode),
    label: draft.label || null,
    grants: JSON.stringify(grants),
    maxUses: draft.maxUses,
    expiresAt: draft.validDays === null ? null : new Date(Date.now() + draft.validDays * dayMs).toISOString(),
    accountDays: draft.accountDays,
    createdAt,
    createdBy: actor
  }).returning();
  return toInviteRecord(row!, servers);
}

export async function revokeInvite(db: Db, inviteId: number, actor: string | null): Promise<InviteRecord> {
  const [row] = await db.update(schema.invites).set({ revokedAt: nowIso(), revokedBy: actor })
    .where(and(eq(schema.invites.id, inviteId), isNull(schema.invites.revokedAt))).returning();
  await db.delete(schema.invitePlexSignIns).where(eq(schema.invitePlexSignIns.inviteId, inviteId));
  const current = row ?? (await db.select().from(schema.invites).where(eq(schema.invites.id, inviteId)).limit(1))[0];
  if (!current) throw new InviteNotFound("This invite no longer exists. Reload the page.");
  return toInviteRecord(current, await inviteServerRecords(db));
}

function openCode(sealed: string): string {
  try {
    return openSecret(sealed, secretPurposes.inviteCode);
  } catch {
    // Sealed with a key SRTL no longer has: the link still works for anyone who has it, but cannot be shown again.
    return "";
  }
}

function toInviteRecord(row: InviteRow, servers: MediaServerRecord[]): InviteRecord {
  const grants: InviteGrant[] = parseGrants(row.grants).flatMap((grant) => {
    const server = servers.find((entry) => entry.id === grant.serverId);
    if (!server || !supportsInvites(server.kind)) return [];
    return [{ serverId: server.id, serverName: server.name, kind: server.kind, libraries: grant.libraryIds.map((id, index) => ({ id, name: grant.libraryNames?.[index] ?? id })) }];
  });
  return {
    id: row.id, label: row.label, code: openCode(row.code), status: inviteStatus(row), createdAt: row.createdAt, createdBy: row.createdBy,
    expiresAt: row.expiresAt, maxUses: row.maxUses, uses: row.uses, accountDays: row.accountDays, revokedAt: row.revokedAt, grants
  };
}

function toJoinedUser(user: UserRow, accounts: AccountRow[], servers: MediaServerRecord[], invites: InviteRow[]): JoinedUser {
  return {
    id: user.id, name: user.name, inviteId: user.inviteId, inviteLabel: invites.find((invite) => invite.id === user.inviteId)?.label ?? null,
    joinedAt: user.joinedAt, expiresAt: user.expiresAt, removedAt: user.removedAt, removedBy: user.removedBy,
    removalReason: user.removalReason === "manual" || user.removalReason === "expired" ? user.removalReason : null,
    watchSyncPairId: user.watchSyncPairId,
    accounts: accounts.filter((account) => account.userId === user.id).flatMap((account) => {
      if (!supportsInvites(account.kind as InviteServerKind)) return [];
      return [{
        serverId: account.serverId, serverName: servers.find((server) => server.id === account.serverId)?.name ?? "Removed server",
        kind: account.kind as InviteServerKind, username: account.username, state: account.state as JoinedAccountState, error: account.lastError
      }];
    })
  };
}

export async function getGetStarted(db: Db): Promise<string> {
  return (await getJsonSetting<{ getStarted?: string }>(db, settingKey, {})).getStarted ?? defaultGetStarted;
}

export async function saveGetStarted(db: Db, text: string): Promise<string> {
  const { text: value } = getStartedSchema.parse({ text });
  const current = await getJsonSetting<Record<string, unknown>>(db, settingKey, {});
  await setSetting(db, settingKey, { ...current, getStarted: value });
  return value;
}

export async function getInvitationsState(db: Db, options: { joinOrigin: string | null }): Promise<InvitationsState> {
  const servers = await inviteServerRecords(db);
  const invites = await db.select().from(schema.invites).orderBy(desc(schema.invites.id));
  const users = await db.select().from(schema.inviteUsers).orderBy(desc(schema.inviteUsers.id));
  const accounts = users.length ? await db.select().from(schema.inviteUserAccounts).where(inArray(schema.inviteUserAccounts.userId, users.map((user) => user.id))).orderBy(asc(schema.inviteUserAccounts.kind)) : [];
  const publicServers: InviteServer[] = servers.map((server) => ({ id: server.id, name: server.name, kind: server.kind, ready: isReady(server) }));
  return {
    invites: invites.map((row) => toInviteRecord(row, servers)),
    users: users.map((user) => toJoinedUser(user, accounts, servers, invites)),
    servers: publicServers,
    getStarted: await getGetStarted(db),
    joinOrigin: options.joinOrigin
  };
}

// --- Public join side ---

interface UsableInvite { row: InviteRow; grants: Array<StoredGrant & { server: MediaServerRecord & { kind: InviteServerKind } }> }

/** Finds an invite that can still be used. Every kind of failure looks the same to the caller. */
export async function findUsableInvite(db: Db, code: unknown, now = Date.now()): Promise<UsableInvite> {
  if (!isCodeShaped(code)) throw new InviteInvalid();
  const row = (await db.select().from(schema.invites).where(eq(schema.invites.codeHash, secretHash(code))).limit(1))[0];
  if (!row || !hashMatches(code, row.codeHash) || inviteStatus(row, now) !== "active") throw new InviteInvalid();
  const servers = await inviteServerRecords(db);
  const grants = parseGrants(row.grants).map((grant) => ({ ...grant, server: servers.find((server) => server.id === grant.serverId) }));
  // A server removed or signed out since the invite was made leaves the invite unusable rather than half-working.
  if (grants.length === 0 || grants.some((grant) => !grant.server || !isReady(grant.server))) throw new InviteInvalid();
  return { row, grants: grants as UsableInvite["grants"] };
}

/** Joining needs every server in the invite, in this order: Jellyfin's account first, as it is the step most likely to be refused. */
const joinOrder: readonly InviteServerKind[] = ["jellyfin", "plex"];

function orderedGrants(invite: UsableInvite): UsableInvite["grants"] {
  return [...invite.grants].sort((a, b) => joinOrder.indexOf(a.server.kind) - joinOrder.indexOf(b.server.kind));
}

export async function publicInvite(db: Db, code: unknown): Promise<JoinInvite> {
  const invite = await findUsableInvite(db, code);
  return { servers: orderedGrants(invite).map((grant) => grant.server.kind) };
}

export async function startJoinPlexSignIn(db: Db, code: unknown): Promise<JoinPlexStart> {
  const invite = await findUsableInvite(db, code);
  if (!invite.grants.some((grant) => grant.server.kind === "plex")) throw new InviteInvalid();
  const now = nowIso();
  await db.delete(schema.invitePlexSignIns).where(lte(schema.invitePlexSignIns.expiresAt, now));
  const waiting = await db.select({ ticketHash: schema.invitePlexSignIns.ticketHash }).from(schema.invitePlexSignIns)
    .where(eq(schema.invitePlexSignIns.inviteId, invite.row.id)).limit(pendingSignInsPerInvite);
  if (waiting.length >= pendingSignInsPerInvite) throw new JoinRefused("Too many sign-ins are waiting for this invite. Try again in a few minutes.", 429);
  const plexTv = new PlexTvClient(await mediaServerClientIdentifier(db));
  const pin = await plexTv.createPin();
  const ticket = newTicket();
  // The sign-in is kept a little past the PIN's own expiry so the join can finish after approval.
  const expiresAt = new Date(Math.min(Date.parse(pin.expiresAt) || Date.now() + 15 * 60_000, Date.now() + 30 * 60_000) + 15 * 60_000).toISOString();
  await db.insert(schema.invitePlexSignIns).values({ ticketHash: secretHash(ticket), inviteId: invite.row.id, pinId: pin.id, expiresAt, createdAt: now });
  return { ticket, authUrl: plexTv.authUrl(pin.code), expiresAt: pin.expiresAt };
}

const ticketSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/);

async function signInFor(db: Db, inviteId: number, ticket: unknown) {
  const parsed = ticketSchema.safeParse(ticket);
  if (!parsed.success) return null;
  const row = (await db.select().from(schema.invitePlexSignIns).where(eq(schema.invitePlexSignIns.ticketHash, secretHash(parsed.data))).limit(1))[0];
  if (!row || row.inviteId !== inviteId || !hashMatches(parsed.data, row.ticketHash) || Date.parse(row.expiresAt) <= Date.now()) return null;
  return row;
}

const signInExpired = "This Plex sign-in expired. Sign in with Plex again.";

export async function checkJoinPlexSignIn(db: Db, code: unknown, ticket: unknown): Promise<JoinPlexStatus> {
  const invite = await findUsableInvite(db, code);
  const row = await signInFor(db, invite.row.id, ticket);
  if (!row) return { status: "expired" };
  if (row.accountToken && row.accountName) return { status: "authorized", username: row.accountName };
  const plexTv = new PlexTvClient(await mediaServerClientIdentifier(db));
  const pin = await plexTv.checkPin(row.pinId);
  if (!pin.authToken) {
    const expiresAt = Date.parse(pin.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
      await db.delete(schema.invitePlexSignIns).where(eq(schema.invitePlexSignIns.ticketHash, row.ticketHash));
      return { status: "expired" };
    }
    return { status: "waiting" };
  }
  const account = await plexTv.account(pin.authToken);
  await db.update(schema.invitePlexSignIns).set({
    accountToken: sealSecret(pin.authToken, secretPurposes.invitePlexToken), accountId: account.id, accountName: account.username, accountEmail: account.email
  }).where(eq(schema.invitePlexSignIns.ticketHash, row.ticketHash));
  return { status: "authorized", username: account.username };
}

export const joinRequestSchema = z.object({
  plexTicket: z.string().max(64).optional(),
  jellyfin: z.object({
    username: z.string().trim().regex(jellyfinUsernamePattern, "Use 1 to 64 letters, digits, dots, dashes, underscores or @, starting with a letter or digit."),
    password: z.string().min(jellyfinPasswordLimits.min, `Use at least ${jellyfinPasswordLimits.min} characters for the password.`).max(jellyfinPasswordLimits.max, `Use at most ${jellyfinPasswordLimits.max} characters for the password.`)
  }).optional()
});

export interface JoinLog {
  error(detail: Record<string, unknown>, message: string): void;
}

const joinFailed = "Your account could not be set up right now. Try again later.";

/** Joins every server the invite grants, or none of them. */
export async function joinWithInvite(db: Db, code: unknown, request: JoinRequest, log: JoinLog): Promise<JoinResult> {
  const input = joinRequestSchema.parse(request);
  const invite = await findUsableInvite(db, code);
  const grants = orderedGrants(invite);
  const clientIdentifier = await mediaServerClientIdentifier(db);
  const identity: JoinIdentity = {};
  if (grants.some((grant) => grant.server.kind === "jellyfin")) {
    if (!input.jellyfin) throw new JoinRefused("Choose a username and password.");
    identity.jellyfin = input.jellyfin;
  }
  let signIn: Awaited<ReturnType<typeof signInFor>> = null;
  if (grants.some((grant) => grant.server.kind === "plex")) {
    signIn = await signInFor(db, invite.row.id, input.plexTicket);
    if (!signIn?.accountToken || !signIn.accountId || !signIn.accountName) throw new JoinRefused(signInExpired);
    let token: string;
    try { token = openSecret(signIn.accountToken, secretPurposes.invitePlexToken); } catch { throw new JoinRefused(signInExpired); }
    identity.plex = { token, accountId: signIn.accountId, username: signIn.accountName, email: signIn.accountEmail };
  }

  const fail = (error: unknown, step: string): never => {
    if (error instanceof JoinRefused || error instanceof InviteInvalid) throw error;
    log.error({ err: error, step, inviteId: invite.row.id }, "Joining with an invite failed");
    throw new AppError(joinFailed, 502, { code: "join_failed" });
  };

  for (const grant of grants) {
    try { await inviteProviders[grant.server.kind].check({ server: grant.server, clientIdentifier }, identity); } catch (error) { fail(error, `${grant.server.kind} check`); }
  }

  // Take a use first, so two people cannot both join with the last one.
  const now = nowIso();
  const reserved = await db.update(schema.invites).set({ uses: sql`${schema.invites.uses} + 1` }).where(and(
    eq(schema.invites.id, invite.row.id), isNull(schema.invites.revokedAt),
    or(isNull(schema.invites.maxUses), sql`${schema.invites.uses} < ${schema.invites.maxUses}`),
    or(isNull(schema.invites.expiresAt), gt(schema.invites.expiresAt, now))
  )).returning({ id: schema.invites.id });
  if (!reserved.length) throw new InviteInvalid();
  // The Plex sign-in can complete one join only.
  if (signIn) {
    const claimed = await db.delete(schema.invitePlexSignIns).where(eq(schema.invitePlexSignIns.ticketHash, signIn.ticketHash)).returning({ ticketHash: schema.invitePlexSignIns.ticketHash });
    if (!claimed.length) {
      await releaseUse(db, invite.row.id);
      throw new JoinRefused(signInExpired);
    }
  }

  const granted: Array<{ grant: (typeof grants)[number]; account: GrantedAccount }> = [];
  try {
    for (const grant of grants) {
      const account = await inviteProviders[grant.server.kind].grant({ server: grant.server, clientIdentifier }, grant.libraryIds, identity);
      granted.push({ grant, account });
    }
  } catch (error) {
    for (const done of granted.reverse()) {
      await inviteProviders[done.grant.server.kind].rollback({ server: done.grant.server, clientIdentifier }, done.account).catch((rollbackError: unknown) => {
        log.error({ err: rollbackError, inviteId: invite.row.id, serverId: done.grant.server.id }, "Could not undo part of a failed join");
      });
    }
    await releaseUse(db, invite.row.id);
    if (signIn) await db.insert(schema.invitePlexSignIns).values(signIn).onConflictDoNothing();
    fail(error, "grant");
  }

  const joinedAt = nowIso();
  const expiresAt = invite.row.accountDays ? new Date(Date.now() + invite.row.accountDays * dayMs).toISOString() : null;
  const name = identity.jellyfin?.username ?? identity.plex?.username ?? "Unknown";
  const userId = await db.transaction(async (transaction) => {
    const [user] = await transaction.insert(schema.inviteUsers).values({ inviteId: invite.row.id, name, joinedAt, expiresAt }).returning({ id: schema.inviteUsers.id });
    for (const { grant, account } of granted) {
      await transaction.insert(schema.inviteUserAccounts).values({
        userId: user!.id, serverId: grant.server.id, kind: grant.server.kind, externalId: account.externalId, username: account.username,
        pendingRef: account.pendingRef ?? null, libraryIds: JSON.stringify(grant.libraryIds), state: account.externalId ? "active" : "pending"
      });
    }
    return user!.id;
  });

  const plex = granted.find((entry) => entry.grant.server.kind === "plex");
  const jellyfin = granted.find((entry) => entry.grant.server.kind === "jellyfin");
  if (plex?.account.externalId && plex.account.username && jellyfin?.account.externalId && jellyfin.account.username) {
    try {
      const pairId = await pairJoinedAccounts(db, {
        plexServerId: plex.grant.server.id, plexAccountId: plex.account.externalId, plexUsername: plex.account.username, plexAccessToken: plex.account.serverAccessToken ?? null,
        jellyfinServerId: jellyfin.grant.server.id, jellyfinUserId: jellyfin.account.externalId, jellyfinUsername: jellyfin.account.username
      });
      await db.update(schema.inviteUsers).set({ watchSyncPairId: pairId }).where(eq(schema.inviteUsers.id, userId));
    } catch (error) {
      // The person has joined either way; the pair can be made by hand in watch sync.
      log.error({ err: error, inviteId: invite.row.id }, "Could not create the watch sync pair for a joined user");
    }
  }
  return {
    accounts: granted.map(({ grant, account }) => ({ kind: grant.server.kind, username: account.username, pending: account.pending, ...(account.joinUrl ? { url: account.joinUrl } : {}) })),
    getStarted: await getGetStarted(db)
  };
}

async function releaseUse(db: Db, inviteId: number): Promise<void> {
  await db.update(schema.invites).set({ uses: sql`greatest(${schema.invites.uses} - 1, 0)` }).where(eq(schema.invites.id, inviteId));
}

export interface JoinedPair {
  plexServerId: string;
  plexAccountId: string;
  plexUsername: string;
  plexAccessToken: string | null;
  jellyfinServerId: string;
  jellyfinUserId: string;
  jellyfinUsername: string;
}

/**
 * Pairs the two accounts in watch sync. Like any pair, it writes nothing until its preview is approved. A Plex
 * account without a server access token yet (the share is still waiting) gets one when watch sync discovers users.
 */
export async function pairJoinedAccounts(db: Db, pair: JoinedPair): Promise<number> {
  const timestamp = nowIso();
  return db.transaction(async (transaction) => {
    await transaction.insert(schema.watchSyncUsers).values({
      serverId: pair.jellyfinServerId, externalId: pair.jellyfinUserId, name: pair.jellyfinUsername, username: null, kind: "user",
      accountId: null, accessToken: null, available: true, note: null, updatedAt: timestamp
    }).onConflictDoUpdate({ target: [schema.watchSyncUsers.serverId, schema.watchSyncUsers.externalId], set: { name: pair.jellyfinUsername, available: true, note: null, updatedAt: timestamp } });
    const plexToken = pair.plexAccessToken ? sealSecret(pair.plexAccessToken, secretPurposes.watchSyncUserToken) : null;
    await transaction.insert(schema.watchSyncUsers).values({
      serverId: pair.plexServerId, externalId: pair.plexAccountId, name: pair.plexUsername, username: pair.plexUsername, kind: "friend",
      accountId: pair.plexAccountId, accessToken: plexToken, available: Boolean(plexToken),
      note: plexToken ? null : "Waiting for this person to accept the Plex invite. Discover users again once they have.", updatedAt: timestamp
    }).onConflictDoUpdate({
      target: [schema.watchSyncUsers.serverId, schema.watchSyncUsers.externalId],
      set: plexToken ? { name: pair.plexUsername, username: pair.plexUsername, accessToken: plexToken, available: true, note: null, updatedAt: timestamp } : { name: pair.plexUsername, username: pair.plexUsername, updatedAt: timestamp }
    });
    const inserted = await transaction.insert(schema.watchSyncPairs).values({
      plexServerId: pair.plexServerId, plexUserId: pair.plexAccountId, jellyfinServerId: pair.jellyfinServerId, jellyfinUserId: pair.jellyfinUserId,
      enabled: true, direction: "both", createdAt: timestamp, updatedAt: timestamp
    }).onConflictDoNothing().returning({ id: schema.watchSyncPairs.id });
    if (inserted[0]) return inserted[0].id;
    const existing = await transaction.select({ id: schema.watchSyncPairs.id }).from(schema.watchSyncPairs).where(and(
      eq(schema.watchSyncPairs.plexServerId, pair.plexServerId), eq(schema.watchSyncPairs.plexUserId, pair.plexAccountId),
      eq(schema.watchSyncPairs.jellyfinServerId, pair.jellyfinServerId), eq(schema.watchSyncPairs.jellyfinUserId, pair.jellyfinUserId)
    )).limit(1);
    return existing[0]!.id;
  });
}

// --- Removing access ---

export interface RemovalOutcome {
  userId: number;
  name: string;
  removed: number;
  failed: Array<{ serverName: string; error: string }>;
}

/**
 * Disables the Jellyfin account and unshares the Plex libraries. Every account is tried; one that fails is kept
 * as remove_failed and tried again later. The person counts as removed once every account is.
 */
export async function removeJoinedAccess(db: Db, userId: number, reason: "manual" | "expired", actor: string | null, log?: JoinLog): Promise<RemovalOutcome> {
  const user = (await db.select().from(schema.inviteUsers).where(eq(schema.inviteUsers.id, userId)).limit(1))[0];
  if (!user) throw new InviteNotFound("This person is no longer listed. Reload the page.");
  const accounts = await db.select().from(schema.inviteUserAccounts).where(eq(schema.inviteUserAccounts.userId, userId));
  const servers = await loadMediaServers(db);
  const clientIdentifier = await mediaServerClientIdentifier(db);
  const outcome: RemovalOutcome = { userId, name: user.name, removed: 0, failed: [] };
  const attemptedAt = nowIso();
  for (const account of accounts) {
    if (account.state === "removed") continue;
    const server = servers.find((entry) => entry.id === account.serverId);
    const kind = account.kind as InviteServerKind;
    let error: string | null = null;
    if (!server) error = "The server was removed from SRTL.";
    else if (!supportsInvites(server.kind)) error = "SRTL cannot remove access on this server.";
    else {
      try {
        await inviteProviders[kind].remove({ server, clientIdentifier }, { externalId: account.externalId, pendingRef: account.pendingRef });
      } catch (failure) {
        error = publicErrorMessage(failure, "The server could not be reached.");
        log?.error({ err: failure, userId, serverId: account.serverId }, "Could not remove a joined user's access");
      }
    }
    await db.update(schema.inviteUserAccounts).set(error ? { state: "remove_failed", lastError: error } : { state: "removed", lastError: null, removedAt: attemptedAt })
      .where(and(eq(schema.inviteUserAccounts.userId, userId), eq(schema.inviteUserAccounts.serverId, account.serverId)));
    if (error) outcome.failed.push({ serverName: server?.name ?? account.serverId, error });
    else outcome.removed += 1;
  }
  const done = outcome.failed.length === 0;
  await db.update(schema.inviteUsers).set({
    removalReason: user.removalReason ?? reason, removalAttemptedAt: attemptedAt,
    ...(done ? { removedAt: user.removedAt ?? attemptedAt, removedBy: user.removedBy ?? actor } : {})
  }).where(eq(schema.inviteUsers.id, userId));
  // The pair would only fail from now on.
  if (user.watchSyncPairId) await db.update(schema.watchSyncPairs).set({ enabled: false, updatedAt: attemptedAt }).where(eq(schema.watchSyncPairs.id, user.watchSyncPairId));
  return outcome;
}

/** People whose access has run out, or whose removal failed and is due another try. */
export async function joinedUsersDueForRemoval(db: Db, now = new Date()): Promise<UserRow[]> {
  const iso = now.toISOString();
  const retryBefore = new Date(now.getTime() - removalRetryMs).toISOString();
  return db.select().from(schema.inviteUsers).where(and(
    isNull(schema.inviteUsers.removedAt),
    or(and(isNotNull(schema.inviteUsers.expiresAt), lte(schema.inviteUsers.expiresAt, iso)), isNotNull(schema.inviteUsers.removalReason)),
    or(isNull(schema.inviteUsers.removalAttemptedAt), lte(schema.inviteUsers.removalAttemptedAt, retryBefore))
  )).orderBy(asc(schema.inviteUsers.id)).limit(500);
}

export interface ExpiryJobContext {
  event(level: "info" | "warn" | "error", message: string, data?: unknown): Promise<void>;
  setProgress(progress: unknown): Promise<void>;
}

export async function runInviteExpiry(db: Db, ctx: ExpiryJobContext): Promise<{ removed: number; failed: number; summary: string }> {
  const due = await joinedUsersDueForRemoval(db);
  let removed = 0;
  let failed = 0;
  for (const [index, user] of due.entries()) {
    await ctx.setProgress({ stage: "removing", current: index, total: due.length, message: `Removing access for ${user.name}` });
    const outcome = await removeJoinedAccess(db, user.id, "expired", null);
    if (outcome.failed.length) {
      failed += 1;
      await ctx.event("warn", `Could not remove all access for ${user.name}: ${outcome.failed.map((entry) => `${entry.serverName}: ${entry.error}`).join("; ")}`, { userId: user.id });
    } else {
      removed += 1;
      await ctx.event("info", `Access ended for ${user.name}`, { userId: user.id });
    }
  }
  const summary = due.length === 0 ? "No access was due to end" : `Ended access for ${removed} of ${due.length} ${due.length === 1 ? "person" : "people"}`;
  await ctx.setProgress({ stage: "completed", current: due.length, total: due.length, message: summary });
  return { removed, failed, summary };
}

/** Queues the expiry job when someone's access is due to end and none is queued or running. */
export async function startInviteExpiryIfDue(db: Db, jobs: { startInviteExpiry(): Promise<number> }, now = new Date()): Promise<number | null> {
  if ((await joinedUsersDueForRemoval(db, now)).length === 0) return null;
  const active = await db.select({ id: schema.jobs.id }).from(schema.jobs)
    .where(and(eq(schema.jobs.type, "invite_expiry"), inArray(schema.jobs.status, ["queued", "running"]))).limit(1);
  if (active.length) return null;
  return jobs.startInviteExpiry();
}
