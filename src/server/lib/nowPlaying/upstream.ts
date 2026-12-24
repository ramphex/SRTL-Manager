import { Agent, WebSocket, type Dispatcher } from "undici";
import { z } from "zod";
import { dupelixPermission, type MediaServerKind } from "../../../shared/mediaServers";
import type { NowPlayingServerState, NowPlayingState, NowPlayingStream } from "../../../shared/nowPlaying";
import { dupelixApiPrefix, dupelixHeaders, parseDupelixKey } from "../dupelixClient";
import { jellyfinHeaders } from "../jellyfinClient";
import { plexEndpoints, plexHeaders } from "../plexClient";
import { pinnedLookup } from "../outboundPolicy";
import { ServerSentEventParser, type ServerSentEvent } from "../serverSentEvents";
import { WatchSyncError, openWatchSyncStream, resolveAllowed, watchSyncJson, watchSyncRequest, type WatchSyncStream } from "../watchSyncHttp";
import { parseDupelixSession, parseJellyfinSession, parsePlexSession, type ParsedSession } from "./classify";

export class NowPlayingError extends WatchSyncError {
  override readonly statusCode: number;
  constructor(message: string, httpStatus: number | null = null, statusCode = 400) {
    super(message, httpStatus);
    this.statusCode = statusCode;
  }
}

export interface LiveServerConfig {
  id: string;
  kind: MediaServerKind;
  name: string;
  url: string;
  token: string;
  clientIdentifier: string;
}

// Plex and Jellyfin only signal changes (refresh) and positions (progress); the session list then comes from a
// poll. Dupelix pushes whole sessions: replace is the full list, upsert one session's new state, remove one that
// ended or is no longer visible.
export type SocketEvent =
  | { type: "refresh"; minIntervalMs?: number }
  | { type: "progress"; sessionKey: string; positionMs: number | null; state: NowPlayingState | "stopped" }
  | { type: "replace"; sessions: ParsedSession[] }
  | { type: "upsert"; session: ParsedSession }
  | { type: "remove"; sessionKey: string };

export interface SocketHandlers {
  onEvent: (event: SocketEvent) => void;
  // retryMs is how long the server asked clients to wait before reconnecting, when it said.
  onClose: (reason: string, retryMs?: number) => void;
  // Aborts an open that is still under way when the watcher stops.
  signal?: AbortSignal;
}

export interface ServerExtras {
  bandwidth?: NowPlayingServerState["bandwidth"];
  resources?: NowPlayingServerState["resources"];
}

// Everything Now Playing asks of one media server. Tests substitute their own.
export interface LiveAdapter {
  fetchSessions(signal: AbortSignal): Promise<ParsedSession[]>;
  // Resolves once the socket is open; the returned function closes it. Rejects when no socket can be opened.
  // Servers without a push channel leave it out, and the hub simply polls them. An error with HTTP status 401 or
  // 403 is a key problem: the hub then stops trying until a poll succeeds again.
  openSocket?(handlers: SocketHandlers): Promise<() => void>;
  fetchExtras?(signal: AbortSignal): Promise<ServerExtras>;
  stopStream(session: ParsedSession, message: string): Promise<void>;
  // Whether a stream can be stopped, for servers that decide it themselves. The hub decides for the others.
  stopAvailability?(session: ParsedSession): NowPlayingStream["stop"];
  fetchPoster(path: string): Promise<{ contentType: string; body: Buffer }>;
  // Forgets per-item caches for items no longer playing.
  prune?(activeSessions: ParsedSession[]): void;
}

const sessionTimeoutMs = 8000;
const socketOpenTimeoutMs = 10_000;
const posterMaxBytes = 5 * 1024 * 1024;

/** How often to send Jellyfin a keep-alive when it asks for one every so many seconds: half that, from 5 to 60 seconds. */
export function keepAliveIntervalMs(requested: unknown): number {
  const seconds = typeof requested === "number" && requested > 0 ? requested : 60;
  return Math.min(60, Math.max(5, seconds / 2)) * 1000;
}

export function socketUrl(baseUrl: string, path: string, query: Record<string, string>): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  url.search = new URLSearchParams(query).toString();
  return url.toString();
}

export interface SocketAttempt { url: string; headers?: Record<string, string> }

/** The server answered a socket request by refusing the credentials, rather than failing or being unreachable. */
class SocketRefusedError extends NowPlayingError {}

/** Reports the HTTP status of a socket request that was not upgraded; the WebSocket API itself hides it. */
function withStatus(dispatcher: Agent, onStatus: (status: number) => void): Dispatcher {
  return dispatcher.compose((dispatch) => (options, handler) => dispatch(options, {
    onRequestStart: (...args) => handler.onRequestStart?.(...args),
    onRequestUpgrade: (...args) => handler.onRequestUpgrade?.(...args),
    onResponseStart: (controller, status, ...rest) => {
      onStatus(status);
      return handler.onResponseStart?.(controller, status, ...rest);
    },
    onResponseData: (...args) => handler.onResponseData?.(...args),
    onResponseEnd: (...args) => handler.onResponseEnd?.(...args),
    onResponseError: (...args) => handler.onResponseError?.(...args)
  }));
}

// Authenticates with headers first. Only a server that refuses those gets the token in the query string, which some
// servers expect: after any other failure it would put the key in access logs without helping. The socket host is checked against the same address rules as every other media server request, and the
// socket connects to the checked address: the host is never looked up a second time.
async function openWebSocket(attempts: SocketAttempt[], service: string, handlers: SocketHandlers, onOpen: (socket: WebSocket) => void, onMessage: (data: string, socket: WebSocket) => void): Promise<() => void> {
  let lastError: unknown = new NowPlayingError(`${service} socket could not be opened.`);
  for (const attempt of attempts) {
    try {
      return await openWebSocketOnce(attempt, service, handlers, onOpen, onMessage);
    } catch (error) {
      lastError = error;
      if (!(error instanceof SocketRefusedError)) break;
    }
  }
  throw lastError;
}

