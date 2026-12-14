import { expect, test, type Page } from "@playwright/test";
import type { JoinInvite, JoinResult } from "../../src/shared/invitations";

const baseUrl = process.env.SRTL_E2E_BASE_URL;
test.skip(!baseUrl, "Set SRTL_E2E_BASE_URL to run browser checks.");

// A phone-sized screen: most people open an invite link on their phone.
test.use({ viewport: { width: 375, height: 760 }, hasTouch: true, isMobile: true });

const code = "AbCdEfGhIjKlMnOpQrStUv";

interface MockOptions {
  invite?: JoinInvite | null;
  result?: JoinResult;
  joinStatus?: number;
  joinError?: string;
}

async function mockJoinApi(page: Page, options: MockOptions = {}) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const seenCookies: string[] = [];
  let checks = 0;
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    posts.push({ path: url.pathname, body });
    const cookie = await route.request().headerValue("cookie");
    if (cookie) seenCookies.push(cookie);
    if (!url.pathname.startsWith("/api/join")) {
      // The join page must not call the admin API.
      await route.fulfill({ status: 500, json: { error: `unexpected ${url.pathname}` } });
      return;
    }
    if (url.pathname === "/api/join/invite") {
      if (options.invite === null) await route.fulfill({ status: 404, json: { error: "This invite link is not valid.", code: "invite_invalid" } });
      else await route.fulfill({ json: options.invite ?? { servers: ["jellyfin"] } });
    } else if (url.pathname === "/api/join/plex") {
      await route.fulfill({ json: { ticket: "t".repeat(32), authUrl: "about:blank", expiresAt: "2026-12-01T15:15:00.000Z" } });
    } else if (url.pathname === "/api/join/plex/check") {
      checks += 1;
      await route.fulfill({ json: checks > 1 ? { status: "authorized", username: "alex_03" } : { status: "waiting" } });
    } else if (url.pathname === "/api/join") {
      if (options.joinStatus) await route.fulfill({ status: options.joinStatus, json: { error: options.joinError ?? "Refused", code: "join_refused" } });
      else await route.fulfill({ json: options.result ?? { accounts: [{ kind: "jellyfin", username: "alex_03", pending: false }], getStarted: "" } });
    } else await route.fulfill({ status: 404, json: { error: "Not found" } });
  });
  return { posts, seenCookies };
}

async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test("creates a Jellyfin account and shows the Get started page", async ({ page }) => {
  const { posts, seenCookies } = await mockJoinApi(page, {
    result: {
      accounts: [{ kind: "jellyfin", username: "alex_03", pending: false }],
      getStarted: "# Welcome\nInstall the app.\n\n- [Jellyfin apps](https://jellyfin.example.com/apps)\n- <b>not bold</b>\n\n[bad](javascript:alert(1))"
    }
  });
  await page.goto(`${baseUrl}/join/${code}`);
  await expect(page.getByRole("heading", { name: "Join" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Plex" })).toHaveCount(0);
  const join = page.getByRole("button", { name: "Join" });
  await expect(join).toBeDisabled();
  await expectNoSideScroll(page);

  await page.getByLabel("Username").fill("alex_03");
  await page.getByLabel("Password", { exact: true }).fill("short");
  await expect(page.getByText("Use at least 8 characters for the password.")).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill("a-long-password");
  await page.getByLabel("Confirm password").fill("a-long-passwordx");
  await expect(page.getByText("The passwords do not match.")).toBeVisible();
  await expect(join).toBeDisabled();
  await page.getByLabel("Confirm password").fill("a-long-password");
  await expect(join).toBeEnabled();
  await join.tap();

  await expect(page.getByRole("heading", { name: "You're in" })).toBeVisible();
  await expect(page.getByText("alex_03", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welcome" })).toBeVisible();
  const appLink = page.getByRole("link", { name: "Jellyfin apps" });
  await expect(appLink).toHaveAttribute("href", "https://jellyfin.example.com/apps");
  await expect(appLink).toHaveAttribute("rel", "noopener noreferrer");
  // Markup in the text is shown as text, and a script link is never a link.
  await expect(page.getByText("<b>not bold</b>")).toBeVisible();
  await expect(page.locator("b")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "bad" })).toHaveCount(0);
  await expectNoSideScroll(page);

  const joinPost = posts.find((post) => post.path === "/api/join");
  expect(joinPost?.body).toEqual({ code, jellyfin: { username: "alex_03", password: "a-long-password" } });
  expect(posts.every((post) => post.body.code === code)).toBe(true);
  expect(seenCookies).toEqual([]);
});

test("signs in with Plex, then joins both servers", async ({ page }) => {
  const { posts } = await mockJoinApi(page, {
    invite: { servers: ["jellyfin", "plex"] },
    result: {
      accounts: [{ kind: "jellyfin", username: "alex_03", pending: false }, { kind: "plex", username: "alex_03", pending: true }],
      getStarted: ""
    }
  });
  await page.goto(`${baseUrl}/join/${code}`);
  await expect(page.getByRole("heading", { name: "Plex" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Jellyfin" })).toBeVisible();

  const popup = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Sign in with Plex" }).tap();
  await (await popup).close();
  await expect(page.getByText("Waiting for Plex…")).toBeVisible();
  await expect(page.getByText("Signed in as")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("alex_03", { exact: true })).toBeVisible();

  await page.getByLabel("Username").fill("alex_03");
  await page.getByLabel("Password", { exact: true }).fill("a-long-password");
  await page.getByLabel("Confirm password").fill("a-long-password");
  await page.getByRole("button", { name: "Join" }).tap();

  await expect(page.getByRole("heading", { name: "You're in" })).toBeVisible();
  await expect(page.getByText("Accept the invite in Plex to finish.")).toBeVisible();
  await expectNoSideScroll(page);
  const joinPost = posts.find((post) => post.path === "/api/join");
  expect(joinPost?.body).toEqual({ code, plexTicket: "t".repeat(32), jellyfin: { username: "alex_03", password: "a-long-password" } });
});

test("shows only a short message for a link that does not work", async ({ page }) => {
  await mockJoinApi(page, { invite: null });
  await page.goto(`${baseUrl}/join/${code}`);
  await expect(page.getByRole("alert")).toHaveText("This invite link is not valid.");
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("textbox")).toHaveCount(0);
});

test("keeps the form when the server refuses the join", async ({ page }) => {
  await mockJoinApi(page, { joinStatus: 409, joinError: "That username is taken. Pick another." });
  await page.goto(`${baseUrl}/join/${code}`);
  await page.getByLabel("Username").fill("alex_03");
  await page.getByLabel("Password", { exact: true }).fill("a-long-password");
  await page.getByLabel("Confirm password").fill("a-long-password");
  await page.getByRole("button", { name: "Join" }).tap();
  await expect(page.getByRole("alert")).toHaveText("That username is taken. Pick another.");
  await expect(page.getByLabel("Username")).toHaveValue("alex_03");
  await expect(page.getByRole("button", { name: "Join" })).toBeEnabled();
});
