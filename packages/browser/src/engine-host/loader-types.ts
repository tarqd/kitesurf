// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// @ks-declaration-twin for the module `browser-worker-loader`, the real src/loader/index.ts.
// The Workers-typed engine program (tsconfig `paths`) sees the loader through this file, and the
// esbuild pass aliases the same specifier to the real module. The code shape mirrors
// BrowserWorkerCode in src/loader/protocol.ts and the return mirrors BrowserLoadedWorker;
// tests/loader-types.typecheck.ts asserts the two stay assignable in the DOM-typed program.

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
  load(code: TwinWorkerCode): TwinLoadedWorker;
}
