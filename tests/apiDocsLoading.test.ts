import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import { createTestDatabase, type TestDatabaseHandle } from "./testDb";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("@fastify/swagger", async (original) => { loaded.push("swagger"); return original(); });
vi.mock("@fastify/swagger-ui", async (original) => { loaded.push("swagger-ui"); return original(); });

describe("API docs packages", () => {
  let root = "";
  let database: TestDatabaseHandle;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "srtl-docs-"));
    database = await createTestDatabase();
  });

  afterEach(async () => {
    await database.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("are loaded only when API docs are on", async () => {
    const without = await createApp({ rootDir: root, databaseUrl: database.databaseUrl });
    await without.app.close();
    expect(loaded).toEqual([]);
    const withDocs = await createApp({ rootDir: root, databaseUrl: database.databaseUrl, apiDocsEnabled: true });
    await withDocs.app.close();
    expect(loaded.sort()).toEqual(["swagger", "swagger-ui"]);
  });
});
