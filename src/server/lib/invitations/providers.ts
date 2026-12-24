import type { InviteLibrary, InviteServerKind } from "../../../shared/invitations";
import { AppError } from "../../errors";
import { JellyfinClient } from "../jellyfinClient";
import type { MediaServerRecord } from "../mediaServers";
import { PlexServerClient, PlexTvClient } from "../plexClient";
import { WatchSyncError } from "../watchSyncHttp";

/**
 * Something the joining person can fix, such as a username that is taken. Its message is shown on the public join
 * page, so it never carries server names, addresses or upstream detail. Every other failure gets a generic message.
 */
export class JoinRefused extends AppError {
  constructor(message: string, statusCode = 400) {
    super(message, statusCode, { code: "join_refused" });
  }
}

/** What the person brought to the join page. Each provider reads only its own part. */
export interface JoinIdentity {
  jellyfin?: { username: string; password: string };
  plex?: { token: string; accountId: string; username: string; email: string | null };
}

/**
 * What a grant made. Jellyfin and Plex know the account at once. A server where people sign up themselves returns
 * no externalId yet, a pendingRef for its own sign-up invite, and the joinUrl the page hands to the person; SRTL
 * keeps the account as pending until the provider's resolvePending finds who signed up.
 */
export interface GrantedAccount {
  externalId: string | null;
  username: string | null;
  pendingRef?: string | null;
  /** Where the person finishes signing up, shown on the join page. */
  joinUrl?: string | null;
  /** The person has a step left on the server, such as accepting the Plex share or signing up. */
  pending: boolean;
  /** Plex only: the person's access token for this server, when plex.tv already lists it. Watch sync uses it. */
  serverAccessToken?: string | null;
}

/** The account SRTL keeps for one server, as removal and pending checks see it. */
export interface StoredAccount {
  externalId: string | null;
  pendingRef: string | null;
}

/** What `grant` reports as it goes, so a join that stops half way is undone knowing what it had asked for. */
export interface GrantProgress {
  /** Called right before the request that gives access. Nothing before it leaves anything on the server. */
  sending(): void;
  /** Called as soon as the server has said it made the account or share, before anything else is set on it. */
  created(externalId: string): Promise<void>;
}

/** What a failed join asked for. Without an id, SRTL never heard whether the server made it. */
export interface UnfinishedAccount {
  externalId: string | null;
  username: string | null;
}

export interface UndoOptions {
  /** The join failed a moment ago, so an account with its name is the one it asked for. */
  justFailed: boolean;
  /** Ids on this server that belong to other people who joined. */
  others: ReadonlySet<string>;
}

/** "absent": nothing was there. "disabled": the id of an account kept, without access, because it may be someone else's. */
export type UndoOutcome = "undone" | "absent" | { disabled: string };

export interface ProviderContext {
  server: MediaServerRecord;
  clientIdentifier: string;
}

/**
 * One media server kind's part in invitations. Adding a kind (Dupelix, say) means adding it to
 * `inviteServerKinds` and giving it one of these: SRTL calls nothing else kind-specific.
 */
export interface InviteProvider {
  libraries(context: ProviderContext): Promise<InviteLibrary[]>;
  /** Refuses early, before anything is created anywhere. */
  check(context: ProviderContext, identity: JoinIdentity): Promise<void>;
  grant(context: ProviderContext, libraryIds: string[], identity: JoinIdentity, progress: GrantProgress): Promise<GrantedAccount>;
  /** Takes back whatever a join that did not finish left on this server. Throws when it cannot tell or cannot do it. */
  undo(context: ProviderContext, account: UnfinishedAccount, options: UndoOptions): Promise<UndoOutcome>;
  /**
   * Ends the account's access, or withdraws a sign-up invite nobody used yet. "gone" when the server no longer has
   * the account, share or invite at all.
   */
  remove(context: ProviderContext, account: StoredAccount): Promise<"removed" | "gone">;
  /**
   * For a server where people sign up themselves: who used the sign-up invite, or null while nobody has. SRTL then
   * fills in the account's externalId and username and marks it active. No provider needs it yet, so nothing calls
   * it; the invite access check job is where the first one would be checked.
   */
  resolvePending?(context: ProviderContext, account: StoredAccount): Promise<{ externalId: string; username: string } | null>;
}

