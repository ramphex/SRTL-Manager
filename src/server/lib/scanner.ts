import fs from "node:fs/promises";
import type { Dir, Dirent } from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { assertTitlesNotLostWithSection, countOf, emptiedSection, EmptiedSectionsError, sectionLinksOf, type SectionLinks } from "./linkDrops";
import { isInStorage, linkTargetState, pruneLinkTargetStates, recordLinkTargetStates, storageRootsOf, type LinkTargetState, type StorageRoot } from "./linkTargets";
import { and, count, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { dbAll, dbGet, first, getSectionSettings, nowIso, type Db } from "../db/database";
import * as schema from "../db/schema";
import { inferSectionContentType } from "../../shared/sections";
import { getStoragePolicyLookup, resolveUnplacedStoragePolicies, storagePolicyFor, storagePolicyKey } from "./storagePolicies";
import { applyPendingOnboardingPolicy } from "./onboarding";
import { applyDefaultPoliciesToNewTitles, type DefaultPolicyTitle } from "./defaultPolicy";
import { holdingFolderName, isCoveredByPath, isMediaFile, isPathInside, safeRelativePath } from "./media";
import { assertReadableRegularFile, openFolderWithTimeout, withFilesystemTimeout } from "./filesystemSafety";
import { confirmOpenable } from "./openCheck";
import { reconcileStorageFilePolicies } from "./storageFilePolicies";
import { effectiveIntegrity } from "./mediaIntegrity";
import { matchesNormalizedSearch, searchPrefilter } from "./textSearch";
import { parseSearchQuery, type SearchTerm } from "../../shared/search";
import { assessLocalIntegrity, integrityStateEqual, integrityStateOf, type ZeroSampler } from "./storageIntegrity";
import { headerCheckDue, headerQueueRoots, headerStateOf, linkedStorageFileIds, recordHeaderResults, syncHeaderQueueWithLinks, type ScanLinkCoverage } from "./headerChecks";
import type { HeaderCheckResult } from "./fileHeaders";
import type {
  InventorySummary,
  LinkDrop,
  InventoryScanTimestamps,
  LinkKind,
  MediaLinkRow,
  MediaLinksPage,
  MediaLinkTreeKindFilter,
  MediaLinkTree,
  MediaLinkTreeNode,
  PathsSettings,
  ScanOptions,
  ScanTitleScope,
  SectionContentType,
  SectionSettings,
  SectionSummary,
  StoragePolicyKind,
  StorageFileRow,
  StorageFileTree,
  StorageFileTreeNode,
  StorageRootType
} from "../../shared/types";

type StoragePolicyLookup = Map<string, StoragePolicyKind>;

export interface ClassifiedLink {
  section: string;
  itemName: string;
  relativePath: string;
  linkPath: string;
  targetPath: string;
  kind: LinkKind;
  targetExists: boolean;
  isMedia: boolean;
  storagePolicy: StoragePolicyKind;
  resolvedStorageFileId?: number | null;
  sizeBytes: number | null;
  targetMtimeMs: number | null;
  targetAllocatedBytes?: number | null;
  targetReadError: string | null;
  /** Where a target inside a storage location really leads; unset for one outside both. */
  targetState?: LinkTargetState;
}

export interface ClassifiedStorageFile {
  rootType: StorageRootType;
  rootPath: string;
  section: string;
  itemName: string;
  relativePath: string;
  filePath: string;
  storagePolicy: StoragePolicyKind;
  sizeBytes: number;
  mtimeMs: number;
  allocatedBytes: number | null;
}

export interface StorageScanIssue {
  rootType: StorageRootType;
  rootPath: string;
  directoryPath: string;
  relativePath: string;
  message: string;
  attempts: number;
}

/** A remote file the walk listed but could not open. */
export interface UnreadableStorageFile {
  filePath: string;
  relativePath: string;
  message: string;
  // True when opening it kept failing for a reason other than "not found": its inventory row is left as it was.
  keptPreviousState: boolean;
}

export interface ScanResult {
  options: ScanOptions;
  links: ClassifiedLink[];
  storageFiles: ClassifiedStorageFile[];
  reconciledStorageFiles: ClassifiedStorageFile[];
  storageScanIssues: StorageScanIssue[];
  // Remote files that were listed but could not be opened. They are not counted as present. Absent on results built elsewhere.
  unreadableStorageFiles?: UnreadableStorageFile[];
  // Top-most storage folders whose subtree holds no media file; the walk root and section roots are never included.
  leftoverFolders: LeftoverFolder[];
  summaries: SectionSummary[];
  inventory: InventorySummary;
}

export interface ScanActivity {
  phase: "discovering_symlinks" | "checking_symlinks";
  currentSection: string;
  discoveredLinks: number;
  checkedLinks: number;
  completedWorkUnits: number;
  totalWorkUnits: number;
  message: string;
}

export type ScanActivityReporter = (activity: ScanActivity) => Promise<void>;

export const defaultScanOptions: ScanOptions = {
  scanSymlinks: true,
  scanLocal: false,
  scanRemote: false
};

const maxSymlinkDiscoveryPasses = 2;
// Target checks are network round trips on NFS and FUSE, so a few run at once.
const symlinkCheckConcurrency = 12;

export interface RequiredStorageRoot {
  rootType: StorageRootType;
  // Current inventory an unmounted root would wrongly turn into broken symlinks or missing files.
  links: number;
  files: number;
}

export async function classifySymlink(
  linkPath: string,
  sectionRoot: string,
  paths: PathsSettings,
  section: string,
  storagePolicies: StoragePolicyLookup,
  verifyTargetReadability = false,
  storageRoots?: StorageRoot[]
): Promise<ClassifiedLink> {
  const rawTargetPath = await withFilesystemTimeout(fs.readlink(linkPath), `Symlink target read for ${linkPath}`);
  const targetPath = path.isAbsolute(rawTargetPath) ? rawTargetPath : path.resolve(path.dirname(linkPath), rawTargetPath);
  const relativePath = safeRelativePath(sectionRoot, linkPath);
  const [itemName] = relativePath.split(path.sep);
  const media = isMediaFile(linkPath) || isMediaFile(targetPath);
  const targetRootType: StorageRootType | "other" = isPathInside(paths.remoteDir, targetPath) ? "remote" : isPathInside(paths.localDir, targetPath) ? "local" : "other";
  let targetExists = false;
  let sizeBytes: number | null = null;
  let targetMtimeMs: number | null = null;
  let targetAllocatedBytes: number | null = null;
  let targetReadError: string | null = null;

  const attempts = targetRootType === "remote" ? (verifyTargetReadability ? 3 : 2) : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      if (verifyTargetReadability && media && targetRootType !== "other") {
        const snapshot = await assertReadableRegularFile(targetPath, `Symlink target ${targetPath}`, { attempts: 1, timeoutMs: 5_000 });
        sizeBytes = snapshot.size;
        targetMtimeMs = Math.trunc(snapshot.mtimeMs);
        targetAllocatedBytes = snapshot.blocks * 512;
      } else {
        const stat = await withFilesystemTimeout(fs.stat(targetPath), `Target check for ${targetPath}`);
        sizeBytes = stat.isFile() ? stat.size : null;
        targetMtimeMs = Math.trunc(stat.mtimeMs);
        targetAllocatedBytes = stat.isFile() ? stat.blocks * 512 : null;
      }
      targetExists = true;
      targetReadError = null;
      break;
    } catch (error) {
      targetExists = false;
      targetReadError = verifyTargetReadability ? describeError(error) : null;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, verifyTargetReadability ? 350 : 100));
    }
  }

  // Asked right after the target itself was read, so the answer mostly comes from the system's cache.
  const targetState = storageRoots && isInStorage(targetPath, storageRoots) ? await linkTargetState(targetPath, storageRoots) : undefined;

  let kind: LinkKind;
  if (!media) {
    kind = "non_media";
  } else if (!targetExists) {
    kind = "broken";
  } else if (targetRootType === "remote") {
    kind = "remote";
  } else if (targetRootType === "local") {
    kind = "local";
  } else {
    kind = "other";
  }

  const storagePolicy = storagePolicyFor(storagePolicies, section, itemName || "");
  return {
    section,
    itemName: itemName || path.basename(linkPath),
    relativePath,
    linkPath,
    targetPath,
    kind,
    targetExists,
    isMedia: media,
    storagePolicy,
    sizeBytes,
    targetMtimeMs,
    targetAllocatedBytes,
    targetReadError,
    ...(targetState ? { targetState } : {})
  };
}

