// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// `cloudflare:workers` for the engine's own (parent) Web Worker. Entrypoints are plain classes
// the host instantiates in-process (see env.ts); RpcTarget is capnweb's so instances can cross
// a loader session. The loaded-worker runtime (src/shims) cannot serve here: it waits for init.

import { RpcTarget } from "capnweb";

export { RpcTarget };

export class WorkerEntrypoint<E = unknown, P = unknown> extends RpcTarget {
  readonly env: E;
  readonly ctx: { props: P; exports: Record<string, unknown> } & Record<string, unknown>;
  constructor(ctx: unknown, env: E) {
    super();
    this.ctx = ctx as WorkerEntrypoint<E, P>["ctx"];
    this.env = env;
  }
}

export class DurableObject<E = unknown> extends WorkerEntrypoint<E> {}

export const env: Record<string, unknown> = {};
export const exports: Record<string, unknown> = {};
export const waitUntil = (promise: Promise<unknown>): void => void promise.catch(() => {});
export const abortIsolate = function (reason?: unknown): never {
  throw new Error(`abortIsolate() was called${reason === undefined ? "" : `: ${String(reason)}`}`);
};
