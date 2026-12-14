import type { PoolClient } from "pg";
import { addJobTypes } from "./jobTypesMigration";

// Migration 41: invite links, the people who joined through them, and the expiry job.
export async function applyInvitationMigration(client: PoolClient): Promise<void> {
  await client.query(`CREATE TABLE IF NOT EXISTS invites (
    id SERIAL PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code TEXT NOT NULL, label TEXT, grants TEXT NOT NULL,
    max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0), uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
    expires_at TEXT, account_days INTEGER CHECK (account_days IS NULL OR account_days > 0),
    created_at TEXT NOT NULL, created_by TEXT, revoked_at TEXT, revoked_by TEXT
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS invite_users (
    id SERIAL PRIMARY KEY, invite_id INTEGER REFERENCES invites(id) ON DELETE SET NULL, name TEXT NOT NULL,
    joined_at TEXT NOT NULL, expires_at TEXT, removed_at TEXT, removed_by TEXT,
    removal_reason TEXT CHECK (removal_reason IS NULL OR removal_reason IN ('manual', 'expired')),
    removal_attempted_at TEXT, watch_sync_pair_id INTEGER
  )`);
  await client.query(`CREATE INDEX IF NOT EXISTS invite_users_expires_idx ON invite_users(expires_at)`);
  await client.query(`CREATE TABLE IF NOT EXISTS invite_user_accounts (
    user_id INTEGER NOT NULL REFERENCES invite_users(id) ON DELETE CASCADE, server_id TEXT NOT NULL, kind TEXT NOT NULL,
    external_id TEXT, username TEXT, pending_ref TEXT, library_ids TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'removed', 'remove_failed')), last_error TEXT, removed_at TEXT,
    PRIMARY KEY (user_id, server_id),
    CHECK (external_id IS NOT NULL OR pending_ref IS NOT NULL)
  )`);
  await client.query(`CREATE INDEX IF NOT EXISTS invite_user_accounts_server_idx ON invite_user_accounts(server_id, external_id)`);
  await client.query(`CREATE TABLE IF NOT EXISTS invite_plex_sign_ins (
    ticket_hash TEXT PRIMARY KEY, invite_id INTEGER NOT NULL REFERENCES invites(id) ON DELETE CASCADE, pin_id BIGINT NOT NULL,
    account_token TEXT, account_id TEXT, account_name TEXT, account_email TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  await client.query(`CREATE INDEX IF NOT EXISTS invite_plex_sign_ins_expires_idx ON invite_plex_sign_ins(expires_at)`);
  await addJobTypes(client, ["invite_expiry"]);
}
