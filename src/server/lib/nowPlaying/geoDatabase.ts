// The MaxMind GeoLite2 City database: where Now Playing looks up public client addresses before asking plex.tv.
//
// The owner enters a MaxMind account ID and license key. SRTL downloads the database, checks it, and swaps it in
// atomically; it checks for a new edition once a week and never downloads on its own more than once a day.
// Lookups then stay on this server. The license key is sealed at rest, never sent back to the browser, and never
// appears in a log line or an error message.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { eq } from "drizzle-orm";
import { Reader, type CityResponse } from "mmdb-lib";
import { z } from "zod";
import type { NowPlayingGeo, NowPlayingGeoDatabaseCredentials, NowPlayingGeoDatabaseDownloadResult, NowPlayingGeoDatabaseStatus } from "../../../shared/nowPlaying";
import { getJsonSetting, nowIso, setSetting, type Db } from "../../db/database";
import { maxmindCredentialsSetting } from "../../db/secretMigration";
import * as schema from "../../db/schema";
import { AppError } from "../../errors";
import { openSecret, sealSecret, secretPurposes } from "../secretBox";
import type { LocalGeoSource } from "./geo";

export const geoDatabaseEdition = "GeoLite2-City";
export const geoDatabaseFileName = `${geoDatabaseEdition}.mmdb`;
export const geoDatabaseStatusSetting = "geoDatabaseStatus";
const downloadUrl = `https://download.maxmind.com/geoip/databases/${geoDatabaseEdition}/download`;

// The archive is about 40 MB and the database about 70 MB; anything far larger is not what SRTL asked for.
const maxArchiveBytes = 256 * 1024 * 1024;
const maxDatabaseBytes = 512 * 1024 * 1024;
const dayMs = 24 * 60 * 60_000;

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

// Opens a database and checks it is a City database that answers lookups, so a damaged or wrong file is never
// swapped in.
export function openGeoDatabase(buffer: Buffer): Reader<CityResponse> {
  let reader: Reader<CityResponse>;
  try {
    reader = new Reader<CityResponse>(buffer);
    // Any lookup walks the search tree and decodes data; a damaged file throws here.
    reader.get("192.0.2.1");
    reader.get("2001:db8::1");
  } catch (error) {
    throw new AppError("The downloaded file is not a readable MaxMind database.", 502, { cause: error });
  }
  if (!/City/i.test(reader.metadata.databaseType)) {
    throw new AppError(`The downloaded database is a ${reader.metadata.databaseType.slice(0, 60)} database, not a City database.`, 502);
  }
  return reader;
}

export class GeoDatabase implements LocalGeoSource {
  private reader: Reader<CityResponse> | null = null;

  constructor(readonly file: string) {}

  get loaded(): boolean {
    return this.reader !== null;
  }

  info(): NowPlayingGeoDatabaseStatus["database"] {
    if (!this.reader) return null;
    return { builtAt: this.reader.metadata.buildEpoch.toISOString(), type: this.reader.metadata.databaseType };
  }

  lookup(ip: string): NowPlayingGeo | null {
    if (!this.reader) return null;
    try {
      return cityRecordToGeo(this.reader.get(ip));
    } catch {
      return null;
    }
  }

  // Loads the file in the data directory. False when there is none.
  async load(): Promise<boolean> {
    let buffer: Buffer;
    try {
      buffer = await fsp.readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.reader = null;
        return false;
      }
      throw error;
    }
    this.reader = openGeoDatabase(buffer);
    return true;
  }

  install(reader: Reader<CityResponse>): void {
    this.reader = reader;
  }

  unload(): void {
    this.reader = null;
  }
}

// ---------------------------------------------------------------- settings

const accountIdSchema = z.string().trim().regex(/^\d{1,12}$/, "Enter the numeric MaxMind account ID.");
const licenseKeySchema = z.string().trim().regex(/^[A-Za-z0-9_]{12,128}$/, "Enter the MaxMind license key as shown on maxmind.com.");
export const geoDatabaseCredentialsSchema = z.object({
  accountId: accountIdSchema,
  licenseKey: z.union([z.literal(""), licenseKeySchema])
});

