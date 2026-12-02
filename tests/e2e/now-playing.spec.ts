import { expect, test, type Page } from "@playwright/test";
import type { MediaServer } from "../../src/shared/mediaServers";
import type { NowPlayingGeoDatabaseStatus, NowPlayingHostEvent, NowPlayingMediaInfo, NowPlayingServerState, NowPlayingSnapshot, NowPlayingStream } from "../../src/shared/nowPlaying";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");

const connectedServers: MediaServer[] = [
  { id: "plex1", kind: "plex", name: "Home Plex", url: "http://media.example.com:32400", hasToken: true, prefixMappings: [], machineIdentifier: "m1", accountName: "alex_03", version: "1.43.0", lastCheckedAt: "2026-11-02T10:00:00.000Z", lastError: null },
  { id: "jf1", kind: "jellyfin", name: "Jellyfin", url: "http://media.example.com:8096", hasToken: true, prefixMappings: [], machineIdentifier: null, accountName: null, version: "10.10.3", lastCheckedAt: "2026-11-02T10:00:00.000Z", lastError: null }
];

const media = (overrides: Partial<NowPlayingMediaInfo>): NowPlayingMediaInfo => ({ container: "mkv", videoCodec: "h264", resolution: "1080p", width: 1920, height: 1080, dynamicRange: "SDR", audioCodec: "eac3", audioChannels: 6, bitrateKbps: 12000, ...overrides });

function stream(overrides: Partial<NowPlayingStream> & Pick<NowPlayingStream, "sessionKey" | "title" | "playMethod">): NowPlayingStream {
  const serverId = overrides.serverId ?? "plex1";
  return {
    id: `${serverId}:${overrides.sessionKey}`, serverId, serverKind: serverId === "jf1" ? "jellyfin" : "plex", serverName: serverId === "jf1" ? "Jellyfin" : "Home Plex",
    user: { id: "1", name: "alex_03" }, mediaType: "movie", grandparentTitle: null, episodeLabel: null, year: 2021, posterUrl: `/api/now-playing/poster/${"p".repeat(31)}${overrides.sessionKey.slice(-1)}`,
    player: { name: "Living Room", device: "SHIELD", platform: "Android", product: "Plex for Android (TV)", version: "10.0" },
    state: "playing", positionMs: 600_000, durationMs: 7_200_000, bufferedMs: null, reportedAt: new Date().toISOString(),
    videoDecision: "directPlay", audioDecision: "directPlay", subtitle: null, source: media({}), output: null, transcode: null,
    bandwidth: { kbps: 12_500, kind: "nominal" }, network: { location: "lan", ip: "192.168.1.40", relayed: false, secure: true, geo: null },
    srtl: { status: "local", locationName: "Home NAS", policy: "location_1" }, stop: { available: true, reason: null },
    ...overrides
  };
}

function streams(plexPass: boolean): NowPlayingStream[] {
  const plexStop = plexPass ? { available: true, reason: null } : { available: false, reason: "Stopping Plex streams needs an active Plex Pass on the server owner's account." };
  return [
    stream({
      sessionKey: "15", bufferedMs: 3_600_000, title: "The Fifth One", mediaType: "episode", grandparentTitle: "Example Show", episodeLabel: "S02E05", playMethod: "transcode", user: { id: "7", name: "sam" },
      videoDecision: "transcode", audioDecision: "transcode", source: media({ videoCodec: "hevc", resolution: "4K", dynamicRange: "HDR10", audioCodec: "truehd", audioChannels: 8 }),
      output: media({ container: "mp4", audioCodec: "aac", audioChannels: 2, bitrateKbps: 10_000 }), subtitle: { decision: "burn", codec: "pgs", language: "English" },
      transcode: { engine: "hardware", hardwareDecode: "nvdec", hardwareEncode: "nvenc", speed: 3.4, throttled: false, reasons: ["Subtitle burn-in", "Video codec hevc to h264"], reasonsDerived: true },
      bandwidth: { kbps: 10_500, kind: "nominal" }, network: { location: "wan", ip: "198.51.100.23", relayed: false, secure: true, geo: { city: "Example City", region: null, country: "Netherlands", code: "NL" } },
      srtl: { status: "remote", locationName: "Remote storage", policy: null }, stop: plexStop
    }),
    stream({
      sessionKey: "21", title: "Big Film", playMethod: "transcode", state: "paused", videoDecision: "copy", audioDecision: "transcode",
      source: media({ videoCodec: "hevc", resolution: "4K", dynamicRange: "Dolby Vision", audioCodec: "truehd", audioChannels: 8 }), output: media({ videoCodec: "hevc", resolution: "4K", dynamicRange: "Dolby Vision", audioCodec: "ac3" }),
      transcode: { engine: "cpu", hardwareDecode: null, hardwareEncode: null, speed: 0.6, throttled: true, reasons: ["Audio codec truehd to ac3"], reasonsDerived: true }, stop: plexStop
    }),
    stream({ sessionKey: "30", title: "Old Film", playMethod: "directStream", videoDecision: "copy", audioDecision: "copy", source: media({ container: "avi", videoCodec: "mpeg4", resolution: "SD" }), output: media({ videoCodec: "mpeg4", resolution: "SD" }), stop: plexStop }),
    stream({
      serverId: "jf1", sessionKey: "jf-session-1", title: "Example Movie", playMethod: "directPlay", user: { id: "u1", name: "alex_03" },
      player: { name: "Firefox", device: null, platform: null, product: "Jellyfin Web", version: "10.10.3" }, bandwidth: { kbps: 54_000, kind: "estimate" }
    })
  ];
}

