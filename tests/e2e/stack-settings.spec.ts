import { expect, test, type Page } from "@playwright/test";
import type { StackCandidate, StackDefinition, StackDefinitionInput, StackHelperCompatibility, StackList, StackListSettings } from "../../src/shared/stacks";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");
test.use({ timezoneId: "America/New_York", locale: "en-US" });

const upToDate: StackHelperCompatibility = { version: "2.1.0", protocol: 2, requiredVersion: "2.1.0", requiredProtocol: 2, upToDate: true, canUpdate: true, updateCommand: "sudo true", secretCommand: null };

function definition(name: string, label: string, overrides: Partial<StackDefinition> = {}): StackDefinition {
  return {
    name,
    label,
    source: `compose:${name.padEnd(16, "0").slice(0, 16).replace(/[^0-9a-f]/g, "a")}`,
    kind: "compose",
    target: `/srv/stacks/${name}`,
    project: name,
    self: false,
    gate: false,
    srtlDepends: false,
    downAll: true,
    health: "healthy",
    url: null,
    mounts: [],
    ...overrides
  };
}

function list(): StackList {
  return {
    revision: "0000000000000001",
    stacks: [
      definition("nas", "NAS mount", { kind: "systemd", source: "systemd:mnt-nas.mount", target: "mnt-nas.mount", project: null, gate: true, srtlDepends: true, downAll: false, mounts: [{ path: "/mnt/nas", fstype: "^nfs4?$", mountpoint: true, notEmpty: true }] }),
      definition("media", "Media server", { url: "http://127.0.0.1:8096/health" }),
      definition("srtl", "SRTL", { self: true, downAll: false })
    ],
    importedFrom: null,
    importedAt: null,
    savedAt: null,
    problem: null,
    limits: { stacks: 40, mountChecks: 8 }
  };
}

const extra: StackCandidate[] = [
  { id: "compose:0123456789abcdef", kind: "compose", project: "photos", target: "/srv/stacks/photos", running: 2, total: 2, state: null, usedBy: null },
  { id: "systemd:mnt-backup.automount", kind: "systemd", project: null, target: "mnt-backup.automount", running: null, total: null, state: "active", usedBy: null }
];

function settings(overrides: Partial<StackListSettings> = {}): StackListSettings {
  const saved = list();
  return {
    configured: true,
    problem: null,
    message: null,
    helper: upToDate,
    list: saved,
    candidates: {
      docker: true,
      systemd: true,
      allowedRoots: [],
      candidates: [...saved.stacks.map((stack) => ({ id: stack.source, kind: stack.kind, project: stack.project, target: stack.target, running: 1, total: 1, state: null, usedBy: stack.name })), ...extra],
      checkedAt: "2026-12-14T16:00:00.000Z"
    },
    candidatesError: null,
    ...overrides
  };
}

