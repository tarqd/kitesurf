// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// @ks-declaration-twin for the module `browser-worker-loader`, the real src/loader/index.ts.
// The Workers-typed engine program (tsconfig `paths`) sees the loader through this file; esbuild
// aliases the specifier to the real module. The shapes mirror BrowserWorkerCode and
// BrowserLoadedWorker; tests/loader-types.typecheck.ts keeps them assignable.

import type { WorkerSpawner } from "../loader/protocol.ts";

type TwinModuleSource =
  | string
  | { js: string }
  | { cjs: string }
  | { text: string }
  | { data: ArrayBuffer | ArrayBufferView }
  | { json: unknown }
  | { wasm: ArrayBuffer | ArrayBufferView | WebAssembly.Module };

interface TwinOutbound {
  fetch(request: Request): Response | Promise<Response>;
}

export interface TwinWorkerCode {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, TwinModuleSource>;
  env?: Record<string, unknown>;
  heartbeatMs?: number;
  globalOutbound?: TwinOutbound | null;
  tails?: unknown[];
  limits?: { cpuMs?: number; subRequests?: number };
}

export interface TwinLoadedWorker {
  getEntrypoint(name?: string, opts?: { props?: unknown }): unknown;
}

export declare class BrowserWorkerLoader {
  constructor(options?: { spawner?: WorkerSpawner });
  load(code: TwinWorkerCode): TwinLoadedWorker;
}
