import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { PathsSettings } from "../../shared/types";
import type { DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { ConflictError } from "../errors";
import { withFilesystemTimeout } from "./filesystemSafety";
import { isPathInside } from "./media";

/** `failure` says why `real` is only the configured path: storage did not say where that leads. */
export type StorageRoot = { root: string; real: string; failure?: LinkTargetState };

/**
 * Where a target written inside a storage location leads. "direct": to that path itself, whether or not a file is
 * there. "indirect": through a symlink in storage, to `realPath`. "unfollowed": through a symlink that leads nowhere
 * right now, or that could not be followed; `realPath` is then the last place it was seen to lead to, if any.
 */
export interface LinkTargetState {
  state: "direct" | "indirect" | "unfollowed";
  realPath: string | null;
  /** Why storage did not say where it leads. Nothing may be deleted on the strength of such an answer. Not recorded. */
  failure?: string;
  /** Nothing is there now. That says nothing new: a folder on the way may not be mounted. Not recorded. */
  gone?: true;
}

const direct: LinkTargetState = { state: "direct", realPath: null };
const gone: LinkTargetState = { ...direct, gone: true };
const unfollowed: LinkTargetState = { state: "unfollowed", realPath: null };
const resolveConcurrency = 16;
const writeBatchSize = 1_000;

function isMissing(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** An error that says a path leads nowhere, and not that storage could not answer. */
function leadsNowhere(error: unknown): boolean {
  return isMissing(error) || (error !== null && typeof error === "object" && "code" in error && (error.code === "ELOOP" || error.code === "ENAMETOOLONG"));
}

function failed(error: unknown): LinkTargetState {
  return { ...unfollowed, failure: error instanceof Error ? error.message : String(error) };
}

/**
 * Whether a new answer changes what is recorded. One without a place never replaces the last place known. That is
 * forgotten once the target is found elsewhere, or no link has it any more.
 */
function changesRecord(before: LinkTargetState | undefined, now: LinkTargetState): boolean {
  if (!before) return true;
  if (now.gone) return false;
  return before.state !== now.state || (before.realPath !== now.realPath && !(now.state === "unfollowed" && now.realPath === null));
}

export async function storageRootsOf(paths: PathsSettings): Promise<StorageRoot[]> {
  return Promise.all(
    [paths.localDir, paths.remoteDir].filter(Boolean).map(async (configuredRoot) => {
      const root = path.resolve(configuredRoot);
      try {
        return { root, real: await withFilesystemTimeout(fs.realpath(root), `Resolving ${root}`) };
      } catch (error) {
        return leadsNowhere(error) ? { root, real: root } : { root, real: root, failure: failed(error) };
      }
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

/** The state of a target that resolves to `real`. */
function resolvedState(targetPath: string, real: string, storageRoots: StorageRoot[]): LinkTargetState {
  const realPath = storagePathOf(real, storageRoots);
  if (realPath === null) return storageRoots.find((candidate) => candidate.failure)?.failure ?? direct;
  return realPath === targetPath ? direct : { state: "indirect", realPath };
}

export async function linkTargetState(targetPath: string, storageRoots: StorageRoot[]): Promise<LinkTargetState> {
  const target = path.resolve(targetPath);
  try {
    return resolvedState(targetPath, await withFilesystemTimeout(fs.realpath(target), `Resolving ${target}`), storageRoots);
  } catch (error) {
    if (!leadsNowhere(error)) return failed(error);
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
      return leadsNowhere(error) ? gone : failed(error);
    }
  }
  return gone;
}

const recordedRealPath = sql`case when excluded.state = 'unfollowed' then coalesce(excluded.real_path, link_target_states.real_path) else excluded.real_path end`;

export async function recordLinkTargetStates(db: DbExecutor, states: ReadonlyMap<string, LinkTargetState>): Promise<void> {
  // One order everywhere, so scans of different folders that share targets cannot wait on each other.
  // Hardly any change between scans, so a large set is compared first instead of written again.
  const known = states.size > writeBatchSize ? await knownLinkTargetStates(db) : null;
  const changed = [...states].filter(([target, value]) => changesRecord(known?.get(target), value));
  changed.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  for (let offset = 0; offset < changed.length; offset += writeBatchSize) {
    const batch = changed.slice(offset, offset + writeBatchSize);
    const goneTargets = batch.filter(([, value]) => value.gone).map(([targetPath]) => targetPath);
    await db
      .insert(schema.linkTargetStates)
      .values(batch.map(([targetPath, value]) => ({ targetPath, state: value.state, realPath: value.realPath })))
      .onConflictDoUpdate({
        target: schema.linkTargetStates.targetPath,
        set: { state: sql`excluded.state`, realPath: recordedRealPath },
        setWhere: sql`(link_target_states.state, link_target_states.real_path) is distinct from (excluded.state, ${recordedRealPath})
          and not (${JSON.stringify(goneTargets)}::jsonb ? excluded.target_path)`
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

type Place = { real: string } | "missing" | "unfollowed" | { failure: LinkTargetState };

/**
 * Follows many targets inside storage as they are on disk now. Each folder on the way is listed once, which also says
 * which of its entries are symlinks, so the cost follows the number of folders and not the number of links. Where a
 * folder cannot be listed, its entries are asked for one by one. With `mustFollow`, throws at the first target storage
 * gives no answer for.
 */
async function followTargetsOnDisk(targets: Iterable<string>, storageRoots: StorageRoot[], { signal, mustFollow = false }: { signal?: AbortSignal; mustFollow?: boolean } = {}): Promise<Map<string, LinkTargetState>> {
  const listings = new Map<string, Promise<Map<string, boolean> | "missing" | "unlisted">>();
  // Folders that answered neither a listing nor a direct question, so the rest of their entries need not wait as well.
  const silent = new Map<string, LinkTargetState>();
  const folders = new Map<string, Promise<Place>>();
  const listed = (folder: string) => {
    let listing = listings.get(folder);
    if (!listing) {
      listing = withFilesystemTimeout(fs.readdir(folder, { withFileTypes: true }), `Reading ${folder}`).then(
        (entries) => new Map(entries.map((entry) => [entry.name, entry.isSymbolicLink()] as const)),
        (error: unknown) => (isMissing(error) ? "missing" as const : "unlisted" as const)
      );
      listings.set(folder, listing);
    }
    return listing;
  };
  const placeOf = async (target: string, storage: StorageRoot): Promise<Place> => {
    if (target === storage.root) return storage.failure ? { failure: storage.failure } : { real: storage.real };
    const parent = await folderOf(path.dirname(target), storage);
    if (typeof parent === "string" || "failure" in parent) return parent;
    const listing = await listed(parent.real);
    if (listing === "missing") return listing;
    const entryPath = path.join(parent.real, path.basename(target));
    const isSymlink = listing === "unlisted" ? undefined : listing.get(path.basename(target));
    if (isSymlink === false) return { real: entryPath };
    const noAnswer = silent.get(parent.real);
    if (noAnswer) return { failure: noAnswer };
    try {
      try {
        return { real: await withFilesystemTimeout(fs.realpath(entryPath), `Resolving ${entryPath}`) };
      } catch (error) {
        if (!leadsNowhere(error)) throw error;
      }
      // A symlink that leads nowhere may still lead to a file once its storage is back.
      if (isSymlink ?? (listing === "unlisted" && (await isSymlinkOnDisk(entryPath)))) return "unfollowed";
      return "missing";
    } catch (error) {
      const failure = failed(error);
      if (listing === "unlisted") silent.set(parent.real, failure);
      return { failure };
    }
  };
  const folderOf = (folder: string, storage: StorageRoot) => {
    let place = folders.get(folder);
    if (!place) folders.set(folder, (place = placeOf(folder, storage)));
    return place;
  };
  const pending = [...new Set(targets)];
  const states = new Map<string, LinkTargetState>();
  let next = 0;
  let stopped = false;
  await Promise.all(
    Array.from({ length: Math.min(resolveConcurrency, pending.length) }, async () => {
      while (next < pending.length && !stopped) {
        signal?.throwIfAborted();
        const written = pending[next++]!;
        const target = path.resolve(written);
        const storage = storageRoots.find((candidate) => isPathInside(candidate.root, target));
        if (!storage) continue;
        const place = await placeOf(target, storage);
        const state = place === "missing" ? gone : place === "unfollowed" ? unfollowed : "failure" in place ? place.failure : resolvedState(written, place.real, storageRoots);
        states.set(written, state);
        if (mustFollow && state.failure !== undefined) {
          stopped = true;
          throw new ConflictError(`Nothing was deleted, because where symlinks to ${written} lead could not be checked (${state.failure}).`);
        }
      }
    })
  );
  return states;
}

async function isSymlinkOnDisk(entryPath: string): Promise<boolean> {
  try {
    return (await withFilesystemTimeout(fs.lstat(entryPath), `Checking ${entryPath}`)).isSymbolicLink();
  } catch (error) {
    if (leadsNowhere(error)) return false;
    throw error;
  }
}

/** Follows targets on disk, and records them so the next look is free. */
export async function followLinkTargets(db: DbExecutor, targets: Iterable<string>, storageRoots: StorageRoot[], options: { mustFollow?: boolean } = {}): Promise<Map<string, LinkTargetState>> {
  const states = await followTargetsOnDisk(targets, storageRoots, options);
  await recordLinkTargetStates(db, states);
  return states;
}

/**
 * Follows every current link into storage again and corrects what is recorded. A folder replaced by a symlink, or a
 * symlink pointed elsewhere, changes where links lead without any link changing, so a job that deletes files does this
 * first. Links of library folders that are no longer in the settings count too: the media server may still use them.
 * Throws when storage does not say where one of them leads.
 */
export async function refreshLinkTargetStates(db: DbExecutor, paths: PathsSettings, signal?: AbortSignal): Promise<void> {
  const known = await knownLinkTargetStates(db);
  const current = await db.execute<{ target_path: string }>(sql`select distinct ml.target_path from media_links ml where ml.missing_since is null and ${insideStorage(paths)}`);
  const found = await followTargetsOnDisk([...new Set([...known.keys(), ...current.rows.map((row) => row.target_path)])], await storageRootsOf(paths), { signal, mustFollow: true });
  // With nothing there now, the last place a target was seen to lead to stays in use.
  await recordLinkTargetStates(db, new Map([...found].filter(([target, state]) => changesRecord(known.get(target), state))));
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
