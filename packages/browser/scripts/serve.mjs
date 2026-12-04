#!/usr/bin/env node
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Serves the browser-port harness from two origins: the host on PORT and the page sandbox on
// PORT+1, so tests can check cross-origin isolation. Every response is cross-origin isolated
// (COOP/COEP) so SharedArrayBuffer and Atomics.wait are available to the harness.

// Both serve the fetch proxy at /__ks_proxy: own origin only, no private targets unless
// KS_PROXY_ALLOW_PRIVATE=1. PORT+2 is a fixtures origin with no CORS headers. KS_BROWSER_PORT=0
// picks free ports; a `[browser-harness] ready {...}` line then reports all three as JSON.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { handleProxyRequest } from "../src/proxy/handler.ts";
import { PROXY_PATH } from "../src/proxy/envelope.ts";
import { createGuardedFetch } from "./guarded-fetch.mjs";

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

// The isolate host document (harness/isolate-host.html) confines the page code it runs: 'none' for
// everything but blob: scripts and workers, wasm compilation and its own bootstrap bundle, which
// is allowed by SRI hash rather than 'self' so page code cannot import other sandbox-origin
// files. connect-src falls back to 'none': no fetch, XHR, WebSocket or EventSource.
const ISOLATE_HOST_PATH = "/isolate-host.html";
const ISOLATE_HOST_BUNDLE = "/dist/isolate-host.js";
async function isolateHostDocument(html) {
  const bundle = await readFile(resolvePath(ISOLATE_HOST_BUNDLE));
  const hash = `sha256-${createHash("sha256").update(bundle).digest("base64")}`;
  return {
    body: html.toString().replace("@INTEGRITY@", hash),
    csp: `default-src 'none'; script-src blob: '${hash}' 'wasm-unsafe-eval'; worker-src blob:`,
  };
}

// Every request any of the three servers saw, newest last, for tests that must show a URL was
// never fetched. GET /__ks_requests returns it as JSON.
const requestLog = [];
const logRequest = (label, req) => {
  requestLog.push({ server: label, method: req.method, url: req.url });
  if (requestLog.length > 10_000) requestLog.shift();
};

const guardedFetch = createGuardedFetch({ allowPrivate: ALLOW_PRIVATE });

// Runs the proxy handler on a Node request and streams its response, ending the upstream fetch
// when the client goes away.
async function serveProxy(req, res) {
  // The proxy answers only a page on its own origin, under a host name that is its own; a
  // DNS-rebound name or a foreign Host header is refused before the handler sees it.
  const port = req.socket.localPort;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(String(req.headers.host))) {
    res.writeHead(403).end("bad host");
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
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
    allowOrigin: hosts.map((host) => `http://${host}`),
    // With private targets allowed, a test may point the proxy at its own origin on purpose.
    ...(ALLOW_PRIVATE ? {} : { selfHost: req.headers.host }),
    // The connection itself validates the address it dials; no separate resolve step.
    fetch: guardedFetch,
  });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body), res).catch(() => {});
}

// Resolves with the bound port once `server` listens; port 0 picks a free one.
function listening(server, port, label) {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const bound = server.address().port;
      console.log(`[browser-harness] ${label}http://127.0.0.1:${bound}/`);
      resolvePort(bound);
    });
  });
}

function start(port, origin) {
  const server = createServer({ maxHeaderSize: 256 * 1024 }, async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/__ks_requests") {
      res.writeHead(200, { ...isolationHeaders(origin), "Content-Type": MIME[".json"] });
      res.end(JSON.stringify(requestLog));
      return;
    }
    logRequest(origin, req);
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
        await serveProxy(req, res);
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
      let body = await readFile(file);
      let csp;
      if (url.pathname === ISOLATE_HOST_PATH) ({ body, csp } = await isolateHostDocument(body));
      res.writeHead(200, {
        ...isolationHeaders(origin),
        ...(csp ? { "Content-Security-Policy": csp } : {}),
        "Content-Type": MIME[extname(file)] || "application/octet-stream",
      });
      res.end(body);
    } catch {
      res.writeHead(404, isolationHeaders(origin)).end(`not found: ${url.pathname}`);
    }
  });
  return listening(server, port, `${origin} `);
}

const FIXTURES = join(ROOT, "test-fixtures");
const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// A cross-origin site with no CORS headers. /cookie-redirect sets two cookies and redirects to
// /echo.html, which prints the Cookie and User-Agent headers it received.
function startFixtures(port) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    logRequest("fixtures", req);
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
    if (url.pathname === "/echo-body") {
      // Reports the method, content type and body it received, for tests of request bodies.
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      res.writeHead(200, { ...base, "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          method: req.method,
          contentType: req.headers["content-type"] ?? null,
          body: body.toString("latin1"),
          length: body.length,
        }),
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
  return listening(server, port, "fixtures ");
}

const [host, sandbox, fixtures] = await Promise.all([
  start(PORT, "host"),
  start(PORT && PORT + 1, "sandbox"),
  startFixtures(PORT && PORT + 2),
]);
console.log(`[browser-harness] ready ${JSON.stringify({ host, sandbox, fixtures })}`);
