// The GeoLite2 City database: where Now Playing looks up public client addresses before asking plex.tv.
//
// SRTL ships the database. The image carries a brotli-compressed copy (the bundled copy, in `geolite2` next to the
// app), and SRTL's own GitHub release `geolite2` holds the current edition, which a GitHub Actions job refreshes
// from MaxMind. No owner needs a MaxMind account. At start SRTL unpacks the newest copy it has into memory. It looks
// for a newer edition on that release once a week, and daily while its copy is over a week old; a download is
// checked against the release's sha256 and kept in SRTL_GEOIP_DIR (the updated copy). MaxMind's GeoLite license asks
// that superseded editions not stay in use, so a copy built more than 35 days ago is never used: locations then come
// from plex.tv until a newer copy arrives. A failed check keeps the copy in use.
import { createHash, randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";
import { eq } from "drizzle-orm";
import { Reader, type CityResponse } from "mmdb-lib";
import { z } from "zod";
import type { NowPlayingGeo, NowPlayingGeoDatabaseCheckResult, NowPlayingGeoDatabaseCopy, NowPlayingGeoDatabaseStatus } from "../../../shared/nowPlaying";
import { getJsonSetting, setSetting, type Db } from "../../db/database";
import * as schema from "../../db/schema";
import { AppError } from "../../errors";
import type { LocalGeoSource } from "./geo";

export const geoDatabaseEdition = "GeoLite2-City";
export const geoDatabaseAsset = `${geoDatabaseEdition}.mmdb.br`;
export const geoDatabaseChecksumAsset = `${geoDatabaseAsset}.sha256`;
export const geoDatabaseInfoAsset = `${geoDatabaseEdition}.json`;
// A constant, never configurable: the only place SRTL downloads the database from.
export const geoDatabaseReleaseUrl = "https://github.com/ramphex/SRTL-Manager/releases/download/geolite2";
export const geoDatabaseStatusSetting = "geoDatabaseStatus";
// A copy built longer ago than this is never used (MaxMind's GeoLite license, section 6.3, allows 30 days after a
// newer edition; MaxMind publishes about twice a week).
export const geoDatabaseMaxAgeDays = 35;

// Left by an earlier development build that downloaded the database with the owner's own MaxMind key. Removed at start.
const legacyCredentialsSetting = "maxmindCredentials";
const legacyDatabaseFile = `${geoDatabaseEdition}.mmdb`;

// The compressed database is about 20 MB and the database about 50 MB; anything far larger is not what SRTL asked for.
const maxCompressedBytes = 256 * 1024 * 1024;
const maxDatabaseBytes = 512 * 1024 * 1024;
const dayMs = 24 * 60 * 60_000;
const maxAgeMs = geoDatabaseMaxAgeDays * dayMs;
const unpack = promisify(brotliDecompress);

// ---------------------------------------------------------------- reading

function englishName(record: { names?: { en?: string } } | undefined): string | null {
  const name = record?.names?.en;
  return typeof name === "string" && name.trim() ? name.trim() : null;
}

// City, first subdivision (the state in the United States), country and its ISO code.
export function cityRecordToGeo(record: CityResponse | null): NowPlayingGeo | null {
  if (!record) return null;
  const country = record.country ?? record.registered_country;
  const geo: NowPlayingGeo = {
    city: englishName(record.city),
    region: englishName(record.subdivisions?.[0]),
    country: englishName(country),
    code: typeof country?.iso_code === "string" && country.iso_code ? country.iso_code : null
  };
  return geo.city || geo.region || geo.country ? geo : null;
}

// Opens a database and checks it is a City database that answers lookups, so a damaged or wrong file is never used.
export function openGeoDatabase(buffer: Buffer): Reader<CityResponse> {
  let reader: Reader<CityResponse>;
  try {
    reader = new Reader<CityResponse>(buffer);
    // Any lookup walks the search tree and decodes data; a damaged file throws here.
    reader.get("192.0.2.1");
    reader.get("2001:db8::1");
  } catch (error) {
    throw new AppError("The location database is not a readable MaxMind database.", 502, { cause: error });
  }
  if (!/City/i.test(reader.metadata.databaseType)) {
    throw new AppError(`The location database is a ${reader.metadata.databaseType.slice(0, 60)} database, not a City database.`, 502);
  }
  return reader;
}

// GeoLite2-City.json, written by scripts/geolite2.mjs next to each copy and published on the release.
const copyInfoSchema = z.object({
  edition: z.literal(geoDatabaseEdition),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  buildEpoch: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/)
}).passthrough();
export type GeoDatabaseCopyInfo = z.infer<typeof copyInfoSchema>;
export type GeoDatabaseSource = NowPlayingGeoDatabaseCopy["source"];

