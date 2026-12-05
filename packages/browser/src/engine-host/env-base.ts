// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The engine's `Env` as an explicit literal: every var at its wrangler.jsonc default, and every
// binding the host does not wire a stub that throws a named error when touched.

/**
 * Reinterprets a value the host builds to stand in for a Workers type. SAFETY: every use pairs a
 * structurally compatible browser object with the Workers interface; tests drive each path.
 */
export function cast<T>(value: unknown): T {
  return value as T;
}

/** A binding stand-in: any property access or call fails, naming the binding. */
export function unavailableBinding<T extends object>(name: string): T {
  const fail = function (): never {
    throw new Error(`${name} is not available in the browser host`);
  };
  return cast<T>(new Proxy(fail, { get: fail, apply: fail, construct: fail }));
}

export interface WiredBindings {
  LOADER?: WorkerLoader;
  FONT_ASSETS?: Fetcher;
}

export function baseEnv(wired: WiredBindings, vars: Partial<Record<string, string>> = {}): Env {
  const env: Env = {
    LOADER: wired.LOADER ?? unavailableBinding<WorkerLoader>("LOADER"),
    FONT_ASSETS: wired.FONT_ASSETS ?? unavailableBinding<Fetcher>("FONT_ASSETS"),
    KITESURF_ENV: "",
    KITESURF_VERSION: "",
    KITESURF_RESOURCE_DRAIN_QUIET_TURNS: "",
    KITESURF_NATIVE_EVAL: "",
    KITESURF_DISABLE_PARTIAL_RASTER: "",
    KITESURF_PAGE_CPU_MS_CAP: "",
    KITESURF_PAGE_WALL_MS_CAP: "",
    KITESURF_LAG_WATCHDOG: "",
    KITESURF_FONT_PROFILE: "",
    KITESURF_INSPECTOR_BASE_URL: "",
    KITESURF_INSPECTOR_FALLBACK_URL: "",
    KITESURF_ALLOW_PRIVATE_NETWORK: "",
    WEB_BOT_AUTH_SIGNATURE_AGENT: "",
  };
  return Object.assign(env, vars);
}