function snapshot(plexPass: boolean): NowPlayingSnapshot {
  const servers: NowPlayingServerState[] = [
    { id: "plex1", name: "Home Plex", kind: "plex", status: "live", message: null, transport: "socket", plexPass, bandwidth: { lanBps: 1_500_000, wanBps: 1_300_000 }, resources: { hostCpu: 21, processCpu: 9, hostMemory: 40, processMemory: 3 }, lastUpdatedAt: new Date().toISOString() },
    { id: "jf1", name: "Jellyfin", kind: "jellyfin", status: "live", message: null, transport: "socket", plexPass: null, bandwidth: null, resources: null, lastUpdatedAt: new Date().toISOString() }
  ];
  return {
    generatedAt: new Date().toISOString(), servers, streams: streams(plexPass),
    summary: { transcodeHardware: 1, transcodeCpu: 1, transcodeUnknown: 0, directStream: 1, directPlay: 1, paused: 1, totalKbps: 77_000, totalIsEstimate: true }
  };
}

function host(): NowPlayingHostEvent {
  const start = Date.now() - 30 * 3000;
  return {
    info: { networkScope: "host", interfaces: ["ens18"], gpuAvailable: true, sampleIntervalMs: 3000 },
    samples: Array.from({ length: 30 }, (_value, index) => ({
      at: new Date(start + index * 3000).toISOString(), cpuPercent: 20 + (index % 7) * 3, memoryUsedBytes: 6 * 1024 ** 3, memoryTotalBytes: 16 * 1024 ** 3,
      networkInBps: index ? 4_000_000 + index * 10_000 : null, networkOutBps: index ? 2_500_000 : null,
      gpus: [{ index: 0, name: "NVIDIA RTX A2000 12GB", utilization: 18, encoder: 31, decoder: 22, memoryUsedMb: 1400, memoryTotalMb: 12282, encoderSessions: 1, temperatureC: 50 }]
    }))
  };
}

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

// What the server's restricted view sends a moderator: no address, and no location field at all.
function restrictedSnapshot(value: NowPlayingSnapshot): NowPlayingSnapshot {
  return {
    ...value,
    streams: value.streams.map((stream) => {
      const { geo: _geo, ...network } = stream.network;
      return { ...stream, network: { ...network, ip: null } } as unknown as NowPlayingSnapshot["streams"][number];
    })
  };
}

