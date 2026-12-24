import { expect, test, type Page } from "@playwright/test";
import type { InvitationsState, InviteRecord, JoinedUser } from "../../src/shared/invitations";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");

const now = "2026-12-01T15:00:00.000Z";

function invite(overrides: Partial<InviteRecord> = {}): InviteRecord {
  return {
    id: 1,
    label: "Family",
    code: "AbCdEfGhIjKlMnOpQrStUv",
    status: "active",
    createdAt: now,
    createdBy: "integration-test",
    expiresAt: "2026-12-08T15:00:00.000Z",
    maxUses: 3,
    uses: 1,
    accountDays: 30,
    revokedAt: null,
    grants: [{ serverId: "jf-1", serverName: "Living room Jellyfin", kind: "jellyfin", libraries: [{ id: "lib-movies", name: "Movies" }] }],
    ...overrides
  };
}

function joined(overrides: Partial<JoinedUser> = {}): JoinedUser {
  return {
    id: 7,
    name: "alex_03",
    inviteId: 1,
    inviteLabel: "Family",
    joinedAt: now,
    expiresAt: "2026-12-31T15:00:00.000Z",
    removedAt: null,
    removedBy: null,
    removalReason: null,
    watchSyncPairId: null,
    joinFailed: false,
    accounts: [{ serverId: "jf-1", serverName: "Living room Jellyfin", kind: "jellyfin", username: "alex_03", state: "active", error: null }],
    ...overrides
  };
}

function baseState(): InvitationsState {
  return {
    invites: [invite(), invite({ id: 2, label: null, code: "", status: "revoked", revokedAt: now })],
    users: [joined()],
    servers: [
      { id: "jf-1", name: "Living room Jellyfin", kind: "jellyfin", ready: true },
      { id: "plex-1", name: "Main Plex", kind: "plex", ready: false }
    ],
    getStarted: "# Welcome",
    joinOrigin: "https://join.example.com"
  };
}

async function mockApi(page: Page, options: { features?: boolean; state?: Partial<InvitationsState> } = {}) {
  let state = { ...baseState(), ...options.state };
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    let body: unknown = {};
    let status = 200;
    if (url.pathname === "/api/auth/me") {
      body = { setupRequired: false, authenticated: true, user: { id: 1, username: "integration-test", role: "owner", mustChangePassword: false }, ...(options.features === false ? {} : { features: { invites: true } }) };
    } else if (url.pathname === "/api/system/path-migration") body = { status: "ready", blocking: false, activePaths: {}, detectedPaths: {}, environmentErrors: [], changes: [], migration: null };
    else if (url.pathname === "/api/onboarding") body = { required: false, phase: "completed" };
    else if (url.pathname === "/api/settings/user-preferences") body = { timeFormat: "24h", autoOpenTaskStatus: false, recentJobsCompletedWindowMinutes: 1440 };
    else if (url.pathname === "/api/settings/storage-locations") body = { locations: [] };
    else if (url.pathname === "/api/backups") body = { settings: { enabled: false }, alert: null };
    else if (url.pathname === "/api/system/version") {
      const release = { latestVersion: "0.1.5-beta.7", updateAvailable: false, status: "up_to_date", releaseUrl: null };
      body = { currentVersion: "0.1.5-beta.7", currentChannel: "beta", currentChannelLabel: "Beta", stable: { ...release, channel: "stable" }, beta: { ...release, channel: "beta" }, ...release };
    } else if (url.pathname === "/api/invites" && method === "GET") body = state;
    else if (url.pathname === "/api/invites/servers/jf-1/libraries") body = { libraries: [{ id: "lib-movies", name: "Movies", type: "movies" }, { id: "lib-shows", name: "Shows", type: "tvshows" }] };
    else if (url.pathname === "/api/invites" && method === "POST") {
      const input = route.request().postDataJSON() as unknown;
      writes.push({ method, path: url.pathname, body: input });
      const created = invite({ id: 3, label: "Friends", code: "ZyXwVuTsRqPoNmLkJiHgFe", uses: 0, maxUses: 2, accountDays: null });
      state = { ...state, invites: [created, ...state.invites] };
      body = { invite: created, state };
    } else if (url.pathname === "/api/invites/1/revoke") {
      writes.push({ method, path: url.pathname, body: null });
      state = { ...state, invites: state.invites.map((item) => item.id === 1 ? { ...item, status: "revoked" as const, revokedAt: now } : item) };
      body = state;
    } else if (url.pathname === "/api/invites/users/7/remove-access") {
      writes.push({ method, path: url.pathname, body: null });
      state = { ...state, users: state.users.map((user) => user.id === 7 ? { ...user, removedAt: now, removalReason: "manual" as const, accounts: user.accounts.map((account) => ({ ...account, state: "removed" as const })) } : user) };
      body = { outcome: { removed: true }, state };
    } else if (url.pathname === "/api/invites/get-started") {
      const input = route.request().postDataJSON() as { text: string };
      writes.push({ method, path: url.pathname, body: input });
      state = { ...state, getStarted: input.text };
      body = state;
    } else if (method === "GET") body = [];
    else status = 404;
    await route.fulfill({ status, json: body });
  });
  return writes;
}

