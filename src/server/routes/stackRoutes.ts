import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import { passwordHashing } from "../auth";
import type { Db } from "../db/database";
import * as schema from "../db/schema";
import { AppError } from "../errors";
import { recordActionAudit } from "../lib/actionAudit";
import { clearStackHold, evaluateStackHold, readStackHold, setStackHold } from "../lib/stackHold";
import { StackHelperError, type StackHelper } from "../lib/stackHelper";
import type { NowPlayingHub } from "../lib/nowPlaying/hub";
import { recordSecurityEvent } from "../securityEvents";
import {
  stackActions,
  stackHelperCompatibility,
  stackHeldJobTypes,
  stackListLimits,
  stackLogDefaultLines,
  stackLogMaxLines,
  stackNamePattern,
  stackOperationLabels,
  stackSourcePattern,
  stackUnprintablePattern,
  stackUrlProblem,
  type StackAction,
  type StackDefinition,
  type StackDefinitionInput,
  type StackHelperStatus,
  type StackHelperUpdateResult,
  type StackImpact,
  type StackListSettings,
  type StackOperationSummary,
  type StacksState
} from "../../shared/stacks";
import type { JobType } from "../../shared/types";
import { stackForMount, type RequiredMountMonitor } from "../lib/requiredMounts";

/** Every route of the feature sits under this prefix, so a reverse proxy can refuse all of them with one rule. */
export const stacksRoutePrefix = "/api/stacks";

const passwordField = z.string({ error: "Enter your password" }).min(1, "Enter your password").max(256);
const passwordBody = z.object({ password: passwordField }).strict();
const stackParams = z.object({ stack: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, "Unknown stack"), action: z.enum(stackActions) });
const bootBody = z
  .object({ password: passwordField, autostart: z.boolean().optional(), holdNextBoot: z.boolean().optional() })
  .strict()
  .refine((body) => body.autostart !== undefined || body.holdNextBoot !== undefined, "Choose a boot setting to change");
const operationParams = z.object({ id: z.string().regex(/^[0-9a-f]{16}$/, "Unknown operation") });
const logParams = z.object({ stack: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, "Unknown stack") });
const logQuery = z
  .object({
    container: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,199}$/, "Unknown container").optional(),
    lines: z.coerce.number().int().min(1).max(stackLogMaxLines).optional()
  })
  .strict();
const printable = (value: string) => !stackUnprintablePattern.test(value);
const operationQuery = z.object({ since: z.coerce.number().int().min(0).max(10_000_000).optional() });
const mountCheckInput = z
  .object({
    path: z.string().trim().min(1, "Enter the mount check's folder").max(stackListLimits.pathChars).regex(/^\//, "A mount check's folder must start with /").refine(printable, "A mount check's folder has characters that cannot be printed"),
    fstype: z.string().trim().max(stackListLimits.fstypeChars).refine(printable, "A filesystem type has characters that cannot be printed").nullable(),
    mountpoint: z.boolean(),
    notEmpty: z.boolean()
  })
  .strict();
const stackInput = z
  .object({
    name: z.string().regex(stackNamePattern, "A stack name is 1 to 40 lowercase letters, digits or dashes"),
    label: z.string().trim().min(1, "Enter a label for every stack").max(stackListLimits.labelChars).refine(printable, "A label has characters that cannot be printed"),
    source: z.string().regex(stackSourcePattern, "Pick a project or unit for every stack"),
    self: z.boolean(),
    gate: z.boolean(),
    srtlDepends: z.boolean(),
    downAll: z.boolean(),
    health: z.enum(["healthy", "running"]),
    url: z
      .string()
      .trim()
      .max(stackListLimits.urlChars)
      .superRefine((url, context) => {
        const problem = stackUrlProblem(url);
        if (problem) context.addIssue({ code: "custom", message: `${problem.charAt(0).toUpperCase()}${problem.slice(1)}` });
      })
      .nullable(),
    mounts: z.array(mountCheckInput).max(stackListLimits.mountChecks)
  })
  .strict();
const stackListBody = z
  .object({
    password: passwordField,
    revision: z.string().regex(/^[0-9a-f]{16}$/, "Reload the stack list and try again"),
    stacks: z.array(stackInput).min(1, "Keep at least one stack").max(stackListLimits.stacks)
  })
  .strict();
const actionRateLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } };

