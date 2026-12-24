import fs from "node:fs/promises";
import path from "node:path";
import { createServer, isFileLoadingAllowed, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

describe("files the development server hands out", () => {
  let server: ViteDevServer;
  let origin: string;

  beforeAll(async () => {
    server = await createServer({
      root,
      configFile: path.join(root, "vite.config.ts"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true }
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("The development server has no port.");
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server?.close();
  });

  const allowed = (file: string) => isFileLoadingAllowed(server.environments.client.config, path.join(root, file).split(path.sep).join("/"));

  it("refuses private files wherever they are", () => {
    for (const file of [
      ".env",
      ".env.backup.1",
      "data/setup-token",
      "data/secret.key",
      "data/backups/srtl-manager-backups/one.dump",
      "data/backups/srtl-manager-backups/one.manifest.json",
      "backups/srtl-manager-backups/one.dump",
      "backups/srtl-manager-backups/one.dump.sha256",
      "srtl-manager-backup.sql",
      "my-data/setup-token",
      "public/one.dump",
      "src/client/.env.local",
      "src/server/config.ts",
      "docker-compose.yml"
    ]) expect(allowed(file), file).toBe(false);
  });

  it("allows what the pages load", () => {
    for (const file of ["index.html", "join.html", "public/base.css", "src/client/main.tsx", "src/shared/types.ts", "node_modules/react/index.js"]) {
      expect(allowed(file), file).toBe(true);
    }
  });

  it("answers requests by the same rule", async () => {
    const compose = await fs.readFile(path.join(root, "docker-compose.yml"), "utf8");
    const marker = "SRTL_POSTGRES_PASSWORD";
    expect(compose).toContain(marker);
    const target = "docker-compose.yml";
    for (const url of [`/${target}`, `/${target}?raw`, `/${target}?url`, `/${target}?import&raw`, `/${target}?inline`, `/@fs${root}/${target}`, `/@fs${root}/${target}?raw`, `/src/client/../../${target}`, `/src/client/%2e%2e/%2e%2e/${target}`]) {
      const response = await fetch(new URL(encodeURI(url).replaceAll("%25", "%"), origin));
      expect(await response.text(), url).not.toContain(marker);
    }
    for (const url of ["/", "/join/some-code", "/src/client/main.tsx", "/src/shared/types.ts", "/base.css", "/@vite/client"]) {
      expect((await fetch(new URL(url, origin))).status, url).toBe(200);
    }
  });
});