async function openWebSocketOnce(attempt: SocketAttempt, service: string, handlers: SocketHandlers, onOpen: (socket: WebSocket) => void, onMessage: (data: string, socket: WebSocket) => void): Promise<() => void> {
  const address = await resolveAllowed(new URL(attempt.url).hostname, service);
  // TLS still verifies the certificate against the host name; only the address lookup is fixed.
  const dispatcher = new Agent({ connect: { lookup: pinnedLookup(address) } });
  const release = () => { void dispatcher.destroy().catch(() => undefined); };
  return new Promise((resolve, reject) => {
    let opened = false;
    let closed = false;
    let status: number | null = null;
    const failed = (message: string) => status === 401 || status === 403 ? new SocketRefusedError(`${service} refused the socket.`) : new NowPlayingError(message);
    let socket: WebSocket;
    try {
      socket = new WebSocket(attempt.url, { dispatcher: withStatus(dispatcher, (value) => { status = value; }), ...(attempt.headers ? { headers: attempt.headers } : {}) });
    } catch {
      release();
      reject(new NowPlayingError(`${service} socket could not be opened.`));
      return;
    }
    const timer = setTimeout(() => {
      if (opened) return;
      closed = true;
      socket.close();
      reject(new NowPlayingError(`${service} socket did not open in time.`));
    }, socketOpenTimeoutMs);
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
    };
    socket.addEventListener("open", () => {
      opened = true;
      clearTimeout(timer);
      onOpen(socket);
      resolve(close);
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") onMessage(event.data, socket);
    });
    socket.addEventListener("error", () => {
      if (!opened) {
        closed = true;
        clearTimeout(timer);
        reject(failed(`${service} socket could not be opened.`));
      }
    });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      release();
      if (!opened) {
        if (!closed) reject(failed(`${service} socket closed before it opened.`));
        closed = true;
        return;
      }
      const wasClosedHere = closed;
      closed = true;
      if (!wasClosedHere) handlers.onClose(`${service} socket closed.`);
    });
  });
}

function statusMessage(error: unknown, messages: Partial<Record<number, string>>): never {
  if (error instanceof WatchSyncError && error.httpStatus !== null && messages[error.httpStatus]) {
    throw new NowPlayingError(messages[error.httpStatus]!, error.httpStatus);
  }
  throw error;
}

// ---------------------------------------------------------------- Plex

const plexThumbPattern = /^\/library\/metadata\/\d+\/(?:thumb|art|grandparentThumb|parentThumb)(?:\/\d+)?$/;

export function plexPosterAllowed(path: string): boolean {
  return plexThumbPattern.test(path);
}

const bandwidthSchema = z.object({ at: z.number(), lan: z.union([z.boolean(), z.number(), z.string()]).optional(), bytes: z.number() }).loose();
const resourcesSchema = z.object({
  at: z.number(),
  hostCpuUtilization: z.number().optional(),
  processCpuUtilization: z.number().optional(),
  hostMemoryUtilization: z.number().optional(),
  processMemoryUtilization: z.number().optional()
}).loose();

