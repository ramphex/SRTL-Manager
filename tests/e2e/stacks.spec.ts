import { expect, test, type Page } from "@playwright/test";
import type { StackLogs, StackOperationPage, StackRecord, StacksState, StackStats } from "../../src/shared/stacks";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");
test.use({ timezoneId: "America/New_York", locale: "en-US" });

function stack(name: string, label: string, overrides: Partial<StackRecord> = {}): StackRecord {
  return {
    name,
    label,
    kind: "compose",
    gate: false,
    srtlDepends: false,
    self: false,
    downAll: true,
    state: "up",
    problem: null,
    containers: [{ service: name, name: `${name}-1`, status: "running", health: "healthy", exitCode: null, image: `example/${name}:latest`, startedAt: null, newerImage: false, updateNote: null }],
    ...overrides
  };
}

const now = "2026-12-01T15:00:00.000Z";

function state(overrides: Partial<StacksState> = {}): StacksState {
  return {
    configured: true,
    problem: null,
    message: null,
    hold: { held: false, reason: null },
    mounts: [],
    helper: { version: "2.1.0", protocol: 2, requiredVersion: "2.1.0", requiredProtocol: 2, upToDate: true, canUpdate: true, updateCommand: "sudo true", secretCommand: null },
    status: {
      helperVersion: "2.1.0",
      protocol: 2,
      docker: true,
      checkedAt: now,
      updatesCheckedAt: null,
      operation: null,
      boot: { autostart: true, holdNextBoot: false },
      stacks: [
        stack("remote", "Remote mount", { gate: true, srtlDepends: true }),
        stack("media", "Media server", { containers: [{ service: "media", name: "media-1", status: "running", health: null, exitCode: null, image: "example/media:latest", startedAt: null, newerImage: true, updateNote: null }] }),
        stack("srtl", "SRTL", { self: true, downAll: false })
      ]
    },
    ...overrides
  };
}

const gib = 1024 ** 3;

function stats(): StackStats {
  return {
    checkedAt: now,
    docker: true,
    host: { memoryTotalBytes: 16 * gib, memoryUsedBytes: 6 * gib, swapTotalBytes: 4 * gib, swapUsedBytes: gib },
    stacks: [
      { name: "remote", cpuPercent: 0.4, memoryBytes: 64 * 1024 ** 2, memoryLimitBytes: null, containers: [{ name: "remote-1", cpuPercent: 0.4, memoryBytes: 64 * 1024 ** 2, memoryLimitBytes: null }] },
      { name: "media", cpuPercent: 12.4, memoryBytes: 256 * 1024 ** 2, memoryLimitBytes: 2 * gib, containers: [{ name: "media-1", cpuPercent: 12.4, memoryBytes: 256 * 1024 ** 2, memoryLimitBytes: 2 * gib }] },
      { name: "srtl", cpuPercent: null, memoryBytes: null, memoryLimitBytes: null, containers: [] }
    ]
  };
}

interface MockOptions {
  stacks?: StacksState;
  stats?: StackStats;
  features?: boolean;
  impact?: { runningCopies: number; pausedJobs: Array<{ id: number; type: string }>; activeStreams: number | null };
}

