import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, type AppContext } from "../src/server/app";
import * as schema from "../src/server/db/schema";
import { JobWorker, type JobWorkerOptions } from "../src/server/jobs/jobRunner";
import type { CopyCommandRunner } from "../src/server/lib/copier";
import { markOnboardingCompleteForExistingInstall } from "../src/server/lib/onboarding";
import { persistSectionSettings } from "../src/server/lib/sectionSettings";
import type { PathsSettings, ScanOptions } from "../src/shared/types";
import { createTestDatabase } from "./testDb";

export const exists = (candidate: string): Promise<boolean> => fs.lstat(candidate).then(() => true, () => false);

/** Copies and compares for real, and passes media validation. */
export const plainCopyRunner: CopyCommandRunner = {
  copyFile: (sourcePath, tempPath) => fs.copyFile(sourcePath, tempPath),
  async runCmp(sourcePath, targetPath) {
    const [source, target] = await Promise.all([fs.readFile(sourcePath), fs.readFile(targetPath)]);
    return { status: source.equals(target) ? "pass" : "fail", output: "" };
  },
  runFfmpeg: async () => ({ status: "pass", output: "" })
};

/** What an unmounted share leaves behind: the same path, as an empty folder. */
export async function unmount(folder: string): Promise<void> {
  await fs.rename(folder, `${folder}.real`);
  await fs.mkdir(folder);
}

export async function remount(folder: string): Promise<void> {
  await fs.rename(folder, `${folder}.under-${Date.now()}`);
  await fs.rename(`${folder}.real`, folder);
}

export interface LibraryHarness {
  app: AppContext;
  root: string;
  paths: PathsSettings;
  /** Writes a file last changed three days ago, so the 24-hour rule does not protect it. */
  put(filePath: string, content?: string): Promise<string>;
  link(section: string, relativePath: string, target: string): Promise<string>;
  /** Runs every queued job. */
  run(options?: Partial<JobWorkerOptions>): Promise<void>;
  /** Runs a scan job of symlinks and both storage roots, unless told otherwise. */
  scan(options?: Partial<ScanOptions>): Promise<{ jobId: number; status: string | undefined; message: string }>;
  job(jobId: number): Promise<{ status: string | undefined; progress: Record<string, unknown>; events: string }>;
  files(): Promise<Array<typeof schema.storageFiles.$inferSelect>>;
  fileAt(filePath: string): Promise<typeof schema.storageFiles.$inferSelect>;
  links(): Promise<Array<typeof schema.mediaLinks.$inferSelect>>;
  close(): Promise<void>;
}

/** An app with a real library, storage folders and scans, for tests about what jobs do to files. Sections: movies and shows. */
export async function createLibraryHarness(): Promise<LibraryHarness> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "srtl-library-")));
  const paths: PathsSettings = { symlinkDir: path.join(root, "links"), localDir: path.join(root, "local"), remoteDir: path.join(root, "remote") };
  for (const folder of ["links/movies", "links/shows", "local/movies", "local/shows", "remote"]) await fs.mkdir(path.join(root, folder), { recursive: true });
  const testDatabase = await createTestDatabase();
  const app = await createApp({ rootDir: root, dataDir: path.join(root, "data"), databaseUrl: testDatabase.databaseUrl, autoMigrate: true, anonymousRequestsPerMinute: 100_000, paths });
  app.app.log.level = "silent";
  await markOnboardingCompleteForExistingInstall(app.database.db);
  await persistSectionSettings(app.database.db, { sections: ["movies", "shows"], sectionTypes: { movies: "movies", shows: "shows" } });
  const old = new Date(Date.now() - 3 * 86_400_000);
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const harness: LibraryHarness = {
    app,
    root,
    paths,
    async put(filePath, content = "x".repeat(3000)) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
      await fs.utimes(filePath, old, old);
      return filePath;
    },
    async link(section, relativePath, target) {
      const linkPath = path.join(paths.symlinkDir, section, relativePath);
      await fs.mkdir(path.dirname(linkPath), { recursive: true });
      await fs.symlink(target, linkPath);
      return linkPath;
    },
    async run(options = {}) {
      const worker = new JobWorker(app.database.db, {
        workerId: "library-harness",
        pollIntervalMs: 1,
        logger: quiet,
        copyRunner: plainCopyRunner,
        purgeRecheckWait: async () => undefined,
        purgeSettleWait: async () => undefined,
        ...options
      });
      while (await worker.runOnce()) { /* run everything queued */ }
    },
    async scan(options = {}) {
      const jobId = await app.jobs.startScan({ scanSymlinks: true, scanLocal: true, scanRemote: true, ...options });
      await harness.run();
      const job = await harness.job(jobId);
      return { jobId, status: job.status, message: String(job.progress.message ?? "") };
    },
    async job(jobId) {
      const job = await app.jobs.getJob(jobId);
      return { status: job?.status, progress: (job?.progress ?? {}) as Record<string, unknown>, events: JSON.stringify(await app.jobs.listEvents(jobId)) };
    },
    files: () => app.database.db.select().from(schema.storageFiles),
    async fileAt(filePath) {
      const row = (await harness.files()).find((file) => file.filePath === filePath);
      if (!row) throw new Error("The scan did not record this file");
      return row;
    },
    links: () => app.database.db.select().from(schema.mediaLinks),
    async close() {
      await app.app.close();
      await testDatabase.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  };
  return harness;
}