export function parseCopyInfo(text: string): GeoDatabaseCopyInfo | null {
  try {
    const parsed = copyInfoSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function readCopyInfo(directory: string): Promise<GeoDatabaseCopyInfo | null> {
  try {
    return parseCopyInfo(await fsp.readFile(path.join(directory, geoDatabaseInfoAsset), "utf8"));
  } catch {
    return null;
  }
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Unpacks a compressed copy and checks it against its JSON: the checksum, then the build date inside.
export async function unpackGeoDatabase(compressed: Buffer, info: GeoDatabaseCopyInfo): Promise<Reader<CityResponse>> {
  if (sha256(compressed) !== info.sha256) throw new AppError("The location database does not match its sha256 checksum.", 502);
  let database: Buffer;
  try {
    database = await unpack(compressed, { maxOutputLength: maxDatabaseBytes });
  } catch (error) {
    throw new AppError("The location database could not be unpacked.", 502, { cause: error });
  }
  const reader = openGeoDatabase(database);
  if (Math.round(reader.metadata.buildEpoch.getTime() / 1000) !== info.buildEpoch) {
    throw new AppError("The location database is a different build than its description says.", 502);
  }
  return reader;
}

async function loadCopy(directory: string, info: GeoDatabaseCopyInfo): Promise<Reader<CityResponse>> {
  return unpackGeoDatabase(await fsp.readFile(path.join(directory, geoDatabaseAsset)), info);
}

const builtAt = (info: GeoDatabaseCopyInfo) => info.buildEpoch * 1000;

export class GeoDatabase implements LocalGeoSource {
  private reader: Reader<CityResponse> | null = null;
  private copy: NowPlayingGeoDatabaseCopy | null = null;
  private builtAtMs = 0;

  constructor(private readonly now: () => number = Date.now) {}

  get loaded(): boolean {
    return this.reader !== null;
  }

  // The copy in memory, even when it has passed the age limit.
  get current(): NowPlayingGeoDatabaseCopy | null {
    return this.copy;
  }

  get buildEpoch(): number {
    return Math.round(this.builtAtMs / 1000);
  }

  // Loaded and young enough to use.
  usable(now = this.now()): boolean {
    return this.reader !== null && now - this.builtAtMs <= maxAgeMs;
  }

  lookup(ip: string): NowPlayingGeo | null {
    if (!this.reader || !this.usable()) return null;
    try {
      return cityRecordToGeo(this.reader.get(ip));
    } catch {
      return null;
    }
  }

  install(reader: Reader<CityResponse>, source: GeoDatabaseSource, info: GeoDatabaseCopyInfo): void {
    this.reader = reader;
    this.builtAtMs = reader.metadata.buildEpoch.getTime();
    this.copy = { source, edition: info.date, builtAt: reader.metadata.buildEpoch.toISOString(), type: reader.metadata.databaseType };
  }

  unload(): void {
    this.reader = null;
    this.copy = null;
    this.builtAtMs = 0;
  }
}

// ---------------------------------------------------------------- checking for a new edition

interface StoredStatus {
  lastAttemptAt?: string | null;
  lastAutoAttemptAt?: string | null;
  lastCheckedAt?: string | null;
  lastUpdatedAt?: string | null;
  lastError?: string | null;
}

// Tests replace the request.
export const geoDatabaseTransport: { fetch: (url: string, init: RequestInit) => Promise<Response> } = {
  fetch: (url, init) => fetch(url, init)
};

export interface GeoDatabaseTiming {
  // A new edition is looked for this long after the last check, and whenever the copy in use is older than this.
  refreshMs: number;
  // Automatic checks, failed or not, are at least this far apart.
  autoAttemptGapMs: number;
  // How often the schedule and the age limit are looked at.
  tickMs: number;
  // The first look after startup.
  firstTickMs: number;
  requestTimeoutMs: number;
  downloadTimeoutMs: number;
}

export const defaultGeoDatabaseTiming: GeoDatabaseTiming = {
  refreshMs: 7 * dayMs,
  autoAttemptGapMs: 12 * 60 * 60_000,
  tickMs: 60 * 60_000,
  firstTickMs: 60_000,
  requestTimeoutMs: 30_000,
  downloadTimeoutMs: 10 * 60_000
};

// Error text is SRTL's own: nothing from the response is ever repeated.
function failureMessage(error: unknown): string {
  if (error instanceof AppError) return error.message;
  const fileCode = (error as NodeJS.ErrnoException)?.code;
  if (fileCode === "EACCES" || fileCode === "EPERM" || fileCode === "EROFS") return "SRTL cannot write to the location database folder (SRTL_GEOIP_DIR). Make sure SRTL's user owns it.";
  if (fileCode === "ENOSPC") return "The location database folder (SRTL_GEOIP_DIR) is full.";
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "GitHub did not answer in time.";
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? `GitHub could not be reached (${code}).` : "GitHub could not be reached.";
}

async function request(asset: string, timeoutMs: number): Promise<Response> {
  const response = await geoDatabaseTransport.fetch(`${geoDatabaseReleaseUrl}/${asset}`, {
    method: "GET",
    headers: { "user-agent": "SRTL-Manager" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404) {
      // A database or checksum file is briefly missing while the release replaces it.
      throw new AppError(asset === geoDatabaseInfoAsset ? "SRTL's GitHub release has no GeoLite2 City database yet." : "The location database on GitHub is being replaced. SRTL tries again later.", 502);
    }
    throw new AppError(`GitHub answered HTTP ${response.status} for the location database.`, 502);
  }
  return response;
}

async function readLimited(response: Response, maxBytes: number, file?: string): Promise<Buffer> {
  if (!response.body) throw new AppError("GitHub sent an empty file for the location database.", 502);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new AppError("The location database on GitHub is far larger than expected.", 502);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>)) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > maxBytes) throw new AppError("The location database on GitHub is far larger than expected.", 502);
    chunks.push(bytes);
  }
  if (size === 0) throw new AppError("GitHub sent an empty file for the location database.", 502);
  const buffer = Buffer.concat(chunks, size);
  if (file) await fsp.writeFile(file, buffer, { mode: 0o600, flag: "wx" });
  return buffer;
}

