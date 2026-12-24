import { expect, test } from "@playwright/test";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");

const timestamp = new Date().toISOString();
const options = { scanSymlinks: false, scanLocal: true, scanRemote: false, symlinkSections: [], localSections: ["movies"] };
const job = {
  id: 930001,
  type: "scan",
  status: "failed",
  createdAt: timestamp,
  startedAt: timestamp,
  finishedAt: timestamp,
  options,
  progress: { options, stage: "failed", message: "Local storage looks unmounted or empty; scan stopped", emptiedStorage: ["local"] }
};

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`asks before storage counts as emptied on purpose, at ${viewport.width} pixels`, async ({ page }, testInfo) => {
    const scans: unknown[] = [];
    await page.setViewportSize(viewport);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      let body: unknown = {};
      if (pathname === "/api/auth/me") body = { setupRequired: false, authenticated: true, user: { id: 1, username: "integration-test", role: "owner", mustChangePassword: false } };
      else if (pathname === "/api/system/path-migration") body = { status: "ready", blocking: false, activePaths: {}, detectedPaths: {}, environmentErrors: [], changes: [], migration: null };
      else if (pathname === "/api/onboarding") body = { required: false, phase: "completed" };
      else if (pathname === "/api/settings/user-preferences") body = { timeFormat: "24h", autoOpenTaskStatus: false, recentJobsCompletedWindowMinutes: 1440 };
      else if (pathname === "/api/settings/sections") body = { sections: ["movies"], sectionTitles: { movies: "Movies" }, sectionTypes: { movies: "movies" } };
      else if (pathname === "/api/settings/paths") body = { symlinkDir: "/links", localDir: "/local", remoteDir: "/remote" };
      else if (pathname === "/api/settings/scan") body = options;
      else if (pathname === "/api/settings/audit") body = { sections: [], targets: ["local", "remote"] };
      else if (pathname === "/api/settings/storage-locations") body = { locations: [{ key: "location_1", rootType: "local", displayName: "Primary", path: "/local" }, { key: "location_2", rootType: "remote", displayName: "Archive", path: "/remote" }] };
      else if (pathname === "/api/inventory/scan-timestamps") body = { symlinkSections: {}, localSections: {}, remoteRoot: null };
      else if (pathname === "/api/sections") body = [];
      else if (pathname === "/api/system/version") {
        const release = { latestVersion: "0.1.4-beta.1", updateAvailable: false, status: "up_to_date", releaseUrl: null };
        body = { currentVersion: "0.1.4-beta.1", currentChannel: "beta", currentChannelLabel: "Beta", stable: { ...release, channel: "stable" }, beta: { ...release, channel: "beta" }, ...release };
      } else if (pathname === `/api/jobs/${job.id}`) body = job;
      else if (pathname === "/api/jobs/page") body = { jobs: [job], hasMore: false, nextOffset: 1 };
      else if (pathname === "/api/jobs") body = [job];
      else if (pathname === "/api/scans" && route.request().method() === "POST") {
        scans.push(route.request().postDataJSON());
        body = { jobId: 930002, jobIds: [930002] };
      }
      await route.fulfill({ json: body });
    });
    await page.goto(`${baseUrl}/library`);
    const action = page.getByRole("button", { name: "Emptied on purpose", exact: true }).first();
    await action.click();
    const dialog = page.getByRole("dialog", { name: "Was Primary storage emptied on purpose?" });
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await testInfo.attach("dialog", { body: await page.screenshot({ path: testInfo.outputPath("dialog.png") }), contentType: "image/png" });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await action.click();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(scans).toEqual([]);

    await action.click();
    await dialog.getByRole("button", { name: "Emptied on purpose", exact: true }).click();
    await expect(page.getByText("Scan job #930002 queued.").first()).toBeVisible();
    expect(scans).toEqual([expect.objectContaining({ scanLocal: true, confirmEmptyStorage: ["local"] })]);
  });
}