async function assertReadableDirectory(root: string, label: string): Promise<void> {
  let stat;
  try {
    stat = await withFilesystemTimeout(fs.stat(root), `Inspection of ${label}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is unavailable: ${root} (${message})`, { cause: error });
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} is not a directory: ${root}`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function symlinkChangedSinceDiscovery(linkPath: string, error: unknown): Promise<boolean> {
  if (isMissingPathError(error)) return true;
  if ((error as NodeJS.ErrnoException | null)?.code !== "EINVAL") return false;

  try {
    const stat = await withFilesystemTimeout(fs.lstat(linkPath), `Rechecking changed symlink ${linkPath}`);
    return !stat.isSymbolicLink();
  } catch (inspectionError) {
    if (isMissingPathError(inspectionError)) return true;
    throw inspectionError;
  }
}

type ScanCancellationCheck = () => Promise<boolean>;

async function throwIfScanCancelled(isCancelled?: ScanCancellationCheck): Promise<void> {
  if (isCancelled && (await isCancelled())) throw new Error("Job terminated");
}

interface DirectoryListing {
  entries: Dirent[];
  error: unknown;
}

// FUSE mounts can fail partway through a large listing, so entries read before an error are kept.
async function readDirectoryEntries(dir: string, label: string, enough?: (entries: Dirent[]) => boolean): Promise<DirectoryListing> {
  const entries: Dirent[] = [];
  let handle: Dir | null = null;
  try {
    handle = await openFolderWithTimeout(dir, `${label} ${dir}`);
    for (;;) {
      const entry = await withFilesystemTimeout(handle.read(), `${label} ${dir}`);
      if (!entry) break;
      entries.push(entry);
      if (enough?.(entries)) break;
    }
    return { entries, error: null };
  } catch (error) {
    return { entries, error };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** How many of these folders or symlinks lead to one of the targets by a symlink in them. */
async function countEntriesLinkingTo(directory: string, entries: Dirent[], targets: ReadonlySet<string>, isCancelled?: ScanCancellationCheck): Promise<number> {
  let found = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(symlinkCheckConcurrency, entries.length) }, async () => {
      while (next < entries.length) {
        const entry = entries[next++]!;
        const entryPath = path.join(directory, entry.name);
        // One that cannot be read is not counted; the title it may hold then stays missing.
        const linkPaths = entry.isDirectory() ? await walkSymlinks(entryPath, isCancelled).catch(() => []) : [entryPath];
        await throwIfScanCancelled(isCancelled);
        for (const linkPath of linkPaths) {
          const target = await withFilesystemTimeout(fs.readlink(linkPath), `Reading symlink ${linkPath}`).catch(() => null);
          if (target === null || !targets.has(path.resolve(path.dirname(linkPath), target))) continue;
          found += 1;
          break;
        }
      }
    })
  );
  return found;
}

/** Every symlink under a folder. Fails when any part of it cannot be read. */
export async function walkSymlinks(
  root: string,
  isCancelled?: ScanCancellationCheck,
  onSymlinkDiscovered?: (linkPath: string) => Promise<void> | undefined
): Promise<string[]> {
  const links: string[] = [];
  async function walk(dir: string, required: boolean): Promise<void> {
    await throwIfScanCancelled(isCancelled);
    let entries: Dirent[];
    try {
      entries = await withFilesystemTimeout(fs.readdir(dir, { withFileTypes: true }), `Reading symlink directory ${dir}`);
    } catch (error) {
      if (!required && isMissingPathError(error)) return;
      throw error;
    }
    for (const entry of entries) {
      await throwIfScanCancelled(isCancelled);
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        links.push(fullPath);
        const progressUpdate = onSymlinkDiscovered?.(fullPath);
        if (progressUpdate) await progressUpdate;
      } else if (entry.isDirectory()) {
        await walk(fullPath, false);
      }
    }
  }
  await walk(root, true);
  return links;
}

interface StorageWalkFailure {
  directoryPath: string;
  error: unknown;
}

export interface LeftoverFolder {
  rootType: StorageRootType;
  dirPath: string;
  relativePath: string;
  fileCount: number;
  totalBytes: number;
  newestMtimeMs: number;
}

interface StorageWalkResult {
  files: ClassifiedStorageFile[];
  failedDirectories: StorageWalkFailure[];
  leftoverFolders: LeftoverFolder[];
}

// A directory subtree with no media file in it; null stands for a subtree that has media or could not be fully read.
interface LeftoverCandidate {
  dirPath: string;
  files: string[];
  children: LeftoverCandidate[];
}

function candidatePaths(candidate: LeftoverCandidate): { directories: string[]; files: string[] } {
  const directories = [candidate.dirPath];
  const files = [...candidate.files];
  for (const child of candidate.children) {
    const nested = candidatePaths(child);
    directories.push(...nested.directories);
    files.push(...nested.files);
  }
  return { directories, files };
}

async function walkStorageFilesCollecting(
  root: string,
  rootType: StorageRootType,
  storageRoot: string,
  isCancelled?: ScanCancellationCheck,
  unreportableDirectories: ReadonlySet<string> = new Set()
): Promise<StorageWalkResult> {
  const files: ClassifiedStorageFile[] = [];
  const failedDirectories: StorageWalkFailure[] = [];
  const leftoverFolders: LeftoverFolder[] = [];
  const unreportable = new Set([path.resolve(root), path.resolve(storageRoot), ...[...unreportableDirectories].map((directory) => path.resolve(directory))]);

  // Non-media files are only statted once a subtree is known to hold no media, which saves NFS round trips.
  async function report(candidate: LeftoverCandidate): Promise<void> {
    if (unreportable.has(path.resolve(candidate.dirPath))) {
      for (const child of candidate.children) await report(child);
      return;
    }
    const { directories, files: candidateFiles } = candidatePaths(candidate);
    let totalBytes = 0;
    let newestMtimeMs = 0;
    try {
      for (const entryPath of [...directories, ...candidateFiles]) {
        await throwIfScanCancelled(isCancelled);
        const stat = await withFilesystemTimeout(fs.lstat(entryPath), `Reading leftover folder entry ${entryPath}`);
        if (!stat.isFile() && !stat.isDirectory()) return;
        if (stat.isFile()) totalBytes += stat.size;
        newestMtimeMs = Math.max(newestMtimeMs, Math.trunc(stat.mtimeMs));
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Job terminated") throw error;
      return;
    }
    leftoverFolders.push({
      rootType,
      dirPath: candidate.dirPath,
      relativePath: safeRelativePath(storageRoot, candidate.dirPath),
      fileCount: candidateFiles.length,
      totalBytes,
      newestMtimeMs
    });
  }

  async function walk(dir: string): Promise<LeftoverCandidate | null> {
    await throwIfScanCancelled(isCancelled);
    const listing = await readDirectoryEntries(dir, "Reading storage directory");
    const entries = listing.entries;
    // A partial listing still contributes the files it found, but the folder stays unscanned so nothing under it is marked missing.
    if (listing.error) {
      failedDirectories.push({ directoryPath: dir, error: listing.error });
      if (entries.length === 0) return null;
    }

    let hasMedia = Boolean(listing.error);
    const directFiles: string[] = [];
    const children: LeftoverCandidate[] = [];
    for (const entry of entries) {
      await throwIfScanCancelled(isCancelled);
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Purged orphans waiting out their holding period are not part of the library.
        if (entry.name === holdingFolderName) continue;
        const child = await walk(fullPath);
        if (child) children.push(child);
        else hasMedia = true;
      } else if (entry.isFile() && isMediaFile(fullPath)) {
        hasMedia = true;
        try {
          const stat = await withFilesystemTimeout(fs.stat(fullPath), `Reading storage file ${fullPath}`);
          files.push({
            rootType,
            rootPath: storageRoot,
            section: "",
            itemName: "",
            relativePath: safeRelativePath(storageRoot, fullPath),
            filePath: fullPath,
            storagePolicy: "unassigned",
            sizeBytes: stat.size,
            mtimeMs: Math.trunc(stat.mtimeMs),
            allocatedBytes: stat.blocks * 512
          });
        } catch (error) {
          failedDirectories.push({ directoryPath: dir, error });
        }
      } else if (entry.isFile()) {
        directFiles.push(fullPath);
      } else {
        // Symlinks and special files may be someone else's data, so the folder is never reported.
        hasMedia = true;
      }
    }

    if (!hasMedia) return { dirPath: dir, files: directFiles, children };
    for (const child of children) await report(child);
    return null;
  }

  const rootCandidate = await walk(root);
  if (rootCandidate) await report(rootCandidate);
  return { files, failedDirectories, leftoverFolders };
}

function uniqueStorageFiles(files: ClassifiedStorageFile[]): ClassifiedStorageFile[] {
  return [...new Map(files.map((file) => [file.filePath, file])).values()];
}

interface StorageWalkWithIssues {
  files: ClassifiedStorageFile[];
  issues: StorageScanIssue[];
  leftoverFolders: LeftoverFolder[];
}

// Directories that fail to read are retried once at the end; files under ones that still fail are never marked missing.
async function walkStorageFilesWithRetry(
  root: string,
  rootType: StorageRootType,
  storageRoot: string,
  isCancelled?: ScanCancellationCheck,
  unreportableDirectories: ReadonlySet<string> = new Set()
): Promise<StorageWalkWithIssues> {
  const firstPass = await walkStorageFilesCollecting(root, rootType, storageRoot, isCancelled, unreportableDirectories);
  const files = [...firstPass.files];
  const leftoverFolders = [...firstPass.leftoverFolders];
  const failureAttempts = new Map<string, { error: unknown; attempts: number }>();

  for (const failure of firstPass.failedDirectories) {
    const existing = failureAttempts.get(failure.directoryPath);
    failureAttempts.set(failure.directoryPath, { error: failure.error, attempts: (existing?.attempts ?? 0) + 1 });
  }

  for (const failure of firstPass.failedDirectories) {
    await throwIfScanCancelled(isCancelled);
    const retry = await walkStorageFilesCollecting(failure.directoryPath, rootType, storageRoot, isCancelled, unreportableDirectories);
    files.push(...retry.files);
    leftoverFolders.push(...retry.leftoverFolders);

    const retryFailurePaths = new Set<string>();
    for (const retryFailure of retry.failedDirectories) {
      retryFailurePaths.add(retryFailure.directoryPath);
      const existing = failureAttempts.get(retryFailure.directoryPath);
      failureAttempts.set(retryFailure.directoryPath, { error: retryFailure.error, attempts: (existing?.attempts ?? 0) + 1 });
    }

    if (!retryFailurePaths.has(failure.directoryPath)) {
      failureAttempts.delete(failure.directoryPath);
    }
  }

  const issues = [...failureAttempts.entries()].map(([directoryPath, issue]) => ({
    rootType,
    rootPath: storageRoot,
    directoryPath,
    relativePath: safeRelativePath(storageRoot, directoryPath),
    message: describeError(issue.error),
    attempts: issue.attempts
  }));

  // Nothing at or around a directory that stayed unreadable is reported as a leftover.
  const safeLeftovers = [...new Map(leftoverFolders.map((folder) => [folder.dirPath, folder])).values()].filter(
    (folder) => !issues.some((issue) => isPathInside(folder.dirPath, issue.directoryPath) || isPathInside(issue.directoryPath, folder.dirPath))
  );
  return { files: uniqueStorageFiles(files), issues, leftoverFolders: safeLeftovers };
}

function scanSections(settings: SectionSettings, selectedSections: string[] | undefined): string[] {
  if (!selectedSections) return settings.sections;
  const requested = new Set(selectedSections);
  return settings.sections.filter((section) => requested.has(section));
}

function scanSymlinkSections(settings: SectionSettings, options: ScanOptions): string[] {
  return scanSections(settings, options.symlinkSections ?? options.sections);
}

function scanLocalSections(settings: SectionSettings, options: ScanOptions): string[] {
  return scanSections(settings, options.localSections ?? options.sections);
}

function scanTitleScopeKey(section: string, itemName: string): string {
  return `${section}\0${itemName}`;
}

function scanTitleScopesBySection(scopes: ScanTitleScope[] | undefined): Map<string, string[]> | null {
  if (!scopes?.length) return null;
  const titlesBySection = new Map<string, string[]>();
  for (const scope of scopes) {
    const titles = titlesBySection.get(scope.section) ?? [];
    titles.push(scope.itemName);
    titlesBySection.set(scope.section, titles);
  }
  return titlesBySection;
}

function scopedSectionSettings(settings: SectionSettings, sections: string[]): SectionSettings {
  return {
    sections,
    sectionTitles: settings.sectionTitles,
    sectionTypes: settings.sectionTypes
  };
}

async function directoryExists(root: string): Promise<boolean> {
  try {
    const stat = await withFilesystemTimeout(fs.stat(root), `Inspecting directory ${root}`);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function optionalReadableDirectory(root: string, label: string): Promise<boolean> {
  try {
    const stat = await withFilesystemTimeout(fs.stat(root), `Inspection of ${label}`);
    if (!stat.isDirectory()) throw new Error(`${label} is not a directory: ${root}`);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is unavailable: ${root} (${message})`, { cause: error });
  }
}

async function walkLocalStorageFilesForSections(
  root: string,
  sections: string[],
  configuredSections: string[],
  isCancelled?: ScanCancellationCheck
): Promise<StorageWalkWithIssues> {
  await assertReadableDirectory(root, "Local storage root");
  const sectionRoots = new Set(configuredSections.map((section) => path.join(root, section)));
  if (sections.length === 0) return walkStorageFilesWithRetry(root, "local", root, isCancelled, sectionRoots);

  const result: StorageWalkWithIssues = { files: [], issues: [], leftoverFolders: [] };
  for (const section of sections) {
    await throwIfScanCancelled(isCancelled);
    const sectionRoot = path.join(root, section);
    if (await directoryExists(sectionRoot)) {
      const sectionScan = await walkStorageFilesWithRetry(sectionRoot, "local", root, isCancelled, sectionRoots);
      result.files.push(...sectionScan.files);
      result.issues.push(...sectionScan.issues);
      result.leftoverFolders.push(...sectionScan.leftoverFolders);
    }
  }
  return result;
}

export function storageRootUnavailableMessage(root: string, required: RequiredStorageRoot, error: unknown): string {
  const consequences = [
    ...(required.links > 0 ? [`${required.links.toLocaleString()} ${required.rootType} ${required.links === 1 ? "symlink isn't" : "symlinks aren't"} marked broken`] : []),
    ...(required.files > 0 ? [`${required.files.toLocaleString()} ${required.files === 1 ? "file isn't" : "files aren't"} marked missing`] : [])
  ];
  const label = required.rootType === "local" ? "Local" : "Remote";
  const state = error ? `is unreadable (${describeError(error)})` : "looks unmounted or empty";
  return `${label} storage at ${root} ${state}; scan stopped so ${consequences.join(" and ") || "inventory isn't changed"}`;
}

// An unmounted NFS share or FUSE mount usually leaves an empty or unreadable mount point behind.
// One real entry proves the mount is there; later read errors are handled by the walk itself.
/**
 * Whether a storage root looks mounted: it lists at least one entry other than the holding area. Read-only. Used before
 * broken links are listed or removed, since an unmounted root makes every link into it look broken.
 */
export async function storageRootLooksMounted(root: string): Promise<{ mounted: boolean; reason: string | null }> {
  if (!root) return { mounted: false, reason: "The path is not set." };
  const isLibraryEntry = (entry: Dirent) => entry.name !== holdingFolderName;
  const listing = await readDirectoryEntries(root, "Checking storage mount", (entries) => entries.some(isLibraryEntry));
  if (listing.entries.some(isLibraryEntry)) return { mounted: true, reason: null };
  return { mounted: false, reason: listing.error ? `It could not be read (${describeError(listing.error)}).` : "It is empty." };
}

async function assertStorageRootMounted(paths: PathsSettings, required: RequiredStorageRoot): Promise<void> {
  const root = required.rootType === "local" ? paths.localDir : paths.remoteDir;
  const isLibraryEntry = (entry: Dirent) => entry.name !== holdingFolderName;
  const listing = await readDirectoryEntries(root, `Checking ${required.rootType} storage mount`, (entries) => entries.some(isLibraryEntry));
  if (listing.entries.some(isLibraryEntry)) return;
  throw new Error(storageRootUnavailableMessage(root, required, listing.error));
}

