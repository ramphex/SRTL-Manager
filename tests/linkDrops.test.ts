import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobRunner } from "../src/server/jobs/jobRunner";
import { listOrphanReview } from "../src/server/jobs/orphanPurge";
import { isLinkDrop, type SectionLinks } from "../src/server/lib/linkDrops";
import { createLibraryHarness, exists, remount, unmount, type LibraryHarness } from "./libraryHarness";

let library: LibraryHarness;

beforeEach(async () => {
  library = await createLibraryHarness();
}, 120_000);

afterEach(async () => {
  await library?.close();
});

const review = () => listOrphanReview(library.app.database.db, "local", 7);

/** Linked local files, one title each. */
async function linkTitles(section: string, count: number): Promise<string[]> {
  const files: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const title = `${section} ${index} (2000)`;
    const file = await library.put(path.join(library.paths.localDir, section, title, `${title}.mkv`), "video");
    await library.link(section, `${title}/${title}.mkv`, file);
    files.push(file);
  }
  await library.put(path.join(library.paths.remoteDir, "K.2000/K.mkv"));
  return files;
}

describe("a library folder that lists no symlinks", () => {
  it("fails the scan and leaves its files linked", async () => {
    const files = await linkTitles("movies", 3);
    expect((await library.scan()).status).toBe("completed");
    const movies = path.join(library.paths.symlinkDir, "movies");
    await unmount(movies);

    const failed = await library.scan();
    expect(failed.status).toBe("failed");
    expect(failed.message).toContain("No symlinks were found in movies, which had 3.");
    const job = await library.job(failed.jobId);
    expect(job.progress.emptiedSections).toEqual([{ section: "movies", title: "movies", previous: 3, current: 0 }]);
    expect((await library.links()).every((link) => link.missingSince === null)).toBe(true);
    const row = await library.fileAt(files[0]!);
    await expect(library.app.jobs.startOrphanPurge("local", [row.id], "delete")).rejects.toThrow();

    // A rescan of one title in the unmounted folder says nothing about the title either.
    expect((await library.scan({ scanLocal: false, scanRemote: false, titleScopes: [{ section: "movies", itemName: "movies 0 (2000)" }] })).status).toBe("failed");
    expect((await library.links()).every((link) => link.missingSince === null)).toBe(true);

    await remount(movies);
    expect((await library.scan()).status).toBe("completed");
    await expect(exists(files[0]!)).resolves.toBe(true);
  });

  it("accepts the empty folder once someone confirms it", async () => {
    await linkTitles("movies", 3);
    await linkTitles("shows", 1);
    await library.scan();
    await fs.rm(path.join(library.paths.symlinkDir, "movies"), { recursive: true });
    await fs.mkdir(path.join(library.paths.symlinkDir, "movies"));
    expect((await library.scan()).status).toBe("failed");
    expect((await library.scan({ confirmFewerLinks: { movies: 0 } })).status).toBe("completed");
    // Nothing is left to lose, so later scans need no confirmation.
    expect((await library.scan()).status).toBe("completed");
    expect((await review()).staleWarning).toBeNull();
  });

  it("does not fail for a folder that never had symlinks", async () => {
    await linkTitles("movies", 1);
    expect((await library.scan()).status).toBe("completed");
    expect((await library.scan()).status).toBe("completed");
  });
});