export interface StackRouteOptions {
  helper: StackHelper;
  /** SRTL's own version, for the command that installs the matching helper. */
  appVersion: string;
  /** SRTL_REQUIRED_MOUNTS, shown next to the stack that holds each one. */
  requiredMounts?: RequiredMountMonitor;
  /** Active Now Playing streams, or null when the media servers did not answer in time. */
  activeStreams: () => Promise<number | null>;
  /** How long SRTL waits for its running file work to pause before a stack it depends on goes down. */
  drainTimeoutMs?: number;
  /** The worker reuses its view of SRTL's hold for up to a second, so a job it claims just before the hold shows up
   * only appears this long after the hold was written. */
  drainMinimumMs?: number;
  drainPollMs?: number;
  /** How often SRTL looks at an action it started, to clear its hold once the action ends. */
  watchPollMs?: number;
}

/** Counts the Now Playing streams by watching the hub until its first snapshot, as a page would. */
export function nowPlayingStreamCount(hub: NowPlayingHub, timeoutMs = 8_000): Promise<number | null> {
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (count: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      queueMicrotask(() => unsubscribe?.());
      resolve(count);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    unsubscribe = hub.subscribe((event) => {
      if (event.type === "sessions") finish(event.snapshot.streams.length);
    });
    if (done) unsubscribe();
  });
}

function helperFailure(error: unknown): never {
  if (error instanceof StackHelperError) {
    const status =
      error.code === "busy" || error.code === "conflict" || error.code === "downgrade" || error.code === "unsafe_folder" || error.code === "compose_mismatch"
        ? 409
        : error.code === "not_published" || error.code === "download_failed" || error.code === "verify_failed"
          ? 502
        : error.code === "unknown_stack" || error.code === "unknown_container" || error.code === "not_found"
          ? 404
          : error.code === "not_allowed" || error.code === "bad_request" || error.code === "unknown_source"
            ? 400
            : 503;
    throw new AppError(error.message, status, { code: error.code ?? error.problem });
  }
  throw error;
}

/** Running jobs of the kinds SRTL pauses, held by a worker that is still alive. */
async function runningHeldJobs(db: Db, now = Date.now()): Promise<Array<{ id: number; type: JobType }>> {
  const recent = new Date(now - 60_000).toISOString();
  const rows = await db
    .select({ id: schema.jobs.id, type: schema.jobs.type })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.status, "running"), inArray(schema.jobs.type, [...stackHeldJobTypes]), gte(schema.jobs.heartbeatAt, recent)));
  return rows.map((row) => ({ id: row.id, type: row.type as JobType }));
}

/** What a save changed, by stack name, for the audit entry. */
export function stackListChange(before: StackDefinition[], after: StackDefinition[]): { added: string[]; removed: string[]; changed: string[]; reordered: boolean; summary: string } {
  const comparable = (stack: StackDefinition) =>
    JSON.stringify([stack.label, stack.source, stack.self, stack.gate, stack.srtlDepends, stack.downAll, stack.health, stack.url, stack.mounts.map((mount) => [mount.path, mount.fstype, mount.mountpoint, mount.notEmpty])]);
  const previous = new Map(before.map((stack) => [stack.name, stack]));
  const names = new Set(after.map((stack) => stack.name));
  const added = after.filter((stack) => !previous.has(stack.name)).map((stack) => stack.name);
  const removed = before.filter((stack) => !names.has(stack.name)).map((stack) => stack.name);
  const changed = after.filter((stack) => previous.has(stack.name) && comparable(previous.get(stack.name)!) !== comparable(stack)).map((stack) => stack.name);
  const kept = after.map((stack) => stack.name).filter((name) => previous.has(name));
  const reordered = kept.join("\n") !== before.map((stack) => stack.name).filter((name) => names.has(name)).join("\n");
  const parts = [
    added.length ? `added ${added.join(", ")}` : null,
    removed.length ? `removed ${removed.join(", ")}` : null,
    changed.length ? `changed ${changed.join(", ")}` : null,
    reordered ? "changed the order" : null
  ].filter(Boolean);
  return { added, removed, changed, reordered, summary: parts.length ? `Saved the stack list: ${parts.join("; ")}` : "Saved the stack list unchanged" };
}

