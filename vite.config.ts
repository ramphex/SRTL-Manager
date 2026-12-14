import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The public join page is its own small entry, so it never loads the admin app. In development, /join/<code> serves it
// the way the server does in production.
function joinPageInDev(): Plugin {
  return {
    name: "srtl-join-page",
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url && /^\/join\/[^/?#]+\/?(?:[?#].*)?$/.test(request.url)) request.url = "/join.html";
        next();
      });
    }
  };
}

export default defineConfig(({ command }) => {
  const devMode = command === "serve";
  const webPort = Number(process.env.SRTL_WEB_PORT ?? (devMode ? 5178 : 5179));
  const apiTarget = process.env.SRTL_API_TARGET ?? `http://127.0.0.1:${devMode ? 3009 : 3010}`;
  const apiOrigin = new URL(apiTarget).origin;

  return {
    plugins: [react(), joinPageInDev()],
    root: ".",
    server: {
      port: webPort,
      proxy: {
        "/api": {
          target: apiTarget,
          changeOrigin: true,
          configure(proxy) {
            proxy.on("proxyReq", (proxyRequest) => {
              if (proxyRequest.hasHeader("origin")) proxyRequest.setHeader("origin", apiOrigin);
            });
          }
        },
        "/documentation": apiTarget
      }
    },
    preview: {
      port: webPort
    },
    build: {
      outDir: "dist/client",
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL("index.html", import.meta.url)),
          join: fileURLToPath(new URL("join.html", import.meta.url))
        }
      }
    }
  };
});
