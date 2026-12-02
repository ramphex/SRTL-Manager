import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import { openDatabase, type DatabaseContext } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { maxmindCredentialsSetting } from "../src/server/db/secretMigration";
import { GeoLookup } from "../src/server/lib/nowPlaying/geo";
import { GeoDatabase, GeoDatabaseUpdater, cityRecordToGeo, extractDatabase, geoDatabaseFileName, maxmindTransport, openGeoDatabase } from "../src/server/lib/nowPlaying/geoDatabase";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import type { NowPlayingGeo, NowPlayingGeoDatabaseDownloadResult, NowPlayingGeoDatabaseStatus } from "../src/shared/nowPlaying";
import { readSetupToken } from "./authHelpers";
import { buildTarGz, cityFixture, fakeMaxmind, geoliteArchive } from "./geoFixtures";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

const licenseKey = "FixtureLicenseKey_0123456789abcdef";
const realTransport = maxmindTransport.fetch;

async function waitFor(read: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!read()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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

  async function loaded(): Promise<GeoDatabase> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-"));
    await fs.writeFile(path.join(directory, geoDatabaseFileName), cityFixture());
    const database = new GeoDatabase(path.join(directory, geoDatabaseFileName));
    expect(await database.load()).toBe(true);
    await fs.rm(directory, { recursive: true, force: true });
    return database;
  }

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
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-"));
    const file = path.join(directory, geoDatabaseFileName);
    await fs.writeFile(file, cityFixture("First City"));
    const database = new GeoDatabase(file);
    await database.load();
    const { geo } = setup(database);
    expect(geo.get("203.0.113.40")).toMatchObject({ city: "First City" });
    database.install(openGeoDatabase(cityFixture("Second City")));
    expect(geo.get("203.0.113.40")).toMatchObject({ city: "First City" });
    geo.clear();
    expect(geo.get("203.0.113.40")).toMatchObject({ city: "Second City" });
    await fs.rm(directory, { recursive: true, force: true });
  });
});