export interface GeoDatabaseUpdaterOptions {
  db: Db;
  // SRTL_GEOIP_DIR, by default `geoip` in the data directory: where updated copies are kept.
  directory: string;
  // The copy that came with SRTL (`geolite2` next to the app in the image). It may not exist.
  bundledDirectory: string;
  onChange: () => void;
  log: { info: (message: string) => void; warn: (message: string) => void };
  // False while location lookups are turned off: nothing is downloaded on a schedule then.
  enabled?: () => Promise<boolean>;
  timing?: Partial<GeoDatabaseTiming>;
  now?: () => number;
}

// Owns the copy in memory, the updated copy on disk and the update schedule.
export class GeoDatabaseUpdater {
  readonly database: GeoDatabase;
  readonly directory: string;
  private readonly timing: GeoDatabaseTiming;
  private readonly now: () => number;
  private running: Promise<NowPlayingGeoDatabaseCheckResult> | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  // The newest copy SRTL has, when it is past the age limit and therefore not used.
  private expired: NowPlayingGeoDatabaseCopy | null = null;

  constructor(private readonly options: GeoDatabaseUpdaterOptions) {
    this.directory = options.directory;
    this.now = options.now ?? Date.now;
    this.database = new GeoDatabase(this.now);
    this.timing = { ...defaultGeoDatabaseTiming, ...options.timing };
  }

  // The database lookups use: null when there is none or it is too old.
  active(): GeoDatabase | null {
    return this.database.usable() ? this.database : null;
  }

  async start(): Promise<void> {
    await this.removeLegacy();
    await this.selectCopy();
    if (this.stopped) return;
    this.firstTimer = setTimeout(() => void this.tick(), this.timing.firstTickMs);
    this.firstTimer.unref?.();
    this.tickTimer = setInterval(() => void this.tick(), this.timing.tickMs);
    this.tickTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.firstTimer = this.tickTimer = null;
  }

  // The owner's MaxMind account from an earlier development build, and the plain database it downloaded.
  private async removeLegacy(): Promise<void> {
    try {
      await this.options.db.delete(schema.appSettings).where(eq(schema.appSettings.key, legacyCredentialsSetting));
      await fsp.rm(path.join(this.directory, legacyDatabaseFile), { force: true });
    } catch (error) {
      this.options.log.warn(`Could not remove the old MaxMind account settings: ${failureMessage(error)}`);
    }
  }

