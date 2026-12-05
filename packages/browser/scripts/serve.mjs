#!/usr/bin/env node
// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Serves the browser-port harness from two sites: the host on http://127.0.0.1:PORT and the
// isolate host on http://localhost:PORT+1 (another process, another storage partition).
// Deployment needs a separate registrable domain; KS_ISOLATE_ORIGIN names it for harness pages.
// Every response is cross-origin isolated (COOP/COEP), as a credentialless frame requires.

// Both serve the fetch proxy at /__ks_proxy: own origin only, no private targets unless
// KS_PROXY_ALLOW_PRIVATE=1. PORT+2 is a fixtures origin with no CORS headers. KS_BROWSER_PORT=0
// picks free ports; a `[browser-harness] ready {...}` line then reports all three as JSON.
// KS_ISOLATE_EVAL=0 turns eval off (no 'unsafe-eval' in the isolate host's CSP, see
// isolateHostDocument); any other value keeps it on.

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
// By default page eval runs on V8 in the frame's workers. KS_ISOLATE_EVAL=0 withholds
// 'unsafe-eval', so V8 codegen throws and the engine runs eval on boa, a slower interpreter.
const ISOLATE_EVAL = process.env.KS_ISOLATE_EVAL !== "0";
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

// What every isolate-origin response carries unless it is the isolate host document itself: if
// that origin ever serves something else into a frame, the document is inert.
const INERT_CSP = "default-src 'none'";

function isolationHeaders(origin) {
  return {
    ...(origin === "sandbox" ? { "Content-Security-Policy": INERT_CSP } : {}),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "X-Ks-Origin": origin,
  };
}

// The isolate host document confines its page code: 'none' for all but blob: scripts and workers,
// wasm, and its own bundle. connect-src falls back to 'none': no fetch, XHR, WebSocket or
// EventSource. The bundle is inlined and allowed by the hash of those exact bytes, so the hash
// cannot drift from the code a request serves and page code cannot import other origin files.
const ISOLATE_HOST_FILE = resolvePath("/isolate-host.html");
const ISOLATE_HOST_BUNDLE = resolvePath("/dist/isolate-host.js");
async function isolateHostDocument(html) {
  const bundle = (await readFile(ISOLATE_HOST_BUNDLE, "utf8"))
    // The HTML parser normalises newlines before the hash sees the text.
    .replace(/\r\n?/g, "\n")
    .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
    // Nothing in an inline script may end it or open an HTML comment; \x3C is valid in a
    // string, template and regular expression alike.
    .replace(/<(\/script|!--)/gi, "\\x3C$1");
  const hash = `sha256-${createHash("sha256").update(bundle).digest("base64")}`;
  // This CSP is the isolate frame's security boundary (no network, scripts only from blob: and
  // this hash), so any real host of the frame must send it unchanged, hash included.
  return {
    body: html
      .toString()
      .replace(/<!-- @BUNDLE@.*?-->/, () => `<script type="module">${bundle}</script>`),
    csp: `default-src 'none'; script-src blob: '${hash}' ${ISOLATE_EVAL ? "'unsafe-eval' " : ""}'wasm-unsafe-eval'; worker-src blob:`,
  };
}

// The origin harness pages embed the isolate host from: KS_ISOLATE_ORIGIN, else the other loopback
// name than the one the page was reached by (127.0.0.1 and localhost are different sites).
let sandboxPort = 0;
function isolateOrigin(hostHeader) {
  if (process.env.KS_ISOLATE_ORIGIN) return process.env.KS_ISOLATE_ORIGIN.replace(/\/$/, "");
  const name = new URL(`http://${hostHeader}`).hostname === "localhost" ? "127.0.0.1" : "localhost";
  return `http://${name}:${sandboxPort}`;
}

// Every request any of the three servers saw, newest last, for tests that must show a URL was
// never fetched. GET /__ks_requests returns it as JSON.
const requestLog = [];
const logRequest = (label, req) => {
  requestLog.push({ server: label, method: req.method, url: req.url });
  if (requestLog.length > 10_000) requestLog.shift();
};

