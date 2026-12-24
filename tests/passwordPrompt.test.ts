import type { FastifyReply, FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passwordHashing, type ActiveSession } from "../src/server/auth";
import type { Db } from "../src/server/db/database";
import { FailureThrottle } from "../src/server/loginThrottle";
import { PasswordPrompt, passwordPromptPolicy } from "../src/server/passwordPrompt";

const events = vi.hoisted((): string[] => []);
vi.mock("../src/server/securityEvents", () => ({ recordSecurityEvent: async (_db: unknown, event: { event: string }) => { events.push(event.event); } }));

const request = {} as FastifyRequest;
const session = (id: number) => ({ id, userId: 1, username: "alex_03" }) as ActiveSession;

describe("password prompt", () => {
  let now = 1_000_000;
  let headers: Record<string, string>;
  let prompt: PasswordPrompt;
  const reply = { header: (name: string, value: string) => { headers[name] = value; } } as unknown as FastifyReply;
  const ask = (password: string, id = 1) => prompt.verify(request, reply, session(id), password, "stored");

  beforeEach(() => {
    events.length = 0;
    headers = {};
    now = 1_000_000;
    prompt = new PasswordPrompt({} as Db, new FailureThrottle(passwordPromptPolicy, 100, () => now));
    vi.spyOn(passwordHashing, "verify").mockImplementation(async (password) => password === "right");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("locks after five wrong passwords and opens again by itself", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) expect(await ask("wrong")).toBe(false);
    await expect(ask("right")).rejects.toMatchObject({ statusCode: 429, code: "password_prompt_locked", message: "Too many wrong passwords. Try again in 30 seconds." });
    expect(headers["Retry-After"]).toBe("30");
    expect(events).toEqual([...Array<string>(5).fill("reauthentication_failed"), "reauthentication_locked"]);
    now += 30_000;
    expect(await ask("wrong")).toBe(false);
    await expect(ask("right")).rejects.toThrow("Try again in 1 minute.");
    now += 60_000;
    expect(await ask("right")).toBe(true);
    // The right password starts the count over.
    for (let attempt = 0; attempt < 4; attempt += 1) expect(await ask("wrong")).toBe(false);
    expect(await ask("right")).toBe(true);
  });

  it("never waits longer than 15 minutes, and forgets after an hour", async () => {
    for (let round = 0; round < 20; round += 1) {
      await ask("wrong").catch(() => undefined);
      now += 15 * 60_000;
    }
    expect(await ask("wrong")).toBe(false);
    now += 60 * 60_000;
    for (let attempt = 0; attempt < 4; attempt += 1) expect(await ask("wrong")).toBe(false);
    expect(await ask("right")).toBe(true);
  });

  it("keeps each sign-in's count apart", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) await ask("wrong", 1);
    await expect(ask("right", 1)).rejects.toMatchObject({ statusCode: 429 });
    expect(await ask("right", 2)).toBe(true);
  });

  it("checks no more passwords than allowed when many are sent at once", async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => ask("wrong")));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    expect(passwordHashing.verify).toHaveBeenCalledTimes(5);
  });

  it("does not count a check that could not run", async () => {
    vi.mocked(passwordHashing.verify).mockRejectedValue(new Error("out of memory"));
    for (let attempt = 0; attempt < 8; attempt += 1) await expect(ask("right")).rejects.toThrow("out of memory");
    vi.mocked(passwordHashing.verify).mockResolvedValue(true);
    expect(await ask("right")).toBe(true);
  });
});
