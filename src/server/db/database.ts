import { randomBytes } from "node:crypto";
import { eq, type SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig, type QueryResult, type QueryResultRow } from "pg";
import * as schema from "./schema";
import type { DefaultStoragePolicy, SectionContentType, SectionSettings } from "../../shared/types";
import { inferSectionContentType, normalizeSectionContentType } from "../../shared/sections";
import { applyMediaServerKeyMigration, applyMediaServerKindMigration, applyMediaServerMigration } from "./mediaServerMigration";
import { applyLinkTargetMigration } from "./linkTargetMigration";
import { applySourceDeleteMigration } from "./sourceDeleteMigration";
import { applyInvitationMigration } from "./invitationMigration";
import { applyWatchSyncMigration } from "./watchSyncMigration";
import { applyBackupMigration } from "./backupMigration";
import { applyWorkerFileJobsMigration } from "./jobTypesMigration";
import { applyAccountsMigration } from "./accountsMigration";
import { applySearchTextMigration } from "./searchTextMigration";
import { applyStoragePolicySectionMigration } from "./storagePolicySectionMigration";
import { applyAuditStateMigration } from "./auditStateMigration";
import { applyFileHeaderMigration, applyHeaderArchiveRecheckMigration } from "./fileHeaderMigration";
import { applyBrokenLinkMigration } from "./brokenLinkMigration";
import { encryptStoredSecrets, verifySecretKey } from "./secretMigration";
import { activeSecretBox } from "../lib/secretBox";

export type Db = NodePgDatabase<typeof schema>;
export type DbExecutor = Db;
export { inferSectionContentType } from "../../shared/sections";

export interface DatabaseContext {
  pool: Pool;
  db: Db;
  close(): Promise<void>;
}

export interface DatabaseOpenOptions {
  databaseUrl: string;
  migrate?: boolean;
  pool?: Pool;
  /** Removes stored credentials that the configured secret key cannot open, instead of refusing to start. */
  discardUnreadableCredentials?: boolean;
}

export const currentSchemaVersion = 43;

const ddl = [
  `CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS path_configurations (id SERIAL PRIMARY KEY, status TEXT NOT NULL, symlink_dir TEXT NOT NULL, local_dir TEXT NOT NULL, remote_dir TEXT NOT NULL, symlink_identity TEXT NOT NULL, local_identity TEXT NOT NULL, remote_identity TEXT NOT NULL, created_at TEXT NOT NULL, applied_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS path_migrations (id SERIAL PRIMARY KEY, source_config_id INTEGER, target_config_id INTEGER NOT NULL, status TEXT NOT NULL, job_id INTEGER, error_message TEXT, created_at TEXT NOT NULL, planned_at TEXT, started_at TEXT, finished_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS path_migration_items (id SERIAL PRIMARY KEY, migration_id INTEGER NOT NULL, media_link_id INTEGER NOT NULL, item_name TEXT NOT NULL, current_link_path TEXT NOT NULL, link_path_before TEXT NOT NULL, link_path_after TEXT NOT NULL, target_path_before TEXT NOT NULL, target_path_after TEXT NOT NULL, target_changed BOOLEAN NOT NULL, expected_size_bytes BIGINT, target_identity TEXT, validation_status TEXT NOT NULL, message TEXT NOT NULL, applied_at TEXT, rolled_back_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS admin_users (id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sections (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, display_name TEXT, content_type TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS media_links (id SERIAL PRIMARY KEY, section TEXT NOT NULL, item_name TEXT NOT NULL, relative_path TEXT NOT NULL, link_path TEXT NOT NULL UNIQUE, target_path TEXT NOT NULL, kind TEXT NOT NULL, target_exists BOOLEAN NOT NULL, is_media BOOLEAN NOT NULL, storage_policy TEXT NOT NULL DEFAULT 'unassigned', resolved_storage_file_id INTEGER, size_bytes BIGINT, first_seen_at TEXT, last_seen_at TEXT, last_changed_at TEXT, missing_since TEXT, last_seen_job_id INTEGER, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS storage_files (id SERIAL PRIMARY KEY, root_type TEXT NOT NULL, root_path TEXT NOT NULL, section TEXT NOT NULL DEFAULT '', item_name TEXT NOT NULL DEFAULT '', relative_path TEXT NOT NULL, file_path TEXT NOT NULL UNIQUE, storage_policy TEXT NOT NULL DEFAULT 'unassigned', size_bytes BIGINT NOT NULL, mtime_ms BIGINT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, last_changed_at TEXT NOT NULL, missing_since TEXT, last_seen_job_id INTEGER NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS storage_policies (id SERIAL PRIMARY KEY, title TEXT NOT NULL, normalized_title TEXT NOT NULL UNIQUE, policy TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS copy_sources (id SERIAL PRIMARY KEY, destination_path TEXT NOT NULL UNIQUE, source_path TEXT NOT NULL, link_path TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS jobs (id SERIAL PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, locked_by TEXT, locked_at TEXT, heartbeat_at TEXT, cancel_requested_at TEXT, progress TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS job_events (id SERIAL PRIMARY KEY, job_id INTEGER NOT NULL, timestamp TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS scan_runs (id SERIAL PRIMARY KEY, job_id INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error_message TEXT, total_links INTEGER NOT NULL, remote_links INTEGER NOT NULL, local_links INTEGER NOT NULL, broken_links INTEGER NOT NULL, other_links INTEGER NOT NULL, non_media_links INTEGER NOT NULL, actionable_remote_links INTEGER NOT NULL, actionable_local_links INTEGER NOT NULL DEFAULT 0, assigned_remote_links INTEGER NOT NULL, unassigned_remote_links INTEGER NOT NULL DEFAULT 0, unassigned_local_links INTEGER NOT NULL DEFAULT 0, local_files INTEGER NOT NULL DEFAULT 0, remote_files INTEGER NOT NULL DEFAULT 0, actionable_remote_files INTEGER NOT NULL DEFAULT 0, actionable_local_files INTEGER NOT NULL DEFAULT 0, assigned_remote_files INTEGER NOT NULL DEFAULT 0, unassigned_remote_files INTEGER NOT NULL DEFAULT 0, unassigned_local_files INTEGER NOT NULL DEFAULT 0, local_orphan_files INTEGER NOT NULL DEFAULT 0, remote_orphan_files INTEGER NOT NULL DEFAULT 0, missing_links INTEGER NOT NULL DEFAULT 0, missing_local_files INTEGER NOT NULL DEFAULT 0, missing_remote_files INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS audit_runs (id SERIAL PRIMARY KEY, job_id INTEGER NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, checked INTEGER NOT NULL, passed INTEGER NOT NULL, failed INTEGER NOT NULL, source_unknown INTEGER NOT NULL, source_missing INTEGER NOT NULL, source_compare_errors INTEGER NOT NULL, byte_mismatches INTEGER NOT NULL, target_validation_failures INTEGER NOT NULL DEFAULT 0, error_message TEXT)`,
  `CREATE TABLE IF NOT EXISTS audit_results (id SERIAL PRIMARY KEY, audit_run_id INTEGER NOT NULL, link_path TEXT NOT NULL, target_path TEXT NOT NULL, source_path TEXT, status TEXT NOT NULL, ffmpeg_status TEXT NOT NULL, cmp_status TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS media_links_section_idx ON media_links(section)`,
  `CREATE INDEX IF NOT EXISTS media_links_kind_idx ON media_links(kind)`,
  `CREATE INDEX IF NOT EXISTS media_links_storage_policy_idx ON media_links(storage_policy)`,
  `CREATE INDEX IF NOT EXISTS storage_policies_policy_idx ON storage_policies(policy)`,
  `CREATE INDEX IF NOT EXISTS storage_files_root_type_idx ON storage_files(root_type)`,
  `CREATE INDEX IF NOT EXISTS storage_files_missing_idx ON storage_files(missing_since)`,
  `CREATE INDEX IF NOT EXISTS storage_files_root_relative_path_idx ON storage_files(root_type, relative_path)`,
  `CREATE INDEX IF NOT EXISTS job_events_job_idx ON job_events(job_id, id)`,
  `CREATE INDEX IF NOT EXISTS storage_files_storage_policy_idx ON storage_files(storage_policy)`,
  `CREATE INDEX IF NOT EXISTS storage_files_item_name_idx ON storage_files(item_name)`,
  `CREATE INDEX IF NOT EXISTS media_links_resolved_storage_idx ON media_links(resolved_storage_file_id)`,
  `CREATE INDEX IF NOT EXISTS media_links_missing_idx ON media_links(missing_since)`,
  `CREATE INDEX IF NOT EXISTS media_links_section_relative_path_idx ON media_links(section, relative_path)`,
  `CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status, id)`,
  `CREATE INDEX IF NOT EXISTS jobs_heartbeat_idx ON jobs(status, heartbeat_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS path_configurations_one_active_idx ON path_configurations ((status)) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS path_migrations_status_idx ON path_migrations(status, id)`,
  `CREATE INDEX IF NOT EXISTS path_migration_items_migration_idx ON path_migration_items(migration_id, id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS path_migration_items_link_idx ON path_migration_items(migration_id, media_link_id)`
];

