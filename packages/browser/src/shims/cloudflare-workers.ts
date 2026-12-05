// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The worker-side runtime of the browser loader, bundled to a string by `?worker-text` and
// imported as `cloudflare:workers`. The bootstrap (loader/bootstrap.ts) calls `__ksStart` before
// it imports the main module, so user code runs after the session, `env` and lockdown exist.

import { RpcSession, RpcTarget, type RpcStub } from "capnweb";
import { PortTransport } from "../loader/port-transport.ts";
import { resolveModuleName } from "../loader/resolve.ts";
import type {
  BrowserExecutionContext,
  KsControlMessage,
  KsInitMessage,
} from "../loader/protocol.ts";

export { RpcTarget };

const scope: Record<string, any> = globalThis as typeof globalThis & Record<string, any>;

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

// Set by __ksStart. The control port and importScripts are module-private: loaded code cannot
// reach them, which is why readiness and abort travel there and not over Worker.postMessage.
let init: KsInitMessage | undefined;
let ctl: MessagePort | undefined;
let nativeImportScripts: ((...urls: string[]) => void) | undefined;
const nativeClose = scope.close as (() => void) | undefined;

const startHeartbeat = function (intervalMs: number): void {
  if (intervalMs > 0) setInterval(() => sendControl({ type: "hb" }), intervalMs);
};

const sendControl = function (message: KsControlMessage): void {
  try {
    ctl?.postMessage(message);
  } catch {}
};

/**
 * Asks the parent to terminate this Worker, then stops local execution. workerd kills the
 * isolate without unwinding; a browser worker cannot, so the call throws to cut off sync code.
 */
export const abortIsolate = function (reason?: unknown): void {
  const text =
    reason instanceof Error ? reason.message : reason === undefined ? "" : String(reason);
  sendControl({ type: "abort", reason: text });
  try {
    nativeClose?.call(scope);
  } catch {}
  throw new IsolateAbortedError(text);
};

let resolveMain!: (ns: Record<string, unknown>) => void;
const mainReady = new Promise<Record<string, unknown>>((resolve) => {
  resolveMain = resolve;
});

export const __ksWasm = function (name: string): WebAssembly.Module {
  return init!.wasm[name]!;
};
export const __ksData = function (name: string): ArrayBuffer {
  return init!.data[name]!;
};

const hasModule = (name: string): boolean =>
  init !== undefined && Object.prototype.hasOwnProperty.call(init.modules, name);

/** Runtime import(): resolves like a static import from `importer` against the module map. */
export const __ksDI = function (importer: string): (spec: unknown) => Promise<unknown> {
  return function (spec: unknown): Promise<unknown> {
    const specifier = String(spec);
    if (specifier === "cloudflare:workers") return import(import.meta.url);
    const name = resolveModuleName(importer, specifier, hasModule);
    if (name === null) {
      return Promise.reject(new TypeError(`Module not found: ${specifier} (from ${importer})`));
    }
    return import(/* @vite-ignore */ init!.modules[name]!);
  };
};

// The sloppy-mode factory of CJS module `name`: its body is a classic script run by importScripts
// (so no `eval`, and a CSP without unsafe-eval is fine). The script hands the factory to a
// one-shot global that exists only for that synchronous call.
export const __ksCjs = function (name: string): (this: unknown, ...args: unknown[]) => unknown {
  const url = init?.classic[name];
  if (url === undefined || nativeImportScripts === undefined) {
    throw new Error(`No classic script for CJS module "${name}"`);
  }
  let factory: unknown;
  Object.defineProperty(scope, "__ksReg", {
    value: (f: unknown) => void (factory = f),
    configurable: true,
    writable: true,
  });
  try {
    nativeImportScripts.call(scope, url);
  } finally {
    delete scope.__ksReg;
  }
  if (typeof factory !== "function") throw new Error(`CJS module "${name}" did not register`);
  return factory as (this: unknown, ...args: unknown[]) => unknown;
};

