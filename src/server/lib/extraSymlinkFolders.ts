import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { PathsSettings } from "../../shared/types";
import type { DbExecutor } from "../db/database";
import { withFilesystemTimeout } from "./filesystemSafety";
import { followLinkTargets, isInStorage, linkTargetState, storagePathOf, storageRootsOf, type LinkTargetState, type LinkToFollow, type StorageRoot } from "./linkTargets";
import { isPathInside } from "./media";

let configured: string[] = [];

/** Sets the process-wide list. Called at startup from SRTL_EXTRA_SYMLINK_DIRS. */
export function configureExtraSymlinkFolders(folders: string[]): void {
  configured = [...folders];
}

export function extraSymlinkFolders(): string[] {
  return configured;
}

export function parseExtraSymlinkFolders(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => (path.isAbsolute(entry) ? path.resolve(entry) : entry)))];
}

/** What a configured list is wrong about. SRTL changes files inside its own roots, so a folder there could not stay read-only. */
export function extraSymlinkFolderProblems(folders: string[], paths: PathsSettings, sections: string[]): string[] {
  const problems: string[] = [];
  const managedRoots = [paths.symlinkDir, paths.localDir, paths.remoteDir].filter(Boolean);
  const storageRoots = [paths.localDir, paths.remoteDir].filter(Boolean);
  const sectionRoots = paths.symlinkDir ? sections.map((section) => path.join(paths.symlinkDir, section)) : [];
  for (const folder of folders) {
    if (!path.isAbsolute(folder)) problems.push(`Extra symlink folder ${folder} must be an absolute path.`);
    else if (managedRoots.some((root) => isPathInside(folder, root))) problems.push(`Extra symlink folder ${folder} cannot be the same as, or contain, a symlink or storage root.`);
    else if (storageRoots.some((root) => isPathInside(root, folder))) problems.push(`Extra symlink folder ${folder} cannot be inside a storage root.`);
    else if (sectionRoots.some((root) => isPathInside(root, folder))) problems.push(`Extra symlink folder ${folder} cannot be inside a library folder SRTL manages.`);
  }
  return problems;
}

type FollowedLink = { linkPath: string; targetPath: string };

export interface ExtraSymlinks {
  folders: string[];
  // Each file or folder a link resolves to inside a storage root, with one link that points there.
  targets: Map<string, string>;
  linkCount: number;
  // Links whose targets are outside both storage roots, so they cannot protect anything.
  unmatchedCount: number;
  // Library links that reach storage by another spelling of its path, and are in `targets` as well.
  libraryLinks?: Set<string>;
  // Library links that cannot be followed right now, by the last part of their target. Many can share one, such as "Season 01".
  unfollowed?: Map<string, FollowedLink[]>;
  // Anything here means the targets are incomplete, so nothing may be purged on the strength of them.
  problems: string[];
}

function emptyExtraSymlinks(folders: string[]): ExtraSymlinks {
  return { folders, targets: new Map(), linkCount: 0, unmatchedCount: 0, problems: [] };
}

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
}

function reasonOf(error: unknown): string {
  return errorCode(error) ?? (error instanceof Error ? error.message : String(error));
}

const resolveConcurrency = 16;

/**
 * Adds links whose written target is not the file they use: one outside both storage locations, such as a second mount,
 * or one that passes through a symlink inside storage. Without this they would not protect that file. One that cannot
 * be followed right now may lead to any file with its name, so those count as in use, and so does the last place it was
 * seen to lead to. With `mustFollow`, throws when storage does not say where one leads.
 */
