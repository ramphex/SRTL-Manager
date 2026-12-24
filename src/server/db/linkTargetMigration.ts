import type { PoolClient } from "pg";

/**
 * Migration 42: where a library link's target inside a storage location really leads. Only links through a symlinked
 * folder, or a symlinked file, lead anywhere else than their written path. Filled by symlink scans.
 */
export async function applyLinkTargetMigration(client: PoolClient): Promise<void> {
  await client.query(`CREATE TABLE IF NOT EXISTS link_target_states (
    target_path TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('direct', 'indirect', 'unfollowed')),
    real_path TEXT
  )`);
  await client.query(`CREATE INDEX IF NOT EXISTS link_target_states_real_path_idx ON link_target_states (real_path) WHERE real_path IS NOT NULL`);
}