async function fixture(page: Page, options: { servers?: MediaServer[]; plexPass?: boolean; moderator?: boolean; transform?: (value: NowPlayingSnapshot) => NowPlayingSnapshot; geoDatabase?: NowPlayingGeoDatabaseStatus } = {}) {
  const stops: unknown[] = [];
  const geoDatabaseRequests: Array<{ method: string; body: unknown }> = [];
  let geoDatabase: NowPlayingGeoDatabaseStatus = options.geoDatabase ?? {
    database: { source: "bundled", edition: "2026-11-28", builtAt: "2026-11-27T15:50:30.000Z", type: "GeoLite2-City" },
    expired: null, maxAgeDays: 35, lastCheckedAt: null, lastUpdatedAt: null, lastAttemptAt: null, lastError: null, checking: false
  };
  let preferences: Record<string, unknown> = { timeFormat: "24h", autoOpenTaskStatus: false, recentJobsCompletedWindowMinutes: 1440, nowPlayingHiddenServers: [] };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    let response: unknown = [];
    if (url.pathname === "/api/now-playing/events") {
      const base = (options.transform ?? ((value: NowPlayingSnapshot) => value))(snapshot(options.plexPass ?? true));
      const body = `retry: 600000\n\nevent: sessions\ndata: ${JSON.stringify(options.moderator ? restrictedSnapshot(base) : base)}\n\nevent: host\ndata: ${JSON.stringify(host())}\n\n`;
      await route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }, body });
      return;
    }
    if (url.pathname.startsWith("/api/now-playing/poster/")) {
      await route.fulfill({ status: 200, contentType: "image/png", body: pixel });
      return;
    }
    if (url.pathname === "/api/auth/me") response = { setupRequired: false, authenticated: true, user: { id: 1, username: "integration-test", role: options.moderator ? "moderator" : "owner", mustChangePassword: false } };
    else if (url.pathname === "/api/system/path-migration") response = { status: "ready", blocking: false, activePaths: {}, detectedPaths: {}, environmentErrors: [], changes: [], migration: null };
    else if (url.pathname === "/api/onboarding") response = { required: false, phase: "completed" };
    else if (url.pathname === "/api/settings/storage-locations") response = { locations: [{ key: "location_1", rootType: "local", displayName: "Home NAS", path: "/local" }, { key: "location_2", rootType: "remote", displayName: "Remote storage", path: "/remote" }] };
    else if (url.pathname === "/api/settings/user-preferences") {
      if (request.method() === "PUT") preferences = request.postDataJSON() as Record<string, unknown>;
      response = preferences;
    }
    else if (url.pathname === "/api/system/version") {
      const release = { latestVersion: "0.1.4-beta.3", updateAvailable: false, status: "up_to_date", releaseUrl: null };
      response = { currentVersion: "0.1.4-beta.3", currentChannel: "beta", currentChannelLabel: "Beta", stable: { ...release, channel: "stable" }, beta: { ...release, channel: "beta" }, ...release };
    } else if (url.pathname === "/api/media-servers") response = { servers: options.servers ?? connectedServers, limit: 10 };
    else if (url.pathname === "/api/now-playing/settings") response = { geoLookup: true };
    else if (url.pathname === "/api/now-playing/geo-database") {
      geoDatabaseRequests.push({ method: request.method(), body: null });
      response = geoDatabase;
    } else if (url.pathname === "/api/now-playing/geo-database/check") {
      geoDatabaseRequests.push({ method: request.method(), body: null });
      geoDatabase = { ...geoDatabase, lastAttemptAt: "2026-12-01T15:00:00.000Z", lastError: "GitHub could not be reached (ENOTFOUND)." };
      response = { result: "failed", status: geoDatabase };
    }
    else if (url.pathname === "/api/now-playing/stop") {
      stops.push(request.postDataJSON());
      response = { result: "stopped", message: "The stream has stopped." };
    }
    await route.fulfill({ status: 200, json: response });
  });
  return { stops, geoDatabaseRequests, preferences: () => preferences };
}

async function openNowPlaying(page: Page) {
  await page.goto(`${baseUrl}/now-playing`);
  await expect(page.getByRole("heading", { name: "Now Playing", level: 1 })).toBeVisible();
}

test("asks for a media server when none is connected", async ({ page }) => {
  await fixture(page, { servers: [{ ...connectedServers[0]!, hasToken: false }] });
  await openNowPlaying(page);
  const empty = page.getByRole("status", { name: "No media server connected" });
  await expect(empty).toBeVisible();
  await expect(empty.getByRole("link", { name: "Open Media servers" })).toHaveAttribute("href", "/settings/media-servers");
  await expect(page.getByRole("region", { name: "Quick glance" })).toHaveCount(0);
});

