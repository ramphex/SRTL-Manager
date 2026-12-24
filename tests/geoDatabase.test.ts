import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import { openDatabase, setSetting, type DatabaseContext } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { GeoLookup } from "../src/server/lib/nowPlaying/geo";
import { GeoDatabase, GeoDatabaseUpdater, cityRecordToGeo, geoDatabaseAsset, geoDatabaseInfoAsset, geoDatabaseTransport, openGeoDatabase, parseCopyInfo, unpackGeoDatabase } from "../src/server/lib/nowPlaying/geoDatabase";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import type { NowPlayingGeo, NowPlayingGeoDatabaseCheckResult, NowPlayingGeoDatabaseStatus } from "../src/shared/nowPlaying";
import { readSetupToken } from "./authHelpers";
import { cityCopy, cityFixture, daysAgo, fakeRelease, packCopy, writeCopy, type PackedCopy } from "./geoFixtures";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

const realTransport = geoDatabaseTransport.fetch;
const dayMs = 24 * 60 * 60_000;
const run = promisify(execFile);
const quickRetries = { env: { ...process.env, SRTL_GEOLITE2_RETRY_DELAY_MS: "10" } };
const script = path.resolve("scripts/geolite2.mjs");

async function waitFor(read: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!read()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function installed(copy: PackedCopy, now?: () => number): Promise<GeoDatabase> {
  const database = new GeoDatabase(now);
  database.install(await unpackGeoDatabase(copy.compressed, parseCopyInfo(JSON.stringify(copy.info))!), "bundled", parseCopyInfo(JSON.stringify(copy.info))!);
  return database;
}

describe("GeoLite2 City database reading", () => {
  it("maps city, first subdivision, country and ISO code", () => {
    const reader = openGeoDatabase(cityFixture());
    expect(cityRecordToGeo(reader.get("203.0.113.40"))).toEqual({ city: "Example City", region: "Texas", country: "United States", code: "US" });
    expect(cityRecordToGeo(reader.get("198.51.100.7"))).toEqual({ city: null, region: null, country: "United States", code: "US" });
    expect(cityRecordToGeo(reader.get("2001:db8::5"))).toEqual({ city: "Example Town", region: null, country: "Netherlands", code: "NL" });
    expect(reader.get("192.0.2.1")).toBeNull();
  });

  it("refuses a damaged file or a database that is not a City database", () => {
    expect(() => openGeoDatabase(Buffer.from("not a database"))).toThrow(/not a readable MaxMind database/);
    expect(() => openGeoDatabase(cityFixture("Example City", "GeoLite2-ASN"))).toThrow(/not a City database/);
  });

  it("unpacks a compressed copy only when its checksum and build date match", async () => {
    const copy = cityCopy("Packed City", 2);
    const info = parseCopyInfo(JSON.stringify(copy.info))!;
    const reader = await unpackGeoDatabase(copy.compressed, info);
    expect(cityRecordToGeo(reader.get("203.0.113.9"))).toMatchObject({ city: "Packed City" });
    await expect(unpackGeoDatabase(copy.compressed, { ...info, sha256: "0".repeat(64) })).rejects.toThrow(/does not match its sha256/);
    await expect(unpackGeoDatabase(copy.compressed, { ...info, buildEpoch: info.buildEpoch - 1 })).rejects.toThrow(/different build/);
    const garbage = packCopy(Buffer.from("garbage that is not an mmdb file"), info.buildEpoch);
    await expect(unpackGeoDatabase(garbage.compressed, parseCopyInfo(JSON.stringify(garbage.info))!)).rejects.toThrow(/not a readable MaxMind database/);
    expect(parseCopyInfo("{\"edition\":\"GeoLite2-ASN\"}")).toBeNull();
    expect(parseCopyInfo("not json")).toBeNull();
  });
});

describe("location lookups with a local database", () => {
  function setup(database: GeoDatabase | null) {
    const plexCalls: string[] = [];
    let plexAnswer: NowPlayingGeo | null = { city: "Ashburn", region: "Virginia", country: "United States", code: "US" };
    let resolved = 0;
    const geo = new GeoLookup({
      token: () => "token", clientIdentifier: () => "client-1", enabled: () => true, onResolved: () => { resolved += 1; },
      database: () => database,
      fetch: async (ip) => { plexCalls.push(ip); return plexAnswer; }
    });
    return { geo, plexCalls, resolved: () => resolved, setPlex: (value: NowPlayingGeo | null) => { plexAnswer = value; } };
  }

  const loaded = () => installed(cityCopy("Example City", 1));

  it("answers from the database at once and never asks plex.tv when it has a city", async () => {
    const { geo, plexCalls } = setup(await loaded());
    expect(geo.get("203.0.113.40")).toEqual({ city: "Example City", region: "Texas", country: "United States", code: "US" });
    expect(geo.get("[2001:db8::9]:32400")).toMatchObject({ city: "Example Town", code: "NL" });
    expect(plexCalls).toEqual([]);
  });

  it("asks plex.tv only for a missing city, and keeps the database's country", async () => {
    const lookup = setup(await loaded());
    // The database knows the country only; plex.tv's city in the same country fills the gap.
    expect(lookup.geo.get("198.51.100.7")).toEqual({ city: null, region: null, country: "United States", code: "US" });
    await waitFor(() => lookup.resolved() === 1);
    expect(lookup.plexCalls).toEqual(["198.51.100.7"]);
    expect(lookup.geo.get("198.51.100.7")).toEqual({ city: "Ashburn", region: "Virginia", country: "United States", code: "US" });
    // A plex.tv answer in another country is not mixed in.
    lookup.setPlex({ city: "Elsewhere", region: null, country: "Germany", code: "DE" });
    expect(lookup.geo.get("198.51.100.8")).toMatchObject({ city: null, code: "US" });
    await waitFor(() => lookup.resolved() === 2);
    expect(lookup.geo.get("198.51.100.8")).toEqual({ city: null, region: null, country: "United States", code: "US" });
  });

  it("falls back to plex.tv without a database, and for addresses the database does not have", async () => {
    const none = setup(null);
    expect(none.geo.get("203.0.113.40")).toBeNull();
    await waitFor(() => none.resolved() === 1);
    expect(none.geo.get("203.0.113.40")).toMatchObject({ city: "Ashburn" });
    const partial = setup(await loaded());
    expect(partial.geo.get("192.0.2.10")).toBeNull();
    await waitFor(() => partial.resolved() === 1);
    expect(partial.plexCalls).toEqual(["192.0.2.10"]);
    expect(partial.geo.get("192.0.2.10")).toMatchObject({ city: "Ashburn" });
  });

  it("never looks up private addresses, in the database or at plex.tv", async () => {
    const database = await loaded();
    let databaseCalls = 0;
    const counting = { lookup: (ip: string) => { databaseCalls += 1; return database.lookup(ip); } } as GeoDatabase;
    const { geo, plexCalls } = setup(counting);
    for (const address of ["192.168.1.20", "10.1.2.3", "172.16.0.9", "127.0.0.1", "100.64.0.1", "::1", "fe80::1", "fd12:3456::1", "::ffff:192.168.1.5"]) {
      expect(geo.get(address), address).toBeNull();
    }
    expect(databaseCalls).toBe(0);
    expect(plexCalls).toEqual([]);
  });

  it("forgets earlier answers when the database changes", async () => {
    const database = await installed(cityCopy("First City", 1));
    const { geo } = setup(database);
    expect(geo.get("203.0.113.40")).toMatchObject({ city: "First City" });
    const second = cityCopy("Second City", 0.5);
    database.install(await unpackGeoDatabase(second.compressed, parseCopyInfo(JSON.stringify(second.info))!), "updated", parseCopyInfo(JSON.stringify(second.info))!);
    expect(geo.get("203.0.113.40")).toMatchObject({ city: "First City" });
    geo.clear();
    expect(geo.get("203.0.113.40")).toMatchObject({ city: "Second City" });
  });

  it("stops answering once the copy is more than 35 days old", async () => {
    let now = Date.now();
    const database = await installed(cityCopy("Old City", 34, now), () => now);
    expect(database.lookup("203.0.113.40")).toMatchObject({ city: "Old City" });
    now += 1.5 * dayMs;
    expect(database.usable()).toBe(false);
    expect(database.lookup("203.0.113.40")).toBeNull();
  });
});

describe("GeoLite2 City copies and updates", () => {
  let handle: TestDatabaseHandle;
  let database: DatabaseContext;
  let dataDir = "";
  let updatedDir = "";
  let bundledDir = "";
  let changes = 0;
  let logs: string[] = [];
  let clock = Date.now();
  let lookupsOn = true;
  let updaters: GeoDatabaseUpdater[] = [];

  function updater(): GeoDatabaseUpdater {
    const created = new GeoDatabaseUpdater({
      db: database.db, directory: updatedDir, bundledDirectory: bundledDir, onChange: () => { changes += 1; },
      log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
      enabled: async () => lookupsOn,
      timing: { firstTickMs: 3_600_000, tickMs: 3_600_000 },
      now: () => clock
    });
    updaters.push(created);
    return created;
  }

  beforeEach(async () => {
    handle = await createTestDatabase();
    database = await openDatabase({ databaseUrl: handle.databaseUrl, migrate: false });
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-data-"));
    updatedDir = path.join(dataDir, "geoip");
    bundledDir = path.join(dataDir, "app", "geolite2");
    changes = 0;
    logs = [];
    clock = Date.now();
    lookupsOn = true;
    updaters = [];
  });

  afterEach(async () => {
    for (const created of updaters) created.stop();
    geoDatabaseTransport.fetch = realTransport;
    await database.close();
    await handle.cleanup();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const files = async (directory: string) => (await fs.readdir(directory).catch(() => [] as string[])).sort();

  it("loads the bundled copy at start, with no network request", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 3, clock));
    const fake = fakeRelease(null);
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    expect(geo.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Bundled City" });
    expect((await geo.status()).database).toMatchObject({ source: "bundled", edition: new Date(daysAgo(3, clock) * 1000).toISOString().slice(0, 10) });
    expect(fake.requests).toEqual([]);
    expect(changes).toBe(1);
  });

  it("uses whichever copy has the newest build, and deletes an updated copy the bundled one superseded", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 3, clock));
    await writeCopy(updatedDir, cityCopy("Updated City", 1, clock));
    const first = updater();
    await first.start();
    expect(first.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Updated City" });
    expect((await first.status()).database?.source).toBe("updated");
    // A newer image brings a newer bundled copy: the older download is removed.
    await writeCopy(bundledDir, cityCopy("Newer Bundled City", 0.5, clock));
    const second = updater();
    await second.start();
    expect(second.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Newer Bundled City" });
    expect(await files(updatedDir)).toEqual([]);
  });

  it("falls back to the other copy when one is damaged", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 3, clock));
    const updated = cityCopy("Updated City", 1, clock);
    await writeCopy(updatedDir, { ...updated, compressed: Buffer.from("damaged") });
    const geo = updater();
    await geo.start();
    expect(geo.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Bundled City" });
    expect(logs.join("\n")).toMatch(/updated GeoLite2 City database could not be read: The location database does not match its sha256/);
    expect(await files(updatedDir)).toEqual([]);
  });

  it("never uses a copy built more than 35 days ago, and says so", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 40, clock));
    await writeCopy(updatedDir, cityCopy("Updated City", 36, clock));
    const geo = updater();
    await geo.start();
    expect(geo.active()).toBeNull();
    const status = await geo.status();
    expect(status.database).toBeNull();
    expect(status.expired).toMatchObject({ source: "updated" });
    expect(status.maxAgeDays).toBe(35);
    // The expired download is deleted; the bundled copy is part of the image and only left unused.
    expect(await files(updatedDir)).toEqual([]);
    expect(logs.join("\n")).toMatch(/more than 35 days old and is no longer used/);
  });

  it("uses a young download over an expired bundled copy without warning", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 40, clock));
    await writeCopy(updatedDir, cityCopy("Updated City", 3, clock));
    const geo = updater();
    await geo.start();
    expect(geo.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Updated City" });
    expect((await geo.status()).expired).toBeNull();
    expect(logs.join("\n")).not.toMatch(/no longer used/);
  });

  it("retires the copy in use when it passes 35 days while SRTL runs", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 30, clock));
    const fake = fakeRelease(null);
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    expect(geo.active()).not.toBeNull();
    clock += 6 * dayMs;
    await geo.tick(clock);
    expect(geo.active()).toBeNull();
    expect(geo.database.loaded).toBe(false);
    expect((await geo.status()).expired).toMatchObject({ source: "bundled" });
    expect(changes).toBe(2);
    // The check that followed found no release and changed nothing.
    expect((await geo.status()).lastError).toMatch(/no GeoLite2 City database yet/);
  });

  it("downloads a newer edition, checks it and keeps it, then finds the next check current", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 9, clock));
    const fake = fakeRelease(cityCopy("Released City", 2, clock));
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    const result = await geo.checkNow();
    expect(result.result).toBe("updated");
    expect(fake.requests).toEqual([geoDatabaseInfoAsset, `${geoDatabaseAsset}.sha256`, geoDatabaseAsset]);
    expect(geo.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Released City" });
    expect(result.status).toMatchObject({ database: { source: "updated" }, lastError: null, checking: false });
    expect(result.status.lastUpdatedAt).not.toBeNull();
    expect(await files(updatedDir)).toEqual([geoDatabaseInfoAsset, geoDatabaseAsset]);
    // A restart picks the download over the older bundled copy.
    const restarted = updater();
    await restarted.start();
    expect((await restarted.status()).database?.source).toBe("updated");
    const again = await geo.checkNow();
    expect(again.result).toBe("current");
    expect(fake.requests).toHaveLength(4);
  });

  it("keeps the copy in use when a check fails, and says why", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 9, clock));
    const fake = fakeRelease(cityCopy("Released City", 2, clock));
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    const attempts: Array<[string, () => void, RegExp]> = [
      ["missing release", () => { fake.copy = null; }, /SRTL's GitHub release has no GeoLite2 City database yet/],
      ["checksum file disagrees", () => { fake.copy = cityCopy("Released City", 2, clock); fake.checksum = `${"0".repeat(64)}  GeoLite2-City.mmdb.br\n`; }, /being replaced/],
      ["download does not match", () => { fake.checksum = null; fake.body = Buffer.from("tampered"); }, /does not match its sha256/],
      ["server error", () => { fake.body = null; fake.status = 503; }, /GitHub answered HTTP 503/],
      ["unreachable", () => { geoDatabaseTransport.fetch = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }; }, /GitHub could not be reached \(ENOTFOUND\)/]
    ];
    for (const [name, prepare, message] of attempts) {
      prepare();
      const result = await geo.checkNow();
      expect(result.result, name).toBe("failed");
      expect(result.status.lastError, name).toMatch(message);
      expect(result.status.database, name).toMatchObject({ source: "bundled" });
      expect(geo.active()?.lookup("203.0.113.40"), name).toMatchObject({ city: "Bundled City" });
      expect(await files(updatedDir), name).toEqual([]);
    }
  });

  it("does not download a release that is itself past 35 days", async () => {
    const fake = fakeRelease(cityCopy("Ancient City", 50, clock));
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    const result = await geo.checkNow();
    expect(result.result).toBe("failed");
    expect(result.status.lastError).toMatch(/more than 35 days ago, so SRTL does not use it/);
    expect(fake.requests).toEqual([geoDatabaseInfoAsset]);
    expect(geo.active()).toBeNull();
  });

  it("checks weekly, sooner for an old copy, never twice in twelve hours, and not while lookups are off", async () => {
    await writeCopy(bundledDir, cityCopy("Bundled City", 2, clock));
    const fake = fakeRelease(cityCopy("Bundled City", 2, clock));
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    // A two-day-old copy with no check on record: the first tick checks.
    await geo.tick(clock);
    expect(fake.requests).toHaveLength(1);
    // Within the week, nothing more.
    await geo.tick(clock + 3 * dayMs);
    expect(fake.requests).toHaveLength(1);
    // A week after the check (the copy is now nine days old): checked, and a failure is not retried within twelve hours.
    fake.status = 503;
    clock += 7 * dayMs;
    await geo.tick(clock);
    expect(fake.requests).toHaveLength(2);
    await geo.tick(clock + 6 * 60 * 60_000);
    expect(fake.requests).toHaveLength(2);
    // The copy is over a week old, so the next tick after the gap tries again.
    fake.status = 200;
    await geo.tick(clock + 13 * 60 * 60_000);
    expect(fake.requests).toHaveLength(3);
    // Lookups off: no automatic checks at all.
    lookupsOn = false;
    await geo.tick(clock + 3 * dayMs);
    expect(fake.requests).toHaveLength(3);
  });

  it("checks soon after start when there is no copy at all", async () => {
    const fake = fakeRelease(cityCopy("Released City", 1, clock));
    geoDatabaseTransport.fetch = fake.fetch;
    const geo = updater();
    await geo.start();
    expect(geo.active()).toBeNull();
    await geo.tick(clock);
    expect(geo.active()?.lookup("203.0.113.40")).toMatchObject({ city: "Released City" });
  });

  it("removes a MaxMind account and database left by an earlier development build", async () => {
    await setSetting(database.db, "maxmindCredentials", { accountId: "123456", licenseKey: "enc:v1:fixture" });
    await fs.mkdir(updatedDir, { recursive: true });
    await fs.writeFile(path.join(updatedDir, "GeoLite2-City.mmdb"), cityFixture());
    const geo = updater();
    await geo.start();
    expect(await database.db.select().from(schema.appSettings).where(eq(schema.appSettings.key, "maxmindCredentials"))).toEqual([]);
    expect(await files(updatedDir)).toEqual([]);
  });
});