const hardeningDdl = [
  `CREATE TABLE IF NOT EXISTS copy_operations (id SERIAL PRIMARY KEY, job_id INTEGER NOT NULL, media_link_id INTEGER NOT NULL, link_path TEXT NOT NULL, source_path TEXT NOT NULL, destination_path TEXT NOT NULL, original_target_path TEXT NOT NULL, original_link_state TEXT NOT NULL, previous_copy_source TEXT, temp_path TEXT, displaced_path TEXT, temp_identity TEXT, destination_identity TEXT, displaced_identity TEXT, stage TEXT NOT NULL, result_status TEXT, local_conflict_strategy TEXT, size_bytes BIGINT, error_message TEXT, reconciliation_resolved_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, UNIQUE(job_id, media_link_id))`,
  `CREATE INDEX IF NOT EXISTS copy_operations_job_stage_idx ON copy_operations(job_id, stage, id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS admin_users_singleton_idx ON admin_users ((true))`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_user_fk') THEN ALTER TABLE sessions ADD CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'job_events_job_fk') THEN ALTER TABLE job_events ADD CONSTRAINT job_events_job_fk FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scan_runs_job_fk') THEN ALTER TABLE scan_runs ADD CONSTRAINT scan_runs_job_fk FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_runs_job_fk') THEN ALTER TABLE audit_runs ADD CONSTRAINT audit_runs_job_fk FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_results_run_fk') THEN ALTER TABLE audit_results ADD CONSTRAINT audit_results_run_fk FOREIGN KEY (audit_run_id) REFERENCES audit_runs(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'copy_operations_job_fk') THEN ALTER TABLE copy_operations ADD CONSTRAINT copy_operations_job_fk FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'copy_operations_media_link_fk') THEN ALTER TABLE copy_operations ADD CONSTRAINT copy_operations_media_link_fk FOREIGN KEY (media_link_id) REFERENCES media_links(id) ON DELETE RESTRICT NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'path_migration_items_migration_fk') THEN ALTER TABLE path_migration_items ADD CONSTRAINT path_migration_items_migration_fk FOREIGN KEY (migration_id) REFERENCES path_migrations(id) ON DELETE CASCADE NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_status_check') THEN ALTER TABLE jobs ADD CONSTRAINT jobs_status_check CHECK (status IN ('queued', 'running', 'completed', 'partially_failed', 'failed', 'cancelled')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_type_check') THEN ALTER TABLE jobs ADD CONSTRAINT jobs_type_check CHECK (type IN ('scan', 'audit', 'copy', 'path_migration')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_links_kind_check') THEN ALTER TABLE media_links ADD CONSTRAINT media_links_kind_check CHECK (kind IN ('remote', 'local', 'broken', 'other', 'non_media')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_links_policy_check') THEN ALTER TABLE media_links ADD CONSTRAINT media_links_policy_check CHECK (storage_policy IN ('unassigned', 'assign_local', 'assign_remote')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'storage_files_policy_check') THEN ALTER TABLE storage_files ADD CONSTRAINT storage_files_policy_check CHECK (storage_policy IN ('unassigned', 'assign_local', 'assign_remote')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'storage_files_root_type_check') THEN ALTER TABLE storage_files ADD CONSTRAINT storage_files_root_type_check CHECK (root_type IN ('local', 'remote')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'storage_policies_policy_check') THEN ALTER TABLE storage_policies ADD CONSTRAINT storage_policies_policy_check CHECK (policy IN ('assign_local', 'assign_remote')) NOT VALID; END IF; END $$`,
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'copy_operations_stage_check') THEN ALTER TABLE copy_operations ADD CONSTRAINT copy_operations_stage_check CHECK (stage IN ('planned', 'transferring', 'verified', 'destination_displaced', 'promoted', 'repointed', 'committed', 'rolled_back', 'failed', 'reconciliation_required')) NOT VALID; END IF; END $$`
];

const bootstrapLockKey = 781_889_432;

function createPool(databaseUrl: string): Pool {
  const config: PoolConfig = { connectionString: databaseUrl };
  const pool = new Pool(config);
  // An idle connection can be cut by the server (a restart, an administrator, a dropped database).
  // The pool already discards that connection and opens a new one on demand; without a listener the
  // error would be rethrown as an uncaught exception and take the process down.
  pool.on("error", (error) => console.warn(`Database connection lost while idle: ${error.message}`));
  return pool;
}

const poolCloseTimeoutMs = 5000;

// pool.end() resolves once the pool has let go of its connections, not once their sockets have
// closed. Wait for each connection to finish disconnecting, so nothing that runs next (a shutdown,
// or a test dropping its database) meets a connection that is still half open.
export async function endPool(pool: Pool): Promise<void> {
  let open = pool.totalCount;
  let onRemove: () => void = () => undefined;
  const disconnected = new Promise<void>((resolve) => {
    if (open === 0) return resolve();
    onRemove = () => {
      open -= 1;
      if (open <= 0) resolve();
    };
    pool.on("remove", onRemove);
  });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, poolCloseTimeoutMs);
    timer.unref();
  });
  try {
    await pool.end();
    await Promise.race([disconnected, timedOut]);
  } finally {
    clearTimeout(timer);
    pool.off("remove", onRemove);
  }
}