export async function addIndirectLinks(db: DbExecutor, extra: ExtraSymlinks, paths: PathsSettings, links: LinkToFollow[], options: { limit?: number; mustFollow?: boolean } = {}): Promise<void> {
  if (links.length === 0) return;
  const storageRoots = await storageRootsOf(paths);
  const libraryLinks = (extra.libraryLinks ??= new Set<string>());
  const unfollowed = (extra.unfollowed ??= new Map<string, FollowedLink[]>());
  const use = (link: FollowedLink, target: string) => {
    if (extra.targets.has(target)) return;
    extra.targets.set(target, link.linkPath);
    libraryLinks.add(link.linkPath);
  };
  const cannotFollow = ({ linkPath, targetPath }: FollowedLink) => {
    const name = path.basename(targetPath);
    const sameName = unfollowed.get(name);
    if (!sameName) unfollowed.set(name, [{ linkPath, targetPath }]);
    else if (!sameName.some((other) => other.linkPath === linkPath)) sameName.push({ linkPath, targetPath });
  };

  const outside: LinkToFollow[] = [];
  const unknown: LinkToFollow[] = [];
  for (const link of links) {
    if (!isInStorage(link.targetPath, storageRoots)) outside.push(link);
    else if (link.state === "indirect" && link.realPath) use(link, link.realPath);
    else if (link.state !== "direct") {
      // One that led nowhere at the last scan may lead somewhere now.
      unknown.push(link);
      if (link.realPath) use(link, link.realPath);
    }
  }
  if (unknown.length > 0) {
    // Over the limit, the ones never followed go first, so each look leaves fewer for the next.
    const now = options.limit === undefined || unknown.length <= options.limit ? unknown : unknown.sort((left, right) => Number(left.state !== null) - Number(right.state !== null)).slice(0, options.limit);
    const states = await followLinkTargets(db, now.map((link) => link.targetPath), storageRoots, { mustFollow: options.mustFollow });
    for (const link of now) {
      const found = states.get(link.targetPath);
      if (found?.state === "indirect" && found.realPath) use(link, found.realPath);
      else if (found?.state === "unfollowed") cannotFollow(link);
    }
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(resolveConcurrency, outside.length) }, async () => {
      while (next < outside.length) {
        const link = outside[next++]!;
        const real = await withFilesystemTimeout(fs.realpath(link.targetPath), `Resolving symlink ${link.linkPath}`).catch(() => null);
        if (real === null) {
          cannotFollow(link);
          continue;
        }
        const target = storagePathOf(real, storageRoots);
        if (target) use(link, target);
      }
    })
  );
}

function unfollowedLinks(extra: ExtraSymlinks): FollowedLink[] {
  return [...(extra.unfollowed?.values() ?? [])].flat();
}

/** Whether a link that cannot be followed may lead to this path: the same file name, or the same folder in the same parent. */
function unfollowedLinkTo(extra: ExtraSymlinks, targetPath: string): string | null {
  if (!extra.unfollowed?.size) return null;
  const file = extra.unfollowed.get(path.basename(targetPath));
  if (file?.[0]) return file[0].linkPath;
  for (let current = path.dirname(targetPath); path.dirname(current) !== current; current = path.dirname(current)) {
    const parentName = path.basename(path.dirname(current));
    const folder = extra.unfollowed.get(path.basename(current))?.find((link) => path.basename(path.dirname(link.targetPath)) === parentName);
    if (folder) return folder.linkPath;
  }
  return null;
}

const rememberedStates = new Map<string, { at: number; state: LinkTargetState }>();
const rememberStatesMs = 10 * 60_000;

/** Makes the next look at the extra folders follow every target again. */
export function forgetRememberedTargets(): void {
  rememberedStates.clear();
}

// The folders are read again for every purged file, so where their targets lead is only looked up now and then.
async function rememberedTargetState(target: string, storageRoots: StorageRoot[]): Promise<LinkTargetState> {
  const remembered = rememberedStates.get(target);
  if (remembered && Date.now() - remembered.at < rememberStatesMs) return remembered.state;
  if (rememberedStates.size > 200_000) rememberedStates.clear();
  const state = await linkTargetState(target, storageRoots);
  if (state.state !== "unfollowed") rememberedStates.set(target, { at: Date.now(), state });
  return state;
}

