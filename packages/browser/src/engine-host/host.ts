// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Starts the engine's CDP session on a MessagePort with the browser-built env and context.

import { createTransportSession, type BrowserSession } from "../../../engine/src/cdp/connection.ts";
import { createEngineContext, createEngineEnv, installEngineExports } from "./env.ts";
import { messagePortTransport } from "./message-port-transport.ts";
import { createProxyOutbound, installUnguardedRequest } from "../proxy/client.ts";

export interface EngineHostOptions {
  /** Base URL of the fetch proxy. Unset, the engine's egress is the worker's own `fetch`. */
  proxyUrl?: string;
  /** Bearer token for a proxy that requires one. */
  proxyToken?: string;
  /** Lets page-chosen requests reach loopback and private addresses; for local fixtures. */
  allowPrivateNetwork?: boolean;
}

export function startEngineHost(
  port: MessagePort,
  options: EngineHostOptions = {},
): BrowserSession {
  const env = createEngineEnv({ allowPrivateNetwork: options.allowPrivateNetwork });
  const ctx = createEngineContext();
  installEngineExports(ctx, env);
  const { proxyUrl } = options;
  // `host.egress` runs after the engine's own policy (cookies, CORS, Fetch Metadata, private
  // network) and replaces only the final `fetch`; it is also the transport for preflights,
  // redirect hops, prefetch, fonts and images. The patched Request keeps forbidden headers.
  if (proxyUrl) installUnguardedRequest();
  const { session } = createTransportSession(messagePortTransport(port), env, ctx, {
    url: "https://kitesurf.invalid/devtools/browser",
    ...(proxyUrl
      ? { host: { egress: () => createProxyOutbound({ proxyUrl, token: options.proxyToken }) } }
      : {}),
  });
  return session;
}
