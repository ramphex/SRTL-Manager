import fs from "node:fs/promises";
import path from "node:path";
import type { PathsSettings, SectionSettings } from "../../shared/types";
import type { DbExecutor } from "../db/database";
import { addIndirectLinks, type ExtraSymlinks } from "./extraSymlinkFolders";
import { withFilesystemTimeout } from "./filesystemSafety";
import { countOf, currentLinkCounts, isLinkDrop, sectionLinksOf } from "./linkDrops";
import { knownLinkTargetStates, type LinkToFollow } from "./linkTargets";
import { walkSymlinks } from "./scanner";

const readConcurrency = 16;

function isMissing(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "EINVAL");
}

/**
 * Reads every library link as it is on disk now and adds what each one uses to `extra`, so a link made since the last
 * scan counts too. One pass for a whole job. Throws when the library cannot be read in full, or holds far fewer links
 * than the inventory: a folder that is not mounted would make every file look unused.
 */
export async function addLibraryLinksOnDisk(db: DbExecutor, extra: ExtraSymlinks, paths: PathsSettings, settings: SectionSettings, signal?: AbortSignal): Promise<void> {
  const [expected, known] = [await currentLinkCounts(db), await knownLinkTargetStates(db)];
  const follow: LinkToFollow[] = [];
  for (const section of settings.sections) {
    signal?.throwIfAborted();
    const sectionRoot = path.join(paths.symlinkDir, section);
    const before = countOf(expected, section);
    const linkPaths = await walkSymlinks(sectionRoot, async () => signal?.aborted === true).catch((error: unknown) => {
      // A library folder nobody has filled yet need not exist.
      if (before.links === 0 && isMissing(error)) return [];
      throw error;
    });
    const titles: string[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(readConcurrency, linkPaths.length) }, async () => {
        while (next < linkPaths.length) {
          const linkPath = linkPaths[next++]!;
          let raw: string;
          try {
            raw = await withFilesystemTimeout(fs.readlink(linkPath), `Reading symlink ${linkPath}`);
          } catch (error) {
            // Removed or replaced since the folder was listed.
            if (isMissing(error)) continue;
            throw error;
          }
          titles.push(path.relative(sectionRoot, linkPath).split(path.sep)[0]!);
          const targetPath = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(linkPath), raw);
          const target = path.resolve(targetPath);
          if (!extra.targets.has(target)) extra.targets.set(target, linkPath);
          const state = known.get(targetPath);
          if (state?.state !== "direct") follow.push({ linkPath, targetPath, state: state?.state ?? null, realPath: state?.realPath ?? null });
        }
      })
    );
    const found = sectionLinksOf(titles);
    if (before.links > 0 && (found.links === 0 || isLinkDrop(found, before))) {
      throw new Error(`the library folder ${settings.sectionTitles?.[section]?.trim() || section} holds ${found.links.toLocaleString()} symlinks instead of ${before.links.toLocaleString()}; it may not be mounted`);
    }
  }
  await addIndirectLinks(db, extra, paths, follow, { mustFollow: true });
}