interface StoredCredentials { accountId: string; licenseKey: string }

interface StoredStatus {
  lastAttemptAt?: string | null;
  lastAutoAttemptAt?: string | null;
  lastSuccessAt?: string | null;
  lastCheckedAt?: string | null;
  lastError?: string | null;
  // The edition MaxMind served last, from its file name or Last-Modified header.
  remoteVersion?: string | null;
}

interface Credentials { accountId: string; licenseKey: string }

async function loadStoredCredentials(db: Db): Promise<StoredCredentials | null> {
  const saved = await getJsonSetting<Partial<StoredCredentials> | null>(db, maxmindCredentialsSetting, null);
  if (!saved || typeof saved.accountId !== "string" || typeof saved.licenseKey !== "string" || !saved.accountId || !saved.licenseKey) return null;
  return { accountId: saved.accountId, licenseKey: saved.licenseKey };
}

// ---------------------------------------------------------------- downloading

// Tests replace the request; production uses fetch, which drops the Authorization header when MaxMind redirects
// to its storage host.
export const maxmindTransport: { fetch: (url: string, init: RequestInit) => Promise<Response> } = {
  fetch: (url, init) => fetch(url, init)
};

export interface GeoDatabaseTiming {
  // A new edition is looked for this long after the last check.
  refreshMs: number;
  // Automatic attempts, failed or not, are at least this far apart.
  autoAttemptGapMs: number;
  // How often the schedule is looked at.
  tickMs: number;
  // The first look after startup.
  firstTickMs: number;
  requestTimeoutMs: number;
  downloadTimeoutMs: number;
}

export const defaultGeoDatabaseTiming: GeoDatabaseTiming = {
  refreshMs: 7 * dayMs,
  autoAttemptGapMs: dayMs,
  tickMs: 60 * 60_000,
  firstTickMs: 60_000,
  requestTimeoutMs: 30_000,
  downloadTimeoutMs: 10 * 60_000
};

function authorization(credentials: Credentials): string {
  return `Basic ${Buffer.from(`${credentials.accountId}:${credentials.licenseKey}`, "utf8").toString("base64")}`;
}

function statusMessage(status: number): string {
  if (status === 401 || status === 403) return "MaxMind refused the account ID or license key. Check them on maxmind.com, under Manage license keys.";
  if (status === 429) return "MaxMind's daily download limit for this account was reached. SRTL tries again tomorrow.";
  if (status === 404) return "MaxMind has no GeoLite2 City download for this account.";
  return `MaxMind answered HTTP ${status}.`;
}

// Error text is SRTL's own: nothing from the response, the request or its headers is ever repeated.
function failureMessage(error: unknown): string {
  if (error instanceof AppError) return error.message;
  const fileCode = (error as NodeJS.ErrnoException)?.code;
  if (fileCode === "EACCES" || fileCode === "EPERM" || fileCode === "EROFS") return "SRTL cannot write to the location database folder (SRTL_GEOIP_DIR). Make sure SRTL's user owns it.";
  if (fileCode === "ENOSPC") return "The location database folder (SRTL_GEOIP_DIR) is full.";
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "MaxMind did not answer in time.";
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? `MaxMind could not be reached (${code}).` : "MaxMind could not be reached.";
}

