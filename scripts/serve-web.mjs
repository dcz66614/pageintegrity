#!/usr/bin/env node
/**
 * Loopback-only static server for the Web UI (P034-T011).
 *
 * Serves a directory (default: `dist-web/`) on 127.0.0.1 only — the UI
 * is a local tool and must never listen on a public interface
 * (PROJECT_BOOK §10.2: "只绑定 loopback"). No directory listing,
 * no path traversal (resolved paths must stay under the root),
 * correct MIME types for .html/.js/.css/.json/.png. Used by the
 * E2E suite (`tests/e2e/`) and for manual local runs:
 * `node scripts/serve-web.mjs [port]`.
 *
 * Usable as a library: `serveWeb(root, port)` resolves with
 * `{ server, port, url }`.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

export function serveWeb(root, port = 0) {
  const rootDir = path.resolve(root);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === "/") pathname = "/index.html";
      const resolved = path.resolve(rootDir, `.${pathname}`);
      if (!resolved.startsWith(rootDir + path.sep) && resolved !== rootDir) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden");
        return;
      }
      const bytes = await readFile(resolved);
      const ext = path.extname(resolved);
      res.writeHead(200, {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(bytes);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address !== null ? address.port : port;
      resolvePromise({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    });
  });
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const root = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist-web");
  const port = process.argv[3] === undefined ? 0 : Number(process.argv[3]);
  serveWeb(root, port).then(({ url }) => {
    console.log(`serving ${root} at ${url} (loopback only)`);
  });
}