export async function scanLibrary(
  paths: PathsSettings,
  settings: SectionSettings,
  storagePolicies: StoragePolicyLookup,
  options: ScanOptions = defaultScanOptions,
  isCancelled?: ScanCancellationCheck,
  onProgress?: ScanActivityReporter,
  requiredStorageRoots: RequiredStorageRoot[] = [],
  linksBefore: ReadonlyMap<string, SectionLinks> = new Map(),
  linkTargetsBefore: (section: string) => Promise<ReadonlySet<string>> = async () => new Set()
): Promise<ScanResult> {
  const assertRequiredStorageRootsMounted = async () => {
    for (const required of requiredStorageRoots) await assertStorageRootMounted(paths, required);
  };
  await assertRequiredStorageRootsMounted();
  const links: ClassifiedLink[] = [];
  const storageFiles: ClassifiedStorageFile[] = [];
  const storageScanIssues: StorageScanIssue[] = [];
  const leftoverFolders: LeftoverFolder[] = [];
  const symlinkSections = scanSymlinkSections(settings, options);
  const localSections = scanLocalSections(settings, options);
  const titleScopesBySection = scanTitleScopesBySection(options.titleScopes);
  const scopedSettings = scopedSectionSettings(settings, symlinkSections);
  const totalSymlinkWorkUnits = symlinkSections.reduce((total, section) => total + (titleScopesBySection?.get(section)?.length || 1), 0);
  let discoveredLinks = 0;
  let checkedLinks = 0;
  let completedWorkUnits = 0;
  let lastProgressAt = 0;

  function shouldReportSymlinkActivity(): boolean {
    return Boolean(onProgress && Date.now() - lastProgressAt >= 350);
  }

  function reportSymlinkActivity(
    phase: ScanActivity["phase"],
    currentSection: string,
    message: string,
    force = false
  ): Promise<void> | undefined {
    if (!onProgress) return undefined;
    const timestamp = Date.now();
    if (!force && timestamp - lastProgressAt < 350) return undefined;
    lastProgressAt = timestamp;
    return onProgress({
      phase,
      currentSection,
      discoveredLinks,
      checkedLinks,
      completedWorkUnits,
      totalWorkUnits: totalSymlinkWorkUnits,
      message
    });
  }

  if (options.scanSymlinks) {
    const emptied: LinkDrop[] = [];
    const storageRoots = await storageRootsOf(paths);
    for (const section of symlinkSections) {
      await throwIfScanCancelled(isCancelled);
      const linksFoundBefore = links.length;
      const sectionRoot = path.join(paths.symlinkDir, section);
      await assertReadableDirectory(sectionRoot, `Symlink folder "${section}"`);
      const scopedTitles = titleScopesBySection?.get(section);
      const scanRoots = scopedTitles?.length ? scopedTitles.map((itemName) => path.resolve(sectionRoot, itemName)) : [sectionRoot];
      for (const scanRoot of scanRoots) {
        if (path.dirname(scanRoot) !== path.resolve(sectionRoot) && scanRoot !== path.resolve(sectionRoot)) {
          throw new Error(`Title scan path must be directly inside symlink folder "${section}"`);
        }
        const sectionLabel = settings.sectionTitles?.[section]?.trim() || section;
        const scanLabel = scanRoot === path.resolve(sectionRoot) ? sectionLabel : `${sectionLabel} / ${path.basename(scanRoot)}`;
        if (scanRoot !== path.resolve(sectionRoot) && !(await optionalReadableDirectory(scanRoot, "Symlink title folder"))) {
          completedWorkUnits += 1;
          const skippedUpdate = reportSymlinkActivity("discovering_symlinks", section, `No symlink folder was found for ${scanLabel}`, true);
          if (skippedUpdate) await skippedUpdate;
          continue;
        }
        const startingUpdate = reportSymlinkActivity("discovering_symlinks", section, `Discovering symlinks in ${scanLabel}`, true);
        if (startingUpdate) await startingUpdate;
        const discoveredInRoot = new Set<string>();
        const checkedInRoot = new Set<string>();
        for (let discoveryPass = 0; discoveryPass < maxSymlinkDiscoveryPasses; discoveryPass += 1) {
          let refreshNeeded = false;
          const symlinks = await walkSymlinks(scanRoot, isCancelled, (linkPath) => {
            if (discoveredInRoot.has(linkPath)) return undefined;
            discoveredInRoot.add(linkPath);
            discoveredLinks += 1;
            if (!shouldReportSymlinkActivity()) return undefined;
            return reportSymlinkActivity("discovering_symlinks", section, `Found ${discoveredLinks.toLocaleString()} symlinks while reading ${scanLabel}`, true);
          });
          const checkingUpdate = reportSymlinkActivity("checking_symlinks", section, `Checking symlink targets in ${scanLabel}`, true);
          if (checkingUpdate) await checkingUpdate;
          const pending = symlinks.filter((linkPath) => !checkedInRoot.has(linkPath));
          const classified: Array<ClassifiedLink | undefined> = new Array(pending.length);
          let nextIndex = 0;
          let failure: { error: unknown } | null = null;
          const checkPending = async (): Promise<void> => {
            while (!failure && nextIndex < pending.length) {
              const index = nextIndex;
              nextIndex += 1;
              const linkPath = pending[index]!;
              try {
                await throwIfScanCancelled(isCancelled);
                classified[index] = await classifySymlink(linkPath, sectionRoot, paths, section, storagePolicies, Boolean(titleScopesBySection), storageRoots);
              } catch (error) {
                const fatal = await symlinkChangedSinceDiscovery(linkPath, error).then(
                  (changed) => (changed ? null : { error }),
                  (inspectionError: unknown) => ({ error: inspectionError })
                );
                if (fatal) {
                  failure ??= fatal;
                  return;
                }
                if (discoveredInRoot.delete(linkPath)) discoveredLinks = Math.max(0, discoveredLinks - 1);
                refreshNeeded = true;
                continue;
              }
              checkedInRoot.add(linkPath);
              checkedLinks += 1;
              if (!shouldReportSymlinkActivity()) continue;
              const progressUpdate = reportSymlinkActivity(
                "checking_symlinks",
                section,
                `Checked ${checkedLinks.toLocaleString()} of ${discoveredLinks.toLocaleString()} discovered symlinks`,
                true
              );
              if (progressUpdate) await progressUpdate;
            }
          };
          await Promise.all(Array.from({ length: Math.min(symlinkCheckConcurrency, pending.length) }, () => checkPending()));
          if (failure) throw (failure as { error: unknown }).error;
          // Results keep discovery order however the checks interleaved.
          for (const link of classified) if (link) links.push(link);
          if (!refreshNeeded || discoveryPass + 1 >= maxSymlinkDiscoveryPasses) break;
          const refreshUpdate = reportSymlinkActivity("discovering_symlinks", section, `Refreshing ${scanLabel} after symlinks changed during the scan`, true);
          if (refreshUpdate) await refreshUpdate;
        }
        completedWorkUnits += 1;
        const completedUpdate = reportSymlinkActivity("checking_symlinks", section, `Finished checking ${scanLabel}`, true);
        if (completedUpdate) await completedUpdate;
      }
      const known = countOf(linksBefore, section);
      const found = sectionLinksOf(links.slice(linksFoundBefore).map((link) => link.itemName));
      if (scopedTitles?.some((title) => (found.titles.get(title) ?? 0) < (known.titles.get(title) ?? 0))) {
        const entries = await withFilesystemTimeout(fs.readdir(sectionRoot, { withFileTypes: true }), `Reading symlink directory ${sectionRoot}`);
        if (entries.length > 0) {
          const listed = new Map(entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => [entry.isDirectory() ? entry.name : filenameTitle(entry.name), entry] as const));
          const there = new Set([...known.titles.keys()].filter((title) => (scopedTitles.includes(title) ? (found.titles.get(title) ?? 0) > 0 : listed.has(title))));
          const added = there.size < known.titles.size ? [...listed].filter(([title]) => !known.titles.has(title)).map(([, entry]) => entry) : [];
          // A rename moves the symlinks of a title as they are, so they still point to the same files.
          const renamed = added.length > 0 ? await countEntriesLinkingTo(sectionRoot, added, await linkTargetsBefore(section), isCancelled) : 0;
          assertTitlesNotLostWithSection(section, settings.sectionTitles?.[section]?.trim() || section, known, there, renamed);
        }
      }
      if (found.links > 0) continue;
      // An unmounted library folder lists nothing. Taking that as "no links" would turn every file it linked into an orphan.
      const empty = emptiedSection(options, settings, section, known.links);
      if (empty && (!scopedTitles?.length || (await withFilesystemTimeout(fs.readdir(sectionRoot), `Reading symlink directory ${sectionRoot}`)).length === 0)) emptied.push(empty);
    }
    if (emptied.length > 0) throw new EmptiedSectionsError(emptied, !titleScopesBySection);
  }

  // A mount that dropped while targets were being checked would have turned every link on it broken.
  if (options.scanSymlinks) await assertRequiredStorageRootsMounted();

  if (options.scanLocal) {
    const localScan = await walkLocalStorageFilesForSections(paths.localDir, localSections, settings.sections, isCancelled);
    storageFiles.push(...localScan.files);
    storageScanIssues.push(...localScan.issues);
    leftoverFolders.push(...localScan.leftoverFolders);
  }

  const unreadableStorageFiles: UnreadableStorageFile[] = [];
  if (options.scanRemote) {
    await assertReadableDirectory(paths.remoteDir, "Remote storage root");
    const remoteScan = await walkStorageFilesWithRetry(paths.remoteDir, "remote", paths.remoteDir, isCancelled);
    // A remote mount can keep listing files that are gone, so a remote file only counts once it can be opened.
    // Local storage does not do this and is not checked, which keeps local scans as they were.
    const confirmed = await confirmOpenable(remoteScan.files, (file) => file.filePath, isCancelled);
    const readable = new Set(confirmed.readable);
    remoteScan.files = remoteScan.files.filter((file) => readable.has(file));
    for (const { item, message } of confirmed.missing) unreadableStorageFiles.push({ filePath: item.filePath, relativePath: item.relativePath, message, keptPreviousState: false });
    for (const { item, message } of confirmed.unknown) unreadableStorageFiles.push({ filePath: item.filePath, relativePath: item.relativePath, message, keptPreviousState: true });
    storageFiles.push(...remoteScan.files);
    storageScanIssues.push(...remoteScan.issues);
    leftoverFolders.push(...remoteScan.leftoverFolders);
  }

  if (options.scanLocal || options.scanRemote) await assertRequiredStorageRootsMounted();

  const classifiedStorageFiles = applyStorageFileMetadata(storageFiles, settings);
  // Link targets are recorded so new downloads resolve to storage rows between storage scans.
  const reconciledStorageFiles = uniqueStorageFiles(
    links.map((link) => storageFileFromTargetedLink(link, paths)).filter((file): file is ClassifiedStorageFile => file !== null)
  );
  const summaries = summarizeLinks(links, scopedSettings.sections, scopedSettings.sectionTitles, scopedSettings.sectionTypes);
  return {
    options,
    links,
    storageFiles: classifiedStorageFiles,
    reconciledStorageFiles,
    storageScanIssues,
    unreadableStorageFiles,
    leftoverFolders,
    summaries,
    inventory: summarizeInventory(links, classifiedStorageFiles)
  };
}

export function summarizeLinks(
  links: ClassifiedLink[],
  sections: string[],
  sectionTitles: Record<string, string | null | undefined> = {},
  sectionTypes: Record<string, SectionContentType | null | undefined> = {}
): SectionSummary[] {
  return sections.map((section) => {
    const sectionLinks = links.filter((link) => link.section === section);
    const mediaLinks = sectionLinks.filter((link) => link.isMedia);
    const type = sectionTypes[section] ?? inferSectionContentType(section);
    const itemNames = new Set<string>();
    const seasonPaths = new Set<string>();

    for (const link of mediaLinks) {
      const [itemName, seasonName] = splitRelativePathParts(link.relativePath);
      if (itemName) itemNames.add(itemName);
      if (type === "shows" && itemName && seasonName) seasonPaths.add(`${itemName}/${seasonName}`);
    }

    const summary: SectionSummary = {
      section,
      title: sectionTitles[section]?.trim() || section,
      type,
      totalLinks: sectionLinks.length,
      itemCount: itemNames.size,
      seasonCount: seasonPaths.size,
      episodeCount: mediaLinks.length,
      remoteLinks: 0,
      localLinks: 0,
      brokenLinks: 0,
      otherLinks: 0,
      nonMediaLinks: 0,
      actionableRemoteLinks: 0,
      actionableLocalLinks: 0,
      assignedRemoteLinks: 0,
      unassignedRemoteLinks: 0,
      unassignedLocalLinks: 0
    };

    for (const link of sectionLinks) {
      if (link.kind === "remote") {
        summary.remoteLinks += 1;
        if (link.storagePolicy === "location_1") summary.actionableRemoteLinks += 1;
        else if (link.storagePolicy === "location_2") summary.assignedRemoteLinks += 1;
        else summary.unassignedRemoteLinks += 1;
      } else if (link.kind === "local") {
        summary.localLinks += 1;
        if (link.storagePolicy === "location_2") summary.actionableLocalLinks += 1;
        else if (link.storagePolicy === "unassigned") summary.unassignedLocalLinks += 1;
      } else if (link.kind === "broken") {
        summary.brokenLinks += 1;
      } else if (link.kind === "non_media") {
        summary.nonMediaLinks += 1;
      } else {
        summary.otherLinks += 1;
      }
    }

    return summary;
  });
}

function splitRelativePathParts(relativePath: string): string[] {
  return relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
}

function filenameTitle(fileName: string): string {
  const extension = path.extname(fileName);
  return extension ? fileName.slice(0, -extension.length) : fileName;
}

function storageFileMetadata(relativePath: string, rootType: StorageRootType, sectionNames: Set<string>): Pick<ClassifiedStorageFile, "section" | "itemName"> {
  const parts = splitRelativePathParts(relativePath);
  if (parts.length === 0) return { section: "", itemName: "" };
  if (parts.length > 1 && sectionNames.has(parts[0])) {
    return { section: parts[0], itemName: parts.length === 2 ? filenameTitle(parts[1]) : parts[1] };
  }
  if (rootType === "local" && parts.length > 1) {
    return { section: "", itemName: parts[0] };
  }
  return { section: "", itemName: parts.length > 1 ? parts[0] : filenameTitle(parts[0]) };
}

function applyStorageFileMetadata(files: ClassifiedStorageFile[], settings: SectionSettings): ClassifiedStorageFile[] {
  const sectionNames = new Set(settings.sections);
  return files.map((file) => {
    const metadata = storageFileMetadata(file.relativePath, file.rootType, sectionNames);
    return {
      ...file,
      ...metadata,
      storagePolicy: "unassigned"
    };
  });
}

function storageFileFromTargetedLink(link: ClassifiedLink, paths: PathsSettings): ClassifiedStorageFile | null {
  if (!link.targetExists || !link.isMedia || link.sizeBytes === null || link.targetMtimeMs === null) return null;
  if (link.kind !== "local" && link.kind !== "remote") return null;
  const rootPath = link.kind === "local" ? paths.localDir : paths.remoteDir;
  return {
    rootType: link.kind,
    rootPath,
    section: link.section,
    itemName: link.itemName,
    relativePath: safeRelativePath(rootPath, link.targetPath),
    filePath: link.targetPath,
    storagePolicy: link.storagePolicy,
    sizeBytes: link.sizeBytes,
    mtimeMs: link.targetMtimeMs,
    allocatedBytes: link.targetAllocatedBytes ?? null
  };
}

export function summarizeInventory(links: ClassifiedLink[], storageFiles: ClassifiedStorageFile[]): InventorySummary {
  // Any link counts as use, whatever its file type, and a link to a folder covers what is inside it.
  const linkedTargets = new Set(links.filter((link) => link.targetExists).map((link) => path.resolve(link.targetPath)));
  const localFiles = storageFiles.filter((file) => file.rootType === "local");
  const remoteFiles = storageFiles.filter((file) => file.rootType === "remote");
  const unlinkedFiles = storageFiles.filter((file) => !isCoveredByPath(linkedTargets, file.filePath));
  const unlinkedLocalFiles = unlinkedFiles.filter((file) => file.rootType === "local");
  const unlinkedRemoteFiles = unlinkedFiles.filter((file) => file.rootType === "remote");
  return {
    totalLinks: links.length,
    remoteLinks: links.filter((link) => link.kind === "remote").length,
    localLinks: links.filter((link) => link.kind === "local").length,
    brokenLinks: links.filter((link) => link.kind === "broken").length,
    otherLinks: links.filter((link) => link.kind === "other").length,
    nonMediaLinks: links.filter((link) => link.kind === "non_media").length,
    actionableRemoteLinks: links.filter((link) => link.kind === "remote" && link.storagePolicy === "location_1").length,
    actionableLocalLinks: links.filter((link) => link.kind === "local" && link.storagePolicy === "location_2").length,
    assignedRemoteLinks: links.filter((link) => link.kind === "remote" && link.storagePolicy === "location_2").length,
    unassignedRemoteLinks: links.filter((link) => link.kind === "remote" && link.storagePolicy === "unassigned").length,
    unassignedLocalLinks: links.filter((link) => link.kind === "local" && link.storagePolicy === "unassigned").length,
    localFiles: localFiles.length,
    remoteFiles: remoteFiles.length,
    actionableRemoteFiles: 0,
    actionableLocalFiles: 0,
    assignedRemoteFiles: 0,
    unassignedRemoteFiles: unlinkedRemoteFiles.length,
    unassignedLocalFiles: unlinkedLocalFiles.length,
    localOrphanFiles: unlinkedLocalFiles.length,
    remoteOrphanFiles: unlinkedRemoteFiles.length,
    missingLinks: 0,
    missingLocalFiles: 0,
    missingRemoteFiles: 0
  };
}