async function mockApi(page: Page, options: { settings?: StackListSettings; features?: boolean; helperUpdates?: Array<Record<string, unknown>> } = {}) {
  const saves: Array<{ password: string; revision: string; stacks: StackDefinitionInput[] }> = [];
  let current = options.settings ?? settings();
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    let body: unknown = {};
    let status = 200;
    if (url.pathname === "/api/auth/me") {
      body = { setupRequired: false, authenticated: true, user: { id: 1, username: "integration-test", role: "owner", mustChangePassword: false }, ...(options.features === false ? {} : { features: { stacks: true } }) };
    } else if (url.pathname === "/api/system/path-migration") body = { status: "ready", blocking: false, activePaths: {}, detectedPaths: {}, environmentErrors: [], changes: [], migration: null };
    else if (url.pathname === "/api/onboarding") body = { required: false, phase: "completed" };
    else if (url.pathname === "/api/settings/user-preferences") body = { timeFormat: "24h", autoOpenTaskStatus: false, recentJobsCompletedWindowMinutes: 1440 };
    else if (url.pathname === "/api/settings/storage-locations") body = { locations: [] };
    else if (url.pathname === "/api/backups") body = { settings: { enabled: false }, alert: null };
    else if (url.pathname === "/api/system/version") {
      const release = { latestVersion: "0.1.5-beta.7", updateAvailable: false, status: "up_to_date", releaseUrl: null };
      body = { currentVersion: "0.1.5-beta.7", currentChannel: "beta", currentChannelLabel: "Beta", stable: { ...release, channel: "stable" }, beta: { ...release, channel: "beta" }, ...release };
    } else if (url.pathname === "/api/stacks/list" && method === "GET") body = current;
    else if (url.pathname === "/api/stacks/list" && method === "PUT") {
      const payload = route.request().postDataJSON() as { password: string; revision: string; stacks: StackDefinitionInput[] };
      saves.push(payload);
      if (payload.password !== "right-password") {
        status = 401;
        body = { error: "That password is not right.", code: "wrong_password" };
      } else {
        const known = new Map(current.candidates!.candidates.map((candidate) => [candidate.id, candidate]));
        const next: StackList = {
          ...current.list!,
          revision: "0000000000000002",
          savedAt: "2026-12-14T16:05:00.000Z",
          stacks: payload.stacks.map((stack) => ({ ...stack, kind: known.get(stack.source)!.kind, target: known.get(stack.source)!.target, project: known.get(stack.source)!.project }))
        };
        current = { ...current, list: next };
        body = { list: next };
      }
    } else if (url.pathname === "/api/stacks/helper-update" && method === "POST") {
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      options.helperUpdates?.push(payload);
      if (payload.password !== "right-password") {
        status = 401;
        body = { error: "That password is not right.", code: "wrong_password" };
      } else body = { result: { from: "1.9.0", to: "2.1.0", protocol: 2, updated: true, restarting: true } };
    } else if (method === "GET") body = [];
    await route.fulfill({ status, json: body });
  });
  return saves;
}

test("edits, reorders, removes and adds stacks, and saves with the password", async ({ page }) => {
  const saves = await mockApi(page);
  await page.goto(`${baseUrl}/settings/stacks`);
  const stackList = page.getByRole("list", { name: "Stack list" });
  await expect(stackList.getByRole("listitem").filter({ has: page.locator(".stack-editor-head") })).toHaveCount(3);
  const save = page.getByRole("button", { name: "Save stacks" });
  await expect(save).toBeDisabled();

  const nas = stackList.getByRole("listitem", { name: "NAS mount" });
  await expect(nas.getByLabel("Folder")).toHaveValue("/mnt/nas");
  await expect(nas.getByRole("checkbox", { name: "Gate" })).toBeChecked();
  await expect(nas.getByLabel("Up when")).toHaveCount(0);

  // Rename, move SRTL first, remove the media server, add a project and a mount check.
  const media = stackList.getByRole("listitem", { name: "Media server" });
  await media.getByLabel("Label").fill("Media");
  await page.getByRole("button", { name: "Move SRTL up" }).click();
  await page.getByRole("button", { name: "Move SRTL up" }).click();
  await page.getByRole("button", { name: "Remove Media" }).click();
  await page.getByLabel("Add a project or unit").selectOption("compose:0123456789abcdef");
  await page.getByRole("button", { name: "Add stack" }).click();
  const photos = stackList.getByRole("listitem", { name: "photos" });
  await expect(photos.getByLabel("Name")).toHaveValue("photos");
  await photos.getByLabel("Label").fill("Photos");
  await photos.getByLabel("Up when").selectOption("running");
  await photos.getByRole("button", { name: "Add mount check" }).click();
  await photos.getByLabel("Folder").fill("/srv/photos");

  // Exactly one stack runs SRTL: marking another moves it.
  await photos.getByRole("checkbox", { name: "Runs SRTL" }).check();
  await expect(stackList.getByRole("listitem", { name: "SRTL" }).getByRole("checkbox", { name: "Runs SRTL" })).not.toBeChecked();
  await stackList.getByRole("listitem", { name: "SRTL" }).getByRole("checkbox", { name: "Runs SRTL" }).check();
  await expect(photos.getByRole("checkbox", { name: "Runs SRTL" })).not.toBeChecked();

  // A duplicate name keeps the list from being saved.
  await photos.getByLabel("Name").fill("nas");
  await expect(page.getByText('Name "nas" is used twice.')).toBeVisible();
  await expect(save).toBeDisabled();
  await photos.getByLabel("Name").fill("photos");

  await save.click();
  const dialog = page.getByRole("dialog", { name: "Save the stack list?" });
  await dialog.getByLabel("Your password").fill("wrong");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That password is not right.");
  await dialog.getByLabel("Your password").fill("right-password");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  const sent = saves.at(-1)!;
  expect(sent.revision).toBe("0000000000000001");
  expect(sent.stacks.map((stack) => stack.name)).toEqual(["srtl", "nas", "photos"]);
  expect(sent.stacks[2]).toEqual({ name: "photos", label: "Photos", source: "compose:0123456789abcdef", self: false, gate: false, srtlDepends: false, downAll: true, health: "running", url: null, mounts: [{ path: "/srv/photos", fstype: null, mountpoint: false, notEmpty: true }] });
  expect(JSON.stringify(sent.stacks)).not.toMatch(/"(dir|unit|target|kind|project)"/);
  await expect(save).toBeDisabled();
  await expect(stackList.getByRole("listitem", { name: "Photos" })).toBeVisible();
});

