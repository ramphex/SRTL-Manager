import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, trustProxySetting } from "../src/server/config";

let tmpDir: string;

describe("config", () => {
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-config-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("loads runtime paths from the root .env when process env does not override them", async () => {
    const dataDir = path.join(tmpDir, "app-data");
    await fs.writeFile(path.join(tmpDir, ".env"), [`SRTL_DATA_DIR="${dataDir}"`, "SRTL_DATABASE_URL=postgres://test:test@db:5432/test", "SRTL_PORT=3009", "SRTL_WEB_PORT=5178", "SRTL_HOST=0.0.0.0", "SYMLINK_DIR=/mnt/links", "SRTL_LOCATION_1_PATH=/mnt/local", "SRTL_LOCATION_2_PATH=/mnt/remote"].join("\n"));

    const config = loadConfig({ rootDir: tmpDir });

    expect(config.dataDir).toBe(dataDir);
    expect(config.databaseUrl).toBe("postgres://test:test@db:5432/test");
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(3009);
    expect(config.sessionCookieName).toBe("srtl_session_5178");
    expect(config.jobHistoryRetentionDays).toBe(90);
    expect(config.paths).toEqual({ symlinkDir: "/mnt/links", localDir: "/mnt/local", remoteDir: "/mnt/remote" });
  });

  it("limits requests without a session to 600 a minute unless configured otherwise", async () => {
    const database = "SRTL_DATABASE_URL=postgres://test:test@db:5432/test";
    await fs.writeFile(path.join(tmpDir, ".env"), database);
    expect(loadConfig({ rootDir: tmpDir }).anonymousRequestsPerMinute).toBe(600);

    await fs.writeFile(path.join(tmpDir, ".env"), [database, "SRTL_ANONYMOUS_REQUESTS_PER_MINUTE=1200"].join("\n"));
    expect(loadConfig({ rootDir: tmpDir }).anonymousRequestsPerMinute).toBe(1200);

    for (const value of ["0", "-1", "1.5", "unlimited", "1000001"]) {
      await fs.writeFile(path.join(tmpDir, ".env"), [database, `SRTL_ANONYMOUS_REQUESTS_PER_MINUTE=${value}`].join("\n"));
      expect(() => loadConfig({ rootDir: tmpDir })).toThrow("SRTL_ANONYMOUS_REQUESTS_PER_MINUTE");
    }
  });

  it("loads an arbitrary worker count and its bounded concurrency safeguards", async () => {
    await fs.writeFile(
      path.join(tmpDir, ".env"),
      [
        "SRTL_WORKER_COUNT=128",
        "SRTL_MAX_RUNNING_JOBS=64",
        "SRTL_MAX_RUNNING_SCANS=2",
        "SRTL_MAX_RUNNING_AUDITS=3",
        "SRTL_MAX_RUNNING_COPIES=60",
        "SRTL_COPY_FILE_CONCURRENCY=8",
        "SRTL_MAX_ACTIVE_COPY_FILES=32"
      ].join("\n")
    );

    const config = loadConfig({ rootDir: tmpDir });

    expect(config.jobConcurrency).toEqual({
      workerCount: 128,
      maxRunningJobs: 64,
      maxRunningScans: 2,
      maxRunningAudits: 3,
      maxRunningCopies: 60,
      copyFileConcurrency: 8,
      maxActiveCopyFiles: 32
    });
  });

  it("uses the serial worker default from the checked-in example environment", async () => {
    const example = await fs.readFile(new URL("../.env.example", import.meta.url), "utf8");
    const workerCountSetting = example
      .split(/\r?\n/)
      .find((line) => line.startsWith("SRTL_WORKER_COUNT="));

    expect(workerCountSetting).toBe("SRTL_WORKER_COUNT=1");
    await fs.writeFile(path.join(tmpDir, ".env"), `${workerCountSetting}\n`);

    expect(loadConfig({ rootDir: tmpDir }).jobConcurrency).toEqual({
      workerCount: 1,
      maxRunningJobs: 1,
      maxRunningScans: 1,
      maxRunningAudits: 1,
      maxRunningCopies: 1,
      copyFileConcurrency: 1,
      maxActiveCopyFiles: 1
    });
  });

  it("derives safe limits from the worker count while keeping each copy job serial by default", async () => {
    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_WORKER_COUNT=4\n");

    expect(loadConfig({ rootDir: tmpDir }).jobConcurrency).toEqual({
      workerCount: 4,
      maxRunningJobs: 4,
      maxRunningScans: 4,
      maxRunningAudits: 4,
      maxRunningCopies: 4,
      copyFileConcurrency: 1,
      maxActiveCopyFiles: 4
    });
  });

  it("allows a job type to be paused with a zero per-type limit", async () => {
    await fs.writeFile(path.join(tmpDir, ".env"), ["SRTL_WORKER_COUNT=3", "SRTL_MAX_RUNNING_SCANS=0"].join("\n"));

    expect(loadConfig({ rootDir: tmpDir }).jobConcurrency.maxRunningScans).toBe(0);
  });

  it("allows one job slot to transfer several files under an explicit process-wide ceiling", async () => {
    await fs.writeFile(
      path.join(tmpDir, ".env"),
      ["SRTL_WORKER_COUNT=1", "SRTL_COPY_FILE_CONCURRENCY=4", "SRTL_MAX_ACTIVE_COPY_FILES=4"].join("\n")
    );

    expect(loadConfig({ rootDir: tmpDir }).jobConcurrency).toMatchObject({
      workerCount: 1,
      copyFileConcurrency: 4,
      maxActiveCopyFiles: 4
    });
  });

  it("rejects malformed and contradictory worker concurrency settings", async () => {
    const invalidSettings = [
      ["SRTL_WORKER_COUNT=0", "SRTL_WORKER_COUNT must be a positive safe integer"],
      ["SRTL_WORKER_COUNT=2.5", "SRTL_WORKER_COUNT must be a positive safe integer"],
      ["SRTL_WORKER_COUNT=9007199254740992", "SRTL_WORKER_COUNT must be a positive safe integer"],
      [["SRTL_WORKER_COUNT=2", "SRTL_MAX_RUNNING_JOBS=3"].join("\n"), "SRTL_MAX_RUNNING_JOBS must not exceed SRTL_WORKER_COUNT"],
      [["SRTL_WORKER_COUNT=4", "SRTL_MAX_RUNNING_JOBS=2", "SRTL_MAX_RUNNING_COPIES=3"].join("\n"), "SRTL_MAX_RUNNING_COPIES must not exceed SRTL_MAX_RUNNING_JOBS"],
      [["SRTL_COPY_FILE_CONCURRENCY=3", "SRTL_MAX_ACTIVE_COPY_FILES=2"].join("\n"), "SRTL_COPY_FILE_CONCURRENCY must not exceed SRTL_MAX_ACTIVE_COPY_FILES"],
      ["SRTL_JOB_HISTORY_RETENTION_DAYS=-1", "SRTL_JOB_HISTORY_RETENTION_DAYS must be a non-negative safe integer"]
    ] as const;

    for (const [contents, message] of invalidSettings) {
      await fs.writeFile(path.join(tmpDir, ".env"), contents);
      expect(() => loadConfig({ rootDir: tmpDir })).toThrow(message);
    }
  });

  it("constructs the database URL from a single password setting", async () => {
    await fs.writeFile(
      path.join(tmpDir, ".env"),
      ["SRTL_POSTGRES_HOST=postgres", "SRTL_POSTGRES_PORT=5432", "SRTL_POSTGRES_DB=srtl_manager", "SRTL_POSTGRES_USER=srtl", "SRTL_POSTGRES_PASSWORD=p@ss/word"].join("\n")
    );

    const databaseUrl = new URL(loadConfig({ rootDir: tmpDir }).databaseUrl);

    expect(databaseUrl.hostname).toBe("postgres");
    expect(databaseUrl.port).toBe("5432");
    expect(databaseUrl.pathname).toBe("/srtl_manager");
    expect(databaseUrl.username).toBe("srtl");
    expect(decodeURIComponent(databaseUrl.password)).toBe("p@ss/word");
  });

  it("rejects the published database password placeholder in production", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousPassword = process.env.SRTL_POSTGRES_PASSWORD;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.SRTL_POSTGRES_PASSWORD;
      await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_POSTGRES_PASSWORD=replace-with-your-password\n");

      expect(() => loadConfig({ rootDir: tmpDir })).toThrow("still uses the .env.example placeholder");
    } finally {
      if (previousNodeEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousPassword == null) delete process.env.SRTL_POSTGRES_PASSWORD;
      else process.env.SRTL_POSTGRES_PASSWORD = previousPassword;
    }
  });

  it("rejects invalid ports, database URLs, and cross-origin configuration", async () => {
    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_PORT=70000\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("Invalid port setting");

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_WEB_PORT=70000\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("Invalid port setting");

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_DATABASE_URL=https://db.invalid/example\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("must use postgres://");

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_POSTGRES_PORT=70000\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("Invalid port setting");

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_ALLOWED_ORIGINS=https://example.invalid/path\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("Invalid allowed origin");
  });

  it("trusts forwarding headers only from listed proxy addresses", async () => {
    expect(trustProxySetting(undefined)).toBe(false);
    expect(trustProxySetting("")).toBe(false);
    expect(trustProxySetting("false")).toBe(false);
    expect(trustProxySetting("192.168.1.10")).toEqual(["192.168.1.10"]);
    expect(trustProxySetting("192.168.1.10, 172.18.0.0/16 loopback")).toEqual(["192.168.1.10", "172.18.0.0/16", "loopback"]);
    expect(trustProxySetting("fd00::/8,::1")).toEqual(["fd00::/8", "::1"]);

    for (const value of ["true", "TRUE", "1", "yes", "on", "*"]) {
      expect(() => trustProxySetting(value)).toThrow("SRTL_TRUST_PROXY no longer accepts true");
    }
    for (const value of ["0.0.0.0/0", "::/0", "192.168.1.0/33", "192.168.1.300", "proxy.example.com", "192.168.1.0/24/1", "2"]) {
      expect(() => trustProxySetting(value), value).toThrow("Invalid SRTL_TRUST_PROXY entry");
    }

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_TRUST_PROXY=192.168.1.10/32\n");
    expect(loadConfig({ rootDir: tmpDir }).trustProxy).toEqual(["192.168.1.10/32"]);
    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_TRUST_PROXY=true\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("SRTL_TRUST_PROXY no longer accepts true");
  });

  it("derives secure cookies and a trusted origin from an https public origin", async () => {
    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_PUBLIC_ORIGIN=https://srtl.example.com/\n");
    const config = loadConfig({ rootDir: tmpDir });
    expect(config.publicOrigin).toBe("https://srtl.example.com");
    expect(config.sessionCookieSecure).toBe(true);
    expect(config.allowedOrigins).toEqual([]);

    await fs.writeFile(path.join(tmpDir, ".env"), ["SRTL_PUBLIC_ORIGIN=https://srtl.example.com", "SRTL_COOKIE_SECURE=false"].join("\n"));
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("SRTL_COOKIE_SECURE=false conflicts with an https SRTL_PUBLIC_ORIGIN");

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_PUBLIC_ORIGIN=http://192.168.1.20:5179\n");
    expect(loadConfig({ rootDir: tmpDir }).sessionCookieSecure).toBe(false);

    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_PUBLIC_ORIGIN=https://srtl.example.com/admin\n");
    expect(() => loadConfig({ rootDir: tmpDir })).toThrow("Invalid SRTL_PUBLIC_ORIGIN");

    await fs.writeFile(path.join(tmpDir, ".env"), "");
    expect(loadConfig({ rootDir: tmpDir })).toMatchObject({ publicOrigin: null, sessionCookieSecure: false });
  });

  it("keeps API documentation off unless it is enabled explicitly", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "development";
      await fs.writeFile(path.join(tmpDir, ".env"), "");
      expect(loadConfig({ rootDir: tmpDir }).apiDocsEnabled).toBe(false);
      await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_API_DOCS=true\n");
      expect(loadConfig({ rootDir: tmpDir }).apiDocsEnabled).toBe(true);
    } finally {
      if (previousNodeEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it("documents every security setting in the checked-in example environment", async () => {
    const example = await fs.readFile(new URL("../.env.example", import.meta.url), "utf8");
    for (const key of ["SRTL_PUBLIC_ORIGIN", "SRTL_TRUST_PROXY", "SRTL_ALLOWED_ORIGINS", "SRTL_COOKIE_SECURE", "SRTL_SESSION_IDLE_HOURS", "SRTL_SESSION_MAX_AGE_DAYS", "SRTL_SETUP_TOKEN", "SRTL_SECRET_KEY", "SRTL_SECRET_KEY_FILE", "SRTL_OUTBOUND_ALLOW_CIDRS", "SRTL_DISCARD_UNREADABLE_CREDENTIALS", "SRTL_ANONYMOUS_REQUESTS_PER_MINUTE"]) {
      expect(example, key).toContain(key);
    }
    expect(example).not.toMatch(/^SRTL_TRUST_PROXY=true/m);
    await fs.writeFile(path.join(tmpDir, ".env"), example.replace(/^SRTL_POSTGRES_PASSWORD=$/m, "SRTL_POSTGRES_PASSWORD=example"));
    expect(() => loadConfig({ rootDir: tmpDir })).not.toThrow();
  });

  it("loads session lifetimes and an optional fixed setup token", async () => {
    await fs.writeFile(path.join(tmpDir, ".env"), "SRTL_DATABASE_URL=postgres://test:test@db:5432/test\n");
    const defaults = loadConfig({ rootDir: tmpDir });
    expect(defaults).toMatchObject({ sessionIdleTimeoutHours: 168, sessionMaxAgeDays: 30, setupToken: null });

    await fs.writeFile(
      path.join(tmpDir, ".env"),
      ["SRTL_DATABASE_URL=postgres://test:test@db:5432/test", "SRTL_SESSION_IDLE_HOURS=48", "SRTL_SESSION_MAX_AGE_DAYS=30", "SRTL_SETUP_TOKEN=example-setup-token-0123456789"].join("\n")
    );
    expect(loadConfig({ rootDir: tmpDir })).toMatchObject({ sessionIdleTimeoutHours: 48, sessionMaxAgeDays: 30, setupToken: "example-setup-token-0123456789" });

    for (const line of ["SRTL_SESSION_IDLE_HOURS=0", "SRTL_SESSION_IDLE_HOURS=1.5", "SRTL_SESSION_MAX_AGE_DAYS=366", "SRTL_SETUP_TOKEN=short", "SRTL_SETUP_TOKEN=has spaces in the middle of it"]) {
      await fs.writeFile(path.join(tmpDir, ".env"), ["SRTL_DATABASE_URL=postgres://test:test@db:5432/test", line].join("\n"));
      expect(() => loadConfig({ rootDir: tmpDir }), line).toThrow();
    }
  });
});
