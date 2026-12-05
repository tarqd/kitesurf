// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// BrowserWorkerLoader: the Workers `WorkerLoader` surface (`load`, `get`) backed by dedicated
// Web Workers. See transform.ts for the module rewrite, shims/cloudflare-workers.ts for the
// worker side and README.md for the capnweb vs JSRPC gaps and the lockdown.

import { RpcSession, RpcTarget } from "capnweb";
import shimSource from "../shims/cloudflare-workers.ts?worker-text";
import { PortTransport } from "./port-transport.ts";
import { BOOTSTRAP_SOURCE } from "./bootstrap.ts";
import { prepareModules } from "./transform.ts";
import type {
  BrowserOutbound,
  BrowserWorkerCode,
  KsControlMessage,
  KsInitMessage,
  SpawnArgs,
  WorkerSpawner,
} from "./protocol.ts";

export { RpcTarget };

const ABORT_TEXT = "abortIsolate() was called";
// The engine's isIsolateGoneError matches this phrase (packages/engine/src/eval/limit-registry.ts),
// so every way a worker can die carries it; otherwise the engine would wait out its call timeout.
const GONE_TEXT = "The execution context which hosts this worker is gone";
const DEFAULT_HEARTBEAT_MS = 5000;
const MISSED_BEATS = 4;

let shimBlobUrl: string | undefined;
let bootstrapBlobUrl: string | undefined;
const getShimUrl = function (): string {
  shimBlobUrl ??= URL.createObjectURL(new Blob([shimSource], { type: "text/javascript" }));
  return shimBlobUrl;
};
const getBootstrapUrl = function (): string {
  bootstrapBlobUrl ??= URL.createObjectURL(
    new Blob([BOOTSTRAP_SOURCE], { type: "text/javascript" }),
  );
  return bootstrapBlobUrl;
};

/** Entry point wrappers returned by getEntrypoint; an `env` holding one gets a dup of it. */
const entrypointWrappers = new WeakSet<object>();

const dupEntrypoints = function (value: unknown, seen = new Set<object>()): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (entrypointWrappers.has(value)) return (value as { dup(): unknown }).dup();
  const proto = Object.getPrototypeOf(value);
  if (seen.has(value) || (proto !== Object.prototype && proto !== Array.prototype)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => dupEntrypoints(item, seen));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, dupEntrypoints(v, seen)]));
};

class ParentMain extends RpcTarget {
  readonly #env: Record<string, unknown>;
  readonly #outbound: BrowserOutbound | null | undefined;
  readonly #inflight = new Map<number, AbortController>();

  constructor(env: Record<string, unknown>, outbound: BrowserOutbound | null | undefined) {
    super();
    this.#env = env;
    this.#outbound = outbound;
  }

