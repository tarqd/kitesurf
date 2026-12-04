// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Wire contract between BrowserWorkerLoader (parent) and the cloudflare:workers shim (worker).

/** Raw Worker.postMessage payload that starts the shim; the capnweb session runs on `port`. */
export interface KsInitMessage {
  type: "ks-init";
  port: MessagePort;
  /** Module name to blob: URL, for runtime import(). */
  modules: Record<string, string>;
  wasm: Record<string, WebAssembly.Module>;
  data: Record<string, ArrayBuffer>;
  /** "routed": global fetch goes to the parent; "blocked": globalOutbound was null. */
  outbound: "native" | "routed" | "blocked";
}

/** Raw worker-to-parent messages (everything else travels over capnweb). */
export type KsWorkerMessage = { type: "ks-ready" } | { type: "ks-abort"; reason: string };

/** What a loaded worker sees as `this.ctx`. */
export interface BrowserExecutionContext<Props = unknown> {
  props: Props;
  exports: Record<string, unknown>;
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export type ModuleSource =
  | string
  | { js: string }
  | { cjs: string }
  | { text: string }
  | { data: ArrayBuffer | ArrayBufferView }
  | { json: unknown }
  | { wasm: ArrayBuffer | ArrayBufferView | WebAssembly.Module };

export interface BrowserOutbound {
  fetch(request: Request): Response | Promise<Response>;
}

/** The subset of WorkerLoaderWorkerCode the browser loader honours; the rest is ignored. */
export interface BrowserWorkerCode {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, ModuleSource>;
  env?: Record<string, unknown>;
  /** undefined: the worker keeps the browser network; null: no network; else fetch is routed. */
  globalOutbound?: BrowserOutbound | null;
  tails?: unknown[];
  limits?: { cpuMs?: number; subRequests?: number };
}
