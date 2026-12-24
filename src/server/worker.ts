import "./lib/threadPool";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { loadConfig, secretKeyOptions } from "./config";
import { getJsonSetting, nowIso, openDatabase } from "./db/database";
import type { PathsSettings } from "../shared/types";
import { CopyTransferLimiter } from "./jobs/copyLimiter";
import { JobRunner, JobWorker } from "./jobs/jobRunner";
import { startScheduledInventoryScan } from "./jobs/scheduledScans";
import { startScheduledRollingAudit } from "./jobs/scheduledAudits";
import { refreshBackupStatusIfDue, startScheduledBackup } from "./jobs/scheduledBackups";
import { workerProcessLockKey } from "./jobs/scheduling";
import { reconcileEnvironmentPaths } from "./lib/pathConfiguration";
import { pruneExpiredSessions, pruneTerminalJobHistory } from "./lib/historyRetention";
import { pruneWorkerHeartbeatHistory, recordWorkerHeartbeat } from "./lib/workerHeartbeats";
import { queueCopiedTitleMonitorUpdates, radarrMediaExpectation, startRadarrWork } from "./lib/radarr";
import { queueCopiedSonarrEpisodes, sonarrMediaExpectation, startSonarrWork } from "./lib/sonarr";
import { refreshBackupStatus } from "./lib/backups";
import { reRequestPassMs, startReRequestWork } from "./lib/reRequests";
import { expireHeldOrphans } from "./jobs/orphanPurge";
import { runWatchSyncWork } from "./lib/watchSyncEngine";
import { startInviteExpiryIfDue } from "./lib/invitations/invitations";
import { configureExtraSymlinkFolders } from "./lib/extraSymlinkFolders";
import { configureOutboundPolicy } from "./lib/outboundPolicy";
import { loadAndInstallSecretKey } from "./lib/secretBox";
import { headerCheckLimits, runHeaderBackfillPass } from "./lib/headerChecks";
import { stackHelperFor } from "./lib/stackHelper";
import { StackHoldMonitor } from "./lib/stackHold";
import { RequiredMountMonitor, runOnceMountsUp, type DeferredUntilMountsUp } from "./lib/requiredMounts";

// Media outputs must remain readable by services running under a different account.
process.umask(0o022);

const config = loadConfig();
const secretKey = loadAndInstallSecretKey(secretKeyOptions(config.rootDir, config.dataDir));
if (secretKey.source === "generated") console.warn(`Created the secret key for stored credentials at ${secretKey.path}. Back it up separately from database backups.`);
configureOutboundPolicy(config.outboundPolicy);
configureExtraSymlinkFolders(config.extraSymlinkFolders);
const database = await openDatabase({ databaseUrl: config.databaseUrl, migrate: config.autoMigrate, discardUnreadableCredentials: config.discardUnreadableCredentials });
const workerProcessLock = await database.pool.connect();
let workerProcessLockAcquired = false;
// SRTL_REQUIRED_MOUNTS: file work waits while any of them is down, with or without stack management.
const requiredMounts = new RequiredMountMonitor(config.requiredMounts);
// With stack management on, file work also waits while a stack SRTL depends on is down (docs/stack-management.md).
const stackHelper = stackHelperFor(config.stacks);
const stackHold = stackHelper || requiredMounts.configured
  ? new StackHoldMonitor(database.db, stackHelper, {
      mounts: requiredMounts,
      onChange: (reason) => {
        if (reason) console.warn(`Pausing scans, copies and purges: ${reason}.`);
        else console.warn("Resuming scans, copies and purges: the storage SRTL needs is up.");
      }
    })
  : null;
