// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Wire contract between BrowserWorkerLoader (parent) and the cloudflare:workers shim (worker).

/**
 * The one raw Worker.postMessage payload. The static classic bootstrap (bootstrap.ts) receives it
 * and hands it to the shim; the capnweb session runs on `port`.
 */
export interface KsInitMessage {
  type: "ks-init";
  /** The capnweb session port. */
  port: MessagePort;
  /** Private control port: readiness and abort go here, never over Worker.postMessage. */
  ctl: MessagePort;
  /** Blob URL of the shim module (what `cloudflare:workers` resolves to). */
  shimUrl: string;
  /** Blob URL of the main module. */
  mainUrl: string;
  /** Module name to blob: URL, for runtime import(). */
  modules: Record<string, string>;
  /** CJS module name to the blob: URL of its classic (sloppy-mode) factory script. */
  classic: Record<string, string>;
  wasm: Record<string, WebAssembly.Module>;
  data: Record<string, ArrayBuffer>;
  /** "routed": global fetch goes to the parent; "blocked": globalOutbound was null. */
  outbound: "native" | "routed" | "blocked";
  /** Heartbeat interval on `ctl`; 0 disables it. */
  heartbeatMs: number;
}

/** Messages on the private control port (worker to parent). */
export type KsControlMessage =
  | { type: "ready" }
  | { type: "failed"; message: string }
  | { type: "abort"; reason: string }
  | { type: "hb" };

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
  /** Worker liveness heartbeat interval; the loader fails calls after four missed beats. */
  heartbeatMs?: number;
  /** undefined: the worker keeps the browser network; null: no network; else fetch is routed. */
  globalOutbound?: BrowserOutbound | null;
  tails?: unknown[];
  limits?: { cpuMs?: number; subRequests?: number };
}
