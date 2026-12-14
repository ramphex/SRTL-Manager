import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, redactJoinCode, type AppContext } from "../src/server/app";
import * as schema from "../src/server/db/schema";
import { JobRunner, JobWorker } from "../src/server/jobs/jobRunner";
import { hashMatches, isCodeShaped, newInviteCode, secretHash } from "../src/server/lib/invitations/codes";
import { joinedUsersDueForRemoval, removalRetryMs, startInviteExpiryIfDue } from "../src/server/lib/invitations/invitations";
import { addMediaServer, testMediaServer } from "../src/server/lib/mediaServers";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import { plexEndpoints } from "../src/server/lib/plexClient";
import { watchSyncHttpTiming } from "../src/server/lib/watchSyncHttp";
import { FailureThrottle } from "../src/server/loginThrottle";
import { isReservedPath } from "../src/server/routeAccess";
import { inviteStatus, parseGetStarted, type InvitationsState, type InviteRecord } from "../src/shared/invitations";
import { readSetupToken } from "./authHelpers";
import { InviteFakes } from "./inviteFakes";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

const password = "fixture-password-123";
const joinOrigin = "https://join.example.com";
const quietLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

interface Harness {
  root: string;
  database: TestDatabaseHandle;
  app: AppContext;
  cookie: string;
  fakes: InviteFakes;
  jellyfinId: string;
  plexId: string;
}

let h: Harness | null = null;

async function setup(options: { enabled?: boolean; throttle?: FailureThrottle } = {}): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-invites-"));
  for (const folder of ["links", "local", "remote"]) await fs.mkdir(path.join(root, folder), { recursive: true });
  const database = await createTestDatabase();
  const fakes = new InviteFakes();
  await fakes.start();
  plexEndpoints.plexTv = `${fakes.base}/plextv`;
  plexEndpoints.plexClients = `${fakes.base}/plexclients`;
  plexEndpoints.plexApp = "https://app.plex.invalid";
  watchSyncHttpTiming.backoffMs = 1;
  const app = await createApp({
    rootDir: root,
    databaseUrl: database.databaseUrl,
    autoMigrate: true,
    anonymousRequestsPerMinute: 100_000,
    paths: { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") },
    invites: { enabled: options.enabled ?? true, joinOrigin }
  }, { joinCodeThrottle: options.throttle ?? new FailureThrottle({ freeAttempts: 1_000, baseLockMs: 60_000, maxLockMs: 60_000, resetAfterMs: 60_000 }) });
  app.app.log.level = "silent";
  await markOnboardingCompleteForExistingInstall(app.database.db);
  const created = await app.app.inject({ method: "POST", url: "/api/auth/setup", payload: { setupToken: readSetupToken(app), username: "fixture", password, confirmPassword: password } });
  const cookie = String(created.headers["set-cookie"]).split(";")[0]!;
  const db = app.database.db;
  const jellyfinId = (await addMediaServer(db, "jellyfin", { name: "Test Jellyfin", url: `${fakes.base}/jf`, token: fakes.jellyfinKey, prefixMappings: [] })).id;
  const plexId = (await addMediaServer(db, "plex", { name: "Test Plex", url: `${fakes.base}/pms`, token: fakes.ownerToken, prefixMappings: [] })).id;
  await testMediaServer(db, plexId);
  h = { root, database, app, cookie, fakes, jellyfinId, plexId };
  return h;
}

afterEach(async () => {
  if (!h) return;
  await h.app.app.close();
  await h.fakes.stop();
  await h.database.cleanup();
  await fs.rm(h.root, { recursive: true, force: true });
  h = null;
});

