// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// BrowserWorkerLoader: the Workers `WorkerLoader` surface (`load`, `get`) backed by dedicated
// module Web Workers. See transform.ts for the module rewrite, shims/cloudflare-workers.ts for
// the worker side, and docs/gaps in the capnweb comments below.
//
// capnweb vs JSRPC gaps that matter here:
// - Errors cross the wire as name/message only; stacks are dropped and custom classes become Error.
// - Plain objects and arrays are copied, class instances other than RpcTarget cannot be sent.
// - A returned RpcTarget is exported until its stub is disposed; there is no per-call auto-dispose
//   of returned stubs, so the receiver must dispose them (as in JSRPC) or they live to session end.
// - Stubs are Proxies over the session, so `then` on one is a pipelined property read, not
//   absent. getEntrypoint therefore returns a wrapper that hides `then` (a Fetcher is not thenable).
// - A method named `map` on a stub is capnweb's magic map(), so an entrypoint cannot expose one.
// - There is no ExecutionContext/waitUntil across the wire and no Durable Object or service
//   binding classes; env values must be plain data, RpcTargets, functions or stubs.

import { RpcSession, RpcTarget } from "capnweb";
import shimSource from "../shims/cloudflare-workers.ts?worker-text";
import { PortTransport } from "./port-transport.ts";
import { prepareModules, type PreparedModules } from "./transform.ts";
import type { BrowserOutbound, BrowserWorkerCode, KsInitMessage, KsWorkerMessage } from "./protocol.ts";

export { RpcTarget };

const ABORT_TEXT = "abortIsolate() was called";

let shimBlobUrl: string | undefined;
const getShimUrl = function (): string {
  if (shimBlobUrl === undefined) {
    shimBlobUrl = URL.createObjectURL(new Blob([shimSource], { type: "text/javascript" }));
  }
  return shimBlobUrl;
};

class ParentMain extends RpcTarget {
  readonly #env: Record<string, unknown>;
  readonly #outbound: BrowserOutbound | null | undefined;

  constructor(env: Record<string, unknown>, outbound: BrowserOutbound | null | undefined) {
    super();
    this.#env = env;
    this.#outbound = outbound;
  }

  getEnv(): Record<string, unknown> {
    return this.#env;
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#outbound) throw new TypeError("globalOutbound is not available");
    return await this.#outbound.fetch(request);
  }
}

interface WorkerMainApi {
  getEntrypoint(name: string | undefined, props: unknown): any;
}

export interface EntrypointOptions {
  props?: unknown;
}

/** What `LOADER.load(code)` returns. */
export class BrowserLoadedWorker {
  readonly #transport: PortTransport;
  readonly #main: WorkerMainApi;
  readonly #name: string;
  #worker: Worker | null = null;
  #prepared: PreparedModules | null = null;
  #terminated: Error | null = null;
  #ready = false;
  #liveEntrypoints = 0;
  #issuedEntrypoints = 0;
  readonly #readyWaiters: Array<() => void> = [];

  constructor(code: BrowserWorkerCode, name: string) {
    this.#name = name;
    const channel = new MessageChannel();
    this.#transport = new PortTransport(channel.port1);
    const outbound = code.globalOutbound;
    const parentMain = new ParentMain(code.env ?? {}, outbound);
    this.#main = new RpcSession<any>(this.#transport, parentMain).getRemoteMain() as unknown as WorkerMainApi;
    void this.#start(code, channel.port2, outbound);
  }

  async #start(code: BrowserWorkerCode, port: MessagePort, outbound: BrowserOutbound | null | undefined) {
    try {
      const prepared = await prepareModules(code, getShimUrl());
      if (this.#terminated) {
        prepared.revoke();
        return;
      }
      this.#prepared = prepared;
      const worker = new Worker(prepared.entryUrl, { type: "module", name: this.#name });
      this.#worker = worker;
      worker.onmessage = (event: MessageEvent<KsWorkerMessage>) => {
        const message = event.data;
        if (message.type === "ks-ready") {
          this.#ready = true;
          for (const wake of this.#readyWaiters.splice(0)) wake();
        } else if (message.type === "ks-abort") {
          this.terminate(message.reason);
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        const text = event.message || "uncaught error";
        // After boot an uncaught error is only logged, like workerd; before it the load failed.
        if (this.#ready) console.error(`[loader:${this.#name}] uncaught: ${text}`);
        else this.#fail(new Error(`Worker "${this.#name}" failed to start: ${text}`));
      };
      const init: KsInitMessage = {
        type: "ks-init",
        port,
        modules: prepared.modules,
        wasm: prepared.wasm,
        data: prepared.data,
        outbound: outbound === undefined ? "native" : outbound === null ? "blocked" : "routed",
      };
      worker.postMessage(init, [port]);
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #fail(error: Error): void {
    this.terminate(undefined, error);
  }

  /** Resolves once the main module has evaluated (or never, if the worker dies first). */
  whenReady(): Promise<void> {
    if (this.#ready) return Promise.resolve();
    return new Promise((resolve) => this.#readyWaiters.push(resolve));
  }

  get terminated(): boolean {
    return this.#terminated !== null;
  }

  /**
   * Terminates the Worker. Every pending and future call rejects with `error`, by default an
   * "abortIsolate() was called" error (what workerd reports for a killed isolate).
   */
  terminate(reason?: string, error?: Error): void {
    if (this.#terminated) return;
    const failure = error ?? new Error(reason ? `${ABORT_TEXT}: ${reason}` : ABORT_TEXT);
    this.#terminated = failure;
    this.#worker?.terminate();
    this.#transport.fail(failure);
    this.#prepared?.revoke();
    this.#prepared = null;
  }

  getEntrypoint<T = any>(name?: string, options?: EntrypointOptions): T {
    const promise = this.#main.getEntrypoint(name, options?.props);
    this.#liveEntrypoints++;
    this.#issuedEntrypoints++;
    return this.#wrap(promise) as T;
  }

  #wrap(stub: any): unknown {
    let disposed = false;
    const release = () => {
      if (disposed) return;
      disposed = true;
      try {
        stub[Symbol.dispose]();
      } catch {}
      if (--this.#liveEntrypoints === 0) this.terminate("all entrypoint stubs were disposed", new Error("Worker disposed"));
    };
    return new Proxy(Object.create(null) as object, {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        if (prop === Symbol.dispose) return release;
        if (prop === "dup") {
          return () => {
            this.#liveEntrypoints++;
            return this.#wrap(stub.dup());
          };
        }
        return stub[prop];
      },
    });
  }

  [Symbol.dispose](): void {
    this.terminate("worker stub disposed", new Error("Worker disposed"));
  }
}

/** `env.LOADER` for the browser. */
export class BrowserWorkerLoader {
  readonly #named = new Map<string, BrowserLoadedWorker>();
  #counter = 0;

  load(code: BrowserWorkerCode): BrowserLoadedWorker {
    return new BrowserLoadedWorker(code, `ks-worker-${++this.#counter}`);
  }

  get(name: string, getCode: () => BrowserWorkerCode | Promise<BrowserWorkerCode>): BrowserLoadedWorker {
    const existing = this.#named.get(name);
    if (existing && !existing.terminated) return existing;
    // The Workers callback may be async; load() is synchronous here, so only a sync one works.
    const code = getCode();
    if (code instanceof Promise) {
      throw new TypeError("BrowserWorkerLoader.get supports only a synchronous getCode callback");
    }
    const worker = new BrowserLoadedWorker(code, name);
    this.#named.set(name, worker);
    return worker;
  }
}
