import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSetting } from "../src/server/db/database";
import * as schema from "../src/server/db/schema";
import { JobRunner } from "../src/server/jobs/jobRunner";
import { listOrphanReview } from "../src/server/jobs/orphanPurge";
import { removeExpectedSymlink } from "../src/server/jobs/symlinkCleanup";
import { listBrokenLinkReview } from "../src/server/lib/brokenLinks";
import { refreshLinkTargetStates } from "../src/server/lib/linkTargets";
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

describe("a library link through a symlink inside storage", () => {
  const remote = (relativePath: string) => path.join(library.paths.remoteDir, relativePath);

  it("protects the file it leads to, however it gets there", async () => {
    const throughFolder = await library.put(remote("real/A/A.mkv"));
    const throughFile = await library.put(remote("real/B/B.mkv"));
    const inFolder = await library.put(remote("real/C/C.mkv"));
    await fs.symlink(remote("real"), remote("alias"));
    await fs.symlink(throughFile, remote("other name.mkv"));
    await library.link("movies", "A (2000)/A.mkv", remote("alias/A/A.mkv"));
    await library.link("movies", "B (2000)/B.mkv", remote("other name.mkv"));
    await library.link("movies", "C (2000)", remote("alias/C"));
    await library.scan();

    const review = await listOrphanReview(library.app.database.db, "remote", 7);
    expect(review.items.map((item) => item.itemName)).toEqual(["K.2000"]);
    for (const used of [throughFolder, throughFile, inFolder]) {
      await expect(library.app.jobs.startOrphanPurge("remote", [(await library.fileAt(used)).id], "delete")).rejects.toThrow("Still linked from");
    }
  });

  it("protects it as well when the symlink leads nowhere right now, and before any scan has followed the link", async () => {
    const file = await library.put(remote("real/A/A.mkv"));
    await fs.symlink(remote("real"), remote("alias"));
    await library.link("movies", "A (2000)/A.mkv", remote("alias/A/A.mkv"));
    await library.scan();
    const { id } = await library.fileAt(file);
    await library.app.database.pool.query("delete from link_target_states");
    await expect(library.app.jobs.startOrphanPurge("remote", [id], "delete")).rejects.toThrow("Still linked from");

    await fs.unlink(remote("alias"));
    await fs.symlink(remote("not there"), remote("alias"));
    await library.scan();
    await expect(library.app.jobs.startOrphanPurge("remote", [id], "delete")).rejects.toThrow("Still linked from");
  });

  it("does not protect other files of the same name once the file itself is gone", async () => {
    const other = await library.put(remote("other/A.mkv"));
    await library.link("movies", "A (2000)/A.mkv", remote("gone/A.mkv"));
    await library.scan();
    await expect(library.app.jobs.startOrphanPurge("remote", [(await library.fileAt(other)).id], "delete")).resolves.toBeGreaterThan(0);
  });

  const addLinks = (section: string, total: number) =>
    library.app.database.pool.query(
      `insert into media_links (section, item_name, relative_path, link_path, target_path, kind, target_exists, is_media, updated_at)
       select $3, 'T' || n, 'T' || n || '/T.mkv', $1 || '/' || $3 || '/T' || n || '/T.mkv', $2 || '/T' || n || '/T.mkv', 'remote', true, true, 't' from generate_series(1, ${total}) n`,
      [library.paths.symlinkDir, library.paths.remoteDir, section]
    );

  it("asks for a full scan while too many links have not been followed yet", async () => {
    await library.scan();
    await addLinks("movies", 10_001);
    const review = await listOrphanReview(library.app.database.db, "remote", 7);
    expect(review.staleWarning).toContain("Where 5,001 symlinks lead is not recorded yet");
  });

  it("does not wait for links of a library folder that is no longer in the settings, and still keeps their files", async () => {
    const used = await library.put(remote("real/A/A.mkv"));
    const direct = await library.put(remote("B/B.mkv"));
    const free = await library.put(remote("C/C.mkv"));
    await fs.symlink(remote("real"), remote("alias"));
    await library.scan();
    await addLinks("removed", 10_001);
    await library.app.database.pool.query("update media_links set target_path = $1 where item_name = 'T10001'", [remote("alias/A/A.mkv")]);
    await library.app.database.pool.query("update media_links set target_path = $1 where item_name = 'T10000'", [direct]);

    await expect(library.app.jobs.startOrphanPurge("remote", [(await library.fileAt(direct)).id], "delete")).rejects.toThrow("no longer an orphan");
    await library.app.jobs.startOrphanPurge("remote", [(await library.fileAt(free)).id], "delete");
    // Refused right away when this link is among the ones followed for the request, and by the job otherwise.
    await library.app.jobs.startOrphanPurge("remote", [(await library.fileAt(used)).id], "delete").catch(() => undefined);
    await library.run();
    expect(await Promise.all([used, direct, free].map(exists))).toEqual([true, true, false]);
  });

  it("protects a file whose folder was replaced by a symlink after the last symlink scan", async () => {
    await library.put(remote("real/A/A.mkv"));
    await library.link("movies", "A (2000)/A.mkv", remote("real/A/A.mkv"));
    await library.scan();
    await fs.rename(remote("real"), remote("real2"));
    await fs.symlink(remote("real2"), remote("real"));
    await library.scan({ scanSymlinks: false });

    const file = await library.fileAt(remote("real2/A/A.mkv"));
    const jobId = await library.app.jobs.startOrphanPurge("remote", [file.id], "delete");
    await library.run();
    expect((await library.job(jobId)).status).toBe("failed");
    await expect(exists(file.filePath)).resolves.toBe(true);
  });

  it("protects the file a symlink in storage was pointed at after the last scan", async () => {
    await library.put(remote("one/A/A.mkv"));
    const now = await library.put(remote("two/A/A.mkv"));
    await fs.symlink(remote("one"), remote("alias"));
    await library.link("movies", "A (2000)/A.mkv", remote("alias/A/A.mkv"));
    await library.scan();
    const { id } = await library.fileAt(now);
    await fs.unlink(remote("alias"));
    await fs.symlink(remote("two"), remote("alias"));
    await library.app.jobs.startOrphanPurge("remote", [id], "delete");
    await library.run();
    await expect(exists(now)).resolves.toBe(true);
  });

  describe("in a storage folder that cannot be listed", () => {
    let used: string;
    const folder = () => remote("links");

    // The symlink in storage has another name than the file, so only where it leads protects that file.
    beforeEach(async () => {
      used = await library.put(remote("real/A/A.mkv"));
      await fs.mkdir(folder());
      await fs.symlink(used, path.join(folder(), "other name.mkv"));
      await library.link("shows", "A (2000)/A.mkv", path.join(folder(), "other name.mkv"));
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fs.chmod(folder(), 0o755);
    });

    const noPermission = () => fs.chmod(folder(), 0o111);
    const slowListing = async () => {
      vi.stubEnv("SRTL_FILESYSTEM_TIMEOUT_MS", "1000");
      const readdir = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<never>;
      vi.spyOn(fs, "readdir").mockImplementation(((...args: unknown[]) => (args[0] === folder() ? new Promise(() => undefined) : readdir(...args))) as never);
    };
    const recorded = async () => (await library.app.database.db.select().from(schema.linkTargetStates).where(eq(schema.linkTargetStates.targetPath, path.join(folder(), "other name.mkv"))))[0];

    it.each([["without permission", noPermission], ["because it is slow", slowListing]])("keeps a linked file when another one is purged, %s", async (_name, block) => {
      await library.scan();
      const [unrelated, linked] = [await library.fileAt(remote("K.2000/K.mkv")), await library.fileAt(used)];
      await block();
      const jobId = await library.app.jobs.startOrphanPurge("remote", [unrelated.id], "delete");
      await library.run();
      expect((await library.job(jobId)).status).toBe("completed");
      await expect(exists(unrelated.filePath)).resolves.toBe(false);
      await expect(recorded()).resolves.toMatchObject({ state: "indirect", realPath: used });

      expect((await listOrphanReview(library.app.database.db, "remote", 7)).items).toEqual([]);
      await expect(library.app.jobs.startOrphanPurge("remote", [linked.id], "delete")).rejects.toThrow("Still linked from");
      await expect(exists(used)).resolves.toBe(true);
    });

    it.each([["without permission", noPermission], ["because it is slow", slowListing]])("keeps a remote source another link uses, %s", async (_name, block) => {
      const link = await library.link("movies", "A (2000)/A.mkv", used);
      await setSetting(library.app.database.db, "advancedSettings", { cleanup: { deleteRemoteSourceAfterCopy: true, holdDays: 7, reRequestsPerMinute: 6 }, copy: { byteCompare: true } });
      await library.scan();
      await library.app.database.db.update(schema.mediaLinks).set({ storagePolicy: "location_1" }).where(eq(schema.mediaLinks.linkPath, link));
      const row = (await library.links()).find((candidate) => candidate.linkPath === link)!;
      await block();
      const jobId = await library.app.jobs.startCopy({ direction: "to_local", linkIds: [row.id] });
      await library.run();
      const job = await library.job(jobId);
      expect(job.status).toBe("completed");
      expect(job.events).toContain("another symlink still points to it (in shows)");
      await expect(exists(used)).resolves.toBe(true);
    });

    it("deletes nothing while where the link leads cannot be read at all, and goes on once it can", async () => {
      await library.scan();
      const unrelated = await library.fileAt(remote("K.2000/K.mkv"));
      await fs.chmod(folder(), 0);
      const jobId = await library.app.jobs.startOrphanPurge("remote", [unrelated.id], "delete");
      await library.run();
      const job = await library.job(jobId);
      expect(job.status).toBe("failed");
      expect(JSON.stringify(job.progress) + job.events).toContain("could not be checked");
      await expect(exists(unrelated.filePath)).resolves.toBe(true);

      // A scan that runs into it does not forget the place either.
      await library.scan();
      await expect(recorded()).resolves.toMatchObject({ realPath: used });

      await fs.chmod(folder(), 0o755);
      await library.scan();
      await expect(recorded()).resolves.toMatchObject({ state: "indirect", realPath: used });
      const again = await library.app.jobs.startOrphanPurge("remote", [unrelated.id], "delete");
      await library.run();
      expect((await library.job(again)).status).toBe("completed");
      await expect(exists(unrelated.filePath)).resolves.toBe(false);
    });

    it("refuses when the link was never followed", async () => {
      await library.scan();
      const { id } = await library.fileAt(used);
      await library.app.database.pool.query("delete from link_target_states");
      await fs.chmod(folder(), 0);
      await expect(library.app.jobs.startOrphanPurge("remote", [id], "delete")).rejects.toThrow("could not be checked");
    });

    it("still protects the file the link last led to when its symlink leads nowhere now", async () => {
      await library.scan();
      const { id } = await library.fileAt(used);
      await fs.unlink(path.join(folder(), "other name.mkv"));
      await fs.symlink(remote("not there.mkv"), path.join(folder(), "other name.mkv"));
      await library.scan();
      await expect(recorded()).resolves.toMatchObject({ state: "unfollowed", realPath: used });
      await expect(library.app.jobs.startOrphanPurge("remote", [id], "delete")).rejects.toThrow("Still linked from");
    });
  });

  describe("when the storage folder holding that symlink is empty or gone", () => {
    let used: string;
    let link: string;
    const target = () => remote("links/other name.mkv");
    const recorded = async () => (await library.app.database.db.select().from(schema.linkTargetStates).where(eq(schema.linkTargetStates.targetPath, target())))[0];
    const purgeUsed = async () => library.app.jobs.startOrphanPurge("remote", [(await library.fileAt(used)).id], "delete");

    beforeEach(async () => {
      used = await library.put(remote("real/A/A.mkv"));
      await fs.mkdir(remote("links"));
      await fs.symlink(used, target());
      link = await library.link("shows", "A (2000)/A.mkv", target());
      // A library folder that lost its only title would hold the scan.
      await library.link("shows", "B (2001)/B.mkv", await library.put(remote("B/B.mkv")));
      await library.scan();
    });

    it.each([["empty", true], ["gone", false]])("keeps the file through scans while the folder is %s, and the link works again after", async (_name, leaveEmpty) => {
      await fs.rename(remote("links"), path.join(elsewhere, "links"));
      if (leaveEmpty) await fs.mkdir(remote("links"));
      for (let scan = 0; scan < 2; scan += 1) {
        expect((await library.scan()).status).toBe("completed");
        await expect(recorded()).resolves.toMatchObject({ state: "indirect", realPath: used });
        expect((await listOrphanReview(library.app.database.db, "remote", 7)).items.map((item) => item.itemName)).toEqual(["K.2000"]);
        await expect(purgeUsed()).rejects.toThrow("Still linked from");
      }
      if (leaveEmpty) await fs.rmdir(remote("links"));
      await fs.rename(path.join(elsewhere, "links"), remote("links"));
      await expect(fs.readFile(link, "utf8")).resolves.toHaveLength(3000);
    });

    it("keeps the file when the symlink led nowhere before the folder went away", async () => {
      await fs.unlink(target());
      await fs.symlink(remote("not there.mkv"), target());
      await library.scan();
      await fs.unlink(target());
      // Looking at the page follows such links again, and must not forget the place either.
      for (let look = 0; look < 2; look += 1) expect((await listOrphanReview(library.app.database.db, "remote", 7)).items.map((item) => item.itemName)).toEqual(["K.2000"]);
      await expect(purgeUsed()).rejects.toThrow("Still linked from");
    });

    it.each([
      ["is removed", async () => undefined],
      ["points to another file", async () => void (await fs.symlink(remote("K.2000/K.mkv"), link))]
    ])("lets the file go once the link %s", async (_name, replace) => {
      await fs.rm(remote("links"), { recursive: true });
      await library.scan();
      await expect(purgeUsed()).rejects.toThrow("Still linked from");

      await fs.unlink(link);
      await replace();
      expect(await library.scan()).toMatchObject({ status: "completed" });
      await expect(recorded()).resolves.toBeUndefined();
      const jobId = await purgeUsed();
      await library.run();
      expect((await library.job(jobId)).status).toBe("completed");
      await expect(exists(used)).resolves.toBe(false);
    });

    it("lets the file go once the link's own path holds a file", async () => {
      await fs.rm(remote("links"), { recursive: true });
      await library.scan();
      await library.put(target());
      await library.scan();
      await expect(recorded()).resolves.toMatchObject({ state: "direct", realPath: null });
      await expect(purgeUsed()).resolves.toBeGreaterThan(0);
    });
  });

  it("follows the links of a whole library by reading each folder once", async () => {
    for (let file = 0; file < 30; file += 1) {
      await library.put(remote(`Show/S01E${file}.mkv`));
      await library.link("shows", `Show/S01E${file}.mkv`, remote(`Show/S01E${file}.mkv`));
    }
    await library.scan();
    const spies = [vi.spyOn(fs, "readdir"), vi.spyOn(fs, "realpath"), vi.spyOn(fs, "lstat")];
    await refreshLinkTargetStates(library.app.database.db, library.paths);
    const calls = spies.map((spy) => spy.mock.calls.length);
    vi.restoreAllMocks();
    // The remote folder and the show's folder; the two storage folders themselves.
    expect(calls).toEqual([2, 2, 0]);
  });

  it("keeps a remote source another link uses since its folder became a symlink", async () => {
    await library.put(remote("real/A/A.mkv"));
    await library.link("shows", "A (2000)/A.mkv", remote("real/A/A.mkv"));
    await setSetting(library.app.database.db, "advancedSettings", { cleanup: { deleteRemoteSourceAfterCopy: true, holdDays: 7, reRequestsPerMinute: 6 }, copy: { byteCompare: true } });
    await library.scan();
    await fs.rename(remote("real"), remote("real2"));
    await fs.symlink(remote("real2"), remote("real"));
    const source = remote("real2/A/A.mkv");
    const link = await library.link("movies", "A (2000)/A.mkv", source);
    const runner = new JobRunner(library.app.database.db);
    await runner.startExternalTitleScan([{ section: "movies", itemName: "A (2000)" }]);
    await library.run();
    await library.app.database.db.update(schema.mediaLinks).set({ storagePolicy: "location_1" }).where(eq(schema.mediaLinks.linkPath, link));
    const row = (await library.links()).find((candidate) => candidate.linkPath === link)!;
    const jobId = await library.app.jobs.startCopy({ direction: "to_local", linkIds: [row.id] });
    await library.run();
    const job = await library.job(jobId);
    expect(job.status).toBe("completed");
    expect(job.events).toContain("Kept remote source");
    await expect(exists(source)).resolves.toBe(true);
  });

  it("keeps a remote source that another link uses through it", async () => {
    const source = await library.put(remote("real/A/A.mkv"));
    await fs.symlink(remote("real"), remote("alias"));
    const link = await library.link("movies", "A (2000)/A.mkv", source);
    await library.link("shows", "A (2000)/A.mkv", remote("alias/A/A.mkv"));
    await setSetting(library.app.database.db, "advancedSettings", { cleanup: { deleteRemoteSourceAfterCopy: true, holdDays: 7, reRequestsPerMinute: 6 }, copy: { byteCompare: true } });
    await library.scan();
    await library.app.database.db.update(schema.mediaLinks).set({ storagePolicy: "location_1" }).where(eq(schema.mediaLinks.linkPath, link));
    const row = (await library.links()).find((candidate) => candidate.linkPath === link)!;
    const jobId = await library.app.jobs.startCopy({ direction: "to_local", linkIds: [row.id] });
    await library.run();
    expect((await library.job(jobId)).events).toContain("Kept remote source");
    await expect(exists(source)).resolves.toBe(true);
  });
});

it("remembers every link that cannot be followed, not one per folder name", async () => {
  const files: string[] = [];
  for (const show of ["ShowA", "ShowB", "ShowC"]) {
    files.push(await library.put(path.join(library.paths.localDir, `shows/${show}/Season 01/${show}.mkv`)));
    await library.link("shows", `${show}/Season 01`, path.join(elsewhere, `gone/${show}/Season 01`));
  }
  await library.scan();
  for (const file of files) await expect(purge((await library.fileAt(file)).id)).rejects.toThrow("Still linked from");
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
