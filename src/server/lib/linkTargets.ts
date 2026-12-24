import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { PathsSettings } from "../../shared/types";
import type { DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { withFilesystemTimeout } from "./filesystemSafety";
import { isPathInside } from "./media";

export type StorageRoot = { root: string; real: string };

/**
 * Where a target written inside a storage location leads. "direct": to that path itself, whether or not a file is
 * there. "indirect": through a symlink in storage, to `realPath`. "unfollowed": through a symlink that leads nowhere
 * right now, or that could not be followed.
 */
export interface LinkTargetState {
  state: "direct" | "indirect" | "unfollowed";
  realPath: string | null;
}

const direct: LinkTargetState = { state: "direct", realPath: null };
const unfollowed: LinkTargetState = { state: "unfollowed", realPath: null };
const resolveConcurrency = 16;
const writeBatchSize = 1_000;

function isMissing(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

export async function storageRootsOf(paths: PathsSettings): Promise<StorageRoot[]> {
  return Promise.all(
    [paths.localDir, paths.remoteDir].filter(Boolean).map(async (configuredRoot) => {
      const root = path.resolve(configuredRoot);
      return { root, real: await withFilesystemTimeout(fs.realpath(root), `Resolving ${root}`).catch(() => root) };
    })
  );
}

/** A resolved path as storage names it, or null when it is outside both locations. */
export function storagePathOf(real: string, storageRoots: StorageRoot[]): string | null {
  const storage = storageRoots.find((candidate) => isPathInside(candidate.real, real));
  return storage ? path.join(storage.root, path.relative(storage.real, real)) : null;
}

export function isInStorage(targetPath: string, storageRoots: StorageRoot[]): boolean {
  return storageRoots.some(({ root }) => isPathInside(root, targetPath));
}

export async function linkTargetState(targetPath: string, storageRoots: StorageRoot[]): Promise<LinkTargetState> {
  const target = path.resolve(targetPath);
  try {
    const realPath = storagePathOf(await withFilesystemTimeout(fs.realpath(target), `Resolving ${target}`), storageRoots);
    return realPath === null || realPath === targetPath ? direct : { state: "indirect", realPath };
  } catch (error) {
    if (!isMissing(error)) return unfollowed;
  }
  // Nothing there: either the file is gone, or a symlink on the way leads nowhere, and then the file may still exist.
  const root = storageRoots.find((candidate) => isPathInside(candidate.root, target))?.root;
  if (!root) return unfollowed;
  let current = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if ((await withFilesystemTimeout(fs.lstat(current), `Checking ${current}`)).isSymbolicLink()) return unfollowed;
    } catch (error) {
      return isMissing(error) ? direct : unfollowed;
    }
  }
  return direct;
}

export async function recordLinkTargetStates(db: DbExecutor, states: ReadonlyMap<string, LinkTargetState>): Promise<void> {
  // One order everywhere, so scans of different folders that share targets cannot wait on each other.
  // Hardly any change between scans, so a large set is compared first instead of written again.
  const known = states.size > writeBatchSize ? await knownLinkTargetStates(db) : null;
  const changed = [...states].filter(([target, value]) => {
    const before = known?.get(target);
    return !before || before.state !== value.state || before.realPath !== value.realPath;
  });
  const rows = changed.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([targetPath, value]) => ({ targetPath, state: value.state, realPath: value.realPath }));
  for (let offset = 0; offset < rows.length; offset += writeBatchSize) {
    await db
      .insert(schema.linkTargetStates)
      .values(rows.slice(offset, offset + writeBatchSize))
      .onConflictDoUpdate({
        target: schema.linkTargetStates.targetPath,
        set: { state: sql`excluded.state`, realPath: sql`excluded.real_path` },
        setWhere: sql`(link_target_states.state, link_target_states.real_path) is distinct from (excluded.state, excluded.real_path)`
      });
  }
}

/** Forgets targets no current link has. */
export async function pruneLinkTargetStates(db: DbExecutor): Promise<void> {
  await db.execute(sql`
    delete from link_target_states
    where target_path in (
      select lts.target_path from link_target_states lts
      where not exists (select 1 from media_links ml where ml.target_path = lts.target_path and ml.missing_since is null)
      for update skip locked
    )
  `);
}

export async function knownLinkTargetStates(db: DbExecutor): Promise<Map<string, LinkTargetState>> {
  const rows = await db.select().from(schema.linkTargetStates);
  return new Map(rows.map((row) => [row.targetPath, { state: row.state as LinkTargetState["state"], realPath: row.realPath }]));
}

type Place = { real: string } | "missing" | "unfollowed";

/**
 * Follows many targets inside storage as they are on disk now. Each folder on the way is listed once, which also says
 * which of its entries are symlinks, so the cost follows the number of folders and not the number of links.
 */