async function request(credentials: Credentials, suffix: string, method: "GET" | "HEAD", timeoutMs: number): Promise<Response> {
  const response = await maxmindTransport.fetch(`${downloadUrl}?suffix=${encodeURIComponent(suffix)}`, {
    method,
    headers: { authorization: authorization(credentials), "user-agent": "SRTL-Manager" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AppError(statusMessage(response.status), 502);
  }
  return response;
}

// "GeoLite2-City_20261128.tar.gz" from Content-Disposition, else the Last-Modified date.
function remoteVersion(response: Response): string | null {
  const disposition = response.headers.get("content-disposition") ?? "";
  const named = /filename="?([A-Za-z0-9_.-]{1,100})"?/.exec(disposition)?.[1];
  if (named) return named;
  const modified = response.headers.get("last-modified");
  return modified && modified.length <= 64 ? modified : null;
}

async function streamToFile(response: Response, file: string, maxBytes: number): Promise<string> {
  if (!response.body) throw new AppError("MaxMind sent an empty download.", 502);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new AppError("MaxMind's download is far larger than a GeoLite2 City archive.", 502);
  const hash = createHash("sha256");
  const handle = await fsp.open(file, "wx", 0o600);
  let size = 0;
  try {
    for await (const chunk of Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>)) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > maxBytes) throw new AppError("MaxMind's download is far larger than a GeoLite2 City archive.", 502);
      hash.update(bytes);
      await handle.write(bytes);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (size === 0) throw new AppError("MaxMind sent an empty download.", 502);
  return hash.digest("hex");
}

function tarString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

function tarHeaderValid(header: Buffer): boolean {
  const stored = Number.parseInt(tarString(header.subarray(148, 156)).trim(), 8);
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index]!;
  return stored === sum;
}

// Pulls GeoLite2-City.mmdb out of the downloaded .tar.gz without unpacking anything else.
export async function extractDatabase(archive: string, target: string, maxBytes = maxDatabaseBytes): Promise<void> {
  const input = fs.createReadStream(archive).pipe(createGunzip());
  const handle = await fsp.open(target, "wx", 0o600);
  let pending: Buffer = Buffer.alloc(0);
  let skip = 0;
  let write = 0;
  let found = false;
  let finished = false;
  try {
    for await (const chunk of input) {
      pending = pending.length ? Buffer.concat([pending, chunk as Buffer]) : chunk as Buffer;
      while (!finished) {
        if (skip > 0) {
          const take = Math.min(skip, pending.length);
          if (take === 0) break;
          const keep = Math.min(write, take);
          if (keep > 0) await handle.write(pending.subarray(0, keep));
          write -= keep;
          skip -= take;
          pending = pending.subarray(take);
          continue;
        }
        if (pending.length < 512) break;
        const header = pending.subarray(0, 512);
        pending = pending.subarray(512);
        if (header.every((byte) => byte === 0)) {
          finished = true;
          break;
        }
        if (!tarHeaderValid(header)) throw new AppError("MaxMind's archive is damaged.", 502);
        const name = tarString(header.subarray(0, 100));
        const prefix = tarString(header.subarray(345, 500));
        const size = Number.parseInt(tarString(header.subarray(124, 136)).trim() || "0", 8);
        if (!Number.isSafeInteger(size) || size < 0) throw new AppError("MaxMind's archive is damaged.", 502);
        const type = header[156];
        const wanted = !found && (type === 0x30 || type === 0) && path.posix.basename(prefix ? `${prefix}/${name}` : name) === geoDatabaseFileName;
        if (wanted) {
          if (size > maxBytes) throw new AppError("The database in MaxMind's archive is far larger than expected.", 502);
          found = true;
          write = size;
        }
        skip = size + ((512 - (size % 512)) % 512);
      }
      if (finished) break;
    }
    if (!found || write > 0) throw new AppError("MaxMind's archive has no complete GeoLite2-City.mmdb.", 502);
    await handle.sync();
  } finally {
    await handle.close();
    input.destroy();
  }
}

export interface GeoDatabaseUpdaterOptions {
  db: Db;
  // SRTL_GEOIP_DIR, by default `geoip` in the data directory.
  directory: string;
  onChange: () => void;
  log: { info: (message: string) => void; warn: (message: string) => void };
  timing?: Partial<GeoDatabaseTiming>;
}

