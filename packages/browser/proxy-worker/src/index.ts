// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The deployable fetch proxy for the browser port: `POST /__ks_proxy` carries one request in
// the envelope of `src/proxy/envelope.ts`, gated by a bearer token, an origin allow-list and an
// optional rate limit. Private-address refusal in production is platform behaviour and
// `wrangler dev` refuses nothing; the handler also refuses its own host and special IPs.

import { handleProxyRequest } from "../../src/proxy/handler.ts";

interface Env {
  /** Origins allowed to call the proxy, comma-separated; the pages that host the engine. */
  ALLOW_ORIGIN?: string;
  /** Secret: the bearer token a client must send. */
  PROXY_TOKEN?: string;
  /** Optional Workers Rate Limiting binding, keyed by token and client IP. */
  RATE_LIMITER?: RateLimit;
}

async function fingerprint(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origins = (env.ALLOW_ORIGIN ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (!env.PROXY_TOKEN || origins.length === 0 || origins.includes("*")) {
      // Fail closed: an unconfigured proxy would be an open relay.
      console.error("kitesurf proxy: set the PROXY_TOKEN secret and a non-wildcard ALLOW_ORIGIN");
      return new Response("proxy is not configured", { status: 500 });
    }
    const limiter = env.RATE_LIMITER;
    return await handleProxyRequest(request, {
      allowOrigin: origins,
      token: env.PROXY_TOKEN,
      selfHost: new URL(request.url).host,
      allowPrivate: false,
      ...(limiter
        ? {
            admit: async (req: Request) => {
              const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
              const token = req.headers.get("authorization") ?? "";
              return (await limiter.limit({ key: `${await fingerprint(token)}:${ip}` })).success;
            },
          }
        : {}),
    });
  },
};