describe("many symlinks gone at once", () => {
  /** A section of titles with the given number of links each. */
  const section = (...links: number[]): SectionLinks => ({ links: links.reduce((sum, count) => sum + count, 0), titles: new Map(links.map((count, index) => [`Title ${index}`, count] as const).filter(([, count]) => count > 0)) });
  const ones = (count: number) => section(...Array.from({ length: count }, () => 1));

  it.each([
    ["a quarter of the links", ones(150), ones(200), true],
    ["less than a quarter", ones(151), ones(200), false],
    ["thousands from a very large folder", ones(17_000), ones(20_000), true],
    ["a few from a very large folder", ones(9_900), ones(10_000), false],
    ["nearly all of a small folder", ones(1), ones(40), true],
    ["two of three films", ones(1), ones(3), false],
    ["two of three shows", section(20, 0, 0), section(20, 20, 20), false],
    ["two large shows", section(100, 0, 0), section(100, 100, 100), false],
    ["the only show", section(0), section(30), true],
    ["both shows, down to one new link", section(0, 0, 1), section(20, 20), true],
    ["eight of nine films", ones(1), ones(9), true],
    ["two of nine films", ones(7), ones(9), false],
    ["three of ten films", ones(7), ones(10), false],
    ["most episodes of the only show, which is small", section(1), section(4), false],
    ["a very large show", section(20, 0), section(20, 1_200), false],
    ["a very large show and much of the others", section(1, 1, 1, 1, 0), section(40, 40, 40, 40, 1_200), true]
  ])("%s", (_name, current, previous, expected) => {
    expect(isLinkDrop(current, previous)).toBe(expected);
  });

  it("blocks orphan purges until the links are back or the drop is confirmed", async () => {
    const files = await linkTitles("movies", 60);
    await library.scan();
    const movies = path.join(library.paths.symlinkDir, "movies");
    const hidden = path.join(library.root, "hidden");
    await fs.rename(movies, hidden);
    await fs.cp(path.join(hidden, "movies 0 (2000)"), path.join(movies, "movies 0 (2000)"), { recursive: true, verbatimSymlinks: true });

    expect((await library.scan()).status).toBe("completed");
    // A second scan that finds the same does not lift the block.
    expect((await library.scan()).status).toBe("completed");
    const blocked = await review();
    expect(blocked.linkDrops).toEqual([{ section: "movies", title: "movies", previous: 60, current: 1 }]);
    expect(blocked.staleWarning).toContain("Many symlinks disappeared at once from movies (60 to 1)");
    const row = await library.fileAt(files[5]!);
    await expect(library.app.jobs.startOrphanPurge("local", [row.id], "delete")).rejects.toThrow("Many symlinks disappeared at once");

    await fs.rename(movies, `${hidden}-2`);
    await fs.rename(hidden, movies);
    await library.scan();
    expect(await review()).toMatchObject({ staleWarning: null, linkDrops: [] });

    await fs.rename(movies, hidden);
    await fs.rename(`${hidden}-2`, movies);
    await library.scan();
    expect((await review()).linkDrops).toHaveLength(1);
    await library.scan({ scanLocal: false, scanRemote: false, symlinkSections: ["movies"], confirmFewerLinks: { movies: 1 } });
    expect(await review()).toMatchObject({ staleWarning: null, linkDrops: [] });
    await expect(library.app.jobs.startOrphanPurge("local", [row.id], "delete")).resolves.toBeGreaterThan(0);
  });

  it("holds when a small folder is unmounted and gets one new link", async () => {
    const files = await linkTitles("movies", 40);
    await library.scan();
    await unmount(path.join(library.paths.symlinkDir, "movies"));
    await library.link("movies", "New (2020)/New.mkv", await library.put(path.join(library.paths.localDir, "movies/New (2020)/New.mkv")));
    expect((await library.scan()).status).toBe("completed");
    expect((await review()).linkDrops).toEqual([{ section: "movies", title: "movies", previous: 40, current: 1 }]);
    await expect(library.app.jobs.startOrphanPurge("local", [(await library.fileAt(files[0]!)).id], "delete")).rejects.toThrow("Many symlinks disappeared at once");
  });
});

describe("a title rescan in a folder that is not mounted", () => {
  const titleScopes = (from: number, to: number) => Array.from({ length: to - from }, (_unused, index) => ({ section: "movies", itemName: `movies ${from + index} (2000)` }));
  const rescan = (from: number, to: number) => library.scan({ scanLocal: false, scanRemote: false, titleScopes: titleScopes(from, to) });
  const missing = async () => (await library.links()).filter((link) => link.missingSince !== null).length;

  it("changes nothing, whether it covers one title or all of them", async () => {
    await linkTitles("movies", 60);
    await library.scan();
    const movies = path.join(library.paths.symlinkDir, "movies");
    await unmount(movies);
    await fs.writeFile(path.join(movies, "leftover.txt"), "");
    for (const failed of [await rescan(0, 60), await rescan(3, 4)]) {
      expect(failed.status).toBe("failed");
      expect(failed.message).toContain("Only 0 of 60 titles in movies are still there.");
    }
    expect(await missing()).toBe(0);

    // The full scan still compares with all 60.
    await library.link("movies", "New (2020)/New.mkv", "/nowhere/New.mkv");
    await library.scan();
    expect((await review()).linkDrops).toEqual([{ section: "movies", title: "movies", previous: 60, current: 1 }]);
  });

  it("still notices titles that really were deleted", async () => {
    await linkTitles("movies", 4);
    await library.scan();
    for (const index of [0, 1]) await fs.rm(path.join(library.paths.symlinkDir, `movies/movies ${index} (2000)`), { recursive: true });
    expect((await rescan(0, 2)).status).toBe("completed");
    expect(await missing()).toBe(2);
    expect((await review()).linkDrops).toEqual([]);
  });

  it("queues a full scan of the folder when it refuses, once, so the change is not lost", async () => {
    await linkTitles("movies", 60);
    await library.scan();
    for (let index = 0; index < 40; index += 1) await fs.rm(path.join(library.paths.symlinkDir, `movies/movies ${index} (2000)`), { recursive: true });
    const runner = new JobRunner(library.app.database.db);
    const jobIds = [await runner.startExternalTitleScan(titleScopes(0, 1)), await runner.startExternalTitleScan(titleScopes(1, 2))];
    await library.run();
    const jobs = await Promise.all(jobIds.map((id) => library.job(id)));
    expect(jobs.map((job) => job.status)).toEqual(["failed", "failed"]);
    expect(jobs.map((job) => job.events.includes("Queued a full symlink scan of movies as job #"))).toEqual([true, false]);
    // The full scan takes the change in, and asks whether it was meant.
    expect(await missing()).toBe(40);
    expect((await review()).linkDrops).toEqual([{ section: "movies", title: "movies", previous: 60, current: 20 }]);
  });
});