async function resolveTarget(linkPath: string, storageRoots: StorageRoot[]): Promise<string | null> {
  const raw = await withFilesystemTimeout(fs.readlink(linkPath), `Reading symlink ${linkPath}`);
  const target = path.resolve(path.dirname(linkPath), raw);
  if (isInStorage(target, storageRoots)) {
    const state = await rememberedTargetState(target, storageRoots);
    if (state.failure !== undefined) throw new Error(state.failure);
    return state.realPath ?? target;
  }
  // A link to another link, such as one in the library, still ends up at a stored file.
  const real = await withFilesystemTimeout(fs.realpath(target), `Resolving symlink ${linkPath}`).catch(() => null);
  if (!real) return null;
  return storagePathOf(real, storageRoots);
}

async function walkFolder(directory: string, isRoot: boolean, storageRoots: StorageRoot[], result: ExtraSymlinks): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await withFilesystemTimeout(fs.readdir(directory, { withFileTypes: true }), `Reading extra symlink folder ${directory}`);
  } catch (error) {
    // A subfolder can disappear mid-walk. The configured folder itself must always be there.
    if (!isRoot && errorCode(error) === "ENOENT") return;
    result.problems.push(`Extra symlink folder ${directory} could not be read (${reasonOf(error)}).`);
    return;
  }
  // An unmounted folder looks empty, the same way an unmounted storage root does.
  if (isRoot && entries.length === 0) result.problems.push(`Extra symlink folder ${directory} is empty, so it may not be mounted.`);
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkFolder(entryPath, false, storageRoots, result);
    } else if (entry.isSymbolicLink()) {
      try {
        const target = await resolveTarget(entryPath, storageRoots);
        result.linkCount += 1;
        if (target === null) result.unmatchedCount += 1;
        else if (!result.targets.has(target)) result.targets.set(target, entryPath);
      } catch (error) {
        if (errorCode(error) !== "ENOENT" && errorCode(error) !== "EINVAL") result.problems.push(`Symlink ${entryPath} could not be read (${reasonOf(error)}).`);
      }
    }
  }
}

/** Walks every configured folder. Only ever reads. Problems are reported, never thrown, so each caller can refuse in its own way. */
export async function readExtraSymlinks(paths: PathsSettings, sections: string[]): Promise<ExtraSymlinks> {
  const folders = extraSymlinkFolders();
  const result = emptyExtraSymlinks(folders);
  if (folders.length === 0) return result;
  result.problems.push(...extraSymlinkFolderProblems(folders, paths, sections));
  if (result.problems.length > 0) return result;
  const storageRoots = await storageRootsOf(paths);
  for (const folder of folders) await walkFolder(folder, true, storageRoots, result);
  return result;
}

export function isLibraryLink(extra: ExtraSymlinks, linkPath: string): boolean {
  return Boolean(extra.libraryLinks?.has(linkPath)) || unfollowedLinks(extra).some((link) => link.linkPath === linkPath);
}

/** The link that points at this path or at a folder above it. Links are often made to a whole release folder. */
export function extraLinkCovering(extra: ExtraSymlinks, targetPath: string): string | null {
  const unfollowed = unfollowedLinkTo(extra, targetPath);
  if (unfollowed) return unfollowed;
  if (extra.targets.size === 0) return null;
  let current = path.resolve(targetPath);
  while (true) {
    const link = extra.targets.get(current);
    if (link) return link;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** The link that points at this folder, above it, or at anything inside it. */
export function extraLinkTouchingFolder(extra: ExtraSymlinks, directory: string): string | null {
  const covering = extraLinkCovering(extra, directory);
  if (covering) return covering;
  for (const [target, link] of extra.targets) if (isPathInside(directory, target)) return link;
  for (const link of unfollowedLinks(extra)) if (path.basename(path.dirname(link.targetPath)) === path.basename(directory)) return link.linkPath;
  return null;
}

export function extraSymlinkRefusal(extra: ExtraSymlinks): string | null {
  return extra.problems.length > 0 ? `${extra.problems.join(" ")} Purging is refused until SRTL_EXTRA_SYMLINK_DIRS can be read in full.` : null;
}
