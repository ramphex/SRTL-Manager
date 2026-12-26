import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso, openDatabase, type DatabaseContext } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import type { MediaServerRecord } from "../src/server/lib/mediaServers";
import { parseJellyfinSession, parsePlexSession, type ParsedSession } from "../src/server/lib/nowPlaying/classify";
import { NowPlayingHub, type NowPlayingEvent, type NowPlayingTiming } from "../src/server/lib/nowPlaying/hub";
import { SourceResolver } from "../src/server/lib/nowPlaying/sourceResolver";
import { keptSourceMaxAgeMs, keptSourcesMax, StreamSources, type ResolveSource } from "../src/server/lib/nowPlaying/streamSources";
import type { LiveAdapter, SocketHandlers } from "../src/server/lib/nowPlaying/upstream";
import type { NowPlayingHostEvent, NowPlayingSnapshot, NowPlayingSource } from "../src/shared/nowPlaying";
import { jellyfinDirectPlay, plexDirectPlayMovie } from "./nowPlayingFixtures";
import { createTestDatabase } from "./testDb";

const movie = "/mnt/links/movies/Example Movie (2021)/Example Movie (2021).mkv";
const episode = "/mnt/links/tv/Example Show/Season 01/Example Show - S01E01.mkv";
const nextEpisode = "/mnt/links/tv/Example Show/Season 01/Example Show - S01E02.mkv";

