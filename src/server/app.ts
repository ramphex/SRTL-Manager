import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { STATUS_CODES } from "node:http";
import path from "node:path";
import fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import compress from "@fastify/compress";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import { AppError, toClientError } from "./errors";
import packageJson from "../../package.json";
import type { AppConfig } from "./config";
import { loadConfig, secretKeyOptions } from "./config";
import { dummyPasswordHash, findActiveSession, hasOwner, type SessionPolicy } from "./auth";
import { createPasswordVerificationGate, LoginThrottle } from "./loginThrottle";
import { PasswordPrompt } from "./passwordPrompt";
import { pruneSecurityEvents, RejectedWebhookLog } from "./securityEvents";
import { createSessionAccess, sessionCookieSettings } from "./sessionAccess";
import { SetupTokenGate } from "./setupToken";
import { openDatabase, type DatabaseContext } from "./db/database";
import * as schema from "./db/schema";
import { desc, eq } from "drizzle-orm";
import { isPathConfigurationBlocked, reconcileEnvironmentPaths } from "./lib/pathConfiguration";
import { canAdoptEnvironmentPathsBeforeInitialScan, isOnboardingComplete, reconcileOnboardingState } from "./lib/onboarding";
import { JobRunner } from "./jobs/jobRunner";
import { registerAccountRoutes } from "./routes/accountRoutes";
import { registerAuthRoutes } from "./routes/authRoutes";
import { registerSettingsRoutes } from "./routes/settingsRoutes";
import { registerLibraryRoutes } from "./routes/libraryRoutes";
import { registerAuditRoutes } from "./routes/auditRoutes";
import { registerJobRoutes } from "./routes/jobRoutes";
import { registerActionAuditRoutes } from "./routes/actionAuditRoutes";
import { registerSystemRoutes } from "./routes/systemRoutes";
import { registerPathConfigurationRoutes } from "./routes/pathConfigurationRoutes";
import { registerOnboardingRoutes } from "./routes/onboardingRoutes";
import { registerRadarrRoutes, webhookInstanceId } from "./routes/radarrRoutes";
import { registerDamagedRoutes } from "./routes/damagedRoutes";
import { registerOrphanRoutes } from "./routes/orphanRoutes";
import { registerBrokenLinkRoutes } from "./routes/brokenLinkRoutes";
import { registerReRequestRoutes } from "./routes/reRequestRoutes";
import { registerMediaServerRoutes } from "./routes/mediaServerRoutes";
import { registerWatchSyncRoutes } from "./routes/watchSyncRoutes";
import { registerNowPlayingRoutes } from "./routes/nowPlayingRoutes";
import { registerBackupRoutes } from "./routes/backupRoutes";
import { nowPlayingStreamCount, registerStackRoutes, type StackRouteOptions } from "./routes/stackRoutes";
import { stackHelperFor, type StackHelper } from "./lib/stackHelper";
import { registerInviteAdminRoutes, registerJoinRoutes } from "./routes/inviteRoutes";
import type { FailureThrottle } from "./loginThrottle";
import { RequiredMountMonitor, runOnceMountsUp } from "./lib/requiredMounts";
import type { RequiredMountsHealth } from "../shared/mounts";
import { getBackupState } from "./lib/backups";
import { authenticateRadarrWebhook } from "./lib/radarr";
import { authenticateSonarrWebhook } from "./lib/sonarr";
import { registerSonarrRoutes, sonarrWebhookInstanceId } from "./routes/sonarrRoutes";
import { configureExtraSymlinkFolders } from "./lib/extraSymlinkFolders";
import { configureOutboundPolicy } from "./lib/outboundPolicy";
import { isRestrictedRequest, loadSensitiveRoots, scrubIpAddresses, scrubText, scrubValue, type RestrictedViewRuntime } from "./lib/restrictedView";
import { loadAndInstallSecretKey } from "./lib/secretBox";
import { applyRouteAccessPolicy, defaultBodyLimitBytes, isDirectLoopbackRequest, isReservedPath, type RouteEntry, type WebhookKind } from "./routeAccess";
import { roleHasPermission } from "../shared/permissions";

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  database: DatabaseContext;
  jobs: JobRunner;
  /** Every route as registered, for audits of the access policy. */
  routes: ReadonlyArray<{ method: string; url: string }>;
}

function formatValidationError(error: ZodError): string {
  return error.issues[0]?.message ?? "Validation failed";
}