test("lists invites and joined people, and revokes an invite", async ({ page }) => {
  const writes = await mockApi(page);
  await page.goto(`${baseUrl}/invites`);
  await expect(page.getByRole("link", { name: "Invites" }).first()).toBeVisible();
  const invites = page.getByRole("table", { name: "Invites" });
  await expect(invites.locator("tbody tr")).toHaveCount(2);
  const family = invites.locator("tbody tr").filter({ hasText: "Family" });
  await expect(family).toContainText("1 of 3");
  await expect(family).toContainText("30 days");
  await expect(family).toContainText("Movies");
  await expect(family.getByRole("button", { name: "Copy link" })).toBeVisible();
  const revoked = invites.locator("tbody tr").filter({ hasText: "Invite #2" });
  await expect(revoked.getByText("Revoked")).toBeVisible();
  await expect(revoked.getByRole("button")).toHaveCount(0);

  const people = page.getByRole("table", { name: "Joined people" });
  await expect(people.locator("tbody tr")).toHaveCount(1);
  await expect(people).toContainText("alex_03");

  await family.getByRole("button", { name: "Revoke" }).click();
  await expect(family.getByText("Revoked")).toBeVisible();
  await expect(family.getByRole("button", { name: "Copy link" })).toHaveCount(0);
  expect(writes.map((write) => write.path)).toEqual(["/api/invites/1/revoke"]);
});

test("creates an invite for chosen libraries and shows its link", async ({ page }) => {
  const writes = await mockApi(page);
  await page.goto(`${baseUrl}/invites`);
  await page.getByRole("button", { name: "New invite" }).click();
  const dialog = page.getByRole("dialog", { name: "New invite" });
  await expect(dialog).toBeVisible();
  // A Plex server without a sign-in cannot be offered yet.
  await expect(dialog.getByRole("checkbox", { name: "Main Plex" })).toBeDisabled();
  const create = dialog.getByRole("button", { name: "Create invite" });
  await expect(create).toBeDisabled();
  await dialog.getByLabel("Label").fill("Friends");
  await dialog.getByRole("checkbox", { name: "Living room Jellyfin" }).check();
  await expect(create).toBeDisabled();
  await dialog.getByRole("group", { name: "Living room Jellyfin libraries" }).getByRole("checkbox", { name: "Shows" }).check();
  await dialog.getByLabel("Uses").fill("2");
  await dialog.getByLabel("Link expires after").selectOption("30");
  await create.click();

  const ready = page.getByRole("dialog", { name: "Invite ready" });
  await expect(ready.getByLabel("Invite link")).toHaveValue("https://join.example.com/join/ZyXwVuTsRqPoNmLkJiHgFe");
  await ready.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("table", { name: "Invites" }).locator("tbody tr")).toHaveCount(3);
  expect(writes).toEqual([{ method: "POST", path: "/api/invites", body: { label: "Friends", validDays: 30, maxUses: 2, accountDays: null, grants: [{ serverId: "jf-1", libraryIds: ["lib-shows"] }] } }]);
});

test("removes a person's access after confirming, and saves the Get started text", async ({ page }) => {
  const writes = await mockApi(page);
  await page.goto(`${baseUrl}/invites`);
  const people = page.getByRole("table", { name: "Joined people" });
  await people.getByRole("button", { name: "Remove access" }).click();
  const dialog = page.getByRole("dialog", { name: "Remove access for alex_03?" });
  await expect(dialog).toContainText("Disable alex_03 on Living room Jellyfin");
  // With Jellyfin alone a new username would let them back in, so the link stops too, and the dialog says so.
  await expect(dialog.getByRole("listitem").last()).toHaveText("Revoke Family");
  await dialog.getByRole("button", { name: "Remove access" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(people.getByText("Removed", { exact: true })).toBeVisible();
  await expect(people.getByRole("button", { name: "Remove access" })).toHaveCount(0);

  const editor = page.getByRole("textbox", { name: "Get started page" });
  await expect(editor).toHaveValue("# Welcome");
  await editor.fill("# Welcome\n- [Apps](https://jellyfin.example.com/apps)");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(writes.map((write) => write.path)).toEqual(["/api/invites/users/7/remove-access", "/api/invites/get-started"]);
});

test("leaves a link with Plex running, and shows a join that did not finish", async ({ page }) => {
  const plex = { serverId: "plex-1", serverName: "Main Plex", kind: "plex" as const, libraries: [{ id: "1", name: "Movies" }] };
  await mockApi(page, {
    state: {
      invites: [invite({ grants: [plex] })],
      users: [
        joined({ accounts: [{ serverId: "plex-1", serverName: "Main Plex", kind: "plex", username: "alex_03", state: "active", error: null }] }),
        joined({ id: 8, name: "casey_11", joinFailed: true, accounts: [{ serverId: "jf-1", serverName: "Living room Jellyfin", kind: "jellyfin", username: "casey_11", state: "remove_failed", error: "Jellyfin returned HTTP 500." }] })
      ]
    }
  });
  await page.goto(`${baseUrl}/invites`);
  const people = page.getByRole("table", { name: "Joined people" });
  await people.locator("tbody tr").filter({ hasText: "alex_03" }).getByRole("button", { name: "Remove access" }).click();
  const dialog = page.getByRole("dialog", { name: "Remove access for alex_03?" });
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await expect(dialog).not.toContainText("Revoke");
  await page.keyboard.press("Escape");
  const failed = people.locator("tbody tr").filter({ hasText: "casey_11" });
  await expect(failed.getByText("Join failed", { exact: true })).toBeVisible();
  await expect(failed.getByRole("button", { name: "Remove access" })).toBeVisible();
});

test("hides Invites from the menu while the feature is off", async ({ page }) => {
  await mockApi(page, { features: false });
  await page.goto(`${baseUrl}/invites`);
  await expect(page.getByText("Invites are off on this server.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Invites" })).toHaveCount(0);
});