async function waitFor<T>(read: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface StreamOptions { file?: string | null; item?: string; playback?: string | null; transcode?: string; state?: string }

function plexStream(sessionKey: string, options: StreamOptions = {}): ParsedSession {
  const { session } = plexDirectPlayMovie();
  const parsed = parsePlexSession({
    ...session,
    sessionKey,
    Player: { ...(session.Player as object), state: options.state ?? "playing" },
    Session: { id: options.playback ?? `playback-${sessionKey}`, location: "lan" },
    ...(options.transcode ? { TranscodeSession: { key: `/transcode/sessions/${options.transcode}`, videoDecision: "transcode", audioDecision: "copy" } } : {})
  }, null)!;
  return { ...parsed, itemKey: options.item ?? "101", filePath: options.file === undefined ? movie : options.file };
}

describe("where a stream plays from", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let context: DatabaseContext;
  let hub: NowPlayingHub | null = null;
  let adapter: ScriptedAdapter;
  let latest: NowPlayingSnapshot | null = null;
  let marker = 0;
  let servers: MediaServerRecord[] = [];
  let leave: () => void = () => undefined;

  // The server's list as the test sets it, delivered by push or by poll.
  class ScriptedAdapter implements LiveAdapter {
    sessions: ParsedSession[] = [];
    failing = false;
    handlers: SocketHandlers | null = null;
    async fetchSessions() {
      if (this.failing) throw new Error("no answer");
      return this.sessions;
    }
    async openSocket(handlers: SocketHandlers) {
      this.handlers = handlers;
      return () => { this.handlers = null; };
    }
    async stopStream() { /* not used */ }
    async fetchPoster(): Promise<{ contentType: string; body: Buffer }> { throw new Error("not used"); }
  }

  beforeEach(async () => {
    database = await createTestDatabase();
    context = await openDatabase(database.databaseUrl);
    adapter = new ScriptedAdapter();
    latest = null;
    await addLink(movie, "remote");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    hub?.close();
    hub = null;
    await context.close();
    await database.cleanup();
  });

  async function addLink(linkPath: string, kind: string) {
    await context.db.insert(schema.mediaLinks).values({
      section: linkPath.split("/")[3]!, itemName: linkPath.split("/")[4]!, relativePath: linkPath.slice("/mnt/links/".length), linkPath, targetPath: `/storage/${kind}${linkPath}`,
      kind, targetExists: true, isMedia: true, storagePolicy: "location_2", resolvedStorageFileId: null, updatedAt: nowIso()
    });
  }

  // What a finished copy records: the link now points at local storage.
  const repoint = (linkPath: string, kind = "local") => context.db.update(schema.mediaLinks).set({ kind, targetPath: `/storage/${kind}${linkPath}` }).where(eq(schema.mediaLinks.linkPath, linkPath));

  async function watch(sessions: ParsedSession[], options: { ttlMs?: number; timing?: Partial<NowPlayingTiming> } = {}) {
    const resolver = new SourceResolver(context.db, options.ttlMs);
    servers = [{ id: "server1", kind: "plex", name: "Home Plex", url: "http://192.168.1.10:32400", token: "t", prefixMappings: [], machineIdentifier: null, accountName: null, accountId: null, version: null, lastCheckedAt: null, lastError: null }];
    adapter.sessions = sessions;
    hub = new NowPlayingHub({
      loadServers: async () => servers,
      clientIdentifier: async () => "client-1",
      loadSettings: async () => ({ geoLookup: false }),
      resolveSource: (serverId, mappings, filePath, fresh) => resolver.resolve(serverId, mappings, filePath, fresh),
      createAdapter: () => adapter,
      plexPass: async () => true,
      hostMonitor: () => ({ start: () => undefined, stop: () => undefined, snapshot: (): NowPlayingHostEvent => ({ info: { networkScope: "unavailable", interfaces: [], gpuAvailable: false, sampleIntervalMs: 3000 }, samples: [] }) }),
      timing: { graceMs: 600_000, safetyPollMs: 600_000, fallbackPollMs: 20, refreshDebounceMs: 5, socketRetryMs: 20, maxBackoffMs: 50, serverReloadMs: 600_000, extrasMs: 600_000, broadcastDelayMs: 5, sourceTimeoutMs: 600_000, ...options.timing }
    });
    comeBack();
    await live(sessions.length);
  }

  function comeBack() {
    latest = null;
    leave = hub!.subscribe((event: NowPlayingEvent) => { if (event.type === "sessions") latest = event.snapshot; });
  }

  const live = (streams: number) => waitFor(() => adapter.handlers && latest?.servers[0]?.status === "live" && latest.streams.length === streams);

  // The last viewer leaves, and the grace period passes.
  async function leaveForLong() {
    leave();
    await waitFor(() => !hub!.isActive);
    expect(hub!.upstreamCount).toBe(0);
  }

  // Delivers the server's new list and waits for the update built from exactly that list.
  async function update(...sessions: ParsedSession[]) {
    marker += 1;
    const position = marker;
    adapter.sessions = sessions.map((session) => ({ ...session, stream: { ...session.stream, positionMs: position } }));
    adapter.handlers!.onEvent({ type: "replace", sessions: adapter.sessions });
    await waitFor(() => latest!.streams.length === sessions.length && latest!.streams.every((stream) => stream.positionMs === position));
  }

  const source = (sessionKey: string) => latest!.streams.find((stream) => stream.sessionKey === sessionKey)!.srtl;
  const status = (sessionKey: string) => source(sessionKey).status;

  it("keeps remote for a running stream after a copy, while a stream started right after shows local", async () => {
    await watch([plexStream("1")]);
    expect(source("1")).toEqual({ status: "remote", locationName: "Remote", policy: "location_2" });
    await repoint(movie);
    // Another viewer, right after the copy: the earlier answer is still cached, and must not be used.
    await update(plexStream("1"), plexStream("2"));
    expect([status("1"), status("2")]).toEqual(["remote", "local"]);
    expect(source("1").locationName).toBe("Remote");
    // Pausing, and later updates, change neither.
    await update(plexStream("1", { state: "paused" }), plexStream("2"));
    await update(plexStream("1"), plexStream("2"));
    expect([status("1"), status("2")]).toEqual(["remote", "local"]);
  });

  it("keeps the label when the server stops reporting the file of a running stream", async () => {
    // Dupelix does this once its library lists the local copy instead of the remote file the stream opened.
    await watch([plexStream("1"), plexStream("2")], { timing: { graceMs: 20 } });
    await repoint(movie);
    const kept = { status: "remote", locationName: "Remote", policy: "location_2" };
    await update(plexStream("1", { file: null }), plexStream("2", { file: null, playback: "playback-new" }), plexStream("3", { file: null }));
    expect(source("1")).toEqual(kept);
    // Nothing is known about another playback, or about a stream that never had a file.
    expect([status("2"), status("3")]).toEqual(["unknown", "unknown"]);
    // Also for someone who comes back later, and when the file is reported again.
    await leaveForLong();
    comeBack();
    await live(3);
    expect(source("1")).toEqual(kept);
    await update(plexStream("1"), plexStream("2", { playback: "playback-new" }));
    expect([status("1"), status("2")]).toEqual(["remote", "local"]);
  });

  it("does not read the database again on updates of a running stream", async () => {
    const lookups = vi.spyOn(SourceResolver.prototype as unknown as { lookup: () => Promise<NowPlayingSource> }, "lookup");
    await watch([plexStream("1")]);
    for (let count = 0; count < 5; count += 1) await update(plexStream("1"));
    expect(lookups).toHaveBeenCalledTimes(1);
  });

  it("keeps the label but follows the current storage policy when answers are read again", async () => {
    await watch([plexStream("1")], { ttlMs: 0 });
    await repoint(movie);
    await context.db.update(schema.mediaLinks).set({ storagePolicy: "location_1" });
    await update(plexStream("1"));
    expect(source("1")).toEqual({ status: "remote", locationName: "Remote", policy: "location_1" });
  });

  it("looks again when the session plays another version, the next episode, or belongs to a new playback", async () => {
    const otherVersion = "/mnt/links/movies/Example Movie (2021)/Example Movie (2021) - 4K.mkv";
    await addLink(otherVersion, "local");
    await addLink(episode, "remote");
    await addLink(nextEpisode, "local");
    await watch([plexStream("1"), plexStream("2", { file: episode, item: "201" }), plexStream("3")]);
    expect([status("1"), status("2"), status("3")]).toEqual(["remote", "remote", "remote"]);
    await repoint(movie);
    await update(plexStream("1", { file: otherVersion }), plexStream("2", { file: nextEpisode, item: "202" }), plexStream("3", { playback: "playback-new" }));
    expect([status("1"), status("2"), status("3")]).toEqual(["local", "local", "local"]);
    // The next item can be the same file, such as a double episode, which the server opens again.
    await repoint(movie, "remote");
    await update(plexStream("3", { playback: "playback-new" }));
    expect(status("3")).toBe("local");
    await update(plexStream("3", { playback: "playback-new", item: "102" }));
    expect(status("3")).toBe("remote");
  });

  it("looks again for a new transcode of the same session, but not when a transcode goes on or finishes", async () => {
    await watch([plexStream("1", { transcode: "a" }), plexStream("2")]);
    await repoint(movie);
    // The same transcode, also after it was gone for a while, still reads the file it opened.
    await update(plexStream("1", { transcode: "a" }), plexStream("2"));
    await update(plexStream("1"), plexStream("2"));
    await update(plexStream("1", { transcode: "a" }), plexStream("2"));
    expect([status("1"), status("2")]).toEqual(["remote", "remote"]);
    // Another transcode, and a direct play that turns into a transcode, open the file through the link again.
    await update(plexStream("1", { transcode: "b" }), plexStream("2", { transcode: "c" }));
    expect([status("1"), status("2")]).toEqual(["local", "local"]);
  });

  it("fills in a label that was not settled, then keeps it", async () => {
    await watch([plexStream("1", { file: episode, item: "201" })], { ttlMs: 0 });
    expect(status("1")).toBe("unlinked");
    await addLink(episode, "broken");
    await update(plexStream("1", { file: episode, item: "201" }));
    expect(status("1")).toBe("broken");
    await repoint(episode, "remote");
    await update(plexStream("1", { file: episode, item: "201" }));
    expect(status("1")).toBe("remote");
    await repoint(episode);
    await update(plexStream("1", { file: episode, item: "201" }));
    expect(status("1")).toBe("remote");
  });

  it("forgets a stream once the server no longer lists it", async () => {
    await watch([plexStream("1")]);
    await repoint(movie);
    await update();
    await update(plexStream("1"));
    expect(status("1")).toBe("local");
  });

  it("keeps labels while the live connection drops and comes back", async () => {
    await watch([plexStream("1")]);
    await repoint(movie);
    const before = adapter.handlers!;
    before.onClose("dropped");
    await waitFor(() => adapter.handlers !== before && latest!.servers[0]!.status === "live");
    await update(plexStream("1"));
    expect(status("1")).toBe("remote");
  });

  it("keeps labels while the server does not answer", async () => {
    await watch([plexStream("1")], { timing: { graceMs: 1, safetyPollMs: 20 } });
    await repoint(movie);
    adapter.failing = true;
    await waitFor(() => latest!.servers[0]!.status === "unreachable" && latest!.streams.length === 0);
    adapter.failing = false;
    await live(1);
    expect(status("1")).toBe("remote");
  });

  it("still says remote when someone comes back after the copy, and local for a stream started meanwhile", async () => {
    await watch([plexStream("1"), plexStream("2"), plexStream("3", { transcode: "a" })], { timing: { graceMs: 1 } });
    await leaveForLong();
    await repoint(movie);
    // The second stream ended and a new one began; the third started another transcode.
    adapter.sessions = [plexStream("1"), plexStream("4"), plexStream("3", { transcode: "b" })];
    comeBack();
    await live(3);
    expect([status("1"), status("4"), status("3")]).toEqual(["remote", "local", "local"]);
    // The stream that was not in the first list is forgotten, even if its session shows up again.
    await update(plexStream("1"), plexStream("2"));
    expect([status("1"), status("2")]).toEqual(["remote", "local"]);
    // A second absence changes nothing.
    await leaveForLong();
    comeBack();
    await live(2);
    expect([status("1"), status("2")]).toEqual(["remote", "local"]);
  });

  it("decides nothing from a server that does not answer yet", async () => {
    await watch([plexStream("1")], { timing: { graceMs: 1, safetyPollMs: 20 } });
    await leaveForLong();
    await repoint(movie);
    adapter.failing = true;
    comeBack();
    await waitFor(() => latest?.servers[0]?.status === "unreachable");
    // Leaving again before it answers keeps them too.
    await leaveForLong();
    comeBack();
    await waitFor(() => latest?.servers[0]?.status === "unreachable");
    adapter.failing = false;
    await live(1);
    expect(status("1")).toBe("remote");
  });

  it("looks up a stream afresh on return when its label was not settled", async () => {
    await watch([plexStream("1", { file: episode, item: "201" })], { timing: { graceMs: 1 } });
    expect(status("1")).toBe("unlinked");
    await leaveForLong();
    await addLink(episode, "local");
    comeBack();
    await live(1);
    expect(status("1")).toBe("local");
  });

  it("drops the labels of a removed server, and keeps them when only its key changes", async () => {
    await watch([plexStream("1")], { timing: { graceMs: 1 } });
    await repoint(movie);
    const [server] = servers;
    servers = [{ ...server!, token: "renewed" }];
    const before = adapter.handlers;
    await hub!.syncServers();
    await waitFor(() => adapter.handlers && adapter.handlers !== before);
    await update(plexStream("1"));
    expect(status("1")).toBe("remote");
    servers = [];
    await hub!.syncServers();
    await waitFor(() => latest!.servers.length === 0);
    servers = [server!];
    await hub!.syncServers();
    await live(1);
    expect(status("1")).toBe("local");
  });
});