async function mockApi(page: Page, options: MockOptions = {}) {
  const posts: Array<{ path: string; body: unknown }> = [];
  const logReads: string[] = [];
  let operationPolls = 0;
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
    } else if (url.pathname === "/api/stacks") body = options.stacks ?? state();
    else if (url.pathname === "/api/stacks/stats") body = options.stats ?? stats();
    else if (method === "GET" && /^\/api\/stacks\/[a-z0-9-]+\/logs$/.test(url.pathname)) {
      const name = url.pathname.split("/")[3]!;
      const containers = (options.stacks ?? state()).status!.stacks.find((item) => item.name === name)!.containers.map((item) => item.name);
      const chosen = url.searchParams.get("container") ?? containers[0]!;
      logReads.push(`${name} ${chosen} ${url.searchParams.get("lines")}`);
      const logs: StackLogs = {
        stack: name,
        container: chosen,
        containers,
        lines: [
          { at: "2026-12-14T16:00:00.000Z", text: `${chosen} started` },
          { at: "2026-12-14T16:00:05.000Z", text: `read ${logReads.length}` },
          { at: null, text: `a very long line without a time ${"x".repeat(300)}` }
        ],
        truncated: false,
        checkedAt: now
      };
      body = logs;
    } else if (url.pathname === "/api/stacks/impact") body = options.impact ?? { runningCopies: 0, pausedJobs: [], activeStreams: 0 };
    else if (url.pathname.startsWith("/api/stacks/operations/")) {
      operationPolls = Number(url.searchParams.get("since") ?? 0) + 1;
      const page: StackOperationPage = {
        id: "00000000000000a1",
        action: "restart",
        stack: "remote",
        source: "srtl",
        state: operationPolls > 1 ? "succeeded" : "running",
        startedAt: now,
        result: operationPolls > 1 ? "Restart of Remote mount finished" : null,
        lines: operationPolls === 1 ? [{ at: now, text: "remote: restarting" }] : [{ at: now, text: "remote: healthy" }],
        next: operationPolls
      };
      body = page;
    } else if (method !== "GET" && url.pathname.startsWith("/api/stacks/")) {
      const payload = route.request().postDataJSON() as { password?: string };
      posts.push({ path: url.pathname, body: payload });
      if (payload.password !== "right-password") {
        status = 401;
        body = { error: "That password is not right.", code: "wrong_password" };
      } else body = { operation: { id: "00000000000000a1", action: "restart", stack: "remote", source: "srtl", state: "running", startedAt: now } };
    } else if (method === "GET") body = [];
    await route.fulfill({ status, json: body });
  });
  return Object.assign(posts, { logReads });
}

test("lists stacks with their containers, images and boot settings", async ({ page }) => {
  await mockApi(page);
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByRole("link", { name: "Stacks" }).first()).toBeVisible();
  const table = page.getByRole("table", { name: "Stacks" });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.getByText("Newer image")).toHaveCount(1);
  const srtlRow = table.locator("tbody tr").filter({ hasText: "Runs SRTL" });
  await expect(srtlRow.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(srtlRow.getByRole("button", { name: "Restart" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /Start every stack at boot/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Hold the next boot/ })).not.toBeChecked();
});

test("shows each required mount next to its stack, and the rest on their own", async ({ page }) => {
  await mockApi(page, {
    stacks: state({
      hold: { held: true, reason: "Storage mount /mnt/remote is down (library is empty)" },
      mounts: [
        { path: "/mnt/remote", sentinel: "library", up: false, problem: "library is empty", checkedAt: now, stack: "remote" },
        { path: "/srv/extra", sentinel: null, up: true, problem: null, checkedAt: now, stack: null }
      ]
    })
  });
  await page.goto(`${baseUrl}/stacks`);
  const remoteMounts = page.getByRole("list", { name: "Mounts of Remote mount" });
  await expect(remoteMounts.getByText("/mnt/remote/library")).toBeVisible();
  await expect(remoteMounts.getByText("library is empty")).toBeVisible();
  const loose = page.getByRole("list", { name: "Required mounts" });
  await expect(loose.getByText("/srv/extra")).toBeVisible();
  await expect(loose.getByText("Up")).toBeVisible();
  await expect(page.getByText(/Scans, copies and purges are paused: Storage mount \/mnt\/remote is down/)).toBeVisible();
  await expect(page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Remote mount" }).getByRole("button", { name: "Restart" })).toBeVisible();
});

test("asks for the password, warns about running work, and follows the action", async ({ page }) => {
  const posts = await mockApi(page, { impact: { runningCopies: 2, pausedJobs: [{ id: 1, type: "copy" }, { id: 2, type: "copy" }, { id: 3, type: "scan" }], activeStreams: 1 } });
  await page.goto(`${baseUrl}/stacks`);
  const row = page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Remote mount" });
  await row.getByRole("button", { name: "Restart" }).click();
  const dialog = page.getByRole("dialog", { name: "Restart Remote mount?" });
  await expect(dialog.getByText("2 copies are running. They pause and resume once the stack is back.")).toBeVisible();
  await expect(dialog.getByText("1 other job pauses until the stack is back.")).toBeVisible();
  await expect(dialog.getByText("1 stream is playing now.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Confirm" })).toBeDisabled();

  await dialog.getByLabel("Your password").fill("wrong");
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: "That password is not right." })).toBeVisible();

  await dialog.getByLabel("Your password").fill("right-password");
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog).toHaveCount(0);
  expect(posts.map((post) => post.path)).toEqual(["/api/stacks/remote/restart", "/api/stacks/remote/restart"]);

  const log = page.getByRole("region", { name: /Restart/ });
  await expect(log.getByText(/remote: restarting/)).toBeVisible();
  await expect(log.getByText(/remote: healthy/)).toBeVisible();
  await expect(log.getByText("Done")).toBeVisible();
  await log.getByRole("button", { name: "Close log" }).click();
  await expect(page.getByText(/remote: healthy/)).toHaveCount(0);
});