function jellyfin(context: ProviderContext): JellyfinClient {
  if (!context.server.token) throw new WatchSyncError(`Jellyfin server ${context.server.name} has no API key.`);
  return new JellyfinClient(context.server.url, context.server.token, context.clientIdentifier);
}

/** Turns an account off and takes every library from it. Its policy is changed, never replaced, as Jellyfin needs it whole. */
async function restrictJellyfinUser(client: JellyfinClient, id: string): Promise<void> {
  await client.setUserPolicy(id, { ...await client.userPolicy(id), IsDisabled: true, EnableAllFolders: false, EnabledFolders: [] });
}

const isGone = (error: unknown) => error instanceof WatchSyncError && error.httpStatus === 404;

const jellyfinProvider: InviteProvider = {
  async libraries(context) {
    return jellyfin(context).libraries();
  },
  async check(context, identity) {
    if (!identity.jellyfin) throw new JoinRefused("Choose a username and password.");
    const wanted = identity.jellyfin.username.toLowerCase();
    if ((await jellyfin(context).users()).some((user) => user.name.toLowerCase() === wanted)) throw new JoinRefused("That username is taken. Choose another.", 409);
  },
  async grant(context, libraryIds, identity, progress) {
    const input = identity.jellyfin;
    if (!input) throw new JoinRefused("Choose a username and password.");
    const client = jellyfin(context);
    let created: { id: string; policy: Record<string, unknown> | null };
    progress.sending();
    try {
      created = await client.createUser(input.username, input.password);
    } catch (error) {
      // Jellyfin answers 400 to a name that exists, which another join can take between the check and here.
      if (error instanceof WatchSyncError && error.httpStatus === 400) throw new JoinRefused("That username is taken. Choose another.", 409);
      throw error;
    }
    // Until its library limits are set, the account can open everything. If that fails, the join does, and undoes it.
    await progress.created(created.id);
    const policy = created.policy ?? await client.userPolicy(created.id);
    await client.setUserPolicy(created.id, { ...policy, IsAdministrator: false, IsDisabled: false, IsHidden: true, EnableAllFolders: false, EnabledFolders: libraryIds });
    return { externalId: created.id, username: input.username, pending: false };
  },
  async undo(context, { externalId, username }, { justFailed, others }) {
    const client = jellyfin(context);
    let id = externalId;
    if (!id) {
      const wanted = username?.toLowerCase();
      const found = (await client.users()).find((user) => user.name.toLowerCase() === wanted);
      if (!found || found.administrator || others.has(found.id)) return "absent";
      if (!justFailed) {
        // Someone may have made an account with this name since, so this one is turned off rather than deleted.
        await restrictJellyfinUser(client, found.id);
        return { disabled: found.id };
      }
      id = found.id;
    }
    try {
      await client.deleteUser(id);
    } catch (error) {
      if (isGone(error)) return "undone";
      // It cannot be deleted now, but it need not keep access until it can.
      await restrictJellyfinUser(client, id).catch(() => undefined);
      throw error;
    }
    return "undone";
  },
  async remove(context, { externalId }) {
    if (!externalId) return "gone";
    const client = jellyfin(context);
    let policy: Record<string, unknown>;
    try {
      policy = await client.userPolicy(externalId);
    } catch (error) {
      if (isGone(error)) return "gone";
      throw error;
    }
    if (policy.IsDisabled !== true) await client.setUserPolicy(externalId, { ...policy, IsDisabled: true });
    return "removed";
  }
};

