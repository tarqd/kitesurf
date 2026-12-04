// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The Node proxy's upstream transport. Node's `fetch` cannot hook name resolution without
// `undici`, so this uses `http.request` with a `lookup` that refuses any non-global-unicast
// answer: the check and the connection share one address, closing the DNS-rebinding gap. It
// must also undo gzip, deflate and br itself, and drop the encoding and length as fetch does.

import http from "node:http";
import https from "node:https";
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
  return function guardedFetch(input, init = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(input);
      const headers = Object.fromEntries(new Headers(init.headers));
      if (!headers["accept-encoding"]) headers["accept-encoding"] = "gzip, deflate, br";
      const body = init.body == null ? null : Buffer.from(init.body);
      if (body && !headers["content-length"]) headers["content-length"] = String(body.length);
      const request = (url.protocol === "https:" ? https : http).request(url, {
        method: init.method,
        headers,
        ...(allowPrivate ? {} : { lookup: guardedLookup }),
        ...(init.signal ? { signal: init.signal } : {}),
      });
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