function admin(harness: Harness, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) {
  return harness.app.app.inject({ method, url, headers: { cookie: harness.cookie }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

function pub(harness: Harness, url: string, payload: unknown, headers: Record<string, string> = {}) {
  return harness.app.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}

async function invite(harness: Harness, overrides: Record<string, unknown> = {}): Promise<InviteRecord> {
  const response = await admin(harness, "POST", "/api/invites", {
    validDays: 7,
    maxUses: 5,
    accountDays: null,
    grants: [{ serverId: harness.jellyfinId, libraryIds: ["lib-movies", "lib-shows"] }],
    ...overrides
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ invite: InviteRecord }>().invite;
}

async function plexSignIn(harness: Harness, code: string): Promise<string> {
  const started = await pub(harness, "/api/join/plex", { code });
  expect(started.statusCode, started.body).toBe(200);
  const { ticket, authUrl } = started.json<{ ticket: string; authUrl: string }>();
  expect(authUrl).toContain("app.plex.invalid");
  expect((await pub(harness, "/api/join/plex/check", { code, ticket })).json()).toEqual({ status: "waiting" });
  expect((await pub(harness, "/api/join/plex/check", { code, ticket })).json()).toEqual({ status: "authorized", username: "alex_03" });
  return ticket;
}

function joinJellyfin(harness: Harness, code: string, username = "casey_11", extra: Record<string, unknown> = {}) {
  return pub(harness, "/api/join", { code, jellyfin: { username, password: "a-long-password" }, ...extra });
}

async function adminState(harness: Harness): Promise<InvitationsState> {
  return (await admin(harness, "GET", "/api/invites")).json<InvitationsState>();
}

describe("invite codes", () => {
  it("are 128 random bits in a fixed shape, compared by hash", () => {
    const codes = new Set(Array.from({ length: 200 }, () => newInviteCode()));
    expect(codes.size).toBe(200);
    for (const code of codes) expect(isCodeShaped(code)).toBe(true);
    const code = newInviteCode();
    expect(hashMatches(code, secretHash(code))).toBe(true);
    expect(hashMatches(`${code.slice(0, -1)}${code.endsWith("A") ? "B" : "A"}`, secretHash(code))).toBe(false);
    expect(hashMatches(code, "short")).toBe(false);
    for (const bad of ["", "abc", `${code}x`, "../../../etc/passwd", "a".repeat(21) + "!", 42, null]) expect(isCodeShaped(bad)).toBe(false);
  });

  it("report expiry, use limits and revocation", () => {
    const base = { revokedAt: null, expiresAt: null, maxUses: null, uses: 0 };
    expect(inviteStatus(base)).toBe("active");
    expect(inviteStatus({ ...base, expiresAt: new Date(Date.now() - 1000).toISOString() })).toBe("expired");
    expect(inviteStatus({ ...base, maxUses: 2, uses: 2 })).toBe("used_up");
    expect(inviteStatus({ ...base, revokedAt: new Date().toISOString(), maxUses: 2, uses: 2 })).toBe("revoked");
  });

  it("keep codes out of request logs", () => {
    expect(redactJoinCode("/join/AbCdEfGhIjKlMnOpQrStUv")).toBe("/join/[code]");
    expect(redactJoinCode("/join/AbCdEfGhIjKlMnOpQrStUv?x=1")).toBe("/join/[code]?x=1");
    expect(redactJoinCode("/api/join")).toBe("/api/join");
  });

  it("never give unknown /join paths the admin app", () => {
    expect(isReservedPath("/join")).toBe(true);
    expect(isReservedPath("/join/abc/extra")).toBe(true);
    expect(isReservedPath("/JOIN/../join/x")).toBe(true);
  });
});

describe("Get started text", () => {
  it("turns headings, paragraphs, lists and http links into blocks and nothing else", () => {
    const blocks = parseGetStarted("# Welcome\nWatch on [the web](https://media.example.com/web).\n\n- Install the app\n- Sign in\n\n<script>alert(1)</script> [bad](javascript:alert(1))");
    expect(blocks).toEqual([
      { kind: "heading", content: [{ kind: "text", text: "Welcome" }] },
      { kind: "paragraph", content: [{ kind: "text", text: "Watch on " }, { kind: "link", text: "the web", href: "https://media.example.com/web" }, { kind: "text", text: "." }] },
      { kind: "list", items: [[{ kind: "text", text: "Install the app" }], [{ kind: "text", text: "Sign in" }]] },
      { kind: "paragraph", content: [{ kind: "text", text: "<script>alert(1)</script> [bad](javascript:alert(1))" }] }
    ]);
    expect(parseGetStarted("")).toEqual([]);
  });
});

describe("invitations switched off", () => {
  it("have no routes and no menu entry", async () => {
    const harness = await setup({ enabled: false });
    expect((await admin(harness, "GET", "/api/invites")).statusCode).toBe(404);
    expect((await pub(harness, "/api/join/invite", { code: newInviteCode() })).statusCode).toBe(404);
    expect((await admin(harness, "GET", "/api/auth/me")).json().features).toBeUndefined();
  });
});

describe("invite admin routes", () => {
  it("need a signed-in account", async () => {
    const harness = await setup();
    expect((await harness.app.app.inject({ method: "GET", url: "/api/invites" })).statusCode).toBe(401);
    expect((await harness.app.app.inject({ method: "POST", url: "/api/invites", payload: {} })).statusCode).toBe(401);
    expect((await admin(harness, "GET", "/api/auth/me")).json().features).toEqual({ invites: true });
  });

  it("list the servers and libraries an invite can share", async () => {
    const harness = await setup();
    const state = await adminState(harness);
    expect(state.servers.map((server) => [server.kind, server.ready])).toEqual([["jellyfin", true], ["plex", true]]);
    expect(state.joinOrigin).toBe(joinOrigin);
    const jellyfin = await admin(harness, "GET", `/api/invites/servers/${harness.jellyfinId}/libraries`);
    expect(jellyfin.json().libraries.map((library: { id: string }) => library.id)).toEqual(["lib-movies", "lib-shows", "lib-kids"]);
    const plex = await admin(harness, "GET", `/api/invites/servers/${harness.plexId}/libraries`);
    expect(plex.json().libraries.map((library: { id: string; name: string }) => `${library.id}:${library.name}`)).toEqual(["1:Movies", "2:TV Shows", "5:Music"]);
  });

  it("refuse invites with no server, unknown libraries, or two servers of one kind", async () => {
    const harness = await setup();
    const create = (grants: unknown) => admin(harness, "POST", "/api/invites", { validDays: 7, maxUses: 1, accountDays: null, grants });
    expect((await create([])).statusCode).toBe(400);
    expect((await create([{ serverId: harness.jellyfinId, libraryIds: [] }])).statusCode).toBe(400);
    expect((await create([{ serverId: harness.jellyfinId, libraryIds: ["lib-gone"] }])).json().error).toMatch(/no longer on Test Jellyfin/);
    expect((await create([{ serverId: harness.jellyfinId, libraryIds: ["lib-movies"] }, { serverId: harness.jellyfinId, libraryIds: ["lib-shows"] }])).json().error).toMatch(/at most one server of each kind/);
    expect((await admin(harness, "POST", "/api/invites", { validDays: 0, maxUses: 1, accountDays: null, grants: [{ serverId: harness.jellyfinId, libraryIds: ["lib-movies"] }] })).statusCode).toBe(400);
    expect((await adminState(harness)).invites).toEqual([]);
  });

  it("create an invite whose link can be copied again, and store only a hash and a sealed copy of the code", async () => {
    const harness = await setup();
    const created = await invite(harness, { label: "Family", accountDays: 30 });
    expect(isCodeShaped(created.code)).toBe(true);
    expect(created).toMatchObject({ label: "Family", status: "active", uses: 0, maxUses: 5, accountDays: 30, createdBy: "fixture" });
    expect(created.grants).toEqual([{ serverId: harness.jellyfinId, serverName: "Test Jellyfin", kind: "jellyfin", libraries: [{ id: "lib-movies", name: "Movies" }, { id: "lib-shows", name: "Shows" }] }]);
    const [row] = await harness.app.database.db.select().from(schema.invites);
    expect(row!.codeHash).toBe(secretHash(created.code));
    expect(row!.code).not.toContain(created.code);
    expect((await adminState(harness)).invites[0]!.code).toBe(created.code);
  });
});

describe("join page API", () => {
  it("answers a good code with only the kinds of server to join", async () => {
    const harness = await setup();
    const created = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }, { serverId: harness.jellyfinId, libraryIds: ["lib-movies"] }] });
    const response = await pub(harness, "/api/join/invite", { code: created.code });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ servers: ["jellyfin", "plex"] });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.body).not.toContain("Test");
  });

  it("gives the same answer for a wrong, malformed, expired, used up or revoked code", async () => {
    const harness = await setup();
    const db = harness.app.database.db;
    const expired = await invite(harness);
    await db.update(schema.invites).set({ expiresAt: new Date(Date.now() - 1000).toISOString() }).where(eq(schema.invites.id, expired.id));
    const usedUp = await invite(harness, { maxUses: 1 });
    await db.update(schema.invites).set({ uses: 1 }).where(eq(schema.invites.id, usedUp.id));
    const revoked = await invite(harness);
    expect((await admin(harness, "POST", `/api/invites/${revoked.id}/revoke`, {})).statusCode).toBe(200);
    const answers = new Set<string>();
    for (const code of [newInviteCode(), "not-a-code", expired.code, usedUp.code, revoked.code]) {
      const response = await pub(harness, "/api/join/invite", { code });
      expect(response.statusCode).toBe(404);
      answers.add(JSON.stringify({ ...response.json(), requestId: undefined }));
    }
    expect([...answers]).toEqual([JSON.stringify({ error: "This invite link is not valid.", code: "invite_invalid" })]);
    const statuses = Object.fromEntries((await adminState(harness)).invites.map((entry) => [entry.id, entry.status]));
    expect(statuses).toEqual({ [expired.id]: "expired", [usedUp.id]: "used_up", [revoked.id]: "revoked" });
  });

  it("makes a client wait after too many wrong codes, while other clients keep going", async () => {
    const harness = await setup({ throttle: new FailureThrottle({ freeAttempts: 3, baseLockMs: 60_000, maxLockMs: 60_000, resetAfterMs: 60_000 }) });
    const created = await invite(harness);
    for (let attempt = 0; attempt < 3; attempt += 1) expect((await pub(harness, "/api/join/invite", { code: newInviteCode() })).statusCode).toBe(404);
    const locked = await pub(harness, "/api/join/invite", { code: created.code });
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    const other = await harness.app.app.inject({ method: "POST", url: "/api/join/invite", payload: { code: created.code }, remoteAddress: "192.0.2.10" });
    expect(other.statusCode).toBe(200);
  });

  it("rate limits joining per client", async () => {
    const harness = await setup();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) statuses.push((await pub(harness, "/api/join", { code: newInviteCode() })).statusCode);
    expect(statuses.slice(0, 10).every((status) => status === 404)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("accepts the join origin for the join API only", async () => {
    const harness = await setup();
    const created = await invite(harness);
    expect((await pub(harness, "/api/join/invite", { code: created.code }, { origin: joinOrigin })).statusCode).toBe(200);
    expect((await pub(harness, "/api/join/invite", { code: created.code }, { origin: "https://elsewhere.example.com" })).statusCode).toBe(403);
    const adminCall = await harness.app.app.inject({ method: "POST", url: `/api/invites/${created.id}/revoke`, headers: { cookie: harness.cookie, origin: joinOrigin }, payload: {} });
    expect(adminCall.statusCode).toBe(403);
  });
});

