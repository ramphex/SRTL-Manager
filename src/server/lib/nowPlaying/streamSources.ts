import type { MediaServerPrefixMapping } from "../../../shared/mediaServers";
import type { NowPlayingSource } from "../../../shared/nowPlaying";
import { toSrtlPath } from "../watchSyncEngine";
import type { ParsedSession } from "./classify";

// fresh asks for SRTL's records as they are now instead of an answer cached for an earlier stream.
export type ResolveSource = (serverId: string, mappings: MediaServerPrefixMapping[], filePath: string | null, fresh?: boolean) => Promise<NowPlayingSource>;

const unknownSource: NowPlayingSource = { status: "unknown", locationName: null, policy: null };

// How long a stream's label outlives the last time it was seen, and how many are kept per server while nobody has
// Now Playing open.
export const keptSourceMaxAgeMs = 24 * 60 * 60_000;
export const keptSourcesMax = 200;

interface StreamSource {
  linkPath: string;
  itemKey: string | null;
  playbackId: string | null;
  readKey: string | null;
  // Whether the fresh lookup a new stream gets has been asked for.
  asked: boolean;
  lastSeenAt: number;
  source: NowPlayingSource;
}

// A detail one of the two updates did not carry says nothing about a change.
function differs(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && left !== right;
}

// Where each stream of one media server plays from. The server opens the file through SRTL's link when it starts
// reading and keeps that file open, so a local or remote answer is settled for as long as it keeps reading, even
// when a copy points the link somewhere else. Only the storage policy follows SRTL's records.
// Settled answers outlive the connection to the server: someone who comes back to Now Playing finds a stream that is
// still running with the label it had. The first list the server then sends decides which streams those are.
export class StreamSources {
  private readonly streams = new Map<string, StreamSource>();

  constructor(private readonly serverId: string, private readonly resolve: ResolveSource) {}

  get size(): number {
    return this.streams.size;
  }

  // A slow or failed lookup never holds up an update; the card shows what is known until a later one.
  async source(session: ParsedSession, mappings: MediaServerPrefixMapping[], timeoutMs: number): Promise<NowPlayingSource> {
    const stream = this.stream(session, mappings);
    if (!stream) return unknownSource;
    stream.lastSeenAt = Date.now();
    if (!session.filePath) return stream.source;
    const fresh = !stream.asked;
    stream.asked = true;
    const lookup = this.resolve(this.serverId, mappings, session.filePath, fresh).then((found) => apply(stream, found), () => undefined);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([lookup, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
    return stream.source;
  }

  // The entry of a running stream, or a new one when the server started reading anew.
  private stream(session: ParsedSession, mappings: MediaServerPrefixMapping[]): StreamSource | null {
    this.expire();
    const known = this.streams.get(session.sessionKey);
    const readKey = session.readKey ?? null;
    const sameRead = known !== undefined && (readKey === null || known.readKey === readKey);
    const samePlayback = known !== undefined && !differs(known.itemKey, session.itemKey) && !differs(known.playbackId, session.terminateId);
    if (!session.filePath) {
      // Dupelix stops reporting the file once its library lists the copy instead of the file this stream opened. It
      // still reads that file, so the label stays.
      if (samePlayback && sameRead) return known;
      this.streams.delete(session.sessionKey);
      return null;
    }
    const linkPath = toSrtlPath(session.filePath, mappings);
    // A transcode that appears on a stream that had none opens the file too. One that goes away only finished.
    if (known && samePlayback && known.linkPath === linkPath && sameRead) {
      known.itemKey ??= session.itemKey;
      known.playbackId ??= session.terminateId;
      return known;
    }
    const stream: StreamSource = { linkPath, itemKey: session.itemKey, playbackId: session.terminateId, readKey, asked: false, lastSeenAt: Date.now(), source: unknownSource };
    this.streams.set(session.sessionKey, stream);
    return stream;
  }

  // Forgets the streams the server no longer lists.
  prune(active: ReadonlyMap<string, unknown>): void {
    for (const key of this.streams.keys()) if (!active.has(key)) this.streams.delete(key);
  }

  forget(sessionKey: string): void {
    this.streams.delete(sessionKey);
  }

  // Nobody is watching any more. A stream without a settled answer starts over when someone returns, and only the
  // most recently seen ones are kept.
  retain(): void {
    this.expire();
    for (const [key, stream] of this.streams) if (!settled(stream)) this.streams.delete(key);
    const oldestFirst = [...this.streams].sort(([, left], [, right]) => left.lastSeenAt - right.lastSeenAt);
    for (const [key] of oldestFirst.slice(0, Math.max(0, oldestFirst.length - keptSourcesMax))) this.streams.delete(key);
  }

  expire(): void {
    const oldest = Date.now() - keptSourceMaxAgeMs;
    for (const [key, stream] of this.streams) if (stream.lastSeenAt < oldest) this.streams.delete(key);
  }
}

function settled(stream: StreamSource): boolean {
  return stream.source.status === "local" || stream.source.status === "remote";
}

function apply(stream: StreamSource, found: NowPlayingSource): void {
  if (!settled(stream)) stream.source = found;
  // A failed lookup reads as unknown without a policy, which does not mean the policy is gone.
  else if (found.status !== "unknown" || found.policy !== null) stream.source = { ...stream.source, policy: found.policy };
}