test("pins the quick-glance strip with stream pills and host cards", async ({ page }) => {
  await fixture(page);
  await openNowPlaying(page);
  const strip = page.getByRole("region", { name: "Quick glance" });
  await expect(page.locator(".page-header")).toHaveCount(0);
  await expect(strip.locator(".np-pill").first()).toHaveAttribute("aria-label", "Streams: 4");
  await expect(strip.locator(".np-pill").last()).toHaveAttribute("aria-label", "Bandwidth (est.): ≈ 77.0 Mbps");
  for (const label of ["Streams: 4", "HW transcode: 1", "CPU transcode: 1", "Direct stream: 1", "Direct play: 1", "Bandwidth (est.): ≈ 77.0 Mbps", "Paused: 1"]) {
    await expect(strip.getByLabel(label, { exact: true })).toBeVisible();
  }
  await expect(strip.getByRole("region", { name: "CPU" })).toContainText("Plex reports host 21%");
  await expect(strip.getByRole("region", { name: "RAM" })).toContainText("6.0 GB of 16.0 GB");
  const network = strip.getByRole("region", { name: "Network (host total)" });
  await expect(network).toContainText("Plex streaming: LAN 12.0 Mbps · WAN 10.4 Mbps");
  await expect(strip.getByRole("region", { name: "NVIDIA RTX A2000 12GB" })).toContainText("1 enc sessions");
  await expect(strip.getByRole("img", { name: "CPU over the last few minutes" })).toBeVisible();

  // The strip stays at the top of the viewport while the cards scroll beneath it.
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.mouse.wheel(0, 2000);
  await expect.poll(async () => Math.round((await strip.boundingBox())?.y ?? -1)).toBe(0);
});

