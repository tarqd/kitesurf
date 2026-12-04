// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The worker-side runtime of the browser loader. The loader rewrites every `cloudflare:workers`
// import to a blob: URL of this module (bundled to a string by the `?worker-text` build plugin).
// Evaluating it blocks (top-level await) until the parent's init message arrives, then opens the
// capnweb session, loads `env` and routes fetch, so user modules run only after all of that.

import { RpcSession, RpcTarget, type RpcStub } from "capnweb";
import { PortTransport } from "../loader/port-transport.ts";
import { resolveModuleName } from "../loader/resolve.ts";
import type {
  BrowserExecutionContext,
  KsInitMessage,
  KsWorkerMessage,
} from "../loader/protocol.ts";

export { RpcTarget };

const scope = globalThis as unknown as Record<string, any>;

/** Live `env` of this worker; filled before any user module evaluates. */
export const env: Record<string, any> = {};
/** Placeholder for ctx.exports (loopback bindings); empty in the browser. */
export const exports: Record<string, unknown> = {};

const pendingWork = new Set<Promise<unknown>>();
export const waitUntil = function (promise: Promise<unknown>): void {
  const tracked = Promise.resolve(promise).catch(() => {});
  pendingWork.add(tracked);
  void tracked.then(() => pendingWork.delete(tracked));
};

/**
 * Base class of loaded entrypoints. Unlike workerd, instances are only created by this shim:
 * once per RPC call, with `ctx.props` from getEntrypoint.
 */
export class WorkerEntrypoint<Env = any, Props = any> extends RpcTarget {
  protected ctx: BrowserExecutionContext<Props>;
  protected env: Env;
  constructor(ctx: BrowserExecutionContext<Props>, env: Env) {
    super();
    this.ctx = ctx;
    this.env = env;
  }
}

class IsolateAbortedError extends Error {
  constructor(reason: string) {
    super(`abortIsolate() was called${reason ? `: ${reason}` : ""}`);
    this.name = "IsolateAbortedError";
  }
}

/**
 * Asks the parent to terminate this Worker, then stops local execution. workerd kills the
 * isolate without unwinding; a browser worker cannot, so the call throws to cut off sync code.
 */
export const abortIsolate = function (reason?: unknown): void {
  const text =
    reason instanceof Error ? reason.message : reason === undefined ? "" : String(reason);
  const message: KsWorkerMessage = { type: "ks-abort", reason: text };
  scope.postMessage(message);
  try {
    scope.close();
  } catch {}
  throw new IsolateAbortedError(text);
};

const init = await new Promise<KsInitMessage>((resolve) => {
  scope.onmessage = (event: MessageEvent) => {
    if (event.data && event.data.type === "ks-init") {
      scope.onmessage = null;
      resolve(event.data as KsInitMessage);
    }
  };
});

let resolveMain!: (ns: Record<string, unknown>) => void;
const mainReady = new Promise<Record<string, unknown>>((resolve) => {
  resolveMain = resolve;
});

/** Called by the generated entry module once the main module has evaluated. */
export const __ksBoot = function (mainNamespace: Record<string, unknown>): void {
  resolveMain(mainNamespace);
  const ready: KsWorkerMessage = { type: "ks-ready" };
  scope.postMessage(ready);
};

export const __ksWasm = function (name: string): WebAssembly.Module {
  return init.wasm[name]!;
};
export const __ksData = function (name: string): ArrayBuffer {
  return init.data[name]!;
};

const moduleUrls = init.modules;
const hasModule = (name: string): boolean => Object.prototype.hasOwnProperty.call(moduleUrls, name);

/** Runtime import(): resolves like a static import from `importer` against the module map. */
export const __ksDI = function (importer: string) {
  return function (spec: unknown): Promise<unknown> {
    const specifier = String(spec);
    if (specifier === "cloudflare:workers") return import(import.meta.url);
    const name = resolveModuleName(importer, specifier, hasModule);
    if (name === null) {
      return Promise.reject(new TypeError(`Module not found: ${specifier} (from ${importer})`));
    }
    return import(/* @vite-ignore */ moduleUrls[name]!);
  };
};

const blockedGlobals = [
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "WebTransport",
  "importScripts",
  "Worker",
  "SharedWorker",
];

const blockNetwork = function (): void {
  for (const name of blockedGlobals) {
    try {
      Object.defineProperty(scope, name, { value: undefined, configurable: true, writable: true });
    } catch {}
  }
};

// A browser worker's global inherits getter-only accessors (`location`, `navigator`, ...) that
// workerd's global lacks, so page code assigning them would throw. Shadow each with a writable
// own data property holding its current value.
const makeInheritedAccessorsWritable = function (): void {
  let proto: object | null = Object.getPrototypeOf(scope);
  while (proto && proto !== Object.prototype) {
    for (const key of Reflect.ownKeys(proto)) {
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc?.get || desc.set || Object.hasOwn(scope, key)) continue;
      try {
        const value: unknown = Reflect.get(scope, key);
        Object.defineProperty(scope, key, { value, writable: true, configurable: true });
      } catch {}
    }
    proto = Object.getPrototypeOf(proto);
  }
};

class WorkerMain extends RpcTarget {
  async getEntrypoint(name: string | undefined, props: unknown): Promise<RpcTarget> {
    const ns = await mainReady;
    const exportName = name ?? "default";
    const Cls = ns[exportName];
    if (typeof Cls !== "function") {
      throw new TypeError(`Main module has no entrypoint class named "${exportName}"`);
    }
    return makeDispatcher(Cls as new (ctx: unknown, env: unknown) => object, props);
  }
}

const methodNames = function (cls: { prototype: object }): string[] {
  const names = new Set<string>();
  let proto: object | null = cls.prototype;
  while (proto && proto !== WorkerEntrypoint.prototype && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor") continue;
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (desc && typeof desc.value === "function") names.add(key);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return [...names];
};

// workerd constructs a fresh entrypoint instance for each RPC call; so does this dispatcher.
const makeDispatcher = function (
  Cls: new (ctx: unknown, env: unknown) => object,
  props: unknown,
): RpcTarget {
  class Dispatcher extends RpcTarget {}
  for (const method of methodNames(Cls)) {
    Object.defineProperty(Dispatcher.prototype, method, {
      configurable: true,
      writable: true,
      value: function (...args: unknown[]) {
        const ctx: BrowserExecutionContext = {
          props,
          exports,
          waitUntil,
          passThroughOnException() {},
        };
        const instance = new Cls(ctx, env) as Record<string, (...a: unknown[]) => unknown>;
        return instance[method]!(...args);
      },
    });
  }
  return new Dispatcher();
};

interface ParentApi {
  getEnv(): Promise<Record<string, unknown>>;
  fetch(request: Request): Promise<Response>;
}

const transport = new PortTransport(init.port);
const session = new RpcSession<any>(transport, new WorkerMain());
const parent = session.getRemoteMain() as unknown as RpcStub<any> & ParentApi;

Object.assign(env, await parent.getEnv());
makeInheritedAccessorsWritable();

if (init.outbound === "routed") {
  scope.fetch = async function (input: RequestInfo | URL, reqInit?: RequestInit) {
    return await parent.fetch(new Request(input, reqInit));
  };
  blockNetwork();
} else if (init.outbound === "blocked") {
  scope.fetch = function () {
    return Promise.reject(new TypeError("Network access is disabled (globalOutbound is null)"));
  };
  blockNetwork();
}