function linkChanged(existing: typeof schema.mediaLinks.$inferSelect | undefined, link: ClassifiedLink, resolvedStorageFileId: number | null): boolean {
  if (!existing) return true;
  return (
    existing.section !== link.section ||
    existing.itemName !== link.itemName ||
    existing.relativePath !== link.relativePath ||
    existing.targetPath !== link.targetPath ||
    existing.kind !== link.kind ||
    existing.targetExists !== link.targetExists ||
    existing.isMedia !== link.isMedia ||
    existing.storagePolicy !== link.storagePolicy ||
    existing.resolvedStorageFileId !== resolvedStorageFileId ||
    existing.sizeBytes !== link.sizeBytes
  );
}

function storageFileChanged(existing: typeof schema.storageFiles.$inferSelect | undefined, file: ClassifiedStorageFile): boolean {
  if (!existing) return true;
  return (
    existing.rootType !== file.rootType ||
    existing.rootPath !== file.rootPath ||
    existing.section !== file.section ||
    existing.itemName !== file.itemName ||
    existing.relativePath !== file.relativePath ||
    existing.storagePolicy !== file.storagePolicy ||
    existing.sizeBytes !== file.sizeBytes ||
    existing.mtimeMs !== file.mtimeMs
  );
}

function firstRelativePathPart(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").split("/").filter(Boolean)[0] ?? "";
}

function scopedSectionSet(selectedSections: string[] | undefined): Set<string> | null {
  return selectedSections && selectedSections.length > 0 ? new Set(selectedSections) : null;
}

// Whether a stored link lies inside the library folders a symlink scan walked.
function symlinkScanCovers(options: ScanOptions): (link: { section: string; itemName: string }) => boolean {
  const sections = scopedSectionSet(options.symlinkSections ?? options.sections);
  const titles = options.titleScopes?.length ? new Set(options.titleScopes.map((scope) => scanTitleScopeKey(scope.section, scope.itemName))) : null;
  return (link) => (titles ? titles.has(scanTitleScopeKey(link.section, link.itemName)) : !sections || sections.has(link.section));
}

/** The library links a scan result settles, for the header check at the end of the scan. Undefined when it walked no links. */
export function scanLinkCoverage(result: ScanResult): ScanLinkCoverage | undefined {
  if (!result.options.scanSymlinks) return undefined;
  return { targetPaths: result.links.map((link) => link.targetPath), covers: symlinkScanCovers(result.options) };
}

function isInsideUnscannedStorageDirectory(file: typeof schema.storageFiles.$inferSelect, issues: StorageScanIssue[]): boolean {
  return issues.some((issue) => issue.rootType === file.rootType && isPathInside(issue.directoryPath, file.filePath));
}

async function throwIfPersistenceCancelled(isCancelled?: ScanCancellationCheck): Promise<void> {
  if (isCancelled && (await isCancelled())) throw new Error("Scan indexing was cancelled");
}

// Keeps each multi-row statement well under Postgres's 65,535 bind parameter limit.
const persistChunkSize = 500;

function persistChunks<T>(items: T[]): T[][] {
  const batches: T[][] = [];
  for (let offset = 0; offset < items.length; offset += persistChunkSize) batches.push(items.slice(offset, offset + persistChunkSize));
  return batches;
}

function idInList(column: PgColumn, ids: number[]): SQL {
  return sql`${column} = any(${`{${ids.map((id) => Math.trunc(id)).join(",")}}`}::integer[])`;
}

// Upserts take every column from the proposed row except the id and any keys kept from the existing row.
function excludedColumns(table: PgTable, keep: string[] = []): Record<string, SQL> {
  return Object.fromEntries(
    Object.entries(getTableColumns(table))
      .filter(([key, column]) => key !== "id" && !column.primary && !keep.includes(key))
      .map(([key, column]) => [key, sql.raw(`excluded."${column.name}"`)])
  );
}

interface PersistScanOptions {
  /** Storage confirmed as emptied: every file recorded in it is gone, in configured folders or not. */
  emptiedStorage?: ReadonlySet<StorageRootType>;
  zeroSampler?: ZeroSampler;
  integrityConcurrency?: number;
  // File header checks: whether new and changed files are queued for one, and the verdicts the end of the scan reached.
  headerChecks?: { enabled: boolean; results?: Array<{ filePath: string; result: HeaderCheckResult }> };
}

/** The storage files a scan result accounts for: walked files, plus files seen only through a link that could be read. */
export function scanResultStorageFiles(result: ScanResult): ClassifiedStorageFile[] {
  const seenStorageFilePaths = new Set(result.storageFiles.map((file) => file.filePath));
  const unreadablePaths = new Set((result.unreadableStorageFiles ?? []).map((file) => file.filePath));
  // Walked files carry storage-derived metadata, so they win over the same file seen through a link.
  return uniqueStorageFiles([
    ...result.storageFiles,
    ...result.reconciledStorageFiles.filter((file) => !seenStorageFilePaths.has(file.filePath) && !unreadablePaths.has(file.filePath))
  ]);
}

// A header verdict describes the bytes it read, so it is kept only while the size and modification time stay the same.
const sameStoredContents = sql.raw(`storage_files.size_bytes = excluded.size_bytes and storage_files.mtime_ms = excluded.mtime_ms`);
const headerColumnNames = {
  headerStatus: "header_status",
  headerReason: "header_reason",
  headerCheckedAt: "header_checked_at",
  headerCheckedSizeBytes: "header_checked_size_bytes",
  headerCheckedMtimeMs: "header_checked_mtime_ms",
  headerQueuedAt: "header_queued_at"
} as const;
// Upserts never copy a header verdict from the row read at the start of the scan: a background check may have stored
// a newer one since. Unchanged contents keep what is in the table; changed contents take the cleared values.
const headerUpsertColumns: Record<string, SQL> = Object.fromEntries(
  Object.entries(headerColumnNames).map(([key, column]) => [key, sql`case when ${sameStoredContents} then ${sql.raw(`storage_files.${column}`)} else ${sql.raw(`excluded.${column}`)} end`])
);