test("starting a stack needs the password but warns about nothing", async ({ page }) => {
  const stopped = state();
  stopped.status!.stacks[1]!.state = "down";
  await mockApi(page, { stacks: stopped });
  await page.goto(`${baseUrl}/stacks`);
  await page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Media server" }).getByRole("button", { name: "Start" }).click();
  const dialog = page.getByRole("dialog", { name: "Start Media server?" });
  await expect(dialog.getByLabel("Your password")).toBeVisible();
  await expect(dialog.getByText(/running|playing/)).toHaveCount(0);
});

test("shows the pause and a helper that does not answer", async ({ page }) => {
  await mockApi(page, { stacks: { configured: true, problem: "unreachable", message: "The stack helper did not answer.", status: null, mounts: [], helper: null, hold: { held: true, reason: "The stack helper is not answering, so SRTL cannot tell whether its storage is up" } } });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByText("The stack helper did not answer.")).toBeVisible();
  await expect(page.getByText(/Scans, copies and purges are paused: The stack helper is not answering/)).toBeVisible();
  await expect(page.getByRole("table", { name: "Stacks" })).toHaveCount(0);
});

test("says when the helper is not set up", async ({ page }) => {
  await mockApi(page, { stacks: { configured: false, problem: "not_configured", message: null, status: null, mounts: [], helper: null, hold: { held: false, reason: null } } });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByText("The stack helper is not set up on this server.")).toBeVisible();
});

test("hides the page when the feature is off", async ({ page }) => {
  await mockApi(page, { features: false });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByText("Stack management is off on this server.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Stacks" })).toHaveCount(0);
});

