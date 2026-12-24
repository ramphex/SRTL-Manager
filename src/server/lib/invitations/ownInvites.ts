import { and, eq, inArray, isNull } from "drizzle-orm";
import { nowIso, type Db } from "../../db/database";
import * as schema from "../../db/schema";

// An invite belongs to the account that made it, by username, as `invites.created_by` keeps it.

/** Stops every link an account made, when the account is disabled or deleted. People who joined keep their access. */
export async function revokeInvitesBy(db: Db, username: string, actor: string): Promise<number> {
  const revoked = await db.update(schema.invites).set({ revokedAt: nowIso(), revokedBy: actor })
    .where(and(eq(schema.invites.createdBy, username), isNull(schema.invites.revokedAt))).returning({ id: schema.invites.id });
  if (revoked.length) await db.delete(schema.invitePlexSignIns).where(inArray(schema.invitePlexSignIns.inviteId, revoked.map((invite) => invite.id)));
  return revoked.length;
}

/** Keeps invites with the account that made them when it changes its username. */
export async function renameInviteCreator(db: Db, from: string, to: string): Promise<void> {
  if (from !== to) await db.update(schema.invites).set({ createdBy: to }).where(eq(schema.invites.createdBy, from));
}
