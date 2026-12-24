import type { PoolClient } from "pg";

/**
 * Migration 43: marks copies whose remote source is being deleted. The file has another name for a moment then, so a
 * delete that was cut short is found again and the file gets its name back.
 */
export async function applySourceDeleteMigration(client: PoolClient): Promise<void> {
  const table = await client.query<{ present: boolean }>(`SELECT to_regclass('copy_operations') IS NOT NULL AS present`);
  if (!table.rows[0]?.present) return;
  await client.query(`ALTER TABLE copy_operations ADD COLUMN IF NOT EXISTS source_delete_pending BOOLEAN NOT NULL DEFAULT FALSE`);
  await client.query(`CREATE INDEX IF NOT EXISTS copy_operations_source_delete_pending_idx ON copy_operations (id) WHERE source_delete_pending`);
}