// /statistics/bandwidth lists bytes per device and interval. The rate is the bytes of the last 30 seconds of
// reports over the time they cover; nothing reported in the last 30 seconds means nothing is streaming.
export function plexBandwidthRate(raw: unknown, nowSeconds: number): { lanBps: number; wanBps: number } | null {
  const entries = (raw && typeof raw === "object" ? (raw as { MediaContainer?: { StatisticsBandwidth?: unknown } }).MediaContainer?.StatisticsBandwidth : null);
  if (!Array.isArray(entries)) return null;
  const parsed = entries.flatMap((entry) => {
    const result = bandwidthSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
  if (!parsed.length) return { lanBps: 0, wanBps: 0 };
  const latest = Math.max(...parsed.map((entry) => entry.at));
  if (latest < nowSeconds - 30) return { lanBps: 0, wanBps: 0 };
  const recent = parsed.filter((entry) => entry.at > latest - 30);
  const times = [...new Set(recent.map((entry) => entry.at))].sort((a, b) => a - b);
  const steps = times.slice(1).map((time, index) => time - times[index]!).filter((step) => step > 0);
  const step = steps.length ? Math.min(...steps) : 1;
  const seconds = Math.max(1, times[times.length - 1]! - times[0]! + step);
  let lan = 0;
  let wan = 0;
  for (const entry of recent) {
    const isLan = entry.lan === true || entry.lan === 1 || entry.lan === "1" || entry.lan === "true";
    if (isLan) lan += entry.bytes;
    else wan += entry.bytes;
  }
  return { lanBps: Math.round(lan / seconds), wanBps: Math.round(wan / seconds) };
}

export function plexResources(raw: unknown): NowPlayingServerState["resources"] {
  const entries = (raw && typeof raw === "object" ? (raw as { MediaContainer?: { StatisticsResources?: unknown } }).MediaContainer?.StatisticsResources : null);
  if (!Array.isArray(entries)) return null;
  const latest = entries.flatMap((entry) => {
    const result = resourcesSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  }).sort((a, b) => b.at - a.at)[0];
  if (!latest) return null;
  const round = (value: number | undefined) => value === undefined ? null : Math.round(value * 10) / 10;
  return { hostCpu: round(latest.hostCpuUtilization), processCpu: round(latest.processCpuUtilization), hostMemory: round(latest.hostMemoryUtilization), processMemory: round(latest.processMemoryUtilization) };
}

export class PlexLiveAdapter implements LiveAdapter {
  private readonly metadata = new Map<string, { value: unknown; fetchedAt: number }>();
  private statisticsDisabledUntil = 0;

  constructor(private readonly config: LiveServerConfig) {}

  private headers(): Record<string, string> {
    return plexHeaders(this.config.clientIdentifier, this.config.token);
  }

  private get(path: string, signal?: AbortSignal, timeoutMs = sessionTimeoutMs) {
    return watchSyncJson({ url: `${this.config.url}${path}`, service: "Plex", headers: this.headers(), timeoutMs, retries: 0, signal, maxBytes: 16 * 1024 * 1024 });
  }

  // The library entry of each playing item describes its original file (codec, HDR, path). It is read once
  // per item and kept while the item plays.
  private async sourceMetadata(ratingKeys: string[], signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const missing = [...new Set(ratingKeys)].filter((key) => /^\d+$/.test(key) && (this.metadata.get(key)?.fetchedAt ?? 0) < now - 10 * 60_000);
    if (!missing.length) return;
    try {
      const { data } = await this.get(`/library/metadata/${missing.join(",")}`, signal);
      const items = (data as { MediaContainer?: { Metadata?: unknown } } | null)?.MediaContainer?.Metadata;
      for (const item of Array.isArray(items) ? items : []) {
        const key = (item as { ratingKey?: unknown }).ratingKey;
        if (key !== undefined) this.metadata.set(String(key), { value: item, fetchedAt: now });
      }
    } catch {
      // Without it, the card shows what the session itself reports.
    }
    for (const key of missing) if (!this.metadata.has(key)) this.metadata.set(key, { value: null, fetchedAt: now });
  }

  async fetchSessions(signal: AbortSignal): Promise<ParsedSession[]> {
    const { data } = await this.get("/status/sessions", signal);
    const container = (data as { MediaContainer?: { Metadata?: unknown } } | null)?.MediaContainer;
    if (!container || typeof container !== "object") throw new NowPlayingError("Plex returned an unsupported sessions response.");
    const items = Array.isArray(container.Metadata) ? container.Metadata : [];
    const keys = items.map((item) => String((item as { ratingKey?: unknown }).ratingKey ?? ""));
    await this.sourceMetadata(keys, signal);
    const now = new Date();
    return items.flatMap((item, index) => {
      const parsed = parsePlexSession(item, this.metadata.get(keys[index]!)?.value ?? null, now);
      return parsed ? [parsed] : [];
    });
  }

  prune(activeSessions: ParsedSession[]): void {
    const active = new Set(activeSessions.map((session) => session.itemKey).filter(Boolean));
    for (const key of this.metadata.keys()) if (!active.has(key)) this.metadata.delete(key);
  }

  async openSocket(handlers: SocketHandlers): Promise<() => void> {
    const attempts = [
      { url: socketUrl(this.config.url, "/:/websockets/notifications", {}), headers: this.headers() },
      { url: socketUrl(this.config.url, "/:/websockets/notifications", { "X-Plex-Token": this.config.token }) }
    ];
    return openWebSocket(attempts, "Plex", handlers, () => undefined, (data) => {
      let message: { NotificationContainer?: { type?: unknown; PlaySessionStateNotification?: unknown } };
      try { message = JSON.parse(data) as typeof message; } catch { return; }
      const container = message.NotificationContainer;
      if (!container) return;
      if (container.type === "playing" && Array.isArray(container.PlaySessionStateNotification)) {
        for (const entry of container.PlaySessionStateNotification as Array<{ sessionKey?: unknown; state?: unknown; viewOffset?: unknown }>) {
          if (entry.sessionKey === undefined) continue;
          const state = entry.state === "paused" || entry.state === "buffering" || entry.state === "stopped" ? entry.state : "playing";
          handlers.onEvent({ type: "progress", sessionKey: String(entry.sessionKey), positionMs: typeof entry.viewOffset === "number" ? entry.viewOffset : null, state });
        }
      } else if (typeof container.type === "string" && container.type.startsWith("transcodeSession.")) {
        // Speed and throttling change continuously; picking them up every 10 seconds is enough.
        handlers.onEvent({ type: "refresh", minIntervalMs: container.type === "transcodeSession.update" ? 10_000 : 0 });
      }
    });
  }

  // Both statistics endpoints need Plex Pass. When Plex refuses them, SRTL stops asking for a while.
  async fetchExtras(signal: AbortSignal): Promise<ServerExtras> {
    if (Date.now() < this.statisticsDisabledUntil) return {};
    try {
      const [bandwidth, resources] = await Promise.all([
        this.get("/statistics/bandwidth?timespan=6", signal, 5000),
        this.get("/statistics/resources?timespan=6", signal, 5000)
      ]);
      const nowSeconds = (bandwidth.serverTime ?? new Date()).getTime() / 1000;
      return { bandwidth: plexBandwidthRate(bandwidth.data, nowSeconds), resources: plexResources(resources.data) };
    } catch (error) {
      if (error instanceof WatchSyncError && error.httpStatus !== null && error.httpStatus >= 400 && error.httpStatus < 500) this.statisticsDisabledUntil = Date.now() + 10 * 60_000;
      return {};
    }
  }

  async stopStream(session: ParsedSession, message: string): Promise<void> {
    if (!session.terminateId) throw new NowPlayingError("This Plex player does not report a session id, so Plex cannot stop it remotely.");
    const path = `/status/sessions/terminate?sessionId=${encodeURIComponent(session.terminateId)}&reason=${encodeURIComponent(message)}`;
    const send = (method: "POST" | "GET") => watchSyncRequest({ url: `${this.config.url}${path}`, service: "Plex", method, headers: this.headers(), timeoutMs: sessionTimeoutMs, retries: 0 });
    try {
      try {
        await send("POST");
      } catch (error) {
        // Older servers only accept the terminate call as GET.
        if (error instanceof WatchSyncError && error.httpStatus === 405) await send("GET");
        else throw error;
      }
    } catch (error) {
      statusMessage(error, {
        401: "Plex refused to stop the stream (HTTP 401). Stopping streams needs an active Plex Pass on the server owner's account and the owner's sign-in.",
        403: "Plex refused to stop the stream (HTTP 403). Sign in with the server owner's Plex account in Settings > Media servers.",
        404: "Plex no longer has this stream (HTTP 404). It has probably ended already."
      });
    }
  }

  async fetchPoster(path: string): Promise<{ contentType: string; body: Buffer }> {
    if (!plexPosterAllowed(path)) throw new NowPlayingError("Unsupported artwork path.");
    const query = new URLSearchParams({ width: "240", height: "360", minSize: "1", upscale: "1", url: path });
    const response = await watchSyncRequest({ url: `${this.config.url}/photo/:/transcode?${query.toString()}`, service: "Plex", headers: { ...this.headers(), Accept: "image/*" }, timeoutMs: sessionTimeoutMs, retries: 0, maxBytes: posterMaxBytes });
    return { contentType: String(response.headers["content-type"] ?? ""), body: response.buffer };
  }
}

// ---------------------------------------------------------------- Jellyfin

export class JellyfinLiveAdapter implements LiveAdapter {
  constructor(private readonly config: LiveServerConfig) {}

  private headers(): Record<string, string> {
    return jellyfinHeaders(this.config.token, this.config.clientIdentifier);
  }

  async fetchSessions(signal: AbortSignal): Promise<ParsedSession[]> {
    const { data } = await watchSyncJson({ url: `${this.config.url}/Sessions`, service: "Jellyfin", headers: this.headers(), timeoutMs: sessionTimeoutMs, retries: 0, signal, maxBytes: 16 * 1024 * 1024 });
    if (!Array.isArray(data)) throw new NowPlayingError("Jellyfin returned an unsupported sessions response.");
    return parseJellyfinSessions(data);
  }

  async openSocket(handlers: SocketHandlers): Promise<() => void> {
    const attempts = [
      { url: socketUrl(this.config.url, "/socket", { deviceId: this.config.clientIdentifier }), headers: this.headers() },
      { url: socketUrl(this.config.url, "/socket", { api_key: this.config.token, deviceId: this.config.clientIdentifier }) }
    ];
    let keepAlive: NodeJS.Timeout | null = null;
    const close = await openWebSocket(attempts, "Jellyfin", {
      onEvent: handlers.onEvent,
      onClose: (reason) => {
        if (keepAlive) clearInterval(keepAlive);
        handlers.onClose(reason);
      }
    }, (socket) => {
      // Jellyfin then pushes the session list whenever playback changes, at most every 2 seconds.
      socket.send(JSON.stringify({ MessageType: "SessionsStart", Data: "0,2000" }));
    }, (data, socket) => {
      let message: { MessageType?: unknown; Data?: unknown };
      try { message = JSON.parse(data) as typeof message; } catch { return; }
      // The pushed list may be filtered by the connection's user, which an API key does not have, so it only
      // signals a change; the session list itself always comes from /Sessions.
      if (message.MessageType === "Sessions") {
        handlers.onEvent({ type: "refresh", minIntervalMs: 1000 });
      } else if (message.MessageType === "ForceKeepAlive") {
        if (keepAlive) clearInterval(keepAlive);
        keepAlive = setInterval(() => {
          try { socket.send(JSON.stringify({ MessageType: "KeepAlive" })); } catch { /* closing */ }
        }, keepAliveIntervalMs(message.Data));
        keepAlive.unref?.();
      }
    });
    return () => {
      if (keepAlive) clearInterval(keepAlive);
      close();
    };
  }

  async stopStream(session: ParsedSession, message: string): Promise<void> {
    if (!session.remoteControl) throw new NowPlayingError("This Jellyfin client does not accept remote control, so it cannot be stopped from SRTL.");
    const base = `${this.config.url}/Sessions/${encodeURIComponent(session.sessionKey)}`;
    const request = { service: "Jellyfin", method: "POST", headers: this.headers(), timeoutMs: sessionTimeoutMs, retries: 0 } as const;
    // Many clients ignore messages; the stop command is what matters.
    if (message.trim()) {
      await watchSyncRequest({ ...request, url: `${base}/Message`, body: JSON.stringify({ Text: message, Header: "SRTL Manager", TimeoutMs: 10_000 }) }).catch(() => undefined);
    }
    try {
      await watchSyncRequest({ ...request, url: `${base}/Playing/Stop` });
    } catch (error) {
      statusMessage(error, {
        401: "Jellyfin rejected the API key. Check it in Settings > Media servers.",
        403: "Jellyfin refused to stop the stream (HTTP 403). The API key needs administrator rights.",
        404: "Jellyfin no longer has this session (HTTP 404). It has probably ended already."
      });
    }
  }

  async fetchPoster(path: string): Promise<{ contentType: string; body: Buffer }> {
    if (!/^\/Items\/[A-Za-z0-9-]{1,64}\/Images\/Primary\?tag=[A-Za-z0-9]{1,64}$/.test(path)) throw new NowPlayingError("Unsupported artwork path.");
    const response = await watchSyncRequest({ url: `${this.config.url}${path}&fillHeight=360&quality=85`, service: "Jellyfin", headers: { ...this.headers(), Accept: "image/*" }, timeoutMs: sessionTimeoutMs, retries: 0, maxBytes: posterMaxBytes });
    return { contentType: String(response.headers["content-type"] ?? ""), body: response.buffer };
  }
}

export function parseJellyfinSessions(data: unknown[]): ParsedSession[] {
  const now = new Date();
  return data.flatMap((entry) => {
    const parsed = parseJellyfinSession(entry, now);
    return parsed ? [parsed] : [];
  });
}

// ---------------------------------------------------------------- Dupelix

// Signed artwork links: /api/v1/artwork/{artworkId}/{expires}/{reference}.{signature}, optionally ?v={content key}.
// They need no credential, so they are the only Dupelix paths SRTL fetches without the API key.
const dupelixArtworkPattern = /^\/api\/v1\/artwork\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(\d{1,12})\/[A-Za-z0-9_.-]{1,256}(?:\?v=[0-9a-f]{64}\.(?:jpg|png))?$/i;
const dupelixPosterKey = /^title:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
// Signed links last about a week. SRTL re-reads a title's artwork well before that, and sooner when a link is due
// to expire within the hour. Sessions carry fresh links on every poll, so title lookups are rare.
export const dupelixArtworkTtlMs = 6 * 60 * 60_000;
const dupelixArtworkExpiryMarginMs = 60 * 60_000;
const dupelixPosterWidth = 240;
// Dupelix pages sessions 100 at a time at most. The cap only guards against a cursor that never ends.
const dupelixPageLimit = 100;
const dupelixMaxPages = 20;
// The key's scopes decide whether guests are listed and Stop is offered; they are read again every ten minutes.
const dupelixKeyTtlMs = 10 * 60_000;
export const dupelixStopMessageMax = 200;
// Each key has a per-minute request budget (120 by default). A 5 s poll uses 12; artwork is cached by its signed
// link so a browser reload does not fetch it again. After a 429 SRTL waits as long as Dupelix asks.
const dupelixArtworkCacheEntries = 64;
const dupelixArtworkCacheBytes = 32 * 1024 * 1024;
const dupelixDefaultPauseMs = 60_000;
const dupelixMaxPauseMs = 10 * 60_000;
// While paused, the last answer stands in for a poll if it is this recent; after that the server counts as failing.
const dupelixStaleSessionsMs = 2 * 60_000;
// The activity stream pings every 20 seconds; this long without a byte means the connection is dead.
export const dupelixStreamIdleMs = 45_000;
// A snapshot holds every current session in one event.
const dupelixStreamEventMax = 8 * 1024 * 1024;
// Event ids are opaque cursors (hexadecimal since API revision 153): SRTL never parses or compares them, it only
// sends the last one back verbatim, and only when it is a plain header value.
const dupelixEventIdPattern = /^[\x21-\x7e]{1,256}$/;

export interface DupelixAdapterOptions {
  // Tests shorten the dead-connection timeout.
  streamIdleMs?: number;
}

export function dupelixArtworkAllowed(path: string): boolean {
  return dupelixArtworkPattern.test(path);
}

// The link's expiry, from its path; NaN when it has none.
function dupelixArtworkExpiry(link: string): number {
  try {
    const url = new URL(link);
    return Number(dupelixArtworkPattern.exec(`${url.pathname}${url.search}`)?.[1]) * 1000;
  } catch {
    return Number.NaN;
  }
}

export interface DupelixArtwork { kind: string; url: string; width: number | null }

// Turns an artwork URL from an authenticated Dupelix response into the absolute URL SRTL fetches, or null. Dupelix
// signs its links for its public HTTPS address, which may differ from the address SRTL uses (a local integration
// route), so another origin is accepted over HTTPS only. Any origin must carry the signed artwork path exactly; a
// link without a host resolves against the configured server. The fetch still goes through the outbound policy and
// pinned DNS, follows no redirects, and never carries the API key.
export function dupelixArtworkLink(url: string, baseUrl: string): string | null {
  let base: URL;
  let parsed: URL;
  try {
    base = new URL(baseUrl);
    if (url.startsWith("//") || url.startsWith("\\")) return null;
    parsed = url.startsWith("/") ? new URL(url, base) : new URL(url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (parsed.origin !== base.origin && parsed.protocol !== "https:") return null;
  const path = `${parsed.pathname}${parsed.search}`;
  // The relative form is checked as written too, so a path that only matches after "../" is resolved is refused.
  if (!dupelixArtworkAllowed(path) || (url.startsWith("/") && url !== path)) return null;
  return `${parsed.origin}${path}`;
}

export function dupelixArtworkList(value: unknown): DupelixArtwork[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const item = entry && typeof entry === "object" ? entry as { kind?: unknown; url?: unknown; width?: unknown } : null;
    if (!item || typeof item.url !== "string" || typeof item.kind !== "string") return [];
    return [{ kind: item.kind, url: item.url, width: typeof item.width === "number" && Number.isFinite(item.width) ? item.width : null }];
  });
}

// The poster for a card: a poster first (an episode lists its own stills before its show's poster), then a still,
// then a backdrop. Of each kind, the smallest picture at least as wide as the card, else the widest.
export function pickDupelixPoster(artwork: DupelixArtwork[], baseUrl: string, now = Date.now()): string | null {
  for (const kind of ["poster", "still", "backdrop"]) {
    const candidates = artwork.flatMap((entry) => {
      if (entry.kind !== kind) return [];
      const path = dupelixArtworkLink(entry.url, baseUrl);
      if (!path) return [];
      const expires = dupelixArtworkExpiry(path);
      return expires - dupelixArtworkExpiryMarginMs > now ? [{ path, width: entry.width ?? 0 }] : [];
    });
    if (!candidates.length) continue;
    const covering = candidates.filter((entry) => entry.width >= dupelixPosterWidth).sort((a, b) => a.width - b.width);
    return (covering[0] ?? candidates.sort((a, b) => b.width - a.width)[0]!).path;
  }
  return null;
}

// Artwork a session carries itself, once Dupelix adds it, or that its title summary includes.
function sessionArtwork(raw: unknown): DupelixArtwork[] {
  const session = raw && typeof raw === "object" ? raw as { artwork?: unknown; title?: { artwork?: unknown } | null } : null;
  const own = dupelixArtworkList(session?.artwork);
  return own.length ? own : dupelixArtworkList(session?.title?.artwork);
}

// The artwork fetch, replaceable in tests that check where it goes and what it sends.
export const dupelixArtworkHttp = { request: watchSyncRequest };

export const dupelixStopUnavailable = "This Dupelix server does not let other apps stop streams. Update Dupelix to stop streams from SRTL.";
export const dupelixStopNeedsScope = `Stopping Dupelix streams needs the Dupelix permission ${dupelixPermission("activity.stop")} on the API key in Settings > Media servers.`;
export const dupelixStopRefused = "Dupelix cannot stop this stream.";

// Plain text for the viewer: control characters become spaces, runs of space collapse, and the text is cut to
// Dupelix's limit without splitting a character.
export function dupelixStopMessage(message: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return [...plain].slice(0, dupelixStopMessageMax).join("").trim();
}

export class DupelixRateLimitError extends NowPlayingError {
  constructor(readonly waitMs: number) {
    super(`Dupelix asked SRTL to slow down (HTTP 429). Trying again in ${Math.max(1, Math.ceil(waitMs / 1000))} s.`, 429, 503);
  }
}

// Dupelix pushes sessions over its activity stream (server-sent events), which the hub treats like the Plex and
// Jellyfin sockets: while it is open the server is Live and polled only as a safety net; while it is down, or on an
// older Dupelix without the stream (HTTP 404), the hub polls every few seconds.
export class DupelixLiveAdapter implements LiveAdapter {
  // Per title: the absolute poster link picked from its signed artwork, and when it was read.
  private readonly artwork = new Map<string, { path: string | null; fetchedAt: number }>();
  // Artwork bytes by signed link, oldest first, and the fetches under way.
  private readonly images = new Map<string, { contentType: string; body: Buffer; expiresAt: number }>();
  private readonly imageFetches = new Map<string, Promise<{ contentType: string; body: Buffer }>>();
  // The key's effective scopes; null when the server does not describe its keys (older Dupelix).
  private key: { scopes: string[] | null; checkedAt: number } | null = null;
  // Set by a 429: no request goes out before this time.
  private pausedUntil = 0;
  private lastSessions: { sessions: ParsedSession[]; at: number } | null = null;
  private keyFetch: Promise<string[] | null> | null = null;
  // The open activity stream, whether it includes guests, the last event it delivered, and the reconnect delay
  // Dupelix asked for.
  private stream: { guests: boolean; drop: (reason: string | null) => void } | null = null;
  private lastEventId: string | null = null;
  private retryMs: number | null = null;
  private readonly streamIdleMs: number;

  constructor(private readonly config: LiveServerConfig, options: DupelixAdapterOptions = {}) {
    this.streamIdleMs = options.streamIdleMs ?? dupelixStreamIdleMs;
  }

  private waitMs(): number {
    return Math.max(0, this.pausedUntil - Date.now());
  }

  // Every request to Dupelix goes through here, so a 429 holds back sessions, scopes, titles and artwork alike.
  private async request<T>(send: () => Promise<T>): Promise<T> {
    const wait = this.waitMs();
    if (wait > 0) throw new DupelixRateLimitError(wait);
    try {
      return await send();
    } catch (error) {
      if (error instanceof WatchSyncError && error.httpStatus === 429) {
        const pause = Math.min(dupelixMaxPauseMs, Math.max(1000, error.retryAfterMs ?? dupelixDefaultPauseMs));
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + pause);
        throw new DupelixRateLimitError(pause);
      }
      throw error;
    }
  }

  private api(path: string, signal?: AbortSignal) {
    return this.request(() => watchSyncJson({ url: `${this.config.url}${dupelixApiPrefix}${path}`, service: "Dupelix", headers: dupelixHeaders(this.config.token), timeoutMs: sessionTimeoutMs, retries: 0, signal, maxBytes: 16 * 1024 * 1024 }));
  }

  // The first poll and the stream both ask at start-up; they share one request.
  private keyScopes(signal?: AbortSignal): Promise<string[] | null> {
    if (this.key && Date.now() - this.key.checkedAt < dupelixKeyTtlMs) return Promise.resolve(this.key.scopes);
    this.keyFetch ??= this.readKeyScopes(signal).finally(() => { this.keyFetch = null; });
    return this.keyFetch;
  }

  private async readKeyScopes(signal?: AbortSignal): Promise<string[] | null> {
    try {
      const { data } = await this.api("/api-keys/current", signal);
      this.key = { scopes: parseDupelixKey(data)?.scopes ?? null, checkedAt: Date.now() };
    } catch (error) {
      if (error instanceof WatchSyncError && error.httpStatus === 404) this.key = { scopes: null, checkedAt: Date.now() };
      else if (error instanceof DupelixRateLimitError) throw error;
      // Otherwise the sessions request reports the problem; the last known scopes stay, and it is tried again soon.
      else this.key = { scopes: this.key?.scopes ?? null, checkedAt: Date.now() - dupelixKeyTtlMs + 30_000 };
    }
    return this.key.scopes;
  }

  private hasScope(scope: string): boolean | null {
    const scopes = this.key?.scopes;
    return scopes ? scopes.includes(scope) : null;
  }

  async fetchSessions(signal: AbortSignal): Promise<ParsedSession[]> {
    try {
      const sessions = await this.readSessions(signal);
      this.lastSessions = { sessions, at: Date.now() };
      return sessions;
    } catch (error) {
      // A short pause keeps the cards from the last answer instead of dropping every stream.
      if (error instanceof DupelixRateLimitError && this.lastSessions && Date.now() - this.lastSessions.at < dupelixStaleSessionsMs) return this.lastSessions.sessions;
      throw error;
    }
  }

  private async readSessions(signal: AbortSignal): Promise<ParsedSession[]> {
    const entries: unknown[] = [];
    // Guest profiles are listed only on request, and only to a key with activity.guests.
    const guests = (await this.keyScopes(signal))?.includes("activity.guests") === true;
    // A stream opened before the key gained or lost activity.guests shows a different set of sessions; reopen it.
    if (this.stream && this.stream.guests !== guests) this.stream.drop("The Dupelix key's guest permission changed.");
    let cursor: string | null = null;
    for (let page = 0; page < dupelixMaxPages; page += 1) {
      const query = new URLSearchParams({ limit: String(dupelixPageLimit), ...(guests ? { includeGuests: "true" } : {}), ...(cursor ? { cursor } : {}) });
      const { data } = await this.api(`/activity/sessions?${query.toString()}`, signal);
      const body = data && typeof data === "object" ? data as { sessions?: unknown; nextCursor?: unknown } : null;
      if (!body || !Array.isArray(body.sessions)) throw new NowPlayingError("Dupelix returned an unsupported sessions response.");
      entries.push(...body.sessions);
      const next = typeof body.nextCursor === "string" && body.nextCursor ? body.nextCursor : null;
      if (!next || next === cursor) break;
      cursor = next;
    }
    return this.parseEntries(entries);
  }

  // Sessions as both the list and the stream deliver them, keeping the artwork each one carries.
  private parseEntries(entries: unknown[]): ParsedSession[] {
    const now = new Date();
    return entries.flatMap((entry) => {
      const parsed = parseDupelixSession(entry, now);
      if (!parsed) return [];
      const art = sessionArtwork(entry);
      if (parsed.itemKey && art.length) {
        const path = pickDupelixPoster(art, this.config.url, now.getTime());
        if (path) this.artwork.set(parsed.itemKey.toLowerCase(), { path, fetchedAt: now.getTime() });
      }
      return [parsed];
    });
  }

  // Opens the activity stream. Each key may hold two streams, and one whose client vanished without closing can
  // keep its slot for minutes, so a previous stream is always closed first. A reconnect sends the last event id
  // in Last-Event-ID; Dupelix then replays what changed, or sends a fresh snapshot when it no longer can. 404
  // means an older Dupelix without the stream; 401 and 403 are key problems, which the hub shows like a poll's.
  async openSocket(handlers: SocketHandlers): Promise<() => void> {
    this.stream?.drop(null);
    const guests = (await this.keyScopes(handlers.signal))?.includes("activity.guests") === true;
    const headers: Record<string, string> = { ...dupelixHeaders(this.config.token), Accept: "text/event-stream", "Cache-Control": "no-cache" };
    if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
    let response: WatchSyncStream;
    try {
      response = await this.request(() => openWatchSyncStream({
        url: `${this.config.url}${dupelixApiPrefix}/activity/stream${guests ? "?includeGuests=true" : ""}`,
        service: "Dupelix",
        headers,
        timeoutMs: socketOpenTimeoutMs,
        signal: handlers.signal
      }));
    } catch (error) {
      if (error instanceof WatchSyncError && error.httpStatus === 404) throw new NowPlayingError("This Dupelix server has no activity stream, so SRTL polls it.", 404);
      throw error;
    }
    if (!/^text\/event-stream\b/i.test(String(response.headers["content-type"] ?? ""))) {
      response.close();
      throw new NowPlayingError("Dupelix did not answer with an event stream.");
    }
    if (handlers.signal?.aborted) {
      response.close();
      throw new NowPlayingError("Now Playing stopped watching this server.");
    }

    // Dupelix starts every stream with its retry line, so the stream counts as open only once something arrives.
    // A 200 that ends before sending anything (Dupelix can answer that way when a stream closes in its first
    // seconds) is a failed open: the hub backs off instead of showing Live and reconnecting at once.
    return new Promise<() => void>((resolve, reject) => {
      let opened = false;
      let closed = false;
      let idle: NodeJS.Timeout | null = null;
      const drop = (reason: string | null) => {
        if (closed) return;
        closed = true;
        if (idle) clearTimeout(idle);
        response.close();
        if (this.stream === entry) this.stream = null;
        if (!opened) reject(new NowPlayingError(reason ?? "Now Playing stopped watching this server."));
        else if (reason !== null) handlers.onClose(reason, this.retryMs ?? undefined);
      };
      const entry = { guests, drop };
      this.stream = entry;
      const touch = (ms: number) => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => drop(opened ? "The Dupelix activity stream went quiet." : "The Dupelix activity stream sent nothing."), ms);
        idle.unref?.();
      };
      const parser = new ServerSentEventParser({
        onRetry: (ms) => { this.retryMs = ms; },
        onEvent: (event) => this.streamEvent(event, handlers)
      }, dupelixStreamEventMax);
      touch(Math.min(socketOpenTimeoutMs, this.streamIdleMs));
      response.body.on("data", (chunk: Buffer) => {
        if (closed) return;
        touch(this.streamIdleMs);
        if (!opened) {
          opened = true;
          resolve(() => drop(null));
        }
        try {
          parser.push(chunk);
        } catch {
          // Resuming would replay the same event, so the next connection starts from a fresh snapshot.
          this.lastEventId = null;
          drop("The Dupelix activity stream sent an event SRTL could not read.");
        }
      });
      response.body.on("end", () => drop(opened ? "Dupelix closed the activity stream." : "Dupelix ended the activity stream before sending anything."));
      response.body.on("error", () => drop("The Dupelix activity stream was interrupted."));
      response.body.on("close", () => drop(opened ? "The Dupelix activity stream closed." : "Dupelix ended the activity stream before sending anything."));
    });
  }

  // Throws on an event that is not what the contract describes, which drops the stream.
  private streamEvent(event: ServerSentEvent, handlers: SocketHandlers): void {
    if (event.type === "snapshot" || event.type === "session" || event.type === "session.ended") {
      const data = JSON.parse(event.data) as unknown;
      const body = data && typeof data === "object" ? data as { sessions?: unknown; id?: unknown } : null;
      if (event.type === "snapshot") {
        if (!Array.isArray(body?.sessions)) throw new NowPlayingError("Dupelix sent an unsupported snapshot.");
        handlers.onEvent({ type: "replace", sessions: this.parseEntries(body.sessions) });
      } else {
        const id = typeof body?.id === "string" && body.id ? body.id : null;
        if (!id) throw new NowPlayingError("Dupelix sent a session without an id.");
        // A session that is no longer playing (warming up, ended, expired) leaves the cards, like on a poll.
        const parsed = event.type === "session" ? this.parseEntries([data])[0] : undefined;
        handlers.onEvent(parsed ? { type: "upsert", session: parsed } : { type: "remove", sessionKey: id });
      }
    }
    // Other event types are skipped, but they still count as delivered.
    if (dupelixEventIdPattern.test(event.id)) this.lastEventId = event.id;
  }

  prune(activeSessions: ParsedSession[]): void {
    const active = new Set(activeSessions.map((session) => session.itemKey?.toLowerCase()).filter(Boolean));
    for (const key of this.artwork.keys()) if (!active.has(key)) this.artwork.delete(key);
    const now = Date.now();
    for (const [path, image] of this.images) if (image.expiresAt <= now) this.images.delete(path);
  }

  // Stop needs a server that says the session can be stopped and a key with activity.stop. The scopes are the
  // ones last read; until they are known, Stop waits. Guest streams also need activity.guests, which is the
  // only way SRTL sees them, and Dupelix's canStop already accounts for it.
  stopAvailability(session: ParsedSession): NowPlayingStream["stop"] {
    const scopes = this.key?.scopes;
    if (!this.key) return { available: false, reason: "Checking the Dupelix API key's scopes." };
    if (scopes === null || scopes === undefined) return { available: false, reason: dupelixStopUnavailable };
    if (!scopes.includes("activity.stop")) return { available: false, reason: dupelixStopNeedsScope };
    if (!session.remoteControl) return { available: false, reason: dupelixStopRefused };
    return { available: true, reason: null };
  }

  // Ends playback with an optional message; the device stays signed in and shows the message on its next
  // heartbeat. Dupelix answers 202 and stops shortly after.
  async stopStream(session: ParsedSession, message: string): Promise<void> {
    const text = dupelixStopMessage(message);
    try {
      await this.request(() => watchSyncRequest({
        url: `${this.config.url}${dupelixApiPrefix}/activity/sessions/${encodeURIComponent(session.sessionKey)}/stop`,
        service: "Dupelix",
        method: "POST",
        headers: { ...dupelixHeaders(this.config.token), "Content-Type": "application/json", "X-Requested-By": "SRTL Manager" },
        body: JSON.stringify(text ? { message: text } : {}),
        timeoutMs: sessionTimeoutMs,
        retries: 0
      }));
    } catch (error) {
      if (error instanceof DupelixRateLimitError) throw error;
      statusMessage(error, {
        401: "Dupelix rejected the API key. Update it in Settings > Media servers.",
        403: `Dupelix refused to stop the stream (HTTP 403). ${dupelixStopNeedsScope} Guest streams also need ${dupelixPermission("activity.guests")}.`,
        404: "Dupelix no longer has this session (HTTP 404). It has probably ended already.",
        409: `${dupelixStopRefused} It may have ended or be stopping already.`
      });
    }
  }

  // The poster link for a title: from the last session that carried it, else from the title itself when the key
  // has library.read (or the server is too old to say which scopes the key has).
  private async posterPath(titleId: string, refresh: boolean): Promise<string | null> {
    const cached = this.artwork.get(titleId);
    const now = Date.now();
    if (!refresh && cached && now - cached.fetchedAt < dupelixArtworkTtlMs) return cached.path;
    if (this.hasScope("library.read") === false) {
      // Without library.read, fresh links come with the next sessions poll.
      if (refresh) this.artwork.delete(titleId);
      return refresh ? null : cached?.path ?? null;
    }
    const { data } = await this.api(`/titles/${titleId}`);
    const path = pickDupelixPoster(dupelixArtworkList((data as { artwork?: unknown } | null)?.artwork), this.config.url, now);
    this.artwork.set(titleId, { path, fetchedAt: now });
    return path;
  }

  private cachedImage(path: string): { contentType: string; body: Buffer } | null {
    const image = this.images.get(path);
    if (!image) return null;
    if (image.expiresAt <= Date.now()) {
      this.images.delete(path);
      return null;
    }
    // Most recently used last.
    this.images.delete(path);
    this.images.set(path, image);
    return { contentType: image.contentType, body: image.body };
  }

  private storeImage(path: string, image: { contentType: string; body: Buffer }): void {
    const linkExpires = dupelixArtworkExpiry(path);
    const expiresAt = Math.min(Date.now() + dupelixArtworkTtlMs, Number.isFinite(linkExpires) ? linkExpires : Infinity);
    this.images.set(path, { ...image, expiresAt });
    let bytes = 0;
    for (const entry of this.images.values()) bytes += entry.body.length;
    while (this.images.size > dupelixArtworkCacheEntries || bytes > dupelixArtworkCacheBytes) {
      const oldest = this.images.keys().next().value;
      if (oldest === undefined) break;
      bytes -= this.images.get(oldest)!.body.length;
      this.images.delete(oldest);
    }
  }

  // One fetch per signed link at a time; the signed link is the credential, so the API key is never sent with it.
  private image(path: string): Promise<{ contentType: string; body: Buffer }> {
    const cached = this.cachedImage(path);
    if (cached) return Promise.resolve(cached);
    let pending = this.imageFetches.get(path);
    if (!pending) {
      pending = this.request(() => dupelixArtworkHttp.request({ url: path, service: "Dupelix artwork", headers: { Accept: "image/*" }, timeoutMs: sessionTimeoutMs, retries: 0, maxBytes: posterMaxBytes }))
        .then((response) => {
          const image = { contentType: String(response.headers["content-type"] ?? ""), body: response.buffer };
          if (/^image\//i.test(image.contentType)) this.storeImage(path, image);
          return image;
        })
        .finally(() => this.imageFetches.delete(path));
      this.imageFetches.set(path, pending);
    }
    return pending;
  }

  async fetchPoster(key: string): Promise<{ contentType: string; body: Buffer }> {
    const titleId = dupelixPosterKey.exec(key)?.[1];
    if (!titleId) throw new NowPlayingError("Unsupported artwork path.");
    for (const refresh of [false, true]) {
      const path = await this.posterPath(titleId, refresh);
      // Re-checked at fetch time: only a signed artwork link SRTL picked from an authenticated response is fetched.
      const link = path ? dupelixArtworkLink(path, this.config.url) : null;
      if (!link) throw new NowPlayingError("Dupelix has no artwork for this title.");
      try {
        return await this.image(link);
      } catch (error) {
        // An expired or revoked link: look for fresh links once.
        if (refresh || !(error instanceof WatchSyncError) || (error.httpStatus !== 403 && error.httpStatus !== 404)) throw error;
      }
    }
    throw new NowPlayingError("Dupelix did not return the artwork.");
  }
}

export function createLiveAdapter(config: LiveServerConfig): LiveAdapter {
  if (config.kind === "plex") return new PlexLiveAdapter(config);
  if (config.kind === "dupelix") return new DupelixLiveAdapter(config);
  return new JellyfinLiveAdapter(config);
}

// plex.tv reports the account's subscription; an active one is Plex Pass.
export async function plexPassActive(token: string, clientIdentifier: string): Promise<boolean> {
  const { data } = await watchSyncJson({ url: `${plexEndpoints.plexTv}/api/v2/user`, service: "plex.tv", trusted: true, headers: plexHeaders(clientIdentifier, token), timeoutMs: 8000, retries: 1, maxBytes: 1024 * 1024 });
  const parsed = z.object({
    subscription: z.object({ active: z.boolean().optional(), status: z.string().optional() }).loose().nullish()
  }).loose().safeParse(data);
  if (!parsed.success) throw new NowPlayingError("plex.tv returned an unsupported account response.");
  const subscription = parsed.data.subscription;
  return subscription?.active === true || subscription?.status?.toLowerCase() === "active";
}