export async function persistScanResult(db: Db, result: ScanResult, jobId: number, isCancelled?: ScanCancellationCheck, persistOptions: PersistScanOptions = {}): Promise<InventorySummary> {
  await throwIfPersistenceCancelled(isCancelled);
  const timestamp = nowIso();
  const seenStorageFilePaths = new Set(result.storageFiles.map((file) => file.filePath));
  // A file the walk listed but could not open is not revived through a link to it either (scanResultStorageFiles leaves
  // it out), and one whose state is unknown keeps the state it had: present stays present, missing stays missing.
  const keptStatePaths = new Set((result.unreadableStorageFiles ?? []).filter((file) => file.keptPreviousState).map((file) => file.filePath));
  const filesToReconcile = scanResultStorageFiles(result);
  const seenLinkPaths = new Set(result.links.map((link) => link.linkPath));
  const scannedStorageRootTypes = new Set<StorageRootType>();
  const scannedSymlinkSections = scopedSectionSet(result.options.symlinkSections ?? result.options.sections);
  const symlinkScanCovered = symlinkScanCovers(result.options);
  const scannedLocalSections = scopedSectionSet(result.options.localSections ?? result.options.sections);
  const affectedStorageFilePolicyIds = new Set<number>();
  const newTitles: DefaultPolicyTitle[] = [];
  let missingLinks = 0;
  let missingLocalFiles = 0;
  let missingRemoteFiles = 0;
  if (result.options.scanLocal) scannedStorageRootTypes.add("local");
  if (result.options.scanRemote) scannedStorageRootTypes.add("remote");
  const existingStorageFiles = await db.select().from(schema.storageFiles);
  const existingStorageFileByPath = new Map(existingStorageFiles.map((file) => [file.filePath, file]));
  const headerQueue = persistOptions.headerChecks?.enabled ? headerQueueRoots(existingStorageFiles) : null;
  // Which files were linked before this scan, so files that gain a link can be queued for a header check.
  const linkedBefore = await linkedStorageFileIds(db);

  // Only files the storage walk just read are classified; link-only sightings keep the verdict they have.
  const integrityByPath = await assessLocalIntegrity(
    filesToReconcile.filter((file) => seenStorageFilePaths.has(file.filePath)),
    existingStorageFileByPath,
    { sampler: persistOptions.zeroSampler, concurrency: persistOptions.integrityConcurrency, isCancelled, now: timestamp }
  );

  const storageFileWrites: Array<typeof schema.storageFiles.$inferInsert> = [];
  const unchangedStorageFileIds: number[] = [];
  for (const file of filesToReconcile) {
    const existing = existingStorageFileByPath.get(file.filePath);
    // Keeping an existing row's section and title stops storage and symlink scans from flipping them back and forth.
    const metadata = existing && !seenStorageFilePaths.has(file.filePath) ? { section: existing.section, itemName: existing.itemName } : {};
    const persistedFile: ClassifiedStorageFile = {
      ...file,
      ...metadata,
      storagePolicy: normalizeStoragePolicy(existing?.storagePolicy),
      allocatedBytes: file.allocatedBytes ?? existing?.allocatedBytes ?? null
    };
    const integrity = integrityByPath.get(file.filePath) ?? integrityStateOf(existing);
    const changed = storageFileChanged(existing, persistedFile);
    // Allocation and integrity are refreshed without counting as a content change.
    if (existing && !changed && !existing.missingSince && existing.allocatedBytes === persistedFile.allocatedBytes && integrityStateEqual(integrity, integrityStateOf(existing))) {
      unchangedStorageFileIds.push(existing.id);
      affectedStorageFilePolicyIds.add(existing.id);
      continue;
    }
    // An audit result describes the bytes it read, so new contents need a new audit; other changes keep it.
    const contentChanged = !existing || existing.sizeBytes !== persistedFile.sizeBytes || existing.mtimeMs !== persistedFile.mtimeMs;
    storageFileWrites.push({
      ...persistedFile,
      ...integrity,
      // New and changed contents lose their header verdict; with the check on they are queued for the end of a scan.
      headerStatus: null,
      headerReason: null,
      headerCheckedAt: null,
      headerCheckedSizeBytes: null,
      headerCheckedMtimeMs: null,
      headerQueuedAt: headerQueue && headerCheckDue(existing, persistedFile, headerQueue) ? timestamp : null,
      auditCheckedAt: contentChanged ? null : existing.auditCheckedAt,
      auditStatus: contentChanged ? null : existing.auditStatus,
      auditMode: contentChanged ? null : existing.auditMode,
      auditMessage: contentChanged ? null : existing.auditMessage,
      firstSeenAt: existing?.firstSeenAt ?? timestamp,
      lastSeenAt: timestamp,
      lastChangedAt: changed ? timestamp : existing?.lastChangedAt ?? timestamp,
      missingSince: null,
      lastSeenJobId: jobId,
      updatedAt: timestamp
    });
  }

  for (const batch of persistChunks(storageFileWrites)) {
    await throwIfPersistenceCancelled(isCancelled);
    const persisted = await db
      .insert(schema.storageFiles)
      .values(batch)
      .onConflictDoUpdate({ target: schema.storageFiles.filePath, set: { ...excludedColumns(schema.storageFiles, ["firstSeenAt"]), ...headerUpsertColumns } })
      .returning({ id: schema.storageFiles.id });
    for (const row of persisted) affectedStorageFilePolicyIds.add(row.id);
  }
  for (const batch of persistChunks(unchangedStorageFileIds)) {
    await throwIfPersistenceCancelled(isCancelled);
    await db.update(schema.storageFiles).set({ lastSeenAt: timestamp, lastSeenJobId: jobId, updatedAt: timestamp }).where(idInList(schema.storageFiles.id, batch));
  }

  const missingStorageFileIds: number[] = [];
  for (const file of existingStorageFiles) {
    const fileSection = firstRelativePathPart(file.relativePath);
    const scannedFileSection = file.rootType === "remote" || persistOptions.emptiedStorage?.has("local") || !scannedLocalSections || scannedLocalSections.has(fileSection);
    if (
      !file.missingSince &&
      scannedStorageRootTypes.has(file.rootType as StorageRootType) &&
      scannedFileSection &&
      !seenStorageFilePaths.has(file.filePath) &&
      !keptStatePaths.has(file.filePath) &&
      !isInsideUnscannedStorageDirectory(file, result.storageScanIssues)
    ) {
      missingStorageFileIds.push(file.id);
      affectedStorageFilePolicyIds.add(file.id);
      if (file.rootType === "local") missingLocalFiles += 1;
      if (file.rootType === "remote") missingRemoteFiles += 1;
    }
  }
  for (const batch of persistChunks(missingStorageFileIds)) {
    await throwIfPersistenceCancelled(isCancelled);
    await db.update(schema.storageFiles).set({ missingSince: timestamp, updatedAt: timestamp }).where(idInList(schema.storageFiles.id, batch));
  }

  const headerResults = persistOptions.headerChecks?.results ?? [];
  if (headerResults.length > 0) {
    await throwIfPersistenceCancelled(isCancelled);
    await recordHeaderResults(db, headerResults, timestamp);
  }

  if (result.options.scanLocal || result.options.scanRemote) {
    await throwIfPersistenceCancelled(isCancelled);
    await replaceLeftoverFolders(db, result, jobId, timestamp, scannedLocalSections);
  }

  if (result.options.scanSymlinks) {
    const currentStorageFiles = await db
      .select({ id: schema.storageFiles.id, filePath: schema.storageFiles.filePath })
      .from(schema.storageFiles)
      .where(isNull(schema.storageFiles.missingSince));
    const storageFileIdByPath = new Map(currentStorageFiles.map((file) => [file.filePath, file.id]));
    const existingMediaLinks = await db.select().from(schema.mediaLinks);
    const existingMediaLinkByPath = new Map(existingMediaLinks.map((link) => [link.linkPath, link]));
    const linkWrites: Array<typeof schema.mediaLinks.$inferInsert> = [];
    const unchangedLinkIds: number[] = [];
    // A title is new to a folder when no link row in that folder, current or missing, has ever carried its name.
    const knownTitleKeys = new Set(existingMediaLinks.map((link) => storagePolicyKey(link.section, link.itemName)));

    for (const link of new Map(result.links.map((link) => [link.linkPath, link])).values()) {
      const resolvedStorageFileId = storageFileIdByPath.get(link.targetPath) ?? null;
      const existing = existingMediaLinkByPath.get(link.linkPath);
      if (existing?.resolvedStorageFileId != null) affectedStorageFilePolicyIds.add(existing.resolvedStorageFileId);
      if (resolvedStorageFileId != null) affectedStorageFilePolicyIds.add(resolvedStorageFileId);
      if (link.isMedia && !knownTitleKeys.has(storagePolicyKey(link.section, link.itemName))) {
        knownTitleKeys.add(storagePolicyKey(link.section, link.itemName));
        newTitles.push({ section: link.section, itemName: link.itemName });
      }
      const changed = linkChanged(existing, link, resolvedStorageFileId);
      if (existing && !changed && !existing.missingSince && existing.firstSeenAt && existing.lastChangedAt) {
        unchangedLinkIds.push(existing.id);
        continue;
      }
      linkWrites.push({
        section: link.section,
        itemName: link.itemName,
        relativePath: link.relativePath,
        linkPath: link.linkPath,
        targetPath: link.targetPath,
        kind: link.kind,
        targetExists: link.targetExists,
        isMedia: link.isMedia,
        storagePolicy: link.storagePolicy,
        sizeBytes: link.sizeBytes,
        resolvedStorageFileId,
        firstSeenAt: existing?.firstSeenAt ?? existing?.updatedAt ?? timestamp,
        lastSeenAt: timestamp,
        lastChangedAt: changed ? timestamp : existing?.lastChangedAt ?? existing?.updatedAt ?? timestamp,
        // When the link was first seen broken; kept while it stays broken, cleared once it is anything else.
        brokenSince: link.kind === "broken" ? (existing?.kind === "broken" && !existing.missingSince ? existing.brokenSince ?? timestamp : timestamp) : null,
        missingSince: null,
        lastSeenJobId: jobId,
        updatedAt: timestamp
      });
    }

    for (const batch of persistChunks(linkWrites)) {
      await throwIfPersistenceCancelled(isCancelled);
      await db.insert(schema.mediaLinks).values(batch).onConflictDoUpdate({ target: schema.mediaLinks.linkPath, set: excludedColumns(schema.mediaLinks) });
    }
    for (const batch of persistChunks(unchangedLinkIds)) {
      await throwIfPersistenceCancelled(isCancelled);
      await db.update(schema.mediaLinks).set({ lastSeenAt: timestamp, lastSeenJobId: jobId, updatedAt: timestamp }).where(idInList(schema.mediaLinks.id, batch));
    }

    const missingLinkIds: number[] = [];
    for (const link of existingMediaLinks) {
      const scannedLinkScope = symlinkScanCovered(link);
      if (scannedLinkScope && link.resolvedStorageFileId != null) affectedStorageFilePolicyIds.add(link.resolvedStorageFileId);
      if (!link.missingSince && scannedLinkScope && !seenLinkPaths.has(link.linkPath)) missingLinkIds.push(link.id);
    }
    for (const batch of persistChunks(missingLinkIds)) {
      await throwIfPersistenceCancelled(isCancelled);
      await db.update(schema.mediaLinks).set({ missingSince: timestamp, updatedAt: timestamp }).where(idInList(schema.mediaLinks.id, batch));
    }
    missingLinks = missingLinkIds.length;
    await recordLinkTargetStates(db, new Map(result.links.flatMap((link) => (link.targetState ? [[link.targetPath, link.targetState] as const] : []))));
    if (!result.options.titleScopes?.length) await pruneLinkTargetStates(db);

    for (const summary of result.summaries) {
      await throwIfPersistenceCancelled(isCancelled);
      await db
        .insert(schema.sections)
        .values({ name: summary.section, contentType: summary.type, createdAt: timestamp, updatedAt: timestamp })
        .onConflictDoUpdate({
          target: schema.sections.name,
          set: { updatedAt: timestamp }
        });
    }
  }

  const symlinkOnlyReconciliation = result.options.scanSymlinks && !result.options.scanLocal && !result.options.scanRemote;
  const scannedStorageKinds = new Set<LinkKind>([
    ...(result.options.scanLocal ? (["local"] as const) : []),
    ...(result.options.scanRemote ? (["remote"] as const) : [])
  ]);
  await reconcileResolvedStorageFiles(
    db,
    timestamp,
    symlinkOnlyReconciliation
      ? result.options.titleScopes?.length
        ? { linkPaths: seenLinkPaths }
        : scannedSymlinkSections
          ? { sections: scannedSymlinkSections }
          : undefined
      : {
          ...(result.options.scanLocal && !result.options.scanRemote && scannedLocalSections ? { sections: scannedLocalSections } : {}),
          ...(scannedStorageKinds.size > 0 ? { kinds: scannedStorageKinds } : {})
        }
  );
  await throwIfPersistenceCancelled(isCancelled);
  // Only linked files are header-checked: orphans leave the queue, newly linked files join it.
  await syncHeaderQueueWithLinks(db, linkedBefore, headerQueue, timestamp);
  // A saved policy whose title had no folder yet is placed first, so it wins over a folder default.
  if (result.options.scanSymlinks) await resolveUnplacedStoragePolicies(db, timestamp);
  if (!(await applyPendingOnboardingPolicy(db, jobId))) await applyDefaultPoliciesToNewTitles(db, newTitles, jobId);
  await throwIfPersistenceCancelled(isCancelled);
  await reconcileStorageFilePolicies(db, timestamp, [...affectedStorageFilePolicyIds]);
  await throwIfPersistenceCancelled(isCancelled);

  const scannedLinks = (await db.select().from(schema.mediaLinks)).filter((link) => seenLinkPaths.has(link.linkPath) && !link.missingSince);
  const persistedLinkInventory = summarizeInventory(
    scannedLinks.map((link) => ({
      section: link.section,
      itemName: link.itemName,
      relativePath: link.relativePath,
      linkPath: link.linkPath,
      targetPath: link.targetPath,
      kind: link.kind as LinkKind,
      targetExists: link.targetExists,
      isMedia: link.isMedia,
      storagePolicy: normalizeStoragePolicy(link.storagePolicy),
      resolvedStorageFileId: link.resolvedStorageFileId,
      sizeBytes: link.sizeBytes,
      targetMtimeMs: null,
      targetReadError: null
    })),
    []
  );
  const currentLinkTargets = new Set(
    (await db.select({ targetPath: schema.mediaLinks.targetPath, missingSince: schema.mediaLinks.missingSince }).from(schema.mediaLinks))
      .filter((link) => !link.missingSince)
      .map((link) => link.targetPath)
  );
  const scannedFilePaths = new Set(result.storageFiles.map((file) => file.filePath));
  const scannedFiles = (await db.select().from(schema.storageFiles)).filter((file) => scannedFilePaths.has(file.filePath) && !file.missingSince);
  const unlinkedFiles = scannedFiles.filter((file) => !currentLinkTargets.has(file.filePath));
  const localFiles = scannedFiles.filter((file) => file.rootType === "local");
  const remoteFiles = scannedFiles.filter((file) => file.rootType === "remote");
  const unlinkedLocalFiles = unlinkedFiles.filter((file) => file.rootType === "local");
  const unlinkedRemoteFiles = unlinkedFiles.filter((file) => file.rootType === "remote");

  return {
    ...result.inventory,
    totalLinks: persistedLinkInventory.totalLinks,
    remoteLinks: persistedLinkInventory.remoteLinks,
    localLinks: persistedLinkInventory.localLinks,
    brokenLinks: persistedLinkInventory.brokenLinks,
    otherLinks: persistedLinkInventory.otherLinks,
    nonMediaLinks: persistedLinkInventory.nonMediaLinks,
    actionableRemoteLinks: persistedLinkInventory.actionableRemoteLinks,
    actionableLocalLinks: persistedLinkInventory.actionableLocalLinks,
    assignedRemoteLinks: persistedLinkInventory.assignedRemoteLinks,
    unassignedRemoteLinks: persistedLinkInventory.unassignedRemoteLinks,
    unassignedLocalLinks: persistedLinkInventory.unassignedLocalLinks,
    localFiles: localFiles.length,
    remoteFiles: remoteFiles.length,
    actionableRemoteFiles: 0,
    actionableLocalFiles: 0,
    assignedRemoteFiles: 0,
    unassignedRemoteFiles: unlinkedRemoteFiles.length,
    unassignedLocalFiles: unlinkedLocalFiles.length,
    localOrphanFiles: unlinkedLocalFiles.length,
    remoteOrphanFiles: unlinkedRemoteFiles.length,
    missingLinks,
    missingLocalFiles,
    missingRemoteFiles
  };
}

// Roots whose current inventory this scan could wrongly mark broken or missing if the mount were gone.
export async function requiredStorageRootsForScan(db: Db, options: ScanOptions): Promise<RequiredStorageRoot[]> {
  const linkCounts = new Map<string, number>();
  if (options.scanSymlinks) {
    const titleScopes = options.titleScopes?.length ? JSON.stringify(options.titleScopes.map((scope) => [scope.section, scope.itemName])) : null;
    const symlinkSections = options.symlinkSections ?? options.sections;
    const scope = titleScopes
      ? sql`and jsonb_build_array(section, item_name) in (select value from jsonb_array_elements(${titleScopes}::jsonb))`
      : symlinkSections
        ? sql`and section in (select jsonb_array_elements_text(${JSON.stringify(symlinkSections)}::jsonb))`
        : sql``;
    const rows = await dbAll<{ kind: string; total: number | string }>(db, sql`
      select kind, count(*) as total
      from media_links
      where missing_since is null and kind in ('local', 'remote') ${scope}
      group by kind
    `);
    for (const row of rows) linkCounts.set(row.kind, Number(row.total));
  }
  const fileCounts = new Map<string, number>();
  if (options.scanLocal || options.scanRemote) {
    const localSections = options.localSections ?? options.sections;
    const localScope = localSections
      ? sql`and split_part(relative_path, '/', 1) in (select jsonb_array_elements_text(${JSON.stringify(localSections)}::jsonb))`
      : sql``;
    const rows = await dbAll<{ rootType: string; total: number | string }>(db, sql`
      select root_type as "rootType", count(*) as total
      from storage_files
      where missing_since is null
        and ((root_type = 'local' and ${options.scanLocal === true}::boolean ${localScope}) or (root_type = 'remote' and ${options.scanRemote === true}::boolean))
      group by root_type
    `);
    for (const row of rows) fileCounts.set(row.rootType, Number(row.total));
  }
  return (["local", "remote"] as const)
    .map((rootType) => ({ rootType, links: linkCounts.get(rootType) ?? 0, files: fileCounts.get(rootType) ?? 0 }))
    .filter((required) => required.links > 0 || required.files > 0);
}

// Each storage scan replaces the leftover folders within its scope; existing rows keep their ids so queued purges still match.
async function replaceLeftoverFolders(db: Db, result: ScanResult, jobId: number, timestamp: string, scannedLocalSections: Set<string> | null): Promise<void> {
  const found = new Map(
    result.leftoverFolders
      .filter((folder) => (folder.rootType === "local" ? result.options.scanLocal : result.options.scanRemote))
      .map((folder) => [folder.dirPath, folder])
  );
  const existing = await db.select({ id: schema.storageLeftoverFolders.id, rootType: schema.storageLeftoverFolders.rootType, dirPath: schema.storageLeftoverFolders.dirPath, relativePath: schema.storageLeftoverFolders.relativePath }).from(schema.storageLeftoverFolders);
  const staleIds = existing
    .filter((folder) =>
      folder.rootType === "remote"
        ? result.options.scanRemote
        : result.options.scanLocal && (!scannedLocalSections || scannedLocalSections.has(firstRelativePathPart(folder.relativePath)))
    )
    .filter((folder) => !found.has(folder.dirPath))
    .map((folder) => folder.id);
  for (const batch of persistChunks(staleIds)) {
    await db.delete(schema.storageLeftoverFolders).where(idInList(schema.storageLeftoverFolders.id, batch));
  }
  for (const batch of persistChunks([...found.values()])) {
    await db
      .insert(schema.storageLeftoverFolders)
      .values(batch.map((folder) => ({ ...folder, lastSeenJobId: jobId, updatedAt: timestamp })))
      .onConflictDoUpdate({ target: schema.storageLeftoverFolders.dirPath, set: excludedColumns(schema.storageLeftoverFolders) });
  }
}

interface ResolvedStorageFileScope {
  linkPaths?: ReadonlySet<string>;
  sections?: ReadonlySet<string>;
  kinds?: ReadonlySet<LinkKind>;
}

async function reconcileResolvedStorageFiles(db: Db, timestamp: string, scope?: ResolvedStorageFileScope): Promise<void> {
  const textScope = (column: SQL, values: ReadonlySet<string> | undefined) =>
    values ? sql`and ${column} in (select jsonb_array_elements_text(${JSON.stringify([...values])}::jsonb))` : sql``;
  await db.execute(sql`
    update media_links
    set resolved_storage_file_id = resolved.storage_file_id, updated_at = ${timestamp}
    from (
      select ml.id, sf.id as storage_file_id
      from media_links ml
      left join storage_files sf on sf.file_path = ml.target_path and sf.missing_since is null
      where ml.missing_since is null
        ${textScope(sql`ml.link_path`, scope?.linkPaths)}
        ${textScope(sql`ml.section`, scope?.sections)}
        ${textScope(sql`ml.kind`, scope?.kinds)}
    ) resolved
    where media_links.id = resolved.id
      and media_links.resolved_storage_file_id is distinct from resolved.storage_file_id
  `);
}

// Policies by folder and title, as `classifySymlink` reads them.
export async function getStoragePolicyMap(db: Db): Promise<Map<string, StoragePolicyKind>> {
  return getStoragePolicyLookup(db);
}