function plexOwnerToken(context: ProviderContext): string {
  if (!context.server.token) throw new WatchSyncError(`Plex server ${context.server.name} is not signed in.`);
  return context.server.token;
}

async function machineIdentifier(context: ProviderContext): Promise<string> {
  if (context.server.machineIdentifier) return context.server.machineIdentifier;
  return (await new PlexServerClient(context.server.url, plexOwnerToken(context), context.clientIdentifier).identity()).machineIdentifier;
}

async function sharesOf(context: ProviderContext, accountId: string) {
  const plexTv = new PlexTvClient(context.clientIdentifier);
  const shares = await plexTv.sharedServers(plexOwnerToken(context), await machineIdentifier(context));
  return shares.filter((share) => share.userId === accountId);
}

const plexProvider: InviteProvider = {
  async libraries(context) {
    const sections = await new PlexServerClient(context.server.url, plexOwnerToken(context), context.clientIdentifier).librarySections();
    return sections.map((section) => ({ id: section.key, name: section.title, type: section.type }));
  },
  async check(context, identity) {
    const plex = identity.plex;
    if (!plex) throw new JoinRefused("Sign in with Plex first.");
    if (context.server.accountId && plex.accountId === context.server.accountId) throw new JoinRefused("This Plex account owns the server already.", 409);
    if ((await sharesOf(context, plex.accountId)).length > 0) throw new JoinRefused("This Plex account already has access.", 409);
  },
  async grant(context, libraryIds, identity, progress) {
    const plex = identity.plex;
    if (!plex) throw new JoinRefused("Sign in with Plex first.");
    const owner = plexOwnerToken(context);
    const machine = await machineIdentifier(context);
    const plexTv = new PlexTvClient(context.clientIdentifier);
    // Sharing names libraries by plex.tv's ids, which differ from the section keys the server and the invite use.
    const sections = await plexTv.serverSections(owner, machine);
    const sectionIds = libraryIds.map((key) => sections.find((section) => section.key === key)?.id);
    if (sectionIds.some((id) => !id)) throw new WatchSyncError("A library this invite shares is no longer on the Plex server.");
    progress.sending();
    await plexTv.shareServer(owner, machine, plex.email || plex.username, sectionIds as string[]);
    await progress.created(plex.accountId);
    // Accepting with the person's own sign-in saves them a trip to their email. If it fails, the invite waits in Plex.
    let pending: boolean;
    try {
      const shares = (await plexTv.pendingShares(plex.token)).filter((share) => (!context.server.accountId || share.ownerId === context.server.accountId) && (!share.machineIdentifier || share.machineIdentifier === machine));
      for (const share of shares) await plexTv.acceptShare(plex.token, share.id);
      pending = shares.length === 0;
    } catch {
      pending = true;
    }
    const serverAccessToken = await sharesOf(context, plex.accountId).then((shares) => shares.find((share) => share.accessToken)?.accessToken ?? null).catch(() => null);
    return { externalId: plex.accountId, username: plex.username, pending, serverAccessToken };
  },
  // The person had no share before the join, which refuses anyone who does, so any share there now is the join's.
  async undo(context, { externalId }) {
    return await plexProvider.remove(context, { externalId, pendingRef: null }) === "gone" ? "absent" : "undone";
  },
  async remove(context, { externalId }) {
    if (!externalId) return "gone";
    const shares = await sharesOf(context, externalId);
    if (shares.length === 0) return "gone";
    if (shares.some((share) => !share.id)) throw new WatchSyncError("plex.tv did not say which share to remove.");
    const plexTv = new PlexTvClient(context.clientIdentifier);
    const machine = await machineIdentifier(context);
    for (const share of shares) await plexTv.removeSharedServer(plexOwnerToken(context), machine, share.id!);
    return "removed";
  }
};

export const inviteProviders: Record<InviteServerKind, InviteProvider> = {
  jellyfin: jellyfinProvider,
  plex: plexProvider
};