function isJoinApiRoute(url: string | undefined): boolean {
  return url === "/api/join" || Boolean(url?.startsWith("/api/join/"));
}

const permissionsPolicy = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()";

function mutationOriginAllowed(requestProtocol: string, requestHost: string | undefined, origin: string, allowedOrigins: string[]): boolean {
  const normalizedOrigin = origin.replace(/\/$/, "");
  if (allowedOrigins.length > 0) return allowedOrigins.includes(normalizedOrigin);
  if (!requestHost) return false;
  try {
    return new URL(normalizedOrigin).origin === new URL(`${requestProtocol}://${requestHost}`).origin;
  } catch {
    return false;
  }
}

export interface CreateAppOptions {
  /** Where request and error logs are written. Defaults to standard output; tests pass a stream to read them. */
  logStream?: NodeJS.WritableStream;
  /** Access entries for routes a test adds to the app. The server itself never passes any. */
  extraRouteEntries?: readonly RouteEntry[];
  /** Replaces the stack helper reached over its socket. Tests pass a fake. */
  stackHelper?: StackHelper | null;
  stackRouteTiming?: Pick<StackRouteOptions, "drainTimeoutMs" | "drainMinimumMs" | "drainPollMs" | "watchPollMs" | "activeStreams">;
  /** Replaces the check of SRTL_REQUIRED_MOUNTS. Tests pass one with a fake probe. */
  requiredMounts?: RequiredMountMonitor;
  /** How often SRTL looks again for its required mounts before it checks the storage paths. */
  storagePathsPollMs?: number;
  /** Replaces the join page's wrong-code throttle. Tests pass one with their own limits. */
  joinCodeThrottle?: FailureThrottle;
}

