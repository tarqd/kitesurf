// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A small CDP client over the engine-host MessagePort: id-correlated replies and event fan-out.

export interface CdpEvent {
  method: string;
  params?: Record<string, any>;
  sessionId?: string;
}

export class CdpError extends Error {
  constructor(
    method: string,
    readonly code: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

type Listener = (params: Record<string, any>, event: CdpEvent) => void;

export class CdpClient {
  readonly #port: MessagePort;
  readonly #pending = new Map<
    number,
    { method: string; resolve: (v: Record<string, any>) => void; reject: (e: Error) => void }
  >();
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly #closeListeners = new Set<(reason: string) => void>();
  #nextId = 1;
  #closedReason: string | undefined;

  constructor(port: MessagePort) {
    this.#port = port;
    port.onmessage = (ev: MessageEvent) => {
      const data: unknown = ev.data;
      if (typeof data === "object" && data !== null && "ksClose" in data) {
        const close = data.ksClose as { reason?: string } | undefined;
        this.fail(`engine closed${close?.reason ? `: ${close.reason}` : ""}`);
        return;
      }
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const entry = this.#pending.get(msg.id);
        if (!entry) return;
        this.#pending.delete(msg.id);
        if (msg.error) entry.reject(new CdpError(entry.method, msg.error.code, msg.error.message));
        else entry.resolve(msg.result ?? {});
      } else if (typeof msg.method === "string") {
        for (const l of this.#listeners.get(msg.method) ?? []) l(msg.params ?? {}, msg);
      }
    };
  }

  get closed(): boolean {
    return this.#closedReason !== undefined;
  }

  /** Ends the client: pending and later requests reject, and close listeners run once. */
  fail(reason: string): void {
    if (this.#closedReason !== undefined) return;
    this.#closedReason = reason;
    for (const entry of this.#pending.values())
      entry.reject(new Error(`${entry.method}: ${reason}`));
    this.#pending.clear();
    for (const l of this.#closeListeners) l(reason);
  }

  onClose(listener: (reason: string) => void): void {
    this.#closeListeners.add(listener);
    if (this.#closedReason !== undefined) listener(this.#closedReason);
  }

  send(method: string, params?: object, sessionId?: string): Promise<Record<string, any>> {
    if (this.#closedReason !== undefined) {
      return Promise.reject(new Error(`${method}: ${this.#closedReason}`));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      this.#port.postMessage(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  on(method: string, listener: Listener): void {
    let set = this.#listeners.get(method);
    if (!set) this.#listeners.set(method, (set = new Set()));
    set.add(listener);
  }

  close(): void {
    if (this.#closedReason !== undefined) return;
    this.#port.postMessage({ ksClose: { code: 1000, reason: "viewer closed" } });
    this.fail("viewer closed");
  }
}