test("discards changes", async ({ page }) => {
  await mockApi(page);
  await page.goto(`${baseUrl}/settings/stacks`);
  await page.getByRole("button", { name: "Remove Media server" }).click();
  await expect(page.getByRole("listitem", { name: "Media server" })).toHaveCount(0);
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("listitem", { name: "Media server" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save stacks" })).toBeDisabled();
});

test("shows the update command instead of the editor when the helper is too old", async ({ page }) => {
  const command = "sudo curl -fsSL -o /usr/local/sbin/srtl-stack-helper https://example.test/srtl-stack-helper && sudo systemctl restart srtl-stack-helper";
  await mockApi(page, { settings: settings({ helper: { ...upToDate, version: "1.2.0", protocol: 1, upToDate: false, canUpdate: false, updateCommand: command }, list: null, candidates: null }) });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByText("The stack helper needs updating: version 1.2.0 is installed, 2.1.0 or newer is needed.")).toBeVisible();
  await expect(page.getByLabel("Update command")).toHaveText(command);
  await expect(page.getByRole("list", { name: "Stack list" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save stacks" })).toHaveCount(0);
});

test("updates a helper that can update itself from the Update button, after the password", async ({ page }) => {
  const helperUpdates: Array<Record<string, unknown>> = [];
  await mockApi(page, { helperUpdates, settings: settings({ helper: { ...upToDate, version: "1.9.0", upToDate: false, updateCommand: "sudo srtl-stack-helper self-update 0.1.9" }, list: null, candidates: null }) });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByText("The stack helper needs updating: version 1.9.0 is installed, 2.1.0 or newer is needed.")).toBeVisible();
  await expect(page.getByLabel("Update command")).toHaveText("sudo srtl-stack-helper self-update 0.1.9");
  await page.getByRole("button", { name: "Update helper" }).click();
  const dialog = page.getByRole("dialog", { name: "Update the stack helper?" });
  await dialog.getByLabel("Your password").fill("wrong");
  await dialog.getByRole("button", { name: "Update", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That password is not right.");
  await dialog.getByLabel("Your password").fill("right-password");
  await dialog.getByRole("button", { name: "Update", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("The stack helper was updated to 2.1.0 and is restarting.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Update helper" })).toHaveCount(0);
  // Only the password goes to SRTL; SRTL picks the version.
  expect(helperUpdates).toEqual([{ password: "wrong" }, { password: "right-password" }]);
});

test("offers no Update button to a helper that cannot update itself", async ({ page }) => {
  await mockApi(page, { settings: settings({ helper: { ...upToDate, version: "1.2.0", protocol: 1, upToDate: false, canUpdate: false, updateCommand: "curl -fsSL https://example.test/install-stack-helper.sh | sudo sh" }, list: null, candidates: null }) });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByLabel("Update command")).toHaveText("curl -fsSL https://example.test/install-stack-helper.sh | sudo sh");
  await expect(page.getByRole("button", { name: "Update helper" })).toHaveCount(0);
});

test("says when the helper is not set up", async ({ page }) => {
  await mockApi(page, { settings: settings({ configured: false, problem: "not_configured", message: null, helper: null, list: null, candidates: null }) });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByText("The stack helper is not set up on this server.")).toBeVisible();
});

test("is only in the settings menu where stack management is on", async ({ page }) => {
  await mockApi(page, { features: false });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByText("Stack management is off on this server.")).toBeVisible();
  await expect(page.locator(".nav-sublink", { hasText: "Stacks" })).toHaveCount(0);
});

test("fits a phone screen without horizontal scrolling", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByRole("list", { name: "Stack list" })).toBeVisible();
  await page.getByRole("listitem", { name: "Media server" }).getByRole("button", { name: "Add mount check" }).click();
  await expect(page.getByRole("button", { name: "Save stacks" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("shows a broken saved URL check and a refused folder, and repairs the check", async ({ page }) => {
  const saved = list();
  saved.stacks[1] = { ...saved.stacks[1]!, url: "http://[::1/health", problem: "url is not a valid address: http://[::1/health" };
  const base = settings({ list: saved });
  base.candidates!.candidates.push({ id: "compose:fedcba9876543210", kind: "compose", project: "shared", target: "/srv/shared", running: 1, total: 1, state: null, usedBy: null, problem: "/srv/shared can be written by group users" });
  const saves = await mockApi(page, { settings: base });
  await page.goto(`${baseUrl}/settings/stacks`);
  const media = page.getByRole("list", { name: "Stack list" }).getByRole("listitem", { name: "Media server" });
  await expect(media.getByText("url is not a valid address")).toBeVisible();
  await expect(page.getByLabel("Add a project or unit").getByRole("option", { name: "shared · /srv/shared can be written by group users" })).toBeDisabled();

  const save = page.getByRole("button", { name: "Save stacks" });
  await media.getByLabel("URL check").fill("http://127.0.0.1:99999/");
  await expect(page.getByText("media: the URL check's port must be from 1 to 65535.")).toBeVisible();
  await expect(save).toBeDisabled();
  await media.getByLabel("URL check").fill("http://[::1]:8096/health");
  await expect(media.locator(".stack-problem")).toHaveCount(0);
  await save.click();
  const dialog = page.getByRole("dialog", { name: "Save the stack list?" });
  await dialog.getByLabel("Your password").fill("right-password");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(saves.at(-1)!.stacks[1]).toMatchObject({ name: "media", url: "http://[::1]:8096/health" });
  expect(saves.at(-1)!.stacks[1]).not.toHaveProperty("problem");
});

test("gives the command for the worker's own secret", async ({ page }) => {
  await mockApi(page, { settings: settings({ helper: { ...upToDate, secretCommand: "sudo srtl-stack-helper setup" } }) });
  await page.goto(`${baseUrl}/settings/stacks`);
  await expect(page.getByText("SRTL's worker still has the stack helper's full secret.")).toBeVisible();
  await expect(page.getByLabel("Setup command")).toHaveText("sudo srtl-stack-helper setup");
  await expect(page.getByRole("button", { name: "Save stacks" })).toBeVisible();
});
