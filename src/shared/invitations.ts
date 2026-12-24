import type { MediaServerKind } from "./mediaServers";

/**
 * Invitations: links that let someone join SRTL's Plex and Jellyfin servers.
 * Each server kind an invite can grant has a provider on the server
 * (`src/server/lib/invitations/providers.ts`); adding a kind means adding it
 * here and giving it a provider.
 */
export const inviteServerKinds = ["jellyfin", "plex"] as const satisfies readonly MediaServerKind[];
export type InviteServerKind = (typeof inviteServerKinds)[number];

export function supportsInvites(kind: MediaServerKind): kind is InviteServerKind {
  return (inviteServerKinds as readonly string[]).includes(kind);
}

/** Limits for the create form and the server's checks. */
export const inviteLimits = {
  maxUses: 1000,
  maxValidDays: 365,
  maxAccountDays: 3650,
  maxLabelLength: 80,
  maxLibraries: 100,
  getStartedMaxLength: 4000
} as const;

/** The code part of a `/join/<code>` link: 22 base64url characters, 128 random bits. */
export const inviteCodePattern = /^[A-Za-z0-9_-]{22}$/;

export interface InviteLibrary {
  id: string;
  name: string;
  /** What the server calls the library's type, such as movie, show or tvshows. */
  type: string | null;
}

export interface InviteGrantInput {
  serverId: string;
  /** Library ids: a Plex section key or a Jellyfin library id. */
  libraryIds: string[];
}

export interface InviteCreateInput {
  label?: string;
  /** Days until the link stops working; null never expires. */
  validDays: number | null;
  /** How many people may join with it; null for no limit. */
  maxUses: number | null;
  /** Days of access each person gets from joining; null keeps access until it is removed. */
  accountDays: number | null;
  grants: InviteGrantInput[];
}

export type InviteStatus = "active" | "expired" | "used_up" | "revoked";

export interface InviteGrant {
  serverId: string;
  serverName: string;
  kind: InviteServerKind;
  libraries: Array<{ id: string; name: string }>;
}

export interface InviteRecord {
  id: number;
  label: string | null;
  code: string;
  status: InviteStatus;
  createdAt: string;
  createdBy: string | null;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
  accountDays: number | null;
  revokedAt: string | null;
  grants: InviteGrant[];
}

/** pending: the person still has to sign up on that server, so SRTL does not know the account yet. */
export type JoinedAccountState = "pending" | "active" | "removed" | "remove_failed";

export interface JoinedAccount {
  serverId: string;
  serverName: string;
  kind: InviteServerKind;
  /** Null while the account is pending. */
  username: string | null;
  state: JoinedAccountState;
  error: string | null;
}

export interface JoinedUser {
  id: number;
  name: string;
  inviteId: number | null;
  inviteLabel: string | null;
  joinedAt: string;
  /** When access ends on its own; null keeps it until removed. */
  expiresAt: string | null;
  removedAt: string | null;
  removedBy: string | null;
  removalReason: "manual" | "expired" | null;
  watchSyncPairId: number | null;
  /** The join did not finish and SRTL is still undoing it on at least one server. */
  joinFailed: boolean;
  accounts: JoinedAccount[];
}

export interface InviteServer {
  id: string;
  name: string;
  kind: InviteServerKind;
  /** Plex needs a signed-in owner token and Jellyfin an API key before it can be offered. */
  ready: boolean;
}

export interface InvitationsState {
  invites: InviteRecord[];
  users: JoinedUser[];
  servers: InviteServer[];
  getStarted: string;
  /** SRTL_JOIN_ORIGIN, the public address links are copied with; null uses this page's own address. */
  joinOrigin: string | null;
}

// Public join page. It is shown to anyone with a link, so it carries no server names or addresses.

export interface JoinInvite {
  servers: InviteServerKind[];
}

export interface JoinPlexStart {
  ticket: string;
  authUrl: string;
  expiresAt: string;
}

export type JoinPlexStatus = { status: "waiting" } | { status: "expired" } | { status: "authorized"; username: string };

export interface JoinRequest {
  plexTicket?: string;
  jellyfin?: { username: string; password: string };
}

export interface JoinResult {
  /** url: where the person finishes signing up, for a server where they create their own account. */
  accounts: Array<{ kind: InviteServerKind; username: string | null; pending: boolean; url?: string | null }>;
  getStarted: string;
}

export const inviteServerLabels: Record<InviteServerKind, string> = { jellyfin: "Jellyfin", plex: "Plex" };

/** What Remove access does to one account, as the confirmation lists it. */
export const inviteRemovalText: Record<InviteServerKind, (username: string, serverName: string) => string> = {
  jellyfin: (username, serverName) => `Disable ${username} on ${serverName}`,
  plex: (username, serverName) => `Unshare ${serverName} from ${username}`
};

export const jellyfinUsernamePattern = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
export const jellyfinPasswordLimits = { min: 8, max: 128 } as const;

/** The Get started text, as blocks. Plain text only: headings, paragraphs, lists and http(s) links, never HTML. */
export type GetStartedInline = { kind: "text"; text: string } | { kind: "link"; text: string; href: string };
export type GetStartedBlock =
  | { kind: "heading"; content: GetStartedInline[] }
  | { kind: "paragraph"; content: GetStartedInline[] }
  | { kind: "list"; items: GetStartedInline[][] };

const linkPattern = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,2000})\)/g;

/** Keeps a link only when it parses as http or https; anything else stays as its text. */
export function safeHref(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function inline(text: string): GetStartedInline[] {
  const parts: GetStartedInline[] = [];
  let last = 0;
  for (const match of text.matchAll(linkPattern)) {
    const index = match.index ?? 0;
    const href = safeHref(match[2]!);
    if (!href) continue;
    if (index > last) parts.push({ kind: "text", text: text.slice(last, index) });
    parts.push({ kind: "link", text: match[1]!, href });
    last = index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

/**
 * Reads the Get started text: `# ` starts a heading, `- ` a list item, a blank
 * line ends a paragraph, and `[label](https://...)` is a link.
 */
export function parseGetStarted(source: string): GetStartedBlock[] {
  const blocks: GetStartedBlock[] = [];
  let paragraph: string[] = [];
  let list: GetStartedInline[][] | null = null;
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", content: inline(paragraph.join(" ")) });
    paragraph = [];
    if (list) blocks.push({ kind: "list", items: list });
    list = null;
  };
  for (const raw of source.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (line.startsWith("# ")) { flush(); blocks.push({ kind: "heading", content: inline(line.slice(2).trim()) }); continue; }
    if (line.startsWith("- ")) {
      if (paragraph.length) { blocks.push({ kind: "paragraph", content: inline(paragraph.join(" ")) }); paragraph = []; }
      (list ??= []).push(inline(line.slice(2).trim()));
      continue;
    }
    if (list) { blocks.push({ kind: "list", items: list }); list = null; }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

export function inviteStatus(invite: { revokedAt: string | null; expiresAt: string | null; maxUses: number | null; uses: number }, now = Date.now()): InviteStatus {
  if (invite.revokedAt) return "revoked";
  if (invite.expiresAt && Date.parse(invite.expiresAt) <= now) return "expired";
  if (invite.maxUses !== null && invite.uses >= invite.maxUses) return "used_up";
  return "active";
}
