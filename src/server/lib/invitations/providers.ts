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
  grant(context: ProviderContext, libraryIds: string[], identity: JoinIdentity): Promise<GrantedAccount>;
  /** Takes back a grant made earlier in the same join, after a later step failed. */
  rollback(context: ProviderContext, account: GrantedAccount): Promise<void>;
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

const jellyfinProvider: InviteProvider = {
  async libraries(context) {
    return jellyfin(context).libraries();
  },
  async check(context, identity) {
    if (!identity.jellyfin) throw new JoinRefused("Choose a username and password.");
    const wanted = identity.jellyfin.username.toLowerCase();
    if ((await jellyfin(context).users()).some((user) => user.name.toLowerCase() === wanted)) throw new JoinRefused("That username is taken. Choose another.", 409);
  },
  async grant(context, libraryIds, identity) {
    const input = identity.jellyfin;
    if (!input) throw new JoinRefused("Choose a username and password.");
    const client = jellyfin(context);
    let created: { id: string; policy: Record<string, unknown> | null };
    try {
      created = await client.createUser(input.username, input.password);
    } catch (error) {
      // Jellyfin answers 400 to a name that exists, which another join can take between the check and here.
      if (error instanceof WatchSyncError && error.httpStatus === 400) throw new JoinRefused("That username is taken. Choose another.", 409);
      throw error;
    }
    try {
      const policy = created.policy ?? await client.userPolicy(created.id);
      await client.setUserPolicy(created.id, { ...policy, IsAdministrator: false, IsDisabled: false, IsHidden: true, EnableAllFolders: false, EnabledFolders: libraryIds });
    } catch (error) {
      // An account without its library limits must not stay behind.
      await client.deleteUser(created.id).catch(() => undefined);
      throw error;
    }
    return { externalId: created.id, username: input.username, pending: false };
  },
  async rollback(context, account) {
    if (account.externalId) await jellyfin(context).deleteUser(account.externalId);
  },
  async remove(context, { externalId }) {
    if (!externalId) return "gone";
    const client = jellyfin(context);
    let policy: Record<string, unknown>;
    try {
      policy = await client.userPolicy(externalId);
    } catch (error) {
      if (error instanceof WatchSyncError && error.httpStatus === 404) return "gone";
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
  async grant(context, libraryIds, identity) {
    const plex = identity.plex;
    if (!plex) throw new JoinRefused("Sign in with Plex first.");
    const owner = plexOwnerToken(context);
    const machine = await machineIdentifier(context);
    const plexTv = new PlexTvClient(context.clientIdentifier);
    // Sharing names libraries by plex.tv's ids, which differ from the section keys the server and the invite use.
    const sections = await plexTv.serverSections(owner, machine);
    const sectionIds = libraryIds.map((key) => sections.find((section) => section.key === key)?.id);
    if (sectionIds.some((id) => !id)) throw new WatchSyncError("A library this invite shares is no longer on the Plex server.");
    await plexTv.shareServer(owner, machine, plex.email || plex.username, sectionIds as string[]);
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
  async rollback(context, account) {
    await plexProvider.remove(context, { externalId: account.externalId, pendingRef: null });
  },
  async remove(context, { externalId }) {
    if (!externalId) return "gone";
    const shares = (await sharesOf(context, externalId)).filter((share) => share.id);
    if (shares.length === 0) return "gone";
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
