import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { findActiveSession, hashToken } from "../src/server/auth";
import { currentSchemaVersion, endPool, openDatabase } from "../src/server/db/database";
import { createTestDatabase } from "./testDb";

describe("database shutdown", () => {
  it("returns from close only after every connection has disconnected", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    try {
      const database = await openDatabase(testDatabase.databaseUrl);
      // Hold several connections at once so the pool has more than one to shut down.
      await Promise.all(Array.from({ length: 4 }, () => database.pool.query("select pg_sleep(0.05)")));
      const connections = database.pool.totalCount;
      expect(connections).toBeGreaterThan(1);
      // The pool reports "remove" only once a connection's socket has actually closed.
      let disconnected = 0;
      database.pool.on("remove", () => { disconnected += 1; });
      await database.close();
      expect(disconnected).toBe(connections);

      const observer = new Pool({ connectionString: testDatabase.databaseUrl });
      try {
        const result = await observer.query<{ count: string }>("select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()");
        expect(Number(result.rows[0]?.count)).toBe(0);
      } finally {
        await endPool(observer);
      }
    } finally {
      await testDatabase.cleanup();
    }
  });

  it("keeps an idle connection cut by the server from becoming an uncaught error", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const database = await openDatabase(testDatabase.databaseUrl);
    const killer = new Pool({ connectionString: testDatabase.databaseUrl });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await database.pool.query("select 1");
      await killer.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()");
      await expect.poll(() => warn.mock.calls.some(([message]) => String(message).startsWith("Database connection lost while idle"))).toBe(true);
      // The pool has dropped the dead connection and opens a fresh one for the next query.
      const result = await database.pool.query<{ ok: number }>("select 1 as ok");
      expect(result.rows[0]?.ok).toBe(1);
    } finally {
      warn.mockRestore();
      await endPool(killer);
      await database.close();
      await testDatabase.cleanup();
    }
  });
});

