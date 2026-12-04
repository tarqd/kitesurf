// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Starts the engine's CDP session on a MessagePort with the browser-built env and context.

import { createTransportSession, type BrowserSession } from "../../../engine/src/cdp/connection.ts";
import { createEngineContext, createEngineEnv, installEngineExports } from "./env.ts";
import { messagePortTransport } from "./message-port-transport.ts";

export function startEngineHost(port: MessagePort): BrowserSession {
  const env = createEngineEnv();
  const ctx = createEngineContext();
  installEngineExports(ctx, env);
  const { session } = createTransportSession(messagePortTransport(port), env, ctx, {
    url: "https://kitesurf.invalid/devtools/browser",
  });
  return session;
}