// KS_PROXY_UPSTREAM_ORIGIN (e2e runner only) sends every proxied request to one local origin, the
// way the Workers e2e engine's outbound is its own fixtures worker, whatever host the page names.
// The original origin travels in x-ks-original-origin and the Host header stays the page's.
const UPSTREAM_ORIGIN = process.env.KS_PROXY_UPSTREAM_ORIGIN;
const upstreamFetch = createGuardedFetch({ allowPrivate: ALLOW_PRIVATE });
const guardedFetch = UPSTREAM_ORIGIN
  ? (input, init = {}) => {
      const target = new URL(input);
      const headers = new Headers(init.headers);
      headers.set("x-ks-original-origin", target.origin);
      headers.set("host", target.host);
      return upstreamFetch(new URL(target.pathname + target.search, UPSTREAM_ORIGIN).href, {
        ...init,
        headers,
      });
    }
  : upstreamFetch;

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

// Resolves with the bound port once `handler` listens on 127.0.0.1 (port 0 picks a free one). The
// same port is also bound on ::1, so a name that resolves to either loopback address works
// (`localhost` is the isolate host's name).
async function listening(handler, port, label) {
  const options = { maxHeaderSize: 256 * 1024 };
  const v4 = createServer(options, handler);
  const bound = await new Promise((resolvePort, reject) => {
    v4.once("error", reject);
    v4.listen(port, "127.0.0.1", () => resolvePort(v4.address().port));
  });
  const v6 = createServer(options, handler);
  await new Promise((resolveV6) => {
    v6.once("error", (error) => {
      if (error.code !== "EAFNOSUPPORT" && error.code !== "EADDRNOTAVAIL") {
        console.warn(`[browser-harness] ${label}not listening on [::1]:${bound}: ${error.code}`);
      }
      resolveV6();
    });
    v6.listen(bound, "::1", resolveV6);
  });
  console.log(`[browser-harness] ${label}http://127.0.0.1:${bound}/`);
  return bound;
}

function start(port, origin) {
  const handler = async (req, res) => {
    // Not `new URL(req.url, base)`: that reads "//isolate-host.html" as a host name.
    const url = new URL(`http://${req.headers.host}${req.url}`);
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
      // Decided by the file the path resolves to, not by the path: /%69solate-host.html and
      // //isolate-host.html name the same file.
      if (file === ISOLATE_HOST_FILE) ({ body, csp } = await isolateHostDocument(body));
      else if (extname(file) === ".html" && body.includes("@KS_ISOLATE_ORIGIN@")) {
        body = body.toString().replaceAll("@KS_ISOLATE_ORIGIN@", isolateOrigin(req.headers.host));
      }
      res.writeHead(200, {
        ...isolationHeaders(origin),
        ...(csp ? { "Content-Security-Policy": csp } : {}),
        "Content-Type": MIME[extname(file)] || "application/octet-stream",
      });
      res.end(body);
    } catch {
      res.writeHead(404, isolationHeaders(origin)).end(`not found: ${url.pathname}`);
    }
  };
  return listening(handler, port, `${origin} `);
}

const FIXTURES = join(ROOT, "test-fixtures");
const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// A cross-origin site with no CORS headers. /cookie-redirect sets two cookies and redirects to
// /echo.html, which prints the Cookie and User-Agent headers it received.
function startFixtures(port) {
  const handler = async (req, res) => {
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
  };
  return listening(handler, port, "fixtures ");
}

const [host, sandbox, fixtures] = await Promise.all([
  start(PORT, "host"),
  start(PORT && PORT + 1, "sandbox"),
  startFixtures(PORT && PORT + 2),
]);
sandboxPort = sandbox;
console.log(`[browser-harness] ready ${JSON.stringify({ host, sandbox, fixtures })}`);