describe("database bootstrap", () => {
  it("fails closed when production startup skips an uninitialized schema", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    try {
      await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow("Database schema is not initialized");
    } finally {
      await testDatabase.cleanup();
    }
  });

  it("fails closed when a migration gap exists below the current version", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      await database.pool.query(`DELETE FROM schema_migrations WHERE version = 4`);
    } finally {
      await database.close();
    }
    try {
      await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow(/Missing migrations? 4\b/);
    } finally {
      await testDatabase.cleanup();
    }
  });

  it("creates the current schema and applies versioned migrations idempotently", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const database = await openDatabase(testDatabase.databaseUrl);
    const secondDatabase = await openDatabase(testDatabase.databaseUrl);
    try {
      const columns = await database.pool.query<{ column_name: string }>(`
        select column_name
        from information_schema.columns
        where table_name = 'jobs'
      `);
      expect(columns.rows.map((column) => column.column_name)).toEqual(
        expect.arrayContaining(["locked_by", "locked_at", "heartbeat_at", "lease_version", "exclusive", "cancel_requested_at"])
      );

      const indexes = await database.pool.query<{ indexname: string }>(`
        select indexname
        from pg_indexes
        where tablename = 'jobs'
      `);
      expect(indexes.rows.map((index) => index.indexname)).toEqual(expect.arrayContaining(["jobs_status_idx", "jobs_heartbeat_idx"]));

      const migrations = await database.pool.query<{ version: number }>("select version from schema_migrations order by version");
      expect(migrations.rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }, { version: 17 }, { version: 18 }, { version: 19 }, { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }, { version: 24 }, { version: 25 }, { version: 26 }, { version: 27 }, { version: 28 }, { version: 29 }, { version: 30 }, { version: 31 }, { version: 32 }, { version: 33 }, { version: 34 }, { version: 35 }, { version: 36 }, { version: 37 }, { version: 38 }, { version: 39 }, { version: 40 }, { version: 41 }, { version: 42 }, { version: 43 }]);

      const unvalidatedConstraints = await database.pool.query<{ conname: string }>(`
        SELECT conname
        FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace
          AND convalidated = FALSE
      `);
      expect(unvalidatedConstraints.rows).toEqual([]);

      const workerColumns = await database.pool.query<{ column_name: string }>(`
        select column_name
        from information_schema.columns
        where table_name = 'worker_heartbeats'
      `);
      expect(workerColumns.rows.map((column) => column.column_name)).toEqual(
        expect.arrayContaining(["worker_id", "started_at", "heartbeat_at", "status", "capacity"])
      );
      const workerIndexes = await database.pool.query<{ indexname: string }>(`
        SELECT indexname FROM pg_indexes WHERE tablename = 'worker_heartbeats'
      `);
      expect(workerIndexes.rows.map((index) => index.indexname)).toContain("worker_heartbeats_status_heartbeat_idx");
      const copyOperationColumns = await database.pool.query<{ column_name: string; is_nullable: string }>(`
        SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'copy_operations'
      `);
      for (const columnName of ["temp_identity", "destination_identity", "displaced_identity", "reconciliation_resolved_at"]) {
        expect(copyOperationColumns.rows).toContainEqual({ column_name: columnName, is_nullable: "YES" });
      }
      const cleanupColumns = await database.pool.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns WHERE table_name = 'symlink_cleanup_operations'
      `);
      expect(cleanupColumns.rows.map((column) => column.column_name)).toEqual(
        expect.arrayContaining(["job_id", "source_job_id", "media_link_id", "link_path", "expected_target_path", "stage", "error_message"])
      );
      const pathMigrationColumns = await database.pool.query<{ column_name: string; is_nullable: string }>(`
        SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'path_migration_items'
      `);
      expect(pathMigrationColumns.rows).toContainEqual({ column_name: "target_identity", is_nullable: "YES" });
      const insertedHeartbeat = await database.pool.query<{ capacity: string }>(`
        INSERT INTO worker_heartbeats (worker_id, started_at, heartbeat_at, status)
        VALUES ('default-capacity-worker', '2026-07-29T00:00:00.000Z', '2026-07-29T00:00:00.000Z', 'running')
        RETURNING capacity
      `);
      expect(insertedHeartbeat.rows).toEqual([{ capacity: "1" }]);

      const insertedJob = await database.pool.query<{ id: number; lease_version: number; exclusive: boolean }>(`
        INSERT INTO jobs (type, status, created_at, progress)
        VALUES ('copy', 'queued', '2026-07-29T00:00:00.000Z', '{}')
        RETURNING id, lease_version, exclusive
      `);
      expect(insertedJob.rows[0]).toMatchObject({ lease_version: 0, exclusive: true });

      const jobId = insertedJob.rows[0]!.id;
      const insertedClaim = await database.pool.query<{ access: string }>(`
        INSERT INTO job_resource_claims (job_id, resource_type, resource_key, created_at)
        VALUES ($1, 'path', '/media/title', '2026-07-29T00:00:00.000Z')
        RETURNING access
      `, [jobId]);
      expect(insertedClaim.rows).toEqual([{ access: "exclusive" }]);
      await expect(
        database.pool.query(
          `INSERT INTO job_resource_claims (job_id, resource_type, resource_key, access, created_at) VALUES ($1, 'path', '/media/other', 'invalid', '2026-07-29T00:00:00.000Z')`,
          [jobId]
        )
      ).rejects.toThrow();

      const claimIndexes = await database.pool.query<{ indexname: string }>(`
        SELECT indexname FROM pg_indexes WHERE tablename = 'job_resource_claims'
      `);
      expect(claimIndexes.rows.map((index) => index.indexname)).toEqual(
        expect.arrayContaining(["job_resource_claims_job_resource_idx", "job_resource_claims_lookup_idx"])
      );

      await database.pool.query(`DELETE FROM jobs WHERE id = $1`, [jobId]);
      expect((await database.pool.query<{ count: string }>(`SELECT count(*) FROM job_resource_claims WHERE job_id = $1`, [jobId])).rows).toEqual([
        { count: "0" }
      ]);
    } finally {
      await secondDatabase.close();
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("backfills durable resolution markers for copy journals already closed by reconciliation", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const legacyPool = new Pool({ connectionString: testDatabase.databaseUrl });
    try {
      await legacyPool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
      await legacyPool.query(`INSERT INTO schema_migrations (version, name, applied_at) SELECT version, 'legacy', now()::text FROM generate_series(1, 11) AS version`);
      await legacyPool.query(`
        CREATE TABLE copy_operations (
          id SERIAL PRIMARY KEY,
          error_message TEXT,
          updated_at TEXT,
          completed_at TEXT
        )
      `);
      await legacyPool.query(
        `
          INSERT INTO copy_operations (error_message, updated_at, completed_at)
          VALUES
            ('Automatically closed after recheck: settled journal', $1, $2),
            ('Unrelated copy failure', $1, $2)
        `,
        ["2026-08-02T21:00:00.000Z", "2026-08-02T21:01:00.000Z"]
      );
    } finally {
      await endPool(legacyPool);
    }

    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      expect(
        (await database.pool.query<{ id: number; reconciliation_resolved_at: string | null }>(
          `SELECT id, reconciliation_resolved_at FROM copy_operations ORDER BY id`
        )).rows
      ).toEqual([
        { id: 1, reconciliation_resolved_at: "2026-08-02T21:01:00.000Z" },
        { id: 2, reconciliation_resolved_at: null }
      ]);
      expect((await database.pool.query<{ version: number; name: string }>(`SELECT version, name FROM schema_migrations WHERE version = 12`)).rows).toEqual([
        { version: 12, name: "durable_copy_reconciliation_resolution" }
      ]);
    } finally {
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("migrates legacy assignment policies and copy snapshots to location identities", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const legacyPool = new Pool({ connectionString: testDatabase.databaseUrl });
    try {
      await legacyPool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
      await legacyPool.query(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial', now()::text), (2, 'hardening', now()::text), (3, 'cleanup', now()::text)`);
      await legacyPool.query(`CREATE TABLE media_links (id SERIAL PRIMARY KEY, storage_policy TEXT NOT NULL, is_assigned_remote BOOLEAN NOT NULL)`);
      await legacyPool.query(`ALTER TABLE media_links ADD CONSTRAINT media_links_policy_check CHECK (storage_policy IN ('unassigned', 'assign_local', 'assign_remote'))`);
      await legacyPool.query(`CREATE TABLE storage_files (id SERIAL PRIMARY KEY, storage_policy TEXT NOT NULL)`);
      await legacyPool.query(`ALTER TABLE storage_files ADD CONSTRAINT storage_files_policy_check CHECK (storage_policy IN ('unassigned', 'assign_local', 'assign_remote'))`);
      await legacyPool.query(`CREATE TABLE storage_policies (id SERIAL PRIMARY KEY, policy TEXT NOT NULL)`);
      await legacyPool.query(`ALTER TABLE storage_policies ADD CONSTRAINT storage_policies_policy_check CHECK (policy IN ('assign_local', 'assign_remote'))`);
      await legacyPool.query(`CREATE TABLE copy_operations (id SERIAL PRIMARY KEY, original_link_state TEXT NOT NULL)`);
      await legacyPool.query(`CREATE TABLE jobs (id SERIAL PRIMARY KEY)`);
      await legacyPool.query(`CREATE TABLE worker_heartbeats (worker_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, status TEXT NOT NULL)`);
      await legacyPool.query(`CREATE TABLE path_migration_items (id SERIAL PRIMARY KEY)`);
      await legacyPool.query(`INSERT INTO media_links (storage_policy, is_assigned_remote) VALUES ('assign_local', false), ('assign_remote', true), ('unassigned', false)`);
      await legacyPool.query(`INSERT INTO storage_files (storage_policy) VALUES ('assign_local'), ('assign_remote'), ('unassigned')`);
      await legacyPool.query(`INSERT INTO storage_policies (policy) VALUES ('assign_local'), ('assign_remote')`);
      await legacyPool.query(`INSERT INTO copy_operations (original_link_state) VALUES ($1)`, [
        JSON.stringify({ id: 7, storagePolicy: "assign_remote", isAssignedRemote: true })
      ]);
    } finally {
      await endPool(legacyPool);
    }

    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      expect((await database.pool.query<{ storage_policy: string }>(`SELECT storage_policy FROM media_links ORDER BY id`)).rows).toEqual([
        { storage_policy: "location_1" },
        { storage_policy: "location_2" },
        { storage_policy: "unassigned" }
      ]);
      expect((await database.pool.query<{ storage_policy: string }>(`SELECT storage_policy FROM storage_files ORDER BY id`)).rows).toEqual([
        { storage_policy: "location_1" },
        { storage_policy: "location_2" },
        { storage_policy: "unassigned" }
      ]);
      expect((await database.pool.query<{ policy: string }>(`SELECT policy FROM storage_policies ORDER BY id`)).rows).toEqual([
        { policy: "location_1" },
        { policy: "location_2" }
      ]);

      const snapshot = JSON.parse((await database.pool.query<{ original_link_state: string }>(`SELECT original_link_state FROM copy_operations`)).rows[0]!.original_link_state) as Record<string, unknown>;
      expect(snapshot).toMatchObject({ id: 7, storagePolicy: "location_2" });
      expect(snapshot).not.toHaveProperty("isAssignedRemote");

      const columns = await database.pool.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns WHERE table_name = 'media_links'
      `);
      expect(columns.rows.map((column) => column.column_name)).not.toContain("is_assigned_remote");
      expect((await database.pool.query<{ version: number }>(`SELECT version FROM schema_migrations ORDER BY version`)).rows).toEqual([
        { version: 1 },
        { version: 2 },
        { version: 3 },
        { version: 4 },
        { version: 5 },
        { version: 6 },
        { version: 7 },
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
        { version: 13 },
        { version: 14 },
        { version: 15 },
        { version: 16 },
        { version: 17 },
        { version: 18 },
        { version: 19 },
        { version: 20 },
        { version: 21 },
        { version: 22 },
        { version: 23 },
        { version: 24 },
        { version: 25 },
        { version: 26 },
        { version: 27 },
        { version: 28 },
        { version: 29 },
        { version: 30 },
        { version: 31 },
        { version: 32 },
        { version: 33 },
        { version: 34 },
        { version: 35 },
        { version: 36 },
        { version: 37 },
        { version: 38 },
        { version: 39 },
        { version: 40 },
        { version: 41 },
        { version: 42 },
        { version: 43 }
      ]);
    } finally {
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("clears storage policies that are not backed by one current symlink policy", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const legacyPool = new Pool({ connectionString: testDatabase.databaseUrl });
    try {
      await legacyPool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
      await legacyPool.query(`
        INSERT INTO schema_migrations (version, name, applied_at)
        VALUES
          (1, 'initial_postgres_schema', now()::text),
          (2, 'beta_security_and_recovery', now()::text),
          (3, 'beta_runtime_health_and_cleanup', now()::text),
          (4, 'location_identity_storage_policies', now()::text),
          (5, 'multi_worker_job_claims', now()::text),
          (6, 'copy_operation_file_identities', now()::text),
          (7, 'path_migration_target_identities', now()::text)
      `);
      await legacyPool.query(`CREATE TABLE storage_files (id SERIAL PRIMARY KEY, storage_policy TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      await legacyPool.query(`
        CREATE TABLE media_links (
          id SERIAL PRIMARY KEY,
          resolved_storage_file_id INTEGER,
          storage_policy TEXT NOT NULL,
          missing_since TEXT
        )
      `);
      await legacyPool.query(`
        INSERT INTO storage_files (storage_policy, updated_at)
        VALUES ('location_1', now()::text), ('location_1', now()::text), ('location_1', now()::text), ('location_2', now()::text)
      `);
      await legacyPool.query(`
        INSERT INTO media_links (resolved_storage_file_id, storage_policy, missing_since)
        VALUES
          (1, 'location_1', NULL),
          (3, 'location_1', NULL),
          (3, 'location_2', NULL),
          (4, 'location_2', now()::text)
      `);
    } finally {
      await endPool(legacyPool);
    }

    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      expect((await database.pool.query<{ id: number; storage_policy: string }>(`SELECT id, storage_policy FROM storage_files ORDER BY id`)).rows).toEqual([
        { id: 1, storage_policy: "location_1" },
        { id: 2, storage_policy: "unassigned" },
        { id: 3, storage_policy: "unassigned" },
        { id: 4, storage_policy: "unassigned" }
      ]);
      expect((await database.pool.query<{ version: number; name: string }>(`SELECT version, name FROM schema_migrations WHERE version = 8`)).rows).toEqual([
        { version: 8, name: "linked_storage_file_policies" }
      ]);
    } finally {
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("upgrades active version-four jobs as conservative exclusive leases", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const legacyPool = new Pool({ connectionString: testDatabase.databaseUrl });
    try {
      await legacyPool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
      await legacyPool.query(`
        INSERT INTO schema_migrations (version, name, applied_at)
        VALUES
          (1, 'initial', now()::text),
          (2, 'hardening', now()::text),
          (3, 'cleanup', now()::text),
          (4, 'location_identity', now()::text)
      `);
      await legacyPool.query(`
        CREATE TABLE jobs (
          id SERIAL PRIMARY KEY,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT,
          locked_by TEXT,
          locked_at TEXT,
          heartbeat_at TEXT,
          cancel_requested_at TEXT,
          progress TEXT NOT NULL
        )
      `);
      await legacyPool.query(`CREATE TABLE worker_heartbeats (worker_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, status TEXT NOT NULL)`);
      await legacyPool.query(`CREATE TABLE copy_operations (id SERIAL PRIMARY KEY)`);
      await legacyPool.query(`CREATE TABLE path_migration_items (id SERIAL PRIMARY KEY)`);
      await legacyPool.query(`
        INSERT INTO worker_heartbeats (worker_id, started_at, heartbeat_at, status)
        VALUES ('legacy-worker-process', now()::text, now()::text, 'running')
      `);
      await legacyPool.query(`
        INSERT INTO jobs (type, status, created_at, started_at, locked_by, locked_at, heartbeat_at, progress)
        VALUES
          ('copy', 'queued', now()::text, NULL, NULL, NULL, NULL, '{}'),
          ('scan', 'running', now()::text, now()::text, 'legacy-worker', now()::text, now()::text, '{}')
      `);
    } finally {
      await endPool(legacyPool);
    }

    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      const rows = await database.pool.query<{ status: string; lease_version: number; exclusive: boolean }>(`
        SELECT status, lease_version, exclusive FROM jobs ORDER BY id
      `);
      expect(rows.rows).toEqual([
        { status: "queued", lease_version: 0, exclusive: true },
        { status: "running", lease_version: 0, exclusive: true }
      ]);
      expect(
        (await database.pool.query<{ worker_id: string; capacity: string }>(`SELECT worker_id, capacity FROM worker_heartbeats`)).rows
      ).toEqual([{ worker_id: "legacy-worker-process", capacity: "1" }]);
      const identityColumns = await database.pool.query<{ column_name: string; is_nullable: string }>(`
        SELECT column_name, is_nullable
        FROM information_schema.columns
        WHERE table_name = 'copy_operations' AND column_name IN ('temp_identity', 'destination_identity', 'displaced_identity')
        ORDER BY column_name
      `);
      expect(identityColumns.rows).toEqual([
        { column_name: "destination_identity", is_nullable: "YES" },
        { column_name: "displaced_identity", is_nullable: "YES" },
        { column_name: "temp_identity", is_nullable: "YES" }
      ]);
    } finally {
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("repairs version-five schemas missing copy and path-migration file identities", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const legacyPool = new Pool({ connectionString: testDatabase.databaseUrl });
    try {
      await legacyPool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
      await legacyPool.query(`
        INSERT INTO schema_migrations (version, name, applied_at)
        VALUES
          (1, 'initial_postgres_schema', now()::text),
          (2, 'beta_security_and_recovery', now()::text),
          (3, 'beta_runtime_health_and_cleanup', now()::text),
          (4, 'location_identity_storage_policies', now()::text),
          (5, 'multi_worker_job_claims', now()::text)
      `);
      await legacyPool.query(`CREATE TABLE copy_operations (id SERIAL PRIMARY KEY)`);
      await legacyPool.query(`CREATE TABLE path_migration_items (id SERIAL PRIMARY KEY)`);
      await legacyPool.query(`INSERT INTO path_migration_items DEFAULT VALUES`);
    } finally {
      await endPool(legacyPool);
    }

    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      const identityColumns = await database.pool.query<{ column_name: string; is_nullable: string }>(`
        SELECT column_name, is_nullable
        FROM information_schema.columns
        WHERE table_name = 'copy_operations' AND column_name IN ('temp_identity', 'destination_identity', 'displaced_identity')
        ORDER BY column_name
      `);
      expect(identityColumns.rows).toEqual([
        { column_name: "destination_identity", is_nullable: "YES" },
        { column_name: "displaced_identity", is_nullable: "YES" },
        { column_name: "temp_identity", is_nullable: "YES" }
      ]);
      expect((await database.pool.query<{ target_identity: string | null }>(`SELECT target_identity FROM path_migration_items`)).rows).toEqual([
        { target_identity: null }
      ]);
      expect(
        (await database.pool.query<{ version: number; name: string }>(`SELECT version, name FROM schema_migrations WHERE version >= 5 ORDER BY version`)).rows
      ).toEqual([
        { version: 5, name: "multi_worker_job_claims" },
        { version: 6, name: "copy_operation_file_identities" },
        { version: 7, name: "path_migration_target_identities" },
        { version: 8, name: "linked_storage_file_policies" },
        { version: 9, name: "immutable_job_inputs_and_selections" },
        { version: 10, name: "retention_and_history_indexes" },
        { version: 11, name: "validate_integrity_constraints" },
        { version: 12, name: "durable_copy_reconciliation_resolution" },
        { version: 13, name: "failed_copy_symlink_cleanup" },
        { version: 14, name: "radarr_policy_and_refresh" },
        { version: 15, name: "radarr_copy_monitoring" },
        { version: 16, name: "orphan_purge" },
        { version: 17, name: "orphan_path_indexes" },
        { version: 18, name: "scan_inventory_health" },
        { version: 19, name: "radarr_instances" },
        { version: 20, name: "radarr_per_title_monitoring" },
        { version: 21, name: "sonarr_integration" },
        { version: 22, name: "watch_sync" },
        { version: 23, name: "storage_file_integrity" },
        { version: 24, name: "shared_media_servers" },
        { version: 25, name: "auth_sessions_and_security_events" },
        { version: 26, name: "encrypt_stored_credentials" },
        { version: 27, name: "database_backups" },
        { version: 28, name: "accounts_and_roles" },
        { version: 29, name: "re_requests" },
        { version: 30, name: "media_link_search_text" },
        { version: 31, name: "worker_file_jobs" },
        { version: 32, name: "purge_delete_rounds" },
        { version: 33, name: "storage_policy_sections" },
        { version: 34, name: "audit_state" },
        { version: 35, name: "arr_rescans" },
        { version: 36, name: "file_header_checks" },
        { version: 37, name: "header_archive_recheck" },
        { version: 38, name: "broken_link_review" },
        { version: 39, name: "dupelix_media_servers" },
        { version: 40, name: "media_server_api_keys" },
        { version: 41, name: "invitations" },
        { version: 42, name: "link_target_states" },
        { version: 43, name: "source_delete_pending" }
      ]);
    } finally {
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("allows backup jobs on a database from before migration 27 and keeps its job history", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const first = await openDatabase(testDatabase.databaseUrl);
    await first.pool.query(`INSERT INTO jobs (type, status, created_at, progress) VALUES ('scan', 'completed', now()::text, '{}')`);
    await first.pool.query(`ALTER TABLE jobs DROP CONSTRAINT jobs_type_check`);
    await first.pool.query(`ALTER TABLE jobs ADD CONSTRAINT jobs_type_check CHECK (type IN ('scan', 'audit', 'copy', 'symlink_cleanup', 'orphan_purge', 'path_migration', 'watch_sync'))`);
    await first.pool.query(`DELETE FROM schema_migrations WHERE version = 27`);
    await expect(first.pool.query(`INSERT INTO jobs (type, status, created_at, progress) VALUES ('backup', 'queued', now()::text, '{}')`)).rejects.toThrow(/jobs_type_check/);
    await first.close();

    const upgraded = await openDatabase(testDatabase.databaseUrl);
    try {
      await upgraded.pool.query(`INSERT INTO jobs (type, status, created_at, progress) VALUES ('backup', 'queued', now()::text, '{}')`);
      expect((await upgraded.pool.query<{ type: string }>(`SELECT type FROM jobs ORDER BY id`)).rows).toEqual([{ type: "scan" }, { type: "backup" }]);
      const definition = await upgraded.pool.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'jobs_type_check'`);
      for (const type of ["scan", "audit", "copy", "symlink_cleanup", "orphan_purge", "path_migration", "watch_sync", "backup"]) expect(definition.rows[0]?.def).toContain(`'${type}'`);
    } finally {
      await upgraded.close();
      await testDatabase.cleanup();
    }
  });

  it("adds session activity columns and the security event log without signing anyone out", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const initial = await openDatabase(testDatabase.databaseUrl);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString();
    try {
      // Put the schema back to migration 24 with a session issued before the upgrade.
      await initial.pool.query(`DROP TABLE security_events`);
      await initial.pool.query(`DROP INDEX sessions_id_idx`);
      await initial.pool.query(`DROP INDEX sessions_user_idx`);
      await initial.pool.query(`ALTER TABLE sessions DROP COLUMN id, DROP COLUMN last_seen_at, DROP COLUMN idle_expires_at, DROP COLUMN ip, DROP COLUMN user_agent, DROP COLUMN cookie_reissued_at`);
      await initial.pool.query(`DELETE FROM schema_migrations WHERE version = 25`);
      await initial.pool.query(`INSERT INTO admin_users (username, password_hash, created_at, role) VALUES ('alex_03', 'scrypt$salt$digest', now()::text, 'owner')`);
      await initial.pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at, created_at) SELECT $1, id, $2, now()::text FROM admin_users`, [hashToken("legacy-token"), expiresAt]);
    } finally {
      await initial.close();
    }

    await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow(/Missing migration 25\b/);

    const database = await openDatabase(testDatabase.databaseUrl);
    try {
      const sessionColumns = await database.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'sessions'`);
      expect(sessionColumns.rows.map((row) => row.column_name)).toEqual(
        expect.arrayContaining(["id", "last_seen_at", "idle_expires_at", "ip", "user_agent", "cookie_reissued_at"])
      );
      const legacy = (await database.pool.query<{ id: number; last_seen_at: string | null; idle_expires_at: string | null }>(`SELECT id, last_seen_at, idle_expires_at FROM sessions`)).rows;
      expect(legacy).toEqual([{ id: expect.any(Number), last_seen_at: null, idle_expires_at: null }]);
      // The pre-upgrade session is still valid; its idle clock starts on first use.
      await expect(findActiveSession(database.db, hashToken("legacy-token"))).resolves.toMatchObject({ username: "alex_03", expiresAt, idleExpiresAt: null });

      const eventColumns = await database.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'security_events' ORDER BY ordinal_position`);
      expect(eventColumns.rows.map((row) => row.column_name)).toEqual(["id", "created_at", "event", "user_id", "username", "session_id", "ip", "socket_ip", "user_agent", "details"]);
      expect((await database.pool.query<{ version: number; name: string }>(`SELECT version, name FROM schema_migrations WHERE version = 25`)).rows).toEqual([
        { version: 25, name: "auth_sessions_and_security_events" }
      ]);
    } finally {
      await database.close();
      await testDatabase.cleanup();
    }
  });

  it("refuses a no-migrate start without migration 35, then adds the re-request action column with existing rows as searches", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    try {
      const initial = await openDatabase(testDatabase.databaseUrl);
      try {
        const latest = await initial.pool.query<{ version: number }>(`SELECT max(version) AS version FROM schema_migrations`);
        // The no-migrate startup check trusts this constant, so it must name the newest migration.
        expect(Number(latest.rows[0]!.version)).toBe(currentSchemaVersion);
        await initial.pool.query(`INSERT INTO jobs (type, status, progress, created_at) VALUES ('orphan_purge', 'completed', '{}', now()::text)`);
        await initial.pool.query(`INSERT INTO orphan_purge_operations (job_id, storage_file_id, root_type, target_kind, file_path, size_bytes, mtime_ms, mode, stage, created_at, updated_at) SELECT id, 1, 'local', 'damaged_file', '/example/file.mkv', 1, 1, 'delete', 'deleted', now()::text, now()::text FROM jobs`);
        await initial.pool.query(`INSERT INTO re_requests (job_id, operation_id, section, item_name, display_name, status, created_at, updated_at) SELECT job_id, id, 'movies', 'Example (2020)', 'file.mkv', 'requested', now()::text, now()::text FROM orphan_purge_operations`);
        // Put the schema back to migration 34.
        await initial.pool.query(`ALTER TABLE re_requests DROP COLUMN action`);
        await initial.pool.query(`ALTER TABLE re_requests ALTER COLUMN operation_id SET NOT NULL`);
        await initial.pool.query(`DELETE FROM schema_migrations WHERE version = 35`);
      } finally {
        await initial.close();
      }

      await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow(/Missing migration 35\b/);

      const database = await openDatabase(testDatabase.databaseUrl);
      try {
        await expect(database.pool.query(`SELECT action FROM re_requests`)).resolves.toMatchObject({ rows: [{ action: "search" }] });
        const nullable = await database.pool.query<{ is_nullable: string }>(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 're_requests' AND column_name = 'operation_id'`);
        expect(nullable.rows).toEqual([{ is_nullable: "YES" }]);
      } finally {
        await database.close();
      }
      await (await openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).close();
    } finally {
      await testDatabase.cleanup();
    }
  });

  it("refuses a no-migrate start without migration 36, then adds header check columns with every existing file unchecked and unqueued", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    const headerColumns = ["header_status", "header_reason", "header_checked_at", "header_checked_size_bytes", "header_checked_mtime_ms", "header_queued_at"];
    try {
      const initial = await openDatabase(testDatabase.databaseUrl);
      try {
        await initial.pool.query(`
          INSERT INTO storage_files (root_type, root_path, section, item_name, relative_path, file_path, size_bytes, mtime_ms, first_seen_at, last_seen_at, last_changed_at, last_seen_job_id, updated_at)
          VALUES ('remote', '/example/remote', 'movies', 'Example Film (2020)', 'movies/Example Film (2020)/film.mkv', '/example/remote/movies/Example Film (2020)/film.mkv', 2000000, 1, now()::text, now()::text, now()::text, 1, now()::text)
        `);
        // Put the schema back to migration 35.
        for (const column of headerColumns) await initial.pool.query(`ALTER TABLE storage_files DROP COLUMN ${column}`);
        await initial.pool.query(`DELETE FROM schema_migrations WHERE version = 36`);
      } finally {
        await initial.close();
      }

      await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow(/Missing migration 36\b/);

      const database = await openDatabase(testDatabase.databaseUrl);
      try {
        expect(currentSchemaVersion).toBeGreaterThanOrEqual(36);
        const columns = await database.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'storage_files'`);
        expect(columns.rows.map((row) => row.column_name)).toEqual(expect.arrayContaining(headerColumns));
        // A file that was there before the upgrade is for the background pass, never the end of a scan.
        await expect(database.pool.query(`SELECT header_status, header_queued_at FROM storage_files`)).resolves.toMatchObject({ rows: [{ header_status: null, header_queued_at: null }] });
        const indexes = await database.pool.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'storage_files'`);
        expect(indexes.rows.map((row) => row.indexname)).toEqual(expect.arrayContaining(["storage_files_header_pending_idx", "storage_files_header_queued_idx", "storage_files_header_failed_idx"]));
      } finally {
        await database.close();
      }
      await (await openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).close();
    } finally {
      await testDatabase.cleanup();
    }
  });

  it("refuses a no-migrate start without migration 37, then queues linked 'not a video' failures for a new check", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    try {
      const initial = await openDatabase(testDatabase.databaseUrl);
      try {
        const file = (name: string, status: string, reason: string, missing = false) => initial.pool.query(
          `INSERT INTO storage_files (root_type, root_path, section, item_name, relative_path, file_path, size_bytes, mtime_ms, first_seen_at, last_seen_at, last_changed_at, missing_since, last_seen_job_id, updated_at,
             header_status, header_reason, header_checked_at, header_checked_size_bytes, header_checked_mtime_ms)
           VALUES ('local', '/example/local', 'movies', $1, 'movies/' || $1 || '/film.mkv', '/example/local/movies/' || $1 || '/film.mkv', 2000000, 1, 't', 't', 't', $4, 1, 't', $2, $3, 't', 2000000, 1)
           RETURNING id`,
          [name, status, reason, missing ? "t" : null]
        );
        const link = (name: string, fileId: number) => initial.pool.query(
          `INSERT INTO media_links (section, item_name, relative_path, link_path, target_path, kind, target_exists, is_media, resolved_storage_file_id, updated_at)
           VALUES ('movies', $1, $1 || '/film.mkv', '/example/links/movies/' || $1 || '/film.mkv', '/example/local/movies/' || $1 || '/film.mkv', 'local', true, true, $2, 't')`,
          [name, fileId]
        );
        for (const [name, status, reason, linked, missing] of [
          ["Linked Unknown Film", "fail", "not_video", true, false],
          ["Linked Zero Film", "fail", "zeros", true, false],
          ["Linked Good Film", "pass", "matroska", true, false],
          ["Orphan Unknown Film", "fail", "not_video", false, false],
          ["Gone Unknown Film", "fail", "not_video", true, true]
        ] as const) {
          const inserted = await file(name, status, reason, missing);
          if (linked) await link(name, Number(inserted.rows[0]!.id));
        }
        await initial.pool.query(`DELETE FROM schema_migrations WHERE version = 37`);
      } finally {
        await initial.close();
      }

      await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow(/Missing migration 37\b/);

      const database = await openDatabase(testDatabase.databaseUrl);
      try {
        expect(currentSchemaVersion).toBe(43);
        const rows = await database.pool.query<{ item_name: string; header_status: string; header_reason: string; queued: boolean }>(
          `SELECT item_name, header_status, header_reason, header_queued_at IS NOT NULL AS queued FROM storage_files`
        );
        const byName = Object.fromEntries(rows.rows.map((row) => [row.item_name, row]));
        // Only the linked, present "not a video" failure is queued; every result is kept as it was.
        expect(byName["Linked Unknown Film"]).toMatchObject({ header_status: "fail", header_reason: "not_video", queued: true });
        expect(byName["Linked Zero Film"]).toMatchObject({ header_status: "fail", header_reason: "zeros", queued: false });
        expect(byName["Linked Good Film"]).toMatchObject({ header_status: "pass", queued: false });
        expect(byName["Orphan Unknown Film"]).toMatchObject({ header_status: "fail", header_reason: "not_video", queued: false });
        expect(byName["Gone Unknown Film"]).toMatchObject({ header_status: "fail", header_reason: "not_video", queued: false });
      } finally {
        await database.close();
      }
    } finally {
      await testDatabase.cleanup();
    }
  });
  it("refuses a no-migrate start without migration 38, then dates existing broken links and accepts skipped cleanup rows", async () => {
    const testDatabase = await createTestDatabase({ empty: true });
    try {
      const initial = await openDatabase(testDatabase.databaseUrl);
      try {
        const link = (name: string, kind: string) => initial.pool.query(
          `INSERT INTO media_links (section, item_name, relative_path, link_path, target_path, kind, target_exists, is_media, last_changed_at, updated_at)
           VALUES ('movies', $1, $1 || '/film.mkv', '/example/links/movies/' || $1 || '/film.mkv', '/example/remote/movies/' || $1 || '/film.mkv', $2, $2 <> 'broken', true, '2026-11-01T00:00:00.000Z', 't')`,
          [name, kind]
        );
        await link("Broken Lantern", "broken");
        await link("Working Lantern", "remote");
        await initial.pool.query(`UPDATE media_links SET broken_since = NULL`);
        await initial.pool.query(`ALTER TABLE symlink_cleanup_operations DROP CONSTRAINT IF EXISTS symlink_cleanup_operations_reason_check`);
        await initial.pool.query(`ALTER TABLE symlink_cleanup_operations DROP COLUMN reason`);
        await initial.pool.query(`DELETE FROM schema_migrations WHERE version = 38`);
      } finally {
        await initial.close();
      }

      await expect(openDatabase({ databaseUrl: testDatabase.databaseUrl, migrate: false })).rejects.toThrow(/Missing migration 38\b/);

      const database = await openDatabase(testDatabase.databaseUrl);
      try {
        expect(currentSchemaVersion).toBe(43);
        const rows = await database.pool.query<{ item_name: string; broken_since: string | null }>(`SELECT item_name, broken_since FROM media_links ORDER BY item_name`);
        expect(rows.rows).toEqual([
          { item_name: "Broken Lantern", broken_since: "2026-11-01T00:00:00.000Z" },
          { item_name: "Working Lantern", broken_since: null }
        ]);
        const job = await database.pool.query<{ id: number }>(`INSERT INTO jobs (type, status, created_at, progress) VALUES ('symlink_cleanup', 'completed', 't', '{}') RETURNING id`);
        const linkId = (await database.pool.query<{ id: number }>(`SELECT id FROM media_links WHERE item_name = 'Broken Lantern'`)).rows[0]!.id;
        await database.pool.query(
          `INSERT INTO symlink_cleanup_operations (job_id, media_link_id, link_path, expected_target_path, reason, stage, created_at, updated_at) VALUES ($1, $2, '/l', '/t', 'broken_link', 'skipped', 't', 't')`,
          [job.rows[0]!.id, linkId]
        );
        await expect(database.pool.query(`SELECT reason FROM symlink_cleanup_operations`)).resolves.toMatchObject({ rows: [{ reason: "broken_link" }] });
      } finally {
        await database.close();
      }
    } finally {
      await testDatabase.cleanup();
    }
  });
});
