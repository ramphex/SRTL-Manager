import { bigint, index, integer, pgTable, primaryKey, serial, text } from "drizzle-orm/pg-core";

// Invite links. The code is kept twice: its SHA-256 for lookups, and sealed with the secret key so the link can be copied again.
export const invites = pgTable("invites", {
  id: serial("id").primaryKey(),
  codeHash: text("code_hash").notNull().unique(),
  code: text("code").notNull(),
  label: text("label"),
  // JSON: [{ serverId, libraryIds, libraryNames }]
  grants: text("grants").notNull(),
  maxUses: integer("max_uses"),
  uses: integer("uses").notNull().default(0),
  expiresAt: text("expires_at"),
  accountDays: integer("account_days"),
  createdAt: text("created_at").notNull(),
  createdBy: text("created_by"),
  revokedAt: text("revoked_at"),
  revokedBy: text("revoked_by")
});

// People who joined through an invite.
export const inviteUsers = pgTable("invite_users", {
  id: serial("id").primaryKey(),
  inviteId: integer("invite_id").references(() => invites.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  joinedAt: text("joined_at").notNull(),
  expiresAt: text("expires_at"),
  removedAt: text("removed_at"),
  removedBy: text("removed_by"),
  removalReason: text("removal_reason"),
  // The last time SRTL tried to remove access, so a server that refuses is tried again later rather than every minute.
  removalAttemptedAt: text("removal_attempted_at"),
  watchSyncPairId: integer("watch_sync_pair_id")
}, (table) => [index("invite_users_expires_idx").on(table.expiresAt)]);

// One account per server a person joined.
export const inviteUserAccounts = pgTable("invite_user_accounts", {
  userId: integer("user_id").notNull().references(() => inviteUsers.id, { onDelete: "cascade" }),
  serverId: text("server_id").notNull(),
  kind: text("kind").notNull(),
  // The server's own id for the account: the Jellyfin user id or the plex.tv account id. Null while the account is
  // pending: on a server where people sign up themselves, it is filled in once they have.
  externalId: text("external_id"),
  username: text("username"),
  // The server's id for a grant still waiting on the person, such as a single-use sign-up invite.
  pendingRef: text("pending_ref"),
  // JSON: the library ids access was granted to.
  libraryIds: text("library_ids").notNull(),
  state: text("state").notNull(),
  lastError: text("last_error"),
  removedAt: text("removed_at")
}, (table) => [primaryKey({ columns: [table.userId, table.serverId] }), index("invite_user_accounts_server_idx").on(table.serverId, table.externalId)]);

// A Plex sign-in started from a join page. The ticket is the page's proof that it started this sign-in.
export const invitePlexSignIns = pgTable("invite_plex_sign_ins", {
  ticketHash: text("ticket_hash").primaryKey(),
  inviteId: integer("invite_id").notNull().references(() => invites.id, { onDelete: "cascade" }),
  pinId: bigint("pin_id", { mode: "number" }).notNull(),
  // Sealed with the secret key once the person approves the sign-in.
  accountToken: text("account_token"),
  accountId: text("account_id"),
  accountName: text("account_name"),
  accountEmail: text("account_email"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull()
}, (table) => [index("invite_plex_sign_ins_expires_idx").on(table.expiresAt)]);
