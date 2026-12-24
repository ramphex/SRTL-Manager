import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sameEntry, withFilesystemTimeout } from "./filesystemSafety";

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await withFilesystemTimeout(fs.lstat(target), `Inspection of ${target}`);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * The name a file has while its delete is being confirmed. It follows from the id alone, so whoever continues after a
 * crash finds it, and it keeps its extension, so a scan lists it as a file SRTL left behind.
 */
export function setAsidePath(filePath: string, id: number): string {
  const extension = path.extname(filePath);
  return path.join(path.dirname(filePath), `${path.basename(filePath, extension)}.srtl-removing-${id}${extension}`);
}

export async function isSetAside(asidePath: string): Promise<boolean> {
  return (await lstatOrNull(asidePath)) !== null;
}

/** Gives a file that was set aside its own name again. False when nothing was set aside. */
export async function putBackSetAside(filePath: string, asidePath: string): Promise<boolean> {
  if (!(await lstatOrNull(asidePath))) return false;
  if (await lstatOrNull(filePath)) throw new Error(`the file set aside at ${asidePath} could not be put back, because another file is in its place`);
  try {
    await withFilesystemTimeout(fs.rename(asidePath, filePath), `Putting back ${filePath}`);
  } catch (error) {
    throw new Error(`the file is now at ${asidePath} and could not be put back (${reasonOf(error)})`, { cause: error });
  }
  return true;
}

/** The delete stopped without knowing where the file is. It may still have to be put back. */
export class SetAsideUnsettledError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "SetAsideUnsettledError";
  }
}

export interface SetAsideDelete {
  filePath: string;
  asidePath: string;
  /** What the checks looked at. */
  expected: Stats;
  /** Throws unless everything that must outlive the file is still there while the file is out of the way. */
  confirm: () => Promise<void>;
}

/**
 * Deletes a file in two steps: it is renamed, `confirm` runs, and only then is it removed. If the file that should
 * outlive it was the same one under another path, as on a storage that combines several others, that file is gone too
 * after the rename, and the rename is undone. Storage that cannot rename keeps the file.
 */
export async function deleteAfterSettingAside({ filePath, asidePath, expected, confirm }: SetAsideDelete): Promise<void> {
  if (await lstatOrNull(asidePath)) throw new Error(`a file is already set aside at ${asidePath}`);
  let answered = false;
  const renaming = fs.rename(filePath, asidePath).finally(() => {
    answered = true;
  });
  try {
    await withFilesystemTimeout(renaming, `Setting aside ${filePath}`);
  } catch (error) {
    if (!answered) {
      // The storage may still do it. Then the file gets its name back, here or, if this process stops first, by a later look.
      void renaming.then(() => putBackSetAside(filePath, asidePath)).catch(() => undefined);
      throw new SetAsideUnsettledError(`the storage did not answer in time, so it was not deleted (${reasonOf(error)})`, error);
    }
    // A slow mount can report a failure for a rename that went through.
    await putBackOrUnsettled(filePath, asidePath, error);
    throw new Error(`the storage could not rename it, so it could not be deleted safely (${errorCode(error) ?? reasonOf(error)})`, { cause: error });
  }
  try {
    const moved = await lstatOrNull(asidePath);
    if (!moved || !sameEntry(expected, moved)) throw new Error("it was replaced while it was being checked");
    if (await lstatOrNull(filePath)) throw new Error("the storage still shows a file at its path after renaming it");
    await confirm();
    await withFilesystemTimeout(fs.unlink(asidePath), `Deleting ${filePath}`).catch(async (error: unknown) => {
      if (await lstatOrNull(asidePath)) throw error;
    });
  } catch (error) {
    await putBackOrUnsettled(filePath, asidePath, error);
    throw error;
  }
}

async function putBackOrUnsettled(filePath: string, asidePath: string, reason: unknown): Promise<void> {
  try {
    await putBackSetAside(filePath, asidePath);
  } catch (error) {
    throw new SetAsideUnsettledError(`${reasonOf(reason)}; ${reasonOf(error)}`, error);
  }
}
