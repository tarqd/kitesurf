// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The public demo Worker: static assets (the demo page, the engine bundle, wasm and fonts) plus
// the fetch proxy on the same origin. The page ships to everyone, so a bearer token would be
// public; the gates are the origin check, a per-IP rate limit and public-only egress.

import { handleProxyRequest } from "../src/proxy/handler.ts";
import { PROXY_PATH } from "../src/proxy/envelope.ts";

interface Env {
  ASSETS: Fetcher;
  /** Origins allowed to call the proxy, comma-separated: the demo's own origin. */
  ALLOW_ORIGIN?: string;
  /** Workers Rate Limiting binding, keyed by client IP. */
  RATE_LIMITER?: RateLimit;
}

// A page load is one request per subresource, so the limit is per minute, not per page.
const PROXY_METHODS = ["GET", "HEAD", "POST", "OPTIONS"];
const MAX_BODY_BYTES = 16 * 1024 * 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== PROXY_PATH) return await env.ASSETS.fetch(request);
    const origins = (env.ALLOW_ORIGIN ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (origins.length === 0 || origins.includes("*") || !env.RATE_LIMITER) {
      // Fail closed: without both gates the proxy would be an open relay.
      console.error("kiteloop: set a non-wildcard ALLOW_ORIGIN and the RATE_LIMITER binding");
      return new Response("proxy is not configured", { status: 500 });
    }
    const limiter = env.RATE_LIMITER;
    return await handleProxyRequest(request, {
      allowOrigin: origins,
      selfHost: url.host,
      allowPrivate: false,
      allowedMethods: PROXY_METHODS,
      maxBodyBytes: MAX_BODY_BYTES,
      admit: async (req: Request) => {
        const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
        return (await limiter.limit({ key: ip })).success;
      },
    });
  },
};