async function followTargetsOnDisk(targets: Iterable<string>, storageRoots: StorageRoot[], signal?: AbortSignal): Promise<Map<string, LinkTargetState | "missing">> {
  const listings = new Map<string, Promise<Map<string, boolean> | "missing" | "unfollowed">>();
  const folders = new Map<string, Promise<Place>>();
  const listed = (folder: string) => {
    let listing = listings.get(folder);
    if (!listing) {
      listing = withFilesystemTimeout(fs.readdir(folder, { withFileTypes: true }), `Reading ${folder}`).then(
        (entries) => new Map(entries.map((entry) => [entry.name, entry.isSymbolicLink()] as const)),
        (error: unknown) => (isMissing(error) ? "missing" as const : "unfollowed" as const)
      );
      listings.set(folder, listing);
    }
    return listing;
  };
  const placeOf = async (target: string, storage: StorageRoot): Promise<Place> => {
    if (target === storage.root) return { real: storage.real };
    const parent = await folderOf(path.dirname(target), storage);
    if (typeof parent === "string") return parent;
    const listing = await listed(parent.real);
    if (typeof listing === "string") return listing;
    const entryPath = path.join(parent.real, path.basename(target));
    const isSymlink = listing.get(path.basename(target));
    if (isSymlink === false) return { real: entryPath };
    try {
      return { real: await withFilesystemTimeout(fs.realpath(entryPath), `Resolving ${entryPath}`) };
    } catch (error) {
      if (!isMissing(error)) return "unfollowed";
      // A symlink that leads nowhere may still lead to a file once its storage is back.
      return isSymlink ? "unfollowed" : "missing";
    }
  };
  const folderOf = (folder: string, storage: StorageRoot) => {
    let place = folders.get(folder);
    if (!place) folders.set(folder, (place = placeOf(folder, storage)));
    return place;
  };
  const pending = [...new Set(targets)];
  const states = new Map<string, LinkTargetState | "missing">();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(resolveConcurrency, pending.length) }, async () => {
      while (next < pending.length) {
        signal?.throwIfAborted();
        const written = pending[next++]!;
        const target = path.resolve(written);
        const storage = storageRoots.find((candidate) => isPathInside(candidate.root, target));
        if (!storage) continue;
        const place = await placeOf(target, storage);
        if (place === "missing") states.set(written, "missing");
        else if (place === "unfollowed") states.set(written, unfollowed);
        else {
          const realPath = storagePathOf(place.real, storageRoots);
          states.set(written, realPath === null || realPath === written ? direct : { state: "indirect", realPath });
        }
      }
    })
  );
  return states;
}

/** Follows targets on disk, and records them so the next look is free. */
export async function followLinkTargets(db: DbExecutor, targets: Iterable<string>, storageRoots: StorageRoot[]): Promise<Map<string, LinkTargetState>> {
  const found = await followTargetsOnDisk(targets, storageRoots);
  const states = new Map([...found].map(([target, state]) => [target, state === "missing" ? direct : state] as const));
  await recordLinkTargetStates(db, states);
  return states;
}

/**
 * Follows every current link into storage again and corrects what is recorded. A folder replaced by a symlink, or a
 * symlink pointed elsewhere, changes where links lead without any link changing, so a job that deletes files does this
 * first. Links of library folders that are no longer in the settings count too: the media server may still use them.
 */
export async function refreshLinkTargetStates(db: DbExecutor, paths: PathsSettings, signal?: AbortSignal): Promise<void> {
  const known = await knownLinkTargetStates(db);
  const current = await db.execute<{ target_path: string }>(sql`select distinct ml.target_path from media_links ml where ml.missing_since is null and ${insideStorage(paths)}`);
  const found = await followTargetsOnDisk([...new Set([...known.keys(), ...current.rows.map((row) => row.target_path)])], await storageRootsOf(paths), signal);
  const changed = new Map<string, LinkTargetState>();
  for (const [target, state] of found) {
    const before = known.get(target);
    // With nothing there now, the last place it was seen to lead to stays in use.
    const now = state === "missing" ? (before ?? direct) : state;
    if (!before || before.state !== now.state || before.realPath !== now.realPath) changed.set(target, now);
  }
  await recordLinkTargetStates(db, changed);
}

const insideStorage = (paths: PathsSettings) => {
  const prefixes = [paths.localDir, paths.remoteDir].filter(Boolean).map((root) => `${path.resolve(root)}${path.sep}`);
  return prefixes.length === 0 ? sql`false` : sql`(${sql.join(prefixes.map((prefix) => sql`starts_with(ml.target_path, ${prefix})`), sql` or `)})`;
};

/** More links than this are left to a scan, instead of being followed while someone waits for a page. */
export const maxLinksFollowedAtOnce = 5_000;

/** Current links into storage in these library folders that no scan has followed yet, such as all of them right after an update. */
export async function unfollowedLinkCount(db: DbExecutor, paths: PathsSettings, sections: string[]): Promise<number> {
  const rows = await db.execute<{ total: number | string }>(sql`
    select count(*) as total from media_links ml
    where ml.missing_since is null and ${insideStorage(paths)}
      and ml.section in (select jsonb_array_elements_text(${JSON.stringify(sections)}::jsonb))
      and not exists (select 1 from link_target_states lts where lts.target_path = ml.target_path)
  `);
  return Number(rows.rows[0]?.total ?? 0);
}

export interface LinkToFollow {
  linkPath: string;
  targetPath: string;
  state: LinkTargetState["state"] | null;
  realPath: string | null;
}

/** Current links that do not simply point at a path in storage: outside it, through a symlink in it, or not known yet. */
export async function linksToFollow(db: DbExecutor): Promise<LinkToFollow[]> {
  const rows = await db.execute<{ link_path: string; target_path: string; state: LinkTargetState["state"] | null; real_path: string | null }>(sql`
    select ml.link_path, ml.target_path, lts.state, lts.real_path
    from media_links ml
    left join link_target_states lts on lts.target_path = ml.target_path
    where ml.missing_since is null and (lts.state is null or lts.state <> 'direct')
  `);
  return rows.rows.map((row) => ({ linkPath: row.link_path, targetPath: row.target_path, state: row.state, realPath: row.real_path }));
}
