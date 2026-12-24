import path from "node:path";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { LinkDrop, ScanOptions, SectionSettings } from "../../shared/types";
import { nowIso, type DbExecutor } from "../db/database";
import * as schema from "../db/schema";
import { AppError } from "../errors";

/**
 * Library links that disappear in large numbers at once usually mean a library folder that was not mounted, not a
 * library that shrank, and every file they pointed to would then look like an orphan. An emptied section fails its
 * scan; a big drop is kept here until the links are back or someone confirms it, and blocks orphan purges meanwhile.
 */
export const linkDropLimits = {
  /** A quarter of the links, from this many on. */
  minimum: 50,
  share: 0.25,
  /** More than half of a small section, from this many on. */
  smallMinimum: 3,
  /** The only title of a section, or all of them, losing most of their links count from this many on. */
  allTitlesMinimum: 10,
  /** Always, however large the section is. */
  always: 1_000,
  /** Any number is fine when they all belonged to this many titles, and another title kept its links. */
  deletedTitles: 2
} as const;

/** The current links of a library section, in all and by title. */
export interface SectionLinks {
  links: number;
  titles: ReadonlyMap<string, number>;
}

const noLinks: SectionLinks = { links: 0, titles: new Map() };

/** Whether so many links are gone that it matters which: too many for the size of the section, or simply many. */
export function isLargeLinkLoss(current: number, previous: number): boolean {
  const lost = previous - current;
  return (
    lost >= linkDropLimits.always ||
    (lost >= linkDropLimits.minimum && lost >= previous * linkDropLimits.share) ||
    (lost >= linkDropLimits.smallMinimum && lost > previous / 2)
  );
}

/** Whether links disappeared the way they do when a folder is not mounted, and not because a title or two was deleted. */
export function isLinkDrop(current: SectionLinks, previous: SectionLinks): boolean {
  if (!isLargeLinkLoss(current.links, previous.links)) return false;
  let reduced = 0;
  for (const [title, links] of previous.titles) if ((current.titles.get(title) ?? 0) < links) reduced += 1;
  return reduced > linkDropLimits.deletedTitles || (reduced === previous.titles.size && previous.links - current.links >= linkDropLimits.allTitlesMinimum);
}

export function sectionLinksOf(titles: Iterable<string>): SectionLinks {
  const counts = new Map<string, number>();
  let links = 0;
  for (const title of titles) {
    counts.set(title, (counts.get(title) ?? 0) + 1);
    links += 1;
  }
  return { links, titles: counts };
}

interface StoredLinkDrop {
  previous: number;
  current: number;
  at: string;
}

const settingPrefix = "linkDrop:";

export async function currentLinkCounts(db: DbExecutor): Promise<Map<string, SectionLinks>> {
  const rows = await db
    .select({ section: schema.mediaLinks.section, itemName: schema.mediaLinks.itemName, links: sql<number>`count(*)::int` })
    .from(schema.mediaLinks)
    .where(isNull(schema.mediaLinks.missingSince))
    .groupBy(schema.mediaLinks.section, schema.mediaLinks.itemName);
  const sections = new Map<string, { links: number; titles: Map<string, number> }>();
  for (const row of rows) {
    const section = sections.get(row.section) ?? { links: 0, titles: new Map<string, number>() };
    section.links += Number(row.links);
    section.titles.set(row.itemName, Number(row.links));
    sections.set(row.section, section);
  }
  return sections;
}

/** What the current links of a section point to. */
export async function currentLinkTargets(db: DbExecutor, section: string): Promise<Set<string>> {
  const rows = await db.selectDistinct({ targetPath: schema.mediaLinks.targetPath }).from(schema.mediaLinks).where(and(isNull(schema.mediaLinks.missingSince), eq(schema.mediaLinks.section, section)));
  return new Set(rows.map((row) => path.resolve(row.targetPath)));
}

export function countOf(counts: ReadonlyMap<string, SectionLinks>, section: string): SectionLinks {
  return counts.get(section) ?? noLinks;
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
  return seen !== undefined && !isLargeLinkLoss(current, seen);
}

/** Compares the links of each scanned section before and after the scan was written, in the same transaction. */
export async function recordLinkDrops(db: DbExecutor, options: ScanOptions, sections: string[], before: ReadonlyMap<string, SectionLinks>): Promise<void> {
  if (!options.scanSymlinks || sections.length === 0) return;
  const [after, stored] = [await currentLinkCounts(db), await storedDrops(db, sections)];
  for (const section of sections) {
    const current = countOf(after, section).links;
    const open = stored.get(section);
    // The count from before the first drop stays the one to compare with, so scanning again does not clear it.
    const previous = open?.previous ?? countOf(before, section).links;
    const key = settingPrefix + section;
    const dropped = open ? isLargeLinkLoss(current, open.previous) : isLinkDrop(countOf(after, section), countOf(before, section));
    if (!dropped || confirmed(options, section, current)) {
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

/** A title rescan found its titles gone along with much of their section. Nothing was written. */
export class SectionMostlyGoneError extends AppError {
  constructor(readonly section: string, title: string, current: number, previous: number) {
    super(
      `Only ${current.toLocaleString()} of ${previous.toLocaleString()} titles in ${title} are still there. It may not be mounted, so nothing was changed.`,
      409,
      { code: "section_mostly_gone" }
    );
  }
}

/**
 * Throws when most titles of a library folder are gone at once: the rescanned ones were not deleted then, the folder is
 * not there. `there` holds the known titles that still have a folder or links, and `renamed` how many of the others
 * are there under a new name.
 */
export function assertTitlesNotLostWithSection(section: string, sectionTitle: string, known: SectionLinks, there: ReadonlySet<string>, renamed: number): void {
  const total = known.titles.size;
  const left = Math.min(total, there.size + renamed);
  if ((left === 0 && total > linkDropLimits.deletedTitles) || isLargeLinkLoss(left, total)) throw new SectionMostlyGoneError(section, sectionTitle, left, total);
}

/** Why a section without a single link cannot be accepted, or null. `expected` is what the inventory has for it. */
export function emptiedSection(options: ScanOptions, settings: SectionSettings, section: string, expected: number): LinkDrop | null {
  if (expected === 0 || options.confirmFewerLinks?.[section] === 0) return null;
  return { section, title: settings.sectionTitles?.[section]?.trim() || section, previous: expected, current: 0 };
}