  getEnv(): Record<string, unknown> {
    // The worker owns what it receives, so a stub in `env` must be a dup, not the caller's own.
    return dupEntrypoints(this.#env) as Record<string, unknown>;
  }

  async fetch(request: Request, id?: number): Promise<Response> {
    if (!this.#outbound) throw new TypeError("globalOutbound is not available");
    // The wire drops AbortSignal, so the worker reports an abort as abortFetch(id).
    const controller = new AbortController();
    if (id !== undefined) this.#inflight.set(id, controller);
    try {
      return await this.#outbound.fetch(new Request(request, { signal: controller.signal }));
    } finally {
      if (id !== undefined) this.#inflight.delete(id);
    }
  }

  abortFetch(id: number): void {
    this.#inflight.get(id)?.abort(new DOMException("The operation was aborted.", "AbortError"));
  }
}

interface WorkerMainApi {
  getEntrypoint(name: string | undefined, props: unknown): any;
}

export interface EntrypointOptions {
  props?: unknown;
}

// The default spawner: prepares the modules and starts the Worker in this realm. The iframe
// isolate host (src/isolate-host) runs it for the engine, so the blob URLs and the Worker
// belong to the realm whose CSP confines the page. Aborting `signal` ends the Worker.
export const spawnLocalWorker: WorkerSpawner = async function (args: SpawnArgs) {
  const { code, name, port, signal } = args;
  const prepared = await prepareModules(code, getShimUrl(), args.hashOf);
  if (signal.aborted) {
    prepared.revoke();
    throw signal.reason;
  }
  let worker: Worker;
  try {
    worker = new Worker(getBootstrapUrl(), { name });
  } catch (error) {
    prepared.revoke();
    throw error;
  }
  signal.addEventListener(
    "abort",
    () => {
      worker.terminate();
      prepared.revoke();
    },
    { once: true },
  );
  // Raw worker messages are ignored: loaded code can post anything. Only `ctl` counts.
  worker.onerror = (event: ErrorEvent) => {
    event.preventDefault();
    args.onError(event.message || "uncaught error");
  };
  const control = new MessageChannel();
  // The worker's network mode. CSP is the real boundary (the isolate host's iframe applies
  // it); the shim's lockdown, selected by `outbound`, is defence in depth.
  const init: KsInitMessage = {
    type: "ks-init",
    port,
    ctl: control.port2,
    shimUrl: getShimUrl(),
    mainUrl: prepared.mainUrl,
    modules: prepared.modules,
    classic: prepared.classic,
    wasm: prepared.wasm,
    data: prepared.data,
    outbound: args.outbound,
    heartbeatMs: args.heartbeatMs,
  };
  // The data buffers are private copies, so they move instead of being copied again.
  worker.postMessage(init, [port, control.port2, ...Object.values(prepared.data)]);
  return control.port1;
};

// Everything about one loaded worker except the caller's handle. The registry keeps this alive
// after the handle is garbage collected, which is how an unreachable worker gets terminated.
class LoadedCore {
  readonly transport: PortTransport;
  readonly main: WorkerMainApi;
  readonly name: string;
  readonly #spawner: WorkerSpawner;
  // Aborting it is how a spawner learns to stop this worker and release what it holds.
  readonly #abort = new AbortController();
  terminated: Error | null = null;
  ready = false;
  ctl: MessagePort | null = null;
  lastBeat = 0;
  heartbeat: ReturnType<typeof setInterval> | null = null;
  readonly waiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

  constructor(code: BrowserWorkerCode, name: string, spawner: WorkerSpawner) {
    this.name = name;
    this.#spawner = spawner;
    const channel = new MessageChannel();
    this.transport = new PortTransport(channel.port1);
    const outbound = code.globalOutbound;
    const parentMain = new ParentMain(code.env ?? {}, outbound);
    this.main = new RpcSession<WorkerMainApi>(this.transport, parentMain).getRemoteMain();
    void this.start(code, channel.port2, outbound);
  }

  async start(
    code: BrowserWorkerCode,
    port: MessagePort,
    outbound: BrowserOutbound | null | undefined,
  ): Promise<void> {
    const heartbeatMs = code.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    try {
      const ctl = await this.#spawner({
        code,
        name: this.name,
        port,
        outbound: outbound === undefined ? "native" : outbound === null ? "blocked" : "routed",
        heartbeatMs,
        signal: this.#abort.signal,
        onError: (text) => this.onWorkerError(text),
      });
      if (this.terminated) {
        ctl.close();
        return;
      }
      this.ctl = ctl;
      ctl.onmessage = (event: MessageEvent) => this.onControl(event.data);
      // A worker that dies without saying so (a crash) stops beating; its calls then fail.
      this.lastBeat = performance.now();
      this.heartbeat = setInterval(() => {
        if (performance.now() - this.lastBeat > heartbeatMs * MISSED_BEATS) {
          this.terminate(undefined, new Error(`Worker "${this.name}" stopped responding`));
        }
      }, heartbeatMs);
    } catch (error) {
      this.terminate(undefined, error instanceof Error ? error : new Error(String(error)));
    }
  }

  onWorkerError(text: string): void {
    // After boot an uncaught error is only logged, like workerd; before it the load failed.
    if (this.ready) console.error(`[loader:${this.name}] uncaught: ${text}`);
    else this.terminate(undefined, new Error(`Worker "${this.name}" failed to start: ${text}`));
  }

  onControl(data: unknown): void {
    if (typeof data !== "object" || data === null) return;
    const message = data as Partial<KsControlMessage> & { type?: unknown };
    if (message.type === "hb") {
      this.lastBeat = performance.now();
    } else if (message.type === "ready" && !this.ready && !this.terminated) {
      this.ready = true;
      for (const waiter of this.waiters.splice(0)) waiter.resolve();
    } else if (message.type === "failed" && !this.ready) {
      const text = typeof message.message === "string" ? message.message : "unknown error";
      this.terminate(undefined, new Error(`Worker "${this.name}" failed to start: ${text}`));
    } else if (message.type === "abort") {
      this.terminate(typeof message.reason === "string" ? message.reason : undefined);
    }
  }

