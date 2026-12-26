import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { JobConcurrencySettings } from "../config";
import { dbAll, dbGet, first, getJsonSetting, getSectionSettings, nowIso, type Db, type DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { AdmissionError, ConflictError } from "../errors";
import { auditMediaLink, defaultAuditRunner, type AuditCommandRunner } from "../lib/auditor";
import {
  copyFileIdentitiesMatch,
  copyMediaLink,
  CopyReconciliationRequiredError,
  defaultCopyRunner,
  isStorageReadFailure,
  parseCopyFileIdentity,
  readCopyFileIdentity,
  type CopyFileIdentity,
  type CopyCommandRunner,
  type CopyMediaResult,
  type CopyOperationUpdate,
  type CopyProgressUpdate
} from "../lib/copier";
import type { MediaExpectation } from "../lib/mediaIntegrity";
import { deletedTitleLinksForJob, executeOrphanPurgeOperation, extraSymlinksForPurge, findCameBack, followLinksBeforeDeleting, KeepsComingBackError, linkToFolderAbove, markCameBack, maxDeleteRounds, noteListedOnly, operationsForJob, recheckCandidates, restoreHeldOrphan, purgeableDamagedFiles, purgeableLeftoverFolders, purgeableOrphans, queueReRequestsForJob, rootPathFor, symlinkInventoryStaleness, titleRelativePath } from "./orphanPurge";
import { queueRescansForJob, queueSearchesForRemovedLinks, rescanSummaryText, titlesWithReRequest, type DeletedTitleLinks } from "../lib/reRequests";
import type { ArrRescanSummary } from "../../shared/reRequests";
import { assertDestinationPathInside, assertExistingPathInside, assertPathParentInside, canonicalPathForClaim, openFileWithTimeout, sameEntry, StorageReadError, withFilesystemTimeout } from "../lib/filesystemSafety";
import { isMediaFile, isPathInside } from "../lib/media";
import { isPathConfigurationBlocked, runPathMigration, storageRootIsProven } from "../lib/pathConfiguration";
import { completeOnboardingScan } from "../lib/onboarding";
import { defaultScanOptions, getStoragePolicyMap, listMediaLinks, persistScanResult, requiredStorageRootsForScan, scanLibrary, scanLinkCoverage, scanResultStorageFiles, type ScanActivity } from "../lib/scanner";
import { copyHeaderGate, fileHeaderChecksEnabled, runScanHeaderChecks, type ScanHeaderRun } from "../lib/headerChecks";
import { normalizeAdvancedSettings } from "../../shared/advancedSettings";
import { estimateAuditSeconds, libraryWideDeepAuditRefusal, libraryWideRemoteAuditRefusal } from "../../shared/auditEstimate";
import { evaluateSourceTitleRisk } from "../../shared/sourceTitleRisk";
import { CopyTransferLimiter } from "./copyLimiter";
import { jobPageConditions, type JobPageQuery } from "./jobPage";
import { jobPageSize, maxJobPageSize } from "../../shared/jobLabels";
import { runKeyedPool } from "./copyPool";
import { copyReadRetryDelaysMs, copyReadRetryWaitMs, minutesText, ReadFailureStreak, type DeferredCopy } from "./copyReadRetry";
import { isCopySourceLink, planCopyRetry, type CopyRetryPlanning, type CopyRetryResult } from "./copyRetry";
import { listCopyReconciliation, reconcileProvablySettledCopyOperations, unresolvedCopyReconciliation } from "./copyReconciliation";
import { discardPartialCopy, PartialCopyDiscardError, previewPartialCopyDiscard } from "./partialCopyDiscard";
import { schedulerLockKey } from "./scheduling";
import { currentStorageFilesById, nextRollingAuditBatch, recordStorageFileAudit, rollingAuditDue, storageFileSizes, type AuditStorageFile } from "./rollingAudit";
import { currentLinkRow, removeExpectedSymlink, resolveCopyFailures } from "./symlinkCleanup";
import { arrDiskCheckConfigured, runArrDiskCheck } from "../lib/arrDiskCheck";
import { brokenLinkMountChecks, brokenLinkRows, brokenLinkSafety, brokenLinkTargetRoot, brokenTargetState, linkFileName, mountWarning, outsideTargetProblem } from "../lib/brokenLinks";
import { extraLinkCovering, type ExtraSymlinks } from "../lib/extraSymlinkFolders";
import { admissionErrorFrom, jobErrorMessage as errorMessage } from "./jobErrors";
import { setSourceDeletePending, settleSourceDeletes } from "./sourceDeletes";
import { assertStillEmptied, confirmedEmptyStorage, EmptiedStorageError } from "../lib/emptiedStorage";
import { currentLinkCounts, currentLinkTargets, EmptiedSectionsError, recordLinkDrops, SectionMostlyGoneError } from "../lib/linkDrops";
import { addLibraryLinksOnDisk } from "../lib/libraryLinksOnDisk";
import { linkTargetState, maxLinksFollowedAtOnce, storageRootsOf } from "../lib/linkTargets";
import { deleteAfterSettingAside, putBackSetAside, SetAsideUnsettledError, setAsidePath } from "../lib/setAsideDelete";
import { assertStorageMounted, rememberStorageEmptied, storageEmptiedAt } from "../lib/storageMounts";
import { runWatchSyncJob, type WatchSyncJobOptions } from "../lib/watchSyncEngine";
import { runBackup, type BackupRuntime } from "../lib/backups";
import { runInviteExpiry } from "../lib/invitations/invitations";
import type { BackupTrigger } from "../../shared/backups";
import { isStackHeldJobType } from "../../shared/stacks";
import type {
  AuditMode,
  AuditEstimate,
  AuditOptions,
  CopyConflictPreview,
  CopyDirection,
  CopyLocalConflict,
  CopyLocalConflictCandidate,
  CopyLocalConflictStrategy,
  CopyJobBehaviorSettings,
  CopyOptions,
  CopyRetryPlan,
  InventorySummary,
  JobEventPage,
  JobEventRecord,
  JobPage,
  JobRecord,
  CopyReconciliationState,
  PartialCopyDiscardPreview,
  PartialCopyDiscardRequest,
  PartialCopyDiscardJobProgress,
  PartialCopyDiscardQueued,
  OrphanRestoreJobProgress,
  CopyFailureList,
  JobSelectionSummary,
  JobStatus,
  MediaLinkRow,
  PathsSettings,
  ScanOptions,
  ScanTitleScope,
  StoragePolicyKind,
  OrphanPurgeJobProgress,
  OrphanPurgeMode,
  StorageRootType,
  SymlinkCleanupOptions,
  SymlinkScanSchedulingMode
} from "../../shared/types";

type JobRow = typeof schema.jobs.$inferSelect;
// deleteRemoteSource is frozen at admission so a settings change never alters a queued copy.
type StoredCopyOptions = CopyOptions & { behavior?: CopyJobBehaviorSettings; deleteRemoteSource?: boolean };
type CopyProgressStage = CopyProgressUpdate["stage"] | "queued" | "done" | "skipped" | "conflict" | "partially_failed" | "failed" | "completed" | "cancelled";
const maxSelectionTitlesPerJob = 100;
const maxAdvisorySelectionLinkIds = 1_000;

// A long purge follows every link again after this long.
const followLinksAgainMs = 10 * 60_000;
const settleSourceDeletesMs = 60_000;
// Queued jobs wait this long for that look, so a job that needs such a file finds it, and storage that hangs holds up no other.
const settleSourceDeletesWaitMs = 3_000;

/** Aborts a running job whose files sit on a stack that went down; the job is requeued, not failed. */
class StackHoldPauseError extends Error {
  constructor(reason: string) {
    super(`${reason}; job paused`);
    this.name = "StackHoldPauseError";
  }
}

class WorkerShutdownError extends Error {
  constructor() {
    super("Worker stopped before the job finished");
    this.name = "WorkerShutdownError";
  }
}

export class LeaseLostError extends Error {
  constructor(jobId: number, options?: ErrorOptions) {
    super(`Worker lease lost for job #${jobId}`, options);
    this.name = "LeaseLostError";
  }
}

// A scan for the same scope is already queued or running.
export class ScanAdmissionConflictError extends AdmissionError {
  constructor(message: string) {
    super(message);
    this.name = "ScanAdmissionConflictError";
  }
}

/** Whether a symlink scan walked every configured library folder. */
async function scanCoversWholeLibrary(db: Db, options: ScanOptions): Promise<boolean> {
  const configured = (await getSectionSettings(db)).sections;
  const selected = options.symlinkSections ?? options.sections;
  if (!selected?.length) return true;
  const covered = new Set(selected);
  return configured.every((section) => covered.has(section));
}

// Storage looked down right before a broken link would have been removed; the job removes nothing more.
class BrokenLinkMountDownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrokenLinkMountDownError";
  }
}

class PartialJobFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartialJobFailureError";
  }
}

const defaultJobConcurrency: JobConcurrencySettings = {
  workerCount: 1,
  maxRunningJobs: 1,
  maxRunningScans: 1,
  maxRunningAudits: 1,
  maxRunningCopies: 1,
  copyFileConcurrency: 1,
  maxActiveCopyFiles: 1
};

type ResourceClaimAccess = "shared" | "exclusive";

interface ResourceClaim {
  resourceType: string;
  resourceKey: string;
  access: ResourceClaimAccess;
}

interface PreparedJob {
  progress: unknown;
  options?: unknown;
  selection?: MediaLinkRow[];
  selectionFrozen?: boolean;
  exclusive: boolean;
  claims: ResourceClaim[];
  queueBehindClaimConflicts?: boolean;
  symlinkCleanupOperations?: Array<{
    sourceJobId: number | null;
    reason?: "failed_copy" | "broken_link";
    mediaLinkId: number;
    linkPath: string;
    expectedTargetPath: string;
  }>;
  orphanPurgeOperations?: Array<{
    storageFileId: number;
    targetKind?: "file" | "folder" | "damaged_file";
    rootType: StorageRootType;
    filePath: string;
    sizeBytes: number;
    mtimeMs: number;
    mode: OrphanPurgeMode;
  }>;
}

type LeasedJob = JobRecord & { leaseVersion: number; exclusive: boolean };

interface ClaimedJob {
  job: LeasedJob;
  reclaimed: boolean;
}

export interface JobContext {
  jobId: number;
  signal: AbortSignal;
  event(level: JobEventRecord["level"], message: string, data?: unknown): Promise<void>;
  setProgress(progress: unknown): Promise<void>;
  isCancelled(): Promise<boolean>;
  assertLease(): Promise<void>;
  withLease<T>(action: () => Promise<T>): Promise<T>;
  withLeaseDb<T>(action: (db: DbExecutor) => Promise<T>): Promise<T>;
  finishCompleted(action: (db: DbExecutor) => Promise<void>): Promise<boolean>;
  finishCompletedIsolated(action: (db: DbExecutor) => Promise<void>): Promise<boolean>;
  /** Checks the storage again, uncached, and pauses the job (requeued, not failed) when a stack or mount it needs is down. */
  confirmStorageUp?(): Promise<void>;
}

export interface JobListOptions {
  activeOnly?: boolean;
  completedSince?: string;
  limit?: number;
}

export interface JobWorkerOptions {
  workerId?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  reclaimStaleAfterMs?: number;
  reclaimOwnInterruptedAfterMs?: number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  copyRunner?: CopyCommandRunner;
  auditRunner?: AuditCommandRunner;
  // Clock for the nightly audit window; tests move it forward.
  now?: () => number;
  concurrency?: JobConcurrencySettings;
  copyTransferLimiter?: CopyTransferLimiter;
  dispatchConcurrency?: number;
  // Optional external facts about a source file (for example Radarr's recorded size and runtime).
  mediaExpectations?: (link: MediaLinkRow) => Promise<MediaExpectation | undefined>;
  // Called for copies that update Radarr or Sonarr monitoring, with titles whose files may all have reached the destination.
  // The callee checks which titles are complete, so calling it again for the same title is harmless.
  copiedTitles?: (copy: { jobId: number; direction: CopyOptions["direction"]; radarrMonitoring: boolean; sonarrMonitoring: boolean }, titles: Array<{ section: string; itemName: string }>) => Promise<void>;
  // Where database backups go and how to reach the database. Without it, backup jobs fail with a clear message.
  backup?: BackupRuntime;
  // How a purge waits before it rechecks deleted remote files. Resolves early when the signal aborts. Tests swap it.
  purgeRecheckWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  // How a purge waits before it looks for another copy at a path it just deleted. Tests swap it.
  purgeSettleWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  // How a copy waits before it tries files again whose read failed. Resolves early when the signal aborts. Tests swap it.
  copyReadRetryWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  // Why file work must wait now, or null. While it gives a reason, jobs that read or change library files are
  // not claimed and running ones are paused and requeued (required mounts and stack management; see
  // stackHeldJobTypes). `fresh` asks without any cached answer.
  stackHold?: (options?: { fresh?: boolean }) => Promise<string | null>;
}

const maxDeleteRoundsText = String(maxDeleteRounds);

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function normalizeSelectedSections(selectedSections: string[] | undefined, configuredSections: string[], label: string): string[] {
  const configured = new Set(configuredSections);
  const requested = selectedSections ?? configuredSections;
  const normalized = [...new Set(requested.map((section) => section.trim()).filter(Boolean))];
  const invalid = normalized.filter((section) => !configured.has(section));
  if (invalid.length > 0) {
    throw new AdmissionError(`Unknown ${label}: ${invalid.join(", ")}`);
  }
  return normalized;
}

function normalizeOptionalSections(selectedSections: string[] | undefined, configuredSections: string[], label: string): string[] | undefined {
  if (!selectedSections) return undefined;
  return normalizeSelectedSections(selectedSections, configuredSections, label);
}

function normalizeScanTitleScopes(scopes: ScanTitleScope[] | undefined, configuredSections: string[]): ScanTitleScope[] | undefined {
  if (!scopes?.length) return undefined;
  const configured = new Set(configuredSections);
  const normalized = new Map<string, ScanTitleScope>();
  for (const scope of scopes) {
    const section = scope.section.trim();
    const itemName = scope.itemName.trim();
    if (!configured.has(section)) throw new AdmissionError(`Unknown title scan folder: ${section}`);
    if (!itemName || itemName === "." || itemName === ".." || itemName.includes("/") || itemName.includes("\\") || itemName.includes("\0")) {
      throw new AdmissionError("Title scan names must identify one title folder");
    }
    normalized.set(`${section}\0${itemName}`, { section, itemName });
  }
  return [...normalized.values()];
}

function emptyScanTotals(): InventorySummary {
  return {
    totalLinks: 0,
    remoteLinks: 0,
    localLinks: 0,
    brokenLinks: 0,
    otherLinks: 0,
    nonMediaLinks: 0,
    actionableRemoteLinks: 0,
    actionableLocalLinks: 0,
    assignedRemoteLinks: 0,
    unassignedRemoteLinks: 0,
    unassignedLocalLinks: 0,
    localFiles: 0,
    remoteFiles: 0,
    actionableRemoteFiles: 0,
    actionableLocalFiles: 0,
    assignedRemoteFiles: 0,
    unassignedRemoteFiles: 0,
    unassignedLocalFiles: 0,
    localOrphanFiles: 0,
    remoteOrphanFiles: 0,
    missingLinks: 0,
    missingLocalFiles: 0,
    missingRemoteFiles: 0
  };
}