// Names where a browser worker differs from workerd and could reach the network or other
// same-origin contexts. In a locked mode (globalOutbound set) they are erased outright, so
// PageScript's own fakes (fake-indexeddb, BroadcastChannel, FontFace) install in their place.
const networkBlockedGlobals = [
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "EventSource",
  "WebTransport",
  "Worker",
  "SharedWorker",
  // new FontFace(family, "url(...)").load() fetches.
  "FontFace",
  // Cross-context channels into the parent page (a blob worker has the page's origin).
  "BroadcastChannel",
  // Cache.add(url) fetches; indexedDB would share the page's persistent storage.
  "caches",
  "indexedDB",
];

// Getter-only accessors whose native value leaks the host (blob origin, real user agent). They
// are removed from the prototype, so no `getOwnPropertyDescriptor(proto, k).get.call(self)` or
// `delete self[k]` brings the native one back.
const hostLeakingAccessors = new Set(["location", "navigator"]);

// WorkerNavigator members that reach state every worker of the isolate host's origin shares. The
// frame has a real origin, so (unlike under an opaque one) all of them exist: a lock held by one
// page is visible to another, and OPFS is one directory. Erased in the locked modes, with
// indexedDB, caches and BroadcastChannel above.
const sharedNavigatorState = ["locks", "storage", "serviceWorker"];

const eraseSharedNavigatorState = function (): void {
  const proto: object | null = Object.getPrototypeOf(Reflect.get(scope, "navigator"));
  if (!proto) return;
  for (const name of sharedNavigatorState) {
    try {
      if (!Reflect.deleteProperty(proto, name)) {
        Object.defineProperty(proto, name, { value: undefined, writable: false });
      }
    } catch {}
  }
};

const protoHolders = function (name: string): object[] {
  const holders: object[] = [];
  let proto: object | null = Object.getPrototypeOf(scope);
  while (proto && proto !== Object.prototype) {
    if (Object.hasOwn(proto, name)) holders.push(proto);
    proto = Object.getPrototypeOf(proto);
  }
  return holders;
};

// Removes `name` from every prototype in the global's chain (all are configurable per WebIDL);
// a property that refuses deletion is neutered instead.
const removeFromPrototypes = function (name: string): void {
  for (const holder of protoHolders(name)) {
    try {
      if (Reflect.deleteProperty(holder, name)) continue;
      Object.defineProperty(holder, name, { value: undefined, writable: false });
    } catch {}
  }
};

const eraseEverywhere = function (name: string): void {
  removeFromPrototypes(name);
  try {
    if (Reflect.deleteProperty(scope, name)) return;
    Object.defineProperty(scope, name, { value: undefined, writable: true });
  } catch {}
};

// Gives the global an own `name` holding `value` and removes every prototype copy, so the native
// one is unreachable. With `lock` the own property cannot be deleted or redefined either.
const replaceEverywhere = function (name: string, value: unknown, lock: boolean): void {
  removeFromPrototypes(name);
  try {
    Object.defineProperty(scope, name, {
      value,
      writable: true,
      configurable: !lock,
      enumerable: false,
    });
  } catch {}
};

// Keeps an operation the page may still use (native mode's fetch) as an own property.
const moveToOwn = function (name: string): void {
  if (!Object.hasOwn(scope, name) && protoHolders(name).length > 0) {
    replaceEverywhere(name, Reflect.get(scope, name), false);
  } else {
    removeFromPrototypes(name);
  }
};

// A browser worker's global inherits getter-only accessors (`location`, `navigator`, ...) that
// workerd's global lacks, so page code assigning them would throw. Shadow each with a writable
// own data property holding its current value; the host-leaking ones leave the prototype too.
// `crypto` stays an inherited accessor, as in Chrome.
const makeInheritedAccessorsWritable = function (): void {
  let proto: object | null = Object.getPrototypeOf(scope);
  while (proto && proto !== Object.prototype) {
    for (const key of Reflect.ownKeys(proto)) {
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc?.get || desc.set || key === "crypto") continue;
      try {
        if (!Object.hasOwn(scope, key)) {
          const value: unknown = Reflect.get(scope, key);
          Object.defineProperty(scope, key, { value, writable: true, configurable: true });
        }
        if (typeof key === "string" && hostLeakingAccessors.has(key))
          Reflect.deleteProperty(proto, key);
      } catch {}
    }
    proto = Object.getPrototypeOf(proto);
  }
};

