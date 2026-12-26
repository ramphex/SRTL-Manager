import { constants, type Dir, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "./media";

const defaultFilesystemTimeoutMs = 15_000;

export interface ReadableFileSnapshot {
  size: number;
  mtimeMs: number;
  blocks: number;
}

export interface ReadableFileOptions {
  attempts?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  onRetry?: (attempt: number, error: unknown) => Promise<void> | void;
}

function configuredTimeoutMs(): number {
  const parsed = Number(process.env.SRTL_FILESYSTEM_TIMEOUT_MS);
  if (!Number.isFinite(parsed) || parsed < 1_000) return defaultFilesystemTimeoutMs;
  return Math.min(parsed, 5 * 60_000);
}

/** Storage did not answer in time. What was asked of it may still happen. */
export class FilesystemTimeoutError extends Error {}

/** Storage could not deliver part of a file. It says nothing about the file itself. */
export class StorageReadError extends Error {}

export async function withFilesystemTimeout<T>(operation: Promise<T>, description: string, timeoutMs = configuredTimeoutMs()): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new FilesystemTimeoutError(`${description} timed out after ${(timeoutMs / 1_000).toFixed(1)} seconds`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/** Opens a regular file for reading. Anything else, such as a pipe, is refused without waiting for its other end. */
export async function openRegularFile(filePath: string): Promise<Awaited<ReturnType<typeof fs.open>>> {
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw Object.assign(new Error(`${filePath} is not a regular file`), { code: "ENOTREG" });
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Sets the mode of a file or folder just created, through an open handle: a symlink put in its place is refused, not followed. */
export async function setCreatedMode(target: string, mode: number, kind: "file" | "folder"): Promise<void> {
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) throw new Error(`The new ${kind} was replaced before it could be checked`);
    if ((stat.mode & 0o777) !== mode) await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

type EntryStat = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "mode" | "birthtimeMs">;

/**
 * Whether two lstat results are the same entry, before and after a move. An inode number does not tell: Linux gives the
 * number of a deleted file to the next new one, and some network and FUSE mounts number files afresh each time. So the
 * type, size and time decide. The time of a folder changes with what is in it; it may also match by when it was created.
 */
export function sameEntry(before: EntryStat, after: EntryStat): boolean {
  if (before.dev !== after.dev || before.mode !== after.mode) return false;
  if (before.size === after.size && before.mtimeMs === after.mtimeMs) return true;
  return (before.mode & constants.S_IFMT) === constants.S_IFDIR && before.ino === after.ino && before.birthtimeMs === after.birthtimeMs;
}

async function openWithTimeout<T extends { close(): Promise<void> }>(opening: Promise<T>, description: string, timeoutMs?: number): Promise<T> {
  try {
    return await withFilesystemTimeout(opening, description, timeoutMs);
  } catch (error) {
    // A stalled mount can finish the open after the deadline. Node stops the process if that handle is garbage collected still open.
    void opening.then((handle) => handle.close()).catch(() => undefined);
    throw error;
  }
}

export async function openFileWithTimeout(filePath: string, description: string, timeoutMs?: number): Promise<Awaited<ReturnType<typeof fs.open>>> {
  return openWithTimeout(openRegularFile(filePath), description, timeoutMs);
}

export async function openFolderWithTimeout(folder: string, description: string, timeoutMs?: number): Promise<Dir> {
  return openWithTimeout(fs.opendir(folder), description, timeoutMs);
}

function abortError(): Error {
  return new Error("Job terminated");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError();
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timeout = setTimeout(finish, delayMs);
    const abort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function assertReadableRegularFile(filePath: string, label: string, options: ReadableFileOptions = {}): Promise<ReadableFileSnapshot> {
  const attempts = Math.max(1, Math.min(Math.trunc(options.attempts ?? 1), 5));
  const retryDelayMs = Math.max(0, Math.min(Math.trunc(options.retryDelayMs ?? 250), 5_000));
  let lastError: unknown = new Error(`${label} could not be read`);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) throw abortError();
    let fileHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      const stat = await withFilesystemTimeout(fs.stat(filePath), `${label} metadata check`, options.timeoutMs);
      if (!stat.isFile()) throw new Error(`${label} is not a regular file`);
      fileHandle = await openFileWithTimeout(filePath, `${label} read check`, options.timeoutMs);
      if (stat.size > 0) {
        const buffer = Buffer.allocUnsafe(1);
        const read = await withFilesystemTimeout(fileHandle.read(buffer, 0, 1, 0), `${label} first-byte read`, options.timeoutMs);
        if (read.bytesRead !== 1) throw new Error(`${label} returned no data during its read check`);
      }
      return { size: stat.size, mtimeMs: stat.mtimeMs, blocks: stat.blocks };
    } catch (error) {
      lastError = error;
    } finally {
      if (fileHandle) await fileHandle.close().catch(() => undefined);
    }

    if (attempt < attempts) {
      await options.onRetry?.(attempt, lastError);
      await waitForRetry(retryDelayMs, options.signal);
    }
  }

  const attemptsLabel = attempts === 1 ? "read check" : `${attempts} read attempts`;
  throw new Error(`${label} is missing or unreadable after ${attemptsLabel}: ${errorMessage(lastError)}`, { cause: lastError });
}

async function realPath(filePath: string, label: string): Promise<string> {
  return withFilesystemTimeout(fs.realpath(filePath), `${label} realpath`);
}

async function nearestExistingAncestor(candidate: string, root: string): Promise<string> {
  let current = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  while (isPathInside(resolvedRoot, current)) {
    try {
      await withFilesystemTimeout(fs.lstat(current), `Inspection of ${current}`);
      return current;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (current === resolvedRoot) break;
    current = path.dirname(current);
  }
  throw new Error(`No existing parent for ${candidate} is inside configured root`);
}

export async function canonicalPathForClaim(
  root: string,
  candidate: string,
  label: string,
  preserveLeaf = false
): Promise<string> {
  if (!isPathInside(root, candidate)) throw new Error(`${label} is outside configured root`);
  const rootRealPath = await realPath(root, "Configured root");
  const claimBase = preserveLeaf ? path.dirname(candidate) : candidate;
  const existingAncestor = await nearestExistingAncestor(claimBase, root);
  const ancestorRealPath = await realPath(existingAncestor, `${label} claim path`);
  const canonicalPath = path.resolve(ancestorRealPath, path.relative(existingAncestor, path.resolve(candidate)));
  if (!isPathInside(rootRealPath, canonicalPath)) throw new Error(`${label} resolves outside configured root`);
  return canonicalPath;
}

export async function assertExistingPathInside(root: string, candidate: string, label: string): Promise<string> {
  if (!isPathInside(root, candidate)) throw new Error(`${label} is outside configured root`);
  const [rootRealPath, candidateRealPath] = await Promise.all([realPath(root, "Configured root"), realPath(candidate, label)]);
  if (!isPathInside(rootRealPath, candidateRealPath)) throw new Error(`${label} resolves outside configured root`);
  return candidateRealPath;
}

export async function assertPathParentInside(root: string, candidate: string, label: string): Promise<void> {
  if (!isPathInside(root, candidate)) throw new Error(`${label} is outside configured root`);
  const rootRealPath = await realPath(root, "Configured root");
  const existingParent = await nearestExistingAncestor(path.dirname(candidate), root);
  const parentRealPath = await realPath(existingParent, `${label} parent`);
  if (!isPathInside(rootRealPath, parentRealPath)) throw new Error(`${label} parent resolves outside configured root`);
}

export async function assertDestinationPathInside(root: string, candidate: string, label: string): Promise<void> {
  await assertPathParentInside(root, candidate, label);
  try {
    await withFilesystemTimeout(fs.lstat(candidate), `Inspection of ${label}`);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  await assertExistingPathInside(root, candidate, label);
}