function scanProgressPayload(
  options: ScanOptions,
  stage: string,
  message: string,
  totals: InventorySummary = emptyScanTotals(),
  activity?: ScanActivity
): unknown {
  return {
    options,
    stage,
    message,
    ...totals,
    ...(activity
      ? {
          scanActivity: activity.phase,
          currentSection: activity.currentSection,
          discoveredLinks: activity.discoveredLinks,
          checkedLinks: activity.checkedLinks,
          completedWorkUnits: activity.completedWorkUnits,
          totalWorkUnits: activity.totalWorkUnits
        }
      : {})
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error: unknown) {
    return { invalidJson: errorMessage(error) };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compactJobProgress(progress: unknown): unknown {
  if (!isRecord(progress) || !("options" in progress)) return progress;
  const { options: _options, ...compact } = progress;
  return compact;
}

function progressOptions(progress: unknown): unknown {
  return isRecord(progress) && "options" in progress ? progress.options : {};
}

function compactFrozenOptions(options: unknown): unknown {
  if (!isRecord(options) || !("linkIds" in options)) return options;
  const { linkIds: _linkIds, ...compact } = options;
  return compact;
}

function progressWithOptions(progress: unknown, options: unknown): unknown {
  if (!isRecord(progress) || !isRecord(options) || Object.keys(options).length === 0) return progress;
  return { ...progress, options };
}

function finiteNumberFromRecord(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function jobProgressOptions<T>(job: JobRecord): T | null {
  if (isRecord(job.options) && Object.keys(job.options).length > 0) return job.options as T;
  if (!isRecord(job.progress)) return null;
  return "options" in job.progress ? (job.progress.options as T) : null;
}

async function normalizeScanOptions(db: Db, options: ScanOptions = defaultScanOptions): Promise<ScanOptions> {
  const configuredSections = await getSectionSettings(db);
  const titleScopes = normalizeScanTitleScopes(options.titleScopes, configuredSections.sections);
  if (titleScopes?.length && (!options.scanSymlinks || options.scanLocal || options.scanRemote)) {
    throw new AdmissionError("Title rescans can only scan symlinks");
  }
  const legacySections = normalizeOptionalSections(options.sections, configuredSections.sections, "scan folder");
  const symlinkSections = titleScopes?.length
    ? [...new Set(titleScopes.map((scope) => scope.section))]
    : normalizeSelectedSections(options.symlinkSections ?? legacySections, configuredSections.sections, "scan symlink folder");
  const localSections = normalizeSelectedSections(options.localSections ?? legacySections, configuredSections.sections, "scan local folder");
  if (!titleScopes && options.confirmEmptyStorage?.length) {
    // Everything recorded in that storage changes at once, so the scan covers it and every link into it.
    return {
      scanSymlinks: true,
      scanLocal: options.scanLocal || options.confirmEmptyStorage.includes("local"),
      scanRemote: options.scanRemote || options.confirmEmptyStorage.includes("remote"),
      symlinkSections: configuredSections.sections,
      localSections: configuredSections.sections,
      ...(options.confirmFewerLinks ? { confirmFewerLinks: options.confirmFewerLinks } : {}),
      confirmEmptyStorage: [...new Set(options.confirmEmptyStorage)]
    };
  }
  return {
    scanSymlinks: options.scanSymlinks,
    scanLocal: options.scanLocal,
    scanRemote: options.scanRemote,
    symlinkSections,
    localSections,
    ...(titleScopes ? { titleScopes } : {}),
    ...(legacySections ? { sections: legacySections } : {}),
    ...(options.scanSymlinks && !titleScopes && options.confirmFewerLinks && Object.keys(options.confirmFewerLinks).length > 0 ? { confirmFewerLinks: options.confirmFewerLinks } : {}),
    ...(options.scanSymlinks && !titleScopes && options.confirmBrokenLinks !== undefined ? { confirmBrokenLinks: options.confirmBrokenLinks } : {})
  };
}

/** Why an audit would be refused, or null. Unscoped means no folder, title, path prefix, link or file selection. */
export function auditRefusal(options: Pick<AuditOptions, "mode" | "targets" | "linkIds" | "storageFileIds" | "section" | "itemName" | "relativePathPrefix" | "rolling">): string | null {
  if (options.rolling || hasScopedAuditOptions(options)) return null;
  if (normalizeAuditTargets(options.targets).includes("remote")) return libraryWideRemoteAuditRefusal;
  if (options.mode === "deep") return libraryWideDeepAuditRefusal;
  return null;
}

async function normalizeAuditOptions(db: DbExecutor, input: AuditMode | AuditOptions, { refuse = true }: { refuse?: boolean } = {}): Promise<AuditOptions> {
  const requestedOptions: { mode: AuditMode; sections?: string[]; targets?: StorageRootType[]; byteCompare?: boolean } = typeof input === "string" ? { mode: input } : input;
  const configuredSections = await getSectionSettings(db as Db);
  if (requestedOptions.mode !== "fast" && requestedOptions.mode !== "deep") throw new AdmissionError("Audit mode must be fast or deep");
  const section = typeof input === "string" ? undefined : input.section?.trim();
  if (section && !configuredSections.sections.includes(section)) throw new AdmissionError(`Unknown audit folder: ${section}`);
  const linkIds = typeof input === "string" || !input.linkIds ? undefined : [...new Set(input.linkIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (typeof input !== "string" && input.linkIds && linkIds?.length !== input.linkIds.length) throw new AdmissionError("Audit link IDs must be positive integers");
  const storageFileIds = typeof input === "string" || !input.storageFileIds ? undefined : [...new Set(input.storageFileIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (typeof input !== "string" && input.storageFileIds && storageFileIds?.length !== input.storageFileIds.length) throw new AdmissionError("Audit file IDs must be positive integers");
  if (storageFileIds && storageFileIds.length === 0) throw new AdmissionError("Select at least one file to audit");
  const itemName = typeof input === "string" ? undefined : input.itemName?.trim();
  const relativePathPrefix = typeof input === "string" ? undefined : normalizeRelativePrefix(input.relativePathPrefix);
  const hasScopedAudit = Boolean(linkIds !== undefined || storageFileIds !== undefined || section || itemName || relativePathPrefix);
  const hasRequestedTargets = Array.isArray(requestedOptions.targets);
  // Without a scope, the audit is library-wide; it covers local files unless remote is asked for, which is refused below.
  const targets = !hasScopedAudit && !hasRequestedTargets ? (["local"] as StorageRootType[]) : normalizeAuditTargets(requestedOptions.targets);
  const selectedSections = requestedOptions.sections
    ? normalizeSelectedSections(requestedOptions.sections, configuredSections.sections, "audit folder")
    : hasScopedAudit || !targets.includes("local")
      ? undefined
      : normalizeSelectedSections(undefined, configuredSections.sections, "audit folder");
  if ((!hasScopedAudit || hasRequestedTargets) && targets.length === 0) throw new AdmissionError("Select at least one audit target");
  const normalized: AuditOptions = {
    mode: requestedOptions.mode,
    ...(selectedSections ? { sections: selectedSections } : {}),
    ...(!hasScopedAudit ? { targets } : hasRequestedTargets ? { targets } : {}),
    ...(section ? { section } : {}),
    ...(linkIds !== undefined ? { linkIds } : {}),
    ...(storageFileIds !== undefined ? { storageFileIds } : {}),
    ...(itemName ? { itemName } : {}),
    ...(relativePathPrefix ? { relativePathPrefix } : {}),
    ...(typeof requestedOptions.byteCompare === "boolean" ? { byteCompare: requestedOptions.byteCompare } : {})
  };
  if (refuse) {
    const refusal = auditRefusal(normalized);
    if (refusal) throw new AdmissionError(refusal);
  }
  if (!hasScopedAudit && targets.includes("local") && (!selectedSections || selectedSections.length === 0)) throw new AdmissionError("Select at least one local audit folder");
  return normalized;
}

function readAuditOptions(job: JobRecord, frozenLinkIds?: number[]): AuditOptions {
  const options = jobProgressOptions<AuditOptions>(job);
  if (!options || (options.mode !== "fast" && options.mode !== "deep")) {
    throw new Error("Audit job is missing valid options");
  }
  return {
    mode: options.mode,
    ...(Array.isArray(options.sections) ? { sections: options.sections.filter((section) => typeof section === "string" && section.trim()).map((section) => section.trim()) } : {}),
    ...(Array.isArray(options.targets) ? { targets: normalizeAuditTargets(options.targets) } : {}),
    ...(frozenLinkIds !== undefined
      ? { linkIds: frozenLinkIds }
      : Array.isArray(options.linkIds)
        ? { linkIds: options.linkIds.filter((id) => Number.isInteger(id) && id > 0) }
        : {}),
    ...(typeof options.section === "string" && options.section.trim() ? { section: options.section.trim() } : {}),
    ...(typeof options.itemName === "string" && options.itemName.trim() ? { itemName: options.itemName.trim() } : {}),
    ...(typeof options.relativePathPrefix === "string" && options.relativePathPrefix.trim() ? { relativePathPrefix: normalizeRelativePrefix(options.relativePathPrefix) } : {}),
    ...(Array.isArray(options.storageFileIds) ? { storageFileIds: options.storageFileIds.filter((id) => Number.isInteger(id) && id > 0) } : {}),
    ...(options.rolling && typeof options.rolling.windowStart === "string" && typeof options.rolling.windowEnd === "string"
      ? { rolling: { windowStart: options.rolling.windowStart, windowEnd: options.rolling.windowEnd } }
      : {}),
    // Jobs queued before byte compare became opt-in only stored false; a missing value there meant on.
    ...(typeof options.byteCompare === "boolean" ? { byteCompare: options.byteCompare } : {})
  };
}

function normalizeAuditTargets(targets: unknown): StorageRootType[] {
  if (!Array.isArray(targets)) return ["local", "remote"];
  return [...new Set(targets)].filter((target): target is StorageRootType => target === "local" || target === "remote");
}

function normalizeRelativePrefix(prefix: string | undefined): string | undefined {
  if (!prefix) return undefined;
  const normalized = prefix.replace(/\\/g, "/").split("/").filter(Boolean).join("/");
  if (!normalized || normalized === "." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new AdmissionError("Copy prefix must stay inside the selected folder");
  }
  return normalized;
}

async function normalizeCopyOptions(db: Db, options: CopyOptions): Promise<CopyOptions> {
  if (options.direction !== "to_local" && options.direction !== "to_remote") throw new AdmissionError("Copy direction must be to_local or to_remote");
  const configuredSections = await getSectionSettings(db);
  const section = options.section?.trim();
  if (section && !configuredSections.sections.includes(section)) throw new AdmissionError(`Unknown copy folder: ${section}`);
  const linkIds = options.linkIds ? [...new Set(options.linkIds)].filter((id) => Number.isInteger(id) && id > 0) : undefined;
  if (options.linkIds && linkIds?.length !== options.linkIds.length) throw new AdmissionError("Copy link IDs must be positive integers");
  const normalized: CopyOptions = {
    direction: options.direction,
    ...(linkIds && linkIds.length > 0 ? { linkIds } : {}),
    ...(section ? { section } : {}),
    ...(options.itemName?.trim() ? { itemName: options.itemName.trim() } : {}),
    ...(normalizeRelativePrefix(options.relativePathPrefix) ? { relativePathPrefix: normalizeRelativePrefix(options.relativePathPrefix) } : {}),
    ...(options.localConflictStrategy === "keep_both" || options.localConflictStrategy === "replace" ? { localConflictStrategy: options.localConflictStrategy } : {}),
    ...(options.allowSourceTitleMismatch === true ? { allowSourceTitleMismatch: true } : {}),
    ...(options.radarrMonitoring === true ? { radarrMonitoring: true } : {}),
    ...(options.sonarrMonitoring === true ? { sonarrMonitoring: true } : {})
  };
  if (!normalized.linkIds?.length && !normalized.section && !normalized.itemName) throw new AdmissionError("Copy requires link IDs, a folder scope, or a title");
  return normalized;
}

function readCopyOptions(job: JobRecord, frozenLinkIds?: number[]): StoredCopyOptions {
  const options = jobProgressOptions<StoredCopyOptions>(job);
  if (!options) throw new Error("Copy job is missing options");
  return normalizeCopyOptionsFromProgress({ ...options, ...(frozenLinkIds !== undefined ? { linkIds: frozenLinkIds } : {}) });
}

function readSymlinkCleanupOptions(job: JobRecord, frozenLinkIds?: number[]): SymlinkCleanupOptions {
  const options = jobProgressOptions<Partial<SymlinkCleanupOptions>>(job);
  if (options?.brokenLinks === true) {
    if (!frozenLinkIds?.length) throw new Error("Broken link cleanup job is missing its selected links");
    return { sourceJobId: null, linkIds: frozenLinkIds, brokenLinks: true, rescan: options.rescan === true, search: options.search === true };
  }
  const sourceJobId = options?.sourceJobId;
  if (!Number.isInteger(sourceJobId) || Number(sourceJobId) < 1 || !frozenLinkIds?.length) {
    throw new Error("Symlink cleanup job is missing its immutable source job or selected links");
  }
  return { sourceJobId: Number(sourceJobId), linkIds: frozenLinkIds, rescan: options?.rescan === true };
}

function normalizeCopyOptionsFromProgress(options: StoredCopyOptions): StoredCopyOptions {
  if (options.direction !== "to_local" && options.direction !== "to_remote") throw new Error("Copy job has invalid direction");
  const behavior = options.behavior ? normalizeAdvancedSettings({ copy: options.behavior }).copy : undefined;
  return {
    direction: options.direction,
    ...(Array.isArray(options.linkIds) ? { linkIds: options.linkIds.filter((id) => Number.isInteger(id) && id > 0) } : {}),
    ...(typeof options.section === "string" && options.section.trim() ? { section: options.section.trim() } : {}),
    ...(typeof options.itemName === "string" && options.itemName.trim() ? { itemName: options.itemName.trim() } : {}),
    ...(typeof options.relativePathPrefix === "string" && options.relativePathPrefix.trim() ? { relativePathPrefix: normalizeRelativePrefix(options.relativePathPrefix) } : {}),
    ...(options.localConflictStrategy === "keep_both" || options.localConflictStrategy === "replace" ? { localConflictStrategy: options.localConflictStrategy } : {}),
    ...(options.allowSourceTitleMismatch === true ? { allowSourceTitleMismatch: true } : {}),
    ...(options.radarrMonitoring === true ? { radarrMonitoring: true } : {}),
    ...(options.sonarrMonitoring === true ? { sonarrMonitoring: true } : {}),
    ...(behavior ? { behavior } : {}),
    ...(options.deleteRemoteSource === true && options.direction === "to_local" ? { deleteRemoteSource: true } : {})
  };
}

function normalizedRelativePath(value: string): string {
  return value.replace(/\\/g, "/").split("/").filter(Boolean).join("/");
}

function relativePathMatchesPrefix(relativePath: string, prefix: string): boolean {
  const normalizedPath = normalizedRelativePath(relativePath);
  const normalizedPrefix = normalizedRelativePath(prefix);
  return normalizedPath === normalizedPrefix || normalizedPath.startsWith(`${normalizedPrefix}/`);
}

function hasScopedAuditOptions(options: Pick<AuditOptions, "linkIds" | "storageFileIds" | "section" | "itemName" | "relativePathPrefix">): boolean {
  return Boolean(options.linkIds !== undefined || options.storageFileIds !== undefined || options.section || options.itemName || options.relativePathPrefix);
}

/** How many audits one person may have waiting. */
export const maxQueuedAuditsPerUser = 20;

function auditScopeKey(options: AuditOptions): string {
  const sorted = (ids: number[] | undefined) => (ids ? [...ids].sort((left, right) => left - right) : null);
  return createHash("sha256")
    .update(JSON.stringify([options.mode, options.byteCompare ?? null, [...(options.targets ?? [])].sort(), options.section ?? null, options.itemName ?? null, options.relativePathPrefix ?? null, sorted(options.linkIds), sorted(options.storageFileIds)]))
    .digest("hex");
}

/** Refuses an audit that already waits in the queue, and more waiting audits than one person needs. */
async function assertAuditMayQueue(db: DbExecutor, options: AuditOptions): Promise<void> {
  const queued = (await db.select({ id: schema.jobs.id, options: schema.jobs.options }).from(schema.jobs).where(and(eq(schema.jobs.type, "audit"), eq(schema.jobs.status, "queued")))).map((job) => {
    const stored = parseJson(job.options);
    return { id: job.id, options: isRecord(stored) ? stored : {} };
  });
  const same = queued.find((job) => job.options.scopeKey === options.scopeKey);
  if (same) throw new ConflictError(`${options.scopeKey === "library" ? "A library audit" : "The same audit"} is already waiting as job #${same.id}.`);
  if (options.requestedBy === undefined) return;
  if (queued.filter((job) => job.options.requestedBy === options.requestedBy).length >= maxQueuedAuditsPerUser) {
    throw new AdmissionError(`You already have ${maxQueuedAuditsPerUser} audits waiting. Let some finish first.`);
  }
}

interface AuditTarget {
  linkPath: string;
  targetPath: string;
  kind: string;
  itemName: string;
  storageFileId: number | null;
  sizeBytes: number;
}

function auditTargetForStorageFile(file: AuditStorageFile): AuditTarget {
  return { linkPath: file.linkPath ?? file.filePath, targetPath: file.filePath, kind: file.rootType, itemName: file.itemName, storageFileId: file.id, sizeBytes: file.sizeBytes };
}

/**
 * The nightly audit gives way to work someone started: another audit, an exclusive job, or a job that needs a scope
 * it holds (such as a local storage scan). The scheduler queues it again once that work is done.
 */
async function rollingAuditShouldYield(db: DbExecutor, jobId: number): Promise<boolean> {
  const waiting = await dbGet<{ value: number }>(db as Db, sql`
    SELECT 1 AS value
    FROM jobs AS queued
    WHERE queued.status = 'queued'
      AND queued.id <> ${jobId}
      AND (
        queued.exclusive
        OR queued.type = 'audit'
        OR EXISTS (
          SELECT 1
          FROM job_resource_claims AS wanted
          JOIN job_resource_claims AS held
            ON held.job_id = ${jobId}
           AND held.resource_type = wanted.resource_type
           AND held.resource_key = wanted.resource_key
           AND (held.access = 'exclusive' OR wanted.access = 'exclusive')
          WHERE wanted.job_id = queued.id
        )
      )
    LIMIT 1
  `);
  return Boolean(waiting);
}

function filterScanLinks(links: MediaLinkRow[], options: ScanOptions): MediaLinkRow[] {
  if (!options.scanSymlinks) return [];
  const selectedSections = new Set(options.symlinkSections ?? options.sections ?? []);
  const titleScopes = options.titleScopes?.length
    ? new Set(options.titleScopes.map((scope) => `${scope.section}\0${scope.itemName}`))
    : null;
  return links.filter((link) => {
    if (!link.isMedia || link.missingSince) return false;
    if (titleScopes) return titleScopes.has(`${link.section}\0${link.itemName}`);
    return selectedSections.size === 0 || selectedSections.has(link.section);
  });
}

function filterAuditLinks(links: MediaLinkRow[], options: AuditOptions): MediaLinkRow[] {
  const requestedIds = options.linkIds === undefined ? null : new Set(options.linkIds);
  const requestedTargetSet = options.targets ? new Set(normalizeAuditTargets(options.targets)) : null;
  if (hasScopedAuditOptions(options)) {
    return links.filter((link) => {
      if (requestedIds && !requestedIds.has(link.id)) return false;
      if (!link.isMedia || link.missingSince || (link.kind !== "local" && link.kind !== "remote")) return false;
      if (requestedTargetSet && !requestedTargetSet.has(link.kind)) return false;
      if (options.section && link.section !== options.section) return false;
      if (options.itemName && link.itemName !== options.itemName) return false;
      if (options.relativePathPrefix && !relativePathMatchesPrefix(link.relativePath, options.relativePathPrefix)) return false;
      return true;
    });
  }

  const selectedSectionSet = new Set(options.sections ?? []);
  const selectedTargetSet = requestedTargetSet ?? new Set(normalizeAuditTargets(options.targets));
  return links.filter(
    (link) =>
      (link.kind === "local" || link.kind === "remote") &&
      selectedTargetSet.has(link.kind) &&
      (link.kind !== "local" || selectedSectionSet.has(link.section)) &&
      link.isMedia
  );
}

function filterCopyLinks(links: MediaLinkRow[], options: CopyOptions): MediaLinkRow[] {
  const requestedIds = options.linkIds === undefined ? null : new Set(options.linkIds);
  return links.filter((link) => {
    if (requestedIds && !requestedIds.has(link.id)) return false;
    if (!isCopySourceLink(link, options.direction)) return false;
    if (options.section && link.section !== options.section) return false;
    if (options.itemName && link.itemName !== options.itemName) return false;
    if (options.relativePathPrefix && !relativePathMatchesPrefix(link.relativePath, options.relativePathPrefix)) return false;
    return true;
  });
}

function copyDestinationKind(direction: CopyOptions["direction"]): StorageRootType {
  return direction === "to_local" ? "local" : "remote";
}

function copyStoragePolicy(direction: CopyOptions["direction"]): StoragePolicyKind {
  return direction === "to_local" ? "location_1" : "location_2";
}

function filterCopySelectedLinks(links: MediaLinkRow[], options: CopyOptions): MediaLinkRow[] {
  const requestedIds = options.linkIds === undefined ? null : new Set(options.linkIds);
  const sourceKind = options.direction === "to_local" ? "remote" : "local";
  const destinationKind = copyDestinationKind(options.direction);
  const storagePolicy = copyStoragePolicy(options.direction);
  return links.filter((link) => {
    if (requestedIds && !requestedIds.has(link.id)) return false;
    if ((link.kind !== sourceKind && link.kind !== destinationKind) || link.storagePolicy !== storagePolicy || !link.isMedia || link.missingSince) return false;
    if (options.section && link.section !== options.section) return false;
    if (options.itemName && link.itemName !== options.itemName) return false;
    if (options.relativePathPrefix && !relativePathMatchesPrefix(link.relativePath, options.relativePathPrefix)) return false;
    return true;
  });
}

function orderedCopySelection(links: MediaLinkRow[], options: CopyOptions): MediaLinkRow[] {
  const selected = filterCopyLinks(links, options);
  const requestedOrder = options.linkIds?.length ? new Map(options.linkIds.map((id, index) => [id, index])) : null;
  return requestedOrder
    ? [...selected].sort((firstLink, secondLink) => (requestedOrder.get(firstLink.id) ?? 0) - (requestedOrder.get(secondLink.id) ?? 0))
    : selected;
}

function copyAdmissionFingerprint(link: MediaLinkRow): string {
  return JSON.stringify([
    link.id,
    link.section,
    link.itemName,
    link.relativePath,
    path.resolve(link.linkPath),
    path.resolve(link.targetPath),
    link.kind,
    link.targetExists,
    link.isMedia,
    link.storagePolicy,
    link.resolvedStorageFileId,
    link.sizeBytes,
    link.missingSince
  ]);
}

export function copyAdmissionSelectionFingerprint(links: readonly MediaLinkRow[]): string {
  return JSON.stringify(links.map(copyAdmissionFingerprint).sort());
}

function resourceClaimKey(claim: Pick<ResourceClaim, "resourceType" | "resourceKey">): string {
  return `${claim.resourceType}\0${claim.resourceKey}`;
}

function normalizeResourceClaims(claims: ResourceClaim[]): ResourceClaim[] {
  const normalized = new Map<string, ResourceClaim>();
  for (const claim of claims) {
    const key = resourceClaimKey(claim);
    const current = normalized.get(key);
    if (!current || claim.access === "exclusive") normalized.set(key, claim);
  }
  return [...normalized.values()];
}

function sectionResourceClaims(sections: Iterable<string>, access: ResourceClaimAccess): ResourceClaim[] {
  return [...new Set([...sections].map((section) => section.trim()).filter(Boolean))].map((section) => ({
    resourceType: "section",
    resourceKey: section,
    access
  }));
}

function parseRemovedLinkPaths(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.flatMap((entry) => (entry && typeof entry === "object" && typeof (entry as { linkPath?: unknown }).linkPath === "string" ? [(entry as { linkPath: string }).linkPath] : [])) : [];
  } catch {
    return [];
  }
}

function inventoryScopeResourceClaims(
  rootType: "local" | "remote",
  sections: Iterable<string>,
  access: ResourceClaimAccess
): ResourceClaim[] {
  if (rootType === "remote") {
    return [{ resourceType: "inventory_scope", resourceKey: JSON.stringify(["remote", "*"]), access }];
  }
  return [...new Set([...sections].map((section) => section.trim()).filter(Boolean))].map((section) => ({
    resourceType: "inventory_scope",
    resourceKey: JSON.stringify(["local", section]),
    access
  }));
}

function mediaInventoryScopeResourceClaims(links: MediaLinkRow[], access: ResourceClaimAccess): ResourceClaim[] {
  const localSections = links.filter((link) => link.kind === "local").map((link) => link.section);
  const hasRemoteLinks = links.some((link) => link.kind === "remote");
  return [
    ...inventoryScopeResourceClaims("local", localSections, access),
    ...(hasRemoteLinks ? inventoryScopeResourceClaims("remote", [], access) : [])
  ];
}

async function managedPathResourceClaims(
  root: string | null,
  candidate: string,
  label: string,
  access: ResourceClaimAccess,
  preserveLeaf = false
): Promise<ResourceClaim[]> {
  const lexicalPath = path.resolve(candidate);
  if (!root) return [{ resourceType: "path", resourceKey: lexicalPath, access }];
  const canonicalPath = await canonicalPathForClaim(root, lexicalPath, label, preserveLeaf);
  return [...new Set([lexicalPath, canonicalPath])].map((resourceKey) => ({ resourceType: "path", resourceKey, access }));
}

function managedRootForTarget(paths: PathsSettings, targetPath: string): string | null {
  if (isPathInside(paths.localDir, targetPath)) return paths.localDir;
  if (isPathInside(paths.remoteDir, targetPath)) return paths.remoteDir;
  return null;
}

async function mediaLinkResourceClaims(link: MediaLinkRow, paths: PathsSettings, access: ResourceClaimAccess): Promise<ResourceClaim[]> {
  const [linkPathClaims, targetPathClaims] = await Promise.all([
    managedPathResourceClaims(paths.symlinkDir, link.linkPath, "Library symlink claim", access, true),
    managedPathResourceClaims(managedRootForTarget(paths, link.targetPath), link.targetPath, "Media target claim", access)
  ]);
  return [
    { resourceType: "media", resourceKey: String(link.id), access },
    ...linkPathClaims,
    ...targetPathClaims,
    { resourceType: "title", resourceKey: JSON.stringify([link.section, link.itemName]), access }
  ];
}

async function batchedMediaLinkResourceClaims(
  links: MediaLinkRow[],
  paths: PathsSettings,
  access: ResourceClaimAccess
): Promise<ResourceClaim[]> {
  const claims: ResourceClaim[] = [];
  for (let offset = 0; offset < links.length; offset += 16) {
    const batch = await Promise.all(links.slice(offset, offset + 16).map((link) => mediaLinkResourceClaims(link, paths, access)));
    claims.push(...batch.flat());
  }
  return claims;
}

async function symlinkCleanupResourceClaims(links: MediaLinkRow[], paths: PathsSettings): Promise<ResourceClaim[]> {
  const claims: ResourceClaim[] = sectionResourceClaims(
    links.map((link) => link.section),
    "shared"
  );
  for (let offset = 0; offset < links.length; offset += 16) {
    const batch = links.slice(offset, offset + 16);
    const pathClaims = await Promise.all(
      batch.map((link) => managedPathResourceClaims(paths.symlinkDir, link.linkPath, "Failed-copy symlink claim", "exclusive", true))
    );
    claims.push(...pathClaims.flat());
    for (const link of batch) {
      claims.push(
        { resourceType: "media", resourceKey: String(link.id), access: "exclusive" },
        { resourceType: "title", resourceKey: JSON.stringify([link.section, link.itemName]), access: "shared" }
      );
    }
  }
  return normalizeResourceClaims(claims);
}

async function titleScanResourceClaims(options: ScanOptions, links: MediaLinkRow[], paths: PathsSettings): Promise<ResourceClaim[]> {
  const claims: ResourceClaim[] = sectionResourceClaims(
    (options.titleScopes ?? []).map((scope) => scope.section),
    "shared"
  );
  for (const scope of options.titleScopes ?? []) {
    claims.push({ resourceType: "title", resourceKey: JSON.stringify([scope.section, scope.itemName]), access: "exclusive" });
  }
  claims.push(...(await batchedMediaLinkResourceClaims(links, paths, "exclusive")));
  return normalizeResourceClaims(claims);
}

async function auditResourceClaims(links: MediaLinkRow[], paths: PathsSettings): Promise<ResourceClaim[]> {
  return normalizeResourceClaims([
    ...sectionResourceClaims(
      links.map((link) => link.section),
      "shared"
    ),
    ...mediaInventoryScopeResourceClaims(links, "shared"),
    ...(await batchedMediaLinkResourceClaims(links, paths, "shared"))
  ]);
}

type CopyPathBindingRole = "link" | "source" | "destination";

interface CopyPathBinding {
  linkId: number;
  role: CopyPathBindingRole;
  lexicalPath: string;
  canonicalPath: string;
}

interface CopySelectedDestination {
  linkId: number;
  lexicalPath: string;
  canonicalPath: string;
}

interface CopySelectedDestinationIndex {
  entries: CopySelectedDestination[];
  lexicalOwners: Map<string, Set<number>>;
  canonicalOwners: Map<string, Set<number>>;
}

function addCopyDestinationOwner(owners: Map<string, Set<number>>, filePath: string, linkId: number): void {
  const existing = owners.get(filePath);
  if (existing) existing.add(linkId);
  else owners.set(filePath, new Set([linkId]));
}

function indexCopySelectedDestinations(entries: CopySelectedDestination[]): CopySelectedDestinationIndex {
  const lexicalOwners = new Map<string, Set<number>>();
  const canonicalOwners = new Map<string, Set<number>>();
  for (const entry of entries) {
    addCopyDestinationOwner(lexicalOwners, entry.lexicalPath, entry.linkId);
    addCopyDestinationOwner(canonicalOwners, entry.canonicalPath, entry.linkId);
  }
  return { entries, lexicalOwners, canonicalOwners };
}

async function copySelectedDestinationForLink(
  link: MediaLinkRow,
  paths: PathsSettings,
  direction: CopyOptions["direction"]
): Promise<CopySelectedDestination> {
  const destinationRoot = storageRootForDirection(paths, direction);
  const lexicalPath = path.resolve(copyDestinationPathForLink(link, paths, direction));
  const canonicalPath = await canonicalPathForClaim(destinationRoot, lexicalPath, "Copy destination claim");
  return { linkId: link.id, lexicalPath, canonicalPath };
}

async function copySelectedDestinationsForLinks(
  links: MediaLinkRow[],
  paths: PathsSettings,
  direction: CopyOptions["direction"]
): Promise<CopySelectedDestinationIndex> {
  const entries: CopySelectedDestination[] = [];
  for (let offset = 0; offset < links.length; offset += 16) {
    entries.push(...(await Promise.all(links.slice(offset, offset + 16).map((link) => copySelectedDestinationForLink(link, paths, direction)))));
  }
  return indexCopySelectedDestinations(entries);
}

async function isOtherSelectedCopyDestination(
  paths: PathsSettings,
  filePath: string,
  currentLinkId: number,
  selectedDestinations: CopySelectedDestinationIndex
): Promise<boolean> {
  if (selectedDestinations.entries.length === 0) return false;
  const lexicalPath = path.resolve(filePath);
  const canonicalPath = await canonicalPathForClaim(paths.localDir, lexicalPath, "Local replacement candidate");
  const owners = new Set([
    ...(selectedDestinations.lexicalOwners.get(lexicalPath) ?? []),
    ...(selectedDestinations.canonicalOwners.get(canonicalPath) ?? [])
  ]);
  return owners.size > 0 && !owners.has(currentLinkId);
}

function copyPathBindingMapKey(linkId: number, role: CopyPathBindingRole): string {
  return `${linkId}\0${role}`;
}

function copyPathBindingResourceKey(binding: CopyPathBinding): string {
  return JSON.stringify([binding.linkId, binding.role, binding.lexicalPath, binding.canonicalPath]);
}

function parseCopyPathBindingResourceKey(value: string): CopyPathBinding | null {
  const parsed = parseJson(value);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 4 ||
    !Number.isSafeInteger(parsed[0]) ||
    Number(parsed[0]) < 1 ||
    !["link", "source", "destination"].includes(String(parsed[1])) ||
    typeof parsed[2] !== "string" ||
    typeof parsed[3] !== "string"
  ) {
    return null;
  }
  return {
    linkId: Number(parsed[0]),
    role: parsed[1] as CopyPathBindingRole,
    lexicalPath: path.resolve(parsed[2]),
    canonicalPath: path.resolve(parsed[3])
  };
}

async function copyPathBindingsForLink(
  link: MediaLinkRow,
  paths: PathsSettings,
  direction: CopyOptions["direction"]
): Promise<CopyPathBinding[]> {
  const sourceRoot = direction === "to_local" ? paths.remoteDir : paths.localDir;
  const linkPath = path.resolve(link.linkPath);
  const sourcePath = path.resolve(link.targetPath);
  const [canonicalLinkPath, canonicalSourcePath, destination] = await Promise.all([
    canonicalPathForClaim(paths.symlinkDir, linkPath, "Library symlink claim", true),
    canonicalPathForClaim(sourceRoot, sourcePath, "Media target claim"),
    copySelectedDestinationForLink(link, paths, direction)
  ]);
  return [
    { linkId: link.id, role: "link", lexicalPath: linkPath, canonicalPath: canonicalLinkPath },
    { linkId: link.id, role: "source", lexicalPath: sourcePath, canonicalPath: canonicalSourcePath },
    { linkId: link.id, role: "destination", lexicalPath: destination.lexicalPath, canonicalPath: destination.canonicalPath }
  ];
}

async function copyResourceClaims(workLinks: MediaLinkRow[], claimedLinks: MediaLinkRow[], paths: PathsSettings, options: CopyOptions): Promise<ResourceClaim[]> {
  const eligibleLinks = filterCopyLinks(workLinks, options);
  const claims = [
    ...sectionResourceClaims(
      [...workLinks, ...claimedLinks].map((link) => link.section),
      "shared"
    ),
    ...inventoryScopeResourceClaims(
      "local",
      [...workLinks, ...claimedLinks].map((link) => link.section),
      "shared"
    ),
    ...inventoryScopeResourceClaims("remote", [], "shared"),
    ...(await batchedMediaLinkResourceClaims(claimedLinks, paths, "exclusive"))
  ];
  for (let offset = 0; offset < eligibleLinks.length; offset += 16) {
    const batch = eligibleLinks.slice(offset, offset + 16);
    const [destinationClaims, pathBindings] = await Promise.all([
      Promise.all(
        batch.map((link) =>
          managedPathResourceClaims(
            storageRootForDirection(paths, options.direction),
            copyDestinationPathForLink(link, paths, options.direction),
            "Copy destination claim",
            "exclusive"
          )
        )
      ),
      Promise.all(batch.map((link) => copyPathBindingsForLink(link, paths, options.direction)))
    ]);
    claims.push(...destinationClaims.flat());
    claims.push(
      ...pathBindings.flat().map((binding) => ({
        resourceType: "copy_path_binding",
        resourceKey: copyPathBindingResourceKey(binding),
        access: "exclusive" as const
      }))
    );
  }
  return normalizeResourceClaims(claims);
}

interface CopyCleanupIdentity {
  device: string;
  inode: string;
  size: string;
  modifiedNs: string;
  changedNs: string;
}

async function copyCleanupIdentity(filePath: string): Promise<CopyCleanupIdentity | null> {
  const stat = await fs.stat(filePath, { bigint: true }).catch(() => null);
  if (!stat?.isFile()) return null;
  return {
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    modifiedNs: stat.mtimeNs.toString(),
    changedNs: stat.ctimeNs.toString()
  };
}

function sameCopyCleanupIdentity(first: CopyCleanupIdentity | null | undefined, second: CopyCleanupIdentity | null | undefined): boolean {
  return Boolean(
    first &&
      second &&
      first.device === second.device &&
      first.inode === second.inode &&
      first.size === second.size &&
      first.modifiedNs === second.modifiedNs &&
      first.changedNs === second.changedNs
  );
}

function copyCleanupMarkerKey(linkId: number, filePath: string, identity: CopyCleanupIdentity): string {
  return JSON.stringify([linkId, path.resolve(filePath), identity]);
}

function isCopyCleanupIdentity(value: unknown): value is CopyCleanupIdentity {
  if (!isRecord(value)) return false;
  return ["device", "inode", "size", "modifiedNs", "changedNs"].every(
    (key) => typeof value[key] === "string" && /^\d+$/.test(value[key])
  );
}

function parseCopyCleanupMarker(value: string): { linkId: number; filePath: string; identity: CopyCleanupIdentity | null } | null {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed) || (parsed.length !== 2 && parsed.length !== 3) || !Number.isSafeInteger(parsed[0]) || Number(parsed[0]) < 1 || typeof parsed[1] !== "string") {
    return null;
  }
  const identity = isCopyCleanupIdentity(parsed[2]) ? parsed[2] : null;
  return { linkId: Number(parsed[0]), filePath: path.resolve(parsed[1]), identity };
}

async function copyReplacementResourceClaims(
  db: Db,
  links: MediaLinkRow[],
  paths: PathsSettings,
  options: CopyOptions
): Promise<ResourceClaim[]> {
  const selectedDestinations = await copySelectedDestinationsForLinks(links, paths, options.direction);
  const destinations = new Map<string, number>();
  const libraryLinks = new Map<string, number>();
  for (const destination of selectedDestinations.entries) {
    const existingLinkId = destinations.get(destination.canonicalPath);
    if (existingLinkId != null && existingLinkId !== destination.linkId) {
      throw new AdmissionError(`Selected media #${existingLinkId} and #${destination.linkId} resolve to the same copy destination.`, { detail: destination.lexicalPath });
    }
    destinations.set(destination.canonicalPath, destination.linkId);
  }
  for (const link of links) {
    const canonicalLinkPath = await canonicalPathForClaim(paths.symlinkDir, link.linkPath, "Library symlink claim", true);
    const existingLibraryLinkId = libraryLinks.get(canonicalLinkPath);
    if (existingLibraryLinkId != null && existingLibraryLinkId !== link.id) {
      throw new AdmissionError(`Selected media #${existingLibraryLinkId} and #${link.id} resolve to the same library symlink.`, { detail: link.linkPath });
    }
    libraryLinks.set(canonicalLinkPath, link.id);
  }
  if (options.direction !== "to_local" || options.localConflictStrategy !== "replace") return [];

  const claims: ResourceClaim[] = [];
  const cleanupOwners = new Map<string, number>();
  const eligibleLinks = filterCopyLinks(links, { ...options, linkIds: links.map((link) => link.id) });
  for (const link of eligibleLinks) {
    const conflict = await copyLocalConflictForLink(db, link, paths, selectedDestinations);
    for (const candidate of conflict?.candidates ?? []) {
      const candidatePath = path.resolve(candidate.filePath);
      const canonicalCandidatePath = await canonicalPathForClaim(paths.localDir, candidatePath, "Local replacement claim");
      const destinationOwner = destinations.get(canonicalCandidatePath);
      if (destinationOwner != null && destinationOwner !== link.id) {
        throw new AdmissionError(`Replacement cleanup for media #${link.id} overlaps the selected destination for media #${destinationOwner}.`, { detail: candidatePath });
      }
      const cleanupOwner = cleanupOwners.get(canonicalCandidatePath);
      if (cleanupOwner != null && cleanupOwner !== link.id) {
        throw new AdmissionError(`Replacement cleanup for media #${link.id} overlaps cleanup for media #${cleanupOwner}.`, { detail: candidatePath });
      }
      cleanupOwners.set(canonicalCandidatePath, link.id);
      const identity = await copyCleanupIdentity(candidatePath);
      if (!identity) continue;
      claims.push(
        ...(await managedPathResourceClaims(paths.localDir, candidatePath, "Local replacement claim", "exclusive")),
        { resourceType: "copy_cleanup", resourceKey: copyCleanupMarkerKey(link.id, candidatePath, identity), access: "exclusive" }
      );
    }
  }
  return normalizeResourceClaims(claims);
}

function storageRootForDirection(paths: PathsSettings, direction: CopyOptions["direction"]): string {
  return direction === "to_local" ? paths.localDir : paths.remoteDir;
}

function copyDestinationPathForLink(link: MediaLinkRow, paths: PathsSettings, direction: CopyOptions["direction"]): string {
  const root = storageRootForDirection(paths, direction);
  const destinationPath = path.resolve(root, link.section, link.relativePath);
  if (!isPathInside(root, destinationPath)) throw new Error("Copy destination is outside configured storage root");
  return destinationPath;
}

function localTitleRoot(link: MediaLinkRow, paths: PathsSettings): string {
  const titleRoot = path.resolve(paths.localDir, link.section, link.itemName);
  if (!isPathInside(paths.localDir, titleRoot)) throw new Error("Local title path is outside configured local root");
  return titleRoot;
}

function relativeToRoot(root: string, filePath: string): string {
  return path.relative(root, filePath).replace(/\\/g, "/");
}

type LocalConflictSearchScope = { mode: "title" } | { mode: "episode"; key: string } | { mode: "exact" };

function sectionRelativePath(section: string, relativePath: string): string {
  const normalized = normalizedRelativePath(relativePath);
  const sectionPrefix = `${normalizedRelativePath(section)}/`;
  return normalized.startsWith(sectionPrefix) ? normalized.slice(sectionPrefix.length) : normalized;
}

function episodeKeyFromRelativePath(relativePath: string): string | null {
  const parts = normalizedRelativePath(relativePath).split("/").filter(Boolean);
  if (parts.length < 3) return null;
  const seasonFolder = parts[1]?.toLowerCase() ?? "";
  const fileName = parts.at(-1) ?? "";
  // Year-numbered seasons (S1941E38) are common for long-running cartoon collections.
  const seasonEpisode = fileName.match(/\bs(\d{1,4})e(\d{1,4})\b/i);
  if (seasonEpisode) return `${seasonFolder}:s${Number(seasonEpisode[1])}:e${Number(seasonEpisode[2])}`;
  const xEpisode = fileName.match(/\b(\d{1,3})x(\d{1,4})\b/i);
  if (xEpisode) return `${seasonFolder}:s${Number(xEpisode[1])}:e${Number(xEpisode[2])}`;
  return null;
}

function localConflictSearchScope(link: MediaLinkRow): LocalConflictSearchScope {
  const parts = normalizedRelativePath(link.relativePath).split("/").filter(Boolean);
  if (parts.length <= 2) return { mode: "title" };
  const episodeKey = episodeKeyFromRelativePath(link.relativePath);
  return episodeKey ? { mode: "episode", key: episodeKey } : { mode: "exact" };
}

function localConflictCandidateMatches(link: MediaLinkRow, scope: LocalConflictSearchScope, candidateRelativePath: string): boolean {
  if (scope.mode === "title") return true;
  if (scope.mode === "exact") return normalizedRelativePath(candidateRelativePath) === normalizedRelativePath(link.relativePath);
  return episodeKeyFromRelativePath(candidateRelativePath) === scope.key;
}

async function localFileCandidateFromPath(paths: PathsSettings, filePath: string, source: CopyLocalConflictCandidate["source"]): Promise<CopyLocalConflictCandidate | null> {
  const resolvedPath = path.resolve(filePath);
  if (!isPathInside(paths.localDir, resolvedPath)) return null;
  let stat;
  try {
    await assertExistingPathInside(paths.localDir, resolvedPath, "Local conflict candidate");
    stat = await withFilesystemTimeout(fs.stat(resolvedPath), `Local conflict candidate check for ${resolvedPath}`);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat?.isFile()) return null;
  return {
    filePath: resolvedPath,
    relativePath: relativeToRoot(paths.localDir, resolvedPath),
    sizeBytes: stat.size,
    source
  };
}

async function collectFilesystemLocalCandidates(
  paths: PathsSettings,
  root: string,
  destinationPath: string,
  matchesCandidate: (filePath: string) => boolean,
  maxCandidates = 100
): Promise<CopyLocalConflictCandidate[]> {
  const candidates: CopyLocalConflictCandidate[] = [];
  try {
    await assertExistingPathInside(paths.localDir, root, "Local title directory");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return candidates;
    throw error;
  }
  async function walk(dir: string): Promise<void> {
    if (candidates.length >= maxCandidates) return;
    let entries: Dirent[];
    try {
      entries = await withFilesystemTimeout(fs.readdir(dir, { withFileTypes: true }), `Local conflict scan for ${dir}`);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (candidates.length >= maxCandidates) return;
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (entry.isFile() && isMediaFile(entryPath) && path.resolve(entryPath) !== path.resolve(destinationPath) && matchesCandidate(entryPath)) {
        const candidate = await localFileCandidateFromPath(paths, entryPath, "filesystem");
        if (candidate) candidates.push(candidate);
      }
    }
  }
  await walk(root);
  return candidates;
}

function addUniqueLocalCandidate(candidates: Map<string, CopyLocalConflictCandidate>, candidate: CopyLocalConflictCandidate | null): void {
  if (!candidate) return;
  const key = path.resolve(candidate.filePath);
  const existing = candidates.get(key);
  if (!existing || existing.source === "filesystem") candidates.set(key, candidate);
}

async function localConflictCandidatesForLink(
  db: Db,
  link: MediaLinkRow,
  paths: PathsSettings,
  selectedDestinations: CopySelectedDestinationIndex
): Promise<CopyLocalConflictCandidate[]> {
  const destinationPath = copyDestinationPathForLink(link, paths, "to_local");
  const candidates = new Map<string, CopyLocalConflictCandidate>();
  const scope = localConflictSearchScope(link);

  addUniqueLocalCandidate(candidates, await localFileCandidateFromPath(paths, destinationPath, "destination"));

  for (const copySource of await db.select().from(schema.copySources).where(eq(schema.copySources.linkPath, link.linkPath))) {
    if (path.resolve(copySource.destinationPath) !== path.resolve(destinationPath)) {
      addUniqueLocalCandidate(candidates, await localFileCandidateFromPath(paths, copySource.destinationPath, "copy_history"));
    }
  }

  for (const file of await db
    .select()
    .from(schema.storageFiles)
    .where(and(eq(schema.storageFiles.rootType, "local"), eq(schema.storageFiles.section, link.section), eq(schema.storageFiles.itemName, link.itemName)))) {
    const candidateRelativePath = sectionRelativePath(link.section, file.relativePath);
    if (!file.missingSince && path.resolve(file.filePath) !== path.resolve(destinationPath) && localConflictCandidateMatches(link, scope, candidateRelativePath)) {
      addUniqueLocalCandidate(candidates, await localFileCandidateFromPath(paths, file.filePath, "inventory"));
    }
  }

  if (scope.mode !== "exact") {
    for (const candidate of await collectFilesystemLocalCandidates(paths, localTitleRoot(link, paths), destinationPath, (filePath) => {
      const candidateRelativePath = sectionRelativePath(link.section, relativeToRoot(paths.localDir, filePath));
      return localConflictCandidateMatches(link, scope, candidateRelativePath);
    })) {
      addUniqueLocalCandidate(candidates, candidate);
    }
  }

  const filteredCandidates: CopyLocalConflictCandidate[] = [];
  for (const candidate of candidates.values()) {
    if (!(await isOtherSelectedCopyDestination(paths, candidate.filePath, link.id, selectedDestinations))) {
      filteredCandidates.push(candidate);
    }
  }
  return filteredCandidates.sort((first, second) => first.relativePath.localeCompare(second.relativePath, undefined, { numeric: true, sensitivity: "base" }));
}

async function copyLocalConflictForLink(
  db: Db,
  link: MediaLinkRow,
  paths: PathsSettings,
  selectedDestinations: CopySelectedDestinationIndex
): Promise<CopyLocalConflict | null> {
  const candidates = await localConflictCandidatesForLink(db, link, paths, selectedDestinations);
  if (candidates.length === 0) return null;
  return {
    linkId: link.id,
    section: link.section,
    itemName: link.itemName,
    relativePath: link.relativePath,
    linkPath: link.linkPath,
    destinationPath: copyDestinationPathForLink(link, paths, "to_local"),
    candidates
  };
}

async function previewCopyConflicts(db: Db, paths: PathsSettings, options: CopyOptions): Promise<CopyConflictPreview> {
  const selectedLinks = orderedCopySelection(await listMediaLinks(db), options);
  const links = filterCopyLinks(selectedLinks, { ...options, linkIds: selectedLinks.map((link) => link.id) });
  const sourceTitleRisks = links.flatMap((link) => {
    const risk = evaluateSourceTitleRisk({ expectedTitle: link.itemName, sourcePath: link.targetPath });
    return risk.severity === "block"
      ? [{ linkId: link.id, itemName: link.itemName, relativePath: link.relativePath, sourcePath: link.targetPath, reason: risk.reason }]
      : [];
  });
  const selectedDestinations = await copySelectedDestinationsForLinks(selectedLinks, paths, options.direction);
  const conflicts: CopyLocalConflict[] = [];
  if (options.direction === "to_local") {
    for (const link of links) {
      const conflict = await copyLocalConflictForLink(db, link, paths, selectedDestinations);
      if (conflict) conflicts.push(conflict);
    }
  }
  return {
    conflicts,
    totalConflicts: conflicts.length,
    totalCandidates: conflicts.reduce((total, conflict) => total + conflict.candidates.length, 0),
    sourceTitleRisks,
    totalSourceTitleBlocks: sourceTitleRisks.length
  };
}

// The folders whose current links still point at a file. Policies are per folder, so another folder may want a
// file kept where it is while this folder's copy moves; such a file is never deleted.
async function sectionsLinkingFile(db: DbExecutor, filePath: string, exceptLinkId?: number): Promise<string[]> {
  const rows = (
    await db.execute<{ section: string }>(sql`
      select distinct ml.section from media_links ml
      left join storage_files sf on sf.id = ml.resolved_storage_file_id
      left join link_target_states lts on lts.target_path = ml.target_path
      where ml.missing_since is null
        and (ml.target_path = ${filePath} or sf.file_path = ${filePath} or lts.real_path = ${filePath})
        ${exceptLinkId === undefined ? sql`` : sql`and ml.id <> ${exceptLinkId}`}
      order by ml.section
    `)
  ).rows;
  return rows.map((row) => row.section);
}

/**
 * Throws unless a committed copy is really in place: the storage it went to is there, the file has the size and
 * identity that were verified, and the library link resolves to it. Checked before anything the copy replaces is deleted.
 */
async function assertCopyInstalled(db: DbExecutor, paths: PathsSettings, operation: CopyOperationRow): Promise<void> {
  const rootType = copyOperationDestinationRoot(operation, paths);
  const destinationPath = path.resolve(operation.destinationPath);
  await assertStorageMounted(db, paths, rootType, { nearPath: destinationPath, missing: true });
  const identity = await currentJournalFileIdentity(destinationPath, "The copy");
  if (!identity) throw new Error("the copy is not on the destination storage");
  if (operation.sizeBytes === null || Number(identity.size) !== Number(operation.sizeBytes)) throw new Error("the copy does not have the size that was verified");
  assertJournalIdentity(identity, operation.destinationIdentity, "The copy");
  const realDestination = await assertExistingPathInside(rootType === "local" ? paths.localDir : paths.remoteDir, destinationPath, "The copy");
  if ((await currentSymlinkTarget(operation.linkPath)) !== destinationPath) throw new Error("the symlink does not point to the copy");
  const realLink = await withFilesystemTimeout(fs.realpath(operation.linkPath), "Resolving the symlink");
  if (realLink !== realDestination) throw new Error("the symlink does not resolve to the copy");
}

/** What protects remote sources from deletion after a copy, read once per job. */
interface SourceDeleteGuard {
  /** Why no source may be deleted, or null. */
  problem: string | null;
  /** Everything a link uses: library links as they are on disk now, and links in extra folders. */
  inUse: ExtraSymlinks;
}

async function sourceDeleteGuard(db: DbExecutor, paths: PathsSettings, signal: AbortSignal): Promise<SourceDeleteGuard> {
  const inUse: ExtraSymlinks = { folders: [], targets: new Map(), linkCount: 0, unmatchedCount: 0, problems: [] };
  try {
    // As for any remote file: without a recent scan, nothing says which links the library should have.
    const { warning } = await symlinkInventoryStaleness(db);
    if (warning) return { problem: warning, inUse };
    // Someone said this storage was emptied, and nothing shows that it is the real one: the copies may be under a mount that dropped.
    if ((await storageEmptiedAt(db, paths, "local")) !== null && !(await storageRootIsProven(db, "local", paths.localDir))) {
      return { problem: "local storage was confirmed as emptied, and SRTL cannot tell whether it is mounted", inUse };
    }
    await followLinksBeforeDeleting(db, paths, signal);
    const extra = await extraSymlinksForPurge(db, paths);
    await addLibraryLinksOnDisk(db, extra, paths, await getSectionSettings(db), signal);
    return { problem: null, inUse: extra };
  } catch (error: unknown) {
    return { problem: errorMessage(error), inUse };
  }
}

/** Opens a file and reads its start, so an answer from a cache is not taken for the file. */
async function assertFileOpens(filePath: string, sizeBytes: number): Promise<void> {
  const handle = await openFileWithTimeout(filePath, `Opening ${filePath}`);
  try {
    if ((await handle.stat()).size !== sizeBytes) throw new Error("the copy does not have the size that was verified");
    if (sizeBytes > 0 && (await withFilesystemTimeout(handle.read(Buffer.alloc(1), 0, 1, 0), `Reading ${filePath}`)).bytesRead !== 1) throw new Error("the copy could not be read");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Puts back remote sources a worker had set aside when it stopped, so the delete starts over or the copy can be undone. */
async function restoreSetAsideSources(db: Db, jobId: number, ctx: JobContext): Promise<void> {
  const operations = await db.select().from(schema.copyOperations).where(and(eq(schema.copyOperations.jobId, jobId), eq(schema.copyOperations.stage, "committed")));
  for (const operation of operations) {
    const sourcePath = path.resolve(operation.sourcePath);
    const asidePath = setAsidePath(sourcePath, operation.id);
    try {
      if (await ctx.withLease(() => putBackSetAside(sourcePath, asidePath))) {
        await ctx.event("warn", "Put back a remote source that was being deleted when the worker stopped", { sourcePath });
      }
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "LeaseLostError")) throw error;
      await ctx.event("error", `Remote source ${sourcePath} was being deleted when the worker stopped: ${errorMessage(error)}`, { sourcePath, asidePath });
    }
  }
}

// Deletes a copy's remote source only when the copy is provably in place, and the source is the file that was verified and nothing else uses it.
async function deleteVerifiedRemoteSource(db: DbExecutor, paths: PathsSettings, operation: CopyOperationRow, guard: SourceDeleteGuard): Promise<boolean> {
  const sourcePath = path.resolve(operation.sourcePath);
  if (!paths.remoteDir || !isPathInside(paths.remoteDir, sourcePath)) throw new Error("source is outside the remote root");
  const stat = await fs.lstat(sourcePath).catch((error: unknown) => {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  const asidePath = setAsidePath(sourcePath, operation.id);
  if (!stat) {
    if (await fs.lstat(asidePath).then(() => true, () => false)) throw new SetAsideUnsettledError(`it is still set aside at ${asidePath}`, null);
    return false;
  }
  if (!stat.isFile()) throw new Error("source is no longer a regular file");
  if (operation.sizeBytes !== null && stat.size !== Number(operation.sizeBytes)) throw new Error("source changed after the copy was verified");
  await assertCopyInstalled(db, paths, operation);
  if (guard.problem) throw new Error(guard.problem);
  // The source may itself be reached through a symlink in storage; links to the file under its own path count as well.
  const target = await linkTargetState(sourcePath, await storageRootsOf(paths));
  if (target.state === "unfollowed") throw new Error("the path to it could not be followed");
  for (const usedPath of target.realPath ? [sourcePath, target.realPath] : [sourcePath]) {
    if ((await sectionsLinkingFile(db, usedPath)).length > 0) {
      const others = await sectionsLinkingFile(db, usedPath, operation.mediaLinkId);
      throw new Error(`another symlink still points to it${others.length > 0 ? ` (in ${others.join(", ")})` : ""}`);
    }
    const activeCopy = (
      await db.execute<{ id: number }>(sql`
        select id from copy_operations
        where id <> ${operation.id} and stage not in ('committed', 'failed', 'rolled_back')
          and ${usedPath} in (source_path, destination_path, coalesce(temp_path, ''), coalesce(displaced_path, ''))
        limit 1
      `)
    ).rows[0];
    if (activeCopy) throw new Error("another copy is using it");
    const folderLink = await linkToFolderAbove(db, path.dirname(usedPath));
    if (folderLink) throw new Error(`symlink ${folderLink} points to a folder holding it`);
    const link = extraLinkCovering(guard.inUse, usedPath);
    if (link) throw new Error(`symlink ${link} still points to it`);
  }
  const realSource = await assertExistingPathInside(paths.remoteDir, sourcePath, "Remote source");
  const [source, copy] = await Promise.all([readCopyFileIdentity(sourcePath), readCopyFileIdentity(operation.destinationPath)]);
  if (!source || !copy || (source.dev === copy.dev && source.ino === copy.ino) || realSource === (await fs.realpath(operation.destinationPath))) {
    throw new Error("the copy and the source are the same file");
  }
  if (!sameEntry(stat, await fs.lstat(sourcePath))) throw new Error("source was replaced while it was being checked");
  await deleteAfterSettingAside({
    filePath: sourcePath,
    asidePath,
    expected: stat,
    confirm: async () => {
      // On a remote location that also contains the local one, the copy may have been renamed along with the source.
      const shadow = path.join(path.dirname(path.resolve(operation.destinationPath)), path.basename(asidePath));
      if (await fs.lstat(shadow).then(() => true, (error: unknown) => !(error instanceof Error && "code" in error && error.code === "ENOENT"))) throw new Error("the copy and the source are the same file");
      await assertCopyInstalled(db, paths, operation);
      await assertFileOpens(path.resolve(operation.destinationPath), Number(operation.sizeBytes ?? stat.size));
    }
  });
  const timestamp = nowIso();
  await db.update(schema.storageFiles).set({ missingSince: timestamp, updatedAt: timestamp }).where(eq(schema.storageFiles.filePath, sourcePath));
  // Copy history would otherwise offer this source for a later copy back to remote.
  await db.delete(schema.copySources).where(eq(schema.copySources.sourcePath, sourcePath));
  return true;
}

async function removeLocalConflictCandidates(
  db: DbExecutor,
  paths: PathsSettings,
  candidates: CopyLocalConflictCandidate[],
  preservedPath: string,
  expectedIdentities: Map<string, CopyCleanupIdentity>,
  currentLinkId: number,
  selectedDestinations: CopySelectedDestinationIndex,
  inUse: ExtraSymlinks
): Promise<{ removed: string[]; keptInUse: Array<{ filePath: string; sections: string[] }> }> {
  const timestamp = nowIso();
  const removed: string[] = [];
  const keptInUse: Array<{ filePath: string; sections: string[] }> = [];
  const preserved = path.resolve(preservedPath);
  for (const candidate of candidates) {
    const candidatePath = path.resolve(candidate.filePath);
    if (candidatePath === preserved) continue;
    if (await isOtherSelectedCopyDestination(paths, candidatePath, currentLinkId, selectedDestinations)) continue;
    const users = await sectionsLinkingFile(db, candidatePath, currentLinkId);
    if (users.length > 0) {
      keptInUse.push({ filePath: candidatePath, sections: users });
      continue;
    }
    const usedBy = extraLinkCovering(inUse, candidatePath) ?? (await linkToFolderAbove(db, path.dirname(candidatePath)));
    if (usedBy) {
      keptInUse.push({ filePath: candidatePath, sections: [usedBy] });
      continue;
    }
    await assertExistingPathInside(paths.localDir, candidatePath, "Local replacement candidate");
    const stat = await fs.stat(candidatePath).catch(() => null);
    if (!stat?.isFile()) continue;
    const expectedIdentity = expectedIdentities.get(candidatePath);
    const actualIdentity = await copyCleanupIdentity(candidatePath);
    if (!sameCopyCleanupIdentity(expectedIdentity, actualIdentity) || stat.size !== candidate.sizeBytes) {
      throw new Error(`Local replacement candidate changed after copy admission: ${candidatePath}`);
    }
    await fs.rm(candidatePath, { force: true });
    await db.update(schema.storageFiles).set({ missingSince: timestamp, updatedAt: timestamp }).where(eq(schema.storageFiles.filePath, candidatePath));
    removed.push(candidatePath);
  }
  return { removed, keptInUse };
}

type CopySourceRow = typeof schema.copySources.$inferSelect;
type CopyOperationRow = typeof schema.copyOperations.$inferSelect;

async function prepareCopyOperation(
  db: DbExecutor,
  jobId: number,
  link: MediaLinkRow,
  destinationPath: string,
  previousCopySource: CopySourceRow | null,
  localConflictStrategy: CopyLocalConflictStrategy | undefined
): Promise<CopyOperationRow> {
  const existing = await first(
    db
      .select({ id: schema.copyOperations.id, stage: schema.copyOperations.stage, errorMessage: schema.copyOperations.errorMessage })
      .from(schema.copyOperations)
      .where(and(eq(schema.copyOperations.jobId, jobId), eq(schema.copyOperations.mediaLinkId, link.id)))
      .limit(1)
  );
  if (existing?.stage === "reconciliation_required") {
    throw new Error(`Copy operation #${existing.id} requires manual reconciliation: ${existing.errorMessage ?? "filesystem state is uncertain"}`);
  }
  const timestamp = nowIso();
  const row = await first(
    db
      .insert(schema.copyOperations)
      .values({
        jobId,
        mediaLinkId: link.id,
        linkPath: link.linkPath,
        sourcePath: link.targetPath,
        destinationPath,
        originalTargetPath: link.targetPath,
        originalLinkState: JSON.stringify(link),
        previousCopySource: previousCopySource ? JSON.stringify(previousCopySource) : null,
        tempPath: null,
        displacedPath: null,
        tempIdentity: null,
        destinationIdentity: null,
        displacedIdentity: null,
        stage: "planned",
        resultStatus: null,
        localConflictStrategy: localConflictStrategy ?? null,
        sizeBytes: link.sizeBytes,
        errorMessage: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null
      })
      .onConflictDoUpdate({
        target: [schema.copyOperations.jobId, schema.copyOperations.mediaLinkId],
        set: {
          linkPath: link.linkPath,
          sourcePath: link.targetPath,
          destinationPath,
          originalTargetPath: link.targetPath,
          originalLinkState: JSON.stringify(link),
          previousCopySource: previousCopySource ? JSON.stringify(previousCopySource) : null,
          tempPath: null,
          displacedPath: null,
          tempIdentity: null,
          destinationIdentity: null,
          displacedIdentity: null,
          stage: "planned",
          resultStatus: null,
          localConflictStrategy: localConflictStrategy ?? null,
          sizeBytes: link.sizeBytes,
          errorMessage: null,
          updatedAt: timestamp,
          completedAt: null
        }
      })
      .returning()
  );
  if (!row) throw new Error("Copy operation journal entry was not created");
  return row;
}

async function updateCopyOperation(db: DbExecutor, operationId: number, update: CopyOperationUpdate): Promise<void> {
  const row = await first(
    db
      .update(schema.copyOperations)
      .set({
        stage: update.stage,
        ...(update.tempPath !== undefined ? { tempPath: update.tempPath } : {}),
        ...(update.displacedPath !== undefined ? { displacedPath: update.displacedPath } : {}),
        ...(update.tempIdentity !== undefined ? { tempIdentity: update.tempIdentity } : {}),
        ...(update.destinationIdentity !== undefined ? { destinationIdentity: update.destinationIdentity } : {}),
        ...(update.displacedIdentity !== undefined ? { displacedIdentity: update.displacedIdentity } : {}),
        ...(update.sizeBytes !== undefined ? { sizeBytes: update.sizeBytes } : {}),
        ...(update.resultStatus !== undefined ? { resultStatus: update.resultStatus } : {}),
        updatedAt: nowIso()
      })
      .where(eq(schema.copyOperations.id, operationId))
      .returning({ id: schema.copyOperations.id })
  );
  if (!row) throw new Error(`Copy operation #${operationId} disappeared before its journal could be updated`);
}

async function commitCopyOperation(db: DbExecutor, operationId: number, link: MediaLinkRow, result: CopyMediaResult): Promise<void> {
  const timestamp = nowIso();
  await db
    .insert(schema.copySources)
    .values({ destinationPath: result.destinationPath, sourcePath: result.sourcePath, linkPath: result.linkPath, recordedAt: timestamp })
    .onConflictDoUpdate({
      target: schema.copySources.destinationPath,
      set: { sourcePath: result.sourcePath, linkPath: result.linkPath, recordedAt: timestamp }
    });
  // The link no longer uses the source file, so it must not stay tied to the source's inventory row.
  const destinationFile = await first(
    db
      .select({ id: schema.storageFiles.id })
      .from(schema.storageFiles)
      .where(and(eq(schema.storageFiles.filePath, result.destinationPath), isNull(schema.storageFiles.missingSince)))
      .limit(1)
  );
  await db
    .update(schema.mediaLinks)
    .set({
      targetPath: result.destinationPath,
      kind: result.destinationRootType,
      targetExists: true,
      resolvedStorageFileId: destinationFile?.id ?? null,
      sizeBytes: result.sizeBytes,
      updatedAt: timestamp
    })
    .where(eq(schema.mediaLinks.id, link.id));
  const operation = await first(db
    .update(schema.copyOperations)
    .set({
      stage: "committed",
      resultStatus: result.status,
      sizeBytes: result.sizeBytes,
      tempPath: null,
      errorMessage: null,
      updatedAt: timestamp,
      completedAt: timestamp
    })
    .where(eq(schema.copyOperations.id, operationId))
    .returning({ id: schema.copyOperations.id }));
  if (!operation) throw new Error(`Copy operation #${operationId} disappeared before commit`);
}

async function failCopyOperation(db: DbExecutor, operationId: number, message: string): Promise<void> {
  const row = await first(db
    .update(schema.copyOperations)
    .set({ stage: "failed", errorMessage: message, updatedAt: nowIso(), completedAt: nowIso() })
    .where(eq(schema.copyOperations.id, operationId))
    .returning({ id: schema.copyOperations.id }));
  if (!row) throw new Error(`Copy operation #${operationId} disappeared before failure could be recorded`);
}

async function requireCopyOperationReconciliation(db: DbExecutor, operationId: number, message: string): Promise<void> {
  const row = await first(db
    .update(schema.copyOperations)
    .set({ stage: "reconciliation_required", errorMessage: message, updatedAt: nowIso(), completedAt: null })
    .where(eq(schema.copyOperations.id, operationId))
    .returning({ id: schema.copyOperations.id }));
  if (!row) throw new Error(`Copy operation #${operationId} disappeared before reconciliation could be recorded`);
}

async function completeCopyOperationWithoutMutation(db: DbExecutor, operationId: number, result: CopyMediaResult): Promise<void> {
  const timestamp = nowIso();
  const row = await first(db
    .update(schema.copyOperations)
    .set({
      stage: "committed",
      resultStatus: result.status,
      sizeBytes: result.sizeBytes,
      tempPath: null,
      errorMessage: null,
      updatedAt: timestamp,
      completedAt: timestamp
    })
    .where(eq(schema.copyOperations.id, operationId))
    .returning({ id: schema.copyOperations.id }));
  if (!row) throw new Error(`Copy operation #${operationId} disappeared before completion could be recorded`);
}

interface CopyRollbackEntry {
  link: MediaLinkRow;
  result: CopyMediaResult;
  previousCopySource: CopySourceRow | null;
  displacedPath: string | null;
  destinationIdentity: string | null;
  displacedIdentity: string | null;
}

async function currentSymlinkTarget(linkPath: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(linkPath);
    if (!stat.isSymbolicLink()) return null;
    const rawTarget = await fs.readlink(linkPath);
    return path.resolve(path.dirname(linkPath), rawTarget);
  } catch {
    return null;
  }
}

function copyOperationLink(operation: CopyOperationRow): MediaLinkRow {
  const value = parseJson(operation.originalLinkState);
  if (!isRecord(value)) throw new Error(`Copy operation #${operation.id} has invalid original link state`);
  const kind = value.kind;
  const storagePolicy = value.storagePolicy;
  if (kind !== "local" && kind !== "remote" && kind !== "broken" && kind !== "other" && kind !== "non_media") {
    throw new Error(`Copy operation #${operation.id} has an invalid original link kind`);
  }
  if (storagePolicy !== "unassigned" && storagePolicy !== "location_1" && storagePolicy !== "location_2") {
    throw new Error(`Copy operation #${operation.id} has an invalid original storage policy`);
  }
  const { section, itemName, relativePath, linkPath, targetPath } = value;
  if (typeof section !== "string" || typeof itemName !== "string" || typeof relativePath !== "string" || typeof linkPath !== "string" || typeof targetPath !== "string") {
    throw new Error(`Copy operation #${operation.id} is missing required path metadata`);
  }
  if (!Number.isInteger(value.id) || typeof value.targetExists !== "boolean" || typeof value.isMedia !== "boolean") {
    throw new Error(`Copy operation #${operation.id} has incomplete original link state`);
  }
  return {
    id: Number(value.id),
    section,
    itemName,
    relativePath,
    linkPath,
    targetPath,
    kind,
    targetExists: value.targetExists,
    isMedia: value.isMedia,
    storagePolicy,
    resolvedStorageFileId: Number.isInteger(value.resolvedStorageFileId) ? Number(value.resolvedStorageFileId) : null,
    sizeBytes: typeof value.sizeBytes === "number" && Number.isFinite(value.sizeBytes) ? value.sizeBytes : null,
    firstSeenAt: typeof value.firstSeenAt === "string" ? value.firstSeenAt : "",
    lastSeenAt: typeof value.lastSeenAt === "string" ? value.lastSeenAt : "",
    lastChangedAt: typeof value.lastChangedAt === "string" ? value.lastChangedAt : "",
    missingSince: typeof value.missingSince === "string" ? value.missingSince : null,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : ""
  };
}

function copyOperationPreviousSource(operation: CopyOperationRow): CopySourceRow | null {
  if (!operation.previousCopySource) return null;
  const value = parseJson(operation.previousCopySource);
  if (
    !isRecord(value) ||
    !Number.isInteger(value.id) ||
    typeof value.destinationPath !== "string" ||
    typeof value.sourcePath !== "string" ||
    typeof value.linkPath !== "string" ||
    typeof value.recordedAt !== "string"
  ) {
    throw new Error(`Copy operation #${operation.id} has invalid previous copy-source state`);
  }
  return {
    id: Number(value.id),
    destinationPath: value.destinationPath,
    sourcePath: value.sourcePath,
    linkPath: value.linkPath,
    recordedAt: value.recordedAt
  };
}

function copyOperationDestinationRoot(operation: CopyOperationRow, paths: PathsSettings): StorageRootType {
  if (isPathInside(paths.localDir, operation.destinationPath)) return "local";
  if (isPathInside(paths.remoteDir, operation.destinationPath)) return "remote";
  throw new Error(`Copy operation #${operation.id} destination is outside configured roots`);
}

function copyOperationResult(operation: CopyOperationRow, paths: PathsSettings, sizeBytes: number): CopyMediaResult {
  const destinationRootType = copyOperationDestinationRoot(operation, paths);
  const sourceRootType: StorageRootType = destinationRootType === "local" ? "remote" : "local";
  const direction: CopyDirection = destinationRootType === "local" ? "to_local" : "to_remote";
  const status =
    operation.resultStatus === "copied" || operation.resultStatus === "repointed"
      ? operation.resultStatus
      : operation.stage === "planned"
        ? "repointed"
        : "copied";
  return {
    status,
    direction,
    sourceRootType,
    destinationRootType,
    sourcePath: operation.sourcePath,
    destinationPath: operation.destinationPath,
    linkPath: operation.linkPath,
    sizeBytes,
    message: "Recovered durable copy operation"
  };
}

async function replaceSymlinkTarget(linkRoot: string, linkPath: string, targetPath: string): Promise<void> {
  await assertPathParentInside(linkRoot, linkPath, "Symlink path");
  const tempLink = `${linkPath}.srtl-rollback-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await fs.symlink(targetPath, tempLink);
    const rawTarget = await fs.readlink(tempLink);
    const actualTarget = path.resolve(path.dirname(tempLink), rawTarget);
    if (actualTarget !== path.resolve(targetPath)) throw new Error("Rollback symlink target validation failed");
    await assertPathParentInside(linkRoot, linkPath, "Symlink path");
    await fs.rename(tempLink, linkPath);
  } catch (error) {
    await fs.rm(tempLink, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function restoreCopySource(db: DbExecutor, entry: CopyRollbackEntry): Promise<void> {
  if (entry.previousCopySource) {
    await db
      .insert(schema.copySources)
      .values({
        destinationPath: entry.previousCopySource.destinationPath,
        sourcePath: entry.previousCopySource.sourcePath,
        linkPath: entry.previousCopySource.linkPath,
        recordedAt: entry.previousCopySource.recordedAt
      })
      .onConflictDoUpdate({
        target: schema.copySources.destinationPath,
        set: {
          sourcePath: entry.previousCopySource.sourcePath,
          linkPath: entry.previousCopySource.linkPath,
          recordedAt: entry.previousCopySource.recordedAt
        }
      });
    return;
  }
  await db.delete(schema.copySources).where(eq(schema.copySources.destinationPath, entry.result.destinationPath));
}

function requiredJournalIdentity(rawIdentity: string | null, label: string): CopyFileIdentity {
  if (!rawIdentity) throw new Error(`${label} has no durable file identity; refusing automatic filesystem recovery`);
  try {
    return parseCopyFileIdentity(rawIdentity);
  } catch (error) {
    throw new Error(`${label} has an invalid durable file identity`, { cause: error });
  }
}

async function currentJournalFileIdentity(filePath: string, label: string): Promise<CopyFileIdentity | null> {
  const stat = await fs.lstat(filePath).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`${label} is not a regular file`);
  const identity = await readCopyFileIdentity(filePath);
  if (!identity) throw new Error(`${label} disappeared while its identity was being checked`);
  return identity;
}

function assertJournalIdentity(actual: CopyFileIdentity, rawExpected: string | null, label: string): void {
  const expected = requiredJournalIdentity(rawExpected, label);
  if (!copyFileIdentitiesMatch(actual, expected)) throw new Error(`${label} changed after its file identity was journaled`);
}

async function rollbackCopiedMediaLink(
  db: Db,
  entry: CopyRollbackEntry,
  paths: PathsSettings,
  ctx: Pick<JobContext, "withLease" | "withLeaseDb">
): Promise<{ rolledBack: boolean; warning?: string }> {
  const currentTarget = await currentSymlinkTarget(entry.link.linkPath);
  const resolvedDestination = path.resolve(entry.result.destinationPath);
  const resolvedOriginal = path.resolve(entry.link.targetPath);
  if (currentTarget !== resolvedDestination && currentTarget !== resolvedOriginal) {
    return {
      rolledBack: false,
      warning: `Skipped rollback for ${entry.link.linkPath}; symlink no longer points to the job destination or original source`
    };
  }

  const originalRoot = entry.link.kind === "local" ? paths.localDir : entry.link.kind === "remote" ? paths.remoteDir : null;
  if (!originalRoot) return { rolledBack: false, warning: `Skipped rollback for ${entry.link.linkPath}; original target root is unknown` };
  await assertExistingPathInside(originalRoot, entry.link.targetPath, "Original copy source");
  await assertDestinationPathInside(entry.result.destinationRootType === "local" ? paths.localDir : paths.remoteDir, entry.result.destinationPath, "Copy destination");
  if (currentTarget === resolvedDestination) {
    await ctx.withLease(async () => {
      const lockedTarget = await currentSymlinkTarget(entry.link.linkPath);
      if (lockedTarget !== resolvedDestination) throw new Error("Symlink changed while copy rollback was waiting for its lease");
      await replaceSymlinkTarget(paths.symlinkDir, entry.link.linkPath, entry.link.targetPath);
    });
  }
  await ctx.withLeaseDb(async (leaseDb) => {
    await leaseDb
      .update(schema.mediaLinks)
      .set({
        targetPath: entry.link.targetPath,
        kind: entry.link.kind,
        targetExists: entry.link.targetExists,
        resolvedStorageFileId: entry.link.resolvedStorageFileId,
        sizeBytes: entry.link.sizeBytes,
        updatedAt: nowIso()
      })
      .where(eq(schema.mediaLinks.id, entry.link.id));
    await restoreCopySource(leaseDb, entry);
  });

  if (entry.result.status === "copied") {
    try {
      const restored = await ctx.withLease(async () => {
        const destinationIdentity = await currentJournalFileIdentity(entry.result.destinationPath, "Copy destination");
        const displacedIdentity = entry.displacedPath
          ? await currentJournalFileIdentity(entry.displacedPath, "Displaced copy destination")
          : null;

        if (
          currentTarget === resolvedOriginal &&
          entry.displacedPath &&
          destinationIdentity &&
          !displacedIdentity &&
          copyFileIdentitiesMatch(destinationIdentity, requiredJournalIdentity(entry.displacedIdentity, "Displaced copy destination"))
        ) {
          return true;
        }
        if (currentTarget === resolvedOriginal && !entry.displacedPath && !destinationIdentity) return true;

        if (destinationIdentity) {
          assertJournalIdentity(destinationIdentity, entry.destinationIdentity, "Copy destination");
          await assertExistingPathInside(entry.result.destinationRootType === "local" ? paths.localDir : paths.remoteDir, entry.result.destinationPath, "Copy destination");
          await fs.rm(entry.result.destinationPath, { force: true });
        }
        if (entry.displacedPath) {
          if (!displacedIdentity) throw new Error("Journaled displaced destination is missing");
          assertJournalIdentity(displacedIdentity, entry.displacedIdentity, "Displaced copy destination");
          const occupiedDestination = await currentJournalFileIdentity(entry.result.destinationPath, "Copy destination restore path");
          if (occupiedDestination) throw new Error("Copy destination became occupied before displaced-file restoration");
          await assertExistingPathInside(entry.result.destinationRootType === "local" ? paths.localDir : paths.remoteDir, entry.displacedPath, "Displaced copy destination");
          await assertDestinationPathInside(entry.result.destinationRootType === "local" ? paths.localDir : paths.remoteDir, entry.result.destinationPath, "Copy destination restore path");
          await fs.rename(entry.displacedPath, entry.result.destinationPath);
        }
        return true;
      });
      if (!restored) {
        return {
          rolledBack: true,
          warning: `Restored symlink for ${entry.link.linkPath}, but left ${entry.result.destinationPath} because it changed after copy`
        };
      }
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
    }
  }

  return { rolledBack: true };
}

async function removeJournalFile(root: string, filePath: string | null, expectedIdentity: string | null, label: string): Promise<void> {
  if (!filePath) return;
  await assertDestinationPathInside(root, filePath, label);
  const actualIdentity = await currentJournalFileIdentity(filePath, label);
  if (!actualIdentity) return;
  assertJournalIdentity(actualIdentity, expectedIdentity, label);
  await assertExistingPathInside(root, filePath, label);
  await fs.rm(filePath, { force: true });
}

async function reconcileCopyOperationsForJob(
  db: Db,
  jobId: number,
  paths: PathsSettings,
  ctx: JobContext
): Promise<void> {
  const allOperations = await db.select().from(schema.copyOperations).where(eq(schema.copyOperations.jobId, jobId));
  const blockedOperation = allOperations.find((operation) => operation.stage === "reconciliation_required");
  if (blockedOperation) {
    throw new Error(
      `Copy operation #${blockedOperation.id} requires manual reconciliation: ${blockedOperation.errorMessage ?? "filesystem state is uncertain"}`
    );
  }
  const terminalStages = new Set(["committed", "rolled_back", "failed"]);
  const operations = allOperations.filter(
    (operation) => !terminalStages.has(operation.stage)
  );

  for (const operation of operations) {
    try {
      const destinationRootType = copyOperationDestinationRoot(operation, paths);
      const destinationRoot = destinationRootType === "local" ? paths.localDir : paths.remoteDir;
      const currentTarget = await currentSymlinkTarget(operation.linkPath);
      const resolvedDestination = path.resolve(operation.destinationPath);
      const resolvedOriginal = path.resolve(operation.originalTargetPath);

      if (currentTarget === resolvedDestination) {
        const link = copyOperationLink(operation);
        await ctx.withLeaseDb(async (leaseDb) => {
          if ((await currentSymlinkTarget(operation.linkPath)) !== resolvedDestination) {
            throw new Error("Recovered symlink changed while copy recovery was waiting for its lease");
          }
          await assertExistingPathInside(destinationRoot, operation.destinationPath, "Recovered copy destination");
          const destinationIdentity = await currentJournalFileIdentity(operation.destinationPath, "Recovered copy destination");
          if (!destinationIdentity) throw new Error("Recovered copy destination is missing");
          assertJournalIdentity(destinationIdentity, operation.destinationIdentity, "Recovered copy destination");
          const stat = await fs.stat(operation.destinationPath);
          const result = copyOperationResult(operation, paths, stat.size);
          await removeJournalFile(destinationRoot, operation.tempPath, operation.tempIdentity, "Temporary copy");
          await commitCopyOperation(leaseDb, operation.id, link, result);
        });
        await ctx.event("warn", "Recovered copy operation after worker interruption", {
          operationId: operation.id,
          linkPath: operation.linkPath,
          destinationPath: operation.destinationPath,
          resolution: "committed"
        });
        continue;
      }

      if (currentTarget === resolvedOriginal) {
        await ctx.withLease(async () => {
          if ((await currentSymlinkTarget(operation.linkPath)) !== resolvedOriginal) {
            throw new Error("Recovered symlink changed while copy rollback was waiting for its lease");
          }
          const tempIdentity = operation.tempPath
            ? await currentJournalFileIdentity(operation.tempPath, "Temporary copy")
            : null;
          if ((operation.stage === "promoted" || operation.stage === "repointed") && operation.resultStatus !== "repointed" && !tempIdentity) {
            await removeJournalFile(destinationRoot, operation.destinationPath, operation.destinationIdentity, "Uncommitted promoted copy");
          }
          await removeJournalFile(destinationRoot, operation.tempPath, operation.tempIdentity, "Temporary copy");
          if (operation.displacedPath) {
            const destinationIdentity = await currentJournalFileIdentity(operation.destinationPath, "Destination restore path");
            const displacedIdentity = await currentJournalFileIdentity(operation.displacedPath, "Displaced destination");
            if (destinationIdentity && displacedIdentity) {
              throw new Error("Cannot restore displaced destination because its original path is occupied");
            }
            if (!destinationIdentity && displacedIdentity) {
              assertJournalIdentity(displacedIdentity, operation.displacedIdentity, "Displaced destination");
              await assertExistingPathInside(destinationRoot, operation.displacedPath, "Displaced destination");
              await assertDestinationPathInside(destinationRoot, operation.destinationPath, "Destination restore path");
              await fs.rename(operation.displacedPath, operation.destinationPath);
            } else if (destinationIdentity && operation.displacedIdentity) {
              assertJournalIdentity(destinationIdentity, operation.displacedIdentity, "Restored displaced destination");
            } else if (!destinationIdentity) {
              throw new Error("Journaled displaced destination is missing from both paths");
            }
          }
        });
        const timestamp = nowIso();
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb
            .update(schema.copyOperations)
            .set({
              stage: "rolled_back",
              tempPath: null,
              displacedPath: null,
              tempIdentity: null,
              destinationIdentity: null,
              displacedIdentity: null,
              errorMessage: null,
              updatedAt: timestamp,
              completedAt: timestamp
            })
            .where(eq(schema.copyOperations.id, operation.id));
        });
        await ctx.event("warn", "Rolled back incomplete copy operation after worker interruption", {
          operationId: operation.id,
          linkPath: operation.linkPath,
          resolution: "rolled_back"
        });
        continue;
      }

      throw new Error("Symlink no longer points to either the original target or the journaled destination");
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "LeaseLostError")) throw error;
      const message = errorMessage(error);
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb
          .update(schema.copyOperations)
          .set({ stage: "reconciliation_required", errorMessage: message, updatedAt: nowIso() })
          .where(eq(schema.copyOperations.id, operation.id));
      });
      await ctx.event("error", "Copy operation requires manual reconciliation", {
        operationId: operation.id,
        linkPath: operation.linkPath,
        destinationPath: operation.destinationPath,
        error: message
      });
      throw new Error(`Copy operation #${operation.id} requires manual reconciliation: ${message}`, { cause: error });
    }
  }
}

