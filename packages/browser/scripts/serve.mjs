#!/usr/bin/env node
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Serves the browser-port harness from two origins: the host on PORT and the page sandbox on
// PORT+1, so tests can check cross-origin isolation. Every response is cross-origin isolated
// (COOP/COEP) so SharedArrayBuffer and Atomics.wait are available to the harness.

// Both serve the fetch proxy at /__ks_proxy, which refuses loopback and private targets unless
// KS_PROXY_ALLOW_PRIVATE=1. PORT+2 is a fixtures origin with no CORS headers, so a page on it
// can only be read through the proxy.

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { lookup } from "node:dns/promises";
import { fileURLToPath } from "node:url";
import { handleProxyRequest } from "../src/proxy/handler.ts";
import { PROXY_PATH } from "../src/proxy/envelope.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.KS_BROWSER_PORT || 4173);
const ALLOW_PRIVATE = process.env.KS_PROXY_ALLOW_PRIVATE === "1";
// Mount points: URL prefix → directory. Earlier entries win.
const MOUNTS = [
  [
    "/dist/",
    process.env.KS_BROWSER_DIST ? resolve(process.env.KS_BROWSER_DIST) : join(ROOT, "dist"),
  ],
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
    const rel = normalize(decodeURIComponent(urlPath.slice(prefix.length))).replace(
      /^(\.\.[/\\])+/,
      "",
    );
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

// Runs the proxy handler on a Node request and streams its response, ending the upstream fetch
// when the client goes away.
async function serveProxy(req, res, url) {
  const gone = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) gone.abort(new Error("client closed"));
  });
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const request = new Request(url, {
    method: req.method,
    headers: Object.entries(req.headers).flatMap(([k, v]) =>
      v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v]],
    ),
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: "half",
    signal: gone.signal,
  });
  const response = await handleProxyRequest(request, {
    allowPrivate: ALLOW_PRIVATE,
    resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body), res).catch(() => {});
}

function start(port, origin) {
  const server = createServer({ maxHeaderSize: 256 * 1024 }, async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/__health") {
      res.writeHead(200, isolationHeaders(origin)).end("ok");
      return;
    }
    if (url.pathname === "/__echo-cookie") {
      res.writeHead(200, { ...isolationHeaders(origin), "Content-Type": MIME[".html"] });
      res.end(
        `<body>cookie=[${String(req.headers.cookie ?? "(none)").replace(/[<&]/g, "?")}]</body>`,
      );
      return;
    }
    if (url.pathname === PROXY_PATH) {
      try {
        await serveProxy(req, res, url);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      }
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

const FIXTURES = join(ROOT, "test-fixtures");
const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// A cross-origin site with no CORS headers. /cookie-redirect sets two cookies and redirects to
// /echo.html, which prints the Cookie and User-Agent headers it received.
function startFixtures(port) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const base = { "Cache-Control": "no-store" };
    if (url.pathname === "/cookie-redirect") {
      res.writeHead(302, {
        ...base,
        Location: "/echo.html",
        "Set-Cookie": ["ks_session=abc123; Path=/", "ks_second=two; Path=/"],
      });
      res.end();
      return;
    }
    if (url.pathname === "/echo.html") {
      const echo = (name) => escapeHtml(String(req.headers[name] ?? "(none)"));
      res.writeHead(200, { ...base, "Content-Type": MIME[".html"] });
      res.end(
        `<!doctype html><title>echo</title><body>cookie=[${echo("cookie")}] ua=[${echo("user-agent")}]</body>`,
      );
      return;
    }
    const file = join(
      FIXTURES,
      normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ""),
    );
    try {
      if (!file.startsWith(FIXTURES) || !(await stat(file)).isFile()) throw new Error("not found");
      const body = await readFile(file);
      res.writeHead(200, {
        ...base,
        "Content-Type": MIME[extname(file)] || "application/octet-stream",
      });
      res.end(body);
    } catch {
      res.writeHead(404, base).end(`not found: ${url.pathname}`);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[browser-harness] fixtures http://127.0.0.1:${port}/`);
  });
}

start(PORT, "host");
start(PORT + 1, "sandbox");
startFixtures(PORT + 2);
