// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Temporary stand-in for the `cloudflare:workers` module. The engine graph only subclasses
// WorkerEntrypoint and RpcTarget at module load; nothing here is a working RPC implementation.

export class RpcTarget {}

export class WorkerEntrypoint<E = unknown> {
  readonly env: E;
  readonly ctx: unknown;
  constructor(ctx?: unknown, env?: E) {
    this.ctx = ctx;
    this.env = env as E;
  }
}

export class DurableObject<E = unknown> extends WorkerEntrypoint<E> {}

export const env: Record<string, unknown> = {};