async function rollbackDurableCopyOperations(
  db: Db,
  jobId: number,
  paths: PathsSettings,
  ctx: JobContext
): Promise<{ rolledBack: number; warnings: string[] }> {
  await reconcileCopyOperationsForJob(db, jobId, paths, ctx);
  const operations = (await db.select().from(schema.copyOperations).where(and(eq(schema.copyOperations.jobId, jobId), eq(schema.copyOperations.stage, "committed")))).reverse();
  let rolledBack = 0;
  const warnings: string[] = [];

  for (const operation of operations) {
    if (operation.resultStatus !== "copied" && operation.resultStatus !== "repointed") {
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb
          .update(schema.copyOperations)
          .set({ stage: "rolled_back", updatedAt: nowIso(), completedAt: nowIso() })
          .where(eq(schema.copyOperations.id, operation.id));
      });
      continue;
    }
    try {
      const link = copyOperationLink(operation);
      const result = copyOperationResult(operation, paths, operation.sizeBytes ?? link.sizeBytes ?? 0);
      const rollback = await rollbackCopiedMediaLink(
        db,
        {
          link,
          result,
          previousCopySource: copyOperationPreviousSource(operation),
          displacedPath: operation.displacedPath,
          destinationIdentity: operation.destinationIdentity,
          displacedIdentity: operation.displacedIdentity
        },
        paths,
        ctx
      );
      if (rollback.rolledBack) {
        rolledBack += 1;
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb
            .update(schema.copyOperations)
            .set({ stage: "rolled_back", errorMessage: null, updatedAt: nowIso(), completedAt: nowIso() })
            .where(eq(schema.copyOperations.id, operation.id));
        });
      }
      if (rollback.warning) warnings.push(rollback.warning);
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "LeaseLostError")) throw error;
      const warning = `Rollback failed for ${operation.linkPath}: ${errorMessage(error)}`;
      warnings.push(warning);
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb
          .update(schema.copyOperations)
          .set({ stage: "reconciliation_required", errorMessage: warning, updatedAt: nowIso() })
          .where(eq(schema.copyOperations.id, operation.id));
      });
    }
  }
  return { rolledBack, warnings };
}

function copyProgressPayload({
  options,
  current,
  total,
  copied,
  repointed,
  skipped,
  conflicts,
  failed,
  alreadyCompleted = 0,
  remaining,
  stage,
  message,
  link,
  update
}: {
  options: CopyOptions;
  current: number;
  total: number;
  copied: number;
  repointed: number;
  skipped: number;
  conflicts: number;
  failed: number;
  alreadyCompleted?: number;
  remaining?: number;
  stage: CopyProgressStage;
  message: string;
  link?: MediaLinkRow;
  update?: Partial<CopyProgressUpdate>;
}): Record<string, unknown> {
  const hasByteProgress = stage === "copying" || stage === "verifying";
  return {
    options,
    current,
    total,
    copied,
    repointed,
    skipped,
    conflicts,
    failed,
    alreadyCompleted,
    remaining: remaining ?? Math.max(0, total - current),
    stage,
    message,
    currentTitle: link?.itemName ?? null,
    currentFile: link?.relativePath ?? null,
    sourcePath: update?.sourcePath ?? link?.targetPath ?? null,
    destinationPath: update?.destinationPath ?? null,
    linkPath: update?.linkPath ?? link?.linkPath ?? null,
    sizeBytes: update?.sizeBytes ?? link?.sizeBytes ?? null,
    bytesCopied: stage === "copying" ? (update?.bytesCopied ?? update?.bytesProcessed ?? null) : null,
    bytesProcessed: hasByteProgress ? (update?.bytesProcessed ?? update?.bytesCopied ?? null) : null,
    totalBytes: hasByteProgress ? (update?.totalBytes ?? update?.sizeBytes ?? link?.sizeBytes ?? null) : null,
    bytesPerSecond: hasByteProgress ? (update?.bytesPerSecond ?? null) : null,
    remainingSeconds: hasByteProgress ? (update?.remainingSeconds ?? null) : null,
    headerCheckedAt: update?.headerCheckedAt ?? null,
    updatedAt: nowIso()
  };
}

type SuccessfulCopyOutcome = "copied" | "repointed" | "skipped";

const successfulCopyOutcomeMessages = new Map<string, SuccessfulCopyOutcome>([
  ["Verified copy installed", "copied"],
  ["Copy installed without verification", "copied"],
  ["Symlink repointed to existing verified file", "repointed"],
  ["Copy skipped", "skipped"]
]);

interface CopyResumeState {
  copied: number;
  repointed: number;
  skipped: number;
  alreadyCompleted: number;
  startedTotal: number | null;
}

function copyLinkEventKey(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.linkPath === "string" && value.linkPath.trim()) return `path:${path.resolve(value.linkPath)}`;
  if (Number.isInteger(value.linkId) && Number(value.linkId) > 0) return `id:${Number(value.linkId)}`;
  return null;
}

function copyLinkRowKey(link: MediaLinkRow): string {
  return `path:${path.resolve(link.linkPath)}`;
}

async function readCopyResumeState(db: Db, jobId: number, selectedLinks: MediaLinkRow[], destinationKind: StorageRootType, includeUntrackedCompleted: boolean): Promise<CopyResumeState> {
  const selectedKeys = new Set(selectedLinks.flatMap((link) => [copyLinkRowKey(link), `id:${link.id}`]));
  const destinationLinks = selectedLinks.filter((link) => link.kind === destinationKind);
  const outcomes = new Map<string, SuccessfulCopyOutcome>();
  let startedTotal: number | null = null;
  const rows = await db
    .select({ message: schema.jobEvents.message, data: schema.jobEvents.data })
    .from(schema.jobEvents)
    .where(eq(schema.jobEvents.jobId, jobId))
    .orderBy(asc(schema.jobEvents.id));

  for (const row of rows) {
    const data = parseJson(row.data);
    if (row.message === "Copy job started" && startedTotal === null && isRecord(data) && Number.isInteger(data.total) && Number(data.total) >= 0) {
      startedTotal = Number(data.total);
    }
    const outcome = successfulCopyOutcomeMessages.get(row.message);
    if (!outcome) continue;
    const key = copyLinkEventKey(data);
    if (key && selectedKeys.has(key)) outcomes.set(key, outcome);
  }

  for (const operation of await db.select().from(schema.copyOperations).where(and(eq(schema.copyOperations.jobId, jobId), eq(schema.copyOperations.stage, "committed")))) {
    if (operation.resultStatus === "copied" || operation.resultStatus === "repointed" || operation.resultStatus === "skipped") {
      outcomes.set(`id:${operation.mediaLinkId}`, operation.resultStatus);
      outcomes.set(`path:${path.resolve(operation.linkPath)}`, operation.resultStatus);
    }
  }

  let copied = 0;
  let repointed = 0;
  let skipped = 0;
  let alreadyCompleted = 0;
  for (const link of destinationLinks) {
    const outcome = outcomes.get(copyLinkRowKey(link)) ?? outcomes.get(`id:${link.id}`);
    if (outcome === "copied") copied += 1;
    else if (outcome === "repointed") repointed += 1;
    else if (outcome === "skipped") skipped += 1;
    else if (includeUntrackedCompleted) {
      skipped += 1;
      alreadyCompleted += 1;
    }
  }

  return { copied, repointed, skipped, alreadyCompleted, startedTotal };
}

function toJobRecord(row: JobRow): LeasedJob {
  const progress = parseJson(row.progress);
  const options = parseJson(row.options);
  const normalizedProgress = normalizeJobProgress(row.type, row.status, progressWithOptions(progress, options));
  const status = normalizeJobStatus(row.type, row.status, progress);
  return {
    ...row,
    type: row.type as JobRecord["type"],
    status,
    options,
    selectionFrozen: row.selectionFrozen,
    progress: normalizedProgress,
    leaseVersion: row.leaseVersion,
    exclusive: row.exclusive
  };
}

function legacySelectionCount(job: JobRecord): number {
  const options = jobProgressOptions<{ linkIds?: unknown }>(job);
  return Array.isArray(options?.linkIds) ? options.linkIds.length : 0;
}

async function attachJobSelections(db: DbExecutor, jobs: JobRecord[]): Promise<JobRecord[]> {
  const selectedJobs = jobs.filter((job) => job.selectionFrozen);
  if (selectedJobs.length === 0) return jobs;
  const jobIds = selectedJobs.map((job) => job.id);
  const titleRows = await dbAll<{ jobId: number; section: string; itemName: string; count: number; titleCount: number; selectionCount: number }>(db as Db, sql`
    WITH selected_job_ids AS (
      SELECT value::integer AS job_id
      FROM jsonb_array_elements_text(${JSON.stringify(jobIds)}::jsonb)
    ), title_counts AS (
      SELECT items.job_id,
             items.section,
             items.item_name,
             count(*)::integer AS count
      FROM job_selection_items AS items
      JOIN selected_job_ids ON selected_job_ids.job_id = items.job_id
      GROUP BY items.job_id, items.section, items.item_name
    ), ranked_titles AS (
      SELECT title_counts.*,
             count(*) OVER (PARTITION BY title_counts.job_id)::integer AS title_count,
             sum(title_counts.count) OVER (PARTITION BY title_counts.job_id)::integer AS selection_count,
             row_number() OVER (PARTITION BY title_counts.job_id ORDER BY title_counts.item_name, title_counts.section) AS title_order
      FROM title_counts
    )
    SELECT ranked_titles.job_id AS "jobId",
           ranked_titles.section,
           ranked_titles.item_name AS "itemName",
           ranked_titles.count,
           ranked_titles.title_count AS "titleCount",
           ranked_titles.selection_count AS "selectionCount"
    FROM ranked_titles
    WHERE ranked_titles.title_order <= ${maxSelectionTitlesPerJob}
    ORDER BY ranked_titles.job_id, ranked_titles.title_order
  `);
  const activeJobIds = selectedJobs.filter((job) => job.status === "queued" || job.status === "running").map((job) => job.id);
  const activeLinkRows = activeJobIds.length === 0
    ? []
    : await dbAll<{ jobId: number; mediaLinkId: number; selectionOrder: number }>(db as Db, sql`
        WITH active_job_ids AS (
          SELECT value::integer AS job_id
          FROM jsonb_array_elements_text(${JSON.stringify(activeJobIds)}::jsonb)
        ), eligible_jobs AS (
          SELECT items.job_id
          FROM job_selection_items AS items
          JOIN active_job_ids ON active_job_ids.job_id = items.job_id
          GROUP BY items.job_id
          HAVING count(*) <= ${maxAdvisorySelectionLinkIds}
        )
        SELECT items.job_id AS "jobId",
               items.media_link_id AS "mediaLinkId",
               items.selection_order AS "selectionOrder"
        FROM job_selection_items AS items
        JOIN eligible_jobs ON eligible_jobs.job_id = items.job_id
        ORDER BY items.job_id, items.selection_order
      `);
  const summaryByJobId = new Map<number, JobSelectionSummary>();
  const titleCountByJobId = new Map<number, number>();
  const selectionCountByJobId = new Map<number, number>();
  for (const job of selectedJobs) {
    summaryByJobId.set(job.id, { total: legacySelectionCount(job), titles: [], unavailable: 0 });
  }
  for (const row of titleRows) {
    const summary = summaryByJobId.get(row.jobId);
    if (!summary) continue;
    summary.titles.push({ section: row.section, itemName: row.itemName, count: Number(row.count) });
    titleCountByJobId.set(row.jobId, Number(row.titleCount));
    selectionCountByJobId.set(row.jobId, Number(row.selectionCount));
  }
  for (const [jobId, summary] of summaryByJobId) {
    const snapshotCount = selectionCountByJobId.get(jobId) ?? 0;
    summary.total = Math.max(summary.total, snapshotCount);
    summary.unavailable = Math.max(0, summary.total - snapshotCount);
    const omittedTitles = Math.max(0, (titleCountByJobId.get(jobId) ?? summary.titles.length) - summary.titles.length);
    if (omittedTitles > 0) summary.omittedTitles = omittedTitles;
  }
  for (const row of activeLinkRows) {
    const summary = summaryByJobId.get(row.jobId);
    if (!summary) continue;
    (summary.linkIds ??= []).push(row.mediaLinkId);
  }
  return jobs.map((job) => ({ ...job, ...(summaryByJobId.has(job.id) ? { selection: summaryByJobId.get(job.id) } : {}) }));
}

function normalizeJobStatus(type: string, status: string, progress: unknown): JobStatus {
  if (!isPartiallyFailedCopyProgress(type, status, progress)) return status as JobStatus;
  return "partially_failed";
}

function normalizeJobProgress(type: string, status: string, progress: unknown): unknown {
  if (!isPartiallyFailedCopyProgress(type, status, progress) || !isRecord(progress)) return progress;
  const message = typeof progress.message === "string" ? progress.message.replace("Copy job failed:", "Copy job partially failed:") : progress.message;
  return {
    ...progress,
    stage: progress.stage === "failed" || progress.stage === "partial_failed" ? "partially_failed" : progress.stage,
    message
  };
}

function isPartiallyFailedCopyProgress(type: string, status: string, progress: unknown): boolean {
  if (type !== "copy" || status !== "failed" || !isRecord(progress)) return false;
  const failed = finiteNumberFromRecord(progress, "failed");
  const completed =
    finiteNumberFromRecord(progress, "copied") +
    finiteNumberFromRecord(progress, "repointed") +
    finiteNumberFromRecord(progress, "skipped") +
    finiteNumberFromRecord(progress, "conflicts") +
    finiteNumberFromRecord(progress, "alreadyCompleted");
  return failed > 0 && completed > 0;
}

function isStaleRunningJob(job: Pick<JobRecord, "createdAt" | "startedAt" | "heartbeatAt">, staleAfterMs: number): boolean {
  const referenceAt = Date.parse(job.heartbeatAt ?? job.startedAt ?? job.createdAt);
  return Number.isFinite(referenceAt) && Date.now() - referenceAt >= staleAfterMs;
}

function isSectionScopedSymlinkScan(options: ScanOptions): boolean {
  return options.scanSymlinks === true && options.scanLocal !== true && options.scanRemote !== true && Boolean(options.symlinkSections?.length) && !options.titleScopes?.length;
}

function isSectionScopedLocalScan(options: ScanOptions): boolean {
  return options.scanSymlinks !== true && options.scanLocal === true && options.scanRemote !== true && options.localSections?.length === 1;
}

function isRootScopedRemoteScan(options: ScanOptions): boolean {
  return options.scanSymlinks !== true && options.scanLocal !== true && options.scanRemote === true;
}

function storageScanResourceClaims(options: ScanOptions, access: ResourceClaimAccess): ResourceClaim[] {
  return [
    ...(options.scanLocal ? inventoryScopeResourceClaims("local", options.localSections ?? [], access) : []),
    ...(options.scanRemote ? inventoryScopeResourceClaims("remote", [], access) : [])
  ];
}

