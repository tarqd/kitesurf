// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The Node proxy's upstream transport. Node's `fetch` cannot hook name resolution without
// `undici`, so this uses `http.request` with a `lookup` that refuses any non-global-unicast
// answer: the check and the connection share one address, closing the DNS-rebinding gap. It
// must also undo gzip, deflate and br itself, and drop the encoding and length as fetch does.

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { lookup } from "node:dns";
import { Readable } from "node:stream";
import { pipeline } from "node:stream";
import zlib from "node:zlib";
import { addressRefusal } from "../src/proxy/ssrf.ts";

const NULL_BODY = new Set([204, 205, 304]);

/**
 * A `dns.lookup` that fails when any address of the name is not global unicast.
 * @returns {void}
 */
export function guardedLookup(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    for (const { address } of addresses) {
      if (addressRefusal(address) !== null) {
        return callback(new Error(`private-network: ${hostname} resolves to ${address}`));
      }
    }
    if (options.all) return callback(null, addresses);
    const [first] = addresses;
    return callback(null, first.address, first.family);
  });
}

// Opt-in upstream proxy, used only when HTTPS_PROXY / HTTP_PROXY is set (and NO_PROXY does not
// match). Targets that are IP literals in a non-global range never go through it: a proxy cannot
// reach them. TLS to the origin is verified against Node's trust store, which includes
// NODE_EXTRA_CA_CERTS, so a TLS-terminating proxy's CA is trusted when that is set.
function upstreamProxyFor(url, env = process.env) {
  const value =
    url.protocol === "https:"
      ? (env.HTTPS_PROXY ?? env.https_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy);
  if (!value) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host) && addressRefusal(host) !== null) return null;
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase());
  for (const entry of noProxy) {
    if (!entry) continue;
    if (entry === "*" || entry === host) return null;
    const suffix = entry.replace(/^\*?\./, "");
    if (entry !== suffix || entry.startsWith(".")) {
      if (host === suffix || host.endsWith(`.${suffix}`)) return null;
    }
  }
  return new URL(value);
}

// Resolves the target name and refuses a non-global answer. Behind an upstream proxy the
// connected address is the proxy's, so this is the only point the target's address is checked,
// and it runs before the CONNECT; the proxy resolves the name again itself.
function checkTarget(hostname) {
  return new Promise((resolve, reject) => {
    guardedLookup(hostname.replace(/^\[|\]$/g, ""), {}, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function proxyAuth(proxy) {
  if (!proxy.username) return {};
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { "proxy-authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

// A raw tunnel to host:port through an HTTP proxy.
function connectTunnel(proxy, url, signal) {
  return new Promise((resolve, reject) => {
    const port = url.port || "443";
    const request = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: "CONNECT",
      path: `${url.hostname}:${port}`,
      headers: { host: `${url.hostname}:${port}`, ...proxyAuth(proxy) },
      ...(signal ? { signal } : {}),
    });
    request.on("error", reject);
    request.on("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`upstream proxy refused CONNECT ${url.host}: ${response.statusCode}`));
      } else {
        // A reset after the response is not the caller's error; the TLS layer reports its own.
        socket.on("error", () => {});
        resolve(socket);
      }
    });
    request.end();
  });
}

function decoderFor(encoding) {
  switch ((encoding ?? "").trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

/**
 * A `fetch` for the handler's `fetch` option; `allowPrivate` skips the address check.
 * @returns {(input: string, init?: RequestInit) => Promise<Response>}
 */
export function createGuardedFetch({ allowPrivate = false } = {}) {
  return async function guardedFetch(input, init = {}) {
    const url = new URL(input);
    const proxy = upstreamProxyFor(url);
    // Set for the tunnelled paths; undefined means connect directly with the guarded lookup.
    let tunnel;
    if (proxy) {
      if (!allowPrivate) await checkTarget(url.hostname);
      if (url.protocol === "https:") tunnel = await connectTunnel(proxy, url, init.signal);
    }
    return await new Promise((resolve, reject) => {
      const headers = Object.fromEntries(new Headers(init.headers));
      if (!headers["accept-encoding"]) headers["accept-encoding"] = "gzip, deflate, br";
      const body = init.body == null ? null : Buffer.from(init.body);
      if (body && !headers["content-length"]) headers["content-length"] = String(body.length);
      const options = {
        method: init.method,
        headers,
        ...(init.signal ? { signal: init.signal } : {}),
      };
      let request;
      if (tunnel) {
        request = https.request(url, {
          ...options,
          agent: false,
          createConnection: () => tls.connect({ socket: tunnel, servername: url.hostname }),
        });
      } else if (proxy) {
        // Plain HTTP through a proxy: the request line carries the absolute URI.
        request = http.request({
          ...options,
          host: proxy.hostname,
          port: proxy.port || 80,
          path: url.href,
          headers: { ...headers, host: url.host, ...proxyAuth(proxy) },
        });
      } else {
        request = (url.protocol === "https:" ? https : http).request(url, {
          ...options,
          ...(allowPrivate ? {} : { lookup: guardedLookup }),
        });
      }
      request.on("error", reject);
      // A fetch cannot complete an upgrade, so one is refused rather than left half open.
      request.on("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new TypeError("upgrade responses are not proxied"));
      });
      request.on("response", (response) => {
        const out = new Headers();
        const decoder = decoderFor(response.headers["content-encoding"]);
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          const name = response.rawHeaders[i].toLowerCase();
          if (decoder && (name === "content-encoding" || name === "content-length")) continue;
          out.append(name, response.rawHeaders[i + 1]);
        }
        const status = response.statusCode ?? 502;
        let stream = response;
        if (NULL_BODY.has(status) || init.method === "HEAD") {
          response.resume();
          stream = null;
        } else if (decoder) {
          stream = pipeline(response, decoder, () => {});
        }
        resolve(
          new Response(stream ? Readable.toWeb(stream) : null, {
            status,
            statusText: response.statusMessage ?? "",
            headers: out,
          }),
        );
      });
      request.end(body);
    });
  };
}