describe("GeoLite2 City archive", () => {
  it("extracts only the database from MaxMind's .tar.gz", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-"));
    try {
      const database = cityFixture();
      await fs.writeFile(path.join(directory, "archive.tar.gz"), geoliteArchive(database));
      await extractDatabase(path.join(directory, "archive.tar.gz"), path.join(directory, "out.mmdb"));
      expect(await fs.readFile(path.join(directory, "out.mmdb"))).toEqual(database);
      await fs.writeFile(path.join(directory, "empty.tar.gz"), buildTarGz([{ name: "GeoLite2-City_1/README.txt", content: Buffer.from("x") }]));
      await expect(extractDatabase(path.join(directory, "empty.tar.gz"), path.join(directory, "none.mmdb"))).rejects.toThrow(/no complete GeoLite2-City.mmdb/);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe("GeoLite2 City downloads", () => {
  let handle: TestDatabaseHandle;
  let database: DatabaseContext;
  let dataDir = "";
  let updater: GeoDatabaseUpdater;
  let changes = 0;
  let logs: string[] = [];

  beforeEach(async () => {
    handle = await createTestDatabase();
    database = await openDatabase({ databaseUrl: handle.databaseUrl, migrate: false });
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-geo-data-"));
    changes = 0;
    logs = [];
    updater = new GeoDatabaseUpdater({
      db: database.db, directory: path.join(dataDir, "geoip"), onChange: () => { changes += 1; },
      log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
      timing: { firstTickMs: 3_600_000, tickMs: 3_600_000 }
    });
  });

  afterEach(async () => {
    updater.stop();
    maxmindTransport.fetch = realTransport;
    await database.close();
    await handle.cleanup();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function saveAccount(fake: ReturnType<typeof fakeMaxmind>): Promise<void> {
    maxmindTransport.fetch = fake.fetch;
    await updater.saveCredentials({ accountId: "123456", licenseKey });
    // Saving starts the first download on its own.
    await waitFor(() => changes === 1);
    await waitFor(() => !updaterBusy());
  }

  function updaterBusy(): boolean {
    return (updater as unknown as { running: Promise<unknown> | null }).running !== null;
  }

  it("downloads, checks and installs the database, then skips an edition it already has", async () => {
    const fake = fakeMaxmind(geoliteArchive(cityFixture()));
    await saveAccount(fake);
    expect(updater.database.lookup("203.0.113.40")).toMatchObject({ city: "Example City" });
    expect(fake.requests.map((entry) => `${entry.method} ${entry.suffix}`)).toEqual(["HEAD tar.gz", "GET tar.gz.sha256", "GET tar.gz"]);
    expect(fake.requests[0]!.authorization).toBe(`Basic ${Buffer.from(`123456:${licenseKey}`).toString("base64")}`);
    const status = await updater.status();
    expect(status).toMatchObject({ accountId: "123456", hasLicenseKey: true, lastError: null, downloading: false, database: { type: "GeoLite2-City" } });
    expect(status.lastSuccessAt).not.toBeNull();
    expect((await fs.readdir(path.join(dataDir, "geoip")))).toEqual([geoDatabaseFileName]);
    const again = await updater.downloadNow();
    expect(again.result).toBe("current");
    expect(fake.requests).toHaveLength(4);
  });

  it("keeps the old file when a download fails, and says why without the key", async () => {
    const fake = fakeMaxmind(geoliteArchive(cityFixture("Old City")));
    await saveAccount(fake);
    const file = path.join(dataDir, "geoip", geoDatabaseFileName);
    const before = await fs.readFile(file);
    const attempts: Array<[string, () => void, RegExp]> = [
      ["checksum mismatch", () => { fake.edition = "20261205"; fake.archive = geoliteArchive(cityFixture("New City"), "20261205"); fake.checksum = "0".repeat(64); }, /does not match MaxMind's checksum/],
      ["damaged database", () => { fake.checksum = null; fake.archive = geoliteArchive(Buffer.from("garbage that is not an mmdb file"), "20261205"); }, /not a readable MaxMind database/],
      ["refused key", () => { fake.status = 401; }, /refused the account ID or license key/],
      ["rate limited", () => { fake.status = 429; }, /daily download limit/],
      ["unreachable", () => { fake.status = 200; maxmindTransport.fetch = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }; }, /could not be reached \(ENOTFOUND\)/]
    ];
    for (const [name, prepare, message] of attempts) {
      prepare();
      const result = await updater.downloadNow();
      expect(result.result, name).toBe("failed");
      expect(result.status.lastError, name).toMatch(message);
      expect(await fs.readFile(file), name).toEqual(before);
      expect(updater.database.lookup("203.0.113.40"), name).toMatchObject({ city: "Old City" });
      expect(await fs.readdir(path.join(dataDir, "geoip")), name).toEqual([geoDatabaseFileName]);
    }
    const everything = JSON.stringify(logs);
    expect(everything).not.toContain(licenseKey);
    expect(everything).not.toContain(Buffer.from(`123456:${licenseKey}`).toString("base64"));
  });

  it("checks weekly and never downloads on its own more than once a day", async () => {
    const fake = fakeMaxmind(geoliteArchive(cityFixture()));
    await saveAccount(fake);
    const start = Date.now();
    const count = () => fake.requests.length;
    const afterFirst = count();
    await updater.tick(start + 60 * 60_000);
    expect(count()).toBe(afterFirst);
    // A week on, the edition is checked; a failure is not retried the same day.
    fake.status = 503;
    await updater.tick(start + 8 * 24 * 60 * 60_000);
    expect(count()).toBe(afterFirst + 1);
    await updater.tick(start + 8 * 24 * 60 * 60_000 + 60 * 60_000);
    expect(count()).toBe(afterFirst + 1);
    fake.status = 200;
    await updater.tick(start + 9 * 24 * 60 * 60_000 + 60_000);
    expect(count()).toBe(afterFirst + 2);
    expect((await updater.status()).lastError).toBeNull();
  });

  it("is not used without an account, and removing the account deletes the database", async () => {
    await fs.mkdir(path.join(dataDir, "geoip"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "geoip", geoDatabaseFileName), cityFixture());
    await updater.start();
    expect(updater.database.loaded).toBe(false);
    const fake = fakeMaxmind(geoliteArchive(cityFixture()));
    maxmindTransport.fetch = fake.fetch;
    await updater.saveCredentials({ accountId: "123456", licenseKey });
    // The file is used at once; with no record of its edition, SRTL fetches the current one.
    expect(updater.database.loaded).toBe(true);
    await waitFor(() => fake.requests.length === 3);
    await waitFor(() => !updaterBusy());
    await expect(updater.saveCredentials({ accountId: "654321", licenseKey: "" })).rejects.toThrow(/Enter the license key/);
    const removed = await updater.removeCredentials();
    expect(removed).toMatchObject({ accountId: null, hasLicenseKey: false, database: null });
    expect(updater.database.loaded).toBe(false);
    await expect(fs.stat(path.join(dataDir, "geoip", geoDatabaseFileName))).rejects.toThrow();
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
    maxmindTransport.fetch = realTransport;
    await app.app.close();
    await handle.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("requires a signed-in admin", async () => {
    for (const [method, url] of [["GET", "/api/now-playing/geo-database"], ["PUT", "/api/now-playing/geo-database"], ["DELETE", "/api/now-playing/geo-database"], ["POST", "/api/now-playing/geo-database/download"]] as const) {
      expect((await app.app.inject({ method, url, payload: method === "GET" || method === "DELETE" ? undefined : {} })).statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it("seals the license key and never returns or logs it", async () => {
    const fake = fakeMaxmind(geoliteArchive(cityFixture()));
    fake.status = 401;
    maxmindTransport.fetch = fake.fetch;
    const call = (method: "GET" | "PUT" | "POST", url: string, payload?: Record<string, unknown>) => app.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
    expect((await call("PUT", "/api/now-playing/geo-database", { accountId: "123456", licenseKey: "short" })).statusCode).toBe(400);
    const saved = await call("PUT", "/api/now-playing/geo-database", { accountId: "123456", licenseKey });
    expect(saved.statusCode).toBe(200);
    const download = await call("POST", "/api/now-playing/geo-database/download");
    expect(download.statusCode).toBe(200);
    expect(download.json<NowPlayingGeoDatabaseDownloadResult>()).toMatchObject({ result: "failed", status: { hasLicenseKey: true, lastError: expect.stringMatching(/refused/) } });
    const status = await call("GET", "/api/now-playing/geo-database");
    expect(status.json<NowPlayingGeoDatabaseStatus>()).toMatchObject({ accountId: "123456", hasLicenseKey: true, database: null });
    const stored = (await app.database.db.select().from(schema.appSettings).where(eq(schema.appSettings.key, maxmindCredentialsSetting)))[0]!.value;
    expect(stored).toMatch(/"licenseKey":"enc:v1:/);
    const basic = Buffer.from(`123456:${licenseKey}`).toString("base64");
    for (const text of [saved.body, download.body, status.body, stored, logs]) {
      expect(text).not.toContain(licenseKey);
      expect(text).not.toContain(basic);
    }
    expect(fake.requests.length).toBeGreaterThan(0);
  });
});