describe("joining Jellyfin", () => {
  it("creates an account limited to the invited libraries and counts the use", async () => {
    const harness = await setup();
    const created = await invite(harness, { accountDays: 30 });
    const response = await joinJellyfin(harness, created.code);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ accounts: [{ kind: "jellyfin", username: "casey_11", pending: false }], getStarted: "" });
    const user = harness.fakes.jellyfinUser("casey_11")!;
    expect(user.password).toBe("a-long-password");
    expect(user.policy).toMatchObject({ EnableAllFolders: false, EnabledFolders: ["lib-movies", "lib-shows"], IsAdministrator: false, IsDisabled: false, AuthenticationProviderId: "Default" });
    const state = await adminState(harness);
    expect(state.invites[0]!.uses).toBe(1);
    expect(state.users).toHaveLength(1);
    expect(state.users[0]).toMatchObject({ name: "casey_11", inviteId: created.id, removedAt: null, accounts: [{ kind: "jellyfin", username: "casey_11", state: "active", serverName: "Test Jellyfin" }] });
    expect(Date.parse(state.users[0]!.expiresAt!) - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60_000);
  });

  it("shows the Get started text after joining", async () => {
    const harness = await setup();
    expect((await admin(harness, "PUT", "/api/invites/get-started", { text: "# Hi\nOpen [the app](https://media.example.com)." })).statusCode).toBe(200);
    expect((await admin(harness, "PUT", "/api/invites/get-started", { text: "x".repeat(5000) })).statusCode).toBe(400);
    const created = await invite(harness);
    expect((await joinJellyfin(harness, created.code)).json().getStarted).toBe("# Hi\nOpen [the app](https://media.example.com).");
  });

  it("refuses a taken username or a weak password without using the invite", async () => {
    const harness = await setup();
    const created = await invite(harness, { maxUses: 1 });
    const taken = await joinJellyfin(harness, created.code, "Admin");
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe("That username is taken. Choose another.");
    expect((await pub(harness, "/api/join", { code: created.code, jellyfin: { username: "casey_11", password: "short" } })).statusCode).toBe(400);
    expect((await pub(harness, "/api/join", { code: created.code, jellyfin: { username: "../evil", password: "a-long-password" } })).statusCode).toBe(400);
    expect((await pub(harness, "/api/join", { code: created.code })).statusCode).toBe(400);
    expect((await adminState(harness)).invites[0]!.uses).toBe(0);
    expect((await joinJellyfin(harness, created.code)).statusCode).toBe(200);
  });

  it("lets only one person take the last use", async () => {
    const harness = await setup();
    const created = await invite(harness, { maxUses: 1 });
    const results = await Promise.all([joinJellyfin(harness, created.code, "first_01"), joinJellyfin(harness, created.code, "second_02"), joinJellyfin(harness, created.code, "third_03")]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 404, 404]);
    expect(harness.fakes.jellyfinUsers.filter((user) => user.name !== "admin")).toHaveLength(1);
    expect((await adminState(harness)).invites[0]).toMatchObject({ uses: 1, status: "used_up" });
  });

  it("removes the new account and gives the use back when its libraries cannot be set", async () => {
    const harness = await setup();
    const created = await invite(harness);
    harness.fakes.failing.add("POST /jf/Users/jf-2/Policy");
    const response = await joinJellyfin(harness, created.code);
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toBe("Your account could not be set up right now. Try again later.");
    expect(response.body).not.toMatch(/Jellyfin|127\.0\.0\.1/);
    expect(harness.fakes.jellyfinUser("casey_11")).toBeUndefined();
    expect((await adminState(harness)).invites[0]!.uses).toBe(0);
  });
});

