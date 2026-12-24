import path from "node:path";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { PathsSettings } from "../../shared/types";
import { nowIso, type Db, type DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { FilesystemTimeoutError } from "../lib/filesystemSafety";
import { isSetAside, putBackSetAside, setAsidePath } from "../lib/setAsideDelete";
import { storageRootProblem } from "../lib/storageMounts";
import { jobErrorMessage as errorMessage } from "./jobErrors";
import { ActiveJobResourceConflictError, withResourceMutationGuard } from "./resourceMutationGuard";

// A rename the storage has not answered for this long is taken as one that will not happen any more.
const lateRenameMs = 60 * 60_000;

export async function setSourceDeletePending(db: DbExecutor, operationIds: number[], pending: boolean): Promise<void> {
  if (operationIds.length === 0) return;
  await db.update(schema.copyOperations).set({ sourceDeletePending: pending, updatedAt: nowIso() }).where(inArray(schema.copyOperations.id, operationIds));
}

/**
 * Puts back remote sources that a finished or terminated job left set aside: the storage renamed the file after the
 * job had given up on it, or the worker stopped in between and the job never ran again. Jobs that will still run do
 * this themselves. Stops at the first file the storage does not answer for in time, and leaves the rest to the next
 * look. Returns how many files got their name back.
 */
export async function settleSourceDeletes(db: Db, paths: PathsSettings, options: { signal?: AbortSignal; now?: number } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const pending = await db
    .select({ operation: schema.copyOperations })
    .from(schema.copyOperations)
    .innerJoin(schema.jobs, eq(schema.jobs.id, schema.copyOperations.jobId))
    .where(and(eq(schema.copyOperations.sourceDeletePending, true), notInArray(schema.jobs.status, ["queued", "running"])));
  let restored = 0;
  let storageIsThere = true;
  for (const { operation } of pending) {
    if (options.signal?.aborted) break;
    const sourcePath = path.resolve(operation.sourcePath);
    const asidePath = setAsidePath(sourcePath, operation.id);
    const settled = async (level: "warn" | "error" | null, message = "") => {
      await setSourceDeletePending(db, [operation.id], false);
      if (level) await db.insert(schema.jobEvents).values({ jobId: operation.jobId, timestamp: nowIso(), level, message, data: JSON.stringify({ sourcePath, asidePath }) });
    };
    try {
      if (!(await isSetAside(asidePath))) {
        const waited = now - Date.parse(operation.updatedAt) >= lateRenameMs;
        // "Not there" says nothing while the storage itself is not there.
        if (!waited || !storageIsThere) continue;
        storageIsThere = (await storageRootProblem(db, paths, "remote", { nearPath: asidePath, missing: true })) === null;
        if (storageIsThere) await settled(null);
        continue;
      }
      await withResourceMutationGuard(db, async () => ({
        resources: [{ resourceType: "path", resourceKey: sourcePath }],
        mutate: () => putBackSetAside(sourcePath, asidePath)
      }));
      restored += 1;
      await settled("warn", "Put back a remote source whose delete was cut short");
    } catch (error: unknown) {
      if (error instanceof FilesystemTimeoutError || (error instanceof Error && error.cause instanceof FilesystemTimeoutError)) break;
      // Another job is using it, or the storage refuses for now: the next look tries again.
      if (error instanceof ActiveJobResourceConflictError || now - Date.parse(operation.updatedAt) < lateRenameMs) continue;
      await settled("error", `Remote source ${sourcePath} could not get its name back: ${errorMessage(error)}`);
    }
  }
  return restored;
}