  // Loads the newest copy that opens and is young enough: the bundled one or the updated one. An updated copy that
  // is too old, or older than the bundled one, is deleted, so no superseded edition is kept.
  async selectCopy(): Promise<void> {
    const candidates: Array<{ source: GeoDatabaseSource; directory: string; info: GeoDatabaseCopyInfo }> = [];
    for (const [source, directory] of [["updated", this.directory], ["bundled", this.options.bundledDirectory]] as const) {
      const info = await readCopyInfo(directory);
      if (info) candidates.push({ source, directory, info });
    }
    candidates.sort((left, right) => right.info.buildEpoch - left.info.buildEpoch || (left.source === "updated" ? -1 : 1));
    const now = this.now();
    this.expired = null;
    let chosen = false;
    for (const candidate of candidates) {
      if (now - builtAt(candidate.info) > maxAgeMs) {
        // Only the newest copy matters for the warning; an old one behind a usable copy is simply superseded.
        if (!chosen) this.expired ??= { source: candidate.source, edition: candidate.info.date, builtAt: new Date(builtAt(candidate.info)).toISOString(), type: geoDatabaseEdition };
        if (candidate.source === "updated") await this.deleteUpdatedCopy();
        continue;
      }
      if (chosen) {
        if (candidate.source === "updated") await this.deleteUpdatedCopy();
        continue;
      }
      try {
        const reader = await loadCopy(candidate.directory, candidate.info);
        this.database.install(reader, candidate.source, candidate.info);
        this.expired = null;
        chosen = true;
      } catch (error) {
        this.options.log.warn(`The ${candidate.source} GeoLite2 City database could not be read: ${failureMessage(error)}`);
        // A damaged download is fetched again at the next check.
        if (candidate.source === "updated") await this.deleteUpdatedCopy();
      }
    }
    if (!chosen) this.database.unload();
    if (this.expired) this.warnExpired(this.expired);
    this.options.onChange();
  }

  private warnExpired(copy: NowPlayingGeoDatabaseCopy): void {
    this.options.log.warn(`The newest GeoLite2 City database (built ${copy.builtAt.slice(0, 10)}) is more than ${geoDatabaseMaxAgeDays} days old and is no longer used; locations come from plex.tv until SRTL downloads a newer one from GitHub.`);
  }

  private async deleteUpdatedCopy(): Promise<void> {
    for (const file of [geoDatabaseAsset, geoDatabaseInfoAsset]) await fsp.rm(path.join(this.directory, file), { force: true }).catch(() => undefined);
  }

  // `finished` is for the result of a check, which is still counted as running while it reports.
  async status(finished = false): Promise<NowPlayingGeoDatabaseStatus> {
    const stored = await this.loadStatus();
    const now = this.now();
    const current = this.database.current;
    const expired = current && !this.database.usable(now) ? current : this.expired;
    return {
      database: current && this.database.usable(now) ? current : null,
      expired,
      maxAgeDays: geoDatabaseMaxAgeDays,
      lastCheckedAt: stored.lastCheckedAt ?? null,
      lastUpdatedAt: stored.lastUpdatedAt ?? null,
      lastAttemptAt: stored.lastAttemptAt ?? null,
      lastError: stored.lastError ?? null,
      checking: !finished && this.running !== null
    };
  }

  // The Check now button. Joins a check that is already running.
  async checkNow(): Promise<NowPlayingGeoDatabaseCheckResult> {
    return this.update(false);
  }

  // Retires a copy that passed the age limit while running, then checks GitHub when a check is due: a week after
  // the last one, or sooner when there is no usable copy or it is over a week old. Automatic checks are at least
  // twelve hours apart, so an unreachable GitHub is not asked over and over.
  async tick(now = this.now()): Promise<void> {
    if (this.stopped || this.running) return;
    try {
      if (this.database.loaded && !this.database.usable(now)) {
        const current = this.database.current!;
        this.expired = current;
        this.database.unload();
        if (current.source === "updated") await this.deleteUpdatedCopy();
        this.warnExpired(current);
        this.options.onChange();
      }
      if (this.options.enabled && !await this.options.enabled()) return;
      const stored = await this.loadStatus();
      const lastAuto = Date.parse(stored.lastAutoAttemptAt ?? "");
      if (Number.isFinite(lastAuto) && now - lastAuto < this.timing.autoAttemptGapMs) return;
      const lastChecked = Date.parse(stored.lastCheckedAt ?? "") || 0;
      const copyAge = this.database.loaded ? now - this.database.buildEpoch * 1000 : Infinity;
      if (now - lastChecked < this.timing.refreshMs && copyAge < this.timing.refreshMs) return;
      await this.update(true, now);
    } catch (error) {
      this.options.log.warn(`GeoLite2 City update check failed: ${failureMessage(error)}`);
    }
  }