test("shows one card per stream with play method, source badge, and details", async ({ page }) => {
  await fixture(page);
  await openNowPlaying(page);
  const cards = page.getByRole("article");
  await expect(cards).toHaveCount(4);
  const hw = page.getByRole("article", { name: "Example Show — sam" });
  await expect(hw).toContainText("S02E05 · The Fifth One");
  // Cards start folded: one line with the play method, bandwidth and quality.
  await expect(hw.locator(".np-summary-line")).toHaveText("Transcode (HW)10.5 Mbps · 4K → 1080p");
  const details = hw.locator(".np-details");
  await expect(details).toBeHidden();
  const toggle = hw.getByRole("button", { name: "Stream details" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(hw.locator(".np-summary-line")).toHaveCount(0);
  await expect(details).toBeVisible();
  await expect(details).toContainText("Transcode (HW)");
  await expect(details).toContainText("HEVC 4K HDR10 → H.264 1080p");
  await expect(details).toContainText("burned in");
  await expect(details).toContainText("GPU (nvdec decode, nvenc encode) · 3.4x");
  await expect(details).toContainText("Why (derived)");
  await expect(hw).toContainText("Remote storage");
  // The bottom row holds the user, the server and the location; the address only shows in a tooltip.
  const footer = hw.locator(".np-card-footer");
  await expect(footer).toContainText("sam");
  // One server of each kind: the icon stands alone and its tooltip names the server.
  const server = footer.locator(".np-footer-server").getByRole("button", { name: /Home Plex/ });
  await server.focus();
  await expect(footer.locator(".np-footer-server").getByRole("tooltip")).toHaveText("Home Plex");
  await server.blur();
  const location = footer.getByRole("button", { name: "WAN · Example City, Netherlands" });
  const tooltip = footer.locator(".np-footer-location").getByRole("tooltip");
  await expect(tooltip).toBeHidden();
  await location.focus();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText("Client IP 198.51.100.23");
  await expect(location).toHaveAccessibleDescription("Client IP 198.51.100.23");
  // The bar shows what the transcoder has ready behind the played part; time left opens the total and the end time.
  await expect(hw.locator(".np-progress-buffer")).toHaveAttribute("style", /width: 50%/);
  await expect(hw.getByRole("progressbar", { name: "Playback position" })).toHaveAttribute("title", /^Transcoded to 1:00:00, /);
  const timeLeft = hw.locator(".np-time-left .text-tooltip-trigger");
  await expect(timeLeft).toHaveText(/^-1:(49:\d\d|50:00)$/);
  await timeLeft.focus();
  await expect(hw.locator(".np-time-left").getByRole("tooltip")).toBeVisible();
  await expect(hw.locator(".np-time-left").getByRole("tooltip")).toContainText("Total 2:00:00");
  await expect(hw.locator(".np-time-left").getByRole("tooltip")).toContainText(/Ends at \d{1,2}:\d\d/);
  await timeLeft.blur();
  // The choice survives a reload within the session.
  await page.reload();
  await expect(page.getByRole("article", { name: "Example Show — sam" }).getByRole("button", { name: "Stream details" })).toHaveAttribute("aria-expanded", "true");
  const cpu = page.getByRole("article", { name: "Big Film — alex_03" });
  await expect(cpu.locator(".np-summary-line")).toHaveText("Transcode (CPU)12.5 Mbps · 4K");
  await expect(cpu).toContainText("Paused");
  await cpu.getByRole("button", { name: "Stream details" }).click();
  await expect(cpu.locator(".np-details")).toContainText("throttled");
  await expect(cpu.locator(".np-details")).toContainText("(paused, not counted)");
  await expect(page.getByRole("article", { name: "Old Film — alex_03" }).locator(".np-summary-line")).toHaveText("Direct stream12.5 Mbps · SD");
  const direct = page.getByRole("article", { name: "Example Movie — alex_03" });
  await expect(direct.locator(".np-summary-line")).toHaveText("Direct play≈ 54.0 Mbps · 1080p");
  await expect(direct).toContainText("Home NAS");
  // Direct play has nothing to prepare, so its bar has no buffered part.
  await expect(direct.locator(".np-progress-buffer")).toHaveCount(0);
  await expect(direct.locator(".np-card-footer")).toContainText("LAN");
  await expect(page.getByRole("list", { name: "Media servers" })).toContainText("Home Plex");
});

test("filters streams by server, with type icons, and keeps the choice", async ({ page }) => {
  const { preferences } = await fixture(page);
  await openNowPlaying(page);
  const list = page.getByRole("list", { name: "Media servers" });
  const plex = list.getByRole("button", { name: /Home Plex/ });
  const jellyfin = list.getByRole("button", { name: /Jellyfin/ });
  await expect(plex.getByRole("img", { name: "Plex" })).toBeVisible();
  await expect(jellyfin.getByRole("img", { name: "Jellyfin" })).toBeVisible();
  await expect(page.getByRole("article", { name: "Example Movie — alex_03" }).locator(".np-card-footer svg.server-kind-jellyfin")).toBeVisible();
  await expect(plex).toHaveAttribute("aria-pressed", "true");
  await expect(jellyfin).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("article")).toHaveCount(4);

  await jellyfin.focus();
  await page.keyboard.press("Enter");
  await expect(jellyfin).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("article")).toHaveCount(3);
  await expect(page.getByRole("article", { name: "Example Movie — alex_03" })).toHaveCount(0);
  // The only direct play was on Jellyfin: the total drops to 3 and a pill whose count is 0 is not shown.
  const strip = page.getByRole("region", { name: "Quick glance" });
  await expect(strip.getByLabel("Streams: 3", { exact: true })).toBeVisible();
  await expect(strip.getByLabel(/^Direct play:/)).toHaveCount(0);
  await expect.poll(() => preferences().nowPlayingHiddenServers).toEqual(["jf1"]);

  await page.reload();
  await expect(page.getByRole("list", { name: "Media servers" }).getByRole("button", { name: /Jellyfin/ })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("article")).toHaveCount(3);

  await page.getByRole("list", { name: "Media servers" }).getByRole("button", { name: /Home Plex/ }).click();
  await expect(page.getByRole("article")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "No servers selected" })).toBeVisible();
  // Host load is never filtered.
  await expect(page.getByRole("region", { name: "CPU" })).toBeVisible();
});

