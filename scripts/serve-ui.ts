/**
 * Shared static UI serving for daemon servers (pidash, pidiff).
 * Handles file serving, SPA fallback, and auto-build when dist/ is missing.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import type { ServerResponse } from "node:http";
import { createLogger } from "../extensions/shared/logger.ts";

const serveLog = createLogger("serve-ui");

/**
 * Build a daemon UI bundle (`npm install --production=false && npm run build`)
 * when its package.json exists. Shared by serveUi and daemon-manager ensureUiBuilt.
 */
export function buildUiDist(
  uiSrcDir: string,
  name: string,
  log: (msg: string) => void,
  execFn: typeof execSync = execSync,
): boolean {
  if (!fs.existsSync(path.join(uiSrcDir, "package.json"))) return false;
  log(`dist/ missing, building ${name}...`);
  serveLog.info("building UI dist", { name, uiSrcDir });
  try {
    execFn("npm install --production=false && npm run build", {
      cwd: uiSrcDir,
      stdio: "ignore",
      timeout: 60000,
    });
    log(`${name} build complete`);
    serveLog.info("UI build complete", { name });
    return true;
  } catch (buildErr: any) {
    log(`${name} build failed: ${buildErr.message}`);
    serveLog.warn("UI build failed", { name, err: buildErr?.message });
    return false;
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript",
  ".css": "text/css", ".json": "application/json",
  ".woff2": "font/woff2", ".woff": "font/woff",
  ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveFavicon(pathname: string, res: ServerResponse, opts: ServeUiOptions): boolean {
  if (pathname !== "/favicon.ico" && pathname !== "/favicon.svg") return false;
  const candidates: Array<{ file: string; contentType: string }> =
    pathname === "/favicon.ico"
      ? [
          { file: path.join(opts.uiDir, "favicon.ico"), contentType: "image/x-icon" },
          { file: path.join(opts.uiDir, "favicon.svg"), contentType: "image/svg+xml" },
          { file: path.join(opts.uiDir, "..", "public", "favicon.svg"), contentType: "image/svg+xml" },
        ]
      : [
          { file: path.join(opts.uiDir, "favicon.svg"), contentType: "image/svg+xml" },
          { file: path.join(opts.uiDir, "..", "public", "favicon.svg"), contentType: "image/svg+xml" },
        ];
  for (const { file, contentType } of candidates) {
    try {
      const data = fs.readFileSync(file);
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=3600" });
      res.end(data);
      return true;
    } catch {
      // Try next candidate
    }
  }
  serveLog.debug("no favicon asset found, returning 204", { name: opts.name, pathname, uiDir: opts.uiDir });
  res.writeHead(204);
  res.end();
  return true;
}

export interface ServeUiOptions {
  /** Absolute path to the dist/ directory */
  uiDir: string;
  /** Name for logging (e.g., "pidash-ui", "pidiff-ui") */
  name: string;
  /** Logger function */
  log: (msg: string) => void;
}

/**
 * Serve a static file from the UI dist directory.
 * Handles SPA fallback (serves index.html for unknown routes) and
 * auto-builds the UI if dist/ is missing.
 */
export function serveUi(
  pathname: string,
  res: ServerResponse,
  opts: ServeUiOptions,
): void {
  const filePath = pathname === "/" ? "/index.html" : pathname;
  const absPath = path.resolve(path.join(opts.uiDir, filePath));

  // Security: prevent directory traversal
  if (!absPath.startsWith(path.resolve(opts.uiDir))) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  // Handle favicon requests cleanly without 404 or SPA HTML fallback.
  if (serveFavicon(pathname, res, opts)) return;

  try {
    const data = fs.readFileSync(absPath);
    const ext = path.extname(absPath).toLowerCase();
    const headers: Record<string, string> = {
      "Content-Type": MIME[ext] || "application/octet-stream",
    };
    // No cache for HTML, long cache for hashed assets
    if (ext === ".html") {
      headers["Cache-Control"] = "no-cache, no-store, must-revalidate";
    } else if (filePath.includes("/assets/")) {
      headers["Cache-Control"] = "public, max-age=31536000, immutable";
    }
    res.writeHead(200, headers);
    res.end(data);
  } catch (err: any) {
    // SPA fallback — only for missing files; log other errors
    if (err?.code && err.code !== "ENOENT") {
      opts.log(`static file error: ${absPath} (${err.code})`);
    }
    try {
      const html = fs.readFileSync(path.join(opts.uiDir, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
    } catch (err: any) {
      // dist/ missing or unreadable — try to build it
      if (err?.code && err.code !== "ENOENT") {
        opts.log(`index.html unreadable: ${err.code}, attempting build`);
      }
      const uiSrcDir = path.join(opts.uiDir, "..");
      if (buildUiDist(uiSrcDir, opts.name, opts.log)) {
        try {
          const html = fs.readFileSync(path.join(opts.uiDir, "index.html"));
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(html);
          return;
        } catch (readErr: any) {
          opts.log(`${opts.name} build succeeded but index.html unreadable: ${readErr.message}`);
        }
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<h1>${opts.name.replace("-ui", "")}</h1><p>UI build failed. Run <code>/${opts.name.replace("-ui", "")} restart</code> from the pi TUI, then refresh this page.</p>`);
    }
  }
}