  private update(automatic: boolean, now = this.now()): Promise<NowPlayingGeoDatabaseCheckResult> {
    if (!this.running) {
      this.running = this.run(automatic, now).finally(() => { this.running = null; });
    }
    return this.running;
  }

  private async run(automatic: boolean, now: number): Promise<NowPlayingGeoDatabaseCheckResult> {
    const startedAt = new Date(now).toISOString();
    await this.saveStatus({ ...await this.loadStatus(), lastAttemptAt: startedAt, ...(automatic ? { lastAutoAttemptAt: startedAt } : {}) });
    const temporary: string[] = [];
    try {
      const infoResponse = await request(geoDatabaseInfoAsset, this.timing.requestTimeoutMs);
      const info = parseCopyInfo((await readLimited(infoResponse, 64 * 1024)).toString("utf8"));
      if (!info) throw new AppError("The location database description on GitHub could not be read.", 502);
      const haveEpoch = this.database.loaded ? this.database.buildEpoch : 0;
      if (info.buildEpoch <= haveEpoch || this.now() - builtAt(info) > maxAgeMs) {
        const stale = this.now() - builtAt(info) > maxAgeMs;
        await this.saveStatus({
          ...await this.loadStatus(),
          lastCheckedAt: new Date(this.now()).toISOString(),
          lastError: stale ? `The newest database on SRTL's GitHub release was built on ${new Date(builtAt(info)).toISOString().slice(0, 10)}, more than ${geoDatabaseMaxAgeDays} days ago, so SRTL does not use it.` : null
        });
        return { result: stale ? "failed" : "current", status: await this.status(true) };
      }
      const checksumText = (await readLimited(await request(geoDatabaseChecksumAsset, this.timing.requestTimeoutMs), 4096)).toString("utf8");
      const listed = /^([0-9a-f]{64})\b/i.exec(checksumText.trim())?.[1]?.toLowerCase();
      if (!listed) throw new AppError("The location database checksum on GitHub could not be read.", 502);
      // The release's files are replaced one after another; a disagreement usually means an upload is under way.
      if (listed !== info.sha256) throw new AppError("The location database on GitHub is being replaced. SRTL tries again later.", 502);
      await fsp.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const suffix = `${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      const downloaded = path.join(this.directory, `${geoDatabaseAsset}.${suffix}`);
      const infoTemp = path.join(this.directory, `${geoDatabaseInfoAsset}.${suffix}`);
      temporary.push(downloaded, infoTemp);
      const compressed = await readLimited(await request(geoDatabaseAsset, this.timing.downloadTimeoutMs), maxCompressedBytes, downloaded);
      const reader = await unpackGeoDatabase(compressed, info);
      await fsp.writeFile(infoTemp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
      // rename() replaces each file in one step. The database goes first: a description that names a database
      // which is not there yet fails its checksum, and the bundled copy is used instead.
      await fsp.rename(downloaded, path.join(this.directory, geoDatabaseAsset));
      await fsp.rename(infoTemp, path.join(this.directory, geoDatabaseInfoAsset));
      this.database.install(reader, "updated", info);
      this.expired = null;
      this.options.onChange();
      const finishedAt = new Date(this.now()).toISOString();
      await this.saveStatus({ ...await this.loadStatus(), lastUpdatedAt: finishedAt, lastCheckedAt: finishedAt, lastError: null });
      this.options.log.info(`Updated the GeoLite2 City database to edition ${info.date}.`);
      return { result: "updated", status: await this.status(true) };
    } catch (error) {
      const message = failureMessage(error);
      await this.saveStatus({ ...await this.loadStatus(), lastError: message });
      this.options.log.warn(`GeoLite2 City update check failed; the current database stays in use. ${message}`);
      return { result: "failed", status: await this.status(true) };
    } finally {
      for (const file of temporary) await fsp.rm(file, { force: true }).catch(() => undefined);
    }
  }

  private async loadStatus(): Promise<StoredStatus> {
    const saved = await getJsonSetting<StoredStatus | null>(this.options.db, geoDatabaseStatusSetting, null);
    return saved && typeof saved === "object" ? saved : {};
  }

  private async saveStatus(status: StoredStatus): Promise<void> {
    await setSetting(this.options.db, geoDatabaseStatusSetting, status);
  }
}
