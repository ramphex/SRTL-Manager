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

/** Follows targets on disk, and records them so the next look is free. */
export async function followLinkTargets(db: DbExecutor, targets: Iterable<string>, storageRoots: StorageRoot[]): Promise<Map<string, LinkTargetState>> {
  const pending = [...new Set(targets)];
  const states = new Map<string, LinkTargetState>();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(resolveConcurrency, pending.length) }, async () => {
      while (next < pending.length) {
        const target = pending[next++]!;
        states.set(target, await linkTargetState(target, storageRoots));
      }
    })
  );
  await recordLinkTargetStates(db, states);
  return states;
}

const insideStorage = (paths: PathsSettings) => {
  const prefixes = [paths.localDir, paths.remoteDir].filter(Boolean).map((root) => `${path.resolve(root)}${path.sep}`);
  return prefixes.length === 0 ? sql`false` : sql`(${sql.join(prefixes.map((prefix) => sql`starts_with(ml.target_path, ${prefix})`), sql` or `)})`;
};

/** More links than this are left to a scan, instead of being followed while someone waits for a page. */
export const maxLinksFollowedAtOnce = 5_000;

/** Current links into storage that no scan has followed yet, such as all of them right after an update. */
export async function unfollowedLinkCount(db: DbExecutor, paths: PathsSettings): Promise<number> {
  const rows = await db.execute<{ total: number | string }>(sql`
    select count(*) as total from media_links ml
    where ml.missing_since is null and ${insideStorage(paths)}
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