function normalizeStoragePolicy(value: string | null | undefined): StoragePolicyKind {
  return value === "location_1" || value === "location_2" ? value : "unassigned";
}

function serializeMediaLink(row: typeof schema.mediaLinks.$inferSelect): MediaLinkRow {
  return {
    id: row.id,
    section: row.section,
    itemName: row.itemName,
    relativePath: row.relativePath,
    linkPath: row.linkPath,
    targetPath: row.targetPath,
    kind: row.kind as LinkKind,
    targetExists: row.targetExists,
    isMedia: row.isMedia,
    storagePolicy: normalizeStoragePolicy(row.storagePolicy),
    resolvedStorageFileId: row.resolvedStorageFileId,
    sizeBytes: row.sizeBytes,
    firstSeenAt: row.firstSeenAt ?? row.updatedAt,
    lastSeenAt: row.lastSeenAt ?? row.updatedAt,
    lastChangedAt: row.lastChangedAt ?? row.updatedAt,
    missingSince: row.missingSince,
    updatedAt: row.updatedAt
  };
}

// Pages of links show the header check of each link's file; the whole-library listings used by jobs leave it out.
async function withLinkHeaders(db: Db, rows: MediaLinkRow[]): Promise<MediaLinkRow[]> {
  const ids = [...new Set(rows.map((row) => row.resolvedStorageFileId).filter((id): id is number => id != null))];
  if (ids.length === 0) return rows.map((row) => ({ ...row, header: null }));
  const headers = await db
    .select({ id: schema.storageFiles.id, headerStatus: schema.storageFiles.headerStatus, headerReason: schema.storageFiles.headerReason, headerCheckedAt: schema.storageFiles.headerCheckedAt })
    .from(schema.storageFiles)
    .where(inArray(schema.storageFiles.id, ids));
  const byId = new Map(headers.map((row) => [row.id, headerStateOf(row)]));
  return rows.map((row) => ({ ...row, header: row.resolvedStorageFileId == null ? null : byId.get(row.resolvedStorageFileId) ?? null }));
}

type MediaLinkStatusFilter = "current" | "missing" | "all";

type MediaLinkListFilters = {
  kind?: LinkKind;
  status?: MediaLinkStatusFilter;
  section?: string;
  storagePolicy?: StoragePolicyKind;
  relativePathPrefix?: string;
  search?: string;
};

function normalizeRelativeFilterPrefix(prefix = ""): string {
  return prefix.replace(/\\/g, "/").split("/").filter(Boolean).join("/");
}

function mediaLinkFilters(options: MediaLinkListFilters) {
  const status = options.status ?? "current";
  const filters: SQL[] = [];
  if (options.kind) filters.push(eq(schema.mediaLinks.kind, options.kind));
  if (options.section) filters.push(eq(schema.mediaLinks.section, options.section));
  if (options.storagePolicy) filters.push(eq(schema.mediaLinks.storagePolicy, options.storagePolicy));
  const relativePathPrefix = normalizeRelativeFilterPrefix(options.relativePathPrefix);
  if (relativePathPrefix) {
    filters.push(sql`(${schema.mediaLinks.relativePath} = ${relativePathPrefix} or ${schema.mediaLinks.relativePath} like ${`${relativePathPrefix}/%`})`);
  }
  const prefilter = searchPrefilter(mediaLinkSearchText, parseSearchQuery(options.search ?? ""));
  if (prefilter) filters.push(prefilter);
  if (status === "current") filters.push(isNull(schema.mediaLinks.missingSince));
  if (status === "missing") filters.push(isNotNull(schema.mediaLinks.missingSince));
  return filters.length > 0 ? and(...filters) : undefined;
}

export async function listMediaLinks(db: Db, kind?: LinkKind, status: MediaLinkStatusFilter = "current", filters: Pick<MediaLinkListFilters, "section" | "storagePolicy"> = {}): Promise<MediaLinkRow[]> {
  const where = mediaLinkFilters({ kind, status, ...filters });
  const rows = where ? await db.select().from(schema.mediaLinks).where(where) : await db.select().from(schema.mediaLinks);
  return rows.map(serializeMediaLink);
}

export async function listMediaLinksByIds(db: Db, ids: number[]): Promise<MediaLinkRow[]> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];

  const rows = await db.select().from(schema.mediaLinks).where(inArray(schema.mediaLinks.id, uniqueIds));
  const rowById = new Map(rows.map((row) => [row.id, row]));
  return withLinkHeaders(db, uniqueIds
    .map((id) => rowById.get(id))
    .filter((row): row is typeof schema.mediaLinks.$inferSelect => Boolean(row))
    .map(serializeMediaLink));
}

export function listMediaLinksPage(
  db: Db,
  options: MediaLinkListFilters & { limit: number; offset: number },
  // Where the ids of a search are remembered between pages. A caller that passes a transaction names its database.
  snapshotOwner: Db = db
): Promise<MediaLinksPage> {
  const status = options.status ?? "current";
  const where = mediaLinkFilters({ ...options, status });
  return listMediaLinksPageRows(db, options, where, snapshotOwner);
}

// Generated by Postgres from the title, paths and target (migration 30). Not in the Drizzle schema, because Drizzle
// would try to write it on upserts.
const mediaLinkSearchText = sql`${schema.mediaLinks}.search_text`;

async function listMediaLinksPageRows(
  db: Db,
  options: MediaLinkListFilters & { limit: number; offset: number },
  where: SQL<unknown> | undefined,
  snapshotOwner: Db
): Promise<MediaLinksPage> {
  // Words without typo allowance are decided by the LIKE tests alone, so only typo-tolerant searches need the matcher.
  const terms = parseSearchQuery(options.search ?? "");
  if (terms.some((term) => term.maxEdits > 0)) return listSearchedMediaLinksPage(db, options, terms, where, snapshotOwner);
  const rows = where
    ? await db.select().from(schema.mediaLinks).where(where).orderBy(desc(schema.mediaLinks.id)).limit(options.limit).offset(options.offset)
    : await db.select().from(schema.mediaLinks).orderBy(desc(schema.mediaLinks.id)).limit(options.limit).offset(options.offset);
  const totalRow = where
    ? await first(db.select({ value: count() }).from(schema.mediaLinks).where(where).limit(1))
    : await first(db.select({ value: count() }).from(schema.mediaLinks).limit(1));
  const total = Number(totalRow?.value ?? 0);
  return {
    rows: await withLinkHeaders(db, rows.map(serializeMediaLink)),
    total,
    limit: options.limit,
    offset: options.offset,
    hasMore: options.offset + rows.length < total
  };
}

// The work list reads every page of a search back to back. The first page works out the matching ids and later pages
// reuse them for a short while, so a broad word does not rescan the table once per page.
const searchSnapshotTtlMs = 30_000;
const searchSnapshotLimit = 32;
const searchMatchBatch = 2_000;
const searchSnapshotsByDb = new WeakMap<Db, Map<string, { ids: number[]; createdAt: number }>>();

async function matchingMediaLinkIds(db: Db, options: MediaLinkListFilters & { offset: number }, terms: SearchTerm[], where: SQL<unknown> | undefined, snapshotOwner: Db): Promise<number[]> {
  const searchSnapshots = searchSnapshotsByDb.get(snapshotOwner) ?? new Map<string, { ids: number[]; createdAt: number }>();
  searchSnapshotsByDb.set(snapshotOwner, searchSnapshots);
  const key = JSON.stringify([options.kind, options.section, options.storagePolicy, options.relativePathPrefix, options.status, terms]);
  const snapshot = searchSnapshots.get(key);
  if (options.offset > 0 && snapshot && Date.now() - snapshot.createdAt < searchSnapshotTtlMs) return snapshot.ids;
  const candidates = await db
    .select({ id: schema.mediaLinks.id, text: sql<string | null>`${mediaLinkSearchText}` })
    .from(schema.mediaLinks)
    .where(where)
    .orderBy(desc(schema.mediaLinks.id));
  const ids: number[] = [];
  for (const [index, candidate] of candidates.entries()) {
    // The matcher runs on the CPU, so a search over the whole library lets other requests in between.
    if (index > 0 && index % searchMatchBatch === 0) await yieldToEventLoop();
    if (matchesNormalizedSearch(terms, candidate.text)) ids.push(candidate.id);
  }
  searchSnapshots.delete(key);
  if (searchSnapshots.size >= searchSnapshotLimit) searchSnapshots.delete(searchSnapshots.keys().next().value!);
  searchSnapshots.set(key, { ids, createdAt: Date.now() });
  return ids;
}

// SQL narrows the rows with plain LIKE tests on the normalised column, then the shared matcher decides on the ids and
// texts alone. Only the requested page is read in full, in the usual newest-first order.
async function listSearchedMediaLinksPage(
  db: Db,
  options: MediaLinkListFilters & { limit: number; offset: number },
  terms: SearchTerm[],
  where: SQL<unknown> | undefined,
  snapshotOwner: Db
): Promise<MediaLinksPage> {
  const matchingIds = await matchingMediaLinkIds(db, options, terms, where, snapshotOwner);
  const pageIds = matchingIds.slice(options.offset, options.offset + options.limit);
  const rows = pageIds.length > 0 ? await db.select().from(schema.mediaLinks).where(inArray(schema.mediaLinks.id, pageIds)) : [];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const pageRows = pageIds.map((id) => rowById.get(id)).filter((row): row is typeof schema.mediaLinks.$inferSelect => Boolean(row));
  return {
    rows: await withLinkHeaders(db, pageRows.map(serializeMediaLink)),
    total: matchingIds.length,
    limit: options.limit,
    offset: options.offset,
    hasMore: options.offset + pageRows.length < matchingIds.length
  };
}

