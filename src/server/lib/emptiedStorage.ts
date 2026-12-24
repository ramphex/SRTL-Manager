import { and, eq, inArray, sql } from "drizzle-orm";
import path from "node:path";
import type { PathsSettings, ScanOptions, StorageRootType } from "../../shared/types";
import { nowIso, type DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { holdingFolderName } from "./media";
import { storageRootIdentityState } from "./pathConfiguration";
import { storageRootUnavailableMessage, type RequiredStorageRoot } from "./scanner";
import { readableFolderState, storageRootPath } from "./storageMounts";

/** A scan found storage empty that has files recorded in it. Nothing was written. */
export class EmptiedStorageError extends Error {
  constructor(readonly roots: StorageRootType[], reasons: string[], canConfirm: boolean) {
    super(`${reasons.join(". ")}. If it was emptied on purpose, ${canConfirm ? "confirm it and scan again" : "run a full scan to confirm it"}.`);
    this.name = "EmptiedStorageError";
  }
}

async function heldOperations(db: DbExecutor, rootType: StorageRootType): Promise<number> {
  const rows = await db.execute<{ total: number | string }>(sql`select count(*) as total from orphan_purge_operations where root_type = ${rootType} and stage = 'held'`);
  return Number(rows.rows[0]?.total ?? 0);
}

/** True as well when it cannot be read: only an empty or missing folder shows that the held files are gone. */
async function holdingFolderIsUsed(root: string): Promise<boolean> {
  return !["empty", "missing"].includes(await readableFolderState(path.join(root, holdingFolderName)));
}

/** Whether a root is readable, lists nothing, and is not known to be another storage than the one SRTL was set up with. */
async function isEmptied(db: DbExecutor, paths: PathsSettings, rootType: StorageRootType): Promise<boolean> {
  const root = storageRootPath(paths, rootType);
  if (!root || (await readableFolderState(root, holdingFolderName)) !== "empty") return false;
  return ["same", "unknown"].includes(await storageRootIdentityState(db, rootType, root));
}

/**
 * Storage this scan may take as really empty, because someone confirmed it. Throws when storage with files recorded in
 * it is empty without that. Storage that is unreadable, or a different one, is not decided here: a scan refuses it
 * whatever was confirmed.
 */
export async function confirmedEmptyStorage(db: DbExecutor, paths: PathsSettings, options: ScanOptions, required: RequiredStorageRoot[]): Promise<Set<StorageRootType>> {
  const accepted = new Set<StorageRootType>();
  const refused: StorageRootType[] = [];
  const reasons: string[] = [];
  for (const rootType of ["local", "remote"] as const) {
    const recorded = required.find((candidate) => candidate.rootType === rootType);
    const scanned = rootType === "local" ? options.scanLocal : options.scanRemote;
    const root = storageRootPath(paths, rootType);
    const heldFilesGone = async () => scanned && (await heldOperations(db, rootType)) > 0 && !(await holdingFolderIsUsed(root));
    const confirmed = options.confirmEmptyStorage?.includes(rootType) === true;
    if (!recorded && !confirmed && !(await heldFilesGone())) continue;
    if (!(await isEmptied(db, paths, rootType))) continue;
    if (confirmed) {
      accepted.add(rootType);
      continue;
    }
    refused.push(rootType);
    reasons.push(recorded ? storageRootUnavailableMessage(root, recorded, null) : `${rootType === "local" ? "Local" : "Remote"} storage at ${root} looks unmounted or empty, and the purged files held on it are gone; scan stopped`);
  }
  if (refused.length > 0) throw new EmptiedStorageError(refused, reasons, !options.titleScopes?.length);
  return accepted;
}

/** Called right before a confirmed scan is written: storage that is back by now must be scanned again instead. */
export async function assertStillEmptied(db: DbExecutor, paths: PathsSettings, roots: ReadonlySet<StorageRootType>): Promise<void> {
  for (const rootType of roots) {
    if (!(await isEmptied(db, paths, rootType))) throw new Error(`${rootType === "local" ? "Local" : "Remote"} storage changed during the scan, so nothing was changed. Scan again.`);
  }
}

/** Held files on storage confirmed as emptied cannot be restored any more. */
export async function settleHeldFiles(db: DbExecutor, paths: PathsSettings, roots: ReadonlySet<StorageRootType>): Promise<number> {
  const gone: StorageRootType[] = [];
  for (const rootType of roots) if (!(await holdingFolderIsUsed(storageRootPath(paths, rootType)))) gone.push(rootType);
  if (gone.length === 0) return 0;
  const settled = await db
    .update(schema.orphanPurgeOperations)
    .set({ stage: "expired", updatedAt: nowIso() })
    .where(and(eq(schema.orphanPurgeOperations.stage, "held"), inArray(schema.orphanPurgeOperations.rootType, gone)))
    .returning({ id: schema.orphanPurgeOperations.id });
  return settled.length;
}
