import { and, inArray, isNull, sql } from "drizzle-orm";
import type { LinkDrop, ScanOptions, SectionSettings } from "../../shared/types";
import { nowIso, type DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { AppError } from "../errors";

/**
 * Library links that disappear in large numbers at once usually mean a library folder that was not mounted, not a
 * library that shrank, and every file they pointed to would then look like an orphan. An emptied section fails its
 * scan; a big drop is kept here until the links are back or someone confirms it, and blocks orphan purges meanwhile.
 */
export const linkDropLimits = { minimum: 50, share: 0.25 } as const;

export function isLinkDrop(current: number, previous: number): boolean {
  const lost = previous - current;
  return lost >= linkDropLimits.minimum && lost >= previous * linkDropLimits.share;
}

interface StoredLinkDrop {
  previous: number;
  current: number;
  at: string;
}

const settingPrefix = "linkDrop:";

export async function currentLinkCounts(db: DbExecutor): Promise<Map<string, number>> {
  const rows = await db
    .select({ section: schema.mediaLinks.section, links: sql<number>`count(*)::int` })
    .from(schema.mediaLinks)
    .where(isNull(schema.mediaLinks.missingSince))
    .groupBy(schema.mediaLinks.section);
  return new Map(rows.map((row) => [row.section, Number(row.links)]));
}

async function storedDrops(db: DbExecutor, sections: string[]): Promise<Map<string, StoredLinkDrop>> {
  if (sections.length === 0) return new Map();
  const rows = await db.select({ key: schema.appSettings.key, value: schema.appSettings.value }).from(schema.appSettings).where(inArray(schema.appSettings.key, sections.map((section) => settingPrefix + section)));
  const drops = new Map<string, StoredLinkDrop>();
  for (const row of rows) {
    try {
      const value = JSON.parse(row.value) as Partial<StoredLinkDrop> | null;
      if (typeof value?.previous === "number" && typeof value.current === "number") drops.set(row.key.slice(settingPrefix.length), { previous: value.previous, current: value.current, at: String(value.at ?? "") });
    } catch {
      // Unreadable: treated as no drop recorded.
    }
  }
  return drops;
}

/** Whether a scan's confirmation covers what it found: the count may not have dropped much further since it was given. */
function confirmed(options: ScanOptions, section: string, current: number): boolean {
  const seen = options.confirmFewerLinks?.[section];
  return seen !== undefined && !isLinkDrop(current, seen);
}

/** Compares the links of each fully scanned section before and after the scan was written, in the same transaction. */
export async function recordLinkDrops(db: DbExecutor, options: ScanOptions, sections: string[], before: Map<string, number>): Promise<void> {
  if (!options.scanSymlinks || options.titleScopes?.length || sections.length === 0) return;
  const [after, stored] = [await currentLinkCounts(db), await storedDrops(db, sections)];
  for (const section of sections) {
    const current = after.get(section) ?? 0;
    // The count from before the first drop stays the one to compare with, so scanning again does not clear it.
    const previous = stored.get(section)?.previous ?? before.get(section) ?? 0;
    const key = settingPrefix + section;
    if (!isLinkDrop(current, previous) || confirmed(options, section, current)) {
      if (stored.has(section)) await db.delete(schema.appSettings).where(and(inArray(schema.appSettings.key, [key])));
      continue;
    }
    const value = JSON.stringify({ previous, current, at: stored.get(section)?.at || nowIso() } satisfies StoredLinkDrop);
    await db.insert(schema.appSettings).values({ key, value, updatedAt: nowIso() }).onConflictDoUpdate({ target: schema.appSettings.key, set: { value, updatedAt: nowIso() } });
  }
}

/** Unconfirmed drops in the configured sections. */
export async function openLinkDrops(db: DbExecutor, settings: SectionSettings): Promise<LinkDrop[]> {
  const stored = await storedDrops(db, settings.sections);
  return settings.sections.flatMap((section) => {
    const drop = stored.get(section);
    return drop ? [{ section, title: settings.sectionTitles?.[section]?.trim() || section, previous: drop.previous, current: drop.current }] : [];
  });
}

function dropText(drops: LinkDrop[]): string {
  return drops.map((drop) => `${drop.title} (${drop.previous.toLocaleString()} to ${drop.current.toLocaleString()})`).join(", ");
}

export function linkDropWarning(drops: LinkDrop[]): string {
  return `Many symlinks disappeared at once from ${dropText(drops)}, which can mean the library was not mounted. Purging is blocked until they are back or you confirm they are gone.`;
}

/** A scan found no symlinks in sections that had some. Nothing was written. */
export class EmptiedSectionsError extends AppError {
  constructor(readonly sections: LinkDrop[], canConfirm: boolean) {
    super(
      `No symlinks were found in ${sections.map((drop) => `${drop.title}, which had ${drop.previous.toLocaleString()}`).join("; ")}. It may not be mounted, so nothing was changed.${canConfirm ? " If it was emptied on purpose, confirm it and scan again." : ""}`,
      409,
      { code: "section_emptied" }
    );
  }
}

/** Why a section without a single link cannot be accepted, or null. `expected` is what the inventory has for it. */
export function emptiedSection(options: ScanOptions, settings: SectionSettings, section: string, expected: number): LinkDrop | null {
  if (expected === 0 || options.confirmFewerLinks?.[section] === 0) return null;
  return { section, title: settings.sectionTitles?.[section]?.trim() || section, previous: expected, current: 0 };
}
