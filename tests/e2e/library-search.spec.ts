import { expect, test, type Page, type Route } from "@playwright/test";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");

const timestamp = "2026-07-29T21:20:00.000Z";
const titles = ["Alpha Bravo", "Alpine Charlie", "Delta Echo"];
const pageSize = 2;

interface SearchCall {
  search: string;
  offset: number;
}

/** A work list of four files per title, served two at a time. `hold` keeps a page from being answered. */
async function openWorkList(page: Page, hold: (call: SearchCall) => boolean = () => false) {
  const calls: SearchCall[] = [];
  const cancelled: SearchCall[] = [];
  const links = titles.flatMap((title, index) =>
    [1, 2, 3, 4].map((part) => ({
      id: index * 10 + part,
      section: "movies",
      itemName: title,
      relativePath: `${title}/${title} part ${part}.mkv`,
      linkPath: `/mnt/links/movies/${title}/${title} part ${part}.mkv`,
      targetPath: `/mnt/remote/${title} part ${part}.mkv`,
      kind: "remote",
      targetExists: true,
      isMedia: true,
      storagePolicy: "unassigned",
      resolvedStorageFileId: null,
      sizeBytes: 100,
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
      lastChangedAt: timestamp,
      missingSince: null,
      updatedAt: timestamp
    }))
  );
  const counts = { totalLinks: 12, remoteLinks: 12, localLinks: 0, brokenLinks: 0, otherLinks: 0, nonMediaLinks: 0, actionableRemoteLinks: 0, actionableLocalLinks: 0, assignedRemoteLinks: 0, unassignedRemoteLinks: 12, unassignedLocalLinks: 0 };
  const files = { localFiles: 0, remoteFiles: 0, actionableRemoteFiles: 0, actionableLocalFiles: 0, assignedRemoteFiles: 0, unassignedRemoteFiles: 0, unassignedLocalFiles: 0, localOrphanFiles: 0, remoteOrphanFiles: 0, missingLinks: 0, missingLocalFiles: 0, missingRemoteFiles: 0 };
  const release = { latestVersion: null, updateAvailable: false, status: "unavailable", releaseUrl: null, releaseNotes: null, message: "Unavailable" };
  const answers: Record<string, unknown> = {
    "/api/auth/me": { setupRequired: false, authenticated: true, user: { id: 1, username: "admin", role: "owner", mustChangePassword: false } },
    "/api/system/path-migration": { status: "ready", blocking: false, activePaths: {}, detectedPaths: {}, environmentErrors: [], changes: [], migration: null },
    "/api/onboarding": { required: false, phase: "completed" },
    "/api/settings/user-preferences": { timeFormat: "12h", autoOpenTaskStatus: false, recentJobsCompletedWindowMinutes: 1440 },
    "/api/settings/storage-locations": { locations: [{ key: "location_1", rootType: "local", displayName: "Local", path: "/mnt/local" }, { key: "location_2", rootType: "remote", displayName: "Remote", path: "/mnt/remote" }] },
    "/api/system/version": { currentVersion: "0.1.3-beta.3", currentChannel: "beta", currentChannelLabel: "Beta", stable: { channel: "stable", ...release }, beta: { channel: "beta", ...release }, latestVersion: null, updateAvailable: false, status: "unavailable", releaseUrl: null, checkedAt: timestamp, message: "Unavailable" },
    "/api/settings/sections": { sections: ["movies"], sectionTitles: { movies: "Movies" }, sectionTypes: { movies: "movies" } },
    "/api/settings/paths": { symlinkDir: "/mnt/links", localDir: "/mnt/local", remoteDir: "/mnt/remote" },
    "/api/settings/scan": { scanSymlinks: true, scanLocal: false, scanRemote: false, symlinkSections: ["movies"], localSections: [] },
    "/api/settings/audit": { sections: ["movies"], targets: ["local", "remote"] },
    "/api/sections": [{ section: "movies", title: "Movies", type: "movies", itemCount: 12, seasonCount: 0, episodeCount: 0, ...counts }],
    "/api/inventory/summary": { ...counts, ...files },
    "/api/inventory/scan-timestamps": { symlinkSections: { movies: timestamp }, localSections: { movies: null }, remoteRoot: null },
    "/api/jobs": []
  };
  await page.route("**/api/**", async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/media-links/page") return route.fulfill({ json: answers[url.pathname] ?? {} });
    const call = { search: url.searchParams.get("search") ?? "", offset: Number(url.searchParams.get("offset")) };
    calls.push(call);
    if (hold(call)) return;
    const matching = links.filter((link) => link.itemName.toLowerCase().includes(call.search.toLowerCase()));
    const rows = matching.slice(call.offset, call.offset + pageSize);
    await route.fulfill({ json: { rows, total: matching.length, limit: pageSize, offset: call.offset, hasMore: call.offset + rows.length < matching.length } });
  });
  page.on("requestfailed", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/media-links/page") cancelled.push({ search: url.searchParams.get("search") ?? "", offset: Number(url.searchParams.get("offset")) });
  });
  await page.goto(`${baseUrl}/library`);
  await page.getByRole("button", { name: /^movies: 12 .* need a storage policy$/i }).click();
  await expect(rowsOf(page)).toHaveCount(12);
  calls.length = 0;
  return { calls, cancelled };
}

const rowsOf = (page: Page) => page.locator(".actionable-panel-body tbody tr");

test("typing in the work search asks once, for the whole word, and loads every page of it", async ({ page }) => {
  const { calls } = await openWorkList(page);
  await page.getByPlaceholder("Search work").pressSequentially("alpha", { delay: 40 });
  await expect(rowsOf(page)).toHaveCount(4);
  expect(calls).toEqual([{ search: "alpha", offset: 0 }, { search: "alpha", offset: 2 }]);

  // Clearing the box shows the whole list again.
  await page.getByPlaceholder("Search work").fill("");
  await expect(rowsOf(page)).toHaveCount(12);
});

test("a newer work search cancels the one before it, with the pages it had left", async ({ page }) => {
  // The second page of "alp" is never answered.
  const { calls, cancelled } = await openWorkList(page, (call) => call.search === "alp" && call.offset === 2);
  const search = page.getByPlaceholder("Search work");
  await search.pressSequentially("alp");
  await expect.poll(() => calls).toEqual([{ search: "alp", offset: 0 }, { search: "alp", offset: 2 }]);

  await search.pressSequentially("ine");
  await expect(rowsOf(page)).toHaveCount(4);
  await expect(page.getByRole("checkbox", { name: /^Select Alpine Charlie/ })).toHaveCount(4);
  expect(cancelled).toEqual([{ search: "alp", offset: 2 }]);
  expect(calls.slice(2)).toEqual([{ search: "alpine", offset: 0 }, { search: "alpine", offset: 2 }]);
});

test("closing the work list cancels a search that is still loading", async ({ page }) => {
  const { calls, cancelled } = await openWorkList(page, (call) => call.search === "delta" && call.offset === 2);
  await page.getByPlaceholder("Search work").fill("delta");
  await expect.poll(() => calls).toHaveLength(2);
  await page.getByRole("button", { name: "Close work list" }).click();
  await expect(page.getByPlaceholder("Search work")).toHaveCount(0);
  await expect.poll(() => cancelled).toEqual([{ search: "delta", offset: 2 }]);
});