async function initializeDatabase(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [bootstrapLockKey]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    const applied = new Set((await client.query<{ version: number }>(`SELECT version FROM schema_migrations`)).rows.map((row) => row.version));

    if (!applied.has(1)) {
      await client.query("BEGIN");
      try {
        for (const statement of ddl) await client.query(statement);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial_postgres_schema', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(2)) {
      await client.query("BEGIN");
      try {
        for (const statement of hardeningDdl) await client.query(statement);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'beta_security_and_recovery', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(3)) {
      await client.query("BEGIN");
      try {
        await client.query(
          `CREATE TABLE IF NOT EXISTS worker_heartbeats (worker_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, status TEXT NOT NULL, capacity BIGINT NOT NULL DEFAULT 1)`
        );
        await client.query(`DROP TABLE IF EXISTS legacy_policy_import_tombstones`);
        await client.query(`DROP TABLE IF EXISTS integration_sync_runs`);
        await client.query(`DROP TABLE IF EXISTS integration_configs`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, 'beta_runtime_health_and_cleanup', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(4)) {
      await client.query("BEGIN");
      try {
        await client.query(`ALTER TABLE media_links DROP CONSTRAINT IF EXISTS media_links_policy_check`);
        await client.query(`ALTER TABLE storage_files DROP CONSTRAINT IF EXISTS storage_files_policy_check`);
        await client.query(`ALTER TABLE storage_policies DROP CONSTRAINT IF EXISTS storage_policies_policy_check`);
        await client.query(`UPDATE media_links SET storage_policy = CASE storage_policy WHEN 'assign_local' THEN 'location_1' WHEN 'assign_remote' THEN 'location_2' ELSE storage_policy END`);
        await client.query(`UPDATE storage_files SET storage_policy = CASE storage_policy WHEN 'assign_local' THEN 'location_1' WHEN 'assign_remote' THEN 'location_2' ELSE storage_policy END`);
        await client.query(`UPDATE storage_policies SET policy = CASE policy WHEN 'assign_local' THEN 'location_1' WHEN 'assign_remote' THEN 'location_2' ELSE policy END`);
        await client.query(`
          UPDATE copy_operations
          SET original_link_state = (
            jsonb_set(
              original_link_state::jsonb - 'isAssignedRemote',
              '{storagePolicy}',
              to_jsonb(
                CASE original_link_state::jsonb ->> 'storagePolicy'
                  WHEN 'assign_local' THEN 'location_1'
                  WHEN 'assign_remote' THEN 'location_2'
                  ELSE coalesce(original_link_state::jsonb ->> 'storagePolicy', 'unassigned')
                END
              )
            )
          )::text
        `);
        await client.query(`ALTER TABLE media_links DROP COLUMN IF EXISTS is_assigned_remote`);
        await client.query(`ALTER TABLE media_links ADD CONSTRAINT media_links_policy_check CHECK (storage_policy IN ('unassigned', 'location_1', 'location_2'))`);
        await client.query(`ALTER TABLE storage_files ADD CONSTRAINT storage_files_policy_check CHECK (storage_policy IN ('unassigned', 'location_1', 'location_2'))`);
        await client.query(`ALTER TABLE storage_policies ADD CONSTRAINT storage_policies_policy_check CHECK (policy IN ('location_1', 'location_2'))`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (4, 'location_identity_storage_policies', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(5)) {
      await client.query("BEGIN");
      try {
        await client.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS lease_version INTEGER NOT NULL DEFAULT 0`);
        await client.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS exclusive BOOLEAN NOT NULL DEFAULT TRUE`);
        await client.query(`
          CREATE TABLE IF NOT EXISTS job_resource_claims (
            id SERIAL PRIMARY KEY,
            job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            resource_type TEXT NOT NULL,
            resource_key TEXT NOT NULL,
            access TEXT NOT NULL DEFAULT 'exclusive',
            created_at TEXT NOT NULL,
            CONSTRAINT job_resource_claims_job_resource_idx UNIQUE (job_id, resource_type, resource_key),
            CONSTRAINT job_resource_claims_access_check CHECK (access IN ('shared', 'exclusive'))
          )
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS job_resource_claims_lookup_idx ON job_resource_claims(resource_type, resource_key, access)`);
        await client.query(`ALTER TABLE worker_heartbeats ADD COLUMN IF NOT EXISTS capacity BIGINT NOT NULL DEFAULT 1`);
        await client.query(`CREATE INDEX IF NOT EXISTS worker_heartbeats_status_heartbeat_idx ON worker_heartbeats(status, heartbeat_at)`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (5, 'multi_worker_job_claims', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(6)) {
      await client.query("BEGIN");
      try {
        await client.query(`ALTER TABLE copy_operations ADD COLUMN IF NOT EXISTS temp_identity TEXT`);
        await client.query(`ALTER TABLE copy_operations ADD COLUMN IF NOT EXISTS destination_identity TEXT`);
        await client.query(`ALTER TABLE copy_operations ADD COLUMN IF NOT EXISTS displaced_identity TEXT`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (6, 'copy_operation_file_identities', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(7)) {
      await client.query("BEGIN");
      try {
        await client.query(`ALTER TABLE path_migration_items ADD COLUMN IF NOT EXISTS target_identity TEXT`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (7, 'path_migration_target_identities', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(8)) {
      await client.query("BEGIN");
      try {
        await client.query(`
          DO $$
          BEGIN
            IF to_regclass('public.storage_files') IS NOT NULL
              AND to_regclass('public.media_links') IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'storage_files' AND column_name = 'updated_at'
              )
              AND EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'media_links' AND column_name = 'resolved_storage_file_id'
              )
              AND EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'media_links' AND column_name = 'missing_since'
              )
            THEN
              EXECUTE $cleanup$
                WITH desired_policies AS (
                  SELECT
                    storage_files.id,
                    CASE
                      WHEN count(DISTINCT media_links.storage_policy) = 1 THEN min(media_links.storage_policy)
                      ELSE 'unassigned'
                    END AS storage_policy
                  FROM storage_files
                  LEFT JOIN media_links
                    ON media_links.resolved_storage_file_id = storage_files.id
                   AND media_links.missing_since IS NULL
                  GROUP BY storage_files.id
                )
                UPDATE storage_files
                SET storage_policy = desired_policies.storage_policy,
                    updated_at = now()::text
                FROM desired_policies
                WHERE storage_files.id = desired_policies.id
                  AND storage_files.storage_policy IS DISTINCT FROM desired_policies.storage_policy
              $cleanup$;
            END IF;
          END $$
        `);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (8, 'linked_storage_file_policies', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(9)) {
      await client.query("BEGIN");
      try {
        const tables = await client.query<{ jobs: boolean; mediaLinks: boolean; mediaLinkSnapshots: boolean; jobProgress: boolean }>(`
          SELECT to_regclass('public.jobs') IS NOT NULL AS jobs,
                 to_regclass('public.media_links') IS NOT NULL AS "mediaLinks",
                 (
                   SELECT count(*) = 4 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'media_links'
                     AND column_name IN ('section', 'item_name', 'relative_path', 'link_path')
                 ) AS "mediaLinkSnapshots",
                 EXISTS (
                   SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'progress'
                 ) AS "jobProgress"
        `);
        const available = tables.rows[0];
        if (available?.jobs) {
          await client.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS options TEXT NOT NULL DEFAULT '{}'`);
          await client.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS selection_frozen BOOLEAN NOT NULL DEFAULT FALSE`);
          if (available.jobProgress) {
            await client.query(`
              UPDATE jobs
              SET options = CASE
                WHEN jsonb_typeof(progress::jsonb -> 'options') = 'object' THEN (progress::jsonb -> 'options')::text
                ELSE '{}'
              END
              WHERE options = '{}'
            `);
          }
          await client.query(`
            UPDATE jobs
            SET selection_frozen = TRUE
            WHERE jsonb_typeof(options::jsonb -> 'linkIds') = 'array'
          `);
          await client.query(`
            CREATE TABLE IF NOT EXISTS job_selection_items (
              id SERIAL PRIMARY KEY,
              job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
              media_link_id INTEGER NOT NULL,
              selection_order INTEGER NOT NULL,
              section TEXT NOT NULL,
              item_name TEXT NOT NULL,
              relative_path TEXT NOT NULL,
              link_path TEXT NOT NULL,
              created_at TEXT NOT NULL,
              CONSTRAINT job_selection_items_job_media_idx UNIQUE (job_id, media_link_id),
              CONSTRAINT job_selection_items_job_order_idx UNIQUE (job_id, selection_order)
            )
          `);
          await client.query(`CREATE INDEX IF NOT EXISTS job_selection_items_job_title_idx ON job_selection_items(job_id, section, item_name)`);
          if (available.mediaLinks && available.mediaLinkSnapshots) {
            await client.query(`
              INSERT INTO job_selection_items (
                job_id, media_link_id, selection_order, section, item_name, relative_path, link_path, created_at
              )
              SELECT jobs.id,
                     selected.media_link_id,
                     selected.selection_order,
                     media_links.section,
                     media_links.item_name,
                     media_links.relative_path,
                     media_links.link_path,
                     jobs.created_at
              FROM jobs
              CROSS JOIN LATERAL (
                SELECT value::integer AS media_link_id, ordinality::integer - 1 AS selection_order
                FROM jsonb_array_elements_text(jobs.options::jsonb -> 'linkIds') WITH ORDINALITY
              ) AS selected
              JOIN media_links ON media_links.id = selected.media_link_id
              WHERE jobs.selection_frozen = TRUE
              ON CONFLICT (job_id, media_link_id) DO NOTHING
            `);
          }
        }
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (9, 'immutable_job_inputs_and_selections', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(10)) {
      await client.query("BEGIN");
      try {
        await client.query(`
          DO $$
          BEGIN
            IF to_regclass('public.sessions') IS NOT NULL THEN
              EXECUTE 'CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at)';
            END IF;
            IF to_regclass('public.jobs') IS NOT NULL
              AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'finished_at')
            THEN
              EXECUTE 'CREATE INDEX IF NOT EXISTS jobs_terminal_retention_idx ON jobs(status, finished_at, id)';
            END IF;
            IF to_regclass('public.audit_results') IS NOT NULL THEN
              EXECUTE 'CREATE INDEX IF NOT EXISTS audit_results_run_id_idx ON audit_results(audit_run_id, id)';
            END IF;
            IF to_regclass('public.audit_runs') IS NOT NULL THEN
              EXECUTE 'CREATE INDEX IF NOT EXISTS audit_runs_job_id_idx ON audit_runs(job_id, id)';
            END IF;
            IF to_regclass('public.scan_runs') IS NOT NULL THEN
              EXECUTE 'CREATE INDEX IF NOT EXISTS scan_runs_job_id_idx ON scan_runs(job_id, id)';
            END IF;
            IF to_regclass('public.copy_operations') IS NOT NULL
              AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'copy_operations' AND column_name = 'media_link_id')
            THEN
              EXECUTE 'CREATE INDEX IF NOT EXISTS copy_operations_media_recovery_idx ON copy_operations(media_link_id, link_path, stage, id)';
            END IF;
          END $$
        `);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (10, 'retention_and_history_indexes', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(11)) {
      await client.query("BEGIN");
      try {
        await client.query(`
          DO $$
          DECLARE
            constraint_record RECORD;
          BEGIN
            FOR constraint_record IN
              SELECT constraint_data.conrelid::regclass AS table_name, constraint_data.conname
              FROM pg_constraint AS constraint_data
              JOIN pg_namespace AS constraint_namespace ON constraint_namespace.oid = constraint_data.connamespace
              WHERE constraint_namespace.nspname = 'public'
                AND constraint_data.convalidated = FALSE
                AND constraint_data.conname = ANY (ARRAY[
                  'sessions_user_fk',
                  'job_events_job_fk',
                  'scan_runs_job_fk',
                  'audit_runs_job_fk',
                  'audit_results_run_fk',
                  'copy_operations_job_fk',
                  'copy_operations_media_link_fk',
                  'path_migration_items_migration_fk',
                  'jobs_status_check',
                  'jobs_type_check',
                  'media_links_kind_check',
                  'media_links_policy_check',
                  'storage_files_policy_check',
                  'storage_files_root_type_check',
                  'storage_policies_policy_check',
                  'copy_operations_stage_check'
                ])
            LOOP
              EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', constraint_record.table_name, constraint_record.conname);
            END LOOP;
          END $$
        `);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (11, 'validate_integrity_constraints', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(12)) {
      await client.query("BEGIN");
      try {
        await client.query(`
          DO $$
          BEGIN
            IF to_regclass('public.copy_operations') IS NOT NULL THEN
              ALTER TABLE copy_operations ADD COLUMN IF NOT EXISTS reconciliation_resolved_at TEXT;
              IF (
                SELECT count(*) = 3
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = 'copy_operations'
                  AND column_name IN ('error_message', 'updated_at', 'completed_at')
              ) THEN
                EXECUTE $backfill$
                  UPDATE copy_operations
                  SET reconciliation_resolved_at = coalesce(completed_at, updated_at, now()::text)
                  WHERE reconciliation_resolved_at IS NULL
                    AND error_message LIKE 'Automatically closed after recheck:%'
                $backfill$;
              END IF;
            END IF;
          END $$
        `);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (12, 'durable_copy_reconciliation_resolution', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (!applied.has(13)) {
      await client.query("BEGIN");
      try {
        await client.query(`
          DO $$
          BEGIN
            IF to_regclass('public.jobs') IS NOT NULL AND to_regclass('public.media_links') IS NOT NULL THEN
              EXECUTE $create_cleanup$
                CREATE TABLE IF NOT EXISTS symlink_cleanup_operations (
                  id SERIAL PRIMARY KEY,
                  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
                  source_job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
                  media_link_id INTEGER NOT NULL REFERENCES media_links(id) ON DELETE RESTRICT,
                  link_path TEXT NOT NULL,
                  expected_target_path TEXT NOT NULL,
                  stage TEXT NOT NULL,
                  error_message TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  completed_at TEXT,
                  CONSTRAINT symlink_cleanup_operations_job_link_idx UNIQUE (job_id, media_link_id),
                  CONSTRAINT symlink_cleanup_operations_stage_check CHECK (stage IN ('planned', 'removed', 'already_missing', 'failed'))
                )
              $create_cleanup$;
              EXECUTE 'CREATE INDEX IF NOT EXISTS symlink_cleanup_operations_source_job_idx ON symlink_cleanup_operations(source_job_id, media_link_id)';
            END IF;
            IF to_regclass('public.jobs') IS NOT NULL AND EXISTS (
              SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'type'
            ) THEN
              ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_type_check;
              ALTER TABLE jobs ADD CONSTRAINT jobs_type_check CHECK (type IN ('scan', 'audit', 'copy', 'symlink_cleanup', 'path_migration'));
            END IF;
          END $$
        `);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (13, 'failed_copy_symlink_cleanup', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(14)) {
      await client.query("BEGIN");
      try {
        await client.query(`CREATE TABLE IF NOT EXISTS radarr_movies (
          movie_id INTEGER PRIMARY KEY, tmdb_id INTEGER NOT NULL, title TEXT NOT NULL,
          folder_path TEXT NOT NULL, section TEXT, item_name TEXT, tags TEXT NOT NULL,
          managed BOOLEAN NOT NULL DEFAULT false, synced_policy TEXT, synced_at TEXT,
          last_error TEXT, next_attempt_at TEXT, attempts INTEGER NOT NULL DEFAULT 0
        )`);
        await client.query(`CREATE TABLE IF NOT EXISTS radarr_events (
          id SERIAL PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, movie_id INTEGER NOT NULL,
          title TEXT NOT NULL, event_type TEXT NOT NULL, received_at TEXT NOT NULL,
          processed_at TEXT, next_attempt_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
          error TEXT, job_id INTEGER
        )`);
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.jobs') IS NOT NULL THEN
            ALTER TABLE radarr_events ADD CONSTRAINT radarr_events_job_fk FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE SET NULL;
          END IF;
        END $$`);
        await client.query(`CREATE INDEX IF NOT EXISTS radarr_events_pending_idx ON radarr_events(next_attempt_at, id) WHERE processed_at IS NULL`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (14, 'radarr_policy_and_refresh', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(15)) {
      await client.query("BEGIN");
      try {
        await client.query(`ALTER TABLE radarr_movies ADD COLUMN IF NOT EXISTS observed_policy_marker TEXT`);
        await client.query(`ALTER TABLE radarr_movies ADD COLUMN IF NOT EXISTS monitored BOOLEAN`);
        await client.query(`CREATE TABLE IF NOT EXISTS radarr_copy_jobs (job_id INTEGER PRIMARY KEY, handled_at TEXT NOT NULL)`);
        await client.query(`CREATE TABLE IF NOT EXISTS radarr_monitor_updates (
          id SERIAL PRIMARY KEY, copy_job_id INTEGER, movie_id INTEGER NOT NULL,
          title TEXT NOT NULL, monitored BOOLEAN NOT NULL, created_at TEXT NOT NULL, processed_at TEXT,
          next_attempt_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT
        )`);
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.jobs') IS NOT NULL THEN
            ALTER TABLE radarr_copy_jobs ADD CONSTRAINT radarr_copy_jobs_job_fk FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE;
            ALTER TABLE radarr_monitor_updates ADD CONSTRAINT radarr_monitor_updates_job_fk FOREIGN KEY(copy_job_id) REFERENCES jobs(id) ON DELETE SET NULL;
          END IF;
        END $$`);
        await client.query(`CREATE INDEX IF NOT EXISTS radarr_monitor_updates_pending_idx ON radarr_monitor_updates(next_attempt_at, id) WHERE processed_at IS NULL`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (15, 'radarr_copy_monitoring', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(16)) {
      await client.query("BEGIN");
      try {
        await client.query(`CREATE TABLE IF NOT EXISTS orphan_purge_operations (
          id SERIAL PRIMARY KEY, job_id INTEGER NOT NULL, storage_file_id INTEGER NOT NULL, root_type TEXT NOT NULL,
          file_path TEXT NOT NULL, size_bytes BIGINT NOT NULL, mtime_ms BIGINT NOT NULL, mode TEXT NOT NULL, stage TEXT NOT NULL,
          held_path TEXT, extras TEXT NOT NULL DEFAULT '[]', purge_after TEXT, error_message TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
        )`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS orphan_purge_operations_job_file_idx ON orphan_purge_operations(job_id, storage_file_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS orphan_purge_operations_held_idx ON orphan_purge_operations(stage, purge_after)`);
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.jobs') IS NOT NULL THEN
            ALTER TABLE orphan_purge_operations ADD CONSTRAINT orphan_purge_operations_job_fk FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE;
          END IF;
          IF to_regclass('public.jobs') IS NOT NULL AND EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'type'
          ) THEN
            ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_type_check;
            ALTER TABLE jobs ADD CONSTRAINT jobs_type_check CHECK (type IN ('scan', 'audit', 'copy', 'symlink_cleanup', 'orphan_purge', 'path_migration'));
          END IF;
        END $$`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (16, 'orphan_purge', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(17)) {
      await client.query("BEGIN");
      try {
        // Orphan review and purge checks look files up by path in both tables.
        await client.query(`DO $$ BEGIN
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'media_links' AND column_name = 'target_path') THEN
            CREATE INDEX IF NOT EXISTS media_links_target_path_idx ON media_links(target_path);
          END IF;
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'copy_operations' AND column_name = 'source_path') THEN
            CREATE INDEX IF NOT EXISTS copy_operations_source_path_idx ON copy_operations(source_path);
          END IF;
        END $$`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (17, 'orphan_path_indexes', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(18)) {
      await client.query("BEGIN");
      try {
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.storage_files') IS NOT NULL THEN
            ALTER TABLE storage_files ADD COLUMN IF NOT EXISTS allocated_bytes BIGINT;
          END IF;
          IF to_regclass('public.scan_runs') IS NOT NULL THEN
            ALTER TABLE scan_runs ADD COLUMN IF NOT EXISTS options TEXT NOT NULL DEFAULT '{}';
          END IF;
        END $$`);
        await client.query(`CREATE TABLE IF NOT EXISTS storage_leftover_folders (
          id SERIAL PRIMARY KEY, root_type TEXT NOT NULL, dir_path TEXT NOT NULL, relative_path TEXT NOT NULL,
          file_count INTEGER NOT NULL, total_bytes BIGINT NOT NULL, newest_mtime_ms BIGINT NOT NULL,
          last_seen_job_id INTEGER NOT NULL, updated_at TEXT NOT NULL
        )`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS storage_leftover_folders_dir_path_idx ON storage_leftover_folders(dir_path)`);
        // Folder purges reuse the operation journal; a folder id may equal a file id within one job.
        await client.query(`ALTER TABLE orphan_purge_operations ADD COLUMN IF NOT EXISTS target_kind TEXT NOT NULL DEFAULT 'file'`);
        await client.query(`DROP INDEX IF EXISTS orphan_purge_operations_job_file_idx`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS orphan_purge_operations_job_target_idx ON orphan_purge_operations(job_id, target_kind, storage_file_id)`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (18, 'scan_inventory_health', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(19)) {
      await client.query("BEGIN");
      try {
        // The single Radarr connection becomes the first of a list of instances, keeping its key,
        // webhook secret hash, and sync state. Its rows move to that instance; the original
        // webhook URL keeps working for it.
        let migratedId: string | null = null;
        if ((await client.query(`SELECT to_regclass('public.app_settings') AS name`)).rows[0]?.name) {
          const legacy = await client.query<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'radarr'`);
          const existing = await client.query(`SELECT 1 FROM app_settings WHERE key = 'radarrInstances'`);
          if (legacy.rows[0] && !existing.rows.length) {
            let saved: Record<string, unknown> | null = null;
            try { saved = JSON.parse(legacy.rows[0].value) as Record<string, unknown>; } catch { saved = null; }
            if (saved && typeof saved === "object" && !Array.isArray(saved)) {
              migratedId = randomBytes(6).toString("hex");
              const instance = { ...saved, id: migratedId, name: "Radarr", mappingMode: saved.mappingMode ?? "manual", monitorOnCopy: saved.monitorOnCopy ?? false, copyJobFloor: 0 };
              await client.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('radarrInstances', $1, $2)`, [JSON.stringify({ instances: [instance], legacyWebhookInstanceId: migratedId }), nowIso()]);
              await client.query(`DELETE FROM app_settings WHERE key = 'radarr'`);
            }
          }
        }
        for (const table of ["radarr_movies", "radarr_events", "radarr_monitor_updates", "radarr_copy_jobs"]) {
          await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS instance_id TEXT`);
          if (migratedId) await client.query(`UPDATE ${table} SET instance_id = $1 WHERE instance_id IS NULL`, [migratedId]);
          else await client.query(`DELETE FROM ${table} WHERE instance_id IS NULL`);
          await client.query(`ALTER TABLE ${table} ALTER COLUMN instance_id SET NOT NULL`);
        }
        // Radarr movie ids repeat across instances, so the single-column keys are replaced whatever they are named.
        await client.query(`DO $$ DECLARE existing record; BEGIN
          FOR existing IN SELECT conname, conrelid::regclass AS relation FROM pg_constraint
            WHERE (contype = 'p' AND conrelid IN ('radarr_movies'::regclass, 'radarr_copy_jobs'::regclass))
               OR (contype = 'u' AND conrelid = 'radarr_events'::regclass)
          LOOP
            EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', existing.relation, existing.conname);
          END LOOP;
        END $$`);
        await client.query(`ALTER TABLE radarr_movies ADD CONSTRAINT radarr_movies_pkey PRIMARY KEY (instance_id, movie_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS radarr_movies_section_item_idx ON radarr_movies(section, item_name)`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS radarr_events_instance_fingerprint_idx ON radarr_events(instance_id, fingerprint)`);
        await client.query(`ALTER TABLE radarr_copy_jobs ADD CONSTRAINT radarr_copy_jobs_pkey PRIMARY KEY (instance_id, job_id)`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (19, 'radarr_instances', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(20)) {
      await client.query("BEGIN");
      try {
        // Copies queue monitoring per title as each one finishes, so each (job, instance, movie, direction)
        // is recorded once. Older rows could only repeat through a retried end-of-job pass; the first one is kept.
        await client.query(`ALTER TABLE radarr_monitor_updates ADD COLUMN IF NOT EXISTS previous_monitored BOOLEAN`);
        await client.query(`DELETE FROM radarr_monitor_updates later USING radarr_monitor_updates earlier
          WHERE later.copy_job_id IS NOT NULL AND later.copy_job_id = earlier.copy_job_id AND later.instance_id = earlier.instance_id
            AND later.movie_id = earlier.movie_id AND later.monitored = earlier.monitored AND later.id > earlier.id`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS radarr_monitor_updates_copy_movie_idx
          ON radarr_monitor_updates(copy_job_id, instance_id, movie_id, monitored) WHERE copy_job_id IS NOT NULL`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (20, 'radarr_per_title_monitoring', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(21)) {
      await client.query("BEGIN");
      try {
        // Sonarr instances keep their settings under the sonarrInstances setting; these tables hold their series and work.
        await client.query(`CREATE TABLE IF NOT EXISTS sonarr_series (
          instance_id TEXT NOT NULL, series_id INTEGER NOT NULL, tvdb_id INTEGER NOT NULL, title TEXT NOT NULL,
          folder_path TEXT NOT NULL, section TEXT, item_name TEXT, tags TEXT NOT NULL,
          managed BOOLEAN NOT NULL DEFAULT false, synced_policy TEXT, synced_at TEXT, last_error TEXT,
          next_attempt_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, observed_policy_marker TEXT, monitored BOOLEAN,
          PRIMARY KEY (instance_id, series_id)
        )`);
        await client.query(`CREATE INDEX IF NOT EXISTS sonarr_series_section_item_idx ON sonarr_series(section, item_name)`);
        await client.query(`CREATE TABLE IF NOT EXISTS sonarr_events (
          id SERIAL PRIMARY KEY, instance_id TEXT NOT NULL, fingerprint TEXT NOT NULL, series_id INTEGER NOT NULL,
          episode_file_id INTEGER, title TEXT NOT NULL, event_type TEXT NOT NULL, received_at TEXT NOT NULL,
          processed_at TEXT, next_attempt_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, job_id INTEGER
        )`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS sonarr_events_instance_fingerprint_idx ON sonarr_events(instance_id, fingerprint)`);
        await client.query(`CREATE INDEX IF NOT EXISTS sonarr_events_pending_idx ON sonarr_events(next_attempt_at, id) WHERE processed_at IS NULL`);
        await client.query(`CREATE TABLE IF NOT EXISTS sonarr_copy_jobs (
          instance_id TEXT NOT NULL, job_id INTEGER NOT NULL, handled_at TEXT NOT NULL,
          PRIMARY KEY (instance_id, job_id)
        )`);
        await client.query(`CREATE TABLE IF NOT EXISTS sonarr_copied_files (
          id SERIAL PRIMARY KEY, instance_id TEXT NOT NULL, copy_job_id INTEGER NOT NULL,
          series_id INTEGER NOT NULL, media_link_id INTEGER NOT NULL, relative_path TEXT NOT NULL, monitored BOOLEAN NOT NULL,
          skip_reason TEXT, created_at TEXT NOT NULL, resolved_at TEXT, next_attempt_at TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, error TEXT
        )`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS sonarr_copied_files_copy_link_idx ON sonarr_copied_files(copy_job_id, instance_id, media_link_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS sonarr_copied_files_pending_idx ON sonarr_copied_files(next_attempt_at, id) WHERE resolved_at IS NULL`);
        await client.query(`CREATE TABLE IF NOT EXISTS sonarr_monitor_updates (
          id SERIAL PRIMARY KEY, instance_id TEXT NOT NULL, copy_job_id INTEGER,
          series_id INTEGER NOT NULL, episode_id INTEGER NOT NULL, media_link_id INTEGER, title TEXT NOT NULL,
          monitored BOOLEAN NOT NULL, previous_monitored BOOLEAN, created_at TEXT NOT NULL, processed_at TEXT,
          next_attempt_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT
        )`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS sonarr_monitor_updates_copy_episode_idx
          ON sonarr_monitor_updates(copy_job_id, instance_id, episode_id, monitored) WHERE copy_job_id IS NOT NULL`);
        await client.query(`CREATE INDEX IF NOT EXISTS sonarr_monitor_updates_pending_idx ON sonarr_monitor_updates(next_attempt_at, id) WHERE processed_at IS NULL`);
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.jobs') IS NOT NULL THEN
            ALTER TABLE sonarr_events ADD CONSTRAINT sonarr_events_job_fk FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE SET NULL;
            ALTER TABLE sonarr_copy_jobs ADD CONSTRAINT sonarr_copy_jobs_job_fk FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE;
            ALTER TABLE sonarr_copied_files ADD CONSTRAINT sonarr_copied_files_job_fk FOREIGN KEY(copy_job_id) REFERENCES jobs(id) ON DELETE CASCADE;
            ALTER TABLE sonarr_monitor_updates ADD CONSTRAINT sonarr_monitor_updates_job_fk FOREIGN KEY(copy_job_id) REFERENCES jobs(id) ON DELETE SET NULL;
          END IF;
        END $$`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (21, 'sonarr_integration', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(22)) {
      await client.query("BEGIN");
      try {
        await applyWatchSyncMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (22, 'watch_sync', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(23)) {
      await client.query("BEGIN");
      try {
        // Scans zero-sample suspect local files and keep the verdict, so partially hollow files are found without re-reading the NAS.
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.storage_files') IS NOT NULL THEN
            ALTER TABLE storage_files ADD COLUMN IF NOT EXISTS integrity TEXT;
            ALTER TABLE storage_files ADD COLUMN IF NOT EXISTS integrity_zero_samples INTEGER;
            ALTER TABLE storage_files ADD COLUMN IF NOT EXISTS integrity_checked_at TEXT;
            IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'storage_files' AND column_name IN ('root_type', 'size_bytes')) = 2 THEN
              CREATE INDEX IF NOT EXISTS storage_files_damaged_idx ON storage_files(root_type) WHERE integrity IN ('hollow', 'partial_hollow');
              UPDATE storage_files SET integrity = 'hollow'
                WHERE integrity IS NULL AND size_bytes >= 52428800 AND allocated_bytes > 0 AND allocated_bytes < size_bytes * 0.01;
            END IF;
          END IF;
        END $$`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (23, 'storage_file_integrity', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(24)) {
      await client.query("BEGIN");
      try {
        await applyMediaServerMigration(client, nowIso());
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (24, 'shared_media_servers', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(25)) {
      await client.query("BEGIN");
      try {
        // Session activity and device columns for idle timeouts and the session list, and a security event log.
        // Existing sessions keep working: their idle deadline starts with their first request after the upgrade.
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.sessions') IS NOT NULL THEN
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS id SERIAL;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS idle_expires_at TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cookie_reissued_at TEXT;
            CREATE UNIQUE INDEX IF NOT EXISTS sessions_id_idx ON sessions(id);
            CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
          END IF;
        END $$`);
        await client.query(`CREATE TABLE IF NOT EXISTS security_events (
          id SERIAL PRIMARY KEY, created_at TEXT NOT NULL, event TEXT NOT NULL, user_id INTEGER, username TEXT, session_id INTEGER,
          ip TEXT, socket_ip TEXT, user_agent TEXT, details TEXT NOT NULL DEFAULT '{}'
        )`);
        await client.query(`CREATE INDEX IF NOT EXISTS security_events_created_idx ON security_events(created_at, id)`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (25, 'auth_sessions_and_security_events', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(26)) {
      await client.query("BEGIN");
      try {
        // Stored Plex tokens and Jellyfin, Radarr and Sonarr API keys are sealed with the secret key.
        await encryptStoredSecrets(client, activeSecretBox(), nowIso());
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (26, 'encrypt_stored_credentials', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(27)) {
      await client.query("BEGIN");
      try {
        await applyBackupMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (27, 'database_backups', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(28)) {
      await client.query("BEGIN");
      try {
        await applyAccountsMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (28, 'accounts_and_roles', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(29)) {
      await client.query("BEGIN");
      try {
        // A new table and one defaulted column; existing purges and held files are untouched.
        await client.query(`ALTER TABLE orphan_purge_operations ADD COLUMN IF NOT EXISTS removed_links TEXT NOT NULL DEFAULT '[]'`);
        await client.query(`CREATE TABLE IF NOT EXISTS re_requests (
          id SERIAL PRIMARY KEY,
          job_id INTEGER NOT NULL,
          operation_id INTEGER NOT NULL,
          section TEXT NOT NULL,
          item_name TEXT NOT NULL,
          file_names TEXT NOT NULL DEFAULT '[]',
          was_linked BOOLEAN NOT NULL DEFAULT false,
          display_name TEXT NOT NULL,
          service TEXT,
          instance_id TEXT,
          instance_name TEXT,
          arr_item_id INTEGER,
          title TEXT,
          episodes TEXT,
          status TEXT NOT NULL,
          message TEXT,
          previous_monitored BOOLEAN,
          command_id INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          requested_at TEXT
        )`);
        await client.query(`DO $$ BEGIN
          IF to_regclass('public.jobs') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 're_requests_job_fk') THEN
            ALTER TABLE re_requests ADD CONSTRAINT re_requests_job_fk FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE;
          END IF;
          IF to_regclass('public.orphan_purge_operations') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 're_requests_operation_fk') THEN
            ALTER TABLE re_requests ADD CONSTRAINT re_requests_operation_fk FOREIGN KEY (operation_id) REFERENCES orphan_purge_operations(id) ON DELETE CASCADE;
          END IF;
        END $$`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS re_requests_operation_idx ON re_requests (operation_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS re_requests_status_idx ON re_requests (status, instance_id, id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS re_requests_instance_requested_idx ON re_requests (instance_id, requested_at)`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (29, 're_requests', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(30)) {
      await client.query("BEGIN");
      try {
        // One generated column; Postgres fills it for existing rows and keeps it current on every write.
        await applySearchTextMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (30, 'media_link_search_text', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(31)) {
      await client.query("BEGIN");
      try {
        await applyWorkerFileJobsMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (31, 'worker_file_jobs', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(32)) {
      await client.query("BEGIN");
      try {
        // Two defaulted columns; existing purge items read as deleted once, with no note.
        await client.query(`ALTER TABLE orphan_purge_operations ADD COLUMN IF NOT EXISTS delete_rounds INTEGER NOT NULL DEFAULT 1`);
        await client.query(`ALTER TABLE orphan_purge_operations ADD COLUMN IF NOT EXISTS note TEXT`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (32, 'purge_delete_rounds', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(33)) {
      await client.query("BEGIN");
      try {
        // Policies become per folder; each title-wide row is copied to every folder holding the title.
        await applyStoragePolicySectionMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (33, 'storage_policy_sections', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(34)) {
      await client.query("BEGIN");
      try {
        // Per-file audit state for the nightly rolling audit, and byte compare off for audits that never chose it.
        await applyAuditStateMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (34, 'audit_state', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(35)) {
      await client.query("BEGIN");
      try {
        // Rescans share the re-request table so they share its pacing. Existing rows are searches; a rescan after a symlink cleanup has no purge operation.
        await client.query(`ALTER TABLE re_requests ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT 'search'`);
        await client.query(`ALTER TABLE re_requests ALTER COLUMN operation_id DROP NOT NULL`);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (35, 'arr_rescans', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(36)) {
      await client.query("BEGIN");
      try {
        // File header check results per storage file. Existing files start unchecked and unqueued: the slow
        // background pass checks them, so the first scan after the upgrade does not treat the library as new.
        await applyFileHeaderMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (36, 'file_header_checks', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(37)) {
      await client.query("BEGIN");
      try {
        // Linked files that failed as "not a video" are checked again at the end of the next scan, so archives get their own reason.
        await applyHeaderArchiveRecheckMigration(client, nowIso());
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (37, 'header_archive_recheck', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(38)) {
      await client.query("BEGIN");
      try {
        // When each link was first seen broken, for the broken link review, and broken-link removals in the cleanup journal.
        await applyBrokenLinkMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (38, 'broken_link_review', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(39)) {
      await client.query("BEGIN");
      try {
        // Dupelix joins Plex and Jellyfin as a media server kind.
        await applyMediaServerKindMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (39, 'dupelix_media_servers', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(40)) {
      await client.query("BEGIN");
      try {
        // Drops the API key description a pre-release build stored; SRTL keeps none.
        await applyMediaServerKeyMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (40, 'media_server_api_keys', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(41)) {
      await client.query("BEGIN");
      try {
        // Invite links for Plex and Jellyfin, and the people who joined through them.
        await applyInvitationMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (41, 'invitations', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(42)) {
      await client.query("BEGIN");
      try {
        // Where library links into storage really lead, so a link through a symlinked folder protects its file.
        await applyLinkTargetMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (42, 'link_target_states', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    if (!applied.has(43)) {
      await client.query("BEGIN");
      try {
        // Marks copies whose remote source is being deleted, so a delete that was cut short is found again.
        await applySourceDeleteMigration(client);
        await client.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (43, 'source_delete_pending', $1)`, [nowIso()]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock($1)", [bootstrapLockKey]).catch(() => undefined);
    client.release();
  }
}

export async function openDatabase(options: DatabaseOpenOptions | string): Promise<DatabaseContext> {
  const databaseUrl = typeof options === "string" ? options : options.databaseUrl;
  const suppliedPool = typeof options === "string" ? undefined : options.pool;
  const pool = suppliedPool ?? createPool(databaseUrl);
  try {
    const shouldMigrate = typeof options === "string" ? true : options.migrate !== false;
    if (shouldMigrate) {
      await initializeDatabase(pool);
    } else {
      const migration = await pool.query<{ version: number }>("select version from schema_migrations order by version").catch((error: unknown) => {
        throw new Error("Database schema is not initialized. Run the migration service before starting SRTL Manager.", { cause: error });
      });
      const appliedVersions = new Set(migration.rows.map((row) => Number(row.version)));
      const missingVersions = Array.from({ length: currentSchemaVersion }, (_unused, index) => index + 1).filter((version) => !appliedVersions.has(version));
      if (missingVersions.length > 0) {
        throw new Error(`Database schema is out of date. Missing migration${missingVersions.length === 1 ? "" : "s"} ${missingVersions.join(", ")}; run the migration service.`);
      }
    }
    await verifySecretKey(pool, activeSecretBox(), {
      discardUnreadable: typeof options === "string" ? false : options.discardUnreadableCredentials === true,
      lockKey: bootstrapLockKey,
      timestamp: nowIso(),
      warn: (message) => console.warn(message)
    });
  } catch (error) {
    if (!suppliedPool) await endPool(pool).catch(() => undefined);
    throw error;
  }
  const db = drizzle(pool, { schema });
  return {
    pool,
    db,
    close: () => endPool(pool)
  };
}

export function nowIso(): string {
  return new Date().toISOString();
}

function resultRows<T extends QueryResultRow>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result && Array.isArray((result as QueryResult<QueryResultRow>).rows)) {
    return (result as QueryResult<T>).rows;
  }
  return [];
}

export async function dbAll<T extends QueryResultRow>(db: Db, query: SQL<unknown>): Promise<T[]> {
  return resultRows<T>(await db.execute(query));
}

export async function dbGet<T extends QueryResultRow>(db: Db, query: SQL<unknown>): Promise<T | undefined> {
  return (await dbAll<T>(db, query))[0];
}

export async function first<T>(rows: Promise<T[]>): Promise<T | undefined> {
  return (await rows)[0];
}

export async function getSetting(db: Db, key: string): Promise<string | null> {
  const row = await first(db.select().from(schema.appSettings).where(eq(schema.appSettings.key, key)).limit(1));
  return row?.value ?? null;
}

export async function setSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db
    .insert(schema.appSettings)
    .values({ key, value: JSON.stringify(value), updatedAt: nowIso() })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: JSON.stringify(value), updatedAt: nowIso() }
    });
}

export async function getJsonSetting<T>(db: Db, key: string, fallback: T): Promise<T> {
  const raw = await getSetting(db, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(`Stored setting "${key}" contains invalid JSON; repair or remove that setting before continuing.`, { cause: error });
  }
}

function normalizeSectionName(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object" && "name" in value) {
    const name = (value as { name?: unknown }).name;
    if (typeof name === "string") return name.trim() || null;
  }
  return null;
}

function normalizeSectionTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim() || null;
}

export function normalizeSectionSettings(value: unknown): SectionSettings {
  const input = value && typeof value === "object" ? (value as { sections?: unknown; sectionTitles?: unknown; sectionTypes?: unknown; sectionDefaultPolicies?: unknown }) : {};
  const rawSections = Array.isArray(input.sections) ? input.sections : [];
  const rawTitleMap = input.sectionTitles && typeof input.sectionTitles === "object" ? (input.sectionTitles as Record<string, unknown>) : {};
  const rawTypeMap = input.sectionTypes && typeof input.sectionTypes === "object" ? (input.sectionTypes as Record<string, unknown>) : {};
  const sections: string[] = [];
  const sectionTitles: Record<string, string> = {};
  const sectionTypes: Record<string, SectionContentType> = {};
  const rawDefaultPolicyMap = input.sectionDefaultPolicies && typeof input.sectionDefaultPolicies === "object" ? (input.sectionDefaultPolicies as Record<string, unknown>) : {};
  const sectionDefaultPolicies: Record<string, DefaultStoragePolicy> = {};
  const seen = new Set<string>();

  for (const rawSection of rawSections) {
    const name = normalizeSectionName(rawSection);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    sections.push(name);

    const inlineTitle = rawSection && typeof rawSection === "object" ? normalizeSectionTitle((rawSection as { title?: unknown; displayName?: unknown }).title ?? (rawSection as { displayName?: unknown }).displayName) : null;
    const mappedTitle = normalizeSectionTitle(rawTitleMap[name]);
    const title = mappedTitle ?? inlineTitle;
    if (title) sectionTitles[name] = title;

    const inlineType =
      rawSection && typeof rawSection === "object"
        ? normalizeSectionContentType((rawSection as { type?: unknown; contentType?: unknown }).type ?? (rawSection as { contentType?: unknown }).contentType)
        : null;
    sectionTypes[name] = normalizeSectionContentType(rawTypeMap[name]) ?? inlineType ?? inferSectionContentType(name);

    const defaultPolicy = rawDefaultPolicyMap[name];
    if (defaultPolicy === "location_1" || defaultPolicy === "location_2") sectionDefaultPolicies[name] = defaultPolicy;
  }

  return { sections, sectionTitles, sectionTypes, ...(Object.keys(sectionDefaultPolicies).length > 0 ? { sectionDefaultPolicies } : {}) };
}

export async function getSectionSettings(db: Db): Promise<SectionSettings> {
  return normalizeSectionSettings(await getJsonSetting<unknown>(db, "sections", { sections: [] }));
}
