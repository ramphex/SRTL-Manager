import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listOrphanReview } from "../src/server/jobs/orphanPurge";
import { isLinkDrop } from "../src/server/lib/linkDrops";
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
  it("needs both a quarter of the links and at least 50", () => {
    expect(isLinkDrop(150, 200)).toBe(true);
    expect(isLinkDrop(151, 200)).toBe(false);
    expect(isLinkDrop(5, 50)).toBe(false);
    expect(isLinkDrop(9_900, 10_000)).toBe(false);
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
});