describe("source bookkeeping", () => {
  const remote: NowPlayingSource = { status: "remote", locationName: "Remote", policy: null };
  const local: NowPlayingSource = { status: "local", locationName: "Local", policy: null };
  const unknown: NowPlayingSource = { status: "unknown", locationName: null, policy: null };

  it("keeps nothing for streams that ended", async () => {
    const sources = new StreamSources("server1", async () => remote);
    for (const key of ["1", "2", "3"]) await sources.source(plexStream(key), [], 20_000);
    expect(sources.size).toBe(3);
    sources.prune(new Map([["2", true]]));
    expect(sources.size).toBe(1);
    // The same session moved on to something without a known path.
    expect(await sources.source(plexStream("2", { file: null, item: "102" }), [], 20_000)).toEqual(unknown);
    expect(sources.size).toBe(0);
  });

  it("keeps a limited number of settled streams for a limited time while nobody watches", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      let answer = remote;
      const sources = new StreamSources("server1", async () => answer);
      const read = (key: string) => sources.source(plexStream(key), [], 20_000);
      for (let key = 0; key < keptSourcesMax + 5; key += 1) {
        now += 1;
        await read(String(key));
      }
      // The first stream is seen again, which makes the ones after it the oldest.
      now += 1;
      await read("0");
      answer = unknown;
      await read("not-settled");
      sources.retain();
      expect(sources.size).toBe(keptSourcesMax);
      answer = local;
      expect([(await read("0")).status, (await read("5")).status, (await read("6")).status]).toEqual(["remote", "local", "remote"]);

      now += keptSourceMaxAgeMs;
      sources.expire();
      expect(sources.size).toBe(3);
      expect((await read("0")).status).toBe("remote");
      now += keptSourceMaxAgeMs + 1;
      // Too old to trust, even if the same stream is still listed.
      expect((await read("0")).status).toBe("local");
      expect(sources.size).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("asks for a fresh answer once per stream and takes a slow one when it arrives", async () => {
    const asked: Array<boolean | undefined> = [];
    let answer!: (source: NowPlayingSource) => void;
    const slow = new Promise<NowPlayingSource>((resolve) => { answer = resolve; });
    const resolve: ResolveSource = (_serverId, _mappings, _filePath, fresh) => { asked.push(fresh); return asked.length === 1 ? slow : Promise.resolve(local); };
    const sources = new StreamSources("server1", resolve);
    expect(await sources.source(plexStream("1"), [], 1)).toEqual(unknown);
    answer(remote);
    await slow;
    expect(await sources.source(plexStream("1"), [], 20_000)).toEqual(remote);
    expect(asked).toEqual([true, false]);
  });

  it("keeps the label and policy through a failed lookup", async () => {
    const answers: Array<() => Promise<NowPlayingSource>> = [async () => ({ ...remote, policy: "location_2" }), async () => { throw new Error("no database"); }, async () => unknown];
    const sources = new StreamSources("server1", () => answers.shift()!());
    for (let count = 0; count < 3; count += 1) expect(await sources.source(plexStream("1"), [], 20_000)).toEqual({ ...remote, policy: "location_2" });
  });

  it("looks again when the path mapping leads to another link", async () => {
    const sources = new StreamSources("server1", async (_serverId, mappings) => mappings[0]!.srtlPrefix === "/mnt/links" ? local : remote);
    const stream = plexStream("1", { file: "/data/media/movies/a.mkv" });
    expect(await sources.source(stream, [{ serverPrefix: "/data/media", srtlPrefix: "/mnt/old" }], 20_000)).toEqual(remote);
    expect(await sources.source(stream, [{ serverPrefix: "/data/media", srtlPrefix: "/mnt/links" }], 20_000)).toEqual(local);
  });

  it("reads Plex's transcode session, and nothing for a Plex direct play or Jellyfin, which report none", () => {
    expect(plexStream("1", { transcode: "a" }).readKey).toBe("/transcode/sessions/a");
    expect(plexStream("1").readKey).toBeNull();
    expect(parseJellyfinSession(jellyfinDirectPlay())!.readKey ?? null).toBeNull();
  });
});

describe("fresh answers", () => {
  it("prefers the lookup under way to the cached answer, and never lets an older one replace a newer one", async () => {
    const pending: Array<(source: NowPlayingSource) => void> = [];
    const lookup = vi.spyOn(SourceResolver.prototype as unknown as { lookup: () => Promise<NowPlayingSource> }, "lookup").mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    try {
      const resolver = new SourceResolver(null as never);
      const answer = (status: "local" | "remote"): NowPlayingSource => ({ status, locationName: null, policy: null });
      const cached = resolver.resolve("server1", [], movie);
      pending[0]!(answer("remote"));
      expect(await cached).toEqual(answer("remote"));
      const older = resolver.resolve("server1", [], movie, true);
      const newer = resolver.resolve("server1", [], movie, true);
      const joined = resolver.resolve("server1", [], movie);
      pending[2]!(answer("local"));
      expect([await newer, await joined]).toEqual([answer("local"), answer("local")]);
      pending[1]!(answer("remote"));
      expect(await older).toEqual(answer("remote"));
      expect(await resolver.resolve("server1", [], movie)).toEqual(answer("local"));
      expect(lookup).toHaveBeenCalledTimes(3);
    } finally {
      lookup.mockRestore();
    }
  });
});
