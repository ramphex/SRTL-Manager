import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { NowPlayingSettings } from "../../shared/nowPlaying";
import { onAccountChanged } from "../accounts";
import { assertSessionActive } from "../auth";
import { defaultNowPlayingStreamLimits, type NowPlayingStreamLimits } from "../config";
import { getJsonSetting, setSetting, type Db } from "../db/database";
import { AppError } from "../errors";
import { recordActionAudit } from "../lib/actionAudit";
import { loadMediaServers, mediaServerClientIdentifier, mediaServerIdSchema } from "../lib/mediaServers";
import { GeoDatabaseUpdater, type GeoDatabaseTiming } from "../lib/nowPlaying/geoDatabase";
import { NowPlayingHub, type NowPlayingEvent } from "../lib/nowPlaying/hub";
import { SourceResolver } from "../lib/nowPlaying/sourceResolver";
import { isRestrictedRequest, loadSensitiveRoots, scrubValue, type RestrictedViewRuntime, type SensitiveRoot } from "../lib/restrictedView";

const settingKey = "nowPlaying";
const defaultSettings: NowPlayingSettings = { geoLookup: true };
const settingsSchema = z.object({ geoLookup: z.boolean() });
const stopSchema = z.object({
  serverId: mediaServerIdSchema,
  sessionKey: z.string().min(1).max(200),
  message: z.string().trim().max(250, "Keep the message under 250 characters.")
});
// Pictures only: an SVG is a document that can carry scripts.
const posterTypes = new Map([["image/jpeg", "image/jpeg"], ["image/jpg", "image/jpeg"], ["image/png", "image/png"], ["image/webp", "image/webp"], ["image/gif", "image/gif"]]);
const posterParams = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{32}$/) });

export async function loadNowPlayingSettings(db: Db): Promise<NowPlayingSettings> {
  const saved = await getJsonSetting<Partial<NowPlayingSettings>>(db, settingKey, {});
  return { geoLookup: typeof saved.geoLookup === "boolean" ? saved.geoLookup : defaultSettings.geoLookup };
}

export interface NowPlayingRouteOptions {
  limits?: Partial<NowPlayingStreamLimits>;
  restrictedView?: RestrictedViewRuntime;
  // Where updated copies of the GeoLite2 City database are kept (SRTL_GEOIP_DIR). Without it, locations come from
  // plex.tv alone.
  geoipDir?: string;
  // The copy that came with SRTL (`geolite2` next to the app in the image).
  geoipBundledDir?: string;
  geoDatabaseTiming?: Partial<GeoDatabaseTiming>;
}