export function registerStackRoutes(app: FastifyInstance, db: Db, options: StackRouteOptions): void {
  const { helper, requiredMounts } = options;
  const requiredMountPaths = requiredMounts?.mounts.map((mount) => mount.path) ?? [];
  /** SRTL needs this stack up: marked so in the helper's stack list, or its mount checks cover a required mount. */
  const srtlNeeds = (stack: StackHelperStatus["stacks"][number]) =>
    stack.srtlDepends || requiredMountPaths.some((mountPath) => stackForMount(mountPath, [stack]) !== null);
  const drainTimeoutMs = options.drainTimeoutMs ?? 90_000;
  const drainPollMs = options.drainPollMs ?? 500;
  const drainMinimumMs = options.drainMinimumMs ?? 2_500;
  const watchPollMs = options.watchPollMs ?? 2_000;
  const watchers = new Set<NodeJS.Timeout>();
  app.addHook("onClose", async () => {
    for (const timer of watchers) clearTimeout(timer);
    watchers.clear();
  });

  const confirmPassword = async (request: FastifyRequest, reply: FastifyReply, password: string, action: string): Promise<boolean> => {
    const session = request.adminSession;
    if (!session) throw new AppError("Authentication required", 401);
    const [user] = await db.select({ passwordHash: schema.adminUsers.passwordHash }).from(schema.adminUsers).where(eq(schema.adminUsers.id, session.userId)).limit(1);
    if (user && (await passwordHashing.verify(password, user.passwordHash))) return true;
    await recordSecurityEvent(db, { event: "reauthentication_failed", request, userId: session.userId, username: session.username, sessionId: session.id, details: { action } });
    await reply.code(401).send({ error: "That password is not right.", code: "wrong_password" });
    return false;
  };

  /** Clears SRTL's hold once the helper reports the action finished, or after the hold's own lifetime. */
  const releaseHoldAfter = (operationId: string | null) => {
    const started = Date.now();
    const check = async () => {
      let finished = operationId === null;
      if (!finished) {
        try {
          const page = await helper.operation(operationId!, 1_000_000);
          finished = page.state !== "running";
        } catch (error) {
          // A helper that restarted no longer knows the action, so it has ended one way or another.
          finished = error instanceof StackHelperError && error.code === "not_found";
        }
      }
      if (finished || Date.now() - started > 60 * 60_000) {
        await clearStackHold(db).catch((error: unknown) => app.log.error({ err: error }, "Could not clear the stack hold"));
        return;
      }
      schedule();
    };
    const schedule = () => {
      const timer = setTimeout(() => {
        watchers.delete(timer);
        void check();
      }, watchPollMs);
      timer.unref();
      watchers.add(timer);
    };
    schedule();
  };

  /** Pauses SRTL's file work and waits for running jobs to step back, before a mount can go away. */
  const pauseFileWork = async (label: string, stack: string | null, action: StackOperationSummary["action"]) => {
    await setStackHold(db, { action, stack, label });
    const settled = Date.now() + drainMinimumMs;
    const deadline = Date.now() + drainTimeoutMs;
    while (Date.now() < settled || (await runningHeldJobs(db)).length > 0) {
      if (Date.now() >= deadline) {
        await clearStackHold(db);
        throw new AppError("SRTL's running scans, copies or purges did not pause in time, so nothing was changed. Try again in a minute.", 409, { code: "work_not_paused" });
      }
      await new Promise((resolve) => setTimeout(resolve, drainPollMs));
    }
  };

  const loadStatus = async (): Promise<StackHelperStatus> => {
    try {
      return await helper.status();
    } catch (error) {
      return helperFailure(error);
    }
  };

  // A hold SRTL left behind when it restarted mid-action ends once the helper is idle again.
  const clearStaleHold = async (status: StackHelperStatus) => {
    const stored = await readStackHold(db);
    if (stored && !status.operation && Date.now() - Date.parse(stored.since) > 30_000) await clearStackHold(db);
  };

  app.get(stacksRoutePrefix, async (_request, reply): Promise<StacksState> => {
    reply.header("Cache-Control", "no-store");
    let status: StackHelperStatus | null = null;
    let problem: StacksState["problem"] = null;
    let message: string | null = null;
    let failure: StackHelperError | null = null;
    try {
      status = await helper.status();
      await clearStaleHold(status);
    } catch (error) {
      if (!(error instanceof StackHelperError)) throw error;
      failure = error;
      problem = error.problem;
      message = error.message;
    }
    const hold = await evaluateStackHold(
      db,
      helper,
      async () => {
        if (status) return status;
        throw failure ?? new StackHelperError("unreachable", "");
      },
      requiredMounts
    );
    const mounts = (await requiredMounts?.statuses()) ?? [];
    return {
      configured: problem !== "not_configured",
      problem,
      message,
      status,
      hold,
      mounts: mounts.map((mount) => ({ ...mount, stack: status ? stackForMount(mount.path, status.stacks) : null })),
      helper: status ? stackHelperCompatibility(status, options.appVersion) : null
    };
  });

  // Settings > Stacks. Reading the list and what can be added is not an action: no password, no audit entry.
  app.get(`${stacksRoutePrefix}/list`, async (_request, reply): Promise<StackListSettings> => {
    reply.header("Cache-Control", "no-store");
    const empty = { list: null, candidates: null, candidatesError: null };
    let status: StackHelperStatus;
    try {
      status = await helper.status();
    } catch (error) {
      if (!(error instanceof StackHelperError)) throw error;
      return { configured: error.problem !== "not_configured", problem: error.problem, message: error.message, helper: null, ...empty };
    }
    const compatibility = stackHelperCompatibility(status, options.appVersion);
    if (!compatibility.upToDate) return { configured: true, problem: null, message: null, helper: compatibility, ...empty };
    const [list, candidates] = await Promise.allSettled([helper.listStacks(), helper.stackCandidates()]);
    if (list.status === "rejected") {
      if (!(list.reason instanceof StackHelperError)) throw list.reason;
      return { configured: list.reason.problem !== "not_configured", problem: list.reason.problem, message: list.reason.message, helper: compatibility, ...empty };
    }
    const candidatesError = candidates.status === "rejected" ? (candidates.reason instanceof StackHelperError ? candidates.reason.message : "The stack helper could not list the projects and units on the host.") : null;
    return { configured: true, problem: null, message: null, helper: compatibility, list: list.value, candidates: candidates.status === "fulfilled" ? candidates.value : null, candidatesError };
  });

  app.put(`${stacksRoutePrefix}/list`, { config: actionRateLimit }, async (request, reply) => {
    const body = stackListBody.parse(request.body ?? {});
    if (!(await confirmPassword(request, reply, body.password, "stacks.list"))) return reply;
    const compatibility = stackHelperCompatibility(await loadStatus(), options.appVersion);
    if (!compatibility.upToDate) throw new AppError(`The stack helper is version ${compatibility.version}; editing stacks needs ${compatibility.requiredVersion} or newer.`, 409, { code: "helper_outdated" });
    const stacks: StackDefinitionInput[] = body.stacks.map((stack) => ({
      ...stack,
      url: stack.url || null,
      mounts: stack.mounts.map((mount) => ({ ...mount, fstype: mount.fstype || null }))
    }));
    try {
      const before = (await helper.listStacks()).stacks;
      const saved = await helper.saveStacks(stacks, body.revision);
      const change = stackListChange(before, saved.stacks);
      await recordActionAudit(db, request, {
        action: "stack.list_saved",
        summary: change.summary,
        targets: { stacks: saved.stacks.map((stack) => stack.name), added: change.added, removed: change.removed, changed: change.changed, reordered: change.reordered, revision: saved.revision }
      });
      return { list: saved };
    } catch (error) {
      return helperFailure(error);
    }
  });

  // The helper replaces itself with the helper of this SRTL's release. SRTL sends only its own version; the
  // helper downloads from its fixed release location and checks the sha256 before it swaps the file.
  app.post(`${stacksRoutePrefix}/helper-update`, { config: actionRateLimit }, async (request, reply) => {
    const { password } = passwordBody.parse(request.body ?? {});
    if (!(await confirmPassword(request, reply, password, "stacks.helper_update"))) return reply;
    const compatibility = stackHelperCompatibility(await loadStatus(), options.appVersion);
    if (!compatibility.canUpdate) throw new AppError(`Stack helper ${compatibility.version} cannot update itself. Run the update command on the host.`, 409, { code: "helper_outdated" });
    if (compatibility.upToDate) throw new AppError(`The stack helper is already ${compatibility.version}.`, 409, { code: "up_to_date" });
    // The helper restarts after the update. While it does, the worker cannot tell whether storage is up and
    // would requeue running file work, so the update waits for that work to finish.
    if ((await runningHeldJobs(db)).length > 0) throw new AppError("A scan, copy or purge is running. Update the helper after it finishes.", 409, { code: "file_work_running" });
    let result: StackHelperUpdateResult;
    try {
      result = await helper.updateHelper(options.appVersion);
    } catch (error) {
      return helperFailure(error);
    }
    await recordActionAudit(db, request, {
      action: "stack.helper_updated",
      summary: result.updated ? `Updated the stack helper from ${result.from} to ${result.to}` : `The stack helper was already the one of SRTL ${options.appVersion}`,
      targets: { from: result.from, to: result.to, release: options.appVersion, updated: result.updated }
    });
    return { result };
  });

  app.get(`${stacksRoutePrefix}/impact`, async (_request, reply): Promise<StackImpact> => {
    reply.header("Cache-Control", "no-store");
    const [pausedJobs, activeStreams] = await Promise.all([runningHeldJobs(db), options.activeStreams().catch(() => null)]);
    return { runningCopies: pausedJobs.filter((job) => job.type === "copy").length, pausedJobs, activeStreams };
  });

  app.get(`${stacksRoutePrefix}/operations/:id`, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { id } = operationParams.parse(request.params);
    const { since } = operationQuery.parse(request.query);
    try {
      return await helper.operation(id, since ?? 0);
    } catch (error) {
      return helperFailure(error);
    }
  });

  // Reading is not an action: no password, no hold, no audit entry.
  app.get(`${stacksRoutePrefix}/stats`, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return await helper.stats();
    } catch (error) {
      return helperFailure(error);
    }
  });

  app.get(`${stacksRoutePrefix}/:stack/logs`, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { stack } = logParams.parse(request.params);
    const { container, lines } = logQuery.parse(request.query);
    try {
      return await helper.logs(stack, container ?? null, lines ?? stackLogDefaultLines);
    } catch (error) {
      return helperFailure(error);
    }
  });

  app.post(`${stacksRoutePrefix}/updates/check`, { config: actionRateLimit }, async () => {
    try {
      return await helper.checkUpdates();
    } catch (error) {
      return helperFailure(error);
    }
  });

  app.post(`${stacksRoutePrefix}/:stack/:action`, { config: actionRateLimit }, async (request, reply) => {
    const { stack: name, action } = stackParams.parse(request.params);
    const { password } = passwordBody.parse(request.body ?? {});
    if (!(await confirmPassword(request, reply, password, `stacks.${action}`))) return reply;
    const status = await loadStatus();
    const stack = status.stacks.find((item) => item.name === name);
    if (!stack) throw new AppError("No stack has that name.", 404, { code: "unknown_stack" });
    if (status.operation) throw new AppError("Another stack action is running. Wait for it to finish.", 409, { code: "busy" });
    const takesStorageDown = srtlNeeds(stack) && action !== "start";
    if (takesStorageDown) await pauseFileWork(stack.label, stack.name, action);
    let operation: StackOperationSummary;
    try {
      operation = await helper.act(action as StackAction, stack.name);
    } catch (error) {
      if (takesStorageDown) await clearStackHold(db);
      return helperFailure(error);
    }
    if (takesStorageDown) releaseHoldAfter(operation.id);
    await recordActionAudit(db, request, {
      action: "stack.action",
      summary: `${stackOperationLabels[action]} ${stack.label}`,
      targets: { stack: stack.name, action, operation: operation.id }
    });
    return { operation };
  });

  for (const [path, action] of [["ordered-start", "up-all"], ["ordered-stop", "down-all"]] as const) {
    app.post(`${stacksRoutePrefix}/${path}`, { config: actionRateLimit }, async (request, reply) => {
      const { password } = passwordBody.parse(request.body ?? {});
      if (!(await confirmPassword(request, reply, password, `stacks.${action}`))) return reply;
      const status = await loadStatus();
      if (status.operation) throw new AppError("Another stack action is running. Wait for it to finish.", 409, { code: "busy" });
      const takesStorageDown = action === "down-all" && status.stacks.some((stack) => srtlNeeds(stack) && stack.downAll);
      if (takesStorageDown) await pauseFileWork("every stack", null, action);
      let operation: StackOperationSummary;
      try {
        operation = action === "up-all" ? await helper.orderedStart() : await helper.orderedStop();
      } catch (error) {
        if (takesStorageDown) await clearStackHold(db);
        return helperFailure(error);
      }
      if (takesStorageDown) releaseHoldAfter(operation.id);
      await recordActionAudit(db, request, { action: "stack.action", summary: stackOperationLabels[action], targets: { action, operation: operation.id } });
      return { operation };
    });
  }

  app.put(`${stacksRoutePrefix}/boot`, { config: actionRateLimit }, async (request, reply) => {
    const body = bootBody.parse(request.body ?? {});
    if (!(await confirmPassword(request, reply, body.password, "stacks.boot"))) return reply;
    try {
      let boot = body.autostart !== undefined ? await helper.setAutostart(body.autostart) : null;
      if (body.holdNextBoot !== undefined) boot = await helper.holdNextBoot(body.holdNextBoot);
      const changes = [
        body.autostart === undefined ? null : `auto-start ${body.autostart ? "on" : "off"}`,
        body.holdNextBoot === undefined ? null : body.holdNextBoot ? "next boot held" : "next boot hold cleared"
      ].filter(Boolean);
      await recordActionAudit(db, request, { action: "stack.boot_settings", summary: `Changed stack boot settings: ${changes.join(", ")}`, targets: { autostart: body.autostart, holdNextBoot: body.holdNextBoot } });
      return { boot };
    } catch (error) {
      return helperFailure(error);
    }
  });
}
