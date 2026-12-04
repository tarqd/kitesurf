#!/usr/bin/env node
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Serves the browser-port harness from two origins: the host on PORT and the page sandbox on
// PORT+1, so tests can check cross-origin isolation. Every response is cross-origin isolated
// (COOP/COEP) so SharedArrayBuffer and Atomics.wait are available to the harness.

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.KS_BROWSER_PORT || 4173);
// Mount points: URL prefix → directory. Earlier entries win.
const MOUNTS = [
  ["/dist/", join(ROOT, "dist")],
  ["/fonts/", resolve(ROOT, "../engine/public/fonts")],
  ["/", join(ROOT, "harness")],
];
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function resolvePath(urlPath) {
  for (const [prefix, dir] of MOUNTS) {
    if (!urlPath.startsWith(prefix)) continue;
    const rel = normalize(decodeURIComponent(urlPath.slice(prefix.length))).replace(/^(\.\.[/\\])+/, "");
    const file = join(dir, rel);
    if (!file.startsWith(dir)) return null;
    return file;
  }
  return null;
}

function isolationHeaders(origin) {
  return {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "X-Ks-Origin": origin,
  };
}

function start(port, origin) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/__health") {
      res.writeHead(200, isolationHeaders(origin)).end("ok");
      return;
    }
    let file = resolvePath(url.pathname);
    try {
      if (file && (await stat(file)).isDirectory()) file = join(file, "index.html");
      if (!file) throw new Error("not found");
      const body = await readFile(file);
      res.writeHead(200, {
        ...isolationHeaders(origin),
        "Content-Type": MIME[extname(file)] || "application/octet-stream",
      });
      res.end(body);
    } catch {
      res.writeHead(404, isolationHeaders(origin)).end(`not found: ${url.pathname}`);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[browser-harness] ${origin} http://127.0.0.1:${port}/`);
  });
  return server;
}

start(PORT, "host");
start(PORT + 1, "sandbox");
