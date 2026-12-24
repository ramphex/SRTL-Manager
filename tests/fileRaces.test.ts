import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertReadableRegularFile, openFileWithTimeout, sameEntry, setCreatedMode } from "../src/server/lib/filesystemSafety";
import { readFileHead } from "../src/server/lib/fileHeaders";
import { deleteHoldingEntry, moveIntoHoldingArea } from "../src/server/lib/holdingArea";
import { childEnvironment, localInputArgs } from "../src/server/lib/mediaCommands";
import { isPathInside, safeRelativePath } from "../src/server/lib/media";
import { openAndClose } from "../src/server/lib/openCheck";
import { sectionNameSchema } from "../src/server/lib/sectionSettings";
import { exists } from "./libraryHarness";

let root: string;
let outside: string;

beforeEach(async () => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "srtl-races-")));
  root = path.join(folder, "local");
  outside = path.join(folder, "outside");
  await fs.mkdir(root);
  await fs.mkdir(outside);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

async function write(filePath: string, content: string): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  return filePath;
}

/** Runs `swap` once, right before the first rename. */
function beforeFirstRename(swap: () => Promise<void>): void {
  const rename = fs.rename;
  let swapped = false;
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (!swapped) {
      swapped = true;
      await swap();
    }
    return rename(from, to);
  });
}

describe("the holding area", () => {
  it("deletes a held folder and a held file, and finishes what a stopped worker left", async () => {
    const folder = path.join(root, ".srtl-purged/job-1/movies/A");
    await write(path.join(folder, "deep/A.srt"), "text");
    await write(path.join(root, ".srtl-purged/job-1/movies/.srtl-deleting-0011/B.srt"), "left behind");
    const file = await write(path.join(root, ".srtl-purged/job-1/movies/C.mkv"), "video");
    await deleteHoldingEntry(root, folder, true);
    await deleteHoldingEntry(root, file, false);
    await expect(fs.readdir(path.join(root, ".srtl-purged/job-1/movies"))).resolves.toEqual([]);
  });

  it("deletes nothing outside when its folder is replaced by a symlink during the delete", async () => {
    const held = path.join(root, ".srtl-purged/job-1/movies/A");
    await write(path.join(held, "A.srt"), "held");
    const victim = await write(path.join(outside, "job-1/movies/A/A.srt"), "someone else's");
    beforeFirstRename(async () => {
      await fs.rename(path.join(root, ".srtl-purged"), path.join(root, "aside"));
      await fs.symlink(outside, path.join(root, ".srtl-purged"));
    });
    await expect(deleteHoldingEntry(root, held, true)).rejects.toThrow();
    await expect(fs.readFile(victim, "utf8")).resolves.toBe("someone else's");
    await expect(exists(path.join(root, "aside/job-1/movies/A/A.srt"))).resolves.toBe(true);
  });

  it("puts back a file that took the place of the checked one, or that landed outside", async () => {
    const from = await write(path.join(root, "movies/A.mkv"), "checked");
    const to = path.join(root, ".srtl-purged/job-1/movies/A.mkv");
    const rename = fs.rename;
    beforeFirstRename(async () => {
      await rename(from, path.join(root, "movies/A-old.mkv"));
      await write(from, "a different file");
    });
    await expect(moveIntoHoldingArea(root, from, to)).rejects.toThrow("the move was undone");
    await expect(fs.readFile(from, "utf8")).resolves.toBe("a different file");

    vi.restoreAllMocks();
    beforeFirstRename(async () => {
      await rename(path.join(root, ".srtl-purged"), path.join(root, "aside"));
      await fs.mkdir(path.join(outside, "job-1/movies"), { recursive: true });
      await fs.symlink(outside, path.join(root, ".srtl-purged"));
    });
    await expect(moveIntoHoldingArea(root, from, to)).rejects.toThrow("is a symlink");
    await expect(fs.readFile(from, "utf8")).resolves.toBe("a different file");
    await expect(exists(path.join(outside, "job-1/movies/A.mkv"))).resolves.toBe(false);
  });

  it("accepts a new inode after a move only for an otherwise identical entry", () => {
    const stat = { dev: 1, ino: 2, size: 3, mtimeMs: 4, mode: 0o100644 };
    expect(sameEntry(stat, { ...stat, ino: 9 })).toBe(true);
    expect(sameEntry(stat, { ...stat, ino: 9, size: 5 })).toBe(false);
    expect(sameEntry(stat, { ...stat, dev: 7 })).toBe(false);
  });
});

it("does not change the mode of a file behind a symlink", async () => {
  const secret = await write(path.join(outside, "secret"), "x");
  await fs.chmod(secret, 0o600);
  const link = path.join(root, "copy.part");
  await fs.symlink(secret, link);
  await expect(setCreatedMode(link, 0o644, "file")).rejects.toThrow();
  expect((await fs.stat(secret)).mode & 0o777).toBe(0o600);
});

it("refuses a pipe at once instead of waiting for a writer", async () => {
  const pipe = path.join(root, "pipe.mkv");
  execFileSync("mkfifo", [pipe]);
  const started = Date.now();
  await expect(openFileWithTimeout(pipe, "Opening")).rejects.toMatchObject({ code: "ENOTREG" });
  await expect(openAndClose(pipe)).rejects.toMatchObject({ code: "ENOTREG" });
  await expect(readFileHead(pipe, 16, 5_000)).rejects.toMatchObject({ code: "ENOTREG" });
  await expect(assertReadableRegularFile(pipe, "Source")).rejects.toThrow("not a regular file");
  expect(Date.now() - started).toBeLessThan(2_000);
});

it("keeps names that start with dots apart from paths that lead out", () => {
  expect(isPathInside("/media", "/media/..and more/a.mkv")).toBe(true);
  expect(isPathInside("/media", "/media/../other")).toBe(false);
  expect(isPathInside("/media", "/")).toBe(false);
  expect(safeRelativePath("/media", "/media/..and more/a.mkv")).toBe("..and more/a.mkv");
  expect(sectionNameSchema.safeParse(".srtl-purged").success).toBe(false);
  expect(sectionNameSchema.safeParse("movies").success).toBe(true);
});

it("gives media tools neither the server's secrets nor the network", async () => {
  vi.stubEnv("SRTL_SECRET_KEY", "secret");
  expect(Object.keys(childEnvironment()).sort()).toEqual(["LC_ALL", "PATH"]);
  expect(localInputArgs).toEqual(["-protocol_whitelist", "file,pipe"]);
  vi.unstubAllEnvs();
});