describe("joining Plex", () => {
  it("signs in with a Plex PIN, shares the invited libraries by plex.tv id and accepts the share", async () => {
    const harness = await setup();
    const created = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1", "2"] }] });
    const ticket = await plexSignIn(harness, created.code);
    const response = await pub(harness, "/api/join", { code: created.code, plexTicket: ticket });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().accounts).toEqual([{ kind: "plex", username: "alex_03", pending: false }]);
    expect(harness.fakes.shares).toEqual([expect.objectContaining({ userId: "501", sectionIds: [7001, 7002], accepted: true })]);
    // The sign-in completes one join only.
    expect((await pub(harness, "/api/join", { code: created.code, plexTicket: ticket })).json().error).toBe("This Plex sign-in expired. Sign in with Plex again.");
    expect((await adminState(harness)).users[0]!.accounts).toEqual([expect.objectContaining({ kind: "plex", username: "alex_03", state: "active" })]);
  });

  it("will not join with a sign-in started for another invite, or a made-up ticket", async () => {
    const harness = await setup();
    const first = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }] });
    const second = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }] });
    const ticket = await plexSignIn(harness, first.code);
    expect((await pub(harness, "/api/join/plex/check", { code: second.code, ticket })).json()).toEqual({ status: "expired" });
    expect((await pub(harness, "/api/join", { code: second.code, plexTicket: ticket })).statusCode).toBe(400);
    expect((await pub(harness, "/api/join", { code: first.code, plexTicket: "A".repeat(32) })).statusCode).toBe(400);
    expect(harness.fakes.shares).toEqual([]);
  });

  it("refuses an account that already has access, and the server owner", async () => {
    const harness = await setup();
    const created = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }] });
    harness.fakes.shares.push({ id: "9", userId: "501", username: "alex_03", sectionIds: [7001], accepted: true, accessToken: "t" });
    const ticket = await plexSignIn(harness, created.code);
    const response = await pub(harness, "/api/join", { code: created.code, plexTicket: ticket });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("This Plex account already has access.");
    harness.fakes.pinToken = harness.fakes.ownerToken;
    harness.fakes.plexAccounts.get(harness.fakes.ownerToken)!.username = "alex_03";
    const ownerTicket = await plexSignIn(harness, created.code);
    expect((await pub(harness, "/api/join", { code: created.code, plexTicket: ownerTicket })).json().error).toBe("This Plex account owns the server already.");
  });

  it("leaves the share waiting when Plex will not accept it for the person", async () => {
    const harness = await setup();
    const created = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }] });
    harness.fakes.failing.add("GET /plexclients/api/v2/shared_servers/invites/received/pending");
    const ticket = await plexSignIn(harness, created.code);
    const response = await pub(harness, "/api/join", { code: created.code, plexTicket: ticket });
    expect(response.json().accounts).toEqual([{ kind: "plex", username: "alex_03", pending: true }]);
    expect(harness.fakes.shares[0]!.accepted).toBe(false);
  });
});