async function prepareScanJob(db: DbExecutor, normalizedOptions: ScanOptions, allowNewTitles = false): Promise<PreparedJob> {
  const targeted = Boolean(normalizedOptions.titleScopes?.length);
  const sectionScopedSymlink = isSectionScopedSymlinkScan(normalizedOptions);
  const sectionScopedLocal = isSectionScopedLocalScan(normalizedOptions);
  const rootScopedRemote = isRootScopedRemoteScan(normalizedOptions);
  if (!targeted && !sectionScopedSymlink && !sectionScopedLocal && !rootScopedRemote) {
    return { progress: { options: normalizedOptions }, options: normalizedOptions, exclusive: true, claims: [] };
  }
  if (!targeted && sectionScopedSymlink) {
    return {
      progress: { options: normalizedOptions },
      options: normalizedOptions,
      exclusive: false,
      claims: sectionResourceClaims(normalizedOptions.symlinkSections ?? [], "exclusive"),
      queueBehindClaimConflicts: true
    };
  }
  if (!targeted) {
    return {
      progress: { options: normalizedOptions },
      options: normalizedOptions,
      exclusive: false,
      claims: storageScanResourceClaims(normalizedOptions, "exclusive"),
      queueBehindClaimConflicts: true
    };
  }

  const scanLinks = filterScanLinks(await listMediaLinks(db, undefined, "current"), normalizedOptions);
  const paths = await getJsonSetting<PathsSettings>(db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
  if (!paths.symlinkDir || !paths.localDir || !paths.remoteDir) throw new AdmissionError("Path settings are incomplete");
  const availableScopes = new Set(scanLinks.map((link) => `${link.section}\0${link.itemName}`));
  const unavailableScopes = (normalizedOptions.titleScopes ?? []).filter(
    (scope) => !availableScopes.has(`${scope.section}\0${scope.itemName}`)
  );
  if (!allowNewTitles && unavailableScopes.length > 0) {
    throw new AdmissionError(`Title is not available in the current symlink inventory: ${unavailableScopes.map((scope) => scope.itemName).join(", ")}`);
  }
  return {
    progress: { options: normalizedOptions },
    options: normalizedOptions,
    exclusive: false,
    claims: await titleScanResourceClaims(normalizedOptions, scanLinks, paths)
  };
}

async function assertNoActiveSymlinkScanForSections(db: DbExecutor, sections: string[]): Promise<void> {
  if (sections.length === 0) return;
  const conflict = await dbGet<{ jobId: number; section: string; status: string }>(db, sql`
    SELECT jobs.id AS "jobId", claims.resource_key AS section, jobs.status
    FROM job_resource_claims AS claims
    JOIN jobs ON jobs.id = claims.job_id
    WHERE jobs.type = 'scan'
      AND jobs.status IN ('queued', 'running')
      AND claims.resource_type = 'section'
      AND claims.resource_key IN (
        SELECT value::text
        FROM jsonb_array_elements_text(${JSON.stringify(sections)}::jsonb)
      )
    ORDER BY jobs.id
    LIMIT 1
  `);
  if (!conflict) return;
  throw new ScanAdmissionConflictError(`Symlink folder "${conflict.section}" already has scan job #${conflict.jobId} ${conflict.status}. Wait for it to finish or terminate it before queuing another scan.`);
}

async function assertNoActiveStorageScanForClaims(db: DbExecutor, claims: ResourceClaim[]): Promise<void> {
  const storageClaims = claims.filter((claim) => claim.resourceType === "inventory_scope");
  if (storageClaims.length === 0) return;
  const conflict = await dbGet<{ jobId: number; resourceKey: string; status: string }>(db, sql`
    WITH requested_claims AS (
      SELECT value::text AS resource_key
      FROM jsonb_array_elements_text(${JSON.stringify(storageClaims.map((claim) => claim.resourceKey))}::jsonb)
    )
    SELECT jobs.id AS "jobId", claims.resource_key AS "resourceKey", jobs.status
    FROM job_resource_claims AS claims
    JOIN jobs ON jobs.id = claims.job_id
    JOIN requested_claims AS requested ON requested.resource_key = claims.resource_key
    WHERE jobs.type = 'scan'
      AND jobs.status IN ('queued', 'running')
      AND claims.resource_type = 'inventory_scope'
    ORDER BY jobs.id
    LIMIT 1
  `);
  if (!conflict) return;
  const [rootType, section] = JSON.parse(conflict.resourceKey) as ["local" | "remote", string];
  const label = rootType === "remote" ? "Remote storage root" : `Local folder "${section}"`;
  throw new ScanAdmissionConflictError(`${label} already has scan job #${conflict.jobId} ${conflict.status}. Wait for it to finish or terminate it before queuing another scan.`);
}

export class JobRunner {
  constructor(private readonly db: Db) {}

  async startExternalTitleScan(titleScopes: ScanTitleScope[]): Promise<number> {
    if (!titleScopes.length) throw new AdmissionError("An external refresh requires a title scope");
    const options = await normalizeScanOptions(this.db, { scanSymlinks: true, scanLocal: false, scanRemote: false, titleScopes });
    return this.enqueuePreparedJob("scan", async (transaction) => ({
      ...await prepareScanJob(transaction, options, true),
      queueBehindClaimConflicts: true
    }));
  }

  /** A symlink scan of one library folder, after a rescan of titles in it was refused. Null when one is waiting already. */
  async startSectionScanAfterHeldRescan(section: string): Promise<number | null> {
    const options = await normalizeScanOptions(this.db, { scanSymlinks: true, scanLocal: false, scanRemote: false, symlinkSections: [section] });
    const waiting = await dbGet<{ id: number }>(this.db, sql`
      SELECT id FROM jobs
      WHERE type = 'scan' AND status = 'queued'
        AND (options::jsonb ->> 'scanSymlinks')::boolean
        AND coalesce(jsonb_array_length(nullif(options::jsonb -> 'titleScopes', 'null'::jsonb)), 0) = 0
        AND (options::jsonb -> 'symlinkSections') ? ${section}
      LIMIT 1
    `);
    return waiting ? null : this.enqueuePreparedJob("scan", (transaction) => prepareScanJob(transaction, options));
  }

  async createJob(type: JobRecord["type"], progress: unknown = {}): Promise<number> {
    return this.enqueueJob(type, progress, true, []);
  }

  private async enqueueJob(type: JobRecord["type"], progress: unknown, exclusive: boolean, requestedClaims: ResourceClaim[]): Promise<number> {
    return this.enqueuePreparedJob(type, async () => ({ progress, options: progressOptions(progress), exclusive, claims: requestedClaims }));
  }

  private async enqueuePreparedJob(type: JobRecord["type"], prepare: (db: DbExecutor) => Promise<PreparedJob>): Promise<number> {
    const jobIds = await this.enqueuePreparedJobs(type, async (db) => [await prepare(db)]);
    const jobId = jobIds[0];
    if (!jobId) throw new Error("Job was not queued");
    return jobId;
  }

  private async enqueuePreparedJobs(type: JobRecord["type"], prepare: (db: DbExecutor) => Promise<PreparedJob[]>): Promise<number[]> {
    await reconcileProvablySettledCopyOperations(this.db);
    if (type !== "path_migration" && (await isPathConfigurationBlocked(this.db))) {
      throw new AdmissionError("Managed storage paths changed. Resolve the required path migration before starting another job.");
    }
    return this.db.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(${schedulerLockKey})`);
      if (type !== "path_migration" && (await isPathConfigurationBlocked(transaction))) {
        throw new AdmissionError("Managed storage paths changed. Resolve the required path migration before starting another job.");
      }
      const preparedJobs = await prepare(transaction);
      if (preparedJobs.length === 0) throw new Error("No jobs were prepared");
      const jobIds: number[] = [];

      for (const prepared of preparedJobs) {
        const claims = normalizeResourceClaims(prepared.claims);

        if (!prepared.exclusive && !prepared.queueBehindClaimConflicts && claims.length > 0) {
          const conflict = await dbGet<{ jobId: number; status: string; overlapCount: number }>(transaction, sql`
          WITH requested_claims AS (
            SELECT "resourceType" AS resource_type, "resourceKey" AS resource_key, access
            FROM jsonb_to_recordset(${JSON.stringify(claims)}::jsonb)
              AS requested("resourceType" text, "resourceKey" text, access text)
          ), blocking_claims AS (
            SELECT active.job_id, active.resource_type, active.resource_key, active.access, jobs.status
            FROM job_resource_claims AS active
            JOIN jobs ON jobs.id = active.job_id
            WHERE jobs.status IN ('queued', 'running')
            UNION
            SELECT copy_operations.job_id, 'media'::text, copy_operations.media_link_id::text, 'exclusive'::text, 'reconciliation_required'::text AS status
            FROM copy_operations
            WHERE ${unresolvedCopyReconciliation()}
            UNION
            SELECT copy_operations.job_id, 'path'::text, paths.resource_key, 'exclusive'::text, 'reconciliation_required'::text AS status
            FROM copy_operations
            CROSS JOIN LATERAL unnest(ARRAY[
              copy_operations.link_path,
              copy_operations.source_path,
              copy_operations.destination_path,
              copy_operations.temp_path,
              copy_operations.displaced_path
            ]) AS paths(resource_key)
            WHERE ${unresolvedCopyReconciliation()}
              AND paths.resource_key IS NOT NULL
            UNION
            SELECT copy_operations.job_id, 'path'::text, binding_paths.resource_key, 'exclusive'::text, 'reconciliation_required'::text AS status
            FROM copy_operations
            JOIN job_resource_claims AS binding
              ON binding.job_id = copy_operations.job_id
             AND binding.resource_type = 'copy_path_binding'
             AND binding.resource_key::jsonb ->> 0 = copy_operations.media_link_id::text
            CROSS JOIN LATERAL (VALUES (binding.resource_key::jsonb ->> 2), (binding.resource_key::jsonb ->> 3)) AS binding_paths(resource_key)
            WHERE ${unresolvedCopyReconciliation()}
              AND binding_paths.resource_key IS NOT NULL
          )
          SELECT active.job_id AS "jobId",
                 active.status,
                 greatest(1, count(*) FILTER (WHERE requested.resource_type = 'media'))::integer AS "overlapCount"
          FROM requested_claims AS requested
          JOIN blocking_claims AS active
            ON active.resource_type = requested.resource_type
           AND active.resource_key = requested.resource_key
           AND (active.access = 'exclusive' OR requested.access = 'exclusive')
          GROUP BY active.job_id, active.status
          ORDER BY active.job_id
          LIMIT 1
        `);
          if (conflict) {
            if (conflict.status === "reconciliation_required") {
              throw new AdmissionError(
                `Copy data from job #${conflict.jobId} requires manual reconciliation before another action can touch the same media item or managed path.`
              );
            }
            throw new AdmissionError(
              `Job #${conflict.jobId} is already ${conflict.status} for ${conflict.overlapCount} matching media item${conflict.overlapCount === 1 ? "" : "s"}. Wait for it to finish or terminate it before queuing another action.`
            );
          }
        }

        const timestamp = nowIso();
        const selection = prepared.selection ?? [];
        const selectionFrozen = prepared.selectionFrozen === true;
        const immutableOptions = selectionFrozen ? compactFrozenOptions(prepared.options ?? progressOptions(prepared.progress)) : (prepared.options ?? progressOptions(prepared.progress));
        const row = await first(
          transaction
            .insert(schema.jobs)
            .values({
              type,
              status: "queued",
              createdAt: timestamp,
              startedAt: null,
              finishedAt: null,
              lockedBy: null,
              lockedAt: null,
              heartbeatAt: null,
              leaseVersion: 0,
              exclusive: prepared.exclusive,
              options: JSON.stringify(immutableOptions),
              selectionFrozen,
              cancelRequestedAt: null,
              progress: JSON.stringify(compactJobProgress(prepared.progress))
            })
            .returning({ id: schema.jobs.id })
        );
        if (!row) throw new Error("Job was not queued");
        for (let offset = 0; offset < selection.length; offset += 500) {
          await transaction.insert(schema.jobSelectionItems).values(
            selection.slice(offset, offset + 500).map((link, index) => ({
              jobId: row.id,
              mediaLinkId: link.id,
              selectionOrder: offset + index,
              section: link.section,
              itemName: link.itemName,
              relativePath: link.relativePath,
              linkPath: link.linkPath,
              createdAt: timestamp
            }))
          );
        }
        const purgeOperations = prepared.orphanPurgeOperations ?? [];
        for (let offset = 0; offset < purgeOperations.length; offset += 500) {
          await transaction.insert(schema.orphanPurgeOperations).values(
            purgeOperations.slice(offset, offset + 500).map((operation) => ({
              jobId: row.id,
              ...operation,
              stage: "planned",
              createdAt: timestamp,
              updatedAt: timestamp
            }))
          );
        }
        const cleanupOperations = prepared.symlinkCleanupOperations ?? [];
        for (let offset = 0; offset < cleanupOperations.length; offset += 500) {
          await transaction.insert(schema.symlinkCleanupOperations).values(
            cleanupOperations.slice(offset, offset + 500).map((operation) => ({
              jobId: row.id,
              sourceJobId: operation.sourceJobId,
              reason: operation.reason ?? "failed_copy",
              mediaLinkId: operation.mediaLinkId,
              linkPath: operation.linkPath,
              expectedTargetPath: operation.expectedTargetPath,
              stage: "planned",
              errorMessage: null,
              createdAt: timestamp,
              updatedAt: timestamp,
              completedAt: null
            }))
          );
        }
        for (let offset = 0; offset < claims.length; offset += 500) {
          await transaction.insert(schema.jobResourceClaims).values(
            claims.slice(offset, offset + 500).map((claim) => ({
              jobId: row.id,
              resourceType: claim.resourceType,
              resourceKey: claim.resourceKey,
              access: claim.access,
              createdAt: timestamp
            }))
          );
        }
        await transaction.insert(schema.jobEvents).values({ jobId: row.id, timestamp, level: "info", message: "Job queued", data: JSON.stringify({ type }) });
        jobIds.push(row.id);
      }
      return jobIds;
    });
  }

  async listJobs(options: JobListOptions = {}): Promise<JobRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 1000);
    const activeStatuses: JobStatus[] = ["queued", "running"];
    const terminalStatuses: JobStatus[] = ["completed", "partially_failed", "failed", "cancelled"];
    const activeRows = await this.db.select().from(schema.jobs).where(inArray(schema.jobs.status, activeStatuses)).orderBy(desc(schema.jobs.id));
    if (options.activeOnly) return attachJobSelections(this.db, activeRows.map(toJobRecord));

    const terminalRows = options.completedSince
      ? await this.db
          .select()
          .from(schema.jobs)
          .where(and(inArray(schema.jobs.status, terminalStatuses), gte(schema.jobs.finishedAt, options.completedSince)))
          .orderBy(desc(schema.jobs.id))
          .limit(limit)
      : await this.db
          .select()
          .from(schema.jobs)
          .where(inArray(schema.jobs.status, terminalStatuses))
          .orderBy(desc(schema.jobs.id))
          .limit(limit);
    return attachJobSelections(this.db, [...activeRows, ...terminalRows].sort((a, b) => b.id - a.id).map(toJobRecord));
  }

  /** One page of the Recent jobs list. It asks for one row more than the page, to say whether another page exists. */
  async listJobPage(query: JobPageQuery = {}): Promise<JobPage> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? jobPageSize), 1), maxJobPageSize);
    const offset = Math.max(Math.trunc(query.offset ?? 0), 0);
    const { where, orderBy } = jobPageConditions(query);
    const rows = await this.db.select().from(schema.jobs).where(where).orderBy(...orderBy).limit(limit + 1).offset(offset);
    const pageRows = rows.slice(0, limit);
    return {
      jobs: await attachJobSelections(this.db, pageRows.map(toJobRecord)),
      hasMore: rows.length > limit,
      nextOffset: offset + pageRows.length
    };
  }

  async getJob(jobId: number): Promise<JobRecord | null> {
    const row = await first(this.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId)).limit(1));
    if (!row) return null;
    return (await attachJobSelections(this.db, [toJobRecord(row)]))[0] ?? null;
  }

  async copyReconciliationState(): Promise<CopyReconciliationState> {
    const unresolved = await listCopyReconciliation(this.db);
    return { unresolved, unresolvedCount: unresolved.length, resolvedNow: 0 };
  }

  async recheckCopyReconciliation(): Promise<CopyReconciliationState> {
    return reconcileProvablySettledCopyOperations(this.db);
  }

  async previewPartialCopyDiscard(operationId: number): Promise<PartialCopyDiscardPreview> {
    return previewPartialCopyDiscard(this.db, operationId);
  }

  /**
   * Queues the discard for the worker, which has write access to storage. It
   * is checked here against the reviewed file and checked again by the job
   * right before the delete.
   */
  async startPartialCopyDiscard(operationId: number, request: PartialCopyDiscardRequest): Promise<PartialCopyDiscardQueued & { copyJobId: number }> {
    let copyJobId = 0;
    const jobId = await this.enqueuePreparedJob("partial_copy_discard", async (transaction) => {
      const pending = await dbGet<{ jobId: number }>(transaction, sql`
        SELECT claim.job_id AS "jobId"
        FROM job_resource_claims AS claim
        JOIN jobs ON jobs.id = claim.job_id
        WHERE claim.resource_type = 'copy_discard' AND claim.resource_key = ${String(operationId)} AND jobs.status IN ('queued', 'running')
        LIMIT 1
      `);
      if (pending) throw new PartialCopyDiscardError(`Partial copy for operation #${operationId} is already being discarded by job #${pending.jobId}.`, 409);
      const preview = await previewPartialCopyDiscard(transaction, operationId);
      if (!preview.eligible || !preview.tempPath || preview.tempSizeBytes == null) {
        throw new PartialCopyDiscardError(`Partial copy for operation #${operationId} was not discarded: ${preview.blockers.join(" ")} Leave it for manual handling.`, 409);
      }
      if (path.resolve(request.tempPath) !== path.resolve(preview.tempPath) || request.tempSizeBytes !== preview.tempSizeBytes) {
        throw new PartialCopyDiscardError(`Partial copy for operation #${operationId} was not discarded: the temporary file changed since it was reviewed. Review it again before discarding.`, 409);
      }
      copyJobId = preview.jobId;
      const options = { operationId, copyJobId: preview.jobId, tempPath: preview.tempPath, tempSizeBytes: preview.tempSizeBytes };
      const progress: PartialCopyDiscardJobProgress = { options: { operationId, copyJobId: preview.jobId }, stage: "queued", message: `Waiting to discard the partial copy for operation #${operationId}` };
      return {
        progress,
        options,
        exclusive: false,
        // Only another discard of the same entry conflicts: the open reconciliation already keeps other jobs off this media.
        claims: [{ resourceType: "copy_discard", resourceKey: String(operationId), access: "exclusive" }]
      };
    });
    return { jobId, operationId, copyJobId };
  }

  /** Queues a restore of held orphans for the worker, which has write access to storage. */
  async startHeldRestore(operationIds: number[]): Promise<number> {
    const requested = [...new Set(operationIds)];
    if (requested.length === 0 || requested.some((id) => !Number.isInteger(id) || id < 1)) throw new AdmissionError("Choose at least one held file to restore");
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    return this.enqueuePreparedJob("orphan_restore", async (transaction) => {
      const rows = await transaction.select().from(schema.orphanPurgeOperations).where(inArray(schema.orphanPurgeOperations.id, requested));
      const found = new Map(rows.map((row) => [row.id, row]));
      const unavailable = requested.filter((id) => {
        const row = found.get(id);
        return !row || row.stage !== "held" || !row.heldPath;
      });
      if (unavailable.length > 0) {
        throw new ConflictError(`${unavailable.length === 1 ? "Held file" : "Held files"} #${unavailable.slice(0, 5).join(", #")}${unavailable.length > 5 ? ` and ${unavailable.length - 5} more` : ""} ${unavailable.length === 1 ? "is" : "are"} not available to restore. Refresh the list and try again.`);
      }
      const claims: ResourceClaim[] = [];
      for (const row of rows) {
        const rootType = row.rootType as StorageRootType;
        const root = rootPathFor(paths, rootType);
        if (!root) throw new AdmissionError("Storage path settings are incomplete");
        claims.push(...inventoryScopeResourceClaims(rootType, [path.relative(root, row.filePath).split(path.sep)[0] ?? ""], "shared"));
      }
      const pathClaim = async (root: string | null, target: string, label: string) =>
        managedPathResourceClaims(root, target, label, "exclusive", true).catch((error: unknown) => {
          throw admissionErrorFrom(error, `${label} is not safely inside its storage folder, or could not be checked.`);
        });
      for (let offset = 0; offset < rows.length; offset += 16) {
        const batch = rows.slice(offset, offset + 16);
        const batchClaims = await Promise.all(
          batch.flatMap((row) => {
            const root = rootPathFor(paths, row.rootType as StorageRootType);
            const links = parseRemovedLinkPaths(row.removedLinks);
            return [
              pathClaim(root, row.filePath, "Restore claim"),
              pathClaim(root, row.heldPath!, "Holding area claim"),
              ...links.map((linkPath) => pathClaim(paths.symlinkDir, linkPath, "Restored symlink claim"))
            ];
          })
        );
        claims.push(...batchClaims.flat());
      }
      const total = requested.length;
      const progress: OrphanRestoreJobProgress = { options: { total }, current: 0, total, restored: 0, failed: 0, remaining: total, stage: "queued", message: "Waiting to restore held files" };
      return { progress, options: { total, operationIds: requested }, exclusive: false, claims: normalizeResourceClaims(claims) };
    });
  }

  async listEvents(jobId: number, afterId = 0, limit = 100): Promise<JobEventRecord[]> {
    const boundedLimit = Math.min(Math.max(limit, 1), 500);
    const rows = afterId > 0
      ? await this.db
          .select()
          .from(schema.jobEvents)
          .where(and(eq(schema.jobEvents.jobId, jobId), gt(schema.jobEvents.id, afterId)))
          .orderBy(asc(schema.jobEvents.id))
          .limit(boundedLimit)
      : (await this.db
          .select()
          .from(schema.jobEvents)
          .where(eq(schema.jobEvents.jobId, jobId))
          .orderBy(desc(schema.jobEvents.id))
          .limit(boundedLimit))
          .reverse();
    return rows.map((row) => ({ ...row, level: row.level as JobEventRecord["level"], timestamp: row.timestamp, data: parseJson(row.data) }));
  }

  async listEventPage(jobId: number, beforeId: number | undefined, limit = 100): Promise<JobEventPage> {
    const boundedLimit = Math.min(Math.max(limit, 1), 500);
    const where = beforeId
      ? and(eq(schema.jobEvents.jobId, jobId), lt(schema.jobEvents.id, beforeId))
      : eq(schema.jobEvents.jobId, jobId);
    const rows = await this.db
      .select()
      .from(schema.jobEvents)
      .where(where)
      .orderBy(desc(schema.jobEvents.id))
      .limit(boundedLimit + 1);
    const totalRow = await first(this.db.select({ value: count() }).from(schema.jobEvents).where(eq(schema.jobEvents.jobId, jobId)).limit(1));
    const hasOlder = rows.length > boundedLimit;
    const pageRows = rows.slice(0, boundedLimit).reverse();
    return {
      events: pageRows.map((row) => ({ ...row, level: row.level as JobEventRecord["level"], timestamp: row.timestamp, data: parseJson(row.data) })),
      total: Number(totalRow?.value ?? 0),
      hasOlder
    };
  }

  async terminate(jobId: number): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      const row = await first(transaction.select().from(schema.jobs).where(eq(schema.jobs.id, jobId)).for("update").limit(1));
      if (!row) return false;
      const job = toJobRecord(row);
      const timestamp = nowIso();
      if (job.status === "queued") {
        const terminated = await first(
          transaction
            .update(schema.jobs)
            .set({ status: "cancelled", finishedAt: timestamp, cancelRequestedAt: timestamp })
            .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.status, "queued")))
            .returning({ id: schema.jobs.id })
        );
        if (!terminated) return false;
        if (job.type === "path_migration" && isRecord(job.progress) && Number.isInteger(job.progress.migrationId)) {
          await transaction
            .update(schema.pathMigrations)
            .set({ status: "failed", finishedAt: timestamp, errorMessage: "Path migration was terminated before it started. Analyze the path change again or restore the previous environment paths." })
            .where(and(eq(schema.pathMigrations.id, Number(job.progress.migrationId)), eq(schema.pathMigrations.status, "queued")));
        }
        await transaction.insert(schema.jobEvents).values({ jobId, timestamp, level: "warn", message: "Queued job terminated", data: "{}" });
        return true;
      }
      if (job.status === "running") {
        const requested = await first(
          transaction
            .update(schema.jobs)
            .set({ cancelRequestedAt: timestamp })
            .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.status, "running")))
            .returning({ id: schema.jobs.id })
        );
        if (!requested) return false;
        await transaction.insert(schema.jobEvents).values({ jobId, timestamp, level: "warn", message: "Termination requested", data: "{}" });
        return true;
      }
      return false;
    });
  }

  async cancel(jobId: number): Promise<boolean> {
    return this.terminate(jobId);
  }

  async startScan(options: ScanOptions = defaultScanOptions): Promise<number> {
    const normalizedOptions = await normalizeScanOptions(this.db, options);
    return this.enqueuePreparedJob("scan", async (transaction) => {
      if (isSectionScopedSymlinkScan(normalizedOptions)) {
        await assertNoActiveSymlinkScanForSections(transaction, normalizedOptions.symlinkSections ?? []);
      }
      await assertNoActiveStorageScanForClaims(transaction, storageScanResourceClaims(normalizedOptions, "exclusive"));
      return prepareScanJob(transaction, normalizedOptions);
    });
  }

  async startScanJobs(options: ScanOptions, scheduling: SymlinkScanSchedulingMode): Promise<number[]> {
    const requestedOptions = await normalizeScanOptions(this.db, options);
    const includeRemote =
      requestedOptions.scanSymlinks &&
      !requestedOptions.scanRemote &&
      !requestedOptions.titleScopes?.length &&
      normalizeAdvancedSettings(await getJsonSetting<unknown>(this.db, "advancedSettings", {})).scan.includeRemoteWithSymlinkScans &&
      !(await this.storageScanActive([{ resourceType: "inventory_scope", resourceKey: JSON.stringify(["remote", "*"]), access: "exclusive" }]));
    // The broken link count is only compared between scans of the whole library, so its confirmation needs one job.
    // Storage confirmed as emptied is settled together with the links into it.
    const perFolder = scheduling === "per_folder" && requestedOptions.confirmBrokenLinks === undefined && !requestedOptions.confirmEmptyStorage;
    if (includeRemote && !perFolder) {
      // A separate remote job keeps a symlink scan from becoming one exclusive combined scan.
      const jobIds = [await this.startScan(requestedOptions)];
      try {
        jobIds.push(await this.startScan({ scanSymlinks: false, scanLocal: false, scanRemote: true, symlinkSections: [], localSections: [] }));
      } catch (error) {
        if (!(error instanceof ScanAdmissionConflictError)) throw error;
      }
      return jobIds;
    }
    const normalizedOptions = includeRemote ? { ...requestedOptions, scanRemote: true } : requestedOptions;
    if (!perFolder || normalizedOptions.titleScopes?.length) return [await this.startScan(normalizedOptions)];

    const selectedSymlinkSections = normalizedOptions.scanSymlinks ? normalizedOptions.symlinkSections ?? [] : [];
    const selectedLocalSections = normalizedOptions.scanLocal ? normalizedOptions.localSections ?? [] : [];
    const orderedSections = [...new Set([...selectedSymlinkSections, ...selectedLocalSections])];
    const remoteJob: ScanOptions = { scanSymlinks: false, scanLocal: false, scanRemote: true, symlinkSections: [], localSections: [] };
    const splitJobs: ScanOptions[] = requestedOptions.scanRemote ? [remoteJob] : [];
    for (const section of orderedSections) {
      if (selectedSymlinkSections.includes(section)) {
        const seen = normalizedOptions.confirmFewerLinks?.[section];
        splitJobs.push({ scanSymlinks: true, scanLocal: false, scanRemote: false, symlinkSections: [section], localSections: [], ...(seen === undefined ? {} : { confirmFewerLinks: { [section]: seen } }) });
      }
      if (selectedLocalSections.includes(section)) {
        splitJobs.push({ scanSymlinks: false, scanLocal: true, scanRemote: false, symlinkSections: [], localSections: [section] });
      }
    }
    // The automatically added remote scan goes last so the first job id stays the requested scan.
    if (includeRemote) splitJobs.push(remoteJob);
    if (splitJobs.length <= 1) return [await this.startScan(normalizedOptions)];

    return this.enqueuePreparedJobs("scan", async (transaction) => {
      await assertNoActiveSymlinkScanForSections(transaction, selectedSymlinkSections);
      await assertNoActiveStorageScanForClaims(transaction, storageScanResourceClaims(normalizedOptions, "exclusive"));
      const prepared: PreparedJob[] = [];
      for (const scanOptions of splitJobs) prepared.push(await prepareScanJob(transaction, scanOptions));
      return prepared;
    });
  }

  private async storageScanActive(claims: ResourceClaim[]): Promise<boolean> {
    try {
      await assertNoActiveStorageScanForClaims(this.db, claims);
      return false;
    } catch (error) {
      if (error instanceof ScanAdmissionConflictError) return true;
      throw error;
    }
  }

  async startAudit(input: AuditMode | AuditOptions, requestedBy: number | null = null): Promise<number> {
    const normalizedOptions = await normalizeAuditOptions(this.db, input);
    const advancedSettings = normalizeAdvancedSettings(await getJsonSetting<unknown>(this.db, "advancedSettings", {}));
    // Every new job stores its byte compare choice; the setting only supplies the default for this run.
    const auditOptions: AuditOptions = {
      ...normalizedOptions,
      byteCompare: normalizedOptions.byteCompare ?? advancedSettings.audit.byteCompareWhenSourceKnown
    };
    const scoped = hasScopedAuditOptions(auditOptions);
    const optionsWithDefaults: AuditOptions = { ...auditOptions, scopeKey: scoped ? auditScopeKey(auditOptions) : "library", ...(requestedBy === null ? {} : { requestedBy }) };
    if (!scoped) {
      return this.enqueuePreparedJob("audit", async (transaction) => {
        await assertAuditMayQueue(transaction, optionsWithDefaults);
        return { progress: { options: optionsWithDefaults }, options: optionsWithDefaults, exclusive: true, claims: [] };
      });
    }
    if (optionsWithDefaults.storageFileIds) {
      const storageFileIds = optionsWithDefaults.storageFileIds;
      return this.enqueuePreparedJob("audit", async (transaction) => {
        await assertAuditMayQueue(transaction, optionsWithDefaults);
        const files = await currentStorageFilesById(transaction, storageFileIds);
        if (files.length === 0) throw new AdmissionError("None of the selected files are in the current inventory");
        const paths = await getJsonSetting<PathsSettings>(transaction, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
        if (!paths.symlinkDir || !paths.localDir || !paths.remoteDir) throw new Error("Path settings are incomplete");
        const frozenOptions: AuditOptions = { ...optionsWithDefaults, storageFileIds: files.map((file) => file.id) };
        const claims: ResourceClaim[] = [];
        for (const rootType of ["local", "remote"] as const) {
          const rootFiles = files.filter((file) => file.rootType === rootType);
          if (rootFiles.length === 0) continue;
          claims.push(...inventoryScopeResourceClaims(rootType, rootFiles.map((file) => file.section), "shared"));
          const root = rootType === "local" ? paths.localDir : paths.remoteDir;
          for (const file of rootFiles) claims.push(...(await managedPathResourceClaims(root, file.filePath, "Audit file claim", "shared")));
        }
        return { progress: { options: frozenOptions }, options: frozenOptions, exclusive: false, claims: normalizeResourceClaims(claims) };
      });
    }
    return this.enqueuePreparedJob("audit", async (transaction) => {
      // Before the library is read, so a refused request costs little.
      await assertAuditMayQueue(transaction, optionsWithDefaults);
      const auditLinks = filterAuditLinks(await listMediaLinks(transaction, undefined, "current"), optionsWithDefaults);
      const paths = await getJsonSetting<PathsSettings>(transaction, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
      if (!paths.symlinkDir || !paths.localDir || !paths.remoteDir) throw new Error("Path settings are incomplete");
      const frozenOptions = { ...optionsWithDefaults, linkIds: auditLinks.map((link) => link.id) };
      return {
        progress: { options: frozenOptions },
        options: frozenOptions,
        selection: auditLinks,
        selectionFrozen: true,
        exclusive: false,
        claims: await auditResourceClaims(auditLinks, paths)
      };
    });
  }

  /** File count, size and rough time for an audit before it starts, and why it would be refused. */
  async estimateAudit(input: AuditOptions): Promise<AuditEstimate> {
    const normalized = await normalizeAuditOptions(this.db, input, { refuse: false });
    const advancedSettings = normalizeAdvancedSettings(await getJsonSetting<unknown>(this.db, "advancedSettings", {}));
    const byteCompare = normalized.byteCompare ?? advancedSettings.audit.byteCompareWhenSourceKnown;
    const local = { files: 0, bytes: 0 };
    const remote = { files: 0, bytes: 0 };
    const withKnownSource = { files: 0, bytes: 0 };
    const sources = new Set((await this.db.select({ destinationPath: schema.copySources.destinationPath }).from(schema.copySources)).map((row) => row.destinationPath));
    const count = (rootType: StorageRootType, targetPath: string, sizeBytes: number) => {
      const bucket = rootType === "local" ? local : remote;
      bucket.files += 1;
      bucket.bytes += sizeBytes;
      if (sources.has(targetPath)) {
        withKnownSource.files += 1;
        withKnownSource.bytes += sizeBytes;
      }
    };
    if (normalized.storageFileIds) {
      for (const file of await currentStorageFilesById(this.db, normalized.storageFileIds)) count(file.rootType, file.filePath, file.sizeBytes);
    } else {
      const links = filterAuditLinks(await listMediaLinks(this.db, undefined, "current"), normalized);
      const sizes = await storageFileSizes(this.db, links.flatMap((link) => (link.resolvedStorageFileId == null ? [] : [link.resolvedStorageFileId])));
      for (const link of links) {
        if (link.kind !== "local" && link.kind !== "remote") continue;
        count(link.kind, link.targetPath, (link.resolvedStorageFileId == null ? undefined : sizes.get(link.resolvedStorageFileId)) ?? link.sizeBytes ?? 0);
      }
    }
    return {
      mode: normalized.mode,
      scoped: hasScopedAuditOptions(normalized),
      local,
      remote,
      withKnownSource,
      byteCompare,
      estimatedSeconds: estimateAuditSeconds({ mode: normalized.mode, localBytes: local.bytes, remoteBytes: remote.bytes, sourceBytes: byteCompare ? withKnownSource.bytes : 0 }),
      refusal: auditRefusal(normalized)
    };
  }

  /**
   * Queues the nightly rolling audit: local files only, fast mode, no byte compare, until windowEnd. It shares the
   * local inventory scopes, so it waits behind a local storage scan and an exclusive job never runs beside it.
   */
  async startRollingAudit(window: { windowStart: string; windowEnd: string }): Promise<number> {
    const sections = (await getSectionSettings(this.db)).sections;
    const options: AuditOptions = { mode: "fast", targets: ["local"], byteCompare: false, rolling: window };
    return this.enqueuePreparedJob("audit", async () => ({
      progress: { options, rolling: true },
      options,
      exclusive: false,
      claims: inventoryScopeResourceClaims("local", sections, "shared"),
      queueBehindClaimConflicts: true
    }));
  }

  /**
   * `keepRemoteSource` holds back the remote-delete setting for a copy started by someone who may not delete.
   * `requireAllLinks` refuses the job if any requested link can no longer be copied, rather than queuing what is left, which may be nothing.
   */
  async startCopy(input: CopyOptions, admission: { keepRemoteSource?: boolean; requireAllLinks?: boolean } = {}): Promise<number> {
    const normalizedOptions = await normalizeCopyOptions(this.db, input);
    const links = await listMediaLinks(this.db, undefined, "current");
    const orderedSelectedLinks = orderedCopySelection(links, normalizedOptions);
    if (admission.requireAllLinks && orderedSelectedLinks.length !== normalizedOptions.linkIds?.length) {
      throw new AdmissionError("Copy selection changed while the job was being prepared. Review the current inventory and queue it again.");
    }
    const claimedLinks = normalizedOptions.linkIds === undefined ? orderedSelectedLinks : filterCopySelectedLinks(links, normalizedOptions);
    const optionsWithResolvedLinks = { ...normalizedOptions, linkIds: orderedSelectedLinks.map((link) => link.id) };
    const advancedSettings = normalizeAdvancedSettings(await getJsonSetting<unknown>(this.db, "advancedSettings", {}));
    const storedOptions: StoredCopyOptions = {
      ...optionsWithResolvedLinks,
      behavior: advancedSettings.copy,
      ...(normalizedOptions.direction === "to_local" && advancedSettings.cleanup.deleteRemoteSourceAfterCopy && !admission.keepRemoteSource ? { deleteRemoteSource: true } : {})
    };
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.localDir || !paths.remoteDir) throw new AdmissionError("Path settings are incomplete");
    const replacementClaims = await copyReplacementResourceClaims(this.db, orderedSelectedLinks, paths, optionsWithResolvedLinks);
    const expectedSelection = copyAdmissionSelectionFingerprint(orderedSelectedLinks);
    const expectedClaimedSelection = copyAdmissionSelectionFingerprint(claimedLinks);
    return this.enqueuePreparedJob("copy", async (transaction) => {
      const currentLinks = await listMediaLinks(transaction, undefined, "current");
      const currentSelection = orderedCopySelection(currentLinks, normalizedOptions);
      const currentClaimedSelection = normalizedOptions.linkIds === undefined ? currentSelection : filterCopySelectedLinks(currentLinks, normalizedOptions);
      const currentPaths = await getJsonSetting<PathsSettings>(transaction, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
      if (
        copyAdmissionSelectionFingerprint(currentSelection) !== expectedSelection ||
        copyAdmissionSelectionFingerprint(currentClaimedSelection) !== expectedClaimedSelection ||
        currentPaths.symlinkDir !== paths.symlinkDir ||
        currentPaths.localDir !== paths.localDir ||
        currentPaths.remoteDir !== paths.remoteDir
      ) {
        throw new AdmissionError("Copy selection changed while the job was being prepared. Review the current inventory and queue it again.");
      }
      return {
        progress: { options: storedOptions },
        options: storedOptions,
        selection: orderedSelectedLinks,
        selectionFrozen: true,
        exclusive: false,
        claims: [...(await copyResourceClaims(orderedSelectedLinks, claimedLinks, paths, normalizedOptions)), ...replacementClaims]
      };
    });
  }

  async startWatchSync(options: WatchSyncJobOptions): Promise<number> {
    return this.enqueuePreparedJob("watch_sync", async () => ({
      progress: { options, current: 0, total: options.pairIds.length, stage: "queued", message: "Waiting to sync watch state" },
      options,
      exclusive: false,
      claims: []
    }));
  }

  /**
   * Queues a read-only comparison of Radarr's and Sonarr's file records with the library. One at a time; a request while one
   * is queued or running returns that job.
   */
  async startArrDiskCheck(trigger: "manual" | "after_scan"): Promise<number> {
    const [active] = await this.db.select({ id: schema.jobs.id }).from(schema.jobs).where(and(eq(schema.jobs.type, "arr_disk_check"), inArray(schema.jobs.status, ["queued", "running"]))).limit(1);
    if (active) return active.id;
    return this.enqueuePreparedJob("arr_disk_check", async () => ({
      progress: { options: { trigger }, stage: "queued", message: "Waiting to check Radarr and Sonarr against the library" },
      options: { trigger },
      exclusive: false,
      claims: []
    }));
  }

  /** Ends access for people who joined through an invite once their time runs out. One at a time. */
  async startInviteExpiry(): Promise<number> {
    const [active] = await this.db.select({ id: schema.jobs.id }).from(schema.jobs).where(and(eq(schema.jobs.type, "invite_expiry"), inArray(schema.jobs.status, ["queued", "running"]))).limit(1);
    if (active) return active.id;
    return this.enqueuePreparedJob("invite_expiry", async () => ({
      progress: { stage: "queued", message: "Waiting to end expired invite access" },
      options: {},
      exclusive: false,
      claims: []
    }));
  }

  async startBackup(trigger: BackupTrigger): Promise<number> {
    return this.enqueuePreparedJob("backup", async (transaction) => {
      const active = await first(
        transaction.select({ id: schema.jobs.id }).from(schema.jobs).where(and(eq(schema.jobs.type, "backup"), inArray(schema.jobs.status, ["queued", "running"]))).limit(1)
      );
      if (active) throw new ConflictError(`A database backup is already running as job #${active.id}.`);
      return {
        progress: { options: { trigger }, stage: "queued", message: "Waiting to back up the database" },
        options: { trigger },
        exclusive: false,
        claims: [{ resourceType: "database_backup", resourceKey: "database", access: "exclusive" }]
      };
    });
  }

  async copyFailures(jobId: number): Promise<CopyFailureList> {
    return (await resolveCopyFailures(this.db, jobId)).list;
  }

  /** Null for a job that is not a copy. */
  async copyRetryPlan(jobId: number): Promise<CopyRetryPlan | null> {
    return (await planCopyRetry(this.db, jobId))?.plan ?? null;
  }

  /**
   * Queues a new copy of a finished job's failed items, leaving that job as it is. Anything that removes files
   * has to be asked for: `replaceExisting` and `deleteRemoteSources` both default to off, and each only repeats
   * what the original job was already doing. `authorize` sees the plan before anything is queued.
   */
  async retryFailedCopies(
    jobId: number,
    choices: { replaceExisting?: boolean; deleteRemoteSources?: boolean },
    authorize: (planning: CopyRetryPlanning) => void
  ): Promise<CopyRetryResult | null> {
    const planning = await planCopyRetry(this.db, jobId);
    if (!planning) return null;
    authorize(planning);
    const { plan, linkIds, original } = planning;
    if (plan.retryCount === 0) throw new ConflictError(plan.summary, { code: "nothing_to_retry" });
    if (choices.replaceExisting && !plan.replaceOffered) throw new AdmissionError("This job did not replace existing files, so its retry cannot either.");
    if (choices.deleteRemoteSources && !plan.deleteRemoteSourceOffered) throw new AdmissionError("Remote sources can only be deleted when the original job did and the setting is still on.");
    const localConflictStrategy = original.localConflictStrategy === "replace" && !choices.replaceExisting ? "keep_both" : original.localConflictStrategy;
    let retryJobId: number;
    try {
      retryJobId = await this.startCopy(
        { ...original, linkIds, ...(localConflictStrategy ? { localConflictStrategy } : {}) },
        { keepRemoteSource: !choices.deleteRemoteSources, requireAllLinks: true }
      );
    } catch (error) {
      // Lost a race with another press: its job now holds these items, which says more than the claim conflict does.
      const replanned = error instanceof AdmissionError ? await planCopyRetry(this.db, jobId) : null;
      if (replanned?.plan.retryCount === 0) throw new ConflictError(replanned.plan.summary, { code: "nothing_to_retry" });
      throw error;
    }
    return {
      jobId: retryJobId,
      linkIds,
      plan,
      direction: original.direction,
      ...(localConflictStrategy ? { localConflictStrategy } : {}),
      deleteRemoteSources: choices.deleteRemoteSources === true
    };
  }

  async startOrphanPurge(rootType: StorageRootType, storageFileIds: number[], mode: OrphanPurgeMode, folderIds: number[] = [], reRequest = false, includeRecent = false): Promise<number> {
    const requested = [...new Set(storageFileIds)];
    const requestedFolders = [...new Set(folderIds)];
    if (requested.length + requestedFolders.length === 0 || [...requested, ...requestedFolders].some((id) => !Number.isInteger(id) || id < 1)) {
      throw new AdmissionError("Choose at least one orphan file or folder to purge");
    }
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    const root = rootPathFor(paths, rootType);
    if (!root) throw new AdmissionError("Storage path settings are incomplete");
    return this.enqueuePreparedJob("orphan_purge", async (transaction) => {
      const staleness = await symlinkInventoryStaleness(transaction);
      if (staleness.warning) throw new AdmissionError(staleness.warning);
      // The job follows every link again before it deletes anything, so this may leave the rest of a very long list to it.
      const extra = await extraSymlinksForPurge(transaction, paths, { limit: maxLinksFollowedAtOnce });
      const { eligible, rejected } = requested.length > 0 ? await purgeableOrphans(transaction, rootType, requested, undefined, extra, includeRecent) : { eligible: [], rejected: [] };
      const folders = await purgeableLeftoverFolders(transaction, rootType, requestedFolders, undefined, extra, includeRecent);
      const allRejected = [...rejected, ...folders.rejected];
      if (allRejected.length > 0) {
        throw new AdmissionError(`Some selections cannot be purged: ${allRejected.slice(0, 5).join("; ")}${allRejected.length > 5 ? ` and ${allRejected.length - 5} more` : ""}. Refresh the orphan list and try again.`);
      }
      const folderSections = folders.eligible.map((folder) => folder.relativePath.split("/")[0] ?? "");
      const claims: ResourceClaim[] = inventoryScopeResourceClaims(rootType, [...eligible.map((row) => row.section), ...folderSections], "shared");
      const targetPaths = [...eligible.map((row) => row.file_path), ...folders.eligible.map((folder) => folder.dirPath)];
      for (let offset = 0; offset < targetPaths.length; offset += 16) {
        const batch = targetPaths.slice(offset, offset + 16);
        const pathClaims = await Promise.all(batch.map((targetPath) => managedPathResourceClaims(root, targetPath, "Orphan purge claim", "exclusive", true)));
        claims.push(...pathClaims.flat());
      }
      const total = eligible.length + folders.eligible.length;
      const options = { rootType, mode, total, reRequest, ...(includeRecent ? { includeRecent: true } : {}) };
      return {
        progress: { options, current: 0, total, held: 0, deleted: 0, alreadyMissing: 0, failed: 0, stage: "queued", message: "Waiting to purge orphan files" },
        options,
        exclusive: false,
        claims: normalizeResourceClaims(claims),
        orphanPurgeOperations: [
          ...eligible.map((row) => ({
            storageFileId: row.id,
            targetKind: "file" as const,
            rootType,
            filePath: row.file_path,
            sizeBytes: Number(row.size_bytes),
            mtimeMs: Number(row.mtime_ms),
            mode
          })),
          ...folders.eligible.map((folder) => ({
            storageFileId: folder.id,
            targetKind: "folder" as const,
            rootType,
            filePath: folder.dirPath,
            sizeBytes: Number(folder.totalBytes),
            mtimeMs: Number(folder.newestMtimeMs),
            mode
          }))
        ]
      };
    });
  }

  // Damaged files can still be linked, so this runs as an orphan purge job whose operations also remove the file's symlinks.
  async startDamagedFilePurge(storageFileIds: number[], mode: OrphanPurgeMode, reRequest = false, rescan = false): Promise<number> {
    const requested = [...new Set(storageFileIds)];
    if (requested.length === 0 || requested.some((id) => !Number.isInteger(id) || id < 1)) throw new AdmissionError("Choose at least one damaged file to delete");
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.localDir || !paths.symlinkDir) throw new AdmissionError("Storage path settings are incomplete");
    return this.enqueuePreparedJob("orphan_purge", async (transaction) => {
      const staleness = await symlinkInventoryStaleness(transaction);
      if (staleness.warning) throw new AdmissionError(staleness.warning);
      const { eligible, rejected } = await purgeableDamagedFiles(transaction, requested);
      if (rejected.length > 0) {
        throw new AdmissionError(`Some selections cannot be deleted: ${rejected.slice(0, 5).join("; ")}${rejected.length > 5 ? ` and ${rejected.length - 5} more` : ""}. Refresh the list and try again.`);
      }
      const links: Array<Pick<MediaLinkRow, "id" | "section" | "itemName" | "linkPath">> = [];
      for (let offset = 0; offset < eligible.length; offset += 1000) {
        const batch = eligible.slice(offset, offset + 1000);
        links.push(...await transaction
          .select({ id: schema.mediaLinks.id, section: schema.mediaLinks.section, itemName: schema.mediaLinks.itemName, linkPath: schema.mediaLinks.linkPath })
          .from(schema.mediaLinks)
          .where(and(isNull(schema.mediaLinks.missingSince), or(inArray(schema.mediaLinks.resolvedStorageFileId, batch.map((row) => row.id)), inArray(schema.mediaLinks.targetPath, batch.map((row) => row.file_path))))));
      }
      // Files that failed their header check can be on remote storage too; each file is claimed under its own root.
      const remoteRows = eligible.filter((row) => row.root_type === "remote");
      if (remoteRows.length > 0 && !paths.remoteDir) throw new AdmissionError("Storage path settings are incomplete");
      const claims: ResourceClaim[] = [
        ...inventoryScopeResourceClaims("local", eligible.filter((row) => row.root_type === "local").map((row) => row.section), "shared"),
        ...(remoteRows.length > 0 ? inventoryScopeResourceClaims("remote", [], "shared") : []),
        ...sectionResourceClaims(links.map((link) => link.section), "shared")
      ];
      for (let offset = 0; offset < eligible.length; offset += 16) {
        const pathClaims = await Promise.all(eligible.slice(offset, offset + 16).map((row) => managedPathResourceClaims(row.root_type === "remote" ? paths.remoteDir : paths.localDir, row.file_path, "Damaged file claim", "exclusive", true)));
        claims.push(...pathClaims.flat());
      }
      for (let offset = 0; offset < links.length; offset += 16) {
        const pathClaims = await Promise.all(links.slice(offset, offset + 16).map((link) => managedPathResourceClaims(paths.symlinkDir, link.linkPath, "Damaged file symlink claim", "exclusive", true)));
        claims.push(...pathClaims.flat());
      }
      for (const link of links) {
        claims.push({ resourceType: "media", resourceKey: String(link.id), access: "exclusive" }, { resourceType: "title", resourceKey: JSON.stringify([link.section, link.itemName]), access: "shared" });
      }
      const total = eligible.length;
      const options = { rootType: remoteRows.length === eligible.length ? ("remote" as const) : ("local" as const), mode, total, reRequest, ...(rescan ? { rescan: true } : {}), source: "damaged" };
      return {
        progress: { options, current: 0, total, held: 0, deleted: 0, alreadyMissing: 0, failed: 0, stage: "queued", message: "Waiting to delete damaged files" },
        options,
        exclusive: false,
        claims: normalizeResourceClaims(claims),
        orphanPurgeOperations: eligible.map((row) => ({
          storageFileId: row.id,
          targetKind: "damaged_file" as const,
          rootType: row.root_type,
          filePath: row.file_path,
          sizeBytes: Number(row.size_bytes),
          mtimeMs: Number(row.mtime_ms),
          mode
        }))
      };
    });
  }

  async startSymlinkCleanup(sourceJobId: number, linkIds: number[], rescan = false): Promise<number> {
    const requestedLinkIds = [...new Set(linkIds)];
    if (requestedLinkIds.length === 0 || requestedLinkIds.some((id) => !Number.isInteger(id) || id < 1)) {
      throw new ConflictError("Choose at least one identifiable failed symlink to remove");
    }
    return this.enqueuePreparedJob("symlink_cleanup", async (transaction) => {
      const resolved = await resolveCopyFailures(transaction, sourceJobId);
      const failuresByLinkId = new Map(
        resolved.failures
          .filter((failure) => failure.item.mediaLinkId != null)
          .map((failure) => [failure.item.mediaLinkId!, failure])
      );
      const selectedFailures = requestedLinkIds.map((linkId) => failuresByLinkId.get(linkId));
      const invalid = selectedFailures
        .map((failure, index) => ({ failure, linkId: requestedLinkIds[index]! }))
        .filter(({ failure }) => !failure || failure.item.symlinkStatus !== "eligible");
      if (invalid.length > 0) {
        const details = invalid
          .map(({ failure, linkId }) => `media #${linkId}: ${failure?.item.symlinkStatusDetail ?? "not identified as a failed item"}`)
          .join("; ");
        throw new ConflictError(`Failed symlink selection is no longer eligible. ${details}`);
      }
      const eligibleFailures = selectedFailures.filter(
        (failure): failure is NonNullable<typeof failure> =>
          Boolean(failure?.link && failure.linkPath && failure.expectedTargetPath && failure.item.mediaLinkId)
      );
      if (eligibleFailures.length !== requestedLinkIds.length) {
        throw new ConflictError("Failed symlink selection could not be resolved to current managed links");
      }
      const links = eligibleFailures.map((failure) => failure.link!);
      const paths = await getJsonSetting<PathsSettings>(transaction, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
      if (!paths.symlinkDir) throw new Error("Symlink path setting is incomplete");
      const options: SymlinkCleanupOptions = { sourceJobId, linkIds: requestedLinkIds, ...(rescan ? { rescan: true } : {}) };
      return {
        progress: {
          options,
          current: 0,
          total: requestedLinkIds.length,
          removed: 0,
          alreadyMissing: 0,
          failed: 0,
          stage: "queued",
          message: "Waiting to remove failed-copy symlinks"
        },
        options,
        selection: links,
        selectionFrozen: true,
        exclusive: false,
        claims: await symlinkCleanupResourceClaims(links, paths),
        symlinkCleanupOperations: eligibleFailures.map((failure) => ({
          sourceJobId,
          mediaLinkId: failure.item.mediaLinkId!,
          linkPath: failure.linkPath!,
          expectedTargetPath: failure.expectedTargetPath!
        }))
      };
    });
  }

  /**
   * Queues removal of broken library symlinks chosen on the broken link review. Refused while a storage mount looks down or
   * the broken count jumped (see brokenLinkSafety). Each link is checked again on disk right before it is removed.
   */
  async startBrokenLinkCleanup(linkIds: number[], choices: { rescan?: boolean; search?: boolean } = {}): Promise<number> {
    const requestedLinkIds = [...new Set(linkIds)];
    if (requestedLinkIds.length === 0 || requestedLinkIds.some((id) => !Number.isInteger(id) || id < 1)) {
      throw new ConflictError("Choose at least one broken link to delete");
    }
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.symlinkDir) throw new Error("Symlink path setting is incomplete");
    // Filesystem checks stay outside the queueing transaction; the worker checks the mount again before each removal.
    const preview = await brokenLinkRows(this.db, requestedLinkIds);
    const safety = await brokenLinkSafety(this.db, paths, preview.map((row) => brokenLinkTargetRoot(paths, row.targetPath)));
    if (safety.blocked) throw new ConflictError(`Broken links can't be deleted right now. ${safety.warnings.join(" ")}`);
    for (const row of preview) {
      const problem = await outsideTargetProblem(paths, row.targetPath);
      if (problem) throw new ConflictError(`${row.itemName}: ${problem} Nothing was deleted.`);
    }
    return this.enqueuePreparedJob("symlink_cleanup", async (transaction) => {
      const rows = await brokenLinkRows(transaction, requestedLinkIds);
      if (rows.length !== requestedLinkIds.length) {
        const gone = requestedLinkIds.length - rows.length;
        throw new ConflictError(`${gone} of the selected links ${gone === 1 ? "is" : "are"} no longer broken in the inventory. Reload the list and choose again.`);
      }
      const links = rows.map((row) => currentLinkRow(row)!);
      const options: SymlinkCleanupOptions = {
        sourceJobId: null,
        linkIds: requestedLinkIds,
        brokenLinks: true,
        ...(choices.rescan ? { rescan: true } : {}),
        ...(choices.search ? { search: true } : {})
      };
      return {
        progress: {
          options,
          current: 0,
          total: requestedLinkIds.length,
          removed: 0,
          alreadyMissing: 0,
          skipped: 0,
          failed: 0,
          stage: "queued",
          message: "Waiting to delete broken links"
        },
        options,
        selection: links,
        selectionFrozen: true,
        exclusive: false,
        claims: await symlinkCleanupResourceClaims(links, paths),
        symlinkCleanupOperations: rows.map((row) => ({
          sourceJobId: null,
          reason: "broken_link" as const,
          mediaLinkId: row.id,
          linkPath: row.linkPath,
          expectedTargetPath: row.targetPath
        }))
      };
    });
  }

  async previewCopyConflicts(input: CopyOptions): Promise<CopyConflictPreview> {
    if (await isPathConfigurationBlocked(this.db)) {
      throw new Error("Managed storage paths changed. Resolve the required path migration before previewing copy work.");
    }
    const normalizedOptions = await normalizeCopyOptions(this.db, input);
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.localDir || !paths.remoteDir) throw new Error("Path settings are incomplete");
    return previewCopyConflicts(this.db, paths, normalizedOptions);
  }

  async startPathMigration(migrationId: number): Promise<number> {
    const jobId = await this.db.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(${schedulerLockKey})`);
      const readyMigration = await first(transaction.select().from(schema.pathMigrations).where(eq(schema.pathMigrations.id, migrationId)).for("update").limit(1));
      if (!readyMigration || readyMigration.status !== "planned") throw new ConflictError("Analyze the path change before starting migration");
      const blocked = await first(
        transaction
          .select({ value: count() })
          .from(schema.pathMigrationItems)
          .where(and(eq(schema.pathMigrationItems.migrationId, migrationId), eq(schema.pathMigrationItems.validationStatus, "blocked")))
      );
      if (Number(blocked?.value ?? 0) > 0) throw new ConflictError("Resolve every blocked symlink before starting migration");
      const timestamp = nowIso();
      const row = await first(
        transaction
          .insert(schema.jobs)
          .values({
            type: "path_migration",
            status: "queued",
            createdAt: timestamp,
            startedAt: null,
            finishedAt: null,
            lockedBy: null,
            lockedAt: null,
            heartbeatAt: null,
            leaseVersion: 0,
            exclusive: true,
            cancelRequestedAt: null,
            progress: JSON.stringify({ migrationId, stage: "queued", current: 0, total: 0, message: "Path migration queued" })
          })
          .returning({ id: schema.jobs.id })
      );
      if (!row) throw new Error("Path migration job was not queued");
      const migration = await first(
        transaction
          .update(schema.pathMigrations)
          .set({ status: "queued", jobId: row.id, errorMessage: null, finishedAt: null })
          .where(and(eq(schema.pathMigrations.id, migrationId), eq(schema.pathMigrations.status, "planned")))
          .returning({ id: schema.pathMigrations.id })
      );
      if (!migration) throw new ConflictError("Path migration is no longer ready to start");
      await transaction.insert(schema.jobEvents).values({ jobId: row.id, timestamp, level: "info", message: "Job queued", data: JSON.stringify({ type: "path_migration", migrationId }) });
      return row.id;
    });
    return jobId;
  }
}

export class JobWorker {
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reclaimStaleAfterMs: number;
  private readonly reclaimOwnInterruptedAfterMs: number;
  private readonly dispatchConcurrency: number;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly copyRunner: CopyCommandRunner;
  private readonly auditRunner: AuditCommandRunner;
  private readonly now: () => number;
  private readonly concurrency: JobConcurrencySettings;
  private readonly copyTransferLimiter: CopyTransferLimiter;
  private readonly mediaExpectations: JobWorkerOptions["mediaExpectations"];
  private readonly copiedTitles: JobWorkerOptions["copiedTitles"];
  private readonly backupRuntime: JobWorkerOptions["backup"];
  private readonly purgeRecheckWait: NonNullable<JobWorkerOptions["purgeRecheckWait"]>;
  private readonly purgeSettleWait: NonNullable<JobWorkerOptions["purgeSettleWait"]>;
  private readonly copyReadRetryWait: NonNullable<JobWorkerOptions["copyReadRetryWait"]>;
  private readonly stackHold: JobWorkerOptions["stackHold"];
  private readonly activeAbortControllers = new Map<number, AbortController>();
  private readonly activeRuns = new Set<Promise<void>>();
  private sourceDeletesSettledAt: number | null = null;
  private settlingSourceDeletes: Promise<void> | null = null;
  private settleAbort = new AbortController();
  private activeBackupRuns = 0;
  private stopRequested = false;
  private loopRunning = false;
  private sleepTimer: NodeJS.Timeout | null = null;
  private resolveSleep: (() => void) | null = null;

  constructor(private readonly db: Db, options: JobWorkerOptions = {}) {
    this.workerId = options.workerId ?? `worker-${process.pid}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
    this.reclaimStaleAfterMs = options.reclaimStaleAfterMs ?? 15 * 60_000;
    this.reclaimOwnInterruptedAfterMs = options.reclaimOwnInterruptedAfterMs ?? Math.max(30_000, this.heartbeatIntervalMs * 2);
    this.dispatchConcurrency = options.dispatchConcurrency ?? 1;
    if (!Number.isSafeInteger(this.dispatchConcurrency) || this.dispatchConcurrency < 1) throw new Error("Worker dispatch concurrency must be a positive safe integer");
    this.logger = options.logger ?? console;
    this.copyRunner = options.copyRunner ?? defaultCopyRunner;
    this.auditRunner = options.auditRunner ?? defaultAuditRunner;
    this.now = options.now ?? Date.now;
    this.concurrency = options.concurrency ?? defaultJobConcurrency;
    this.copyTransferLimiter = options.copyTransferLimiter ?? new CopyTransferLimiter(this.concurrency.maxActiveCopyFiles);
    this.mediaExpectations = options.mediaExpectations;
    this.copiedTitles = options.copiedTitles;
    this.backupRuntime = options.backup;
    this.purgeRecheckWait = options.purgeRecheckWait ?? waitUnlessAborted;
    this.purgeSettleWait = options.purgeSettleWait ?? waitUnlessAborted;
    this.copyReadRetryWait = options.copyReadRetryWait ?? waitUnlessAborted;
    this.stackHold = options.stackHold;
  }

  /** The reason file work waits for a stack, or null. A failing check holds, the safe reading. */
  private async stackHoldReason(options?: { fresh?: boolean }): Promise<string | null> {
    if (!this.stackHold) return null;
    try {
      return await this.stackHold(options);
    } catch (error: unknown) {
      this.logger.warn(`SRTL worker ${this.workerId} could not check whether its storage stacks are up: ${errorMessage(error)}`);
      return "SRTL could not check whether its storage stacks are up";
    }
  }

  async start(): Promise<void> {
    if (this.loopRunning) return;
    this.loopRunning = true;
    this.stopRequested = false;
    this.settleAbort = new AbortController();
    this.logger.info(
      `SRTL worker ${this.workerId} started with limits: jobs=${this.concurrency.maxRunningJobs}, scans=${this.concurrency.maxRunningScans}, audits=${this.concurrency.maxRunningAudits}, copies=${this.concurrency.maxRunningCopies}`
    );
    try {
      while (!this.stopRequested) {
        let claimedAny = false;
        while (!this.stopRequested && (this.hasFreeJobSlot() || this.activeBackupRuns === 0)) {
          await this.settleSourceDeletesIfDue();
          const freeJobSlot = this.hasFreeJobSlot();
          if (freeJobSlot && (await isPathConfigurationBlocked(this.db))) await this.requeueInterruptedJobsForPathMigration();
          const claimed = await this.claimNextJob(!freeJobSlot);
          if (this.stopRequested) {
            if (claimed) await this.requeueInterruptedJob(claimed.job);
            break;
          }
          if (!claimed) break;
          claimedAny = true;
          const isBackup = claimed.job.type === "backup";
          if (isBackup) this.activeBackupRuns += 1;
          const run = this.runClaimedJob(claimed.job)
            .catch((error: unknown) => {
              this.logger.error(`SRTL worker ${this.workerId} dispatcher failed job #${claimed.job.id}: ${errorMessage(error)}`);
            })
            .finally(() => {
              if (isBackup) this.activeBackupRuns -= 1;
              this.activeRuns.delete(run);
              this.wake();
            });
          this.activeRuns.add(run);
        }
        if (!this.stopRequested && (!claimedAny || !this.hasFreeJobSlot())) {
          await this.sleep(this.pollIntervalMs);
        }
      }
    } finally {
      this.stopRequested = true;
      this.settleAbort.abort();
      for (const abortController of this.activeAbortControllers.values()) {
        if (!abortController.signal.aborted) abortController.abort(new WorkerShutdownError());
      }
      await Promise.allSettled([...this.activeRuns, this.settlingSourceDeletes]);
      this.loopRunning = false;
      this.logger.info(`SRTL worker ${this.workerId} stopped`);
    }
  }

  // A backup runs beside the job slots: it neither takes one from normal jobs nor waits hours for one to free up.
  private hasFreeJobSlot(): boolean {
    return this.activeRuns.size - this.activeBackupRuns < this.dispatchConcurrency;
  }

  stop(): void {
    this.stopRequested = true;
    this.settleAbort.abort();
    for (const abortController of this.activeAbortControllers.values()) {
      if (!abortController.signal.aborted) abortController.abort(new WorkerShutdownError());
    }
    this.wake();
  }

  async runOnce(): Promise<boolean> {
    if (this.stopRequested) return false;
    if (await isPathConfigurationBlocked(this.db)) await this.requeueInterruptedJobsForPathMigration();
    if (this.stopRequested) return false;
    await this.settleSourceDeletesIfDue();
    const claimed = await this.claimNextJob();
    if (!claimed) return false;
    if (this.stopRequested) {
      await this.requeueInterruptedJob(claimed.job);
      return false;
    }
    await this.runClaimedJob(claimed.job);
    return true;
  }

  /** A look now and then at files whose delete was cut short by a job that will not run again. */
  private async settleSourceDeletesIfDue(): Promise<void> {
    if (this.settlingSourceDeletes || (this.sourceDeletesSettledAt !== null && Date.now() - this.sourceDeletesSettledAt < settleSourceDeletesMs)) return;
    const settling = this.settleInterruptedSourceDeletes().finally(() => {
      this.sourceDeletesSettledAt = Date.now();
      this.settlingSourceDeletes = null;
    });
    this.settlingSourceDeletes = settling;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([settling, new Promise<void>((resolve) => (timer = setTimeout(resolve, settleSourceDeletesWaitMs)))]);
    clearTimeout(timer);
  }

  private async settleInterruptedSourceDeletes(): Promise<void> {
    try {
      if ((await this.stackHoldReason()) !== null || (await isPathConfigurationBlocked(this.db))) return;
      await settleSourceDeletes(this.db, await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" }), { signal: this.settleAbort.signal });
    } catch (error: unknown) {
      this.logger.warn(`SRTL worker ${this.workerId} could not look for interrupted source deletes: ${errorMessage(error)}`);
    }
  }

  private wake(): void {
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
    this.resolveSleep?.();
    this.resolveSleep = null;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.resolveSleep = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        this.resolveSleep = null;
        resolve();
      }, ms);
    });
  }

  private isReclaimableWithHeartbeat(
    job: LeasedJob,
    ownerHeartbeat: typeof schema.workerHeartbeats.$inferSelect | undefined
  ): boolean {
    if (job.lockedBy === this.workerId) {
      if (this.activeAbortControllers.has(job.id)) return false;
      return isStaleRunningJob(job, this.reclaimOwnInterruptedAfterMs);
    }
    if (!ownerHeartbeat) return isStaleRunningJob(job, this.reclaimStaleAfterMs);
    if (ownerHeartbeat.status !== "running") return true;
    const ownerHeartbeatAt = Date.parse(ownerHeartbeat.heartbeatAt);
    const processHeartbeatStale =
      !Number.isFinite(ownerHeartbeatAt) || Date.now() - ownerHeartbeatAt >= this.reclaimOwnInterruptedAfterMs;
    return processHeartbeatStale && isStaleRunningJob(job, this.reclaimOwnInterruptedAfterMs);
  }

  private async claimNextJob(backupOnly = false): Promise<ClaimedJob | null> {
    // Asked before the transaction: it may wait on the stack helper, and the scheduler lock is held inside.
    const stackHeld = (await this.stackHoldReason()) !== null;
    return this.db.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(${schedulerLockKey})`);
      const pathConfigurationBlocked = await isPathConfigurationBlocked(transaction);
      const recoveryCopyJobIds = pathConfigurationBlocked
        ? new Set(
            (
              await transaction.execute<{ jobId: number }>(sql`
                select distinct jobs.id as "jobId"
                from jobs
                join copy_operations on copy_operations.job_id = jobs.id
                where jobs.type = 'copy'
                  and jobs.status in ('queued', 'running')
                  and copy_operations.stage not in ('rolled_back', 'failed')
              `)
            ).rows.map((row) => row.jobId)
          )
        : new Set<number>();
      const allowedWhilePathsBlocked = (job: Pick<JobRow, "id" | "type">): boolean =>
        job.type === "path_migration" || (job.type === "copy" && recoveryCopyJobIds.has(job.id));
      const initialRunningRows = await transaction.select().from(schema.jobs).where(eq(schema.jobs.status, "running")).orderBy(asc(schema.jobs.id));
      const initialRunningJobs = initialRunningRows.map(toJobRecord);
      const ownerIds = [...new Set(initialRunningJobs.map((job) => job.lockedBy).filter((ownerId): ownerId is string => Boolean(ownerId)))];
      const ownerHeartbeats = ownerIds.length > 0
        ? await transaction.select().from(schema.workerHeartbeats).where(inArray(schema.workerHeartbeats.workerId, ownerIds))
        : [];
      const ownerHeartbeatById = new Map(ownerHeartbeats.map((heartbeat) => [heartbeat.workerId, heartbeat]));
      const isReclaimable = (job: LeasedJob): boolean =>
        this.isReclaimableWithHeartbeat(job, job.lockedBy ? ownerHeartbeatById.get(job.lockedBy) : undefined);
      const eligibleRunning = pathConfigurationBlocked ? initialRunningJobs.filter(allowedWhilePathsBlocked) : initialRunningJobs;
      const staleCandidates = eligibleRunning.filter(isReclaimable);
      const fencedJobIds = new Set<number>();
      for (const staleCandidate of staleCandidates) {
        const lockedStaleRow = await first(
          transaction
            .select()
            .from(schema.jobs)
            .where(
              and(
                eq(schema.jobs.id, staleCandidate.id),
                eq(schema.jobs.status, "running"),
                eq(schema.jobs.leaseVersion, staleCandidate.leaseVersion)
              )
            )
            .for("update", { skipLocked: true })
            .limit(1)
        );
        if (!lockedStaleRow) continue;
        const stale = toJobRecord(lockedStaleRow);
        const lockedOwnerHeartbeat = stale.lockedBy && stale.lockedBy !== this.workerId
          ? await first(
              transaction
                .select()
                .from(schema.workerHeartbeats)
                .where(eq(schema.workerHeartbeats.workerId, stale.lockedBy))
                .for("update")
                .limit(1)
            )
          : undefined;
        if (!this.isReclaimableWithHeartbeat(stale, lockedOwnerHeartbeat)) continue;
        const interruptedOwn = stale.lockedBy === this.workerId;
        const timestamp = nowIso();
        const ownerFilter = stale.lockedBy == null ? isNull(schema.jobs.lockedBy) : eq(schema.jobs.lockedBy, stale.lockedBy);
        const fencedRow = await first(
          transaction
            .update(schema.jobs)
            .set({
              status: "queued",
              lockedBy: null,
              lockedAt: null,
              heartbeatAt: null,
              leaseVersion: sql`${schema.jobs.leaseVersion} + 1`
            })
            .where(
              and(
                eq(schema.jobs.id, stale.id),
                eq(schema.jobs.status, "running"),
                ownerFilter,
                eq(schema.jobs.leaseVersion, stale.leaseVersion)
              )
            )
            .returning()
        );
        if (!fencedRow) continue;
        fencedJobIds.add(stale.id);
        const message = interruptedOwn ? "Interrupted job lease fenced and requeued" : "Stale running job lease fenced and requeued";
        await transaction.insert(schema.jobEvents).values({
          jobId: stale.id,
          timestamp,
          level: "warn",
          message,
          data: JSON.stringify({ workerId: this.workerId, leaseVersion: fencedRow.leaseVersion })
        });
        await transaction
          .update(schema.scanRuns)
          .set({ status: "failed", finishedAt: timestamp, errorMessage: message })
          .where(and(eq(schema.scanRuns.jobId, stale.id), eq(schema.scanRuns.status, "running")));
        await transaction
          .update(schema.auditRuns)
          .set({ status: "failed", finishedAt: timestamp })
          .where(and(eq(schema.auditRuns.jobId, stale.id), eq(schema.auditRuns.status, "running")));
      }

      const runningRows = await transaction.select().from(schema.jobs).where(eq(schema.jobs.status, "running")).orderBy(asc(schema.jobs.id));
      const runningJobs = runningRows.map(toJobRecord);
      const queuedRows = await transaction.select().from(schema.jobs).where(eq(schema.jobs.status, "queued")).orderBy(asc(schema.jobs.id)).for("update");
      const eligibleQueued = (pathConfigurationBlocked ? queuedRows.filter(allowedWhilePathsBlocked) : queuedRows).filter(
        (job) => !stackHeld || !isStackHeldJobType(job.type as JobRecord["type"])
      );
      const firstExclusive = eligibleQueued.find((job) => job.exclusive && this.limitForType(job.type as JobRecord["type"]) > 0);
      const candidates = firstExclusive ? eligibleQueued.filter((job) => job.id <= firstExclusive.id) : eligibleQueued;
      if (runningJobs.some((job) => job.exclusive)) return null;

      let candidate: JobRow | undefined;
      for (const queuedJob of candidates) {
        const jobType = queuedJob.type as JobRecord["type"];
        if (backupOnly && jobType !== "backup") continue;
        const typeLimit = this.limitForType(jobType);
        if (typeLimit < 1) continue;
        if (jobType !== "backup" && runningJobs.filter((job) => job.type !== "backup").length >= this.concurrency.maxRunningJobs) continue;
        if (runningJobs.filter((job) => job.type === jobType).length >= typeLimit) continue;
        if (queuedJob.exclusive) {
          if (runningJobs.length === 0) candidate = queuedJob;
          break;
        }
        if (!(await this.hasClaimConflict(transaction, queuedJob.id, runningJobs.map((job) => job.id)))) {
          candidate = queuedJob;
          break;
        }
      }
      if (!candidate) return null;
      const timestamp = nowIso();
      const claimedRow = await first(
        transaction
          .update(schema.jobs)
          .set({
            status: "running",
            startedAt: candidate.startedAt ?? timestamp,
            lockedBy: this.workerId,
            lockedAt: timestamp,
            heartbeatAt: timestamp,
            leaseVersion: sql`${schema.jobs.leaseVersion} + 1`
          })
          .where(and(eq(schema.jobs.id, candidate.id), eq(schema.jobs.status, "queued"), eq(schema.jobs.leaseVersion, candidate.leaseVersion)))
          .returning()
      );
      return claimedRow ? { job: toJobRecord(claimedRow), reclaimed: fencedJobIds.has(claimedRow.id) } : null;
    });
  }

  private async hasClaimConflict(db: DbExecutor, candidateJobId: number, runningJobIds: number[]): Promise<boolean> {
    if (runningJobIds.length === 0) return false;
    const conflict = await dbGet<{ value: number }>(db, sql`
      WITH running_job_ids AS (
        SELECT value::integer AS job_id
        FROM jsonb_array_elements_text(${JSON.stringify(runningJobIds)}::jsonb)
      )
      SELECT 1 AS value
      FROM job_resource_claims AS candidate
      JOIN job_resource_claims AS active
        ON active.resource_type = candidate.resource_type
       AND active.resource_key = candidate.resource_key
       AND (active.access = 'exclusive' OR candidate.access = 'exclusive')
      JOIN running_job_ids ON running_job_ids.job_id = active.job_id
      WHERE candidate.job_id = ${candidateJobId}
      LIMIT 1
    `);
    return Boolean(conflict);
  }

  private limitForType(type: JobRecord["type"]): number {
    if (type === "scan") return this.concurrency.maxRunningScans;
    if (type === "audit") return this.concurrency.maxRunningAudits;
    if (type === "copy" || type === "symlink_cleanup" || type === "orphan_purge" || type === "orphan_restore") return this.concurrency.maxRunningCopies;
    if (type === "backup") return 1;
    return this.concurrency.maxRunningJobs;
  }

  private async requeueInterruptedJobsForPathMigration(): Promise<void> {
    await this.db.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(${schedulerLockKey})`);
      const rows = await transaction
        .select()
        .from(schema.jobs)
        .where(and(eq(schema.jobs.status, "running"), ne(schema.jobs.type, "path_migration")))
        .orderBy(asc(schema.jobs.id));
      const jobs = rows.map(toJobRecord);
      const ownerIds = [...new Set(jobs.map((job) => job.lockedBy).filter((ownerId): ownerId is string => Boolean(ownerId)))];
      const ownerHeartbeats = ownerIds.length > 0
        ? await transaction.select().from(schema.workerHeartbeats).where(inArray(schema.workerHeartbeats.workerId, ownerIds))
        : [];
      const ownerHeartbeatById = new Map(ownerHeartbeats.map((heartbeat) => [heartbeat.workerId, heartbeat]));
      const timestamp = nowIso();
      for (const job of jobs) {
        if (!this.isReclaimableWithHeartbeat(job, job.lockedBy ? ownerHeartbeatById.get(job.lockedBy) : undefined)) continue;
        const lockedRow = await first(
          transaction
            .select()
            .from(schema.jobs)
            .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "running"), eq(schema.jobs.leaseVersion, job.leaseVersion)))
            .for("update", { skipLocked: true })
            .limit(1)
        );
        if (!lockedRow) continue;
        const lockedJob = toJobRecord(lockedRow);
        const lockedOwnerHeartbeat = lockedJob.lockedBy && lockedJob.lockedBy !== this.workerId
          ? await first(
              transaction
                .select()
                .from(schema.workerHeartbeats)
                .where(eq(schema.workerHeartbeats.workerId, lockedJob.lockedBy))
                .for("update")
                .limit(1)
            )
          : undefined;
        if (!this.isReclaimableWithHeartbeat(lockedJob, lockedOwnerHeartbeat)) continue;
        const requeued = await first(
          transaction
            .update(schema.jobs)
            .set({
              status: "queued",
              lockedBy: null,
              lockedAt: null,
              heartbeatAt: null,
              leaseVersion: sql`${schema.jobs.leaseVersion} + 1`
            })
            .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "running"), eq(schema.jobs.leaseVersion, job.leaseVersion)))
            .returning({ id: schema.jobs.id })
        );
        if (requeued) {
          await transaction.insert(schema.jobEvents).values({
            jobId: job.id,
            timestamp,
            level: "warn",
            message: "Managed storage paths changed; interrupted job paused and requeued",
            data: JSON.stringify({ workerId: this.workerId })
          });
        }
      }
    });
  }

  private async runClaimedJob(job: LeasedJob): Promise<void> {
    const abortController = new AbortController();
    this.activeAbortControllers.set(job.id, abortController);
    let leaseLost = false;
    const loseLease = (cause: unknown) => {
      leaseLost = true;
      const reason = cause instanceof LeaseLostError ? cause : new LeaseLostError(job.id, { cause });
      if (!abortController.signal.aborted) abortController.abort(reason);
      return reason;
    };
    let heartbeatInFlight = false;
    const heartbeat = setInterval(() => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      void this.heartbeat(job)
        .catch((error: unknown) => {
          const leaseError = loseLease(error);
          this.logger.warn(`SRTL worker ${this.workerId} heartbeat failed for job #${job.id}: ${leaseError.message}`);
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, this.heartbeatIntervalMs);
    let heartbeatStopped = false;
    const stopHeartbeat = () => {
      if (heartbeatStopped) return;
      clearInterval(heartbeat);
      heartbeatStopped = true;
    };
    let pathMigrationPauseRequested = false;
    // Set once a stack SRTL depends on goes down while this job reads or changes library files.
    let stackPauseReason: string | null = null;
    const watchesStackHold = isStackHeldJobType(job.type);
    let completedByHandler = false;
    let cancellationWatchInFlight = false;
    const cancellationWatcher = setInterval(() => {
      if (cancellationWatchInFlight) return;
      cancellationWatchInFlight = true;
      void Promise.all([
        this.isCancellationRequested(job.id),
        job.type === "path_migration" ? Promise.resolve(false) : isPathConfigurationBlocked(this.db),
        watchesStackHold ? this.stackHoldReason() : Promise.resolve(null)
      ])
        .then(([cancelled, pathConfigurationBlocked, stackHold]) => {
          if (pathConfigurationBlocked) pathMigrationPauseRequested = true;
          if (stackHold && !stackPauseReason && !cancelled && !abortController.signal.aborted) {
            stackPauseReason = stackHold;
            abortController.abort(new StackHoldPauseError(stackHold));
          }
          if ((cancelled || pathConfigurationBlocked) && !abortController.signal.aborted) abortController.abort();
        })
        .catch((error: unknown) => {
          this.logger.warn(`SRTL worker ${this.workerId} cancellation watch failed for job #${job.id}: ${errorMessage(error)}`);
        })
        .finally(() => {
          cancellationWatchInFlight = false;
        });
    }, 500);
    const isCancelled = async () => {
      const cancelled = await this.isCancellationRequested(job.id);
      const pathConfigurationBlocked = job.type === "path_migration" ? false : await isPathConfigurationBlocked(this.db);
      if (pathConfigurationBlocked) pathMigrationPauseRequested = true;
      if ((cancelled || pathConfigurationBlocked) && !abortController.signal.aborted) abortController.abort();
      return cancelled || pathConfigurationBlocked;
    };
    const assertLease = async () => {
      try {
        await this.assertLease(job);
      } catch (error: unknown) {
        throw loseLease(error);
      }
    };
    const withLeaseDb = async <T>(action: (db: DbExecutor) => Promise<T>): Promise<T> => {
      let actionFailed = false;
      let actionError: unknown;
      try {
        return await this.withLease(job, async (transaction) => {
          try {
            return await action(transaction);
          } catch (error: unknown) {
            actionFailed = true;
            actionError = error;
            throw error;
          }
        });
      } catch (error: unknown) {
        if (actionFailed) throw actionError;
        throw loseLease(error);
      }
    };
    const withLease = <T>(action: () => Promise<T>): Promise<T> => withLeaseDb(() => action());
    const finishCompleted = async (action: (db: DbExecutor) => Promise<void>): Promise<boolean> => {
      const completed = await this.finishCompletedJob(job, action);
      if (completed) completedByHandler = true;
      return completed;
    };
    const finishCompletedIsolated = async (action: (db: DbExecutor) => Promise<void>): Promise<boolean> => {
      const completed = await this.finishCompletedJob(job, action, false);
      if (completed) completedByHandler = true;
      return completed;
    };
    const ctx: JobContext = {
      jobId: job.id,
      signal: abortController.signal,
      event: async (level, message, data) => {
        try {
          await this.addLeasedEvent(job, level, message, data);
        } catch (error: unknown) {
          throw loseLease(error);
        }
      },
      setProgress: async (progress) => {
        try {
          await this.setLeasedProgress(job, progress);
        } catch (error: unknown) {
          throw loseLease(error);
        }
      },
      isCancelled,
      assertLease,
      withLease,
      withLeaseDb,
      finishCompleted,
      finishCompletedIsolated,
      confirmStorageUp: async () => {
        if (!watchesStackHold) return;
        const reason = await this.stackHoldReason({ fresh: true });
        if (!reason) return;
        if (!stackPauseReason) stackPauseReason = reason;
        const pause = new StackHoldPauseError(stackPauseReason);
        if (!abortController.signal.aborted) abortController.abort(pause);
        throw pause;
      }
    };

    try {
      await ctx.event("info", "Worker started job", { workerId: this.workerId, leaseVersion: job.leaseVersion });
      await this.runHandler(job, ctx);
      if (completedByHandler) return;
      if (stackPauseReason) {
        stopHeartbeat();
        await this.requeueInterruptedJob(job, `${stackPauseReason}; job paused and requeued until it is back`);
        return;
      }
      if (job.type !== "path_migration" && (pathMigrationPauseRequested || (await isPathConfigurationBlocked(this.db)))) {
        stopHeartbeat();
        if (job.type === "copy") await this.settlePathInterruptedCopy(job);
        else await this.requeueInterruptedJob(job, "Managed storage paths changed; job paused and requeued");
        return;
      }
      const status: JobStatus = (await this.isCancellationRequested(job.id)) ? "cancelled" : "completed";
      if (status === "completed" && job.type === "scan") {
        await assertLease();
        await completeOnboardingScan(this.db, job.id);
      }
      stopHeartbeat();
      await this.finishJob(job, status, status === "cancelled" ? "warn" : "info", status === "cancelled" ? "Job cancelled" : "Job completed");
    } catch (error: unknown) {
      if (leaseLost || error instanceof LeaseLostError) {
        this.logger.warn(`SRTL worker ${this.workerId} stopped job #${job.id} after losing its lease`);
        return;
      }
      if (stackPauseReason && !(await this.isCancellationRequested(job.id))) {
        stopHeartbeat();
        await this.requeueInterruptedJob(job, `${stackPauseReason}; job paused and requeued until it is back`);
        return;
      }
      if (pathMigrationPauseRequested) {
        stopHeartbeat();
        if (job.type === "copy") await this.settlePathInterruptedCopy(job, errorMessage(error));
        else await this.requeueInterruptedJob(job, "Managed storage paths changed; job paused and requeued");
        return;
      }
      if (await this.shouldRequeueInterruptedJob(job.id, abortController)) {
        stopHeartbeat();
        await this.requeueInterruptedJob(job);
        return;
      }
      if (error instanceof CopyReconciliationRequiredError) {
        stopHeartbeat();
        await this.finishJob(job, "failed", "error", error.message);
        this.logger.error(`SRTL worker ${this.workerId} stopped copy job #${job.id} for manual reconciliation: ${error.message}`);
        return;
      }
      if (await this.isCancellationRequested(job.id)) {
        stopHeartbeat();
        await this.finishJob(job, "cancelled", "warn", "Job cancelled");
        return;
      }
      if (error instanceof PartialJobFailureError) {
        stopHeartbeat();
        await this.finishJob(job, "partially_failed", "warn", error.message);
        this.logger.warn(`SRTL worker ${this.workerId} partially failed job #${job.id}: ${error.message}`);
        return;
      }
      stopHeartbeat();
      await this.finishJob(job, "failed", "error", errorMessage(error));
      this.logger.error(`SRTL worker ${this.workerId} failed job #${job.id}: ${errorMessage(error)}`);
    } finally {
      stopHeartbeat();
      clearInterval(cancellationWatcher);
      this.activeAbortControllers.delete(job.id);
    }
  }

  private async runHandler(job: JobRecord, ctx: JobContext): Promise<void> {
    const frozenLinkIds = job.selectionFrozen
      ? (() => {
          const legacyIds = jobProgressOptions<{ linkIds?: unknown }>(job)?.linkIds;
          return Array.isArray(legacyIds) && legacyIds.every((id) => Number.isInteger(id) && Number(id) > 0)
            ? legacyIds.map(Number)
            : null;
        })() ??
        (
          await this.db
            .select({ mediaLinkId: schema.jobSelectionItems.mediaLinkId })
            .from(schema.jobSelectionItems)
            .where(eq(schema.jobSelectionItems.jobId, job.id))
            .orderBy(asc(schema.jobSelectionItems.selectionOrder))
        ).map((item) => item.mediaLinkId)
      : undefined;
    if (job.type === "scan") {
      const options = jobProgressOptions<ScanOptions>(job) ?? defaultScanOptions;
      await this.runScanJob(job.id, await normalizeScanOptions(this.db, { ...defaultScanOptions, ...options }), ctx);
      return;
    }
    if (job.type === "audit") {
      await this.runAuditJob(job.id, readAuditOptions(job, frozenLinkIds), ctx);
      return;
    }
    if (job.type === "copy") {
      await this.runCopyJob(readCopyOptions(job, frozenLinkIds), ctx);
      return;
    }
    if (job.type === "symlink_cleanup") {
      const options = readSymlinkCleanupOptions(job, frozenLinkIds);
      if (options.brokenLinks) await this.runBrokenLinkCleanupJob(options, ctx);
      else await this.runSymlinkCleanupJob(options, ctx);
      return;
    }
    if (job.type === "orphan_purge") {
      await this.runOrphanPurgeJob(ctx, jobProgressOptions<{ reRequest?: boolean; rescan?: boolean; source?: string; includeRecent?: boolean }>(job) ?? {});
      return;
    }
    if (job.type === "orphan_restore") {
      await this.runOrphanRestoreJob(ctx, jobProgressOptions<{ operationIds?: unknown }>(job) ?? {});
      return;
    }
    if (job.type === "partial_copy_discard") {
      await this.runPartialCopyDiscardJob(ctx, jobProgressOptions<Record<string, unknown>>(job) ?? {});
      return;
    }
    if (job.type === "watch_sync") {
      const result = await runWatchSyncJob(this.db, jobProgressOptions<WatchSyncJobOptions>(job) ?? { mode: "reconcile", pairIds: [] }, ctx);
      if (result.failedPairs > 0) throw new PartialJobFailureError(result.summary);
      await ctx.event("info", result.summary);
      return;
    }
    if (job.type === "arr_disk_check") {
      await ctx.setProgress({ stage: "checking", message: "Checking that storage is mounted" });
      const result = await runArrDiskCheck(this.db, ctx.jobId, ctx).catch(async (error: unknown) => {
        if (!(error instanceof LeaseLostError)) await ctx.setProgress({ stage: "failed", message: errorMessage(error) });
        throw error;
      });
      const message = `Radarr/Sonarr disk check: ${result.summary}`;
      await ctx.setProgress({ stage: "completed", message, instances: result.instances, missing: result.missing });
      if (result.instances.some((entry) => entry.status === "unreachable")) throw new PartialJobFailureError(message);
      await ctx.event("info", message, { missing: result.missing });
      return;
    }
    if (job.type === "invite_expiry") {
      const result = await runInviteExpiry(this.db, ctx);
      if (result.failed > 0) throw new PartialJobFailureError(result.summary);
      await ctx.event("info", result.summary);
      return;
    }
    if (job.type === "backup") {
      if (!this.backupRuntime) throw new Error("This worker has no database backup configuration");
      await runBackup(this.db, this.backupRuntime, ctx, jobProgressOptions<{ trigger?: BackupTrigger }>(job)?.trigger ?? "manual");
      return;
    }
    if (job.type === "path_migration") {
      if (!isRecord(job.progress) || !Number.isInteger(job.progress.migrationId) || Number(job.progress.migrationId) < 1) {
        throw new Error("Path migration job is missing its migration identifier");
      }
      await runPathMigration(this.db, Number(job.progress.migrationId), ctx);
      return;
    }
    throw new Error(`No worker handler is registered for ${job.type} jobs`);
  }

  private async assertLease(job: LeasedJob): Promise<void> {
    const row = await first(
      this.db
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .where(
          and(
            eq(schema.jobs.id, job.id),
            eq(schema.jobs.status, "running"),
            eq(schema.jobs.lockedBy, this.workerId),
            eq(schema.jobs.leaseVersion, job.leaseVersion)
          )
        )
        .limit(1)
    );
    if (!row) throw new LeaseLostError(job.id);
  }

  private async withLease<T>(job: LeasedJob, action: (db: DbExecutor) => Promise<T>): Promise<T> {
    return this.db.transaction(async (transaction) => {
      const row = await first(
        transaction
          .select({ id: schema.jobs.id })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.id, job.id),
              eq(schema.jobs.status, "running"),
              eq(schema.jobs.lockedBy, this.workerId),
              eq(schema.jobs.leaseVersion, job.leaseVersion)
            )
          )
          .for("update")
          .limit(1)
      );
      if (!row) throw new LeaseLostError(job.id);
      return action(transaction);
    });
  }

  private async heartbeat(job: LeasedJob): Promise<void> {
    const row = await first(
      this.db
        .update(schema.jobs)
        .set({ heartbeatAt: nowIso() })
        .where(
          and(
            eq(schema.jobs.id, job.id),
            eq(schema.jobs.status, "running"),
            eq(schema.jobs.lockedBy, this.workerId),
            eq(schema.jobs.leaseVersion, job.leaseVersion)
          )
        )
        .returning({ id: schema.jobs.id })
    );
    if (!row) throw new LeaseLostError(job.id);
  }

  private async setLeasedProgress(job: LeasedJob, progress: unknown): Promise<void> {
    const row = await first(
      this.db
        .update(schema.jobs)
        .set({ progress: JSON.stringify(compactJobProgress(progress)) })
        .where(
          and(
            eq(schema.jobs.id, job.id),
            eq(schema.jobs.status, "running"),
            eq(schema.jobs.lockedBy, this.workerId),
            eq(schema.jobs.leaseVersion, job.leaseVersion)
          )
        )
        .returning({ id: schema.jobs.id })
    );
    if (!row) throw new LeaseLostError(job.id);
  }

  private async addLeasedEvent(job: LeasedJob, level: JobEventRecord["level"], message: string, data: unknown = {}): Promise<void> {
    const inserted = await this.db.transaction(async (transaction) => {
      const lease = await first(
        transaction
          .select({ id: schema.jobs.id })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.id, job.id),
              eq(schema.jobs.status, "running"),
              eq(schema.jobs.lockedBy, this.workerId),
              eq(schema.jobs.leaseVersion, job.leaseVersion)
            )
          )
          .for("update")
          .limit(1)
      );
      if (!lease) return false;
      await transaction.insert(schema.jobEvents).values({ jobId: job.id, timestamp: nowIso(), level, message, data: JSON.stringify(data) });
      return true;
    });
    if (!inserted) throw new LeaseLostError(job.id);
  }

  private async shouldRequeueInterruptedJob(jobId: number, abortController: AbortController): Promise<boolean> {
    return this.stopRequested && abortController.signal.aborted && !(await this.isCancellationRequested(jobId));
  }

  private async settlePathInterruptedCopy(job: LeasedJob, failureMessage?: string): Promise<void> {
    const operations = await this.db
      .select({ stage: schema.copyOperations.stage, errorMessage: schema.copyOperations.errorMessage })
      .from(schema.copyOperations)
      .where(eq(schema.copyOperations.jobId, job.id));
    const manual = operations.find((operation) => operation.stage === "reconciliation_required");
    if (manual) {
      await this.finishJob(
        job,
        "failed",
        "error",
        manual.errorMessage ?? failureMessage ?? "Copy recovery requires manual reconciliation before paths can be migrated"
      );
      return;
    }
    const hasUnreconciledOperations = operations.some(
      (operation) => operation.stage !== "rolled_back" && operation.stage !== "failed"
    );
    if (hasUnreconciledOperations) {
      await this.requeueInterruptedJob(job, "Managed storage paths changed; copy recovery remains queued");
      return;
    }
    await this.finishJob(job, "cancelled", "warn", "Copy cancelled after managed-path recovery");
  }

  private async requeueInterruptedJob(job: LeasedJob, message = "Worker stopped; job requeued for resume"): Promise<void> {
    const requeued = await this.db.transaction(async (transaction) => {
      const timestamp = nowIso();
      const row = await first(
        transaction
          .update(schema.jobs)
          .set({ status: "queued", lockedBy: null, lockedAt: null, heartbeatAt: null })
          .where(
            and(
              eq(schema.jobs.id, job.id),
              eq(schema.jobs.status, "running"),
              eq(schema.jobs.lockedBy, this.workerId),
              eq(schema.jobs.leaseVersion, job.leaseVersion)
            )
          )
          .returning({ id: schema.jobs.id })
      );
      if (!row) return false;
      await transaction.insert(schema.jobEvents).values({ jobId: job.id, timestamp, level: "warn", message, data: JSON.stringify({ workerId: this.workerId }) });
      return true;
    });
    if (!requeued) throw new LeaseLostError(job.id);
  }

  private async finishCompletedJob(
    job: LeasedJob,
    action: (db: DbExecutor) => Promise<void>,
    useSchedulerBarrier = true
  ): Promise<boolean> {
    return this.db.transaction(async (transaction) => {
      if (useSchedulerBarrier) await transaction.execute(sql`select pg_advisory_xact_lock(${schedulerLockKey})`);
      const lease = await first(
        transaction
          .select({ id: schema.jobs.id, cancelRequestedAt: schema.jobs.cancelRequestedAt })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.id, job.id),
              eq(schema.jobs.status, "running"),
              eq(schema.jobs.lockedBy, this.workerId),
              eq(schema.jobs.leaseVersion, job.leaseVersion)
            )
          )
          .for("update")
          .limit(1)
      );
      if (!lease) throw new LeaseLostError(job.id);
      if (job.type !== "path_migration" && (await isPathConfigurationBlocked(transaction))) return false;
      if (lease.cancelRequestedAt) return false;

      await action(transaction);
      const timestamp = nowIso();
      const completed = await first(
        transaction
          .update(schema.jobs)
          .set({ status: "completed", finishedAt: timestamp, lockedBy: null, lockedAt: null, heartbeatAt: null, cancelRequestedAt: null })
          .where(
            and(
              eq(schema.jobs.id, job.id),
              eq(schema.jobs.status, "running"),
              eq(schema.jobs.lockedBy, this.workerId),
              eq(schema.jobs.leaseVersion, job.leaseVersion),
              isNull(schema.jobs.cancelRequestedAt)
            )
          )
          .returning({ id: schema.jobs.id })
      );
      if (!completed) return false;
      await transaction.insert(schema.jobEvents).values({ jobId: job.id, timestamp, level: "info", message: "Job completed", data: "{}" });
      return true;
    });
  }

  private async finishJob(job: LeasedJob, status: JobStatus, level: JobEventRecord["level"], message: string): Promise<void> {
    const finished = await this.db.transaction(async (transaction) => {
      const timestamp = nowIso();
      const row = await first(
        transaction
          .update(schema.jobs)
          .set({
            status,
            finishedAt: timestamp,
            lockedBy: null,
            lockedAt: null,
            heartbeatAt: null,
            cancelRequestedAt: status === "completed" ? null : undefined
          })
          .where(
            and(
              eq(schema.jobs.id, job.id),
              eq(schema.jobs.status, "running"),
              eq(schema.jobs.lockedBy, this.workerId),
              eq(schema.jobs.leaseVersion, job.leaseVersion)
            )
          )
          .returning({ id: schema.jobs.id })
      );
      if (!row) return false;
      await transaction.insert(schema.jobEvents).values({ jobId: job.id, timestamp, level, message, data: "{}" });
      return true;
    });
    if (!finished) throw new LeaseLostError(job.id);
  }

  private async isCancellationRequested(jobId: number): Promise<boolean> {
    const row = await first(this.db.select({ cancelRequestedAt: schema.jobs.cancelRequestedAt }).from(schema.jobs).where(eq(schema.jobs.id, jobId)).limit(1));
    return Boolean(row?.cancelRequestedAt);
  }

  private async runScanJob(jobId: number, normalizedOptions: ScanOptions, ctx: JobContext): Promise<void> {
    const scanRun = await ctx.withLeaseDb((leaseDb) =>
      first(
        leaseDb
          .insert(schema.scanRuns)
          .values({ jobId, status: "running", options: JSON.stringify(normalizedOptions), startedAt: nowIso(), finishedAt: null, errorMessage: null, ...emptyScanTotals() })
          .returning({ id: schema.scanRuns.id })
      )
    );
    if (!scanRun) throw new Error("Scan run was not created");

    try {
      const configuredSections = await getSectionSettings(this.db);
      const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
      const isTitleRescan = Boolean(normalizedOptions.titleScopes?.length);
      if (!normalizedOptions.scanSymlinks && !normalizedOptions.scanLocal && !normalizedOptions.scanRemote) throw new Error("At least one scan scope must be selected");
      if (normalizedOptions.scanSymlinks && (!paths.symlinkDir || !paths.localDir || !paths.remoteDir)) throw new Error("Path settings are incomplete");
      if (normalizedOptions.scanLocal && !paths.localDir) throw new Error("Local path setting is incomplete");
      if (normalizedOptions.scanRemote && !paths.remoteDir) throw new Error("Remote path setting is incomplete");
      if (normalizedOptions.scanSymlinks && normalizedOptions.symlinkSections?.length === 0) throw new Error("Select at least one symlink folder");
      if (normalizedOptions.scanLocal && normalizedOptions.localSections?.length === 0) throw new Error("Select at least one local folder");
      await ctx.event("info", isTitleRescan ? "Targeted title rescan started" : "Manual inventory scan started", {
        symlinkSections: normalizedOptions.symlinkSections,
        titleScopes: normalizedOptions.titleScopes,
        localSections: normalizedOptions.localSections,
        options: normalizedOptions
      });
      await ctx.setProgress(
        scanProgressPayload(normalizedOptions, "scanning", isTitleRescan ? "Reading selected title symlinks" : "Reading selected folders and collecting inventory data")
      );
      const requiredRoots = await requiredStorageRootsForScan(this.db, normalizedOptions);
      const emptiedStorage = await confirmedEmptyStorage(this.db, paths, normalizedOptions, requiredRoots);
      const result = await scanLibrary(
        paths,
        configuredSections,
        await getStoragePolicyMap(this.db),
        normalizedOptions,
        async () => ctx.signal.aborted || (await ctx.isCancelled()),
        async (activity) => {
          const liveTotals = emptyScanTotals();
          liveTotals.totalLinks = activity.checkedLinks;
          await ctx.setProgress(scanProgressPayload(normalizedOptions, "scanning", activity.message, liveTotals, activity));
        },
        requiredRoots.filter((required) => !emptiedStorage.has(required.rootType)),
        normalizedOptions.scanSymlinks ? await currentLinkCounts(this.db) : undefined,
        (section) => currentLinkTargets(this.db, section)
      );
      await ctx.setProgress(scanProgressPayload(normalizedOptions, "indexing", "Writing scan results to the inventory database", result.inventory));
      for (const issue of result.storageScanIssues) {
        await ctx.event("warn", "Storage directory remained unreadable after retry", issue);
      }
      const unreadable = result.unreadableStorageFiles ?? [];
      if (unreadable.length > 0) {
        // Not counted as present: a file that is gone stays or becomes missing, and one that could not be checked keeps its state.
        await ctx.event("warn", `${unreadable.length} remote ${unreadable.length === 1 ? "file is" : "files are"} listed but not readable`, {
          listedNotReadable: unreadable.length,
          notFound: unreadable.filter((file) => !file.keptPreviousState).length,
          keptPreviousState: unreadable.filter((file) => file.keptPreviousState).length,
          firstPaths: unreadable.slice(0, 5).map((file) => `${file.relativePath} (${file.message})`)
        });
      }
      for (const link of result.links) {
        if (!link.targetReadError) continue;
        await ctx.event("warn", "Symlink target remained unreadable after retry", {
          section: link.section,
          itemName: link.itemName,
          linkPath: link.linkPath,
          targetPath: link.targetPath,
          message: link.targetReadError
        });
      }
      if (await ctx.isCancelled()) {
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb.update(schema.scanRuns).set({ status: "cancelled", finishedAt: nowIso(), errorMessage: "Job cancelled" }).where(eq(schema.scanRuns.id, scanRun.id));
        });
        await ctx.setProgress(scanProgressPayload(normalizedOptions, "cancelled", "Scan cancelled before inventory results were written", result.inventory));
        return;
      }
      // The end of the scan checks the headers of new and changed linked files, within a per-scan budget, before the results are
      // written; the write stores the verdicts with the files. Whatever the budget leaves stays queued for the next scan.
      const headerChecksEnabled = await fileHeaderChecksEnabled(this.db);
      let headerRun: ScanHeaderRun | null = null;
      if (headerChecksEnabled) {
        await ctx.setProgress(scanProgressPayload(normalizedOptions, "indexing", "Checking file headers of new and changed files", result.inventory));
        // Only files linked from the library are checked; the links this scan walked count before they are stored.
        headerRun = await runScanHeaderChecks(this.db, scanResultStorageFiles(result), {
          links: scanLinkCoverage(result),
          isCancelled: async () => ctx.signal.aborted || (await ctx.isCancelled())
        });
        const summary = headerRun.summary;
        if (summary.due > 0) {
          await ctx.event(summary.failed > 0 ? "warn" : "info", `Checked file headers: ${summary.passed} passed, ${summary.failed} failed${summary.retry > 0 ? `, ${summary.retry} to retry` : ""}${summary.left > 0 ? `, ${summary.left} left for the next scan` : ""}`, {
            due: summary.due,
            checked: summary.checked,
            passed: summary.passed,
            failed: summary.failed,
            retry: summary.retry,
            skipped: summary.skipped,
            left: summary.left,
            firstFailedPaths: summary.failedPaths.slice(0, 5)
          });
        }
        await ctx.setProgress(scanProgressPayload(normalizedOptions, "indexing", "Writing scan results to the inventory database", result.inventory));
      }
      let persistedInventory: InventorySummary | null = null;
      const completionMessage = isTitleRescan
        ? "Title rescan completed and symlink inventory was reconciled"
        : "Scan completed and inventory counters were updated";
      const completionEvent = isTitleRescan
        ? "Targeted title rescan reconciled symlinks"
        : "Manual inventory scan indexed library links and storage files";
      // A mount that dropped since the last look would make everything under it read as missing: look once more,
      // uncached, before anything is written. A pause here requeues the scan and writes nothing.
      await ctx.confirmStorageUp?.();
      const finalized = await ctx.finishCompleted(async (leaseDb) => {
        if (ctx.signal.aborted) throw (ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("Scan indexing was cancelled"));
        await assertStillEmptied(leaseDb, paths, emptiedStorage);
        const linksBefore = await currentLinkCounts(leaseDb);
        const inventory = await persistScanResult(leaseDb, result, jobId, async () => ctx.signal.aborted, {
          headerChecks: { enabled: headerChecksEnabled, results: headerRun?.results },
          emptiedStorage
        });
        await rememberStorageEmptied(leaseDb, paths, emptiedStorage);
        await recordLinkDrops(leaseDb, normalizedOptions, normalizedOptions.symlinkSections ?? configuredSections.sections, linksBefore);
        if (ctx.signal.aborted) throw (ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("Scan indexing was cancelled"));
        await leaseDb.update(schema.scanRuns).set({ status: "completed", finishedAt: nowIso(), errorMessage: null, ...inventory }).where(eq(schema.scanRuns.id, scanRun.id));
        await completeOnboardingScan(leaseDb, jobId);
        await leaseDb
          .update(schema.jobs)
          .set({ progress: JSON.stringify(compactJobProgress(scanProgressPayload(normalizedOptions, "completed", completionMessage, inventory))) })
          .where(eq(schema.jobs.id, jobId));
        await leaseDb.insert(schema.jobEvents).values({
          jobId,
          timestamp: nowIso(),
          level: "info",
          message: completionEvent,
          data: JSON.stringify({ options: normalizedOptions, ...inventory, ...(unreadable.length > 0 ? { listedNotReadable: unreadable.length } : {}) })
        });
        persistedInventory = inventory;
      });
      if (finalized && persistedInventory) {
        // A scan of the whole library is a good moment to check Radarr and Sonarr against it. Never fails the scan.
        if (normalizedOptions.scanSymlinks && !isTitleRescan && (await scanCoversWholeLibrary(this.db, normalizedOptions)) && (await arrDiskCheckConfigured(this.db))) {
          await new JobRunner(this.db).startArrDiskCheck("after_scan").catch(async (error: unknown) => {
            await ctx.event("warn", `Radarr and Sonarr were not queued for a disk check: ${errorMessage(error)}`).catch(() => undefined);
          });
        }
        return;
      }
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb.update(schema.scanRuns).set({ status: "cancelled", finishedAt: nowIso(), errorMessage: "Job cancelled" }).where(eq(schema.scanRuns.id, scanRun.id));
      });
      await ctx.setProgress(scanProgressPayload(normalizedOptions, "cancelled", "Scan cancelled before inventory results were written", result.inventory));
      await ctx.event("warn", "Scan cancelled before inventory results were written");
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "LeaseLostError")) throw error;
      // Paused for storage that went down: nothing failed, and the job is requeued to run again.
      const pause = error instanceof StackHoldPauseError ? error : ctx.signal.reason instanceof StackHoldPauseError ? ctx.signal.reason : null;
      if (pause) {
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb.update(schema.scanRuns).set({ status: "cancelled", finishedAt: nowIso(), errorMessage: pause.message }).where(eq(schema.scanRuns.id, scanRun.id));
        });
        throw pause;
      }
      if (await ctx.isCancelled()) {
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb.update(schema.scanRuns).set({ status: "cancelled", finishedAt: nowIso(), errorMessage: "Job terminated" }).where(eq(schema.scanRuns.id, scanRun.id));
        });
        await ctx.setProgress(scanProgressPayload(normalizedOptions, "cancelled", "Scan terminated before inventory results were written"));
        await ctx.event("warn", "Scan terminated before inventory results were written");
        return;
      }
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb.update(schema.scanRuns).set({ status: "failed", finishedAt: nowIso(), errorMessage: errorMessage(error) }).where(eq(schema.scanRuns.id, scanRun.id));
      });
      await ctx.setProgress({
        ...(scanProgressPayload(normalizedOptions, "failed", errorMessage(error)) as Record<string, unknown>),
        ...(error instanceof EmptiedSectionsError && !normalizedOptions.titleScopes?.length ? { emptiedSections: error.sections } : {}),
        ...(error instanceof EmptiedStorageError && !normalizedOptions.titleScopes?.length ? { emptiedStorage: error.roots } : {})
      });
      if (normalizedOptions.titleScopes?.length) {
        // What Radarr, Sonarr or a person reported about these titles must not get lost with this job. A full scan of the
        // folder takes it in, or shows what is wrong with the folder and lets someone confirm it.
        const held = error instanceof SectionMostlyGoneError ? [error.section] : error instanceof EmptiedSectionsError ? error.sections.map((drop) => drop.section) : [];
        for (const section of held) {
          const followUpId = await new JobRunner(this.db).startSectionScanAfterHeldRescan(section).catch(() => null);
          if (followUpId !== null) await ctx.event("warn", `Queued a full symlink scan of ${(await getSectionSettings(this.db)).sectionTitles?.[section]?.trim() || section} as job #${followUpId}`, { section });
        }
      }
      throw error;
    }
  }

  private async runAuditJob(jobId: number, normalizedOptions: AuditOptions, ctx: JobContext): Promise<void> {
    if (normalizedOptions.rolling) {
      await this.runRollingAuditJob(jobId, normalizedOptions, normalizedOptions.rolling, ctx);
      return;
    }
    const links: AuditTarget[] = normalizedOptions.storageFileIds
      ? (await currentStorageFilesById(this.db, normalizedOptions.storageFileIds)).map(auditTargetForStorageFile)
      : filterAuditLinks(await listMediaLinks(this.db), normalizedOptions).map((link) => ({
          linkPath: link.linkPath,
          targetPath: link.targetPath,
          kind: link.kind,
          itemName: link.itemName,
          storageFileId: link.resolvedStorageFileId,
          sizeBytes: link.sizeBytes ?? 0
        }));
    const startedAt = nowIso();
    const auditRun = await ctx.withLeaseDb((leaseDb) =>
      first(
        leaseDb
          .insert(schema.auditRuns)
          .values({
            jobId,
            mode: normalizedOptions.mode,
            status: "running",
            startedAt,
            finishedAt: null,
            checked: 0,
            passed: 0,
            failed: 0,
            sourceUnknown: 0,
            sourceMissing: 0,
            sourceCompareErrors: 0,
            byteMismatches: 0,
            targetValidationFailures: 0,
            errorMessage: null
          })
          .returning({ id: schema.auditRuns.id })
      )
    );
    if (!auditRun) throw new Error("Audit run was not created");
    let checked = 0;
    let passed = 0;
    let failed = 0;
    let sourceUnknown = 0;
    let sourceMissing = 0;
    let sourceCompareErrors = 0;
    let byteMismatches = 0;
    let targetValidationFailures = 0;
    let checkedBytes = 0;

    const auditMediaOptions = { byteCompare: normalizedOptions.byteCompare !== false };
    const auditProgress = (stage: string, message: string, link?: AuditTarget) => ({
      options: normalizedOptions,
      stage,
      message,
      current: checked,
      total: links.length,
      checked,
      passed,
      failed,
      sourceUnknown,
      sourceMissing,
      sourceCompareErrors,
      byteMismatches,
      targetValidationFailures,
      ...(link
        ? {
            currentTitle: link.itemName,
            currentFile: link.targetPath,
            targetPath: link.targetPath
          }
        : {})
    });
    try {
      await ctx.event("info", `${normalizedOptions.mode} audit started`, {
        total: links.length,
        sections: normalizedOptions.sections,
        section: normalizedOptions.section,
        itemName: normalizedOptions.itemName,
        selectedLinkCount: normalizedOptions.linkIds?.length,
        relativePathPrefix: normalizedOptions.relativePathPrefix
      });
      const sourceLookup = await this.db.select().from(schema.copySources);
      const sourceByDestination = new Map(sourceLookup.map((row) => [row.destinationPath, row.sourcePath]));
      await ctx.setProgress(auditProgress("auditing", "Starting audit"));

      for (const link of links) {
        if (await ctx.isCancelled()) break;
        await ctx.setProgress({ ...auditProgress("auditing", "Auditing media", link), current: checked + 1 });
        checked += 1;
        await ctx.event("info", "Auditing media", { current: checked, total: links.length, targetPath: link.targetPath, storage: link.kind });
        let result;
        try {
          result = await auditMediaLink(link, sourceByDestination.get(link.targetPath) ?? null, normalizedOptions.mode, this.auditRunner, { ...auditMediaOptions, signal: ctx.signal });
        } catch (error: unknown) {
          if (await ctx.isCancelled()) break;
          throw error;
        }
        if (result.status === "pass" || result.status === "warning") passed += 1;
        else failed += 1;
        if (result.cmpStatus === "source_unknown") sourceUnknown += 1;
        if (result.cmpStatus === "source_missing") sourceMissing += 1;
        if (result.cmpStatus === "source_error") sourceCompareErrors += 1;
        if (result.cmpStatus === "fail") byteMismatches += 1;
        if (result.ffmpegStatus === "fail") targetValidationFailures += 1;
        checkedBytes += link.sizeBytes;

        await ctx.withLeaseDb(async (leaseDb) => {
          const createdAt = nowIso();
          await leaseDb.insert(schema.auditResults).values({ ...result, auditRunId: auditRun.id, createdAt });
          await recordStorageFileAudit(leaseDb, link, result, normalizedOptions.mode, createdAt);
        });
        await ctx.setProgress(auditProgress("auditing", "Recorded audit result", link));
      }

      const cancelAudit = async () => {
        checked = 0;
        passed = 0;
        failed = 0;
        sourceUnknown = 0;
        sourceMissing = 0;
        sourceCompareErrors = 0;
        byteMismatches = 0;
        targetValidationFailures = 0;
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb.delete(schema.auditResults).where(eq(schema.auditResults.auditRunId, auditRun.id));
          await leaseDb
            .update(schema.auditRuns)
            .set({ status: "cancelled", finishedAt: nowIso(), checked, passed, failed, sourceUnknown, sourceMissing, sourceCompareErrors, byteMismatches, targetValidationFailures, errorMessage: null })
            .where(eq(schema.auditRuns.id, auditRun.id));
        });
        await ctx.setProgress(auditProgress("cancelled", "Audit cancelled"));
        await ctx.event("warn", `${normalizedOptions.mode} audit terminated; partial results discarded`, {
          checked,
          passed,
          failed,
          sourceUnknown,
          sourceMissing,
          sourceCompareErrors,
          byteMismatches,
          targetValidationFailures,
          sections: normalizedOptions.sections,
          section: normalizedOptions.section,
          itemName: normalizedOptions.itemName
        });
      };
      if (await ctx.isCancelled()) {
        await cancelAudit();
        return;
      }

      const completedProgress = auditProgress("completed", "Audit completed");
      const finalized = await ctx.finishCompleted(async (leaseDb) => {
        if (ctx.signal.aborted) throw (ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("Audit was interrupted"));
        await leaseDb
          .update(schema.auditRuns)
          .set({ status: "completed", finishedAt: nowIso(), checked, passed, failed, sourceUnknown, sourceMissing, sourceCompareErrors, byteMismatches, targetValidationFailures, checkedBytes, errorMessage: null })
          .where(eq(schema.auditRuns.id, auditRun.id));
        await leaseDb.update(schema.jobs).set({ progress: JSON.stringify(compactJobProgress(completedProgress)) }).where(eq(schema.jobs.id, jobId));
        await leaseDb.insert(schema.jobEvents).values({
          jobId,
          timestamp: nowIso(),
          level: "info",
          message: `${normalizedOptions.mode} audit indexed results`,
          data: JSON.stringify({
            checked,
            passed,
            failed,
            sourceUnknown,
            sourceMissing,
            sourceCompareErrors,
            byteMismatches,
            targetValidationFailures,
            sections: normalizedOptions.sections,
            section: normalizedOptions.section,
            itemName: normalizedOptions.itemName
          })
        });
      });
      if (finalized) return;
      await cancelAudit();
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "LeaseLostError")) throw error;
      const message = errorMessage(error);
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb
          .update(schema.auditRuns)
          .set({ status: "failed", finishedAt: nowIso(), checked, passed, failed, sourceUnknown, sourceMissing, sourceCompareErrors, byteMismatches, targetValidationFailures, errorMessage: message })
          .where(eq(schema.auditRuns.id, auditRun.id));
      });
      await ctx.setProgress(auditProgress("failed", message));
      throw error;
    }
  }

  /**
   * The nightly rolling audit: local files, fast mode, no byte compare, never-audited files first and then the
   * oldest checked. It records each result on the storage file as it goes, so stopping keeps everything done so far.
   * It stops cleanly at the window end (a file still being read is abandoned and comes first next night), when every
   * due file was checked, or when other work is waiting on it (the scheduler queues it again later in the window).
   */
  private async runRollingAuditJob(jobId: number, options: AuditOptions, window: { windowStart: string; windowEnd: string }, ctx: JobContext): Promise<void> {
    const windowEndMs = Date.parse(window.windowEnd);
    const due = await rollingAuditDue(this.db, window.windowStart);
    const startedAt = nowIso();
    const auditRun = await ctx.withLeaseDb((leaseDb) =>
      first(
        leaseDb
          .insert(schema.auditRuns)
          .values({
            jobId,
            mode: "fast",
            status: "running",
            startedAt,
            finishedAt: null,
            checked: 0,
            passed: 0,
            failed: 0,
            sourceUnknown: 0,
            sourceMissing: 0,
            sourceCompareErrors: 0,
            byteMismatches: 0,
            targetValidationFailures: 0,
            errorMessage: null,
            rolling: true,
            checkedBytes: 0
          })
          .returning({ id: schema.auditRuns.id })
      )
    );
    if (!auditRun) throw new Error("Audit run was not created");
    let checked = 0;
    let passed = 0;
    let failed = 0;
    let targetValidationFailures = 0;
    let checkedBytes = 0;
    let skippedFiles = 0;
    let stopReason: "window_end" | "all_checked" | "yielded" | null = null;
    const skipped: number[] = [];
    const progress = (stage: string, message: string, file?: AuditTarget) => ({
      options,
      rolling: true,
      windowEnd: window.windowEnd,
      stage,
      message,
      current: checked,
      total: due.files,
      totalBytes: due.bytes,
      checkedBytes,
      checked,
      passed,
      failed,
      skipped: skippedFiles,
      sourceUnknown: 0,
      sourceMissing: 0,
      sourceCompareErrors: 0,
      byteMismatches: 0,
      targetValidationFailures,
      ...(stopReason ? { stopReason } : {}),
      ...(file ? { currentTitle: file.itemName, currentFile: file.targetPath, targetPath: file.targetPath } : {})
    });
    // The window end aborts a file still being read, without recording anything for it.
    const windowAbort = new AbortController();
    const forwardAbort = () => windowAbort.abort(ctx.signal.reason);
    if (ctx.signal.aborted) forwardAbort();
    else ctx.signal.addEventListener("abort", forwardAbort, { once: true });
    const windowTimer = setTimeout(() => windowAbort.abort(new Error("Nightly audit window ended")), Math.max(0, windowEndMs - this.now()));
    windowTimer.unref();
    const runSummary = () => ({ checked, passed, failed, targetValidationFailures, checkedBytes, skipped: skippedFiles, stopReason });
    try {
      await ctx.event("info", "Nightly fast audit of local files started", { due: due.files, dueBytes: due.bytes, windowEnd: window.windowEnd });
      await ctx.setProgress(progress("auditing", "Starting nightly audit"));
      outer: while (true) {
        const batch = await nextRollingAuditBatch(this.db, window.windowStart, skipped);
        if (batch.length === 0) {
          stopReason = "all_checked";
          break;
        }
        for (const storageFile of batch) {
          if (await ctx.isCancelled()) break outer;
          if (this.now() >= windowEndMs) {
            stopReason = "window_end";
            break outer;
          }
          if (await rollingAuditShouldYield(this.db, jobId)) {
            stopReason = "yielded";
            break outer;
          }
          const file = auditTargetForStorageFile(storageFile);
          try {
            await withFilesystemTimeout(fs.stat(file.targetPath), `Audit target check for ${file.targetPath}`);
          } catch (error) {
            // Gone since the last scan: the next scan marks it missing, so it is not a failed audit.
            if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
              skipped.push(storageFile.id);
              skippedFiles += 1;
              continue;
            }
          }
          await ctx.setProgress({ ...progress("auditing", "Auditing media", file), current: checked + 1 });
          let result: Awaited<ReturnType<typeof auditMediaLink>>;
          try {
            result = await auditMediaLink(file, null, "fast", this.auditRunner, { byteCompare: false, signal: windowAbort.signal });
          } catch (error: unknown) {
            if (await ctx.isCancelled()) break outer;
            if (windowAbort.signal.aborted && !ctx.signal.aborted) {
              stopReason = "window_end";
              break outer;
            }
            throw error;
          }
          // An aborted read can come back as a failure; it says nothing about the file, so it is not recorded.
          if (windowAbort.signal.aborted) {
            if (!ctx.signal.aborted) stopReason = "window_end";
            break outer;
          }
          checked += 1;
          checkedBytes += file.sizeBytes;
          if (result.status === "pass" || result.status === "warning") passed += 1;
          else failed += 1;
          if (result.ffmpegStatus === "fail") targetValidationFailures += 1;
          await ctx.withLeaseDb(async (leaseDb) => {
            const createdAt = nowIso();
            await recordStorageFileAudit(leaseDb, file, result, "fast", createdAt);
            // Passes live on the file only; keeping each night's 60,000 passes would grow the table without end.
            if (result.status !== "pass") await leaseDb.insert(schema.auditResults).values({ ...result, auditRunId: auditRun.id, createdAt });
            await leaseDb
              .update(schema.auditRuns)
              .set({ checked, passed, failed, targetValidationFailures, checkedBytes })
              .where(eq(schema.auditRuns.id, auditRun.id));
          });
          if (result.status === "fail") await ctx.event("warn", "Nightly audit found a damaged file", { targetPath: file.targetPath, message: result.message });
          await ctx.setProgress(progress("auditing", "Recorded audit result", file));
        }
      }

      if (await ctx.isCancelled()) {
        // Results already recorded on files stay: each one is a real check of that file.
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb
            .update(schema.auditRuns)
            .set({ status: "cancelled", finishedAt: nowIso(), checked, passed, failed, targetValidationFailures, checkedBytes, stopReason: "cancelled", errorMessage: null })
            .where(eq(schema.auditRuns.id, auditRun.id));
        });
        await ctx.setProgress(progress("cancelled", "Nightly audit terminated"));
        await ctx.event("warn", "Nightly audit terminated; results so far are kept", runSummary());
        return;
      }

      const message =
        stopReason === "window_end"
          ? "Nightly audit stopped at the end of its window; it continues from here next night"
          : stopReason === "yielded"
            ? "Nightly audit paused for other work; it continues later in the window"
            : "Nightly audit checked every due local file";
      const completedProgress = progress("completed", message);
      const finalized = await ctx.finishCompleted(async (leaseDb) => {
        if (ctx.signal.aborted) throw (ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("Audit was interrupted"));
        await leaseDb
          .update(schema.auditRuns)
          .set({ status: "completed", finishedAt: nowIso(), checked, passed, failed, targetValidationFailures, checkedBytes, stopReason, errorMessage: null })
          .where(eq(schema.auditRuns.id, auditRun.id));
        await leaseDb.update(schema.jobs).set({ progress: JSON.stringify(compactJobProgress(completedProgress)) }).where(eq(schema.jobs.id, jobId));
        await leaseDb.insert(schema.jobEvents).values({ jobId, timestamp: nowIso(), level: "info", message, data: JSON.stringify(runSummary()) });
      });
      if (finalized) return;
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb
          .update(schema.auditRuns)
          .set({ status: "cancelled", finishedAt: nowIso(), checked, passed, failed, targetValidationFailures, checkedBytes, stopReason: "cancelled", errorMessage: null })
          .where(eq(schema.auditRuns.id, auditRun.id));
      });
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || (error instanceof Error && error.name === "LeaseLostError")) throw error;
      const message = errorMessage(error);
      await ctx.withLeaseDb(async (leaseDb) => {
        await leaseDb
          .update(schema.auditRuns)
          .set({ status: "failed", finishedAt: nowIso(), checked, passed, failed, targetValidationFailures, checkedBytes, errorMessage: message })
          .where(eq(schema.auditRuns.id, auditRun.id));
      });
      await ctx.setProgress(progress("failed", message));
      throw error;
    } finally {
      clearTimeout(windowTimer);
      ctx.signal.removeEventListener("abort", forwardAbort);
    }
  }

  private async runOrphanPurgeJob(ctx: JobContext, jobOptions: { reRequest?: boolean; rescan?: boolean; source?: string; includeRecent?: boolean }): Promise<void> {
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    const cleanup = normalizeAdvancedSettings(await getJsonSetting<unknown>(this.db, "advancedSettings", {})).cleanup;
    const holdDays = cleanup.holdDays;
    const operations = await operationsForJob(this.db, ctx.jobId);
    if (operations.length === 0) throw new Error("Orphan purge journal is empty");
    const count = (stage: string) => operations.filter((operation) => operation.stage === stage).length;
    let held = count("held");
    let deleted = count("deleted");
    let alreadyMissing = count("already_missing");
    let failed = count("failed");
    let cameBack = count("came_back");
    let keepsComingBack = count("keeps_coming_back");
    let resurfacedDeleted = operations.filter((operation) => operation.stage === "deleted" && operation.deleteRounds > 1).length;
    let listedNotReadable = operations.filter((operation) => operation.stage === "deleted" && operation.note?.includes("cannot be opened")).length;
    let current = held + deleted + alreadyMissing + failed + cameBack + keepsComingBack;
    // The first failure is kept in the progress, so the review can say what went wrong without opening the log.
    const earlierFailure = operations.find((operation) => operation.stage === "failed" && operation.errorMessage);
    let firstError: { filePath: string; message: string } | null = earlierFailure ? { filePath: earlierFailure.filePath, message: earlierFailure.errorMessage! } : null;
    const earlierCameBack = operations.find((operation) => operation.stage === "came_back");
    let firstCameBack: { filePath: string; message: string } | null = earlierCameBack ? { filePath: earlierCameBack.filePath, message: earlierCameBack.errorMessage ?? "Storage listed it again after the delete" } : null;
    let recheck: OrphanPurgeJobProgress["recheck"] | null = null;
    const total = operations.length;
    const reRequest = jobOptions.reRequest === true;
    const damaged = jobOptions.source === "damaged";
    // Orphans have no library symlink, so Radarr and Sonarr never saw them and a rescan has nothing to find.
    const rescan = damaged && jobOptions.rescan === true;
    // Damaged file deletes never skip the 24-hour rule.
    const includeRecent = !damaged && jobOptions.includeRecent === true;
    let rescanSummary: ArrRescanSummary | null = null;
    const name = damaged ? "Damaged file delete" : "Orphan purge";
    const noun = damaged ? "Damaged file" : "Orphan";
    const setProgress = (stage: OrphanPurgeJobProgress["stage"], message: string) => {
      const progress: OrphanPurgeJobProgress = {
        options: { rootType: operations[0]!.rootType as StorageRootType, mode: operations[0]!.mode as OrphanPurgeMode, total, reRequest, ...(rescan ? { rescan } : {}), ...(damaged ? { source: "damaged" as const } : {}), ...(includeRecent ? { includeRecent } : {}) },
        current, total, held, deleted, alreadyMissing, failed, cameBack, resurfacedDeleted, keepsComingBack, listedNotReadable, remaining: Math.max(0, total - current), stage, message,
        ...(firstError ? { firstError } : {}),
        ...(firstCameBack ? { firstCameBack } : {}),
        ...(recheck ? { recheck } : {}),
        ...(rescanSummary ? { rescan: rescanSummary } : {})
      };
      return ctx.setProgress(progress);
    };

    await setProgress("preparing", `Preparing ${name.toLowerCase()}`);
    await ctx.event("info", `${name} started`, { total, mode: operations[0]!.mode, rootType: operations[0]!.rootType, reRequest, ...(rescan ? { rescan } : {}), ...(includeRecent ? { includeRecent } : {}) });
    let linksFollowedAt: number | null = null;
    for (const operation of operations) {
      if (operation.stage !== "planned") continue;
      if (await ctx.isCancelled()) break;
      await setProgress("purging", `Checking ${path.basename(operation.filePath)}`);
      if (!damaged && (linksFollowedAt === null || Date.now() - linksFollowedAt > followLinksAgainMs)) {
        await followLinksBeforeDeleting(this.db, paths, ctx.signal);
        linksFollowedAt = Date.now();
      }
      try {
        const outcome = await ctx.withLeaseDb(async (leaseDb) => {
          const journal = await first(
            leaseDb
              .select()
              .from(schema.orphanPurgeOperations)
              .where(and(eq(schema.orphanPurgeOperations.id, operation.id), eq(schema.orphanPurgeOperations.stage, "planned")))
              .for("update")
              .limit(1)
          );
          if (!journal) throw new Error(`Orphan purge operation #${operation.id} changed before execution`);
          // Another copy can appear at a deleted remote path once its folder goes, so the purge waits a moment and looks again.
          const settle = journal.rootType === "remote" && cleanup.purgeSettleSeconds > 0 ? { settleMs: cleanup.purgeSettleSeconds * 1000, settle: (ms: number) => this.purgeSettleWait(ms, ctx.signal) } : undefined;
          const result = await executeOrphanPurgeOperation(leaseDb, journal, { paths, holdDays, settle, includeRecent });
          const timestamp = nowIso();
          await leaseDb
            .update(schema.orphanPurgeOperations)
            .set({
              stage: result.stage,
              heldPath: result.heldPath,
              extras: JSON.stringify(result.extras),
              removedLinks: JSON.stringify(result.removedLinks),
              purgeAfter: result.stage === "held" ? new Date(Date.now() + holdDays * 86_400_000).toISOString() : null,
              errorMessage: null,
              deleteRounds: result.rounds,
              note: result.note,
              updatedAt: timestamp,
              completedAt: timestamp
            })
            .where(eq(schema.orphanPurgeOperations.id, journal.id));
          return result;
        });
        current += 1;
        if (outcome.stage === "held") held += 1;
        else if (outcome.stage === "deleted") deleted += 1;
        else alreadyMissing += 1;
        if (outcome.stage === "deleted" && outcome.rounds > 1) resurfacedDeleted += 1;
        if (outcome.stage === "deleted" && outcome.unreadable) listedNotReadable += 1;
        const deletedMessage = outcome.rounds > 1 ? `${noun} deleted, with another copy that appeared at the same path` : `${noun} deleted`;
        await ctx.event(outcome.stage === "already_missing" || outcome.rounds > 1 ? "warn" : "info", outcome.stage === "held" ? `${noun} moved to the holding area` : outcome.stage === "deleted" ? deletedMessage : `${noun} was already missing`, {
          filePath: operation.filePath,
          heldPath: outcome.heldPath,
          sidecars: outcome.extras.length,
          ...(outcome.rounds > 1 ? { deletes: outcome.rounds } : {}),
          ...(outcome.note ? { note: outcome.note } : {}),
          ...(damaged ? { symlinksRemoved: outcome.removedLinks.length } : {})
        });
        if (outcome.linkErrors.length) await ctx.event("warn", "The file is gone but a symlink to it was left in place", { filePath: operation.filePath, reasons: outcome.linkErrors });
      } catch (error: unknown) {
        if (error instanceof LeaseLostError || ctx.signal.aborted) throw error;
        current += 1;
        const message = errorMessage(error);
        if (error instanceof KeepsComingBackError) {
          // Not a delete that failed: storage kept showing another copy. Kept apart so the summary can say so.
          keepsComingBack += 1;
          firstError ??= { filePath: operation.filePath, message };
          await ctx.withLeaseDb((leaseDb) =>
            leaseDb
              .update(schema.orphanPurgeOperations)
              .set({ stage: "keeps_coming_back", errorMessage: message, deleteRounds: error.rounds, updatedAt: nowIso(), completedAt: nowIso() })
              .where(and(eq(schema.orphanPurgeOperations.id, operation.id), eq(schema.orphanPurgeOperations.stage, "planned")))
          );
          await ctx.event("error", `${noun} keeps coming back`, { filePath: operation.filePath, reason: message, deletes: error.rounds });
          await setProgress("purging", `${current} of ${total} processed`);
          continue;
        }
        failed += 1;
        firstError ??= { filePath: operation.filePath, message };
        await ctx.withLeaseDb((leaseDb) =>
          leaseDb
            .update(schema.orphanPurgeOperations)
            .set({ stage: "failed", errorMessage: message, updatedAt: nowIso(), completedAt: nowIso() })
            .where(and(eq(schema.orphanPurgeOperations.id, operation.id), eq(schema.orphanPurgeOperations.stage, "planned")))
        );
        await ctx.event("error", damaged ? "Damaged file was not deleted" : "Orphan was not purged", { filePath: operation.filePath, reason: message });
      }
      await setProgress("purging", `${current} of ${total} processed`);
    }

    // A remote mount can bring a deleted file back by itself, so deleted remote paths are looked at again once it has
    // had time to settle. Whatever is back is recorded as came_back, not deleted, and counts against the job.
    let recheckSkipped: string | null = null;
    if (!(await ctx.isCancelled())) {
      const candidates = recheckCandidates(await operationsForJob(this.db, ctx.jobId));
      if (candidates.length > 0 && cleanup.purgeRecheckSeconds === 0) recheckSkipped = "turned off in settings";
      else if (candidates.length > 0) {
        const delayMs = cleanup.purgeRecheckSeconds * 1000;
        const lastDeleteAt = candidates.reduce((latest, operation) => Math.max(latest, Date.parse(operation.completedAt ?? operation.updatedAt) || 0), 0);
        const waitMs = Math.max(0, Math.min(delayMs, lastDeleteAt + delayMs - Date.now()));
        recheck = { at: new Date(Date.now() + waitMs).toISOString(), delaySeconds: cleanup.purgeRecheckSeconds, total: candidates.length, checked: 0 };
        const files = candidates.length === 1 ? "1 deleted remote item" : `${candidates.length} deleted remote items`;
        await setProgress("rechecking", `Waiting ${Math.ceil(waitMs / 1000)} seconds, then checking ${files} again`);
        await ctx.event("info", "Waiting before checking deleted remote items again", { items: candidates.length, waitSeconds: Math.ceil(waitMs / 1000), delaySeconds: cleanup.purgeRecheckSeconds });
        await this.purgeRecheckWait(waitMs, ctx.signal);
        if (ctx.signal.aborted && !(await ctx.isCancelled())) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("Purge recheck was interrupted");
        if (await ctx.isCancelled()) recheckSkipped = "the job was stopped";
        else {
          await setProgress("rechecking", `Checking ${files} again`);
          let progressAt = Date.now();
          const found = await findCameBack(
            candidates,
            Date.now(),
            undefined,
            async (checked) => {
              recheck = { ...recheck!, checked };
              // One listing per folder can be thousands, so progress is written about once a second.
              if (Date.now() - progressAt < 1000) return;
              progressAt = Date.now();
              await setProgress("rechecking", `Checked ${checked} of ${candidates.length} deleted remote items again`);
            },
            // The cancellation watch aborts the signal within a second of a terminate.
            async () => ctx.signal.aborted
          );
          // A worker shutdown or a lost lease leaves the items as deleted; the resumed job checks them again.
          if (ctx.signal.aborted && !(await ctx.isCancelled())) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("Purge recheck was interrupted");
          for (const item of found.cameBack) {
            if (!(await ctx.withLeaseDb((leaseDb) => markCameBack(leaseDb, item)))) continue;
            cameBack += 1;
            deleted -= 1;
            firstCameBack ??= { filePath: item.filePath, message: item.message };
            await ctx.event("warn", damaged ? "Deleted file came back" : "Deleted orphan came back", { filePath: item.filePath, reason: item.message });
          }
          for (const problem of found.unreadable) await ctx.event("warn", "A folder could not be read when checking deleted items again", problem);
          if (found.listedOnly.length > 0) {
            await ctx.withLeaseDb((leaseDb) => noteListedOnly(leaseDb, found.listedOnly));
            await ctx.event("info", "Some deleted items are still listed but cannot be opened, so they still count as deleted", { listedNotReadable: found.listedOnly.length });
          }
          if (found.checked < candidates.length) recheckSkipped = "the job was stopped";
          recheck = { ...recheck, checked: found.checked };
          await ctx.event(cameBack > 0 ? "warn" : "info", "Checked deleted remote items again", { checked: found.checked, cameBack: found.cameBack.length, unreadableFolders: found.unreadable.length });
        }
      }
    }
    if (recheckSkipped) await ctx.event("warn", `Deleted remote items were not checked again: ${recheckSkipped}`, {});

    // Written once the deletes and the recheck are done; the worker's re-request pass takes it from here, whatever this job's final status is.
    // Nothing is requested for a file that came back.
    if (reRequest) await ctx.withLeaseDb((leaseDb) => queueReRequestsForJob(leaseDb, ctx.jobId));
    // A re-request already clears its file from Radarr or Sonarr, so those titles get no separate rescan.
    if (rescan) rescanSummary = await this.queueArrRescans(ctx, (leaseDb) => deletedTitleLinksForJob(leaseDb, ctx.jobId), reRequest ? (leaseDb) => titlesWithReRequest(leaseDb, ctx.jobId) : undefined);

    const counts = { held, deleted, alreadyMissing, failed, cameBack, resurfacedDeleted, keepsComingBack, listedNotReadable, total };
    if (await ctx.isCancelled()) {
      await setProgress("cancelled", `${name} stopped; completed work was kept`);
      await ctx.event("warn", `${name} stopped; completed work was kept`, counts);
      return;
    }
    const summary = [
      held ? `${held} held` : "",
      deleted ? `${deleted} deleted` : "",
      resurfacedDeleted ? `${resurfacedDeleted} of them after another copy appeared at the same path` : "",
      alreadyMissing ? `${alreadyMissing} already missing` : ""
    ].filter(Boolean).join(", ");
    if (failed > 0 || cameBack > 0 || keepsComingBack > 0) {
      const partial = current - failed - cameBack - keepsComingBack > 0;
      const problems = [
        failed > 0 ? `${failed} of ${total} files were not ${damaged ? "deleted" : "purged"}` : "",
        keepsComingBack > 0 ? `${keepsComingBack} of ${total} kept coming back after ${maxDeleteRoundsText} deletes and ${keepsComingBack === 1 ? "was" : "were"} left in place` : "",
        cameBack > 0 ? `${cameBack} of ${total} ${cameBack === 1 ? "was" : "were"} deleted but came back on remote storage` : ""
      ].filter(Boolean);
      const message = `${name} ${partial ? "partially failed" : "failed"}: ${problems.join("; ")}`;
      await setProgress(partial ? "partially_failed" : "failed", message);
      await ctx.event(partial ? "warn" : "error", message, counts);
      if (partial) throw new PartialJobFailureError(message);
      throw new Error(message);
    }
    await setProgress("completed", `${name} finished: ${summary || "nothing to do"}${rescanSummary ? `. ${rescanSummaryText(rescanSummary)}` : ""}`);
    await ctx.event("info", `${name} finished`, counts);
  }

  // Queues "Ask Radarr/Sonarr to rescan" for titles whose symlinks a job removed. Whatever happens here, the delete stands.
  private async queueArrRescans(ctx: JobContext, collect: (db: DbExecutor) => Promise<DeletedTitleLinks[]>, covered?: (db: DbExecutor) => Promise<Set<string>>): Promise<ArrRescanSummary | null> {
    try {
      const summary = await ctx.withLeaseDb(async (leaseDb) => queueRescansForJob(leaseDb, ctx.jobId, await collect(leaseDb), covered ? await covered(leaseDb) : undefined));
      await ctx.event(summary.failed || summary.notMatched ? "warn" : "info", rescanSummaryText(summary), summary);
      return summary;
    } catch (error: unknown) {
      if (error instanceof LeaseLostError || ctx.signal.aborted) throw error;
      await ctx.event("warn", `Radarr and Sonarr were not asked to rescan: ${errorMessage(error)}. The delete itself is done.`, {});
      return null;
    }
  }

  private async runOrphanRestoreJob(ctx: JobContext, jobOptions: { operationIds?: unknown }): Promise<void> {
    const ids = Array.isArray(jobOptions.operationIds) ? jobOptions.operationIds.filter((id): id is number => Number.isInteger(id) && Number(id) > 0) : [];
    if (ids.length === 0) throw new Error("Restore job has no held files");
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    const total = ids.length;
    let current = 0;
    let restored = 0;
    let failed = 0;
    let firstError: OrphanRestoreJobProgress["firstError"] | null = null;
    const setProgress = (stage: OrphanRestoreJobProgress["stage"], message: string) => {
      const progress: OrphanRestoreJobProgress = { options: { total }, current, total, restored, failed, remaining: Math.max(0, total - current), stage, message, ...(firstError ? { firstError } : {}) };
      return ctx.setProgress(progress);
    };
    await setProgress("restoring", "Restoring held files");
    await ctx.event("info", "Restore started", { total });
    for (const operationId of ids) {
      if (await ctx.isCancelled()) break;
      let filePath: string | null = null;
      try {
        const outcome = await ctx.withLeaseDb(async (leaseDb) => {
          const journal = await first(leaseDb.select().from(schema.orphanPurgeOperations).where(eq(schema.orphanPurgeOperations.id, operationId)).limit(1));
          filePath = journal?.filePath ?? null;
          // A job that is picked up again after a restart skips what it already restored.
          if (journal?.stage === "restored") return "already" as const;
          await restoreHeldOrphan(leaseDb, paths, operationId);
          return "restored" as const;
        });
        current += 1;
        restored += 1;
        await ctx.event("info", outcome === "already" ? "Held file was already restored" : "Held file restored", { operationId, filePath });
      } catch (error: unknown) {
        if (error instanceof LeaseLostError || ctx.signal.aborted) throw error;
        current += 1;
        failed += 1;
        const message = errorMessage(error);
        firstError ??= { filePath, message };
        await ctx.event("error", "Held file was not restored", { operationId, filePath, reason: message });
      }
      await setProgress("restoring", `${current} of ${total} processed`);
    }
    if (await ctx.isCancelled()) {
      await setProgress("cancelled", "Restore stopped; files already restored stay restored");
      await ctx.event("warn", "Restore stopped; files already restored stay restored", { restored, failed, total });
      return;
    }
    if (failed > 0) {
      const partial = restored > 0;
      const message = `Restore ${partial ? "partially failed" : "failed"}: ${failed} of ${total} held files were not restored`;
      await setProgress(partial ? "partially_failed" : "failed", message);
      await ctx.event(partial ? "warn" : "error", message, { restored, failed, total });
      if (partial) throw new PartialJobFailureError(message);
      throw new Error(message);
    }
    await setProgress("completed", `Restored ${restored} held ${restored === 1 ? "file" : "files"}`);
    await ctx.event("info", "Restore finished", { restored, total });
  }

  private async runPartialCopyDiscardJob(ctx: JobContext, jobOptions: Record<string, unknown>): Promise<void> {
    const operationId = Number(jobOptions.operationId);
    const copyJobId = Number(jobOptions.copyJobId);
    const tempPath = typeof jobOptions.tempPath === "string" ? jobOptions.tempPath : "";
    const tempSizeBytes = Number(jobOptions.tempSizeBytes);
    if (!Number.isInteger(operationId) || operationId < 1 || !tempPath || !Number.isInteger(tempSizeBytes)) throw new Error("Discard job is missing its copy operation");
    const setProgress = (stage: PartialCopyDiscardJobProgress["stage"], message: string, removedBytes?: number) =>
      ctx.setProgress({ options: { operationId, copyJobId }, stage, message, ...(removedBytes === undefined ? {} : { removedBytes }) } satisfies PartialCopyDiscardJobProgress);
    await setProgress("discarding", `Discarding the partial copy for operation #${operationId}`);
    await ctx.event("info", "Discarding partial copy", { operationId, copyJobId });
    await ctx.assertLease();
    try {
      // Takes the scheduler lock itself and checks the journal, the symlink and the file again right before the delete.
      const result = await discardPartialCopy(this.db, operationId, { tempPath, tempSizeBytes });
      await setProgress("completed", `Discarded the partial copy for operation #${operationId}`, result.removedBytes);
      await ctx.event("info", "Partial copy discarded", { operationId, copyJobId: result.jobId, removedTempPath: result.removedTempPath, removedBytes: result.removedBytes });
    } catch (error: unknown) {
      const message = errorMessage(error);
      await setProgress("failed", message);
      await ctx.event("error", "Partial copy was not discarded", { operationId, reason: message });
      throw error;
    }
  }

  private async runSymlinkCleanupJob(options: SymlinkCleanupOptions, ctx: JobContext): Promise<void> {
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.symlinkDir) throw new Error("Symlink path setting is incomplete");
    const operations = await this.db
      .select()
      .from(schema.symlinkCleanupOperations)
      .where(eq(schema.symlinkCleanupOperations.jobId, ctx.jobId))
      .orderBy(asc(schema.symlinkCleanupOperations.id));
    if (operations.length === 0 || operations.length !== options.linkIds.length) {
      throw new Error("Symlink cleanup journal does not match the immutable job selection");
    }

    let removed = operations.filter((operation) => operation.stage === "removed").length;
    let alreadyMissing = operations.filter((operation) => operation.stage === "already_missing").length;
    let failed = operations.filter((operation) => operation.stage === "failed").length;
    let current = removed + alreadyMissing + failed;
    const total = operations.length;
    let rescanSummary: ArrRescanSummary | null = null;
    const setProgress = (stage: string, message: string) =>
      ctx.setProgress({
        current,
        total,
        removed,
        alreadyMissing,
        failed,
        remaining: Math.max(0, total - current),
        stage,
        message,
        sourceJobId: options.sourceJobId,
        ...(rescanSummary ? { rescan: rescanSummary } : {})
      });

    await setProgress("preparing", "Preparing failed-copy symlink cleanup");
    await ctx.event("info", "Failed-copy symlink cleanup started", { sourceJobId: options.sourceJobId, total });

    for (const operation of operations) {
      if (operation.stage !== "planned") continue;
      if (await ctx.isCancelled()) break;
      await setProgress("removing", "Verifying the next failed-copy symlink");
      try {
        const outcome = await ctx.withLeaseDb(async (leaseDb) => {
          const journal = await first(
            leaseDb
              .select()
              .from(schema.symlinkCleanupOperations)
              .where(and(eq(schema.symlinkCleanupOperations.id, operation.id), eq(schema.symlinkCleanupOperations.stage, "planned")))
              .for("update")
              .limit(1)
          );
          if (!journal) throw new Error(`Symlink cleanup operation #${operation.id} changed before execution`);
          const link = await first(
            leaseDb
              .select()
              .from(schema.mediaLinks)
              .where(eq(schema.mediaLinks.id, journal.mediaLinkId))
              .for("update")
              .limit(1)
          );
          if (!link) throw new Error("Managed media link no longer exists in inventory");
          if (path.resolve(link.linkPath) !== path.resolve(journal.linkPath)) {
            throw new Error("Managed symlink path changed after cleanup was queued; rescan before taking action");
          }
          if (path.resolve(link.targetPath) !== path.resolve(journal.expectedTargetPath)) {
            throw new Error("Managed symlink target changed after cleanup was queued; rescan before taking action");
          }
          if (link.missingSince) {
            const stat = await withFilesystemTimeout(fs.lstat(journal.linkPath), `Inspection of inventoried missing symlink ${journal.linkPath}`).catch(
              (error: unknown) => {
                if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
                throw error;
              }
            );
            if (stat) throw new Error("Inventory marks this link as missing, but a path now exists there; rescan before taking action");
          }
          const result = await removeExpectedSymlink(paths.symlinkDir, journal.linkPath, journal.expectedTargetPath);
          const timestamp = nowIso();
          const updatedLink = await first(
            leaseDb
              .update(schema.mediaLinks)
              .set({ missingSince: link.missingSince ?? timestamp, updatedAt: timestamp })
              .where(and(eq(schema.mediaLinks.id, journal.mediaLinkId), eq(schema.mediaLinks.linkPath, journal.linkPath)))
              .returning({ id: schema.mediaLinks.id })
          );
          if (!updatedLink) throw new Error("Managed media link changed before cleanup could update inventory");
          const completed = await first(
            leaseDb
              .update(schema.symlinkCleanupOperations)
              .set({ stage: result, errorMessage: null, updatedAt: timestamp, completedAt: timestamp })
              .where(and(eq(schema.symlinkCleanupOperations.id, journal.id), eq(schema.symlinkCleanupOperations.stage, "planned")))
              .returning({ id: schema.symlinkCleanupOperations.id })
          );
          if (!completed) throw new Error(`Symlink cleanup operation #${journal.id} changed before completion`);
          return { result, link };
        });
        current += 1;
        if (outcome.result === "removed") removed += 1;
        else alreadyMissing += 1;
        await ctx.event(outcome.result === "removed" ? "info" : "warn", outcome.result === "removed" ? "Failed-copy symlink removed" : "Failed-copy symlink was already missing", {
          sourceJobId: options.sourceJobId,
          mediaLinkId: operation.mediaLinkId,
          itemName: outcome.link.itemName,
          linkPath: operation.linkPath
        });
        await setProgress("removing", outcome.result === "removed" ? "Removed failed-copy symlink" : "Recorded already-missing failed-copy symlink");
      } catch (error: unknown) {
        if (error instanceof LeaseLostError || ctx.signal.aborted) throw error;
        current += 1;
        failed += 1;
        const message = errorMessage(error);
        await ctx.withLeaseDb(async (leaseDb) => {
          await leaseDb
            .update(schema.symlinkCleanupOperations)
            .set({ stage: "failed", errorMessage: message, updatedAt: nowIso(), completedAt: nowIso() })
            .where(and(eq(schema.symlinkCleanupOperations.id, operation.id), eq(schema.symlinkCleanupOperations.stage, "planned")));
        });
        await ctx.event("error", "Failed-copy symlink was not removed", {
          sourceJobId: options.sourceJobId,
          mediaLinkId: operation.mediaLinkId,
          linkPath: operation.linkPath,
          reason: message
        });
        await setProgress("removing", message);
      }
    }

    // Every symlink that is gone now, including one that was already missing: Radarr or Sonarr may still list its file.
    if (options.rescan) {
      rescanSummary = await this.queueArrRescans(ctx, async (leaseDb) => {
        const done = await leaseDb
          .select({ section: schema.mediaLinks.section, itemName: schema.mediaLinks.itemName, relativePath: schema.mediaLinks.relativePath })
          .from(schema.symlinkCleanupOperations)
          .innerJoin(schema.mediaLinks, eq(schema.mediaLinks.id, schema.symlinkCleanupOperations.mediaLinkId))
          .where(and(eq(schema.symlinkCleanupOperations.jobId, ctx.jobId), inArray(schema.symlinkCleanupOperations.stage, ["removed", "already_missing"])));
        return done.map((link) => ({ section: link.section, itemName: link.itemName, fileNames: [titleRelativePath(link.relativePath, link.section, link.itemName)] }));
      });
    }
    const rescanNote = rescanSummary ? `. ${rescanSummaryText(rescanSummary)}` : "";

    if (await ctx.isCancelled()) {
      await setProgress("cancelled", "Symlink cleanup stopped; completed removals were retained");
      await ctx.event("warn", "Failed-copy symlink cleanup stopped; completed removals were retained", { removed, alreadyMissing, failed, total });
      return;
    }
    if (failed > 0) {
      const partial = removed + alreadyMissing > 0;
      const message = partial
        ? `Symlink cleanup partially failed: ${failed} of ${total} symlinks were not removed${rescanNote}`
        : `Symlink cleanup failed: ${failed} of ${total} symlinks were not removed`;
      await setProgress(partial ? "partially_failed" : "failed", message);
      await ctx.event(partial ? "warn" : "error", message, { sourceJobId: options.sourceJobId, removed, alreadyMissing, failed, total });
      if (partial) throw new PartialJobFailureError(message);
      throw new Error(message);
    }
    await setProgress("completed", `Symlink cleanup finished: ${removed} removed${alreadyMissing > 0 ? `, ${alreadyMissing} already missing` : ""}${rescanNote}`);
    await ctx.event("info", "Failed-copy symlink cleanup finished", { sourceJobId: options.sourceJobId, removed, alreadyMissing, failed, total });
  }

  private async runBrokenLinkCleanupJob(options: SymlinkCleanupOptions, ctx: JobContext): Promise<void> {
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.symlinkDir) throw new Error("Symlink path setting is incomplete");
    const operations = await this.db
      .select()
      .from(schema.symlinkCleanupOperations)
      .where(and(eq(schema.symlinkCleanupOperations.jobId, ctx.jobId), eq(schema.symlinkCleanupOperations.reason, "broken_link")))
      .orderBy(asc(schema.symlinkCleanupOperations.id));
    if (operations.length === 0 || operations.length !== options.linkIds.length) {
      throw new Error("Broken link cleanup journal does not match the immutable job selection");
    }
    const total = operations.length;
    const tally = { removed: 0, alreadyMissing: 0, skipped: 0, failed: 0 };
    for (const operation of operations) {
      if (operation.stage === "removed") tally.removed += 1;
      else if (operation.stage === "already_missing") tally.alreadyMissing += 1;
      else if (operation.stage === "skipped") tally.skipped += 1;
      else if (operation.stage === "failed") tally.failed += 1;
    }
    const done = () => tally.removed + tally.alreadyMissing + tally.skipped + tally.failed;
    let rescanSummary: ArrRescanSummary | null = null;
    let searched = 0;
    const setProgress = (stage: string, message: string) =>
      ctx.setProgress({
        current: done(),
        total,
        ...tally,
        remaining: Math.max(0, total - done()),
        stage,
        message,
        ...(rescanSummary ? { rescan: rescanSummary } : {}),
        ...(searched ? { searched } : {})
      });
    const recordStage = (operationId: number, stage: "skipped" | "failed", message: string) =>
      ctx.withLeaseDb(async (leaseDb) => {
        const timestamp = nowIso();
        await leaseDb
          .update(schema.symlinkCleanupOperations)
          .set({ stage, errorMessage: message, updatedAt: timestamp, completedAt: timestamp })
          .where(and(eq(schema.symlinkCleanupOperations.id, operationId), eq(schema.symlinkCleanupOperations.stage, "planned")));
      });

    await setProgress("preparing", "Checking that storage is mounted");
    await ctx.event("info", "Broken link cleanup started", { total });
    const rootOf = (targetPath: string) => brokenLinkTargetRoot(paths, targetPath);
    // A storage location that looks down makes every link into it look broken, so nothing is removed until it is back.
    const firstChecks = await brokenLinkMountChecks(paths, operations.map((operation) => rootOf(operation.expectedTargetPath)));
    let mountDown = firstChecks.find((check) => !check.mounted) ?? null;

    for (const operation of operations) {
      if (operation.stage !== "planned") continue;
      if (await ctx.isCancelled()) break;
      if (mountDown) {
        tally.failed += 1;
        await recordStage(operation.id, "failed", `Not removed: ${mountWarning(mountDown)}`);
        continue;
      }
      await setProgress("removing", "Checking the next broken link");
      try {
        const outcome = await ctx.withLeaseDb(async (leaseDb) => {
          const journal = await first(
            leaseDb
              .select()
              .from(schema.symlinkCleanupOperations)
              .where(and(eq(schema.symlinkCleanupOperations.id, operation.id), eq(schema.symlinkCleanupOperations.stage, "planned")))
              .for("update")
              .limit(1)
          );
          if (!journal) throw new Error(`Broken link cleanup operation #${operation.id} changed before execution`);
          const link = await first(leaseDb.select().from(schema.mediaLinks).where(eq(schema.mediaLinks.id, journal.mediaLinkId)).for("update").limit(1));
          if (!link) throw new ConflictError("The link is no longer in the inventory");
          if (path.resolve(link.linkPath) !== path.resolve(journal.linkPath) || path.resolve(link.targetPath) !== path.resolve(journal.expectedTargetPath)) {
            throw new ConflictError("A scan recorded a different link or target since the delete was queued");
          }
          if (link.kind !== "broken" || link.missingSince) throw new ConflictError("A scan no longer records this link as broken");
          const targetRoot = rootOf(journal.expectedTargetPath);
          const result = await removeExpectedSymlink(paths.symlinkDir, journal.linkPath, journal.expectedTargetPath, {
            label: "Broken symlink",
            // Last checks, after the link itself was confirmed: the target is still gone, and its storage is still mounted,
            // so "gone" is not just a mount that dropped a moment ago.
            beforeUnlink: async () => {
              const target = await brokenTargetState(journal.expectedTargetPath);
              if (target.state === "target_exists") throw new ConflictError("The target exists again, so the link was left in place");
              if (target.state === "unchecked") throw new ConflictError(`${target.detail} The link was left in place`);
              const outsideProblem = await outsideTargetProblem(paths, journal.expectedTargetPath);
              if (outsideProblem) throw new BrokenLinkMountDownError(`${outsideProblem} The link was left in place`);
              if (targetRoot !== "other") {
                const [check] = await brokenLinkMountChecks(paths, [targetRoot]).then((checks) => checks.filter((entry) => entry.rootType === targetRoot));
                if (check && !check.mounted) {
                  mountDown = check;
                  throw new BrokenLinkMountDownError(mountWarning(check));
                }
              }
            }
          });
          const timestamp = nowIso();
          await leaseDb
            .update(schema.mediaLinks)
            .set({ missingSince: link.missingSince ?? timestamp, updatedAt: timestamp })
            .where(and(eq(schema.mediaLinks.id, journal.mediaLinkId), eq(schema.mediaLinks.linkPath, journal.linkPath)));
          await leaseDb
            .update(schema.symlinkCleanupOperations)
            .set({ stage: result, errorMessage: null, updatedAt: timestamp, completedAt: timestamp })
            .where(and(eq(schema.symlinkCleanupOperations.id, journal.id), eq(schema.symlinkCleanupOperations.stage, "planned")));
          return { result, link };
        });
        if (outcome.result === "removed") tally.removed += 1;
        else tally.alreadyMissing += 1;
        await ctx.event("info", outcome.result === "removed" ? "Broken symlink removed" : "Broken symlink was already gone", {
          mediaLinkId: operation.mediaLinkId,
          itemName: outcome.link.itemName,
          linkPath: operation.linkPath
        });
      } catch (error: unknown) {
        if (error instanceof LeaseLostError || ctx.signal.aborted) throw error;
        const message = errorMessage(error);
        // A link that changed is skipped and reported; anything else, including a mount that dropped, is a failure.
        const stage = error instanceof ConflictError ? "skipped" : "failed";
        tally[stage] += 1;
        await recordStage(operation.id, stage, message);
        await ctx.event(stage === "skipped" ? "warn" : "error", stage === "skipped" ? "Broken symlink skipped" : "Broken symlink was not removed", {
          mediaLinkId: operation.mediaLinkId,
          linkPath: operation.linkPath,
          reason: message
        });
      }
      await setProgress("removing", `${tally.removed} of ${total} removed`);
    }

    // Links that are gone now, including one already gone: Radarr or Sonarr may still list its file. Not while a mount is down,
    // since a rescan then would see every file on it as missing.
    const goneLinks = async (leaseDb: DbExecutor) =>
      (
        await leaseDb
          .select({ section: schema.mediaLinks.section, itemName: schema.mediaLinks.itemName, relativePath: schema.mediaLinks.relativePath, linkPath: schema.symlinkCleanupOperations.linkPath })
          .from(schema.symlinkCleanupOperations)
          .innerJoin(schema.mediaLinks, eq(schema.mediaLinks.id, schema.symlinkCleanupOperations.mediaLinkId))
          .where(and(eq(schema.symlinkCleanupOperations.jobId, ctx.jobId), inArray(schema.symlinkCleanupOperations.stage, ["removed", "already_missing"])))
      ).map((link) => ({ section: link.section, itemName: link.itemName, fileNames: [linkFileName(link.relativePath, link.section, link.itemName)], displayName: path.basename(link.linkPath) }));
    if ((options.rescan || options.search) && mountDown) {
      await ctx.event("warn", "Radarr and Sonarr were not asked to rescan or search, because storage looked down.", {});
    } else if (options.rescan || options.search) {
      let covered = new Set<string>();
      if (options.search) {
        try {
          const removed = await ctx.withLeaseDb(goneLinks);
          covered = await ctx.withLeaseDb((leaseDb) => queueSearchesForRemovedLinks(leaseDb, ctx.jobId, removed));
          searched = removed.length;
          if (searched) await ctx.event("info", `Search queued for ${searched} removed ${searched === 1 ? "link" : "links"}`, { searched });
        } catch (error: unknown) {
          if (error instanceof LeaseLostError || ctx.signal.aborted) throw error;
          await ctx.event("warn", `Searches were not queued: ${errorMessage(error)}. The delete itself is done.`, {});
        }
      }
      if (options.rescan) rescanSummary = await this.queueArrRescans(ctx, goneLinks, async () => covered);
    }
    const arrNote = [rescanSummary ? rescanSummaryText(rescanSummary) : "", searched ? `search queued for ${searched}` : ""].filter(Boolean).join("; ");
    const counts = [
      `${tally.removed} removed`,
      tally.alreadyMissing ? `${tally.alreadyMissing} already gone` : "",
      tally.skipped ? `${tally.skipped} skipped because they changed` : "",
      tally.failed ? `${tally.failed} failed` : ""
    ].filter(Boolean).join(", ");
    const summary = `${counts}${arrNote ? `. ${arrNote}` : ""}`;

    if (await ctx.isCancelled()) {
      await setProgress("cancelled", `Broken link cleanup stopped; completed removals were kept: ${summary}`);
      await ctx.event("warn", "Broken link cleanup stopped; completed removals were kept", { ...tally, total });
      return;
    }
    if (tally.failed > 0) {
      const partial = tally.removed + tally.alreadyMissing + tally.skipped > 0;
      const message = `Broken link cleanup ${partial ? "partially failed" : "failed"}: ${summary}`;
      await setProgress(partial ? "partially_failed" : "failed", message);
      await ctx.event(partial ? "warn" : "error", message, { ...tally, total });
      if (partial) throw new PartialJobFailureError(message);
      throw new Error(message);
    }
    await setProgress("completed", `Broken link cleanup finished: ${summary}`);
    await ctx.event("info", "Broken link cleanup finished", { ...tally, total });
  }

  private async runCopyJob(normalizedOptions: StoredCopyOptions, ctx: JobContext): Promise<void> {
    const paths = await getJsonSetting<PathsSettings>(this.db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" });
    if (!paths.symlinkDir || !paths.localDir || !paths.remoteDir) throw new Error("Path settings are incomplete");
    const durableClaims = await this.db.select().from(schema.jobResourceClaims).where(eq(schema.jobResourceClaims.jobId, ctx.jobId));
    const claimedPaths = new Set(durableClaims.filter((claim) => claim.resourceType === "path").map((claim) => path.resolve(claim.resourceKey)));
    const claimedCopyPathBindings = new Map<string, CopyPathBinding>();
    const cleanupPathsByLink = new Map<number, Map<string, CopyCleanupIdentity>>();
    for (const claim of durableClaims) {
      if (claim.resourceType === "copy_path_binding") {
        const binding = parseCopyPathBindingResourceKey(claim.resourceKey);
        if (binding) claimedCopyPathBindings.set(copyPathBindingMapKey(binding.linkId, binding.role), binding);
      }
      if (claim.resourceType !== "copy_cleanup") continue;
      const marker = parseCopyCleanupMarker(claim.resourceKey);
      if (!marker?.identity) continue;
      const existing = cleanupPathsByLink.get(marker.linkId);
      if (existing) existing.set(marker.filePath, marker.identity);
      else cleanupPathsByLink.set(marker.linkId, new Map([[marker.filePath, marker.identity]]));
    }
    const copyPathsRemainClaimed = async (link: MediaLinkRow, destinationPath: string): Promise<boolean> => {
      if (claimedPaths.size === 0 && claimedCopyPathBindings.size === 0) return true;
      const currentBindings = await copyPathBindingsForLink(link, paths, normalizedOptions.direction);
      const currentDestination = currentBindings.find((binding) => binding.role === "destination");
      if (!currentDestination || currentDestination.lexicalPath !== path.resolve(destinationPath)) return false;
      if (
        claimedPaths.size > 0 &&
        currentBindings.some(
          (binding) => !claimedPaths.has(binding.lexicalPath) || !claimedPaths.has(binding.canonicalPath)
        )
      ) {
        return false;
      }
      if (claimedCopyPathBindings.size === 0) return true;
      return currentBindings.every((binding) => {
        const expected = claimedCopyPathBindings.get(copyPathBindingMapKey(binding.linkId, binding.role));
        return expected?.lexicalPath === binding.lexicalPath && expected.canonicalPath === binding.canonicalPath;
      });
    };
    const copyBehavior = normalizedOptions.behavior ?? normalizeAdvancedSettings(await getJsonSetting<unknown>(this.db, "advancedSettings", {})).copy;
    await ctx.assertLease();
    // Path-blocked copy jobs are admitted only to reconcile and roll back their
    // durable journal. Mark the context cancelled before replaying that journal.
    await ctx.isCancelled();
    if (normalizedOptions.deleteRemoteSource) await restoreSetAsideSources(this.db, ctx.jobId, ctx);
    await reconcileCopyOperationsForJob(this.db, ctx.jobId, paths, ctx);

    const allLinks = await listMediaLinks(this.db, undefined, "current");
    const links = filterCopyLinks(allLinks, normalizedOptions);
    const hasDurableSelection = normalizedOptions.linkIds !== undefined;
    const selectedLinks = hasDurableSelection ? filterCopySelectedLinks(allLinks, normalizedOptions) : links;
    const durableSelectedDestinations = [...claimedCopyPathBindings.values()]
      .filter((binding) => binding.role === "destination")
      .map((binding) => ({
        linkId: binding.linkId,
        lexicalPath: binding.lexicalPath,
        canonicalPath: binding.canonicalPath
      }));
    const durableDestinationLinkIds = new Set(durableSelectedDestinations.map((destination) => destination.linkId));
    const supplementalSelectedDestinations = await copySelectedDestinationsForLinks(
      selectedLinks.filter((link) => !durableDestinationLinkIds.has(link.id)),
      paths,
      normalizedOptions.direction
    );
    const selectedDestinations = indexCopySelectedDestinations([
      ...durableSelectedDestinations,
      ...supplementalSelectedDestinations.entries
    ]);
    const destinationKind = copyDestinationKind(normalizedOptions.direction);
    const resumeState = await readCopyResumeState(this.db, ctx.jobId, selectedLinks, destinationKind, hasDurableSelection);
    const selectedTotal = hasDurableSelection ? (normalizedOptions.linkIds?.length ?? 0) : selectedLinks.length;
    const alreadyCompleted = resumeState.copied + resumeState.repointed + resumeState.skipped;
    const total = Math.max(selectedTotal, resumeState.startedTotal ?? 0, links.length + alreadyCompleted);
    const unavailable = hasDurableSelection ? Math.max(0, total - selectedLinks.length) : 0;
    let current = alreadyCompleted + unavailable;
    let copied = resumeState.copied;
    let repointed = resumeState.repointed;
    let skipped = resumeState.skipped;
    let conflicts = 0;
    let failed = unavailable;
    const resumedCopied = copied;
    const resumedRepointed = repointed;
    const replacementCandidateEntries = new Map<
      number,
      { linkId: number; destinationPath: string; candidates: CopyLocalConflictCandidate[]; expectedIdentities: Map<string, CopyCleanupIdentity> }
    >();
    const committedReplacementOperations = await this.db
      .select()
      .from(schema.copyOperations)
      .where(
        and(
          eq(schema.copyOperations.jobId, ctx.jobId),
          eq(schema.copyOperations.stage, "committed"),
          eq(schema.copyOperations.localConflictStrategy, "replace")
        )
      );
    for (const operation of committedReplacementOperations) {
      const originalLink = copyOperationLink(operation);
      const conflict = await copyLocalConflictForLink(this.db, originalLink, paths, selectedDestinations);
      if (conflict) {
        const expectedIdentities = cleanupPathsByLink.get(originalLink.id) ?? new Map<string, CopyCleanupIdentity>();
        const allowedCandidates: CopyLocalConflictCandidate[] = [];
        for (const candidate of conflict.candidates) {
          const candidatePath = path.resolve(candidate.filePath);
          if (sameCopyCleanupIdentity(expectedIdentities.get(candidatePath), await copyCleanupIdentity(candidatePath))) allowedCandidates.push(candidate);
        }
        if (allowedCandidates.length === 0) continue;
        replacementCandidateEntries.set(originalLink.id, {
          linkId: originalLink.id,
          destinationPath: operation.destinationPath,
          candidates: allowedCandidates,
          expectedIdentities
        });
      }
    }
    let progressWrite = Promise.resolve();
    const setCopyProgress = (stage: CopyProgressStage, message: string, link?: MediaLinkRow, update?: Partial<CopyProgressUpdate>) => {
      const payload = copyProgressPayload({
        options: normalizedOptions,
        current,
        total,
        copied,
        repointed,
        skipped,
        conflicts,
        failed,
        alreadyCompleted,
        remaining: Math.max(0, total - current),
        stage,
        message,
        link,
        update
      });
      progressWrite = progressWrite.then(() => ctx.setProgress(payload));
      return progressWrite;
    };

    // Each title is reported as soon as its files are committed, so Radarr and Sonarr monitoring change while the rest of
    // the batch copies. A failure here only delays the change to the end-of-job pass.
    const reportCopiedTitles = async (titleLinks: MediaLinkRow[]) => {
      const radarrMonitoring = normalizedOptions.radarrMonitoring === true;
      const sonarrMonitoring = normalizedOptions.sonarrMonitoring === true;
      if ((!radarrMonitoring && !sonarrMonitoring) || !this.copiedTitles || titleLinks.length === 0 || (await ctx.isCancelled())) return;
      const titles = new Map(titleLinks.map((link) => [`${link.section}\0${link.itemName}`, { section: link.section, itemName: link.itemName }]));
      try {
        await this.copiedTitles({ jobId: ctx.jobId, direction: normalizedOptions.direction, radarrMonitoring, sonarrMonitoring }, [...titles.values()]);
      } catch (error: unknown) {
        await ctx.event("warn", `${radarrMonitoring && sonarrMonitoring ? "Radarr and Sonarr" : radarrMonitoring ? "Radarr" : "Sonarr"} monitoring will be updated when the copy job ends`, { error: errorMessage(error) });
      }
    };
    // Titles committed before a restart, or already at the destination, are reported before copying resumes.
    await reportCopiedTitles(selectedLinks.filter((link) => link.kind === destinationKind));

    if (unavailable > 0) {
      await ctx.event("warn", "Selected copy media is no longer available", { total, unavailable });
    }
    await setCopyProgress("queued", links.length > 0 ? (alreadyCompleted > 0 ? "Resuming worker copy loop" : "Waiting for worker copy loop") : alreadyCompleted > 0 ? "All selected media already completed" : "No matching media found");
    await ctx.event("info", resumeState.startedTotal === null ? "Copy job started" : "Copy job resumed", {
      options: normalizedOptions,
      total,
      remaining: links.length,
      copied,
      repointed,
      skipped,
      unavailable,
      alreadyCompleted,
      copyBehavior
    });
    if (links.length === 0) {
      if (failed > 0) {
        const itemLabel = total === 1 ? "media item" : "media items";
        const failureMessage = `Copy job failed: ${failed} of ${total} ${itemLabel} failed`;
        await setCopyProgress("failed", failureMessage);
        await ctx.event("error", "Copy job failed processing media", { total, copied, repointed, skipped, conflicts, failed, unavailable });
        throw new Error(failureMessage);
      }
    }

    const withCopyMutationLease = <T>(link: MediaLinkRow, destinationPath: string, mutation: () => Promise<T>): Promise<T> =>
      ctx.withLeaseDb(async (leaseDb) => {
        if (await isPathConfigurationBlocked(leaseDb)) {
          throw new Error("Managed storage paths changed before copy promotion");
        }
        if (!(await copyPathsRemainClaimed(link, destinationPath))) {
          throw new Error("Media paths changed after copy admission; queue the copy again");
        }
        return mutation();
      });
    let cancellationReported = false;
    // Files whose read failed; they are tried again after the others.
    let deferred: Array<DeferredCopy<MediaLinkRow>> = [];
    const readFailures = new ReadFailureStreak();
    let readPause: Promise<void> | null = null;
    // One pause at a time holds every lane of the job.
    const pauseAfterReadFailures = async () => {
      if (!readPause) {
        const pauseMs = readFailures.takePause();
        if (pauseMs === 0) return;
        readPause = (async () => {
          await setCopyProgress("preparing", `Reads from storage keep failing; pausing for ${minutesText(pauseMs)}`);
          await ctx.event("warn", "Reads from storage keep failing; the copy job is paused", { pauseSeconds: pauseMs / 1_000, waitingForRetry: deferred.length });
          await this.copyReadRetryWait(pauseMs, ctx.signal);
        })().finally(() => {
          readPause = null;
        });
      }
      await readPause;
    };
    const processLink = async (link: MediaLinkRow, tries = 1): Promise<void> => {
      await pauseAfterReadFailures();
      if (ctx.signal.aborted || (await ctx.isCancelled())) return;
      let linkUpdate: Partial<CopyProgressUpdate> | undefined;
      let activeOperationId: number | null = null;
      let filesystemMutationCompleted = false;
      current += 1;
      await setCopyProgress("preparing", "Preparing media copy", link);
      const destinationPath = copyDestinationPathForLink(link, paths, normalizedOptions.direction);
      if (!(await copyPathsRemainClaimed(link, destinationPath))) {
        conflicts += 1;
        await setCopyProgress("conflict", "Media paths changed after copy admission; queue the copy again", link);
        await ctx.event("warn", "Media paths changed after copy admission", { linkId: link.id, linkPath: link.linkPath, sourcePath: link.targetPath, destinationPath });
        return;
      }
      const sourceTitleRisk = evaluateSourceTitleRisk({ expectedTitle: link.itemName, sourcePath: link.targetPath });
      if (sourceTitleRisk.severity === "block" && !normalizedOptions.allowSourceTitleMismatch) {
        conflicts += 1;
        linkUpdate = {
          sourcePath: link.targetPath,
          linkPath: link.linkPath,
          sizeBytes: link.sizeBytes ?? undefined
        };
        await setCopyProgress("conflict", "Source title mismatch blocked copy", link, linkUpdate);
        await ctx.event("warn", "Source title mismatch blocked copy", {
          direction: normalizedOptions.direction,
          itemName: link.itemName,
          linkPath: link.linkPath,
          sourcePath: link.targetPath,
          risk: sourceTitleRisk
        });
        return;
      }
      if (sourceTitleRisk.severity === "block" && normalizedOptions.allowSourceTitleMismatch) {
        await ctx.event("warn", "Source title mismatch override accepted", {
          direction: normalizedOptions.direction,
          itemName: link.itemName,
          linkPath: link.linkPath,
          sourcePath: link.targetPath,
          risk: sourceTitleRisk
        });
      }
      if (sourceTitleRisk.severity === "warn") {
        await ctx.event("warn", "Source title risk warning", {
          direction: normalizedOptions.direction,
          itemName: link.itemName,
          linkPath: link.linkPath,
          sourcePath: link.targetPath,
          risk: sourceTitleRisk
        });
      }
      await ctx.event("info", "Copying media", {
        current,
        total,
        direction: normalizedOptions.direction,
        itemName: link.itemName,
        linkPath: link.linkPath,
        sourcePath: link.targetPath
      });

      let headerCheckedAt: string | null = null;
      try {
        // A file whose header check failed is not copied to local storage; one never checked is checked first.
        if (normalizedOptions.direction === "to_local") {
          const gate = await copyHeaderGate(this.db, link);
          if (gate.blocked) throw gate.header?.status === "retry" ? new StorageReadError(gate.blocked) : new Error(gate.blocked);
          if (gate.header?.status === "pass") {
            headerCheckedAt = gate.header.checkedAt;
            linkUpdate = { sourcePath: link.targetPath, linkPath: link.linkPath, sizeBytes: link.sizeBytes ?? undefined, headerCheckedAt };
            await setCopyProgress("preparing", "File header check passed", link, linkUpdate);
          }
        }
        let lastProgressEventKey: string | null = null;
        const localConflict =
          normalizedOptions.direction === "to_local"
            ? await copyLocalConflictForLink(this.db, link, paths, selectedDestinations)
            : null;
        if (localConflict && normalizedOptions.localConflictStrategy === "replace") {
          const expectedIdentities = cleanupPathsByLink.get(link.id) ?? new Map<string, CopyCleanupIdentity>();
          const unclaimedCandidates: CopyLocalConflictCandidate[] = [];
          for (const candidate of localConflict.candidates) {
            const candidatePath = path.resolve(candidate.filePath);
            if (!sameCopyCleanupIdentity(expectedIdentities.get(candidatePath), await copyCleanupIdentity(candidatePath))) unclaimedCandidates.push(candidate);
          }
          if (unclaimedCandidates.length > 0) {
            conflicts += 1;
            linkUpdate = {
              sourcePath: link.targetPath,
              destinationPath: localConflict.destinationPath,
              linkPath: link.linkPath,
              sizeBytes: link.sizeBytes ?? undefined
            };
            await setCopyProgress("conflict", "Local replacement candidates changed after copy admission; queue the copy again", link, linkUpdate);
            await ctx.event("warn", "Local replacement candidates changed after copy admission", {
              ...localConflict,
              unclaimedPaths: unclaimedCandidates.map((candidate) => candidate.filePath)
            });
            return;
          }
        }
        if (localConflict && !normalizedOptions.localConflictStrategy) {
          conflicts += 1;
          linkUpdate = {
            sourcePath: link.targetPath,
            destinationPath: localConflict.destinationPath,
            linkPath: link.linkPath,
            sizeBytes: link.sizeBytes ?? undefined
          };
          await setCopyProgress("conflict", "Existing local file requires copy resolution", link, linkUpdate);
          await ctx.event("warn", "Existing local file requires copy resolution", localConflict);
          return;
        }
        const previousCopySource =
          (await first(this.db.select().from(schema.copySources).where(eq(schema.copySources.destinationPath, destinationPath)).limit(1))) ?? null;
        const operation = await ctx.withLeaseDb((leaseDb) =>
          prepareCopyOperation(
            leaseDb,
            ctx.jobId,
            link,
            destinationPath,
            previousCopySource,
            normalizedOptions.localConflictStrategy
          )
        );
        activeOperationId = operation.id;
        let sourceExpectation: MediaExpectation | undefined;
        if (this.mediaExpectations) {
          try {
            sourceExpectation = await this.mediaExpectations(link);
          } catch (error) {
            await ctx.event("warn", "External media details were unavailable; size and runtime checks skipped", { itemName: link.itemName, error: errorMessage(error) });
          }
        }
        const releaseTransfer = await this.copyTransferLimiter.acquire(ctx.signal);
        let result: CopyMediaResult;
        try {
          result = await copyMediaLink(
            link,
            paths,
            normalizedOptions.direction,
            this.copyRunner,
            async (update) => {
              linkUpdate = headerCheckedAt ? { ...update, headerCheckedAt } : update;
              await setCopyProgress(update.stage, update.message, link, linkUpdate);
              if (update.stage === "copying" || (update.stage === "preparing" && !/retry/i.test(update.message))) return;
              const progressEventKey = `${update.stage}:${update.message}`;
              if (progressEventKey === lastProgressEventKey) return;
              lastProgressEventKey = progressEventKey;
              await ctx.event(
                "info",
                update.message,
                copyProgressPayload({
                  options: normalizedOptions,
                  current,
                  total,
                  copied,
                  repointed,
                  skipped,
                  conflicts,
                  failed,
                  alreadyCompleted,
                  remaining: Math.max(0, total - current),
                  stage: update.stage,
                  message: update.message,
                  link,
                  update: linkUpdate
                })
              );
            },
            copyBehavior,
            ctx.signal,
            normalizedOptions.localConflictStrategy,
            (update) => ctx.withLeaseDb((leaseDb) => updateCopyOperation(leaseDb, operation.id, update)),
            (mutation) => withCopyMutationLease(link, destinationPath, mutation),
            sourceExpectation,
            (candidate) => assertStorageMounted(this.db, paths, copyDestinationKind(normalizedOptions.direction), { nearPath: candidate })
          );
        } finally {
          releaseTransfer();
        }
        filesystemMutationCompleted = result.status === "copied" || result.status === "repointed";
        readFailures.succeeded();
        if (result.status === "copied") {
          await ctx.withLeaseDb((leaseDb) => commitCopyOperation(leaseDb, operation.id, link, result));
          copied += 1;
          linkUpdate = { ...(linkUpdate ?? {}), ...result };
          await setCopyProgress("done", result.message, link, linkUpdate);
          await ctx.event("info", copyBehavior.profile === "off" ? "Copy installed without verification" : "Verified copy installed", { ...result, itemName: link.itemName, ...(headerCheckedAt ? { headerCheckedAt } : {}) });
          if (result.warning) await ctx.event("warn", result.warning, { ...result, itemName: link.itemName });
          if (normalizedOptions.localConflictStrategy === "replace" && localConflict) {
            replacementCandidateEntries.set(link.id, {
              linkId: link.id,
              destinationPath: result.destinationPath,
              candidates: localConflict.candidates,
              expectedIdentities: cleanupPathsByLink.get(link.id) ?? new Map<string, CopyCleanupIdentity>()
            });
          }
        } else if (result.status === "repointed") {
          await ctx.withLeaseDb((leaseDb) => commitCopyOperation(leaseDb, operation.id, link, result));
          repointed += 1;
          linkUpdate = { ...(linkUpdate ?? {}), ...result };
          await setCopyProgress("done", result.message, link, linkUpdate);
          await ctx.event("info", "Symlink repointed to existing verified file", { ...result, itemName: link.itemName, ...(headerCheckedAt ? { headerCheckedAt } : {}) });
          if (result.warning) await ctx.event("warn", result.warning, { ...result, itemName: link.itemName });
          if (normalizedOptions.localConflictStrategy === "replace" && localConflict) {
            replacementCandidateEntries.set(link.id, {
              linkId: link.id,
              destinationPath: result.destinationPath,
              candidates: localConflict.candidates,
              expectedIdentities: cleanupPathsByLink.get(link.id) ?? new Map<string, CopyCleanupIdentity>()
            });
          }
        } else if (result.status === "conflict") {
          conflicts += 1;
          await ctx.withLeaseDb((leaseDb) => completeCopyOperationWithoutMutation(leaseDb, operation.id, result));
          linkUpdate = { ...(linkUpdate ?? {}), ...result };
          await setCopyProgress("conflict", result.message, link, linkUpdate);
          await ctx.event("warn", "Destination conflict; file was not overwritten", result);
        } else {
          skipped += 1;
          await ctx.withLeaseDb((leaseDb) => completeCopyOperationWithoutMutation(leaseDb, operation.id, result));
          linkUpdate = { ...(linkUpdate ?? {}), ...result };
          await setCopyProgress("skipped", result.message, link, linkUpdate);
          await ctx.event("info", "Copy skipped", result);
        }
      } catch (error: unknown) {
        if (error instanceof CopyReconciliationRequiredError || filesystemMutationCompleted) {
          const reconciliationError =
            error instanceof CopyReconciliationRequiredError
              ? error
              : new CopyReconciliationRequiredError(`Copy operation could not be committed after filesystem promotion: ${errorMessage(error)}`, { cause: error });
          if (activeOperationId) {
            await ctx.withLeaseDb((leaseDb) => requireCopyOperationReconciliation(leaseDb, activeOperationId!, reconciliationError.message));
          }
          throw reconciliationError;
        }
        if (await ctx.isCancelled()) {
          if (!cancellationReported) {
            cancellationReported = true;
            await setCopyProgress("cancelled", "Copy job termination requested", link, linkUpdate);
            await ctx.event("warn", "Copy job termination requested; active copies were stopped before promotion", {
              direction: normalizedOptions.direction,
              itemName: link.itemName,
              linkPath: link.linkPath,
              sourcePath: link.targetPath
            });
          }
          return;
        }
        if (ctx.signal.aborted) throw (ctx.signal.reason instanceof Error ? ctx.signal.reason : error);
        const readFailed = isStorageReadFailure(error);
        if (readFailed) readFailures.failed();
        const retryLater = readFailed && tries <= copyReadRetryDelaysMs.length;
        const message = readFailed && tries > 1 ? `Storage could not deliver the whole file in ${tries} tries; part of it may be missing. Last error: ${errorMessage(error)}` : errorMessage(error);
        // Recorded as failed either way, so a job that stops before the next try still shows it.
        if (activeOperationId && !filesystemMutationCompleted) {
          await ctx.withLeaseDb((leaseDb) => failCopyOperation(leaseDb, activeOperationId!, message));
        }
        if (retryLater) {
          deferred.push({ item: link, tries, failedAt: Date.now() });
          current -= 1;
          await setCopyProgress("preparing", "A read from storage failed; this file is tried again later", link);
          await ctx.event("warn", "A read from storage failed; this file is tried again later in this job", {
            direction: normalizedOptions.direction,
            mediaLinkId: link.id,
            copyOperationId: activeOperationId,
            itemName: link.itemName,
            linkPath: link.linkPath,
            sourcePath: link.targetPath,
            error: errorMessage(error)
          });
          return;
        }
        failed += 1;
        await setCopyProgress("failed", message, link);
        await ctx.event("error", message, {
          direction: normalizedOptions.direction,
          mediaLinkId: link.id,
          copyOperationId: activeOperationId,
          itemName: link.itemName,
          linkPath: link.linkPath,
          sourcePath: link.targetPath
        });
      }
    };

    await runKeyedPool(
      links,
      this.concurrency.copyFileConcurrency,
      (link) => String(link.id),
      async (link) => {
        await processLink(link);
        await reportCopiedTitles([link]);
      },
      () => !ctx.signal.aborted
    );
    while (deferred.length > 0 && !ctx.signal.aborted) {
      const round = deferred;
      deferred = [];
      const files = round.length === 1 ? "1 file" : `${round.length} files`;
      const waitMs = copyReadRetryWaitMs(round, Date.now());
      if (waitMs > 0) {
        await setCopyProgress("preparing", `Waiting ${minutesText(waitMs)} before trying ${files} again whose read failed`);
        await this.copyReadRetryWait(waitMs, ctx.signal);
      }
      if (ctx.signal.aborted || (await ctx.isCancelled())) break;
      await ctx.event("info", "Trying files again whose read failed", { files: round.length });
      await runKeyedPool(
        round,
        this.concurrency.copyFileConcurrency,
        ({ item }) => String(item.id),
        async ({ item, tries }) => {
          await processLink(item, tries + 1);
          await reportCopiedTitles([item]);
        },
        () => !ctx.signal.aborted
      );
    }

    const cancelled = await ctx.isCancelled();
    if (!cancelled && ctx.signal.aborted) {
      throw (ctx.signal.reason instanceof Error ? ctx.signal.reason : new WorkerShutdownError());
    }
    const rollbackCancelledCopy = async () => {
      await setCopyProgress("cancelled", "Rolling back completed copy changes");
      const { rolledBack, warnings } = await rollbackDurableCopyOperations(this.db, ctx.jobId, paths, ctx);
      copied = resumedCopied;
      repointed = resumedRepointed;
      for (const warning of warnings) {
        await ctx.event("warn", warning);
      }
      await ctx.event("warn", "Copy job terminated; completed copy changes rolled back", { rolledBack, warnings });
    };
    // Reading every library link takes a while on a large library, so it happens once, before the final transaction.
    let sourceGuard: SourceDeleteGuard | null = null;
    // What uses the local files a copy replaced, or why that is not known.
    let replacedInUse: ExtraSymlinks | string = "the library's symlinks were not read";
    const readLinksBeforeDeletes = async () => {
      const deletesSources = normalizedOptions.deleteRemoteSource === true && normalizedOptions.direction === "to_local" && copyBehavior.byteCompare;
      if (deletesSources) sourceGuard = await sourceDeleteGuard(this.db, paths, ctx.signal);
      // Where the links lead decides which previous local files are still in use as well.
      if (replacementCandidateEntries.size > 0) {
        try {
          await followLinksBeforeDeleting(this.db, paths, ctx.signal);
          replacedInUse = await extraSymlinksForPurge(this.db, paths);
        } catch (error: unknown) {
          replacedInUse = errorMessage(error);
        }
      }
      // A worker that is stopping has not learned anything about the files: the job runs again and deletes them then.
      if (ctx.signal.aborted && !(await ctx.isCancelled())) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new WorkerShutdownError();
      if (!deletesSources || sourceGuard?.problem) return;
      const deleting = await this.db
        .select({ id: schema.copyOperations.id })
        .from(schema.copyOperations)
        .where(and(eq(schema.copyOperations.jobId, ctx.jobId), eq(schema.copyOperations.stage, "committed"), inArray(schema.copyOperations.resultStatus, ["copied", "repointed"])));
      await setSourceDeletePending(this.db, deleting.map((operation) => operation.id), true);
    };
    // Copies that finished stay installed when a job fails on other items, so their replaced local
    // files and displaced backups are finalized either way. Only a terminated job rolls everything back.
    const finalizeCompletedCopies = async (leaseDb: DbExecutor) => {
      const finalizationWarnings: string[] = [];
      const committedOperations = await leaseDb
        .select()
        .from(schema.copyOperations)
        .where(and(eq(schema.copyOperations.jobId, ctx.jobId), eq(schema.copyOperations.stage, "committed")));
      for (const entry of replacementCandidateEntries.values()) {
        try {
          const installed = committedOperations.find((operation) => operation.mediaLinkId === entry.linkId);
          if (!installed) throw new Error("the copy that replaces them is not recorded");
          if (typeof replacedInUse === "string") throw new Error(replacedInUse);
          await assertCopyInstalled(leaseDb, paths, installed);
          const { removed, keptInUse } = await removeLocalConflictCandidates(
            leaseDb,
            paths,
            entry.candidates,
            entry.destinationPath,
            entry.expectedIdentities,
            entry.linkId,
            selectedDestinations,
            replacedInUse
          );
          if (removed.length > 0) {
            await leaseDb.insert(schema.jobEvents).values({
              jobId: ctx.jobId,
              timestamp: nowIso(),
              level: "info",
              message: "Replaced previous local files",
              data: JSON.stringify({ linkId: entry.linkId, removed })
            });
          }
          for (const kept of keptInUse) {
            finalizationWarnings.push(`Kept previous local file ${kept.filePath}: still linked from ${kept.sections.join(", ")}`);
          }
        } catch (error: unknown) {
          finalizationWarnings.push(`Could not remove every previous local file for media #${entry.linkId}: ${errorMessage(error)}`);
        }
      }

      const operationsWithBackups = committedOperations.filter((operation) => Boolean(operation.displacedPath));
      for (const operation of operationsWithBackups) {
        try {
          if (operation.localConflictStrategy === "replace") {
            await assertCopyInstalled(leaseDb, paths, operation);
            const rootType = copyOperationDestinationRoot(operation, paths);
            await removeJournalFile(
              rootType === "local" ? paths.localDir : paths.remoteDir,
              operation.displacedPath,
              operation.displacedIdentity,
              "Displaced destination backup"
            );
          }
          await leaseDb
            .update(schema.copyOperations)
            .set({ displacedPath: null, displacedIdentity: null, updatedAt: nowIso() })
            .where(eq(schema.copyOperations.id, operation.id));
        } catch (error: unknown) {
          finalizationWarnings.push(`Could not finalize displaced backup for copy operation #${operation.id}: ${errorMessage(error)}`);
        }
      }
      if (normalizedOptions.deleteRemoteSource && normalizedOptions.direction === "to_local") {
        if (!copyBehavior.byteCompare) {
          finalizationWarnings.push("Remote sources were kept because this copy ran without byte comparison");
        } else {
          for (const operation of committedOperations) {
            if (operation.resultStatus !== "copied" && operation.resultStatus !== "repointed") continue;
            let settled = true;
            try {
              if (!sourceGuard) throw new Error("the library's symlinks were not read");
              const removed = await deleteVerifiedRemoteSource(leaseDb, paths, operation, sourceGuard);
              if (removed) {
                await leaseDb.insert(schema.jobEvents).values({
                  jobId: ctx.jobId,
                  timestamp: nowIso(),
                  level: "info",
                  message: "Deleted remote source after verified copy",
                  data: JSON.stringify({ sourcePath: operation.sourcePath, destinationPath: operation.destinationPath })
                });
              }
            } catch (error: unknown) {
              finalizationWarnings.push(`Kept remote source ${operation.sourcePath}: ${errorMessage(error)}`);
              settled = !(error instanceof SetAsideUnsettledError);
            }
            if (settled) await setSourceDeletePending(leaseDb, [operation.id], false);
          }
        }
      }
      for (const warning of finalizationWarnings) {
        await leaseDb.insert(schema.jobEvents).values({ jobId: ctx.jobId, timestamp: nowIso(), level: "warn", message: warning, data: "{}" });
      }
    };
    if (cancelled) await rollbackCancelledCopy();
    if (!cancelled && failed > 0) {
      const itemLabel = total === 1 ? "media item" : "media items";
      const completed = copied + repointed + skipped + conflicts;
      const partialFailure = completed > 0;
      const failureMessage = partialFailure ? `Copy job partially failed: ${failed} of ${total} ${itemLabel} failed` : `Copy job failed: ${failed} of ${total} ${itemLabel} failed`;
      await setCopyProgress(partialFailure ? "partially_failed" : "failed", failureMessage);
      await ctx.event(partialFailure ? "warn" : "error", partialFailure ? "Copy job partially failed processing media" : "Copy job failed processing media", {
        total,
        copied,
        repointed,
        skipped,
        conflicts,
        failed,
        unavailable
      });
      if (copied + repointed > 0) {
        await setCopyProgress("symlinking", "Finalizing replacements for completed copies");
        await readLinksBeforeDeletes();
        await ctx.withLeaseDb(finalizeCompletedCopies);
      }
      await setCopyProgress(partialFailure ? "partially_failed" : "failed", failureMessage);
      if (partialFailure) throw new PartialJobFailureError(failureMessage);
      throw new Error(failureMessage);
    }
    if (!cancelled) {
      if (replacementCandidateEntries.size > 0) {
        await setCopyProgress("symlinking", "Finalizing previous local-file replacements");
      }
      await setCopyProgress("completed", links.length === 0 && alreadyCompleted === 0 ? "No matching media found" : "Copy job finished");
      await ctx.event("info", "Copy job finished processing media", { total, copied, repointed, skipped, conflicts, failed, unavailable });
      if (copied + repointed > 0) await readLinksBeforeDeletes();
      const finalized = await ctx.finishCompletedIsolated(finalizeCompletedCopies);
      if (finalized) return;
      await rollbackCancelledCopy();
    }
    await setCopyProgress("cancelled", "Copy job terminated");
    await ctx.event("warn", "Copy job terminated", { total, copied, repointed, skipped, conflicts, failed, unavailable });
  }
}