// Set once the storage paths were checked with every required mount up.
let storagePaths: DeferredUntilMountsUp | null = null;
const storagePathsWait = "Waiting for the required mounts before checking the storage paths";
async function fileWorkHold(options?: { fresh?: boolean }): Promise<string | null> {
  const reason = stackHold ? await stackHold.reason(options) : null;
  return reason ?? (storagePaths && !storagePaths.done() ? storagePathsWait : null);
}
async function runDataMaintenance(): Promise<void> {
  await pruneWorkerHeartbeatHistory(database.db);
  await pruneExpiredSessions(database.db);
  await pruneTerminalJobHistory(database.db, config.jobHistoryRetentionDays);
  // Held orphans are files on the storage; with a mount down they wait for the next pass.
  const held = await fileWorkHold();
  if (held) {
    console.warn(`Held orphans are not checked for expiry now: ${held}.`);
    return;
  }
  const expired = await expireHeldOrphans(database.db, await getJsonSetting<PathsSettings>(database.db, "paths", config.paths), Date.now(), (error, operationId) => {
    console.error(`Held orphan #${operationId} was not deleted at the end of its holding period: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (expired > 0) console.warn(`Permanently deleted ${expired} purged orphan file(s) whose holding period ended.`);
}
try {
  const workerLockResult = await workerProcessLock.query<{ acquired: boolean }>("select pg_try_advisory_lock($1) as acquired", [workerProcessLockKey]);
  workerProcessLockAcquired = workerLockResult.rows[0]?.acquired === true;
  if (!workerProcessLockAcquired) {
    throw new Error("Another SRTL worker process is already active. Scale safe job slots with SRTL_WORKER_COUNT inside one worker container; do not scale the worker service.");
  }
  // A required mount that is not up yet would look like a moved storage root, so the storage paths are only
  // checked once every one of them is up; until then file work waits and everything else runs.
  storagePaths = await runOnceMountsUp(requiredMounts, () => reconcileEnvironmentPaths(database.db, config.paths), {
    onWaiting: (reason) => console.warn(`${storagePathsWait}: ${reason}.`),
    onReady: () => console.warn("Required mounts are up; storage paths checked."),
    onError: (error) => console.error("Storage paths could not be checked; retrying.", error)
  });
  await runDataMaintenance();
} catch (error) {
  if (workerProcessLockAcquired) {
    await workerProcessLock.query("select pg_advisory_unlock($1)", [workerProcessLockKey]).catch(() => undefined);
  }
  workerProcessLock.release();
  await database.close();
  throw error;
}

const workerBaseId = process.env.SRTL_WORKER_ID?.trim() || `${os.hostname()}-${process.pid}`;
const bootId = randomUUID();
const workerId = `${workerBaseId}:${bootId}`;
const copyTransferLimiter = new CopyTransferLimiter(config.jobConcurrency.maxActiveCopyFiles);
const startedAt = nowIso();
const backupRuntime = { databaseUrl: config.databaseUrl, defaultLocation: config.backupDir, pgBinDir: config.pgBinDir, paths: config.paths, appFolders: { rootDir: config.rootDir, dataDir: config.dataDir, webRoot: config.webRoot } };
const worker = new JobWorker(database.db, {
  workerId,
  backup: backupRuntime,
  concurrency: config.jobConcurrency,
  copyTransferLimiter,
  dispatchConcurrency: config.jobConcurrency.maxRunningJobs,
  ...(stackHold ? { stackHold: fileWorkHold } : {}),
  // A folder belongs to a Radarr or a Sonarr instance, never both, so at most one of them answers.
  mediaExpectations: async (link) => await radarrMediaExpectation(database.db, link) ?? await sonarrMediaExpectation(database.db, link),
  copiedTitles: async (copy, titles) => {
    const results = await Promise.allSettled([
      copy.radarrMonitoring ? queueCopiedTitleMonitorUpdates(database.db, copy, titles) : undefined,
      copy.sonarrMonitoring ? queueCopiedSonarrEpisodes(database.db, copy, titles) : undefined
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }
});

async function recordHeartbeat(status: "running" | "stopped"): Promise<void> {
  await recordWorkerHeartbeat(database.db, {
    workerId,
    startedAt,
    heartbeatAt: nowIso(),
    status,
    capacity: config.jobConcurrency.maxRunningJobs
  });
}

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  worker.stop();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatRun: Promise<void> | null = null;
let maintenanceTimer: NodeJS.Timeout | null = null;
let maintenanceRun: Promise<void> | null = null;
let workerRun: Promise<void> | null = null;
let radarrTimer: NodeJS.Timeout | null = null;
let radarrRun: Promise<void> | null = null;
// One entry per Radarr instance with work in flight; each instance runs on its own schedule.
const radarrInstanceRuns = new Map<string, Promise<void>>();
let sonarrTimer: NodeJS.Timeout | null = null;
let sonarrRun: Promise<void> | null = null;
// Sonarr instances run the same way, independently of each other and of Radarr.
const sonarrInstanceRuns = new Map<string, Promise<void>>();
let reRequestTimer: NodeJS.Timeout | null = null;
let reRequestRun: Promise<void> | null = null;
// One entry per Radarr or Sonarr instance with searches being sent.
const reRequestInstanceRuns = new Map<string, Promise<void>>();
let headerBackfillTimer: NodeJS.Timeout | null = null;
let headerBackfillRun: Promise<void> | null = null;
let watchSyncTimer: NodeJS.Timeout | null = null;
let watchSyncRun: Promise<void> | null = null;
let inviteExpiryTimer: NodeJS.Timeout | null = null;
let inviteExpiryRun: Promise<void> | null = null;
let scheduledScanTimer: NodeJS.Timeout | null = null;
let scheduledScanRun: Promise<void> | null = null;
let scheduledBackupTimer: NodeJS.Timeout | null = null;
let scheduledAuditTimer: NodeJS.Timeout | null = null;
let scheduledAuditRun: Promise<void> | null = null;
let scheduledBackupRun: Promise<void> | null = null;
let backupStatusCheckedSinceStart = false;
async function runScheduledBackupWork(): Promise<void> {
  const jobId = await startScheduledBackup(database.db, scheduledScanRunner);
  if (jobId) console.warn(`Queued the scheduled database backup as job #${jobId}.`);
  // A restart may have changed what is mounted, so the first check after one always looks.
  if (backupStatusCheckedSinceStart) await refreshBackupStatusIfDue(database.db, backupRuntime);
  else await refreshBackupStatus(database.db, backupRuntime);
  backupStatusCheckedSinceStart = true;
}
const scheduledScanRunner = new JobRunner(database.db);
try {
  await recordHeartbeat("running");
  // A shutdown signal may arrive while the initial database write is in flight.
  // Starting afterward would clear JobWorker's stopped state and resume claims.
  if (!shuttingDown) {
    radarrTimer = setInterval(() => {
      if (shuttingDown || radarrRun) return;
      radarrRun = startRadarrWork(database.db, radarrInstanceRuns, (name) => { console.error(`Radarr synchronization for ${name} could not finish; pending work will be retried.`); })
        .catch(() => { console.error("Radarr synchronization could not start; pending work will be retried."); })
        .finally(() => { radarrRun = null; });
    }, 5000);
    radarrTimer.unref();
    sonarrTimer = setInterval(() => {
      if (shuttingDown || sonarrRun) return;
      sonarrRun = startSonarrWork(database.db, sonarrInstanceRuns, (name) => { console.error(`Sonarr synchronization for ${name} could not finish; pending work will be retried.`); })
        .catch(() => { console.error("Sonarr synchronization could not start; pending work will be retried."); })
        .finally(() => { sonarrRun = null; });
    }, 5000);
    sonarrTimer.unref();
    reRequestTimer = setInterval(() => {
      if (shuttingDown || reRequestRun) return;
      reRequestRun = startReRequestWork(database.db, reRequestInstanceRuns, () => { console.error("A re-request pass could not finish; waiting requests will be retried."); })
        .catch(() => { console.error("A re-request pass could not start; waiting requests will be retried."); })
        .finally(() => { reRequestRun = null; });
    }, reRequestPassMs);
    reRequestTimer.unref();
    // Checks the headers of files that were in the library before the check existed, a few per pass.
    headerBackfillTimer = setInterval(() => {
      if (shuttingDown || headerBackfillRun) return;
      // The pass reads media files, so it waits with the jobs while a storage stack is down.
      headerBackfillRun = fileWorkHold()
        .then((held) => (held ? undefined : runHeaderBackfillPass(database.db)))
        .then(() => undefined)
        .catch((error: unknown) => { console.error("A file header check pass could not finish; it will be retried.", error); })
        .finally(() => { headerBackfillRun = null; });
    }, headerCheckLimits.backfillPassMs);
    headerBackfillTimer.unref();
    // Each pair keeps its own interval; this only checks what is due.
    watchSyncTimer = setInterval(() => {
      if (shuttingDown || watchSyncRun) return;
      watchSyncRun = runWatchSyncWork(database.db, (options) => scheduledScanRunner.startWatchSync(options))
        .catch((error: unknown) => { console.error("Watch sync could not run; it will be retried.", error); })
        .finally(() => { watchSyncRun = null; });
    }, 30_000);
    watchSyncTimer.unref();
    // Runs whether or not SRTL_INVITES is on, so turning invitations off never extends anyone's access.
    inviteExpiryTimer = setInterval(() => {
      if (shuttingDown || inviteExpiryRun) return;
      inviteExpiryRun = startInviteExpiryIfDue(database.db, scheduledScanRunner)
        .then((jobId) => { if (jobId) console.warn(`Queued the invite access check as job #${jobId}.`); })
        .catch((error: unknown) => { console.error("Invite access could not be checked; it will be retried.", error); })
        .finally(() => { inviteExpiryRun = null; });
    }, 60_000);
    inviteExpiryTimer.unref();
    scheduledScanTimer = setInterval(() => {
      if (shuttingDown || scheduledScanRun) return;
      scheduledScanRun = startScheduledInventoryScan(database.db, scheduledScanRunner)
        .then((jobIds) => {
          if (jobIds) console.warn(`Queued the scheduled inventory scan as job${jobIds.length === 1 ? "" : "s"} ${jobIds.map((id) => `#${id}`).join(", ")}.`);
        })
        .catch((error: unknown) => {
          console.error("Scheduled inventory scan could not be queued; it will be retried.", error);
        })
        .finally(() => {
          scheduledScanRun = null;
        });
    }, 5 * 60 * 1_000);
    scheduledScanTimer.unref();
    // The nightly audit is off by default; when on, this queues it while its window is open.
    scheduledAuditTimer = setInterval(() => {
      if (shuttingDown || scheduledAuditRun) return;
      scheduledAuditRun = startScheduledRollingAudit(database.db, scheduledScanRunner)
        .then((jobId) => {
          if (jobId) console.warn(`Queued the nightly audit of local files as job #${jobId}.`);
        })
        .catch((error: unknown) => {
          console.error("Nightly audit could not be queued; it will be retried.", error);
        })
        .finally(() => {
          scheduledAuditRun = null;
        });
    }, 60_000);
    scheduledAuditTimer.unref();
    scheduledBackupRun = runScheduledBackupWork()
      .catch((error: unknown) => { console.error("Scheduled database backup could not be checked; it will be retried.", error); })
      .finally(() => { scheduledBackupRun = null; });
    scheduledBackupTimer = setInterval(() => {
      if (shuttingDown || scheduledBackupRun) return;
      scheduledBackupRun = runScheduledBackupWork()
        .catch((error: unknown) => { console.error("Scheduled database backup could not be checked; it will be retried.", error); })
        .finally(() => { scheduledBackupRun = null; });
    }, 30_000);
    scheduledBackupTimer.unref();
    heartbeatTimer = setInterval(() => {
      if (shuttingDown || heartbeatRun) return;
      heartbeatRun = recordHeartbeat("running")
        .catch((error: unknown) => {
          console.error("Worker heartbeat failed", error);
        })
        .finally(() => {
          heartbeatRun = null;
        });
    }, 5_000);
    heartbeatTimer.unref();
    maintenanceTimer = setInterval(() => {
      if (shuttingDown || maintenanceRun) return;
      maintenanceRun = runDataMaintenance()
        .catch((error: unknown) => {
          console.error("Worker data maintenance failed", error);
        })
        .finally(() => {
          maintenanceRun = null;
        });
    }, 6 * 60 * 60 * 1_000);
    maintenanceTimer.unref();
    workerRun = worker.start();
    await workerRun;
  }
} finally {
  shutdown();
  storagePaths?.stop();
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (maintenanceTimer) clearInterval(maintenanceTimer);
  if (radarrTimer) clearInterval(radarrTimer);
  if (sonarrTimer) clearInterval(sonarrTimer);
  if (reRequestTimer) clearInterval(reRequestTimer);
  if (watchSyncTimer) clearInterval(watchSyncTimer);
  if (inviteExpiryTimer) clearInterval(inviteExpiryTimer);
  if (headerBackfillTimer) clearInterval(headerBackfillTimer);
  if (scheduledScanTimer) clearInterval(scheduledScanTimer);
  if (scheduledBackupTimer) clearInterval(scheduledBackupTimer);
  if (scheduledAuditTimer) clearInterval(scheduledAuditTimer);
  if (workerRun) await Promise.allSettled([workerRun]);
  await heartbeatRun;
  await maintenanceRun;
  await radarrRun;
  await Promise.allSettled([...radarrInstanceRuns.values()]);
  await sonarrRun;
  await Promise.allSettled([...sonarrInstanceRuns.values()]);
  await reRequestRun;
  await Promise.allSettled([...reRequestInstanceRuns.values()]);
  await scheduledScanRun;
  await scheduledBackupRun;
  await scheduledAuditRun;
  await watchSyncRun;
  await inviteExpiryRun;
  await headerBackfillRun;
  await recordHeartbeat("stopped").catch((error: unknown) => {
    console.error("Unable to record stopped worker status", error);
  });
  await workerProcessLock.query("select pg_advisory_unlock($1)", [workerProcessLockKey]).catch(() => undefined);
  workerProcessLock.release();
  await database.close();
}
