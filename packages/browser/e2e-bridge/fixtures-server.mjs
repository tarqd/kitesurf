// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Serves the engine's fixtures app on a loopback HTTP port. The dev proxy (scripts/serve.mjs with
// KS_PROXY_UPSTREAM_ORIGIN) sends every upstream request here, with the page's origin in
// x-ks-original-origin, so the app sees the URL the engine requested (https://ks.invalid/...)
// and the headers the engine set: Cookie, Referer, Sec-Fetch-*. No CORS headers are added.

import { createServer } from "node:http";
import { Readable, pipeline } from "node:stream";
import { urlOnOrigin } from "../scripts/upstream-url.mjs";

const ORIGIN_HEADER = "x-ks-original-origin";

/**
 * @param {(request: Request) => Promise<Response>} app
 * @returns {Promise<{ origin: string, close(): Promise<void> }>}
 */
export async function startFixturesServer(app) {
  const server = createServer(async (req, res) => {
    try {
      const original = String(req.headers[ORIGIN_HEADER] ?? `http://${req.headers.host}`);
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i].toLowerCase() !== ORIGIN_HEADER) {
          headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
        }
      }
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const response = await app(
        new Request(urlOnOrigin(original, req.url ?? "/"), {
          method: req.method,
          headers,
          ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {}),
        }),
      );
      // Raw header lines keep repeated Set-Cookie headers apart.
      const lines = [];
      response.headers.forEach((value, name) => {
        if (name !== "set-cookie") lines.push([name, value]);
      });
      for (const cookie of response.headers.getSetCookie()) lines.push(["set-cookie", cookie]);
      res.writeHead(response.status, lines.flat());
      if (!response.body) return void res.end();
      // A fixture may fail its body on purpose; the client sees a dropped connection.
      pipeline(Readable.fromWeb(response.body), res, () => res.destroy());
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