// PageScript falls back to boa when native eval throws workerd's EvalError, matching this text.
// Under a CSP without 'unsafe-eval' Chromium throws its own wording, so it would not fall back.
const CODEGEN_BLOCKED = "Code generation from strings disallowed for this context";

// Where the isolate host's CSP forbids V8 code generation, replaces eval and the Function
// constructors with ones that throw workerd's error. Where code generation works, changes
// nothing. The probe is itself a violation, so a blocked start logs one CSP error in the frame's
// console; no API reports the policy without tripping it.
const normalizeBlockedCodegen = function (): void {
  try {
    new Function("");
    return;
  } catch {}
  const blocked = function (): never {
    throw new EvalError(CODEGEN_BLOCKED);
  };
  // The stubs carry the natives' names and lengths, which scripts read to tell them apart.
  const named = function <T extends object>(fn: T, name: string): T {
    Object.defineProperty(fn, "name", { value: name, configurable: true });
    Object.defineProperty(fn, "length", { value: 1, configurable: true });
    return fn;
  };
  const stubFor = function (proto: object, name: string): Function {
    const stub = named(function (): never {
      return blocked();
    }, name);
    Object.defineProperty(stub, "prototype", { value: proto });
    Object.defineProperty(proto, "constructor", {
      value: stub,
      writable: true,
      configurable: true,
    });
    return stub;
  };
  const functionProtos = [
    Function.prototype,
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ];
  const stubs = functionProtos.map((proto, index) =>
    stubFor(
      proto,
      ["Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction"][index]!,
    ),
  );
  Object.defineProperty(scope, "Function", { value: stubs[0], writable: true, configurable: true });
  Object.defineProperty(scope, "eval", {
    value: named(function (source: unknown): unknown {
      return typeof source === "string" ? blocked() : source;
    }, "eval"),
    writable: true,
    configurable: true,
  });
};

// PageScript imports baked modules via `new AsyncFunction("spec", "return await import(spec);")`,
// whose native import() cannot see the module map and which CSP blocks. This answers that idiom
// with a module-map resolver once, before page JS runs, then restores the native constructor so
// page code never gets the resolver. Every other body goes to the native constructor.
const routeDynamicImportIdiom = function (): void {
  const proto = Object.getPrototypeOf(async function () {});
  const Previous = proto.constructor as new (...args: string[]) => unknown;
  const resolve = __ksDI("");
  const Patched = function (this: unknown, ...args: string[]): unknown {
    if (
      args.length === 2 &&
      args[0] === "spec" &&
      /^return await import\(spec\);?$/.test(args[1]!)
    ) {
      Object.defineProperty(proto, "constructor", {
        value: Previous,
        writable: true,
        configurable: true,
      });
      return async (spec: unknown): Promise<unknown> => await resolve(spec);
    }
    return Reflect.construct(Previous, args);
  };
  Object.defineProperty(Patched, "name", { value: Previous.name, configurable: true });
  Object.defineProperty(Patched, "length", { value: 1, configurable: true });
  Object.defineProperty(Patched, "prototype", { value: proto });
  Object.defineProperty(proto, "constructor", {
    value: Patched,
    writable: true,
    configurable: true,
  });
};

