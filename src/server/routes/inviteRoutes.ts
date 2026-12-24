import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db/database";
import { clientBucket } from "../clientAddress";
import { AppError } from "../errors";
import { recordActionAudit } from "../lib/actionAudit";
import { mediaServerIdSchema } from "../lib/mediaServers";
import {
  checkJoinPlexSignIn,
  createInvite,
  getInvitationsState,
  InviteInvalid,
  joinWithInvite,
  listInviteLibraries,
  publicInvite,
  removeJoinedAccess,
  revokeInvite,
  saveGetStarted,
  startJoinPlexSignIn
} from "../lib/invitations/invitations";
import { markInterruptedJoins } from "../lib/invitations/failedJoins";
import { FailureThrottle, type ThrottlePolicy } from "../loginThrottle";
import { idParamsSchema } from "../requestIds";
import type { InviteCreateInput, JoinRequest } from "../../shared/invitations";

/** Wrong codes per client before it has to wait: 10, then 1 minute doubling up to 1 hour. */
export const joinCodeThrottlePolicy: ThrottlePolicy = { freeAttempts: 10, baseLockMs: 60_000, maxLockMs: 60 * 60_000, resetAfterMs: 60 * 60_000 };

export interface JoinRouteOptions {
  /** Where the built join page lives. Without it, `/join/<code>` answers 404 (as in tests without a client build). */
  webRoot: string;
  /** Overrides the wrong-code throttle; tests use a short one. */
  codeThrottle?: FailureThrottle;
}

const idParams = idParamsSchema;
const serverParams = z.object({ serverId: mediaServerIdSchema });
const codeBody = z.object({ code: z.string().max(64) });
const ticketBody = codeBody.extend({ ticket: z.string().max(64) });

/**
 * The public join page and its API. Everything sits under `/join` and `/api/join`, so a reverse proxy can expose these
 * and nothing else. No route reads a session, and every answer is small: a wrong, expired, used up or revoked code all
 * get the same 404. The code travels in the request body, never in an API URL.
 */
export function registerJoinRoutes(app: FastifyInstance, db: Db, options: JoinRouteOptions): void {
  const throttle = options.codeThrottle ?? new FailureThrottle(joinCodeThrottlePolicy);
  const joinPage = path.join(options.webRoot, "join.html");

  // Joins cut off by a restart are undone by the worker at its next look, not once they count as stale.
  app.addHook("onReady", async () => {
    try {
      await markInterruptedJoins(db);
    } catch (error) {
      app.log.error({ err: error }, "Interrupted joins could not be checked; the worker will find them");
    }
  });

  const guarded = <T>(handler: (request: FastifyRequest) => Promise<T>) => async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    const bucket = clientBucket(request.ip);
    const wait = throttle.retryAfterMs(bucket);
    if (wait > 0) {
      reply.header("Retry-After", String(Math.ceil(wait / 1000)));
      throw new AppError("Too many tries. Wait a while, then try again.", 429, { code: "join_throttled" });
    }
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof InviteInvalid) throttle.failure(bucket);
      throw error;
    }
  };

  app.get("/join/:code", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (_request, reply) => {
    if (!fs.existsSync(joinPage)) return reply.code(404).send({ error: "Not found" });
    reply.header("Cache-Control", "no-store");
    return reply.type("text/html").sendFile("join.html", { maxAge: 0, immutable: false });
  });

  app.post("/api/join/invite", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, guarded(async (request) => publicInvite(db, codeBody.parse(request.body).code)));

  app.post("/api/join/plex", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, guarded(async (request) => startJoinPlexSignIn(db, codeBody.parse(request.body).code)));

  // Polled every few seconds while the person approves the sign-in at plex.tv.
  app.post("/api/join/plex/check", { config: { rateLimit: { max: 40, timeWindow: "1 minute" } } }, guarded(async (request) => {
    const body = ticketBody.parse(request.body);
    return checkJoinPlexSignIn(db, body.code, body.ticket);
  }));

  app.post("/api/join", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, guarded(async (request) => {
    const body = codeBody.passthrough().parse(request.body);
    return joinWithInvite(db, body.code, body as JoinRequest, request.log);
  }));
}

export interface InviteAdminRouteOptions {
  joinOrigin: string | null;
}

/** Invites and the people who joined through them. Session routes with the invites.manage permission, never public. */
export function registerInviteAdminRoutes(app: FastifyInstance, db: Db, options: InviteAdminRouteOptions): void {
  const state = () => getInvitationsState(db, { joinOrigin: options.joinOrigin });
  const actor = (request: FastifyRequest) => request.adminUser?.username ?? null;

  app.get("/api/invites", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return state();
  });

  app.get("/api/invites/servers/:serverId/libraries", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) => {
    return { libraries: await listInviteLibraries(db, serverParams.parse(request.params).serverId) };
  });

  app.post("/api/invites", async (request) => {
    if (!request.adminUser) throw new AppError("Authentication required", 401);
    const invite = await createInvite(db, request.body as InviteCreateInput, request.adminUser.userId);
    await recordActionAudit(db, request, {
      action: "invite.create",
      summary: `Created invite${invite.label ? ` "${invite.label}"` : ` #${invite.id}`}`,
      targets: { inviteId: invite.id, servers: invite.grants.map((grant) => grant.serverName), maxUses: invite.maxUses, expiresAt: invite.expiresAt, accountDays: invite.accountDays }
    });
    return { invite, state: await state() };
  });

  app.post("/api/invites/:id/revoke", async (request) => {
    const invite = await revokeInvite(db, idParams.parse(request.params).id, actor(request));
    await recordActionAudit(db, request, { action: "invite.revoke", summary: `Revoked invite${invite.label ? ` "${invite.label}"` : ` #${invite.id}`}`, targets: { inviteId: invite.id } });
    return state();
  });

  app.post("/api/invites/users/:id/remove-access", async (request) => {
    const outcome = await removeJoinedAccess(db, idParams.parse(request.params).id, "manual", actor(request), request.log);
    await recordActionAudit(db, request, {
      action: "invite.remove_access",
      summary: `Removed access for ${outcome.name}${outcome.failed.length ? " (some servers refused)" : ""}`,
      targets: { joinedUserId: outcome.userId, name: outcome.name, failed: outcome.failed.map((entry) => entry.serverName), ...(outcome.revokedInviteId ? { revokedInviteId: outcome.revokedInviteId } : {}) }
    });
    return { outcome, state: await state() };
  });

  app.put("/api/invites/get-started", async (request) => {
    const body = z.object({ text: z.string() }).parse(request.body);
    await saveGetStarted(db, body.text);
    return state();
  });
}
