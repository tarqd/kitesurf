// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A capnweb transport over one MessagePort that can be failed from outside. Both ends use it:
// failing it rejects receive(), which capnweb propagates to every outstanding and future call
// on the session. That is how the loader reports Worker.terminate() as an RPC error.

import type { RpcTransport } from "capnweb";

export class PortTransport implements RpcTransport {
  readonly #port: MessagePort;
  readonly #queue: string[] = [];
  #waiter: { resolve: (m: string) => void; reject: (e: unknown) => void } | null = null;
  #error: unknown = undefined;
  #failed = false;

  constructor(port: MessagePort) {
    this.#port = port;
    port.onmessage = (event: MessageEvent) => {
      const waiter = this.#waiter;
      if (waiter) {
        this.#waiter = null;
        waiter.resolve(event.data as string);
      } else {
        this.#queue.push(event.data as string);
      }
    };
  }

  send(message: string): void {
    if (this.#failed) throw this.#error;
    this.#port.postMessage(message);
  }

  receive(): Promise<string> {
    const next = this.#queue.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.#failed) return Promise.reject(this.#error);
    return new Promise((resolve, reject) => {
      this.#waiter = { resolve, reject };
    });
  }

  abort(reason: unknown): void {
    this.fail(reason);
  }

  /** Fails the session with `error`; idempotent. */
  fail(error: unknown): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#error = error;
    this.#port.onmessage = null;
    try {
      this.#port.close();
    } catch {}
    const waiter = this.#waiter;
    this.#waiter = null;
    if (waiter) waiter.reject(error);
  }
}