// A worker that is not a secure context lacks crypto.randomUUID and crypto.subtle. The isolate
// host's frame is one (https, or localhost in development), so this only backs up a loader used
// from an insecure page; randomUUID has a faithful fallback, subtle has none.
const polyfillRandomUUID = function (): void {
  if (typeof crypto.randomUUID === "function") return;
  Object.defineProperty(Object.getPrototypeOf(crypto), "randomUUID", {
    configurable: true,
    writable: true,
    value: function randomUUID(): string {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
};

const STANDARD_HANDLERS = new Set([
  "fetch",
  "scheduled",
  "queue",
  "email",
  "tail",
  "trace",
  "test",
]);

class WorkerMain extends RpcTarget {
  async getEntrypoint(name: string | undefined, props: unknown): Promise<RpcTarget> {
    const ns = await mainReady;
    const exportName = name ?? "default";
    const exported = ns[exportName];
    if (typeof exported === "function") {
      return makeDispatcher(exported as new (ctx: unknown, env: unknown) => object, props);
    }
    // `export default { fetch(request, env, ctx) {} }`: workerd's ExportedHandler form.
    if (typeof exported === "object" && exported !== null)
      return makeHandlerDispatcher(exported, props);
    throw new TypeError(`Main module has no entrypoint class named "${exportName}"`);
  }
}

const memberNames = function (cls: { prototype: object }) {
  const methods = new Set<string>();
  const getters = new Set<string>();
  let proto: object | null = cls.prototype;
  while (proto && proto !== WorkerEntrypoint.prototype && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor") continue;
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc) continue;
      if (typeof desc.value === "function") methods.add(key);
      else if (desc.get) getters.add(key);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return { methods: [...methods], getters: [...getters] };
};

const makeContext = function (props: unknown): BrowserExecutionContext {
  return { props, exports, waitUntil, passThroughOnException() {} };
};

// workerd constructs a fresh entrypoint instance for each RPC call; so does this dispatcher.
// Getters are read on a fresh instance too, so `await stub.prop` works as in workerd.
const makeDispatcher = function (
  Cls: new (ctx: unknown, env: unknown) => object,
  props: unknown,
): RpcTarget {
  class Dispatcher extends RpcTarget {}
  const { methods, getters } = memberNames(Cls);
  for (const method of methods) {
    Object.defineProperty(Dispatcher.prototype, method, {
      configurable: true,
      writable: true,
      value: function (...args: unknown[]) {
        const instance = new Cls(makeContext(props), env) as Record<
          string,
          (...a: unknown[]) => unknown
        >;
        return instance[method]!(...args);
      },
    });
  }
  for (const getter of getters) {
    Object.defineProperty(Dispatcher.prototype, getter, {
      configurable: true,
      get() {
        const instance = new Cls(makeContext(props), env) as Record<string, unknown>;
        return instance[getter];
      },
    });
  }
  return new Dispatcher();
};

const makeHandlerDispatcher = function (handler: object, props: unknown): RpcTarget {
  class Dispatcher extends RpcTarget {}
  for (const key of Object.keys(handler)) {
    const fn = (handler as Record<string, unknown>)[key];
    if (typeof fn !== "function") continue;
    Object.defineProperty(Dispatcher.prototype, key, {
      configurable: true,
      writable: true,
      value: function (...args: unknown[]) {
        if (STANDARD_HANDLERS.has(key)) args.push(env, makeContext(props));
        return fn.apply(handler, args);
      },
    });
  }
  return new Dispatcher();
};

interface ParentApi {
  getEnv(): Promise<Record<string, unknown>>;
  fetch(request: Request, id: number): Promise<Response>;
  abortFetch(id: number): Promise<void>;
}

const abortReason = function (signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
};

// A view of `init` with some members overridden. It is a Proxy because PageScript passes a
// get-only Proxy over an empty target, which a spread would read as empty.
const withMembers = function (init: RequestInit | undefined, members: object): RequestInit {
  return new Proxy(init ?? {}, {
    get: (target, key) =>
      Object.hasOwn(members, key) ? Reflect.get(members, key) : Reflect.get(target, key, target),
    has: (target, key) =>
      Object.hasOwn(members, key) ? Reflect.get(members, key) !== undefined : key in target,
  });
};

// `referrer` and `referrerPolicy` are dropped as workerd ignores them, and a blob: worker rejects a
// relative referrer. clone() keeps the subclass for PageScript's referrer state. `mode` stays
// native, so page code sees "no-cors".
const installReferrerAgnosticRequest = function (): void {
  const NativeRequest: typeof Request = Reflect.get(scope, "Request");
  const ReferrerAgnosticRequest = class Request extends NativeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      if (init && typeof init === "object") {
        init = withMembers(init, { referrer: undefined, referrerPolicy: undefined });
      }
      super(input, init);
    }
    // A native clone() returns a plain native Request. Keep it a subclass instance so PageScript's
    // per-instance referrer state and prototype accessors still apply to the copy.
    clone(): Request {
      const copy = super.clone();
      Object.setPrototypeOf(copy, ReferrerAgnosticRequest.prototype);
      return copy;
    }
  };
  Object.defineProperty(ReferrerAgnosticRequest, Symbol.hasInstance, {
    value: (value: unknown): boolean => value instanceof NativeRequest,
  });
  replaceEverywhere("Request", ReferrerAgnosticRequest, false);
};

const makeRoutedFetch = function (parent: ParentApi) {
  let seq = 0;
  return async function fetch(input: RequestInfo | URL, reqInit?: RequestInit): Promise<Response> {
    // A browser Request in mode "no-cors" silently drops every non-safelisted header, which
    // PageScript's x-kitesurf-* headers are; workerd ignores the mode. The transport Request
    // therefore always uses "cors" (the page's own Request keeps its mode).
    const request = new Request(input, withMembers(reqInit, { mode: "cors" }));
    const signal = request.signal;
    if (signal.aborted) throw abortReason(signal);
    const id = ++seq;
    const call = parent.fetch(request, id);
    return await new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        // Reject locally at once, then tell the parent so it aborts the outbound request.
        reject(abortReason(signal));
        parent.abortFetch(id).then(
          () => {},
          () => {},
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      call.then(
        (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };
};

/**
 * Starts the shim: called once by the bootstrap with the init message and the real
 * importScripts. Returns the function that publishes the main module namespace.
 */
export const __ksStart = async function (
  message: KsInitMessage,
  importScripts: (...urls: string[]) => void,
): Promise<(ns: Record<string, unknown>) => void> {
  if (init !== undefined) throw new Error("The shim is already started");
  init = message;
  ctl = message.ctl;
  nativeImportScripts = importScripts;

  // Everything below is synchronous and runs before any user module is imported.
  // self.close() would end the worker without telling the parent, hanging every call.
  const close = function close(): void {
    sendControl({ type: "abort", reason: "self.close() was called" });
    try {
      nativeClose?.call(scope);
    } catch {}
  };
  replaceEverywhere("close", close, true);
  eraseEverywhere("importScripts");
  // Chromium's worker global has a native requestAnimationFrame that throws NotSupportedError.
  // PageScript installs its own only when none is a function, so the native one must go.
  eraseEverywhere("requestAnimationFrame");
  eraseEverywhere("cancelAnimationFrame");
  makeInheritedAccessorsWritable();
  normalizeBlockedCodegen();
  routeDynamicImportIdiom();
  polyfillRandomUUID();

  const transport = new PortTransport(message.port);
  const session = new RpcSession<ParentApi>(transport, new WorkerMain());
  const parent: RpcStub<ParentApi> = session.getRemoteMain();

  // The isolate host document's CSP (see scripts/serve.mjs) is the real boundary: a native
  // `(0, eval)('import("https://...")')` is reachable without it. This lockdown backs it up.
  if (message.outbound === "native") {
    moveToOwn("fetch");
  } else {
    for (const name of networkBlockedGlobals) eraseEverywhere(name);
    eraseSharedNavigatorState();
    const locked =
      message.outbound === "routed"
        ? makeRoutedFetch(parent)
        : function fetch(): Promise<Response> {
            return Promise.reject(
              new TypeError("Network access is disabled (globalOutbound is null)"),
            );
          };
    replaceEverywhere("fetch", locked, true);
  }
  installReferrerAgnosticRequest();
  startHeartbeat(message.heartbeatMs);

  Object.assign(env, await parent.getEnv());
  return resolveMain;
};