// Live sessions over server-sent events. Upstream connections exist only while a browser holds this stream open.
// Each stream belongs to the session that opened it: it closes once that session signs out or expires, and the
// number of open streams is capped per session, per account and overall, with a few places kept for admins.
export function registerNowPlayingRoutes(app: FastifyInstance, db: Db, options: NowPlayingRouteOptions = {}): NowPlayingHub {
  const limits = { ...defaultNowPlayingStreamLimits, ...options.limits };
  const resolver = new SourceResolver(db);
  let geoDatabase: GeoDatabaseUpdater | null = null;
  const hub = new NowPlayingHub({
    loadServers: () => loadMediaServers(db),
    clientIdentifier: () => mediaServerClientIdentifier(db),
    loadSettings: () => loadNowPlayingSettings(db),
    resolveSource: (serverId, mappings, filePath, fresh) => resolver.resolve(serverId, mappings, filePath, fresh),
    geoDatabase: () => geoDatabase?.active() ?? null,
    onError: (message) => app.log.warn(message)
  });
  if (options.geoipDir) {
    geoDatabase = new GeoDatabaseUpdater({
      db,
      directory: options.geoipDir,
      bundledDirectory: options.geoipBundledDir ?? path.join(process.cwd(), "geolite2"),
      onChange: () => hub.geoDatabaseChanged(),
      enabled: async () => (await loadNowPlayingSettings(db)).geoLookup,
      log: { info: (message) => app.log.info(message), warn: (message) => app.log.warn(message) },
      timing: options.geoDatabaseTiming
    });
    const updater = geoDatabase;
    app.addHook("onReady", async () => {
      void updater.start().catch((error: unknown) => app.log.warn(`The GeoLite2 City database could not be loaded: ${error instanceof Error ? error.message : String(error)}`));
    });
  }
  const openStreams = new Map<string, Set<() => void>>();
  const streamsByUser = new Map<number, Set<() => void>>();
  let openStreamCount = 0;
  // A changed account loses its streams at once; the browser's reconnect then goes through the guard as the account now is.
  const stopListening = onAccountChanged((userId) => {
    for (const close of [...(streamsByUser.get(userId) ?? [])]) close();
  });
  app.addHook("onClose", async () => {
    geoDatabase?.stop();
    stopListening();
    for (const streams of [...openStreams.values()]) for (const close of [...streams]) close();
    hub.close();
  });

  app.get("/api/now-playing/events", async (request, reply) => {
    // The route guard has already accepted this session; the stream keeps checking it.
    const session = request.adminSession;
    if (!session) return reply.code(401).send({ error: "Authentication required" });
    const sessionKey = session.tokenHash;
    const restricted = isRestrictedRequest(request);
    const refuse = (message: string) => reply.code(429).header("Retry-After", "10").send({ error: message });
    const sessionStreams = openStreams.get(sessionKey) ?? new Set<() => void>();
    const userStreams = streamsByUser.get(session.userId) ?? new Set<() => void>();
    if (sessionStreams.size >= limits.perSession) return refuse(`Now Playing is already open in ${limits.perSession} tabs for this sign-in. Close one and try again.`);
    if (userStreams.size >= limits.perUser) return refuse(`Now Playing is already open ${limits.perUser} times for this account. Close one and try again.`);
    if (openStreamCount >= limits.total - (restricted ? limits.reservedForAdmins : 0)) return refuse("Too many Now Playing streams are open. Try again shortly.");

    // The place is taken in the same step as the check above, and `close` gives it back exactly once, whatever ends
    // the stream: the browser, the account, the session or an error. It listens before anything is awaited, so a
    // browser that leaves straight away never keeps its place.
    const response = reply.raw;
    let closed = false;
    let streaming = false;
    const timers: NodeJS.Timeout[] = [];
    let unsubscribe: () => void = () => undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearInterval(timer);
      unsubscribe();
      sessionStreams.delete(close);
      if (sessionStreams.size === 0 && openStreams.get(sessionKey) === sessionStreams) openStreams.delete(sessionKey);
      userStreams.delete(close);
      if (userStreams.size === 0 && streamsByUser.get(session.userId) === userStreams) streamsByUser.delete(session.userId);
      openStreamCount -= 1;
      if (streaming && !response.writableEnded) response.end();
    };
    sessionStreams.add(close);
    openStreams.set(sessionKey, sessionStreams);
    userStreams.add(close);
    streamsByUser.set(session.userId, userStreams);
    openStreamCount += 1;
    response.on("close", close);
    const browserLeft = () => response.destroyed || request.raw.socket?.destroyed === true;
    // It may have left while the route guard was still looking up the session, before anything listened.
    if (browserLeft()) close();

    let restrictedRoots: readonly SensitiveRoot[] | null = null;
    try {
      // Fixed for the stream's life: any change to the account closes it.
      if (!closed && restricted) restrictedRoots = options.restrictedView ? await loadSensitiveRoots(db, options.restrictedView) : [];
    } catch (error) {
      close();
      throw error;
    }
    if (closed) {
      // Nobody is left to answer, or the account changed while the stream was being set up; the browser tries again.
      if (browserLeft()) return reply.hijack();
      return reply.code(503).header("Retry-After", "1").send({ error: "Your account changed while Now Playing was opening. Try again." });
    }
    reply.hijack();
    streaming = true;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.write("retry: 5000\n\n");
    timers.push(setInterval(() => write(": keep-alive\n\n"), 20_000));
    // A signed-out, expired or revoked session loses the stream; the browser's reconnect then gets a 401.
    let checking = false;
    timers.push(setInterval(() => {
      if (checking || closed) return;
      checking = true;
      assertSessionActive(db, sessionKey)
        .then((current) => { if (current.role !== session.role) close(); })
        .catch(() => close())
        .finally(() => { checking = false; });
    }, limits.revalidateMs));
    function write(chunk: string) {
      if (closed) return;
      // A browser that stops reading is dropped rather than buffered without limit; it reconnects on its own.
      if (response.writableLength > 2 * 1024 * 1024) {
        close();
        response.destroy();
        return;
      }
      response.write(chunk);
    }
    request.raw.socket?.setKeepAlive?.(true);
    try {
      const leaveHub = hub.subscribe((event: NowPlayingEvent) => {
        const data = event.type === "sessions" ? event.snapshot : event.host;
        write(`event: ${event.type}\ndata: ${JSON.stringify(restrictedRoots ? scrubValue(data, restrictedRoots) : data)}\n\n`);
      });
      // The first events are written while subscribing, and a browser that cannot take them is dropped there and then.
      if (closed) leaveHub();
      else unsubscribe = leaveHub;
    } catch (error) {
      close();
      throw error;
    }
  });

  app.get("/api/now-playing/poster/:key", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (request, reply) => {
    const { key } = posterParams.parse(request.params);
    const found = hub.posterSource(key);
    if (!found) return reply.code(404).send({ error: "Artwork is no longer available." });
    try {
      const poster = await found.adapter.fetchPoster(found.source.path);
      const contentType = posterTypes.get(poster.contentType.split(";")[0]!.trim().toLowerCase());
      if (!contentType) return reply.code(502).send({ error: "The media server returned no image." });
      return reply.header("Cache-Control", "private, max-age=3600").type(contentType).send(poster.body);
    } catch {
      return reply.code(502).send({ error: "The media server did not return the artwork." });
    }
  });

  app.post("/api/now-playing/stop", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    const body = stopSchema.parse(request.body);
    const result = await hub.stopStream(body.serverId, body.sessionKey, body.message);
    // The viewer's name and the message text are not recorded; the server and session identify the stream.
    await recordActionAudit(db, request, {
      action: "now_playing.stop_stream",
      summary: "Stopped a Now Playing stream",
      targets: { serverId: body.serverId, sessionKey: body.sessionKey, result: result.result }
    });
    return result;
  });

  app.get("/api/now-playing/settings", async () => loadNowPlayingSettings(db));
  app.put("/api/now-playing/settings", async (request) => {
    const settings = settingsSchema.parse(request.body);
    await setSetting(db, settingKey, settings);
    hub.updateSettings(settings);
    return settings;
  });

  // The GeoLite2 City database SRTL ships: its status, and a check for a newer edition on SRTL's GitHub release.
  const requireGeoDatabase = () => {
    if (!geoDatabase) throw new AppError("Location lookups from a local database are not available here.", 404);
    return geoDatabase;
  };
  app.get("/api/now-playing/geo-database", async () => requireGeoDatabase().status());
  app.post("/api/now-playing/geo-database/check", { config: { rateLimit: { max: 6, timeWindow: "1 hour" } } }, async () => requireGeoDatabase().checkNow());

  return hub;
}
