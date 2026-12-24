import type { FastifyReply, FastifyRequest } from "fastify";
import { passwordHashing, type ActiveSession } from "./auth";
import type { Db } from "./db/database";
import { AppError } from "./errors";
import { FailureThrottle, type ThrottlePolicy } from "./loginThrottle";
import { recordSecurityEvent } from "./securityEvents";

/** Wrong passwords per sign-in before the prompt waits: 5, then 30 seconds doubling up to 15 minutes. */
export const passwordPromptPolicy: ThrottlePolicy = { freeAttempts: 5, baseLockMs: 30_000, maxLockMs: 15 * 60_000, resetAfterMs: 60 * 60_000 };

/**
 * The password prompt a signed-in person gets before a sensitive action. Every route that asks for it shares one
 * count of wrong passwords, so a stolen session cannot guess on each of them in turn.
 *
 * The count belongs to the session, not the account: a lock pauses only the prompt and only in that session. The
 * person stays signed in, everything else keeps working, and signing in again gives them a fresh prompt. Checks run
 * one after another and apart from sign-ins, so a flood of those does not stop it either.
 */
export class PasswordPrompt {
  private lastCheck: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: Db, private readonly throttle = new FailureThrottle(passwordPromptPolicy)) {}

  /** Checks the password. Throws 429 while the prompt is locked; false is a wrong password, already recorded. */
  async verify(request: FastifyRequest, reply: FastifyReply, session: ActiveSession, password: string, passwordHash: string, action?: string): Promise<boolean> {
    const key = String(session.id);
    const locked = this.throttle.retryAfterMs(key);
    if (locked > 0) {
      const seconds = Math.ceil(locked / 1000);
      reply.header("Retry-After", String(seconds));
      throw new AppError(`Too many wrong passwords. Try again in ${seconds < 60 ? `${seconds} second${seconds === 1 ? "" : "s"}` : `${Math.ceil(seconds / 60)} minute${seconds <= 60 ? "" : "s"}`}.`, 429, { code: "password_prompt_locked" });
    }
    // Counted as wrong before it is checked, so attempts sent together cannot all slip past the lock.
    const { failure, receipt } = this.throttle.record(key);
    let right: boolean;
    try {
      right = await this.check(password, passwordHash);
    } catch (error) {
      this.throttle.refund(receipt);
      throw error;
    }
    if (right) {
      this.throttle.reset(key);
      return true;
    }
    const event = { request, userId: session.userId, username: session.username, sessionId: session.id };
    const details = action ? { action } : {};
    await recordSecurityEvent(this.db, { ...event, event: "reauthentication_failed", details });
    if (failure.lockedNow) await recordSecurityEvent(this.db, { ...event, event: "reauthentication_locked", details: { ...details, retryAfterSeconds: Math.ceil(failure.retryAfterMs / 1000) } });
    return false;
  }

  /** A check takes a lot of memory, so they queue. The lock bounds how many one session can have waiting. */
  private check(password: string, passwordHash: string): Promise<boolean> {
    const result = this.lastCheck.then(() => passwordHashing.verify(password, passwordHash));
    this.lastCheck = result.catch(() => undefined);
    return result;
  }
}
