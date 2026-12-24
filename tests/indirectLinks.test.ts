import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../src/server/db/schema";
import { listOrphanReview } from "../src/server/jobs/orphanPurge";
import { removeExpectedSymlink } from "../src/server/jobs/symlinkCleanup";
import { listBrokenLinkReview } from "../src/server/lib/brokenLinks";
import { createLibraryHarness, exists, unmount, type LibraryHarness } from "./libraryHarness";

let library: LibraryHarness;
let elsewhere: string;

beforeEach(async () => {
  library = await createLibraryHarness();
  elsewhere = path.join(library.root, "elsewhere");
  await fs.mkdir(elsewhere);
  await library.put(path.join(library.paths.localDir, "movies/K (2000)/K.mkv"));
  await library.put(path.join(library.paths.remoteDir, "K.2000/K.mkv"));
}, 120_000);

afterEach(async () => {
  await library?.close();
});

const purge = (id: number) => library.app.jobs.startOrphanPurge("local", [id], "delete");

describe("a library link that reaches storage by another path", () => {
  it("protects its file, or every file in the folder it points to", async () => {
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    const inFolder = await library.put(path.join(library.paths.localDir, "movies/B (2000)/B.mkv"));
    await fs.symlink(library.paths.localDir, path.join(elsewhere, "disk"));
    await library.link("movies", "A (2000)/A.mkv", path.join(elsewhere, "disk/movies/A (2000)/A.mkv"));
    await library.link("movies", "B (2000)", path.join(elsewhere, "disk/movies/B (2000)"));
    await library.scan();

    const review = await listOrphanReview(library.app.database.db, "local", 7);
    expect(review.items.map((item) => item.itemName)).toEqual(["K (2000)"]);
    expect(review.skippedInUse).toMatchObject({ files: 2, byReason: { library_link: 2, extra_link: 0 } });
    for (const used of [file, inFolder]) await expect(purge((await library.fileAt(used)).id)).rejects.toThrow("Still linked from");
  });

  it("still protects its file when the other path cannot be followed", async () => {
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    await library.link("movies", "A (2000)/A.mkv", path.join(elsewhere, "gone/movies/A (2000)/A.mkv"));
    await library.scan();
    await expect(purge((await library.fileAt(file)).id)).rejects.toThrow("Still linked from");
    await expect(purge((await library.fileAt(path.join(library.paths.localDir, "movies/K (2000)/K.mkv"))).id)).resolves.toBeGreaterThan(0);
  });

  it("protects its file when the link was made after the purge was queued", async () => {
    const file = await library.put(path.join(library.paths.localDir, "movies/A (2000)/A.mkv"));
    await library.scan();
    const jobId = await purge((await library.fileAt(file)).id);
    await fs.symlink(library.paths.localDir, path.join(elsewhere, "disk"));
    await library.link("movies", "A (2000)/A.mkv", path.join(elsewhere, "disk/movies/A (2000)/A.mkv"));
    await library.run();
    expect((await library.job(jobId)).status).toBe("failed");
    await expect(exists(file)).resolves.toBe(true);
  });
});

describe("a broken link that points outside both storage locations", () => {
  async function outsideLink() {
    await library.put(path.join(elsewhere, "Other (1999)/Other.mkv"));
    const target = path.join(elsewhere, "A (2000)/A.mkv");
    const link = await library.link("movies", "A (2000)/A.mkv", target);
    await library.scan();
    const [row] = await library.app.database.db.select().from(schema.mediaLinks).where(eq(schema.mediaLinks.linkPath, link));
    expect(row!.kind).toBe("broken");
    return { link, id: row!.id };
  }

  it("is removed while the place it points to is there", async () => {
    const { link, id } = await outsideLink();
    expect((await listBrokenLinkReview(library.app.database.db)).items.map((item) => item.mediaLinkId)).toEqual([id]);
    await library.app.jobs.startBrokenLinkCleanup([id]);
    await library.run();
    await expect(exists(link)).resolves.toBe(false);
  });

  it("is kept when that place is empty or gone, before and after the delete was queued", async () => {
    const { link, id } = await outsideLink();
    const jobId = await library.app.jobs.startBrokenLinkCleanup([id]);
    await unmount(elsewhere);
    await library.run();
    expect((await library.job(jobId)).status).toBe("failed");
    await expect(exists(link)).resolves.toBe(true);

    await expect(library.app.jobs.startBrokenLinkCleanup([id])).rejects.toThrow("may not be mounted");
    expect(await listBrokenLinkReview(library.app.database.db)).toMatchObject({ items: [], notListed: { unchecked: 1 } });
    // Next to the storage folders, a missing folder says nothing: its mount point may be gone with it.
    await fs.rmdir(elsewhere);
    await expect(library.app.jobs.startBrokenLinkCleanup([id])).rejects.toThrow("may not be mounted");
  });
});

it("does not delete a file that takes the link's place during the last checks", async () => {
  const link = await library.link("movies", "A (2000)/A.mkv", "/nowhere/A.mkv");
  const replace = async () => {
    await fs.rm(link);
    await fs.writeFile(link, "a real file");
  };
  await expect(removeExpectedSymlink(library.paths.symlinkDir, link, "/nowhere/A.mkv", { beforeUnlink: replace })).rejects.toThrow("nothing was removed");
  await expect(fs.readFile(link, "utf8")).resolves.toBe("a real file");
});