test("shows a moderator the viewer, with no address, location or Stop", async ({ page }) => {
  await fixture(page, { moderator: true });
  await openNowPlaying(page);
  const hw = page.getByRole("article", { name: "Example Show — sam" });
  await expect(hw.locator(".np-card-footer")).toContainText("sam");
  await expect(hw).toContainText("Transcode (HW)");
  await expect(hw).not.toContainText("198.51.100.23");
  await expect(hw.getByText("Address", { exact: true })).toHaveCount(0);
  // LAN or WAN only: no plex.tv location and no address tooltip.
  await expect(hw.locator(".np-location")).toHaveText("WAN");
  await expect(hw.getByRole("tooltip")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Example City");
  await expect(page.locator("body")).not.toContainText("Netherlands");
  await expect(page.getByRole("button", { name: "Terminate the stream" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("192.168.1.40");
});

test("shows the bundled location database with attribution, and a failed check", async ({ page }) => {
  const { geoDatabaseRequests } = await fixture(page);
  await openNowPlaying(page);
  const panel = page.getByRole("region", { name: "GeoLite2 City database" });
  await expect(panel).toContainText("2026-11-28, bundled with SRTL");
  await expect(panel).toContainText("This product includes GeoLite Data created by MaxMind");
  await expect(panel.getByRole("link", { name: "maxmind.com" })).toHaveAttribute("href", "https://www.maxmind.com");
  await expect(panel.getByRole("textbox")).toHaveCount(0);
  await expect(panel).not.toContainText("License key");
  await panel.getByRole("button", { name: "Check now" }).click();
  await expect(panel.getByRole("alert")).toContainText("GitHub could not be reached (ENOTFOUND).");
  await expect(panel).toContainText("2026-11-28, bundled with SRTL");
  expect(geoDatabaseRequests.filter((entry) => entry.method !== "GET")).toEqual([{ method: "POST", body: null }]);
});

test("warns when the newest location database is past the age limit", async ({ page }) => {
  await fixture(page, {
    geoDatabase: {
      database: null,
      expired: { source: "bundled", edition: "2026-10-20", builtAt: "2026-10-19T15:00:00.000Z", type: "GeoLite2-City" },
      maxAgeDays: 35, lastCheckedAt: null, lastUpdatedAt: null, lastAttemptAt: "2026-12-01T15:00:00.000Z", lastError: "GitHub could not be reached.", checking: false
    }
  });
  await openNowPlaying(page);
  const panel = page.getByRole("region", { name: "GeoLite2 City database" });
  await expect(panel).toContainText("None in use");
  await expect(panel).toContainText("The newest copy (edition 2026-10-20) is more than 35 days old, so SRTL stopped using it");
  await expect(panel).toContainText("Locations come from plex.tv");
});

test("hides the location database panel from a moderator", async ({ page }) => {
  await fixture(page, { moderator: true });
  await openNowPlaying(page);
  await expect(page.getByRole("heading", { name: "Now Playing", level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "GeoLite2 City database" })).toHaveCount(0);
});

test("stops a stream after confirming an edited message", async ({ page }) => {
  const { stops } = await fixture(page);
  await openNowPlaying(page);
  await page.getByRole("article", { name: "Example Show — sam" }).getByRole("button", { name: "Terminate the stream" }).click();
  const dialog = page.getByRole("dialog", { name: "Stop sam's stream?" });
  await expect(dialog).toBeVisible();
  const message = dialog.getByRole("textbox");
  await expect(message).toHaveValue("This stream was stopped by the server administrator.");
  await message.fill("Server maintenance in 5 minutes.");
  await dialog.getByRole("button", { name: "Stop stream", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("The stream has stopped.");
  expect(stops).toEqual([{ serverId: "plex1", sessionKey: "15", message: "Server maintenance in 5 minutes." }]);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("hides Stop on Plex streams without Plex Pass", async ({ page }) => {
  await fixture(page, { plexPass: false });
  await openNowPlaying(page);
  await expect(page.getByRole("article")).toHaveCount(4);
  await expect(page.getByRole("article", { name: "Example Show — sam" }).getByRole("button", { name: "Terminate the stream" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Big Film — alex_03" }).getByRole("button", { name: "Terminate the stream" })).toHaveCount(0);
  // Jellyfin streams keep their Stop button.
  await expect(page.getByRole("article", { name: "Example Movie — alex_03" }).getByRole("button", { name: "Terminate the stream" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Media servers" })).toContainText("Stop needs Plex Pass");
});

const dupelixServer: MediaServer = { id: "dx1", kind: "dupelix", name: "Dupelix", url: "https://dupelix.example.com", hasToken: true, prefixMappings: [], machineIdentifier: null, accountName: null, version: "0.1.0 b1 (API revision 152)", lastCheckedAt: "2026-11-02T10:00:00.000Z", lastError: null };

// Dupelix pushes its sessions over its activity stream, so its normal state is Live; it polls while the stream is down.
const withDupelix = (status: "live" | "polling" = "live") => (value: NowPlayingSnapshot): NowPlayingSnapshot => {
  const dupelix = stream({
    serverId: "dx1", serverKind: "dupelix", serverName: "Dupelix", sessionKey: "9ef2cfab-bdeb-4fa0-8b9d-e0cefcbdff10", id: "dx1:9ef2cfab-bdeb-4fa0-8b9d-e0cefcbdff10",
    title: "Pilot", mediaType: "episode", episodeLabel: "S01E03", playMethod: "transcode", user: { id: "a1", name: "Sam (Kids)", signedInAs: "Jordan" },
    player: { name: "Chrome on Windows", device: "Chrome on Windows", platform: "web", product: null, version: null }, durationMs: null, bufferedMs: null,
    videoDecision: "transcode", audioDecision: null, source: media({ container: null, videoCodec: null, resolution: null, width: null, height: null, dynamicRange: null, audioCodec: null, audioChannels: null, bitrateKbps: null }),
    output: media({ container: null, videoCodec: "h264", resolution: "720p", width: null, height: 720, dynamicRange: "SDR", audioCodec: null, audioChannels: null, bitrateKbps: null }),
    transcode: { engine: "hardware", hardwareDecode: null, hardwareEncode: "h264_nvenc", speed: null, throttled: null, reasons: ["This browser cannot play HEVC."], reasonsDerived: false },
    bandwidth: { kbps: null, kind: "estimate" }, network: { location: null, ip: null, relayed: false, secure: null, geo: null },
    srtl: { status: "unknown", locationName: null, policy: null }, stop: { available: false, reason: "Stopping Dupelix streams needs the Dupelix permission \"Stop playback streams\" (activity.stop) on the API key in Settings > Media servers." }
  });
  return {
    ...value,
    servers: [...value.servers, { id: "dx1", name: "Dupelix", kind: "dupelix", status, message: null, transport: status === "live" ? "socket" : "poll", plexPass: null, bandwidth: null, resources: null, lastUpdatedAt: new Date().toISOString() }],
    streams: [...value.streams, dupelix],
    summary: { ...value.summary, transcodeHardware: value.summary.transcodeHardware + 1 }
  };
};

test("shows Dupelix streams next to Plex and Jellyfin, live like them, without Stop", async ({ page }) => {
  await fixture(page, { servers: [...connectedServers, dupelixServer], transform: withDupelix() });
  await openNowPlaying(page);
  await expect(page.getByRole("article")).toHaveCount(5);
  const servers = page.getByRole("list", { name: "Media servers" });
  const dupelix = servers.getByRole("listitem").filter({ hasText: "Dupelix" });
  await expect(dupelix.getByRole("img", { name: "Dupelix" })).toBeVisible();
  await expect(dupelix.locator(".np-server-status")).toHaveText("Live");
  await expect(dupelix).not.toContainText("checking every few seconds");
  const card = page.getByRole("article", { name: /Pilot/ });
  await expect(card).toContainText("Sam (Kids) · signed in as Jordan");
  await expect(card.locator(".np-footer-user dd")).toHaveAttribute("title", "Sam (Kids), signed in as Jordan");
  await expect(card).toContainText("Transcode (HW)");
  await expect(card.locator(".np-card-footer svg.server-kind-dupelix")).toBeVisible();
  await expect(card.getByRole("button", { name: "Terminate the stream" })).toHaveCount(0);
  // Plex and Jellyfin streams keep their Stop buttons.
  await expect(page.getByRole("article", { name: "Example Movie — alex_03" }).getByRole("button", { name: "Terminate the stream" })).toBeVisible();
});

test("says when a Dupelix server falls back to polling", async ({ page }) => {
  await fixture(page, { servers: [...connectedServers, dupelixServer], transform: withDupelix("polling") });
  await openNowPlaying(page);
  const dupelix = page.getByRole("list", { name: "Media servers" }).getByRole("listitem").filter({ hasText: "Dupelix" });
  await expect(dupelix.locator(".np-server-status")).toHaveText("Polling");
  await expect(dupelix).toContainText("no live connection, checking every few seconds");
  await expect(page.getByRole("article", { name: /Pilot/ })).toBeVisible();
});

test("fits a phone screen without horizontal scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await fixture(page);
  await page.goto(`${baseUrl}/now-playing`);
  await expect(page.getByRole("article")).toHaveCount(4);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // A tap on the location shows the client IP on screen, above the bottom navigation.
  const card = page.getByRole("article", { name: "Example Show — sam" });
  await card.getByRole("button", { name: "WAN · Example City, Netherlands" }).click();
  await expect(card.getByRole("tooltip")).toBeInViewport();
  await expect(card.getByRole("tooltip")).toHaveText("Client IP 198.51.100.23");
});
