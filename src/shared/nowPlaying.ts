// Now Playing: live sessions from the connected Plex and Jellyfin servers plus host load. Nothing here is stored.
import type { MediaServerKind } from "./mediaServers";

export type NowPlayingPlayMethod = "transcode" | "directStream" | "directPlay";
export type NowPlayingState = "playing" | "paused" | "buffering";
// "unknown" when the server does not prove where a transcode runs (Jellyfin video transcodes).
export type NowPlayingTranscodeEngine = "hardware" | "cpu" | "unknown";
export type NowPlayingDecision = "directPlay" | "copy" | "transcode";

export interface NowPlayingMediaInfo {
  container: string | null;
  videoCodec: string | null;
  // A short label such as "4K", "1080p", or "720p".
  resolution: string | null;
  width: number | null;
  height: number | null;
  // "HDR10", "HDR10+", "Dolby Vision", "HLG", or "SDR"; null when the server does not say.
  dynamicRange: string | null;
  audioCodec: string | null;
  audioChannels: number | null;
  bitrateKbps: number | null;
}

export interface NowPlayingTranscode {
  engine: NowPlayingTranscodeEngine;
  // Plex's hardware decoder and encoder names, such as "nvdec" and "nvenc".
  hardwareDecode: string | null;
  hardwareEncode: string | null;
  // Plex only: how fast the transcoder runs relative to playback, and whether it has caught up and is throttled.
  speed: number | null;
  throttled: boolean | null;
  reasons: string[];
  // Plex does not report reasons, so SRTL derives them from the source and output streams.
  reasonsDerived: boolean;
}

export interface NowPlayingGeo {
  city: string | null;
  region: string | null;
  country: string | null;
  code: string | null;
}

export type NowPlayingSourceStatus = "local" | "remote" | "broken" | "unlinked" | "unknown";

// Where the played file currently lives, according to SRTL's own link and storage records.
export interface NowPlayingSource {
  status: NowPlayingSourceStatus;
  // The storage location's friendly name, such as "Home NAS" for local storage.
  locationName: string | null;
  // The storage policy the title has in SRTL, when the link is known.
  policy: string | null;
}

export interface NowPlayingStream {
  // `${serverId}:${sessionKey}`, unique across servers.
  id: string;
  serverId: string;
  serverKind: MediaServerKind;
  serverName: string;
  // The server's own session id: Plex sessionKey, Jellyfin session Id.
  sessionKey: string;
  // signedInAs: the account the device is signed in to, when someone else is watching on it (Dupelix).
  user: { id: string | null; name: string; signedInAs?: string | null };
  mediaType: "movie" | "episode" | "track" | "other";
  title: string;
  // Show (or artist) title for episodes and tracks.
  grandparentTitle: string | null;
  // "S02E05" for episodes.
  episodeLabel: string | null;
  year: number | null;
  posterUrl: string | null;
  player: { name: string | null; device: string | null; platform: string | null; product: string | null; version: string | null };
  state: NowPlayingState;
  positionMs: number;
  durationMs: number | null;
  // How far into the file the server has the stream ready: the transcoder's position (Plex) or completion (Jellyfin).
  // null for direct play, and whenever the server does not say.
  bufferedMs: number | null;
  // When the server reported positionMs; the browser advances playing streams from here.
  reportedAt: string;
  playMethod: NowPlayingPlayMethod;
  videoDecision: NowPlayingDecision | null;
  audioDecision: NowPlayingDecision | null;
  subtitle: { decision: "burn" | "transcode" | "copy" | "directPlay" | null; codec: string | null; language: string | null } | null;
  source: NowPlayingMediaInfo;
  // What the client receives when the server changes the stream; null for direct play.
  output: NowPlayingMediaInfo | null;
  transcode: NowPlayingTranscode | null;
  // "nominal" is the server's own figure, shown as is: Plex's reserved bandwidth, or Dupelix's send rate over the
  // last ~20 s (which can be 0 while a player is buffered ahead). "estimate" comes from the media bitrates.
  bandwidth: { kbps: number | null; kind: "nominal" | "estimate" };
  network: { location: "lan" | "wan" | null; ip: string | null; relayed: boolean; secure: boolean | null; geo: NowPlayingGeo | null };
  srtl: NowPlayingSource;
  stop: { available: boolean; reason: string | null };
}

export type NowPlayingServerStatus = "connecting" | "live" | "polling" | "unreachable" | "unauthorized" | "notConnected";