/** A join link's code is a secret, so request logs show where it was without it. */
export function redactJoinCode(url: string): string {
  return url.replace(/^\/join\/[^/?#]+/i, "/join/[code]");
}

function requestLogFields(request: FastifyRequest) {
  return { method: request.method, url: redactJoinCode(request.url), host: request.host, remoteAddress: request.ip, remotePort: request.socket?.remotePort, socketAddress: request.socket?.remoteAddress };
}

/**
 * Answers a request Fastify refuses before routing, such as a URL that cannot be decoded. No hook runs for it, so the
 * headers every other response gets are set here. The path stays out of the answer and the log: it may hold a join code.
 */
function rejectUnroutableRequest(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  const statusCode = error.statusCode ?? 400;
  const requestId = String(request.id);
  request.log.warn({ code: error.code }, "Request rejected");
  void reply.code(statusCode).header("X-Request-Id", requestId).header("X-Content-Type-Options", "nosniff").send({ error: STATUS_CODES[statusCode] ?? "Request failed", code: error.code.toLowerCase(), requestId });
}

export async function createApp(overrides: Partial<AppConfig> = {}, options: CreateAppOptions = {}): Promise<AppContext> {
  const config = loadConfig(overrides);
  const secretKey = loadAndInstallSecretKey(secretKeyOptions(config.rootDir, config.dataDir));
  configureOutboundPolicy(config.outboundPolicy);
  configureExtraSymlinkFolders(config.extraSymlinkFolders);
  const database = await openDatabase({ databaseUrl: config.databaseUrl, migrate: config.autoMigrate, discardUnreadableCredentials: config.discardUnreadableCredentials });
  await reconcileOnboardingState(database.db);
  const requiredMounts = options.requiredMounts ?? new RequiredMountMonitor(config.requiredMounts);
  // A required mount that is not up yet would look like a moved storage root, so the paths are checked once every
  // one is up. The web page and API serve meanwhile, so the Stacks page can start what is missing.
  let storagePathsWaiting: string | null = null;
  const storagePaths = await runOnceMountsUp(
    requiredMounts,
    async () => reconcileEnvironmentPaths(database.db, config.paths, { allowDirectAdoptionBeforeInventory: await canAdoptEnvironmentPathsBeforeInitialScan(database.db) }),
    {
      pollMs: options.storagePathsPollMs,
      onWaiting: (reason) => { storagePathsWaiting = reason; },
      onReady: () => { app.log.warn("Required mounts are up; storage paths checked."); },
      onError: (error) => { app.log.error({ err: error }, "Storage paths could not be checked; retrying."); }
    }
  );
  const jobs = new JobRunner(database.db);

  // Each request gets a short random ID. It is logged with every line for the request and sent back to the
  // client, so a user can quote it and the matching server log entry can be found.
  const app = fastify({ logger: { ...(options.logStream ? { stream: options.logStream } : {}), serializers: { req: requestLogFields } }, trustProxy: config.trustProxy, bodyLimit: defaultBodyLimitBytes, genReqId: () => randomBytes(5).toString("hex"), frameworkErrors: rejectUnroutableRequest });
  if (storagePathsWaiting) app.log.warn(`Waiting for the required mounts before checking the storage paths: ${storagePathsWaiting}.`);
  app.addHook("onClose", async () => storagePaths.stop());
  if (secretKey.source === "generated") {
    app.log.warn(`Created the secret key for stored credentials at ${secretKey.path}. Back it up separately from database backups: without it, saved tokens and API keys cannot be read.`);
  }
  app.decorateRequest("adminSession", null);
  app.decorateRequest("adminUser", null);
  const sessionPolicy: SessionPolicy = {
    idleTimeoutMs: config.sessionIdleTimeoutHours * 60 * 60 * 1_000,
    maxAgeMs: config.sessionMaxAgeDays * 24 * 60 * 60 * 1_000
  };
  const joinOrigin = config.invites.enabled ? config.invites.joinOrigin : null;
  const trustedOrigins = config.publicOrigin && !config.allowedOrigins.includes(config.publicOrigin) ? [...config.allowedOrigins, config.publicOrigin] : config.allowedOrigins;
  const sessions = createSessionAccess(database.db, sessionCookieSettings(config.sessionCookieName, config.sessionCookieSecure, trustedOrigins), sessionPolicy);
  const setupTokens = new SetupTokenGate({
    dataDir: config.dataDir,
    configuredToken: config.setupToken,
    log: { warn: (message) => app.log.warn(message), info: (message) => app.log.info(message) }
  });
  // Computed once up front so the first sign-in with an unknown username takes no longer than later ones.
  void dummyPasswordHash().catch((error: unknown) => app.log.error({ err: error }, "Could not prepare the password check"));
  // Every route gets its access policy stamped on before anything can register one.
  const routes: Array<{ method: string; url: string }> = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method: String(method), url: route.url });
    applyRouteAccessPolicy(route, options.extraRouteEntries);
  });
  // The only place an error becomes a response. Clients get a safe message, a code and the request ID;
  // the full error (stack, SQL, paths, upstream detail) goes to the server log only.
  app.setErrorHandler((error, request, reply) => {
    const requestId = String(request.id);
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: formatValidationError(error), code: "validation_failed", requestId, issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) });
    }
    if (error instanceof Error && (error as { statusCode?: unknown }).statusCode === 403 && request.routeOptions.url === "/*") {
      // The static file server refuses non-canonical paths; answer like any other unknown path.
      return reply.code(404).send({ error: "Not found" });
    }
    const clientError = toClientError(error);
    const detail = error instanceof AppError ? error.detail : undefined;
    if (clientError.expected) request.log.warn({ err: error, ...(detail ? { detail } : {}) }, "Request rejected");
    else request.log.error({ err: error }, "Request failed");
    return reply.code(clientError.statusCode).send({ error: clientError.message, code: clientError.code, requestId });
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: null
      }
    },
    frameguard: { action: "deny" },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: false }
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Permissions-Policy", permissionsPolicy);
    reply.header("X-Request-Id", request.id);
  });
  // Rate limits count IPv6 clients by /64 (the plugin's default for its own key), and
  // routes with their own key use clientBucket for the same reason.
  await app.register(rateLimit, { global: false, ipv6Subnet: 64 });
  const anonymousRateLimit = app.createRateLimit({ max: config.anonymousRequestsPerMinute, timeWindow: 60_000 });
  await app.register(compress, {
    encodings: ["br", "gzip"],
    globalDecompression: false,
    threshold: 1024
  });
  if (config.allowedOrigins.length > 0) {
    await app.register(cors, { origin: config.allowedOrigins, credentials: true });
  }
  await app.register(cookie);

  app.addHook("onRequest", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const origin = request.headers.origin;
    const fetchSite = request.headers["sec-fetch-site"];
    // A sibling subdomain counts as same-site, so without an origin to check it is refused too.
    if (fetchSite === "cross-site" || (fetchSite === "same-site" && !origin)) {
      await reply.code(403).send({ error: "Cross-site requests are not allowed" });
      return;
    }
    if (origin && !mutationOriginAllowed(request.protocol, request.headers.host, origin, trustedOrigins)) {
      // The join page may live on its own public hostname; that origin may call the join API and nothing else.
      if (joinOrigin && origin.replace(/\/$/, "") === joinOrigin && isJoinApiRoute(request.routeOptions.url)) return;
      await reply.code(403).send({ error: "Request origin is not allowed" });
    }
  });

  // The instance a webhook names: null for the original Radarr URL, undefined when the id is not one.
  const webhookInstance: Record<WebhookKind, (request: FastifyRequest) => string | null | undefined> = {
    radarr: (request) => { try { return webhookInstanceId(request); } catch { return undefined; } },
    sonarr: (request) => { try { return sonarrWebhookInstanceId(request); } catch { return undefined; } }
  };
  const authenticateWebhook = async (kind: WebhookKind, request: FastifyRequest): Promise<boolean> => {
    const header = request.headers["x-srtl-webhook-secret"];
    const token = typeof header === "string" ? header : undefined;
    const instanceId = webhookInstance[kind](request);
    if (instanceId === undefined) return false;
    if (kind === "radarr") return authenticateRadarrWebhook(database.db, instanceId, token);
    return instanceId !== null && authenticateSonarrWebhook(database.db, instanceId, token);
  };
  const rejectedWebhooks = new RejectedWebhookLog(database.db);

  // Counts a request made without a session. Returns true once it has answered 429.
  const rejectOverAnonymousLimit = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    const limit = await anonymousRateLimit(request);
    if (limit.isAllowed || !limit.isExceeded) return false;
    reply.header("Retry-After", String(limit.ttlInSeconds));
    await reply.code(429).send({ error: "Too many requests" });
    return true;
  };

  // Default-deny guard. It runs before the body is read and decides only from
  // the matched route's config, which applyRouteAccessPolicy stamps on every route
  // from the route table. A route with no table entry has no permission and refuses
  // every session.
  app.addHook("onRequest", async (request, reply) => {
    if (reply.sent) return;
    if (request.is404) {
      if (await rejectOverAnonymousLimit(request, reply)) return;
      // Answered here, before the body would be read and parsed for a route that does not exist.
      if (request.method !== "GET" && request.method !== "HEAD") await reply.code(404).send({ error: "Not found" });
      return;
    }
    const routeConfig = request.routeOptions.config;
    const access = routeConfig.auth ?? "session";
    if (access === "public") {
      await rejectOverAnonymousLimit(request, reply);
      return;
    }
    if (access === "internal" && isDirectLoopbackRequest(request)) return;
    if (access === "webhook") {
      const kind = routeConfig.webhook;
      if (!kind || !(await authenticateWebhook(kind, request))) {
        if (kind) await rejectedWebhooks.record(request, kind, webhookInstance[kind](request));
        if (!(await rejectOverAnonymousLimit(request, reply))) await reply.code(401).send({ error: "Invalid webhook credentials" });
        return;
      }
    } else {
      const session = await sessions.resolve(request, reply);
      if (!session) {
        if (!(await rejectOverAnonymousLimit(request, reply))) await reply.code(401).send({ error: "Authentication required" });
        return;
      }
      request.adminUser = { userId: session.userId, username: session.username };
      if (session.mustChangePassword && !routeConfig.duringPasswordChange) {
        await reply.code(403).send({ error: "Change your temporary password to continue.", code: "password_change_required" });
        return;
      }
      if (!routeConfig.permission || !roleHasPermission(session.role, routeConfig.permission)) {
        if (!routeConfig.permission) request.log.error({ route: request.routeOptions.url }, "Route has no entry in the access table");
        await reply.code(403).send({ error: "You do not have permission to do that.", code: "forbidden" });
        return;
      }
    }
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const libraryLock = routeConfig.libraryLock ?? "enforced";
    if (libraryLock === "exempt") return;
    if (await isPathConfigurationBlocked(database.db)) {
      await reply.code(423).send({ error: "Managed storage paths changed. Complete the required path migration before modifying the library." });
      return;
    }
    if (libraryLock === "pathMigrationOnly") return;
    if (!(await isOnboardingComplete(database.db))) {
      await reply.code(423).send({ error: "Complete initial setup before modifying the library." });
    }
  });

  // A body can take a long time to arrive, and the account can change in the meantime. Decide again before the handler runs.
  app.addHook("preHandler", async (request, reply) => {
    const session = request.adminSession;
    const routeConfig = request.routeOptions.config;
    if (!session || routeConfig.auth !== "session" || request.method === "GET" || request.method === "HEAD") return;
    const current = await findActiveSession(database.db, session.tokenHash);
    if (!current) {
      await reply.code(401).send({ error: "Authentication required" });
      return;
    }
    request.adminSession = current;
    request.adminUser = { userId: current.userId, username: current.username };
    if (current.mustChangePassword && !routeConfig.duringPasswordChange) {
      await reply.code(403).send({ error: "Change your temporary password to continue.", code: "password_change_required" });
    } else if (!routeConfig.permission || !roleHasPermission(current.role, routeConfig.permission)) {
      await reply.code(403).send({ error: "You do not have permission to do that.", code: "forbidden" });
    }
  });

  // The last step of every response to an account without `settings.manage`, wherever the response came from.
  const restrictedViewRuntime: RestrictedViewRuntime = { paths: config.paths, backupDir: config.backupDir, dataDir: config.dataDir };
  const scrubbed = new WeakSet<FastifyRequest>();
  app.addHook("preSerialization", async (request, _reply, payload) => {
    if (!isRestrictedRequest(request)) return payload;
    scrubbed.add(request);
    if (request.routeOptions.config?.publicData) return scrubIpAddresses(payload);
    return scrubValue(payload, await loadSensitiveRoots(database.db, restrictedViewRuntime));
  });
  app.addHook("onSend", async (request, _reply, payload) => {
    if (typeof payload !== "string" || scrubbed.has(request) || !isRestrictedRequest(request)) return payload;
    if (request.routeOptions.config?.publicData) return scrubIpAddresses(payload) as string;
    return scrubText(payload, await loadSensitiveRoots(database.db, restrictedViewRuntime));
  });

  if (config.apiDocsEnabled) {
    // Loaded only when wanted, so an instance without API docs never runs this code.
    const [{ default: swagger }, { default: swaggerUi }] = await Promise.all([import("@fastify/swagger"), import("@fastify/swagger-ui")]);
    await app.register(swagger, {
      openapi: {
        info: {
          title: "SRTL Manager API",
          version: packageJson.version
        }
      }
    });
    await app.register(swaggerUi, { routePrefix: "/documentation" });
  }

  const backupRuntime = { defaultLocation: config.backupDir, paths: config.paths, appFolders: { rootDir: config.rootDir, dataDir: config.dataDir, webRoot: config.webRoot } };
  const workerHealth = async () => {
    await database.pool.query("select 1");
    const workers = await database.db
      .select()
      .from(schema.workerHeartbeats)
      .where(eq(schema.workerHeartbeats.status, "running"))
      .orderBy(desc(schema.workerHeartbeats.heartbeatAt));
    const latestWorker = workers[0] ?? null;
    const now = Date.now();
    const readyWorkerCount = workers.reduce((capacity, worker) => {
      const heartbeatAt = Date.parse(worker.heartbeatAt);
      return Number.isFinite(heartbeatAt) && Math.max(0, now - heartbeatAt) <= 30_000 ? capacity + worker.capacity : capacity;
    }, 0);
    const staleWorkerCount = workers.reduce((capacity, worker) => {
      const heartbeatAt = Date.parse(worker.heartbeatAt);
      return !Number.isFinite(heartbeatAt) || Math.max(0, now - heartbeatAt) > 30_000 ? capacity + worker.capacity : capacity;
    }, 0);
    const expectedWorkerCount = config.jobConcurrency.maxRunningJobs;
    const ready = readyWorkerCount >= expectedWorkerCount;
    // Only the kind of problem: this answer goes to local health checks, which have no business seeing paths.
    const backupState = await getBackupState(database.db, backupRuntime).catch(() => null);
    return {
      ok: ready,
      database: "ready",
      backups: backupState ? backupState.alert?.kind ?? (backupState.settings.enabled ? "ok" : "disabled") : "unknown",
      worker: ready ? "ready" : workers.length > 0 ? "stale" : "not_started",
      workerHeartbeatAt: latestWorker?.heartbeatAt ?? null,
      expectedWorkerCount,
      readyWorkerCount,
      staleWorkerCount
    };
  };
  app.get("/api/health/live", async () => ({ ok: true, service: "running" }));
  app.get("/api/health/ready", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (_request, reply) => {
    const health = await workerHealth();
    return health.ok ? health : reply.code(503).send(health);
  });
  app.get("/api/health", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request) => {
    const health = await workerHealth();
    if (!requiredMounts.configured) return { ...health, ok: true };
    const statuses = await requiredMounts.statuses();
    const role = request.adminSession?.role;
    const storage: RequiredMountsHealth = {
      configured: statuses.length,
      down: statuses.filter((status) => !status.up).length,
      // Paths only for people who see them in Settings anyway.
      ...(role && roleHasPermission(role, "settings.manage") ? { mounts: statuses } : {})
    };
    return { ...health, ok: true, storage };
  });
  const throttle = new LoginThrottle();
  const passwordPrompt = new PasswordPrompt(database.db);
  registerAuthRoutes(app, database.db, {
    sessions,
    setupTokens,
    throttle,
    verificationGate: createPasswordVerificationGate(),
    passwordPrompt,
    securityEventRetentionDays: config.jobHistoryRetentionDays,
    stacksEnabled: config.stacks.enabled && (options.stackHelper !== undefined ? options.stackHelper !== null : true),
    invitesEnabled: config.invites.enabled
  });

  registerAccountRoutes(app, database.db, { throttle, passwordPrompt });
  registerOnboardingRoutes(app, database.db);
  registerSettingsRoutes(app, database.db);
  registerRadarrRoutes(app, database.db);
  registerSonarrRoutes(app, database.db);
  registerMediaServerRoutes(app, database.db);
  registerWatchSyncRoutes(app, database.db, jobs);
  const nowPlaying = registerNowPlayingRoutes(app, database.db, { limits: config.nowPlayingStreams, restrictedView: restrictedViewRuntime, geoipDir: config.geoipDir, geoipBundledDir: path.join(config.rootDir, "geolite2") });
  registerLibraryRoutes(app, database.db, jobs);
  registerAuditRoutes(app, database.db, jobs);
  registerOrphanRoutes(app, database.db, jobs);
  registerBrokenLinkRoutes(app, database.db, jobs);
  registerDamagedRoutes(app, database.db, jobs);
  registerReRequestRoutes(app, database.db);
  registerJobRoutes(app, jobs, database.db);
  registerActionAuditRoutes(app, database.db);
  registerBackupRoutes(app, database.db, jobs, backupRuntime);
  registerSystemRoutes(app);
  registerPathConfigurationRoutes(app, database.db, jobs, config.paths);
  const stackHelper = options.stackHelper !== undefined ? options.stackHelper : stackHelperFor(config.stacks);
  if (config.stacks.enabled && stackHelper) {
    registerStackRoutes(app, database.db, { helper: stackHelper, passwordPrompt, appVersion: packageJson.version, requiredMounts, activeStreams: () => nowPlayingStreamCount(nowPlaying), ...options.stackRouteTiming });
  }
  if (config.invites.enabled) {
    registerInviteAdminRoutes(app, database.db, { joinOrigin: config.invites.joinOrigin });
    registerJoinRoutes(app, database.db, { webRoot: config.webRoot, codeThrottle: options.joinCodeThrottle });
  }

  const indexPath = path.join(config.webRoot, "index.html");
  if (fs.existsSync(indexPath)) {
    await app.register(fastifyStatic, {
      root: config.webRoot,
      prefix: "/",
      cacheControl: false,
      maxAge: 0,
      immutable: false,
      dotfiles: "deny",
      setHeaders(reply, filePath) {
        const relativePath = path.relative(config.webRoot, filePath);
        const isHashedAsset = relativePath.startsWith(`assets${path.sep}`);
        reply.header("Cache-Control", isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache");
        if (relativePath === "service-worker.js") reply.header("Service-Worker-Allowed", "/");
      }
    });
    // Unknown paths get the app shell only for page loads outside the API, docs and asset prefixes.
    app.setNotFoundHandler(async (request, reply) => {
      if ((request.method !== "GET" && request.method !== "HEAD") || isReservedPath(request.url)) {
        return reply.code(404).send({ error: "Not found" });
      }
      return reply.type("text/html").sendFile("index.html", { maxAge: 0, immutable: false });
    });
  } else {
    app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ error: "Not found" }));
  }

  const pruneEvents = () =>
    pruneSecurityEvents(database.db, config.jobHistoryRetentionDays).catch((error: unknown) => app.log.error({ err: error }, "Could not prune security events"));
  await pruneEvents();
  const pruneTimer = setInterval(() => void pruneEvents(), 60 * 60 * 1_000);
  pruneTimer.unref();

  app.addHook("onClose", async () => {
    clearInterval(pruneTimer);
    await database.close();
  });

  if (await hasOwner(database.db)) setupTokens.complete();
  else setupTokens.prepare();

  return { app, config, database, jobs, routes };
}
