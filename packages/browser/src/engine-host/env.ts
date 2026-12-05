// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The Workers bindings the engine expects, built from browser parts: `env.LOADER` is the Web
// Worker loader, `env.FONT_ASSETS` fetches static `/fonts/*`, and `ctx.exports.*` instantiate
// the engine's own entrypoint classes in-process, with the props the call site supplies.

import { BrowserWorkerLoader } from "browser-worker-loader";
import { baseEnv, cast } from "./env-base.ts";
import { SandboxOutbound } from "../../../engine/src/eval/outbound.ts";
import { DeniedOutbound } from "../../../engine/src/eval/denied-outbound.ts";
import { PageScriptTail } from "../../../engine/src/eval/page-script-tail.ts";
import { SpanSink } from "../../../engine/src/eval/span-sink.ts";

/** Serves `/fonts/*` from the page origin; only the request path is used. */
function fontAssets(): Fetcher {
  const assets = {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      return await fetch(url.pathname + url.search);
    },
  };
  return cast<Fetcher>(assets);
}

export interface EngineEnvOptions {
  /**
   * Sets KITESURF_ALLOW_PRIVATE_NETWORK=1, which turns off the engine's loopback and private
   * address check for page-chosen requests. For tests that must reach a local fixture origin.
   */
  allowPrivateNetwork?: boolean;
}

export function createEngineEnv(options: EngineEnvOptions = {}): Env {
  // The loader ignores compatibilityFlags and a browser worker allows eval, so the page's
  // native-eval paths run on V8 either way; the variable keeps engine decisions consistent.
  return baseEnv(
    { LOADER: cast<WorkerLoader>(new BrowserWorkerLoader()), FONT_ASSETS: fontAssets() },
    {
      KITESURF_ENV: "browser",
      KITESURF_VERSION: "m1",
      KITESURF_NATIVE_EVAL: "1",
      KITESURF_ALLOW_PRIVATE_NETWORK: options.allowPrivateNetwork ? "1" : "",
    },
  );
}

type EntrypointClass<P> = new (ctx: EntrypointContext<P>, env: never) => unknown;

interface EntrypointContext<P> {
  props: P;
  exports: Record<string, unknown>;
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export function createEngineContext(): ExecutionContext {
  const exports: Record<string, unknown> = {};
  const ctx: EntrypointContext<unknown> = {
    props: {},
    exports,
    waitUntil(promise) {
      void promise.catch(() => {});
    },
    passThroughOnException() {},
  };
  return cast<ExecutionContext>(ctx);
}

/** `ctx.exports.Name({ props })` returns an entrypoint instance that carries those props. */
function binding<P>(
  Cls: EntrypointClass<P>,
  ctx: ExecutionContext,
  env: Env,
): (opts?: { props?: P }) => unknown {
  return (opts) => {
    const own: EntrypointContext<P> = {
      ...cast<EntrypointContext<P>>(ctx),
      props: opts?.props ?? cast<P>({}),
    };
    return new Cls(own, cast<never>(env));
  };
}

/** Fills `ctx.exports` with the entrypoints `eval/` and `cdp/` look up by name. */
export function installEngineExports(ctx: ExecutionContext, env: Env): void {
  const exports = cast<EntrypointContext<unknown>>(ctx).exports;
  exports.SandboxOutbound = binding(cast<EntrypointClass<unknown>>(SandboxOutbound), ctx, env);
  exports.DeniedOutbound = binding(cast<EntrypointClass<unknown>>(DeniedOutbound), ctx, env);
  exports.PageScriptTail = binding(cast<EntrypointClass<unknown>>(PageScriptTail), ctx, env);
  exports.SpanSink = binding(cast<EntrypointClass<unknown>>(SpanSink), ctx, env);
  // PageIsolateHost stays absent: the engine then loads isolates directly through env.LOADER,
  // as the loopback IoContext it exists for has no browser equivalent.
}