export interface NowPlayingServerState {
  id: string;
  name: string;
  kind: MediaServerKind;
  status: NowPlayingServerStatus;
  message: string | null;
  // "socket" when change events arrive over the server's websocket, "poll" otherwise.
  transport: "socket" | "poll";
  // Plex only: whether the owner's plex.tv account has an active Plex Pass. null until checked.
  plexPass: boolean | null;
  // Plex's own per-second streaming traffic from /statistics/bandwidth, in bytes per second.
  bandwidth: { lanBps: number; wanBps: number } | null;
  // Plex's own view of its host from /statistics/resources, in percent.
  resources: { hostCpu: number | null; processCpu: number | null; hostMemory: number | null; processMemory: number | null } | null;
  lastUpdatedAt: string | null;
}

export interface NowPlayingSummary {
  transcodeHardware: number;
  transcodeCpu: number;
  transcodeUnknown: number;
  directStream: number;
  directPlay: number;
  paused: number;
  // Sum of the playing streams' bandwidth; paused streams are excluded.
  totalKbps: number;
  // True when any stream's figure is an estimate rather than the server's nominal value.
  totalIsEstimate: boolean;
}

export interface NowPlayingSnapshot {
  generatedAt: string;
  servers: NowPlayingServerState[];
  streams: NowPlayingStream[];
  summary: NowPlayingSummary;
}

export interface NowPlayingGpuSample {
  index: number;
  name: string;
  utilization: number | null;
  encoder: number | null;
  decoder: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  encoderSessions: number | null;
  temperatureC: number | null;
}

export interface NowPlayingHostSample {
  at: string;
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  // Bytes per second across the host's physical interfaces; null until two readings exist.
  networkInBps: number | null;
  networkOutBps: number | null;
  gpus: NowPlayingGpuSample[] | null;
}

export interface NowPlayingHostInfo {
  // "host" when SRTL reads the host's interfaces; "container" when it only sees its own network namespace.
  networkScope: "host" | "container" | "unavailable";
  interfaces: string[];
  gpuAvailable: boolean;
  sampleIntervalMs: number;
}

export interface NowPlayingHostEvent {
  info: NowPlayingHostInfo;
  samples: NowPlayingHostSample[];
}

export interface NowPlayingSettings {
  // Show the city and country of public client addresses: from the GeoLite2 City database SRTL ships, and from
  // plex.tv for addresses it cannot place or when no current copy is available.
  geoLookup: boolean;
}

// A copy of the GeoLite2 City database: the one that came with SRTL, or one downloaded since from SRTL's GitHub release.
export interface NowPlayingGeoDatabaseCopy {
  source: "bundled" | "updated";
  // MaxMind's edition date, YYYY-MM-DD.
  edition: string;
  builtAt: string;
  type: string;
}

export interface NowPlayingGeoDatabaseStatus {
  // The copy lookups use, when there is one young enough.
  database: NowPlayingGeoDatabaseCopy | null;
  // The newest copy SRTL has when it is older than maxAgeDays and therefore not used.
  expired: NowPlayingGeoDatabaseCopy | null;
  maxAgeDays: number;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  checking: boolean;
}

export interface NowPlayingGeoDatabaseCheckResult {
  result: "updated" | "current" | "failed";
  status: NowPlayingGeoDatabaseStatus;
}

export interface NowPlayingStopRequest {
  serverId: string;
  sessionKey: string;
  message: string;
}

export interface NowPlayingStopResult {
  // "stopped" when the stream is gone on the next check, "stillPlaying" when the server still lists it.
  result: "stopped" | "stillPlaying";
  message: string;
}

export const nowPlayingDefaultStopMessage = "This stream was stopped by the server administrator.";

// Counts streams by play method and sums the bandwidth of those that are not paused.
export function summarizeStreams(streams: Array<Pick<NowPlayingStream, "playMethod" | "transcode" | "state" | "bandwidth">>): NowPlayingSummary {
  const summary: NowPlayingSummary = { transcodeHardware: 0, transcodeCpu: 0, transcodeUnknown: 0, directStream: 0, directPlay: 0, paused: 0, totalKbps: 0, totalIsEstimate: false };
  for (const stream of streams) {
    if (stream.playMethod === "transcode") {
      const engine = stream.transcode?.engine ?? "unknown";
      if (engine === "hardware") summary.transcodeHardware += 1;
      else if (engine === "cpu") summary.transcodeCpu += 1;
      else summary.transcodeUnknown += 1;
    } else if (stream.playMethod === "directStream") summary.directStream += 1;
    else summary.directPlay += 1;
    if (stream.state === "paused") {
      summary.paused += 1;
      continue;
    }
    if (stream.bandwidth.kbps !== null) {
      summary.totalKbps += stream.bandwidth.kbps;
      if (stream.bandwidth.kind === "estimate") summary.totalIsEstimate = true;
    }
  }
  return summary;
}