describe("joining both servers", () => {
  it("creates both accounts and a watch sync pair between them", async () => {
    const harness = await setup();
    const created = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }, { serverId: harness.jellyfinId, libraryIds: ["lib-movies"] }] });
    const ticket = await plexSignIn(harness, created.code);
    const response = await joinJellyfin(harness, created.code, "casey_11", { plexTicket: ticket });
    expect(response.statusCode, response.body).toBe(200);
    const db = harness.app.database.db;
    const pairs = await db.select().from(schema.watchSyncPairs);
    expect(pairs).toEqual([expect.objectContaining({ plexServerId: harness.plexId, plexUserId: "501", jellyfinServerId: harness.jellyfinId, jellyfinUserId: "jf-2", enabled: true, direction: "both", approvedAt: null })]);
    const users = await db.select().from(schema.watchSyncUsers);
    expect(users.map((user) => [user.serverId === harness.plexId ? "plex" : "jellyfin", user.externalId, user.available])).toEqual(expect.arrayContaining([["plex", "501", true], ["jellyfin", "jf-2", true]]));
    expect(users.find((user) => user.externalId === "501")!.accessToken).toMatch(/^enc:/);
    expect((await adminState(harness)).users[0]!.watchSyncPairId).toBe(pairs[0]!.id);
  });

  it("joins neither when the second server fails", async () => {
    const harness = await setup();
    const created = await invite(harness, { grants: [{ serverId: harness.plexId, libraryIds: ["1"] }, { serverId: harness.jellyfinId, libraryIds: ["lib-movies"] }] });
    const ticket = await plexSignIn(harness, created.code);
    harness.fakes.failing.add(`POST /plextv/api/servers/${harness.fakes.machine}/shared_servers`);
    const response = await joinJellyfin(harness, created.code, "casey_11", { plexTicket: ticket });
    expect(response.statusCode).toBe(502);
    expect(harness.fakes.jellyfinUser("casey_11")).toBeUndefined();
    const state = await adminState(harness);
    expect(state.invites[0]!.uses).toBe(0);
    expect(state.users).toEqual([]);
    // The sign-in is kept, so the person can try again without signing in to Plex again.
    harness.fakes.failing.clear();
    expect((await joinJellyfin(harness, created.code, "casey_11", { plexTicket: ticket })).statusCode).toBe(200);
  });
});

