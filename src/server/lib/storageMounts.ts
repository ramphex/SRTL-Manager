import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { PathsSettings } from "../../shared/types";
import { getJsonSetting, nowIso, setSetting, type DbExecutor } from "../db/database";
import { AppError } from "../errors";
import { withFilesystemTimeout } from "./filesystemSafety";
import { holdingFolderName, isPathInside } from "./media";
import { storageRootIdentityState } from "./pathConfiguration";

export type StorageRootType = "local" | "remote";

/** The storage could not be shown to be there, so nothing under it was changed. */
export class StorageNotMountedError extends AppError {
  constructor(message: string, detail?: string) {
    super(message, 409, { code: "storage_not_mounted", ...(detail === undefined ? {} : { detail }) });
  }
}

export interface StorageCheckOptions {
  /** A path under the root that is about to be used, so a second mount below the root is looked at too. */
  nearPath?: string;
  /**
   * The path was just found missing, and that is about to be taken as proof it was deleted. Asks for more: the
   * nearest folder above it must not have lost everything else the inventory lists there.
   */
  missing?: boolean;
}

function rootLabel(rootType: StorageRootType): string {
  return rootType === "local" ? "Local storage" : "Remote storage";
}

export function storageRootPath(paths: PathsSettings, rootType: StorageRootType): string {
  return rootType === "local" ? paths.localDir : paths.remoteDir;
}

async function inventoryHasFilesUnder(db: DbExecutor, rootType: StorageRootType, folder: string, except?: string): Promise<boolean> {
  const prefix = `${path.resolve(folder)}${path.sep}`;
  const rows = await db.execute(sql`
    select 1 from storage_files
    where root_type = ${rootType} and missing_since is null and starts_with(file_path, ${prefix})
      ${except === undefined ? sql`` : sql`and file_path <> ${path.resolve(except)}`}
    limit 1
  `);
  return rows.rows.length > 0;
}

const emptiedKey = (rootType: StorageRootType) => `emptiedStorage:${rootType}`;

/** When someone last confirmed that this storage was emptied on purpose, or null. */
export async function storageEmptiedAt(db: DbExecutor, paths: PathsSettings, rootType: StorageRootType): Promise<string | null> {
  const stored = await getJsonSetting<{ at?: unknown; root?: unknown } | null>(db, emptiedKey(rootType), null);
  return typeof stored?.at === "string" && stored.root === path.resolve(storageRootPath(paths, rootType)) ? stored.at : null;
}

export async function rememberStorageEmptied(db: DbExecutor, paths: PathsSettings, rootTypes: Iterable<StorageRootType>): Promise<void> {
  for (const rootType of rootTypes) await setSetting(db, emptiedKey(rootType), { at: nowIso(), root: path.resolve(storageRootPath(paths, rootType)) });
}

/**
 * Whether purged files should be in the holding area of this storage. Ones held before the storage was confirmed as
 * emptied are not expected there any more. They stay restorable all the same: the storage may turn up again.
 */
export async function expectsHeldFiles(db: DbExecutor, paths: PathsSettings, rootType: StorageRootType): Promise<boolean> {
  const emptiedAt = await storageEmptiedAt(db, paths, rootType);
  const rows = await db.execute(sql`
    select 1 from orphan_purge_operations
    where root_type = ${rootType} and stage = 'held' ${emptiedAt === null ? sql`` : sql`and coalesce(completed_at, updated_at) > ${emptiedAt}`}
    limit 1
  `);
  return rows.rows.length > 0;
}

/** "missing", "empty" or "used" for a folder, reading no more entries than needed; other errors are thrown. */
async function folderState(folder: string, ignoredName?: string): Promise<"missing" | "empty" | "used"> {
  try {
    const used = await withFilesystemTimeout(
      (async (): Promise<boolean> => {
        const directory = await fs.opendir(folder);
        try {
          for (;;) {
            const entry = await directory.read();
            if (!entry) return false;
            if (entry.name !== ignoredName) return true;
          }
        } finally {
          await directory.close().catch(() => undefined);
        }
      })(),
      `Checking ${folder}`
    );
    return used ? "used" : "empty";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
}

export async function readableFolderState(folder: string, ignoredName?: string): Promise<"missing" | "empty" | "used" | "unreadable"> {
  return folderState(folder, ignoredName).catch(() => "unreadable" as const);
}

/**
 * Why a storage root cannot be trusted right now, or null when it looks like the storage SRTL knows. An unmounted
 * share leaves a plain, usually empty folder behind, where every file reads as "not found" and new files land on the
 * wrong disk. A root does not have to be a mount point: a plain folder passes, and so does a new, empty one with
 * nothing recorded in it yet.
 */
export async function storageRootProblem(db: DbExecutor, paths: PathsSettings, rootType: StorageRootType, options: StorageCheckOptions = {}): Promise<string | null> {
  const root = storageRootPath(paths, rootType);
  const label = rootLabel(rootType);
  if (!root) return `${label} is not set`;
  const identity = await storageRootIdentityState(db, rootType, root);
  if (identity === "unreadable") return `${label} is missing or cannot be read`;
  if (identity === "different") return `${label} is not the storage SRTL was set up with; it may not be mounted`;
  const rootState = await readableFolderState(root, holdingFolderName);
  if (rootState === "missing") return `${label} is missing or cannot be read`;
  if (rootState === "unreadable") return `${label} cannot be read`;
  if (rootState === "empty") {
    if (await inventoryHasFilesUnder(db, rootType, root)) return `${label} is empty but has files recorded in it; it may not be mounted`;
    if ((await expectsHeldFiles(db, paths, rootType)) && (await readableFolderState(path.join(root, holdingFolderName))) !== "used") {
      return `${label} is empty but holds purged files; it may not be mounted`;
    }
  }
  if (options.nearPath === undefined || !isPathInside(root, options.nearPath)) return null;
  const nearPath = path.resolve(options.nearPath);
  const parts = path.relative(path.resolve(root), path.dirname(nearPath)).split(path.sep).filter(Boolean);
  let folder = path.resolve(root);
  for (const [depth, part] of parts.entries()) {
    folder = path.join(folder, part);
    const state = await readableFolderState(folder);
    if (state === "unreadable") return `${label} cannot be read`;
    if (state === "used") {
      if (options.missing) continue;
      return null;
    }
    const lostMore = (options.missing || state === "empty") && (await inventoryHasFilesUnder(db, rootType, folder, nearPath));
    if (lostMore) {
      return depth === 0
        ? `A folder on ${label.toLowerCase()} is empty or gone but has files recorded in it; it may not be mounted`
        : `Other files recorded next to this one on ${label.toLowerCase()} are gone too; it may not be mounted, or it needs a new scan`;
    }
    return null;
  }
  return null;
}

/** Throws, naming the reason, unless the storage root looks like the storage SRTL knows. */
export async function assertStorageMounted(db: DbExecutor, paths: PathsSettings, rootType: StorageRootType, options: StorageCheckOptions = {}): Promise<void> {
  const problem = await storageRootProblem(db, paths, rootType, options);
  if (problem) throw new StorageNotMountedError(`${problem}. Nothing was changed.`, `root ${storageRootPath(paths, rootType)}${options.nearPath ? `, near ${options.nearPath}` : ""}`);
}
