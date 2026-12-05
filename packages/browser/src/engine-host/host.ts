// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Starts the engine's CDP session on a MessagePort with the browser-built env and context.

import { createTransportSession, type BrowserSession } from "../../../engine/src/cdp/connection.ts";
import { createEngineContext, createEngineEnv, installEngineExports } from "./env.ts";
import { messagePortTransport } from "./message-port-transport.ts";
import { BrowserWorkerLoader } from "browser-worker-loader";
import { createRemoteSpawner } from "../isolate-host/client.ts";
import { cast } from "./env-base.ts";
import { createProxyOutbound, installUnguardedRequest } from "../proxy/client.ts";
import type { ExternalOutbound } from "../../../engine/src/eval/external-outbound.ts";

export interface EngineHostOptions {
  /** Base URL of the fetch proxy. Unset, the engine's egress is the worker's own `fetch`. */
  proxyUrl?: string;
  /** Bearer token for a proxy that requires one. */
  proxyToken?: string;
  /** Lets page-chosen requests reach loopback and private addresses; for local fixtures. */
  allowPrivateNetwork?: boolean;
  /**
   * A port to the isolate host iframe (src/isolate-host): isolates are created there, under
   * its CSP. Page `eval` then runs on boa, as on Workers, since the CSP forbids V8 eval.
   */
  isolatePort?: MessagePort;
  /** Path and query of the CDP session's request (`/devtools/browser?ks_font_profile=macos`). */
  sessionPath?: string;
  /** Headers of the session's upgrade request (`x-kitesurf-*`), where the engine reads options. */
  sessionHeaders?: Record<string, string>;
  /** How long the isolate host may take to boot before every spawn fails; default 10 s. */
  helloTimeoutMs?: number;
}

// scripts' wasm banner (esbuild-options.mjs) keeps each compiled module in this global slot.
const WASM_SLOT = "__ksCompiledWasm";
const WASM_FETCH_TIMEOUT_MS = 60_000;

/** Names the bundle's compiled wasm modules so the iframe can fetch and compile its own. */
function bundleWasm() {
  const slot = (): Record<string, WebAssembly.Module> => Reflect.get(globalThis, WASM_SLOT) ?? {};
  return {
    keyOf: (module: WebAssembly.Module) =>
      Object.entries(slot()).find(([, known]) => known === module)?.[0],
    load: async (key: string) => {
      // The iframe names what it needs; only a module this bundle compiled may be fetched.
      if (!Object.hasOwn(slot(), key)) throw new Error(`unknown wasm module "${key}"`);
      // A second download: the banner's compileStreaming consumed the first. Keeping those
      // bytes would hold several MiB for the session, and the browser's cache usually serves this.
      const response = await fetch(new URL(key, import.meta.url), {
        signal: AbortSignal.timeout(WASM_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`${key}: HTTP ${response.status}`);
      return await response.arrayBuffer();
    },
  };
}

// The proxy fetches http(s) only. A data: URL carries its own bytes, so the worker's own fetch
// answers it and the proxy never sees it. A blob: URL is not bypassed: it would resolve in the
// harness origin's blob store, which holds the loader's module blobs, and the proxy refuses it.
function localSchemesBypass(proxied: ExternalOutbound): ExternalOutbound {
  return {
    fetch(request: Request): Promise<Response> {
      const { protocol } = new URL(request.url);
      return protocol === "data:" ? fetch(request) : proxied.fetch(request);
    },
  };
}

export function startEngineHost(
  port: MessagePort,
  options: EngineHostOptions = {},
): BrowserSession {
  const env = createEngineEnv({ allowPrivateNetwork: options.allowPrivateNetwork });
  const ctx = createEngineContext();
  if (options.isolatePort) {
    const spawner = createRemoteSpawner(options.isolatePort, {
      wasm: bundleWasm(),
      helloTimeoutMs: options.helloTimeoutMs,
    });
    env.LOADER = cast<WorkerLoader>(new BrowserWorkerLoader({ spawner }));
    // V8 eval is blocked in the iframe, so the page's native-eval-first paths would only fail.
    env.KITESURF_NATIVE_EVAL = "";
  }
  installEngineExports(ctx, env);
  const { proxyUrl } = options;
  // `host.egress` runs after the engine's own policy (cookies, CORS, Fetch Metadata, private
  // network) and replaces only the final `fetch`; it is also the transport for preflights,
  // redirect hops, prefetch, fonts and images. The patched Request keeps forbidden headers.
  if (proxyUrl) installUnguardedRequest();
  const { session } = createTransportSession(messagePortTransport(port), env, ctx, {
    url: `https://kitesurf.invalid${options.sessionPath ?? "/devtools/browser"}`,
    headers: options.sessionHeaders,
    ...(proxyUrl
      ? {
          host: {
            egress: () =>
              localSchemesBypass(createProxyOutbound({ proxyUrl, token: options.proxyToken })),
          },
        }
      : {}),
  });
  return session;
}