describe("removing access", () => {
  async function joinedBoth(harness: Harness, accountDays: number | null = null) {
    const created = await invite(harness, { accountDays, grants: [{ serverId: harness.plexId, libraryIds: ["1"] }, { serverId: harness.jellyfinId, libraryIds: ["lib-movies"] }] });
    const ticket = await plexSignIn(harness, created.code);
    expect((await joinJellyfin(harness, created.code, "casey_11", { plexTicket: ticket })).statusCode).toBe(200);
    return (await adminState(harness)).users[0]!;
  }

  it("disables the Jellyfin account, unshares Plex and pauses the watch sync pair", async () => {
    const harness = await setup();
    const user = await joinedBoth(harness);
    const response = await admin(harness, "POST", `/api/invites/users/${user.id}/remove-access`, {});
    expect(response.statusCode, response.body).toBe(200);
    expect(harness.fakes.jellyfinUser("casey_11")!.policy).toMatchObject({ IsDisabled: true, EnabledFolders: ["lib-movies"] });
    expect(harness.fakes.shares).toEqual([]);
    const after = response.json<{ state: InvitationsState }>().state.users[0]!;
    expect(after).toMatchObject({ removalReason: "manual", removedBy: "fixture" });
    expect(after.removedAt).not.toBeNull();
    expect(after.accounts.every((account) => account.state === "removed")).toBe(true);
    expect((await harness.app.database.db.select().from(schema.watchSyncPairs))[0]!.enabled).toBe(false);
  });

  it("keeps a removal that a server refused, and tries it again later", async () => {
    const harness = await setup();
    const user = await joinedBoth(harness);
    harness.fakes.jellyfinOffline = true;
    const response = await admin(harness, "POST", `/api/invites/users/${user.id}/remove-access`, {});
    const after = response.json<{ state: InvitationsState }>().state.users[0]!;
    expect(after.removedAt).toBeNull();
    expect(after.accounts.find((account) => account.kind === "jellyfin")).toMatchObject({ state: "remove_failed" });
    expect(after.accounts.find((account) => account.kind === "plex")).toMatchObject({ state: "removed" });
    const db = harness.app.database.db;
    expect(await joinedUsersDueForRemoval(db)).toEqual([]);
    expect((await joinedUsersDueForRemoval(db, new Date(Date.now() + removalRetryMs + 1000))).map((entry) => entry.id)).toEqual([user.id]);
  });

  it("ends access when the account lifetime runs out, through the job system", async () => {
    const harness = await setup();
    const user = await joinedBoth(harness, 1);
    const db = harness.app.database.db;
    const jobs = new JobRunner(db);
    expect(await startInviteExpiryIfDue(db, jobs)).toBeNull();
    await db.update(schema.inviteUsers).set({ expiresAt: new Date(Date.now() - 1000).toISOString() }).where(eq(schema.inviteUsers.id, user.id));
    const jobId = await startInviteExpiryIfDue(db, jobs);
    expect(jobId).toEqual(expect.any(Number));
    expect(await startInviteExpiryIfDue(db, jobs)).toBeNull();
    expect(await new JobWorker(db, { workerId: "invite-test", logger: quietLogger }).runOnce()).toBe(true);
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId!));
    expect(job).toMatchObject({ type: "invite_expiry", status: "completed" });
    expect(harness.fakes.jellyfinUser("casey_11")!.policy.IsDisabled).toBe(true);
    expect(harness.fakes.shares).toEqual([]);
    expect((await adminState(harness)).users[0]).toMatchObject({ removalReason: "expired" });
    expect(await startInviteExpiryIfDue(db, jobs)).toBeNull();
  });

  // A server where people sign up themselves keeps the account pending, with no id of its own, until they have.
  it("keeps a pending account with no server id, lists it, and removes it", async () => {
    const harness = await setup();
    const user = await joinedBoth(harness);
    const db = harness.app.database.db;
    await db.update(schema.inviteUserAccounts).set({ externalId: null, username: null, pendingRef: "signup-invite-1", state: "pending" })
      .where(eq(schema.inviteUserAccounts.serverId, harness.jellyfinId));
    const listed = (await adminState(harness)).users[0]!;
    expect(listed.accounts.find((account) => account.kind === "jellyfin")).toMatchObject({ state: "pending", username: null });
    await expect(db.update(schema.inviteUserAccounts).set({ pendingRef: null }).where(eq(schema.inviteUserAccounts.serverId, harness.jellyfinId))).rejects.toThrow();
    const response = await admin(harness, "POST", `/api/invites/users/${user.id}/remove-access`, {});
    const after = response.json<{ state: InvitationsState }>().state.users[0]!;
    expect(after.removedAt).not.toBeNull();
    expect(after.accounts.every((account) => account.state === "removed")).toBe(true);
    // Nothing was done to the Jellyfin account SRTL no longer knows the id of.
    expect(harness.fakes.jellyfinUser("casey_11")!.policy.IsDisabled).toBe(false);
  });
});

describe("media servers used by invitations", () => {
  it("cannot be removed while an invite or a joined account needs them", async () => {
    const harness = await setup();
    const created = await invite(harness);
    const blocked = await admin(harness, "DELETE", `/api/media-servers/${harness.jellyfinId}`);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toMatch(/1 invite link/);
    expect((await joinJellyfin(harness, created.code)).statusCode).toBe(200);
    await admin(harness, "POST", `/api/invites/${created.id}/revoke`, {});
    expect((await admin(harness, "DELETE", `/api/media-servers/${harness.jellyfinId}`)).json().error).toMatch(/1 joined account/);
    const user = (await adminState(harness)).users[0]!;
    await admin(harness, "POST", `/api/invites/users/${user.id}/remove-access`, {});
    expect((await admin(harness, "DELETE", `/api/media-servers/${harness.jellyfinId}`)).statusCode).toBe(200);
  });
});