// Owns the database file, its download schedule and the saved MaxMind account.
export class GeoDatabaseUpdater {
  readonly database: GeoDatabase;
  readonly directory: string;
  private readonly timing: GeoDatabaseTiming;
  private running: Promise<NowPlayingGeoDatabaseDownloadResult> | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly options: GeoDatabaseUpdaterOptions) {
    this.directory = options.directory;
    this.database = new GeoDatabase(path.join(this.directory, geoDatabaseFileName));
    this.timing = { ...defaultGeoDatabaseTiming, ...options.timing };
  }

  // The database is used only while a MaxMind account is saved; without one, Now Playing works as before.
  async start(): Promise<void> {
    try {
      if (await loadStoredCredentials(this.options.db) && await this.database.load()) this.options.onChange();
    } catch (error) {
      this.options.log.warn(`The GeoLite2 City database in the data directory could not be read: ${failureMessage(error)} It is downloaded again.`);
      this.database.unload();
    }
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

  async status(): Promise<NowPlayingGeoDatabaseStatus> {
    const credentials = await loadStoredCredentials(this.options.db);
    const stored = await this.loadStatus();
    return {
      accountId: credentials?.accountId ?? null,
      hasLicenseKey: Boolean(credentials?.licenseKey),
      database: this.database.info(),
      lastSuccessAt: stored.lastSuccessAt ?? null,
      lastCheckedAt: stored.lastCheckedAt ?? null,
      lastAttemptAt: stored.lastAttemptAt ?? null,
      lastError: stored.lastError ?? null,
      downloading: this.running !== null
    };
  }

  async saveCredentials(input: NowPlayingGeoDatabaseCredentials): Promise<NowPlayingGeoDatabaseStatus> {
    const parsed = geoDatabaseCredentialsSchema.parse(input);
    const current = await loadStoredCredentials(this.options.db);
    let licenseKey: string;
    if (parsed.licenseKey) licenseKey = sealSecret(parsed.licenseKey, secretPurposes.maxmindLicenseKey);
    else if (current && current.accountId === parsed.accountId) licenseKey = current.licenseKey;
    else throw new AppError("Enter the license key for this account.", 400);
    await setSetting(this.options.db, maxmindCredentialsSetting, { accountId: parsed.accountId, licenseKey });
    // A changed account may see a different edition, and an earlier failure no longer applies.
    await this.saveStatus({ ...await this.loadStatus(), lastError: null, lastAutoAttemptAt: null, remoteVersion: null });
    if (!this.database.loaded) {
      try {
        if (await this.database.load()) this.options.onChange();
      } catch {
        this.database.unload();
      }
    }
    void this.tick();
    return this.status();
  }

  // Forgets the account and deletes the database: Now Playing goes back to plex.tv alone.
  async removeCredentials(): Promise<NowPlayingGeoDatabaseStatus> {
    await this.running?.catch(() => undefined);
    await this.options.db.delete(schema.appSettings).where(eq(schema.appSettings.key, maxmindCredentialsSetting));
    await this.options.db.delete(schema.appSettings).where(eq(schema.appSettings.key, geoDatabaseStatusSetting));
    this.database.unload();
    await fsp.rm(this.database.file, { force: true });
    this.options.onChange();
    return this.status();
  }

  // The Download now button. Joins a download that is already running.
  async downloadNow(): Promise<NowPlayingGeoDatabaseDownloadResult> {
    if (!await loadStoredCredentials(this.options.db)) throw new AppError("Save a MaxMind account ID and license key first.", 400);
    return this.update(false);
  }

  // Looks at the schedule: a missing database, or one not checked for a week, is fetched, at most once a day.
  async tick(now = Date.now()): Promise<void> {
    if (this.stopped || this.running) return;
    try {
      if (!await loadStoredCredentials(this.options.db)) return;
      const stored = await this.loadStatus();
      const lastAuto = Date.parse(stored.lastAutoAttemptAt ?? "");
      if (Number.isFinite(lastAuto) && now - lastAuto < this.timing.autoAttemptGapMs) return;
      const lastChecked = Math.max(Date.parse(stored.lastCheckedAt ?? "") || 0, Date.parse(stored.lastSuccessAt ?? "") || 0);
      if (this.database.loaded && now - lastChecked < this.timing.refreshMs) return;
      await this.update(true, now);
    } catch (error) {
      this.options.log.warn(`GeoLite2 City update check failed: ${failureMessage(error)}`);
    }
  }

  private update(automatic: boolean, now = Date.now()): Promise<NowPlayingGeoDatabaseDownloadResult> {
    if (!this.running) {
      this.running = this.run(automatic, now).finally(() => { this.running = null; });
    }
    return this.running;
  }

  private async credentials(): Promise<Credentials> {
    const stored = await loadStoredCredentials(this.options.db);
    if (!stored) throw new AppError("Save a MaxMind account ID and license key first.", 400);
    let licenseKey: string;
    try {
      licenseKey = openSecret(stored.licenseKey, secretPurposes.maxmindLicenseKey);
    } catch {
      throw new AppError("The saved MaxMind license key could not be decrypted. Enter it again.", 400);
    }
    return { accountId: stored.accountId, licenseKey };
  }

  private async run(automatic: boolean, now: number): Promise<NowPlayingGeoDatabaseDownloadResult> {
    const startedAt = new Date(now).toISOString();
    await this.saveStatus({ ...await this.loadStatus(), lastAttemptAt: startedAt, ...(automatic ? { lastAutoAttemptAt: startedAt } : {}) });
    const temporary: string[] = [];
    try {
      const credentials = await this.credentials();
      await fsp.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const head = await request(credentials, "tar.gz", "HEAD", this.timing.requestTimeoutMs);
      const version = remoteVersion(head);
      const stored = await this.loadStatus();
      if (this.database.loaded && version && version === stored.remoteVersion) {
        await this.saveStatus({ ...stored, lastCheckedAt: nowIso(), lastError: null });
        return { result: "current", status: await this.status() };
      }
      const checksumText = await (await request(credentials, "tar.gz.sha256", "GET", this.timing.requestTimeoutMs)).text();
      const checksum = /^([0-9a-f]{64})\b/i.exec(checksumText.trim())?.[1]?.toLowerCase();
      if (!checksum) throw new AppError("MaxMind's checksum file could not be read.", 502);
      const suffix = `${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      const archive = path.join(this.directory, `${geoDatabaseEdition}.tar.gz.${suffix}`);
      const extracted = path.join(this.directory, `${geoDatabaseFileName}.${suffix}`);
      temporary.push(archive, extracted);
      const download = await request(credentials, "tar.gz", "GET", this.timing.downloadTimeoutMs);
      const actual = await streamToFile(download, archive, maxArchiveBytes);
      if (actual !== checksum) throw new AppError("The downloaded archive does not match MaxMind's checksum.", 502);
      await extractDatabase(archive, extracted);
      // The folder may be a small temporary file system: the archive goes before the new database is checked.
      await fsp.rm(archive, { force: true });
      const reader = openGeoDatabase(await fsp.readFile(extracted));
      // rename() replaces the old file in one step, so a reader never sees half a database.
      await fsp.rename(extracted, this.database.file);
      this.database.install(reader);
      this.options.onChange();
      const finishedAt = nowIso();
      await this.saveStatus({ ...await this.loadStatus(), lastSuccessAt: finishedAt, lastCheckedAt: finishedAt, lastError: null, remoteVersion: version ?? remoteVersion(download) });
      this.options.log.info(`Updated the GeoLite2 City database (built ${reader.metadata.buildEpoch.toISOString().slice(0, 10)}).`);
      return { result: "updated", status: await this.status() };
    } catch (error) {
      const message = failureMessage(error);
      await this.saveStatus({ ...await this.loadStatus(), lastError: message });
      this.options.log.warn(`GeoLite2 City download failed; the current database stays in use. ${message}`);
      return { result: "failed", status: await this.status() };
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