describe("GeoLite2 City publishing script", () => {
  let directory = "";
  let server: http.Server | null = null;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-script-"));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function serve(folder: string | null): Promise<string> {
    server = http.createServer((request, response) => {
      const name = path.basename(request.url ?? "");
      if (!folder) { response.writeHead(404).end("Not Found"); return; }
      fs.readFile(path.join(folder, name)).then((body) => response.writeHead(200).end(body), () => response.writeHead(404).end("Not Found"));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/geolite2`;
  }

  it("packs a database that SRTL loads, and the image build fetches and checks it", async () => {
    const epoch = daysAgo(2);
    await fs.writeFile(path.join(directory, "GeoLite2-City.mmdb"), cityFixture("Script City", "GeoLite2-City", epoch));
    const assets = path.join(directory, "assets");
    const packed = await run(process.execPath, [script, "pack", path.join(directory, "GeoLite2-City.mmdb"), assets, "20261128"]);
    expect(packed.stdout).toMatch(/Packed GeoLite2-City 2026-11-28/);
    const info = JSON.parse(await fs.readFile(path.join(assets, "GeoLite2-City.json"), "utf8")) as { date: string; buildEpoch: number; sha256: string };
    expect(info).toMatchObject({ date: "2026-11-28", buildEpoch: epoch });
    expect(await fs.readFile(path.join(assets, "GeoLite2-City.mmdb.br.sha256"), "utf8")).toBe(`${info.sha256}  GeoLite2-City.mmdb.br\n`);

    const bundled = path.join(directory, "bundled");
    const fetched = await run(process.execPath, [script, "fetch", await serve(assets), bundled]);
    expect(fetched.stdout).toMatch(/Bundled GeoLite2-City 2026-11-28/);
    const reader = await unpackGeoDatabase(await fs.readFile(path.join(bundled, geoDatabaseAsset)), parseCopyInfo(await fs.readFile(path.join(bundled, geoDatabaseInfoAsset), "utf8"))!);
    expect(cityRecordToGeo(reader.get("203.0.113.1"))).toMatchObject({ city: "Script City" });
  });

  it("builds the image without a database when the release does not exist yet", async () => {
    const bundled = path.join(directory, "bundled");
    const fetched = await run(process.execPath, [script, "fetch", await serve(null), bundled], quickRetries);
    expect(fetched.stdout).toMatch(/No GeoLite2 City database is published yet/);
    expect(await fs.readdir(bundled)).toEqual([]);
  });

  it("fails the image build when the database does not match its checksum", async () => {
    const assets = path.join(directory, "assets");
    const copy = cityCopy("Script City", 2);
    await writeCopy(assets, copy);
    await fs.writeFile(path.join(assets, "GeoLite2-City.mmdb.br.sha256"), `${"0".repeat(64)}  GeoLite2-City.mmdb.br\n`);
    const url = await serve(assets);
    const failed = run(process.execPath, [script, "fetch", url, path.join(directory, "bundled")], quickRetries);
    await expect(failed).rejects.toMatchObject({ stderr: expect.stringMatching(/does not match its sha256/) });
    // A description without its database is an upload in progress, not a missing release: the build fails.
    await fs.rm(path.join(assets, "GeoLite2-City.mmdb.br"));
    await fs.writeFile(path.join(assets, "GeoLite2-City.mmdb.br.sha256"), copy.checksum);
    await expect(run(process.execPath, [script, "fetch", url, path.join(directory, "bundled")], quickRetries)).rejects.toMatchObject({ stderr: expect.stringMatching(/GeoLite2-City.mmdb.br does not exist/) });
    await expect(run(process.execPath, [script, "pack", path.join(directory, "missing.mmdb"), assets, "2026"])).rejects.toThrow(/YYYYMMDD/);
  });
});

describe("GeoLite2 City routes", () => {
  let root = "";
  let handle: TestDatabaseHandle;
  let app: AppContext;
  let cookie = "";
  let logs = "";

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-routes-"));
    for (const folder of ["links", "local", "remote"]) await fs.mkdir(path.join(root, folder), { recursive: true });
    logs = "";
    const logStream = new Writable({ write(chunk, _encoding, callback) { logs += String(chunk); callback(); } });
    handle = await createTestDatabase();
    app = await createApp({ rootDir: root, databaseUrl: handle.databaseUrl, autoMigrate: true, paths: { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") } }, { logStream });
    await markOnboardingCompleteForExistingInstall(app.database.db);
    const setup = await app.app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupToken: readSetupToken(app), username: "fixture", password: "fixture-password-123", confirmPassword: "fixture-password-123" } });
    cookie = String(setup.headers["set-cookie"]).split(";")[0]!;
  });

  afterEach(async () => {
    geoDatabaseTransport.fetch = realTransport;
    await app.app.close();
    await handle.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("requires a signed-in admin", async () => {
    for (const [method, url] of [["GET", "/api/now-playing/geo-database"], ["POST", "/api/now-playing/geo-database/check"]] as const) {
      expect((await app.app.inject({ method, url })).statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it("reports the database and checks the release, with no MaxMind account routes left", async () => {
    const fake = fakeRelease(null);
    geoDatabaseTransport.fetch = fake.fetch;
    const call = (method: "GET" | "PUT" | "POST" | "DELETE", url: string) => app.app.inject({ method, url, headers: { cookie } });
    const status = await call("GET", "/api/now-playing/geo-database");
    expect(status.statusCode).toBe(200);
    expect(status.json<NowPlayingGeoDatabaseStatus>()).toMatchObject({ database: null, expired: null, maxAgeDays: 35 });
    const check = await call("POST", "/api/now-playing/geo-database/check");
    expect(check.statusCode).toBe(200);
    expect(check.json<NowPlayingGeoDatabaseCheckResult>()).toMatchObject({ result: "failed", status: { lastError: expect.stringMatching(/no GeoLite2 City database yet/) } });
    expect(fake.requests).toEqual([geoDatabaseInfoAsset]);
    fake.copy = cityCopy("Route City", 1);
    const updated = await call("POST", "/api/now-playing/geo-database/check");
    expect(updated.json<NowPlayingGeoDatabaseCheckResult>()).toMatchObject({ result: "updated", status: { database: { source: "updated" }, lastError: null } });
    for (const [method, url] of [["PUT", "/api/now-playing/geo-database"], ["DELETE", "/api/now-playing/geo-database"], ["POST", "/api/now-playing/geo-database/download"]] as const) {
      expect((await call(method, url)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect(logs).toMatch(/Updated the GeoLite2 City database/);
  });
});
