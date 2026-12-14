import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { inviteCodePattern } from "../../../shared/invitations";

/** 128 random bits as 22 base64url characters. */
export function newInviteCode(): string {
  return randomBytes(16).toString("base64url");
}

/** A random secret the join page holds for a Plex sign-in it started. Same strength as a code. */
export function newTicket(): string {
  return randomBytes(24).toString("base64url");
}

export function secretHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Whether a value has the shape of a code. Says nothing about whether the code exists. */
export function isCodeShaped(value: unknown): value is string {
  return typeof value === "string" && inviteCodePattern.test(value);
}

/**
 * Compares a presented secret with a stored hash in constant time. Lookups go by hash, so the database never compares
 * the secret itself, and this second check keeps the final comparison free of early exits too.
 */
export function hashMatches(presented: string, storedHash: string): boolean {
  const presentedHash = Buffer.from(secretHash(presented), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return stored.length === presentedHash.length && timingSafeEqual(presentedHash, stored);
}
