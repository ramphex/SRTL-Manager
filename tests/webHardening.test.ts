import fs from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp, type AppContext } from "../src/server/app";
import type { ActionAuditEntry } from "../src/server/lib/actionAudit";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import { searchesPerMinute } from "../src/server/lib/searchGuard";
import { maxSearchLength, maxSearchWords } from "../src/server/lib/textSearch";
import { RejectedWebhookLog } from "../src/server/securityEvents";
import { readSetupToken } from "./authHelpers";
import { makeBackupTestDir } from "./backupHelpers";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

const shellMarker = '<div id="root"></div>';

describe("web server hardening", () => {
  let root = "";
  let database: TestDatabaseHandle;
  let app: AppContext;
  let cookie = "";
  let logs = "";

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-hardening-"));
    for (const folder of ["links", "local", "remote", "web", "web/.private"]) await fs.mkdir(path.join(root, folder), { recursive: true });
    await fs.writeFile(path.join(root, "web", "index.html"), `<!doctype html><html><body>${shellMarker}</body></html>`);
    await fs.writeFile(path.join(root, "web", ".secret"), "planted");
    await fs.writeFile(path.join(root, "web", ".private", "notes.txt"), "planted");
    logs = "";
    const logStream = new Writable({ write(chunk, _encoding, callback) { logs += String(chunk); callback(); } });
    database = await createTestDatabase();
    app = await createApp(
      { rootDir: root, webRoot: path.join(root, "web"), databaseUrl: database.databaseUrl, autoMigrate: true, anonymousRequestsPerMinute: 100_000, paths: { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") } },
      { logStream }
    );
    await markOnboardingCompleteForExistingInstall(app.database.db);
    const setup = await app.app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupToken: readSetupToken(app), username: "fixture", password: "fixture-password-123", confirmPassword: "fixture-password-123" } });
    cookie = String(setup.headers["set-cookie"]).split(";")[0]!;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.app.close();
    await database.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers: Record<string, string> = {}) => app.app.inject({ method, url, headers: { cookie, ...headers }, payload });
  const trail = async () => (await call("GET", "/api/system/action-audit")).json<ActionAuditEntry[]>();

  describe("library search limits", () => {
    const search = (query: string, offset = 0) => call("GET", `/api/media-links/page?search=${encodeURIComponent(query)}&limit=10&offset=${offset}`);
    const addLink = (name: string) =>
      app.database.pool.query(
        "insert into media_links(section, item_name, relative_path, link_path, target_path, kind, target_exists, is_media, storage_policy, updated_at) values ('shows', $1, $2, $3, $4, 'remote', true, true, 'unassigned', '2026-01-01T00:00:00.000Z')",
        [name, `${name}/${name}.mkv`, `/links/${name}`, `/remote/${name}/${name}.mkv`]
      );

    it("refuses a search with too many words or characters", async () => {
      for (const query of ["x".repeat(maxSearchLength + 1), Array.from({ length: maxSearchWords + 1 }, (_, index) => `w${index}`).join(" ")]) {
        const response = await search(query);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: "search_too_long" });
      }
    });

    it("still finds a long title pasted in full, with a few typos", async () => {
      const title = "The Remarkable and Entirely Unexpected Journey of Nineteen Lighthouse Keepers Across the Frozen Northern Ocean or How They Learned to Stop Arguing and Enjoy the Endless Winter Together Part Two";
      await addLink(title);
      await addLink("Another Lighthouse");
      for (const query of [title, `${title} mkv`, title.replace("Remarkable", "Remarkabel").replace("Lighthouse", "Lighthuose").replace("Northern", "Nothern").replace("Winter", "Wniter")]) {
        const response = await search(query);
        expect(response.statusCode).toBe(200);
        expect(response.json<{ rows: Array<{ itemName: string }> }>().rows.map((row) => row.itemName)).toEqual([title]);
      }
    });

    it("stops looking once a title needs more misspelled words than anyone types", async () => {
      await addLink("alphabet mountain festival umbrella tomorrow");
      expect((await search("alphabat mountian festivel umbrela tomorrow")).json()).toMatchObject({ total: 1 });
      expect((await search("alphabat mountian festivel umbrela tomorow")).json()).toMatchObject({ total: 0 });
    });

    it("limits how many searches an account starts a minute, but not the pages it scrolls through", async () => {
      expect((await search("counted")).statusCode).toBe(200);
      for (let page = 1; page <= searchesPerMinute; page += 1) expect((await search("counted", page * 10)).statusCode).toBe(200);
      for (let attempt = 1; attempt < searchesPerMinute; attempt += 1) expect((await search(`other${attempt}`)).statusCode).toBe(200);
      const limited = await search("one more");
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toMatchObject({ code: "rate_limited" });
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      // Browsing without a search is not affected.
      expect((await call("GET", "/api/media-links/page?limit=10&offset=0")).statusCode).toBe(200);
    }, 30_000);

    it("cancels a search that takes too long and leaves the database free for everything else", async () => {
      const blocker = await app.database.pool.connect();
      try {
        await blocker.query("begin");
        await blocker.query("lock table media_links in access exclusive mode");
        const stuck = Array.from({ length: 12 }, (_, index) => search(`stuck${index}`));
        await vi.waitFor(async () => expect((await blocker.query("select count(*)::int as waiting from pg_locks where not granted")).rows[0]).toMatchObject({ waiting: 1 }));
        const startedAt = performance.now();
        expect((await call("GET", "/api/settings/paths")).statusCode).toBe(200);
        expect(performance.now() - startedAt).toBeLessThan(2_000);
        const first = await stuck[0]!;
        expect(first.statusCode).toBe(503);
        expect(first.json()).toMatchObject({ code: "search_timeout" });
        await blocker.query("rollback");
        await Promise.all(stuck);
      } finally {
        blocker.release();
      }
      expect((await search("afterwards")).statusCode).toBe(200);
    }, 30_000);
  });

  describe("searches whose client has gone", () => {
    it("drops one that is still waiting, and runs the newest next", async () => {
      await app.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = app.app.server.address() as AddressInfo;
      const open = (query: string) => {
        const request = http.get({ host: "127.0.0.1", port, path: `/api/media-links/page?search=${query}`, headers: { cookie } });
        const status = new Promise<number | undefined>((resolve) => {
          request.on("response", (response) => { response.resume(); resolve(response.statusCode); });
          request.on("error", () => resolve(undefined));
        });
        return { request, status };
      };
      const transactions = vi.spyOn(app.database.db, "transaction");
      const lines = () => logs.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { req?: { url: string } });
      const received = (query: string) => lines().find((line) => line.req?.url.endsWith(`search=${query}`));
      const blocker = await app.database.pool.connect();
      try {
        await blocker.query("begin");
        await blocker.query("lock table media_links in access exclusive mode");
        const first = open("first");
        await vi.waitFor(async () => expect((await blocker.query("select count(*)::int as waiting from pg_locks where not granted")).rows[0]).toMatchObject({ waiting: 1 }));
        const superseded = ["se", "sec", "seco"].map(open);
        for (const query of ["se", "sec", "seco"]) await vi.waitFor(() => expect(received(query)).toBeDefined());
        const newest = open("second");
        await vi.waitFor(() => expect(received("second")).toBeDefined());
        for (const { request } of superseded) request.destroy();
        // Only the first and the newest are still connected, and the first still holds the account's turn.
        await vi.waitFor(async () => expect(await new Promise((resolve) => app.app.server.getConnections((_error, count) => resolve(count)))).toBe(2));
        await blocker.query("rollback");
        expect(await first.status).toBe(200);
        expect(await newest.status).toBe(200);
        // The abandoned ones never got as far as the database.
        expect(transactions).toHaveBeenCalledTimes(2);
      } finally {
        blocker.release();
      }
      // Leaving is not a fault worth a warning.
      expect(logs.split("\n").filter((line) => /"level":[45]0/.test(line) && line.includes('"reqId"'))).toEqual([]);
    }, 15_000);
  });

  describe("ids", () => {
    const badIds = ["1.5", "1e23", "2147483648", "-1", "0", "abc"];

    it("refuses an id no database row can have on every route that takes a numeric one", async () => {
      const numeric = app.routes.filter((route) => route.method !== "HEAD" && route.method !== "OPTIONS" && /:(id|jobId|pairId)(\/|$)/.test(route.url) && !route.url.startsWith("/api/stacks"));
      const covered = numeric.map((route) => route.url);
      for (const url of ["/api/jobs/:id/terminate", "/api/accounts/:id", "/api/auth/sessions/:id", "/api/audits/:id", "/api/scans/:id", "/api/broken-links/jobs/:id"]) expect(covered).toContain(url);
      const failures: string[] = [];
      for (const route of numeric) {
        for (const id of badIds) {
          const url = route.url.replace(/:(id|jobId|pairId)/, id);
          const response = await call(route.method as "GET", url, route.method === "GET" ? undefined : {});
          if (response.statusCode !== 400) failures.push(`${route.method} ${url}: ${response.statusCode}`);
        }
      }
      expect(failures).toEqual([]);
      expect(logs).not.toMatch(/"level":50/);
    });

    it("refuses such ids in query strings and bodies too", async () => {
      const failures: string[] = [];
      for (const id of [1.5, 1e23, 2_147_483_648]) {
        const requests = [
          ["GET", `/api/jobs/1/events?afterId=${id}`],
          ["GET", `/api/settings/watch-sync/activity?pairId=${id}`],
          ["GET", `/api/auth/security-events?before=${id}`],
          ["POST", "/api/re-requests/preview", { storageFileIds: [id] }],
          ["POST", "/api/re-requests/retry", { ids: [id] }],
          ["POST", "/api/orphans/purge", { rootType: "remote", storageFileIds: [id], mode: "hold" }],
          ["POST", "/api/system/path-migration/apply", { migrationId: id, confirmSameStorage: true }]
        ] as const;
        for (const [method, url, body] of requests) {
          const response = await call(method, url, body);
          if (response.statusCode !== 400) failures.push(`${method} ${url} ${JSON.stringify(body)}: ${response.statusCode}`);
        }
      }
      expect(failures).toEqual([]);
    });
  });

  describe("requests the app has no route for", () => {
    it("answers an unmatched request before its body arrives", async () => {
      await app.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = app.app.server.address() as AddressInfo;
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/no-such-route", headers: { "content-type": "application/json", "content-length": 200_000 } }, (response) => {
          resolve(response.statusCode);
          request.destroy();
        });
        request.setTimeout(3_000, () => { request.destroy(); reject(new Error("no answer without the body")); });
        request.on("error", reject);
        // The rest of the body never comes.
        request.write("{");
      });
      expect(status).toBe(404);
      expect((await call("PUT", "/library", { any: "thing" })).json()).toEqual({ error: "Not found" });
    });

    it("never answers an unusual spelling of an API or docs path with the app shell", async () => {
      const spellings = [
        "/api%3f/settings/paths", "/api%3F", "/api%23/x", "/api.json", "/api./x", "/api:80/x", "/api%20/x", "/api%00/x", "/API%3f/x", "/%61pi%3f/x", "/%2561pi%253f/x", "/api/../x", "/api/..%2fx", "/x/..%2fapi%3fy", "//api%3f/x", "/api;v=1/x",
        "/documentation.json", "/documentation.yaml", "/documentation%3f/json", "/Documentation%2ejson", "/documentation/../x"
      ];
      const failures: string[] = [];
      await app.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = app.app.server.address() as AddressInfo;
      for (const spelling of spellings) {
        // Raw HTTP, so nothing tidies the path up first.
        const answer = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
          http.get({ host: "127.0.0.1", port, path: spelling, headers: { cookie } }, (response) => {
            let body = "";
            response.on("data", (chunk) => { body += String(chunk); });
            response.on("end", () => resolve({ status: response.statusCode, body }));
          }).on("error", reject);
        });
        if (answer.status !== 404 || answer.body.includes(shellMarker)) failures.push(`${spelling}: ${answer.status}`);
      }
      expect(failures).toEqual([]);
    });

    it("still answers the app's own pages with the shell", async () => {
      for (const url of ["/", "/library", "/library?search=api", "/jobs/12", "/settings/media-servers", "/setup", "/api-guide", "/documentation-notes", "/library/api", "/library/caf%C3%A9"]) {
        const response = await call("GET", url);
        expect(response.statusCode, url).toBe(200);
        expect(response.body, url).toContain(shellMarker);
      }
    });

    it("allows styles only from the app's own files", async () => {
      const policy = String((await call("GET", "/library")).headers["content-security-policy"]);
      expect(policy.split(";").find((directive) => directive.startsWith("style-src"))).toBe("style-src 'self'");
      expect(policy).not.toContain("unsafe");
    });

    it("does not serve dotfiles from the web root", async () => {
      for (const url of ["/.secret", "/.private/notes.txt", "/%2esecret"]) {
        const response = await call("GET", url);
        expect(response.statusCode, url).toBe(404);
        expect(response.body, url).not.toContain("planted");
        expect(response.json(), url).toMatchObject({ error: "Not found" });
      }
    });
  });

  describe("cross-site and malformed requests", () => {
    it("refuses a same-site write that names no origin, and nothing a browser on this address sends", async () => {
      const scan = { showContinueWatching: true };
      const refused = await call("PUT", "/api/settings/advanced", scan, { "sec-fetch-site": "same-site" });
      expect(refused.statusCode).toBe(403);
      for (const headers of [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, { "sec-fetch-site": "same-site", origin: "http://localhost" }, {}]) {
        expect((await call("PUT", "/api/settings/advanced", {}, { host: "localhost", ...(headers as Record<string, string>) })).statusCode, JSON.stringify(headers)).toBe(200);
      }
      expect((await call("GET", "/api/settings/advanced", undefined, { "sec-fetch-site": "same-site" })).statusCode).toBe(200);
    });

    it("answers a URL that cannot be decoded in the usual shape, without repeating it", async () => {
      const response = await call("GET", "/join/private-code%ZZ");
      expect(response.statusCode).toBe(400);
      expect(Object.keys(response.json<object>()).sort()).toEqual(["code", "error", "requestId"]);
      expect(response.headers["x-request-id"]).toBe(response.json<{ requestId: string }>().requestId);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.body).not.toContain("private-code");
      expect(logs).not.toContain("private-code");
    });

    it("logs the socket address beside the client address", async () => {
      await app.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = app.app.server.address() as AddressInfo;
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /api/health/live HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
        socket.on("data", () => undefined);
        socket.on("close", () => resolve());
        socket.on("error", reject);
      });
      const lines = logs.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { req?: Record<string, unknown> });
      expect(lines.find((line) => line.req?.url === "/api/health/live")?.req).toMatchObject({ remoteAddress: "127.0.0.1", socketAddress: "127.0.0.1" });
    });
  });

  describe("settings changes in the action audit", () => {
    const secrets = ["firstFixtureKey", "secondFixtureKey", "fixtureWebhookSecret0123456789abcdef", "192.168.1.20", "192.168.1.21", "127.0.0.1:"];
    const expectNoValues = async () => {
      const text = JSON.stringify((await trail()).map(({ ip: _ip, ...entry }) => entry));
      for (const value of secrets) expect(text).not.toContain(value);
    };

    it("records media server additions and changes by field name", async () => {
      const input = { name: "Living room", url: "http://192.168.1.20:8096", prefixMappings: [] };
      const created = await call("POST", "/api/media-servers", { kind: "jellyfin", token: "firstFixtureKey", ...input });
      const serverId = created.json<{ servers: Array<{ id: string }> }>().servers[0]!.id;
      expect((await trail())[0]).toMatchObject({ action: "media_server.add", actor: { username: "fixture" }, targets: { serverId, kind: "jellyfin" } });

      expect((await call("PUT", `/api/media-servers/${serverId}`, { ...input, url: "http://192.168.1.21:8096", token: "secondFixtureKey" })).statusCode).toBe(200);
      const [changed] = await trail();
      expect(changed).toMatchObject({ action: "media_server.update", summary: "Changed media server settings: url, token", targets: { serverId, fields: ["url", "token"] } });

      // Saving the same settings again records nothing.
      await call("PUT", `/api/media-servers/${serverId}`, { ...input, url: "http://192.168.1.21:8096" });
      expect((await trail())[0]!.id).toBe(changed!.id);
      await expectNoValues();
    });

    it.each(["radarr", "sonarr"] as const)("records %s instance additions and changes by field name", async (service) => {
      // An empty Radarr or Sonarr: a version, and no tags, folders or titles.
      const upstream = http.createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(request.url?.includes("/system/status") ? JSON.stringify({ appName: service === "radarr" ? "Radarr" : "Sonarr", version: "6.0.0" }) : "[]");
      });
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => { upstream.close(); });
      const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      const created = await call("POST", `/api/settings/${service}/instances`, { name: "Main" });
      const { id, revision } = created.json<{ settings: { id: string; revision: number } }>().settings;
      expect((await trail())[0]).toMatchObject({ action: `${service}_instance.add`, targets: { instanceId: id } });

      const saved = await call("PUT", `/api/settings/${service}/instances/${id}`, { revision, baseUrl, apiKey: "firstFixtureKey", webhookSecret: "fixtureWebhookSecret0123456789abcdef", enabled: false, localTag: "", remoteTag: "", mappings: [] });
      expect(saved.statusCode).toBe(200);
      expect((await trail())[0]).toMatchObject({ action: `${service}_instance.update`, targets: { instanceId: id, fields: expect.arrayContaining(["baseUrl", "apiKey", "webhookSecret"]) } });

      await call("POST", `/api/settings/${service}/instances/${id}/rename`, { name: "Second" });
      expect((await trail())[0]).toMatchObject({ action: `${service}_instance.update`, targets: { instanceId: id, fields: ["name"] } });
      await expectNoValues();
    });

    it("records settings pages, watch sync and backups by field name", async () => {
      const scan = (await call("GET", "/api/settings/scan")).json<Record<string, unknown>>();
      expect((await call("PUT", "/api/settings/scan", { ...scan, scanLocal: !scan.scanLocal })).statusCode).toBe(200);
      expect((await trail())[0]).toMatchObject({ action: "settings.update", targets: { page: "scan", fields: ["scanLocal"] } });

      const { settings } = (await call("GET", "/api/settings/watch-sync")).json<{ settings: Record<string, unknown> }>();
      expect((await call("PUT", "/api/settings/watch-sync", { ...settings, intervalMinutes: 77 })).statusCode).toBe(200);
      expect((await trail())[0]).toMatchObject({ action: "watch_sync.settings_change", targets: { fields: ["intervalMinutes"] } });
      expect((await call("POST", "/api/settings/watch-sync/pause", { paused: !settings.paused })).statusCode).toBe(200);
      expect((await trail())[0]).toMatchObject({ action: "watch_sync.settings_change", targets: { fields: ["paused"] } });

      // Not under the temp folder, which a backup location may not be in.
      const backupFolder = await makeBackupTestDir();
      onTestFinished(() => fs.rm(backupFolder, { recursive: true, force: true }));
      const location = path.join(backupFolder, "nightly-copies");
      expect((await call("PUT", "/api/backups/settings", { enabled: true, time: "03:30", keep: 7, location })).statusCode).toBe(200);
      expect((await trail())[0]).toMatchObject({ action: "backup.settings_change", targets: { fields: ["location"] } });
      expect(JSON.stringify(await trail())).not.toContain("nightly-copies");
    });
  });

  describe("refused webhooks", () => {
    const events = async () => (await call("GET", "/api/auth/security-events?limit=50")).json<{ events: Array<{ event: string; details: Record<string, unknown> }> }>().events.filter((entry) => entry.event === "webhook_rejected");

    it("records a webhook with a wrong secret, without the secret, once per client", async () => {
      const created = await call("POST", "/api/settings/sonarr/instances", { name: "Main" });
      const instanceId = created.json<{ settings: { id: string } }>().settings.id;
      const send = (url: string, remoteAddress: string) => app.app.inject({ method: "POST", url, remoteAddress, headers: { "x-srtl-webhook-secret": "wrongFixtureSecret" }, payload: { eventType: "Test" } });
      for (let attempt = 0; attempt < 5; attempt += 1) expect((await send(`/api/integrations/sonarr/${instanceId}/webhook`, "192.0.2.10")).statusCode).toBe(401);
      const recorded = await events();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.details).toMatchObject({ service: "sonarr", instanceId });
      expect(JSON.stringify(recorded)).not.toContain("wrongFixtureSecret");

      await send(`/api/integrations/sonarr/${instanceId}/webhook`, "192.0.2.11");
      await send("/api/integrations/radarr/not!an!id/webhook", "192.0.2.10");
      expect(await events()).toHaveLength(3);
      expect(JSON.stringify(await events())).not.toContain("not!an!id");
    });

    it("records the same client again after a while", async () => {
      let now = 1_000_000;
      const log = new RejectedWebhookLog(app.database.db, () => now);
      const request = { ip: "192.0.2.20", headers: {}, socket: { remoteAddress: "192.0.2.20" } } as never;
      await log.record(request, "radarr", null);
      now += 9 * 60_000;
      await log.record(request, "radarr", null);
      expect(await events()).toHaveLength(1);
      now += 60_000;
      await log.record(request, "radarr", null);
      expect(await events()).toHaveLength(2);
    });
  });
});