  whenReady(): Promise<void> {
    if (this.terminated) return Promise.reject(this.terminated);
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  terminate(reason?: string, error?: Error): void {
    if (this.terminated) return;
    const base = error ?? new Error(reason ? `${ABORT_TEXT}: ${reason}` : ABORT_TEXT);
    const failure = base.message.includes(GONE_TEXT)
      ? base
      : new Error(`${base.message}. ${GONE_TEXT}`, { cause: base });
    this.terminated = failure;
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.#abort.abort(failure);
    this.transport.fail(failure);
    if (this.ctl) this.ctl.onmessage = null;
    this.ctl?.close();
    for (const waiter of this.waiters.splice(0)) waiter.reject(failure);
  }
}

const finalizer = new FinalizationRegistry<LoadedCore>((core) =>
  core.terminate("loaded worker was garbage collected", new Error("Worker disposed")),
);

class EntrypointTarget extends RpcTarget {}

// Wraps a pipelined entrypoint stub as an RpcTarget behind a Proxy, so capnweb can send it as an
// argument or inside `env`; `then` is hidden. capnweb dup()s it when sent, so the receiver's
// release leaves ours alone. `owner` keeps the handle alive as long as any entrypoint is.
const wrapEntrypoint = function (owner: BrowserLoadedWorker, stub: any): object {
  let disposed = false;
  const release = () => {
    if (disposed) return;
    disposed = true;
    try {
      stub[Symbol.dispose]();
    } catch {}
  };
  const dup = () => wrapEntrypoint(owner, stub.dup());
  const wrapper: object = new Proxy(new EntrypointTarget(), {
    get: (_target, prop) => {
      if (prop === "then") return undefined;
      if (prop === Symbol.dispose) return release;
      if (prop === "dup") return dup;
      if (typeof prop === "symbol") return undefined;
      return stub[prop];
    },
    has: (target, prop) => prop === Symbol.dispose || prop === "dup" || Reflect.has(target, prop),
  });
  entrypointWrappers.add(wrapper);
  return wrapper;
};

/** What `LOADER.load(code)` returns. Disposing it, or terminate(), ends the worker. */
export class BrowserLoadedWorker {
  readonly #core: LoadedCore;

  constructor(code: BrowserWorkerCode, name: string, spawner: WorkerSpawner) {
    this.#core = new LoadedCore(code, name, spawner);
    finalizer.register(this, this.#core, this);
  }

  /** Resolves once the main module has evaluated; rejects if the worker fails or is terminated. */
  whenReady(): Promise<void> {
    return this.#core.whenReady();
  }

  get terminated(): boolean {
    return this.#core.terminated !== null;
  }

  /**
   * Terminates the Worker. Every pending and future call rejects with `error`, by default an
   * "abortIsolate() was called" error (what workerd reports for a killed isolate).
   */
  terminate(reason?: string, error?: Error): void {
    this.#core.terminate(reason, error);
  }

  getEntrypoint<T = any>(name?: string, options?: EntrypointOptions): T {
    return wrapEntrypoint(this, this.#core.main.getEntrypoint(name, options?.props)) as T;
  }

  [Symbol.dispose](): void {
    this.#core.terminate("worker stub disposed", new Error("Worker disposed"));
  }
}

/** `env.LOADER` for the browser. */
export class BrowserWorkerLoader {
  readonly #named = new Map<string, BrowserLoadedWorker>();
  readonly #spawner: WorkerSpawner;
  #counter = 0;

  /** `spawner` decides where the Worker runs; by default it is created in this realm. */
  constructor(options: { spawner?: WorkerSpawner } = {}) {
    this.#spawner = options.spawner ?? spawnLocalWorker;
  }

  load(code: BrowserWorkerCode): BrowserLoadedWorker {
    return new BrowserLoadedWorker(code, `ks-worker-${++this.#counter}`, this.#spawner);
  }

  get(
    name: string,
    getCode: () => BrowserWorkerCode | Promise<BrowserWorkerCode>,
  ): BrowserLoadedWorker {
    const existing = this.#named.get(name);
    if (existing && !existing.terminated) return existing;
    // The Workers callback may be async; load() is synchronous here, so only a sync one works.
    const code = getCode();
    if (code instanceof Promise) {
      throw new TypeError("BrowserWorkerLoader.get supports only a synchronous getCode callback");
    }
    const worker = new BrowserLoadedWorker(code, name, this.#spawner);
    this.#named.set(name, worker);
    return worker;
  }
}