function normalizeTreePrefix(prefix = ""): string {
  return prefix
    .replace(/\\/g, "/")
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

function parentTreePrefix(prefix: string): string | null {
  const parts = prefix.split("/").filter(Boolean);
  if (parts.length <= 1) return null;
  return parts.slice(0, -1).join("/");
}

function mediaLinkTreeWhere(options: { section: string; kind?: MediaLinkTreeKindFilter; status?: "current" | "missing" | "all" }, prefix: string) {
  const status = options.status ?? "current";
  const filters: SQL<unknown>[] = [sql`ml.section = ${options.section}`];
  if (options.kind && options.kind !== "mixed") filters.push(sql`ml.kind = ${options.kind}`);
  if (status === "current") filters.push(sql`ml.missing_since is null`);
  if (status === "missing") filters.push(sql`ml.missing_since is not null`);
  if (prefix) filters.push(sql`substr(ml.relative_path, 1, ${prefix.length + 1}) = ${`${prefix}/`}`);
  return sql.join(filters, sql` and `);
}

function mediaLinkRemainingSql(prefix: string): SQL<unknown> {
  return prefix ? sql`substr(ml.relative_path, ${prefix.length + 2})` : sql`ml.relative_path`;
}

type MediaLinkTreeAggregateRow = {
  name: string;
  isFolder: number;
  totalLinks: number;
  childFolderCount: number;
  remoteLinks: number;
  localLinks: number;
  brokenLinks: number;
  otherLinks: number;
  nonMediaLinks: number;
  actionableRemoteLinks: number;
  actionableLocalLinks: number;
  assignedRemoteLinks: number;
  unassignedRemoteLinks: number;
  unassignedLocalLinks: number;
};

type RawMediaLinkRow = {
  id: number;
  section: string;
  itemName: string;
  relativePath: string;
  linkPath: string;
  targetPath: string;
  kind: string;
  targetExists: number | boolean;
  isMedia: number | boolean;
  storagePolicy: string | null;
  resolvedStorageFileId: number | null;
  sizeBytes: number | null;
  headerStatus?: string | null;
  headerReason?: string | null;
  headerCheckedAt?: string | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  lastChangedAt: string | null;
  missingSince: string | null;
  updatedAt: string;
};

function serializeRawMediaLink(row: RawMediaLinkRow): MediaLinkRow {
  return {
    id: row.id,
    section: row.section,
    itemName: row.itemName,
    relativePath: row.relativePath,
    linkPath: row.linkPath,
    targetPath: row.targetPath,
    kind: row.kind as LinkKind,
    targetExists: Boolean(row.targetExists),
    isMedia: Boolean(row.isMedia),
    storagePolicy: normalizeStoragePolicy(row.storagePolicy),
    resolvedStorageFileId: row.resolvedStorageFileId,
    sizeBytes: row.sizeBytes,
    header: headerStateOf({ headerStatus: row.headerStatus ?? null, headerReason: row.headerReason ?? null, headerCheckedAt: row.headerCheckedAt ?? null }),
    firstSeenAt: row.firstSeenAt ?? row.updatedAt,
    lastSeenAt: row.lastSeenAt ?? row.updatedAt,
    lastChangedAt: row.lastChangedAt ?? row.updatedAt,
    missingSince: row.missingSince,
    updatedAt: row.updatedAt
  };
}

export function listMediaLinkTree(
  db: Db,
  options: { section: string; prefix?: string; kind?: MediaLinkTreeKindFilter; status?: "current" | "missing" | "all" }
): Promise<MediaLinkTree> {
  return listMediaLinkTreeRows(db, options);
}

async function listMediaLinkTreeRows(
  db: Db,
  options: { section: string; prefix?: string; kind?: MediaLinkTreeKindFilter; status?: "current" | "missing" | "all" }
): Promise<MediaLinkTree> {
  const prefix = normalizeTreePrefix(options.prefix);
  const where = mediaLinkTreeWhere(options, prefix);
  const remaining = mediaLinkRemainingSql(prefix);
  const mixedHaving =
    options.kind === "mixed" && !prefix
      ? sql`having sum(case when kind = 'remote' then 1 else 0 end) > 0 and sum(case when kind = 'local' then 1 else 0 end) > 0`
      : sql``;
  const rows = await dbAll<MediaLinkTreeAggregateRow>(db, sql`
    with tree_rows as (
      select
        case
          when position('/' in ${remaining}) > 0 then substring(${remaining} from 1 for position('/' in ${remaining}) - 1)
          else ${remaining}
        end as name,
        case when position('/' in ${remaining}) > 0 then true else false end as is_folder,
        case
          when position('/' in ${remaining}) > 0 then substring(${remaining} from position('/' in ${remaining}) + 1)
          else ''
        end as child_path,
        ml.kind as kind,
        ml.storage_policy as storage_policy
      from media_links ml
      where ${where}
        and ${remaining} <> ''
    )
    select
      name,
      is_folder as "isFolder",
      count(*) as "totalLinks",
      count(distinct case
        when position('/' in child_path) > 0 then substring(child_path from 1 for position('/' in child_path) - 1)
        else null
      end) as "childFolderCount",
      sum(case when kind = 'remote' then 1 else 0 end) as "remoteLinks",
      sum(case when kind = 'local' then 1 else 0 end) as "localLinks",
      sum(case when kind = 'broken' then 1 else 0 end) as "brokenLinks",
      sum(case when kind = 'other' then 1 else 0 end) as "otherLinks",
      sum(case when kind = 'non_media' then 1 else 0 end) as "nonMediaLinks",
      sum(case when kind = 'remote' and storage_policy = 'location_1' then 1 else 0 end) as "actionableRemoteLinks",
      sum(case when kind = 'local' and storage_policy = 'location_2' then 1 else 0 end) as "actionableLocalLinks",
      sum(case when kind = 'remote' and storage_policy = 'location_2' then 1 else 0 end) as "assignedRemoteLinks",
      sum(case when kind = 'remote' and storage_policy = 'unassigned' then 1 else 0 end) as "unassignedRemoteLinks",
      sum(case when kind = 'local' and storage_policy = 'unassigned' then 1 else 0 end) as "unassignedLocalLinks"
    from tree_rows
    group by name, is_folder
    ${mixedHaving}
    order by is_folder desc, lower(name)
  `);
  const directLinks = await dbAll<RawMediaLinkRow>(db, sql`
    select
      ml.id,
      ml.section,
      ml.item_name as "itemName",
      ml.relative_path as "relativePath",
      ml.link_path as "linkPath",
      ml.target_path as "targetPath",
      ml.kind,
      ml.target_exists as "targetExists",
      ml.is_media as "isMedia",
      ml.storage_policy as "storagePolicy",
      ml.resolved_storage_file_id as "resolvedStorageFileId",
      ml.size_bytes as "sizeBytes",
      ml.first_seen_at as "firstSeenAt",
      ml.last_seen_at as "lastSeenAt",
      ml.last_changed_at as "lastChangedAt",
      ml.missing_since as "missingSince",
      ml.updated_at as "updatedAt",
      hf.header_status as "headerStatus",
      hf.header_reason as "headerReason",
      hf.header_checked_at as "headerCheckedAt"
    from media_links ml
    left join storage_files hf on hf.id = ml.resolved_storage_file_id
    where ${where}
      and position('/' in ${remaining}) = 0
    order by lower(${remaining})
  `);
  const linkByPath = new Map(directLinks.map((link) => [link.relativePath, serializeRawMediaLink(link)]));
  const nodes: MediaLinkTreeNode[] = rows.map((row) => {
    const path = prefix ? `${prefix}/${row.name}` : row.name;
    return {
      type: row.isFolder ? "folder" : "link",
      name: row.name,
      path,
      totalLinks: Number(row.totalLinks ?? 0),
      childFolderCount: Number(row.childFolderCount ?? 0),
      remoteLinks: Number(row.remoteLinks ?? 0),
      localLinks: Number(row.localLinks ?? 0),
      brokenLinks: Number(row.brokenLinks ?? 0),
      otherLinks: Number(row.otherLinks ?? 0),
      nonMediaLinks: Number(row.nonMediaLinks ?? 0),
      actionableRemoteLinks: Number(row.actionableRemoteLinks ?? 0),
      actionableLocalLinks: Number(row.actionableLocalLinks ?? 0),
      assignedRemoteLinks: Number(row.assignedRemoteLinks ?? 0),
      unassignedRemoteLinks: Number(row.unassignedRemoteLinks ?? 0),
      unassignedLocalLinks: Number(row.unassignedLocalLinks ?? 0),
      link: row.isFolder ? null : linkByPath.get(path) ?? null
    };
  });

  return {
    section: options.section,
    prefix,
    parentPrefix: parentTreePrefix(prefix),
    totalLinks: nodes.reduce((total, node) => total + node.totalLinks, 0),
    nodes
  };
}

export async function listStorageFiles(db: Db, rootType?: StorageRootType, orphanOnly = false, status: "current" | "missing" | "all" = "current"): Promise<StorageFileRow[]> {
  const linkCountByStorageId = new Map<number, number>();
  for (const link of await db.select().from(schema.mediaLinks)) {
    if (link.missingSince || link.resolvedStorageFileId == null) continue;
    linkCountByStorageId.set(link.resolvedStorageFileId, (linkCountByStorageId.get(link.resolvedStorageFileId) ?? 0) + 1);
  }
  return (await db.select().from(schema.storageFiles))
    .filter((row) => !rootType || row.rootType === rootType)
    .filter((row) => status === "all" || (status === "current" ? !row.missingSince : Boolean(row.missingSince)))
    .map((row) => {
      const linkCount = linkCountByStorageId.get(row.id) ?? 0;
      return {
        id: row.id,
        rootType: row.rootType as StorageRootType,
        rootPath: row.rootPath,
        section: row.section,
        itemName: row.itemName,
        relativePath: row.relativePath,
        filePath: row.filePath,
        storagePolicy: normalizeStoragePolicy(row.storagePolicy),
        sizeBytes: row.sizeBytes,
        mtimeMs: row.mtimeMs,
        allocatedBytes: row.allocatedBytes,
        hollow: effectiveIntegrity(row.sizeBytes, row.allocatedBytes, row.integrity) === "hollow",
        integrity: effectiveIntegrity(row.sizeBytes, row.allocatedBytes, row.integrity),
        zeroSamples: row.integrityZeroSamples,
        integrityCheckedAt: row.integrityCheckedAt,
        // Only linked files are header-checked; an orphan's old result is not shown.
        header: linkCount > 0 ? headerStateOf(row) : null,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        lastChangedAt: row.lastChangedAt,
        missingSince: row.missingSince,
        updatedAt: row.updatedAt,
        linkCount,
        linked: linkCount > 0
      };
    })
    .filter((row) => !orphanOnly || !row.linked);
}

type StorageFileTreeAggregateRow = {
  name: string;
  isFolder: number;
  totalFiles: number;
  childFolderCount: number;
  linkedFiles: number;
  orphanFiles: number;
  actionableRemoteFiles: number;
  actionableLocalFiles: number;
  assignedRemoteFiles: number;
  unassignedRemoteFiles: number;
  unassignedLocalFiles: number;
  sizeBytes: number;
  mtimeMs: number | null;
};

type RawStorageFileRow = {
  id: number;
  rootType: string;
  rootPath: string;
  section: string;
  itemName: string;
  relativePath: string;
  filePath: string;
  storagePolicy: string | null;
  sizeBytes: number;
  mtimeMs: number;
  allocatedBytes: number | string | null;
  integrity: string | null;
  integrityZeroSamples: number | null;
  integrityCheckedAt: string | null;
  headerStatus: string | null;
  headerReason: string | null;
  headerCheckedAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  lastChangedAt: string;
  missingSince: string | null;
  updatedAt: string;
  linkCount: number;
};

function serializeRawStorageFile(row: RawStorageFileRow): StorageFileRow {
  const linkCount = Number(row.linkCount ?? 0);
  const allocatedBytes = row.allocatedBytes == null ? null : Number(row.allocatedBytes);
  return {
    id: row.id,
    rootType: row.rootType as StorageRootType,
    rootPath: row.rootPath,
    section: row.section,
    itemName: row.itemName,
    relativePath: row.relativePath,
    filePath: row.filePath,
    storagePolicy: normalizeStoragePolicy(row.storagePolicy),
    sizeBytes: row.sizeBytes,
    mtimeMs: row.mtimeMs,
    allocatedBytes: allocatedBytes,
    hollow: effectiveIntegrity(Number(row.sizeBytes), allocatedBytes, row.integrity) === "hollow",
    integrity: effectiveIntegrity(Number(row.sizeBytes), allocatedBytes, row.integrity),
    zeroSamples: row.integrityZeroSamples == null ? null : Number(row.integrityZeroSamples),
    integrityCheckedAt: row.integrityCheckedAt,
    // Only linked files are header-checked; an orphan's old result is not shown.
    header: linkCount > 0 ? headerStateOf(row) : null,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    lastChangedAt: row.lastChangedAt,
    missingSince: row.missingSince,
    updatedAt: row.updatedAt,
    linkCount,
    linked: linkCount > 0
  };
}

function storageFileTreeWhere(options: { rootType: StorageRootType; orphanOnly?: boolean; status?: "current" | "missing" | "all" }, prefix: string) {
  const status = options.status ?? "current";
  const filters: SQL<unknown>[] = [sql`sf.root_type = ${options.rootType}`];
  if (status === "current") filters.push(sql`sf.missing_since is null`);
  if (status === "missing") filters.push(sql`sf.missing_since is not null`);
  if (options.orphanOnly) {
    filters.push(sql`not exists (
      select 1
      from media_links ml
      where ml.missing_since is null and ml.resolved_storage_file_id = sf.id
    )`);
  }
  if (prefix) filters.push(sql`substr(sf.relative_path, 1, ${prefix.length + 1}) = ${`${prefix}/`}`);
  return sql.join(filters, sql` and `);
}

function storageFileRemainingSql(prefix: string): SQL<unknown> {
  return prefix ? sql`substr(sf.relative_path, ${prefix.length + 2})` : sql`sf.relative_path`;
}

export function listStorageFileTree(
  db: Db,
  options: { rootType: StorageRootType; prefix?: string; orphanOnly?: boolean; status?: "current" | "missing" | "all" }
): Promise<StorageFileTree> {
  return listStorageFileTreeRows(db, options);
}

async function listStorageFileTreeRows(
  db: Db,
  options: { rootType: StorageRootType; prefix?: string; orphanOnly?: boolean; status?: "current" | "missing" | "all" }
): Promise<StorageFileTree> {
  const prefix = normalizeTreePrefix(options.prefix);
  const where = storageFileTreeWhere(options, prefix);
  const remaining = storageFileRemainingSql(prefix);
  const rows = await dbAll<StorageFileTreeAggregateRow>(db, sql`
    with tree_rows as (
      select
        case
          when position('/' in ${remaining}) > 0 then substring(${remaining} from 1 for position('/' in ${remaining}) - 1)
          else ${remaining}
        end as name,
        case when position('/' in ${remaining}) > 0 then true else false end as is_folder,
        case
          when position('/' in ${remaining}) > 0 then substring(${remaining} from position('/' in ${remaining}) + 1)
          else ''
        end as child_path,
        exists (
          select 1
          from media_links ml
          where ml.missing_since is null and ml.resolved_storage_file_id = sf.id
        ) as linked,
        sf.root_type as root_type,
        sf.storage_policy as storage_policy,
        sf.size_bytes as size_bytes,
        sf.mtime_ms as mtime_ms
      from storage_files sf
      where ${where}
        and ${remaining} <> ''
    )
    select
      name,
      is_folder as "isFolder",
      count(*) as "totalFiles",
      count(distinct case
        when position('/' in child_path) > 0 then substring(child_path from 1 for position('/' in child_path) - 1)
        else null
      end) as "childFolderCount",
      sum(case when linked then 1 else 0 end) as "linkedFiles",
      sum(case when linked then 0 else 1 end) as "orphanFiles",
      sum(case when linked = false and root_type = 'remote' and storage_policy = 'location_1' then 1 else 0 end) as "actionableRemoteFiles",
      sum(case when linked = false and root_type = 'local' and storage_policy = 'location_2' then 1 else 0 end) as "actionableLocalFiles",
      sum(case when linked = false and root_type = 'remote' and storage_policy = 'location_2' then 1 else 0 end) as "assignedRemoteFiles",
      sum(case when linked = false and root_type = 'remote' and storage_policy = 'unassigned' then 1 else 0 end) as "unassignedRemoteFiles",
      sum(case when linked = false and root_type = 'local' and storage_policy = 'unassigned' then 1 else 0 end) as "unassignedLocalFiles",
      sum(size_bytes) as "sizeBytes",
      max(mtime_ms) as "mtimeMs"
    from tree_rows
    group by name, is_folder
    order by is_folder desc, lower(name)
  `);
  const directFiles = await dbAll<RawStorageFileRow>(db, sql`
    select
      sf.id,
      sf.root_type as "rootType",
      sf.root_path as "rootPath",
      sf.section,
      sf.item_name as "itemName",
      sf.relative_path as "relativePath",
      sf.file_path as "filePath",
      sf.storage_policy as "storagePolicy",
      sf.size_bytes as "sizeBytes",
      sf.mtime_ms as "mtimeMs",
      sf.allocated_bytes as "allocatedBytes",
      sf.integrity,
      sf.integrity_zero_samples as "integrityZeroSamples",
      sf.integrity_checked_at as "integrityCheckedAt",
      sf.header_status as "headerStatus",
      sf.header_reason as "headerReason",
      sf.header_checked_at as "headerCheckedAt",
      sf.first_seen_at as "firstSeenAt",
      sf.last_seen_at as "lastSeenAt",
      sf.last_changed_at as "lastChangedAt",
      sf.missing_since as "missingSince",
      sf.updated_at as "updatedAt",
      (
        select count(*)
        from media_links ml
        where ml.missing_since is null and ml.resolved_storage_file_id = sf.id
      ) as "linkCount"
    from storage_files sf
    where ${where}
      and position('/' in ${remaining}) = 0
    order by lower(${remaining})
  `);
  const fileByPath = new Map(directFiles.map((file) => [file.relativePath, serializeRawStorageFile(file)]));
  const nodes: StorageFileTreeNode[] = rows.map((row) => {
    const nodePath = prefix ? `${prefix}/${row.name}` : row.name;
    return {
      type: row.isFolder ? "folder" : "file",
      name: row.name,
      path: nodePath,
      totalFiles: Number(row.totalFiles ?? 0),
      childFolderCount: Number(row.childFolderCount ?? 0),
      linkedFiles: Number(row.linkedFiles ?? 0),
      orphanFiles: Number(row.orphanFiles ?? 0),
      actionableRemoteFiles: Number(row.actionableRemoteFiles ?? 0),
      actionableLocalFiles: Number(row.actionableLocalFiles ?? 0),
      assignedRemoteFiles: Number(row.assignedRemoteFiles ?? 0),
      unassignedRemoteFiles: Number(row.unassignedRemoteFiles ?? 0),
      unassignedLocalFiles: Number(row.unassignedLocalFiles ?? 0),
      sizeBytes: Number(row.sizeBytes ?? 0),
      mtimeMs: row.mtimeMs == null ? null : Number(row.mtimeMs),
      file: row.isFolder ? null : fileByPath.get(nodePath) ?? null
    };
  });

  return {
    rootType: options.rootType,
    prefix,
    parentPrefix: parentTreePrefix(prefix),
    totalFiles: nodes.reduce((total, node) => total + node.totalFiles, 0),
    nodes
  };
}

export async function getInventorySummary(db: Db): Promise<InventorySummary> {
  const [links, files] = await Promise.all([
    dbGet<Record<string, number>>(db, sql`
      select
        count(*) filter (where missing_since is null) as "totalLinks",
        count(*) filter (where missing_since is null and kind = 'remote') as "remoteLinks",
        count(*) filter (where missing_since is null and kind = 'local') as "localLinks",
        count(*) filter (where missing_since is null and kind = 'broken') as "brokenLinks",
        count(*) filter (where missing_since is null and kind = 'other') as "otherLinks",
        count(*) filter (where missing_since is null and kind = 'non_media') as "nonMediaLinks",
        count(*) filter (where missing_since is null and kind = 'remote' and storage_policy = 'location_1') as "actionableRemoteLinks",
        count(*) filter (where missing_since is null and kind = 'local' and storage_policy = 'location_2') as "actionableLocalLinks",
        count(*) filter (where missing_since is null and kind = 'remote' and storage_policy = 'location_2') as "assignedRemoteLinks",
        count(*) filter (where missing_since is null and kind = 'remote' and storage_policy = 'unassigned') as "unassignedRemoteLinks",
        count(*) filter (where missing_since is null and kind = 'local' and storage_policy = 'unassigned') as "unassignedLocalLinks",
        count(*) filter (where missing_since is not null) as "missingLinks"
      from media_links
    `),
    dbGet<Record<string, number>>(db, sql`
      with file_state as (
        select
          sf.root_type,
          sf.missing_since,
          not exists (
            select 1
            from media_links ml
            where ml.missing_since is null
              and ml.resolved_storage_file_id = sf.id
          ) as orphaned
        from storage_files sf
      )
      select
        count(*) filter (where missing_since is null and root_type = 'local') as "localFiles",
        count(*) filter (where missing_since is null and root_type = 'remote') as "remoteFiles",
        count(*) filter (where missing_since is null and root_type = 'remote' and orphaned) as "unassignedRemoteFiles",
        count(*) filter (where missing_since is null and root_type = 'local' and orphaned) as "unassignedLocalFiles",
        count(*) filter (where missing_since is null and root_type = 'local' and orphaned) as "localOrphanFiles",
        count(*) filter (where missing_since is null and root_type = 'remote' and orphaned) as "remoteOrphanFiles",
        count(*) filter (where missing_since is not null and root_type = 'local') as "missingLocalFiles",
        count(*) filter (where missing_since is not null and root_type = 'remote') as "missingRemoteFiles"
      from file_state
    `)
  ]);
  const linkCount = (key: string) => Number(links?.[key] ?? 0);
  const fileCount = (key: string) => Number(files?.[key] ?? 0);
  return {
    totalLinks: linkCount("totalLinks"),
    remoteLinks: linkCount("remoteLinks"),
    localLinks: linkCount("localLinks"),
    brokenLinks: linkCount("brokenLinks"),
    otherLinks: linkCount("otherLinks"),
    nonMediaLinks: linkCount("nonMediaLinks"),
    actionableRemoteLinks: linkCount("actionableRemoteLinks"),
    actionableLocalLinks: linkCount("actionableLocalLinks"),
    assignedRemoteLinks: linkCount("assignedRemoteLinks"),
    unassignedRemoteLinks: linkCount("unassignedRemoteLinks"),
    unassignedLocalLinks: linkCount("unassignedLocalLinks"),
    localFiles: fileCount("localFiles"),
    remoteFiles: fileCount("remoteFiles"),
    actionableRemoteFiles: 0,
    actionableLocalFiles: 0,
    assignedRemoteFiles: 0,
    unassignedRemoteFiles: fileCount("unassignedRemoteFiles"),
    unassignedLocalFiles: fileCount("unassignedLocalFiles"),
    localOrphanFiles: fileCount("localOrphanFiles"),
    remoteOrphanFiles: fileCount("remoteOrphanFiles"),
    missingLinks: linkCount("missingLinks"),
    missingLocalFiles: fileCount("missingLocalFiles"),
    missingRemoteFiles: fileCount("missingRemoteFiles")
  };
}

type SectionScanTimestampRow = {
  section: string | null;
  lastSeenAt: string | null;
};

type CompletedScanTimestampRow = {
  startedAt: string;
  finishedAt: string | null;
  progress: string;
  options: string;
};

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringArrayFromUnknown(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((section): section is string => typeof section === "string") : undefined;
}

function scanTitleScopesFromUnknown(value: unknown): ScanTitleScope[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((scope) => recordFromUnknown(scope))
    .filter((scope): scope is Record<string, unknown> => Boolean(scope))
    .filter((scope) => typeof scope.section === "string" && typeof scope.itemName === "string")
    .map((scope) => ({ section: String(scope.section), itemName: String(scope.itemName) }));
}

function scanOptionsFromProgress(progress: string, optionsJson: string): Partial<ScanOptions> | null {
  try {
    const parsed = recordFromUnknown(JSON.parse(progress));
    const options = recordFromUnknown(JSON.parse(optionsJson)) ?? recordFromUnknown(parsed?.options);
    if (!options) return null;
    return {
      scanSymlinks: options.scanSymlinks === true,
      scanLocal: options.scanLocal === true,
      scanRemote: options.scanRemote === true,
      symlinkSections: stringArrayFromUnknown(options.symlinkSections),
      localSections: stringArrayFromUnknown(options.localSections),
      titleScopes: scanTitleScopesFromUnknown(options.titleScopes),
      ...(typeof options.confirmBrokenLinks === "number" ? { confirmBrokenLinks: options.confirmBrokenLinks } : {}),
      sections: stringArrayFromUnknown(options.sections)
    };
  } catch {
    return null;
  }
}

function setLatestTimestamp(timestamps: Map<string, string>, key: string, value: string | null): void {
  if (!value) return;
  const current = timestamps.get(key);
  if (!current || Date.parse(value) > Date.parse(current)) timestamps.set(key, value);
}

function selectedScanSections(sections: string[] | undefined, legacySections: string[] | undefined, configuredSections: string[]): string[] {
  const selectedSections = sections ?? legacySections ?? configuredSections;
  const configured = new Set(configuredSections);
  return [...new Set(selectedSections)].filter((section) => configured.has(section));
}

async function completedScanRows(db: Db): Promise<CompletedScanTimestampRow[]> {
  // Scan runs keep their own options, so timestamps survive pruning of old job history.
  return dbAll<CompletedScanTimestampRow>(db, sql`
    select
      sr.started_at as "startedAt",
      sr.finished_at as "finishedAt",
      coalesce(j.progress, '{}') as progress,
      coalesce(nullif(sr.options, '{}'), j.options, '{}') as options
    from scan_runs sr
    left join jobs j on j.id = sr.job_id
    where sr.status = 'completed'
    order by sr.finished_at asc, sr.started_at asc
  `);
}

/**
 * When the newest completed scan of each whole section began. Title rescans and scans that failed or were cancelled
 * do not count, and neither do link sightings. A link made after a scan began may not have been seen, so its start is what counts.
 */
export async function completeSymlinkScanTimes(db: Db, configuredSections: string[]): Promise<Map<string, string>> {
  const times = new Map<string, string>();
  for (const scan of await completedScanRows(db)) {
    const options = scanOptionsFromProgress(scan.progress, scan.options);
    if (!options?.scanSymlinks || options.titleScopes?.length) continue;
    for (const section of selectedScanSections(options.symlinkSections, options.sections, configuredSections)) setLatestTimestamp(times, section, scan.startedAt);
  }
  return times;
}

export interface WholeLibraryScan {
  startedAt: string;
  finishedAt: string | null;
  brokenLinks: number;
  /** The broken link count the person who started this scan confirmed as real. */
  confirmedBrokenLinks: number | null;
}

/**
 * Completed symlink scans that covered every configured library folder, newest first, with the broken links each found.
 * Title rescans and folder-scoped scans are left out, since their counts cover only part of the library.
 */
export async function wholeLibrarySymlinkScans(db: Db, configuredSections: string[], limit: number): Promise<WholeLibraryScan[]> {
  const rows = await dbAll<{ startedAt: string; finishedAt: string | null; progress: string; options: string; brokenLinks: number }>(db, sql`
    select
      sr.started_at as "startedAt",
      sr.finished_at as "finishedAt",
      coalesce(j.progress, '{}') as progress,
      coalesce(nullif(sr.options, '{}'), j.options, '{}') as options,
      sr.broken_links as "brokenLinks"
    from scan_runs sr
    left join jobs j on j.id = sr.job_id
    where sr.status = 'completed' and sr.options not like '%"titleScopes"%'
    order by sr.finished_at desc nulls last, sr.started_at desc, sr.id desc
    limit ${Math.max(200, limit * 3)}
  `);
  const result: WholeLibraryScan[] = [];
  for (const row of rows) {
    const options = scanOptionsFromProgress(row.progress, row.options);
    if (!options?.scanSymlinks || options.titleScopes?.length) continue;
    const covered = new Set(selectedScanSections(options.symlinkSections, options.sections, configuredSections));
    if (configuredSections.some((section) => !covered.has(section))) continue;
    result.push({ startedAt: row.startedAt, finishedAt: row.finishedAt, brokenLinks: Number(row.brokenLinks), confirmedBrokenLinks: options.confirmBrokenLinks ?? null });
    if (result.length >= limit) break;
  }
  return result;
}

export async function getInventoryScanTimestamps(db: Db): Promise<InventoryScanTimestamps> {
  const configuredSections = (await getSectionSettings(db)).sections;
  const symlinkSectionTimestamps = new Map<string, string>();
  const localSectionTimestamps = new Map<string, string>();
  let remoteRoot: string | null = null;

  const completedScans = await completedScanRows(db);

  for (const scan of completedScans) {
    const options = scanOptionsFromProgress(scan.progress, scan.options);
    if (!options) continue;
    const timestamp = scan.finishedAt ?? scan.startedAt;

    if (options.scanSymlinks && !options.titleScopes?.length) {
      for (const section of selectedScanSections(options.symlinkSections, options.sections, configuredSections)) setLatestTimestamp(symlinkSectionTimestamps, section, timestamp);
    }

    if (options.scanLocal) {
      for (const section of selectedScanSections(options.localSections, options.sections, configuredSections)) setLatestTimestamp(localSectionTimestamps, section, timestamp);
    }

    if (options.scanRemote && (!remoteRoot || Date.parse(timestamp) > Date.parse(remoteRoot))) remoteRoot = timestamp;
  }

  const symlinkRows = await dbAll<SectionScanTimestampRow>(db, sql`
    select section, max(last_seen_at) as "lastSeenAt"
    from media_links
    where missing_since is null
    group by section
  `);
  const localRows = await dbAll<SectionScanTimestampRow>(db, sql`
    select section, max("lastSeenAt") as "lastSeenAt"
    from (
      select
        case
          when position('/' in relative_path) > 0 then substring(relative_path from 1 for position('/' in relative_path) - 1)
          else relative_path
        end as section,
        last_seen_at as "lastSeenAt"
      from storage_files
      where root_type = 'local' and missing_since is null
    ) local_scan_timestamps
    group by section
  `);
  const remoteRow = await dbGet<{ lastSeenAt: string | null }>(db, sql`
    select max(last_seen_at) as "lastSeenAt"
    from storage_files
    where root_type = 'remote' and missing_since is null
  `);

  for (const row of symlinkRows) {
    if (row.section && !symlinkSectionTimestamps.has(row.section)) setLatestTimestamp(symlinkSectionTimestamps, row.section, row.lastSeenAt);
  }

  // Symlink scans refresh last_seen_at on link targets, so storage sightings only stand in for scans that predate scan run options.
  for (const row of localRows) {
    if (row.section && !localSectionTimestamps.has(row.section)) setLatestTimestamp(localSectionTimestamps, row.section, row.lastSeenAt);
  }

  if (!remoteRoot && remoteRow?.lastSeenAt) remoteRoot = remoteRow.lastSeenAt;

  return {
    symlinkSections: Object.fromEntries(symlinkSectionTimestamps),
    localSections: Object.fromEntries(localSectionTimestamps),
    remoteRoot
  };
}

export async function listSectionSummaries(db: Db): Promise<SectionSummary[]> {
  const sectionRows = await db.select().from(schema.sections);
  const sectionTitles = Object.fromEntries(sectionRows.map((row) => [row.name, row.displayName]));
  const sectionTypes = Object.fromEntries(sectionRows.map((row) => [row.name, row.contentType as SectionContentType | null]));
  const sections = sectionRows.map((row) => row.name);
  const links = (await listMediaLinks(db)).map((row) => ({
    section: row.section,
    itemName: row.itemName,
    relativePath: row.relativePath,
    linkPath: row.linkPath,
    targetPath: row.targetPath,
    kind: row.kind,
    targetExists: row.targetExists,
    isMedia: row.isMedia,
    storagePolicy: row.storagePolicy,
    sizeBytes: row.sizeBytes,
    targetMtimeMs: null,
    targetReadError: null
  }));
  return summarizeLinks(links, sections, sectionTitles, sectionTypes);
}