describe("ordinary changes to a library", () => {
  const at = (relativePath: string) => path.join(library.paths.symlinkDir, relativePath);
  /** What a webhook starts: a rescan of the titles it names. */
  async function rescanned(...titles: Array<[section: string, itemName: string]>) {
    const jobId = await new JobRunner(library.app.database.db).startExternalTitleScan(titles.map(([section, itemName]) => ({ section, itemName })));
    await library.run();
    return library.job(jobId);
  }
  async function linkShow(name: string, episodes: number, section = "shows") {
    const file = await library.put(path.join(library.paths.remoteDir, name, "Pack.mkv"));
    await fs.mkdir(at(`${section}/${name}`), { recursive: true });
    for (let episode = 0; episode < episodes; episode += 1) await fs.symlink(file, at(`${section}/${name}/E${episode}.mkv`));
  }
  const current = async (section: string) => (await library.links()).filter((link) => link.section === section && link.missingSince === null);
  const nothingHeld = async () => {
    expect((await library.scan()).status).toBe("completed");
    expect(await review()).toMatchObject({ staleWarning: null, linkDrops: [] });
  };

  it("takes in Radarr renaming most movie folders, one title at a time", async () => {
    await linkTitles("movies", 60);
    await library.scan();
    for (let index = 0; index < 40; index += 1) await fs.rename(at(`movies/movies ${index} (2000)`), at(`movies/movies ${index} (2000) {id-${index}}`));
    for (const index of [0, 1, 39]) expect(await rescanned(["movies", `movies ${index} (2000)`], ["movies", `movies ${index} (2000) {id-${index}}`])).toMatchObject({ status: "completed" });
    expect(await current("movies")).toHaveLength(60);
    await nothingHeld();
  });

  it("does not take new folders for renamed ones", async () => {
    await linkTitles("movies", 60);
    await library.scan();
    for (let index = 0; index < 40; index += 1) await fs.rm(at(`movies/movies ${index} (2000)`), { recursive: true });
    for (let index = 0; index < 40; index += 1) await library.link("movies", `New ${index}/New.mkv`, `/nowhere/${index}.mkv`);
    expect((await rescanned(["movies", "movies 0 (2000)"])).status).toBe("failed");
  });

  it("takes in a very large series being renamed, and then deleted", async () => {
    await linkShow("Small", 5);
    await linkShow("Long", 1_200);
    await library.scan();
    await fs.rename(at("shows/Long"), at("shows/Long (1990)"));
    expect((await rescanned(["shows", "Long"], ["shows", "Long (1990)"])).status).toBe("completed");
    expect((await current("shows")).filter((link) => link.itemName === "Long (1990)")).toHaveLength(1_200);
    await nothingHeld();

    await fs.rm(at("shows/Long (1990)"), { recursive: true });
    expect((await rescanned(["shows", "Long (1990)"])).status).toBe("completed");
    expect(await current("shows")).toHaveLength(5);
    await nothingHeld();
  });

  it("does not hold a full scan after a very large series was deleted", async () => {
    await linkShow("Small", 5);
    await linkShow("Long", 1_200);
    await library.scan();
    await fs.rm(at("shows/Long"), { recursive: true });
    await nothingHeld();
  });

  it("takes in a few titles deleted from a small library", async () => {
    await linkTitles("movies", 9);
    await library.scan();
    for (const index of [0, 1]) {
      await fs.rm(at(`movies/movies ${index} (2000)`), { recursive: true });
      expect((await rescanned(["movies", `movies ${index} (2000)`])).status).toBe("completed");
    }
    await nothingHeld();
    for (const index of [2, 3]) await fs.rm(at(`movies/movies ${index} (2000)`), { recursive: true });
    await nothingHeld();
  });

  it("holds when most of a small library goes at once", async () => {
    const files = await linkTitles("movies", 9);
    await library.scan();
    for (let index = 1; index < 9; index += 1) await fs.rm(at(`movies/movies ${index} (2000)`), { recursive: true });
    await library.scan();
    expect((await review()).linkDrops).toEqual([{ section: "movies", title: "movies", previous: 9, current: 1 }]);
    await expect(library.app.jobs.startOrphanPurge("local", [(await library.fileAt(files[5]!)).id], "delete")).rejects.toThrow("Many symlinks disappeared at once");
  });

  it("takes in a title moved to another library folder", async () => {
    await linkTitles("movies", 3);
    await linkTitles("shows", 2);
    await linkShow("Long", 1_200, "movies");
    await library.scan();
    await fs.rename(at("movies/Long"), at("shows/Long"));
    expect((await rescanned(["movies", "Long"], ["shows", "Long"])).status).toBe("completed");
    expect([(await current("movies")).length, (await current("shows")).length]).toEqual([3, 1_202]);
    await nothingHeld();
  });
});
