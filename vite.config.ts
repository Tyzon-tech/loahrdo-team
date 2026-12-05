import type { IncomingMessage, ServerResponse } from "node:http";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, type Plugin } from "vite";

function isolatedLeaveWriteBackStartup(): Plugin {
  return {
    name: "isolated-leave-writeback-startup",
    apply: "serve",
    configureServer(server) {
      if (
        !process.env["LOA_PHASE6_ACCEPTANCE_ROOT"] ||
        (process.env["NODE_ENV"] !== "test" &&
          process.env["LOA_PHASE6_ISOLATED_ACCEPTANCE"] !== "true")
      )
        return;
      server.httpServer?.once("listening", () => {
        void server
          .ssrLoadModule("/src/server/attendance-leave-writeback.ts")
          .then((module) => module["ensureIsolatedLeaveWriteBackWorker"]())
          .catch((error) => console.error("[isolated-leave-writeback] startup failed", error));
      });
    },
  };
}

function webDavOptionsDevMiddleware(): Plugin {
  return {
    name: "attendance-webdav-options",
    apply: "serve",
    configureServer(server) {
      server.middlewares.stack.unshift({
        route: "",
        handle(req: IncomingMessage, res: ServerResponse, next: () => void) {
          if (
            req.method === "OPTIONS" &&
            (req.url === "/api/attendance/webdav" || req.url?.startsWith("/api/attendance/webdav/"))
          ) {
            res.statusCode = 200;
            res.setHeader("DAV", "1, 2");
            res.setHeader("MS-Author-Via", "DAV");
            res.setHeader("Allow", "OPTIONS, GET, HEAD, PUT, PROPFIND, LOCK, UNLOCK");
            res.setHeader("Public", "OPTIONS, GET, HEAD, PUT, PROPFIND, LOCK, UNLOCK");
            res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
            res.setHeader("Content-Length", "0");
            res.end();
            return;
          }
          next();
        },
      });
    },
  };
}

export default defineConfig({
  plugins: [
    webDavOptionsDevMiddleware(),
    isolatedLeaveWriteBackStartup(),
    tanstackStart({
      // Use the SSR error wrapper instead of TanStack Start's default server entry.
      server: { entry: "server" },
    }),
    viteReact(),
    tailwindcss(),
  ],
  resolve: { tsconfigPaths: true },
  server: {
    port: 8080,
    strictPort: true,
    allowedHosts: ["localhost", "127.0.0.1", ".trycloudflare.com"],
    watch: {
      // Ignore generated Nitro/Vite output to avoid Windows file-watcher lock errors
      // when files inside .output/public are opened or rebuilt.
      ignored: ["**/.output/**", "**/.nitro/**"],
    },
  },
});