test("fits a phone screen without horizontal scrolling", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByRole("table", { name: "Stacks" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop all" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

function withTwoSrtlContainers(): StacksState {
  const base = state();
  const srtl = base.status!.stacks.find((item) => item.name === "srtl")!;
  srtl.containers = [
    { service: "api", name: "srtl-api-1", status: "running", health: "healthy", exitCode: null, image: "example/srtl:latest", startedAt: null, newerImage: false, updateNote: null },
    { service: "worker", name: "srtl-worker-1", status: "running", health: null, exitCode: null, image: "example/srtl:latest", startedAt: null, newerImage: false, updateNote: null }
  ];
  return base;
}

test("shows CPU and memory per stack and container, and the host's memory and swap", async ({ page }) => {
  await mockApi(page);
  await page.goto(`${baseUrl}/stacks`);
  const host = page.getByLabel("Host memory");
  await expect(host).toContainText("Memory 6.00 GB of 16.0 GB");
  await expect(host).toContainText("Swap 1.00 GB of 4.00 GB");
  const mediaRow = page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Media server" });
  await expect(mediaRow.locator(".stack-usage")).toHaveCount(2);
  await expect(mediaRow.locator(".stack-usage").first()).toHaveText("12%256.0 MB of 2.00 GB");
  const srtlRow = page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Runs SRTL" });
  await expect(srtlRow.locator("td").nth(2)).toHaveText("-");
});

test("warns when the host is short of memory", async ({ page }) => {
  const tight = stats();
  tight.host = { memoryTotalBytes: 16 * gib, memoryUsedBytes: 15 * gib, swapTotalBytes: 4 * gib, swapUsedBytes: 3 * gib };
  await mockApi(page, { stats: tight });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByLabel("Host memory")).toHaveClass(/is-tight/);
});

test("opens a stack's logs without a password, switches containers, refreshes and auto-refreshes", async ({ page }) => {
  const mock = await mockApi(page, { stacks: withTwoSrtlContainers() });
  await page.goto(`${baseUrl}/stacks`);
  const srtlRow = page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Runs SRTL" });
  await srtlRow.getByRole("button", { name: "Logs" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const view = page.getByRole("region", { name: "Logs · SRTL" });
  const log = view.getByLabel("Logs of srtl-api-1");
  // 16:00 UTC is 11:00 in US Eastern.
  await expect(log).toContainText("12/14, 11:00:00  srtl-api-1 started");
  await expect(log).toContainText("a very long line without a time");
  await view.getByLabel("Container").selectOption("srtl-worker-1");
  await expect(view.getByLabel("Logs of srtl-worker-1")).toContainText("srtl-worker-1 started");
  await view.getByLabel("Lines").selectOption("2000");
  await expect.poll(() => mock.logReads.at(-1)).toBe("srtl srtl-worker-1 2000");
  const beforeRefresh = mock.logReads.length;
  await view.getByRole("button", { name: "Refresh" }).click();
  await expect.poll(() => mock.logReads.length).toBe(beforeRefresh + 1);
  await view.getByRole("checkbox", { name: "Auto-refresh" }).check();
  const beforeAuto = mock.logReads.length;
  await expect.poll(() => mock.logReads.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(beforeAuto + 2);
  await view.getByRole("button", { name: "Close" }).click();
  await expect(view).toHaveCount(0);
  const afterClose = mock.logReads.length;
  await page.waitForTimeout(3_500);
  expect(mock.logReads.length).toBe(afterClose);
  expect(mock).toHaveLength(0);
});

test("shows logs and usage on a phone screen without horizontal scrolling", async ({ page }) => {
  await mockApi(page, { stacks: withTwoSrtlContainers() });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByLabel("Host memory")).toBeVisible();
  const srtlRow = page.getByRole("table", { name: "Stacks" }).locator("tbody tr").filter({ hasText: "Runs SRTL" });
  await srtlRow.getByRole("button", { name: "Logs" }).click();
  const view = page.getByRole("region", { name: "Logs · SRTL" });
  await expect(view.getByLabel("Logs of srtl-api-1")).toContainText("srtl-api-1 started");
  await expect(view.getByRole("button", { name: "Refresh" })).toBeVisible();
  await expect(view.getByRole("checkbox", { name: "Auto-refresh" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const box = await view.getByLabel("Logs of srtl-api-1").boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});

test("says when the helper needs updating, and keeps working", async ({ page }) => {
  const command = "sudo curl -fsSL -o /usr/local/sbin/srtl-stack-helper https://example.test/srtl-stack-helper && sudo systemctl restart srtl-stack-helper";
  await mockApi(page, { stacks: state({ helper: { version: "1.2.0", protocol: 1, requiredVersion: "2.1.0", requiredProtocol: 2, upToDate: false, canUpdate: false, updateCommand: command, secretCommand: null } }) });
  await page.goto(`${baseUrl}/stacks`);
  await expect(page.getByText("The stack helper needs updating: version 1.2.0 is installed, 2.1.0 or newer is needed.")).toBeVisible();
  await expect(page.getByLabel("Update command")).toHaveText(command);
  await expect(page.getByRole("button", { name: "Copy command" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Stacks" }).locator("tbody tr")).toHaveCount(3);
});
