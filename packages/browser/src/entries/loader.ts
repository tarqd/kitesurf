// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Scenarios for tests/loader.spec.ts. Each runs a tiny worker bundle through BrowserWorkerLoader
// and reports plain data, so the spec only asserts on the results.

import { BrowserWorkerLoader, RpcTarget, type BrowserWorkerCode } from "../loader/index.ts";
import { blobCacheStats, setBlobCacheBudget } from "../loader/transform.ts";

const loader = new BrowserWorkerLoader();

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const ADD_WASM = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100,
  100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11,
]);

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const settle = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    (v) => `resolved:${String(v)}`,
    (e) => `rejected:${message(e)}`,
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scenarios = {
  async esmGraph() {
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import { a } from "./lib/a.js";
          import * as c from "./util/c.js";
          export class Svc extends WorkerEntrypoint {
            graph() { return a() + "|" + c.c; }
            async dyn() {
              const lit = await import("./util/c.js");
              const name = "lib/" + "b.js";
              const comp = await import("./" + name);
              return lit.c + "|" + comp.b;
            }
            async missing() {
              try { await import("./nope.js"); return "loaded"; } catch (e) { return String(e.message); }
            }
          }`,
        "lib/a.js": `import { b } from "./b.js"; import { c } from "../util/c.js"; export const a = () => "a(" + b + "," + c + ")";`,
        "lib/b.js": `export const b = "b";`,
        "util/c.js": `export const c = "c";`,
      },
    };
    const ep = loader.load(code).getEntrypoint<any>("Svc");
    const out = { graph: await ep.graph(), dyn: await ep.dyn(), missing: await ep.missing() };
    ep[Symbol.dispose]();
    return out;
  },

  async moduleKinds() {
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import cjs from "./lib.cjs";
          import text from "./note.txt";
          import json from "./conf.json";
          import data from "./blob.bin";
          import wasmModule from "./add.wasm";
          import viaString from "./plain.js";
          export class Svc extends WorkerEntrypoint {
            inspect() {
              const add = new WebAssembly.Instance(wasmModule).exports.add;
              return {
                cjs: cjs.run(),
                text,
                json,
                dataBytes: Array.from(new Uint8Array(data)),
                wasm: add(40, 2),
                wasmIsModule: wasmModule instanceof WebAssembly.Module,
                viaString,
              };
            }
          }`,
        "lib.cjs": {
          cjs: `const helper = require("./helper.cjs"); const esm = require("./esm.js");
                module.exports = { run() { return helper.name + "+" + esm.value + "+" + typeof exports; } };`,
        },
        "helper.cjs": { cjs: `exports.name = "helper";` },
        "esm.js": { js: `export const value = "esm";` },
        "note.txt": { text: 'hello "text"\nline2' },
        "conf.json": { json: { a: [1, 2, { b: null }], c: "d" } },
        "blob.bin": { data: new Uint8Array([1, 2, 3, 250]).buffer },
        "add.wasm": { wasm: ADD_WASM },
        "plain.js": `export default "plain";`,
      },
    };
    const ep = loader.load(code).getEntrypoint<any>("Svc");
    const out = await ep.inspect();
    ep[Symbol.dispose]();
    // Also: a prebuilt WebAssembly.Module passed straight through.
    const compiled = await WebAssembly.compile(ADD_WASM);
    const ep2 = loader
      .load({
        mainModule: "m.js",
        modules: {
          "m.js": `import { WorkerEntrypoint } from "cloudflare:workers"; import w from "./x.wasm";
            export default class extends WorkerEntrypoint { add(a, b) { return new WebAssembly.Instance(w).exports.add(a, b); } }`,
          "x.wasm": { wasm: compiled },
        },
      })
      .getEntrypoint<any>();
    const prebuilt = await ep2.add(5, 6);
    ep2[Symbol.dispose]();
    return { ...out, prebuilt };
  },

  async propsEnv() {
    class HostApi extends RpcTarget {
      add(a: number, b: number) {
        return a + b;
      }
    }
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            n = 0;
            async describe() {
              this.n++;
              return {
                greeting: this.env.GREETING + " " + this.ctx.props.who,
                nested: this.env.NESTED,
                doubled: await this.env.hostFn(21),
                sum: await this.env.hostApi.add(1, 2),
                freshInstance: this.n,
              };
            }
          }`,
      },
      env: {
        GREETING: "hi",
        NESTED: { list: [1, 2, 3], when: 7 },
        hostFn: (x: number) => x * 2,
        hostApi: new HostApi(),
      },
    };
    const loaded = loader.load(code);
    const a = loaded.getEntrypoint<any>("Svc", { props: { who: "alice" } });
    const b = loaded.getEntrypoint<any>("Svc", { props: { who: "bob" } });
    const out = { a: await a.describe(), a2: await a.describe(), b: await b.describe() };
    a[Symbol.dispose]();
    b[Symbol.dispose]();
    return out;
  },

  async rpcTarget() {
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
          class Counter extends RpcTarget {
            #n = 0;
            increment() { return ++this.#n; }
            get label() { return "counter"; }
          }
          export class Svc extends WorkerEntrypoint {
            makeCounter() { return new Counter(); }
          }`,
      },
    };
    const ep = loader.load(code).getEntrypoint<any>("Svc");
    const counter = await ep.makeCounter();
    const first = await counter.increment();
    const second = await counter.increment();
    const label = await counter.label;
    // Pipelining: call through the unresolved promise.
    const piped = await ep.makeCounter().increment();
    counter[Symbol.dispose]();
    ep[Symbol.dispose]();
    return { first, second, label, piped };
  },

  async callback() {
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            async mapAll(cb, items) {
              const out = [];
              for (const item of items) out.push(await cb(item));
              return out;
            }
            keep(cb) { this.constructor.kept = cb.dup(); }
            async callKept(v) { return await Svc.kept(v); }
          }`,
      },
    };
    const ep = loader.load(code).getEntrypoint<any>("Svc");
    const seen: number[] = [];
    const mapped = await ep.mapAll(
      (n: number) => {
        seen.push(n);
        return n * 10;
      },
      [1, 2, 3],
    );
    ep[Symbol.dispose]();
    return { mapped: Array.from(mapped as number[]), seen };
  },

  async outbound() {
    const seen: string[] = [];
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            async get(url) { const r = await fetch(url); return r.status + ":" + await r.text(); }
            async post(url) {
              const r = await fetch(url, { method: "POST", headers: { "x-test": "1" }, body: "payload" });
              return await r.json();
            }
            natives() {
              return [typeof XMLHttpRequest, typeof WebSocket, typeof EventSource, typeof importScripts];
            }
          }`,
      },
      globalOutbound: {
        async fetch(request: Request) {
          seen.push(`${request.method} ${request.url}`);
          if (request.method === "POST") {
            return Response.json({
              body: await request.text(),
              header: request.headers.get("x-test"),
            });
          }
          return new Response("intercepted " + new URL(request.url).pathname, { status: 218 });
        },
      },
    };
    const ep = loader.load(code).getEntrypoint<any>("Svc");
    const get = await ep.get("https://never.example.invalid/path?q=1");
    const post = await ep.post("https://never.example.invalid/post");
    const natives = await ep.natives();
    ep[Symbol.dispose]();
    return { get, post, natives, seen };
  },

  async abort() {
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint, abortIsolate } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            ping() { return "pong"; }
            hang() { return new Promise(() => {}); }
            die() { abortIsolate("test kill"); }
          }`,
      },
    });
    const ep = loaded.getEntrypoint<any>("Svc");
    const before = await ep.ping();
    const hang = settle(ep.hang());
    await sleep(50);
    const die = settle(ep.die());
    const hangResult = await hang;
    const dieResult = await die;
    const after = await settle(ep.ping());
    return { before, hang: hangResult, die: dieResult, after, terminated: loaded.terminated };
  },

  async parentTerminate() {
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            ping() { return "pong"; }
            hang() { return new Promise(() => {}); }
          }`,
      },
    });
    const ep = loaded.getEntrypoint<any>("Svc");
    await ep.ping();
    const hang = settle(ep.hang());
    await sleep(30);
    loaded.terminate("from parent");
    return { hang: await hang, after: await settle(ep.ping()) };
  },

  async disposeKeepsWorker() {
    const channel = new BroadcastChannel("ks-loader-heartbeat");
    let beats = 0;
    channel.onmessage = () => beats++;
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          const bc = new BroadcastChannel("ks-loader-heartbeat");
          setInterval(() => bc.postMessage(1), 10);
          export class Svc extends WorkerEntrypoint { ping() { return "pong"; } }`,
      },
    });
    const ep = loaded.getEntrypoint<any>("Svc");
    await ep.ping();
    await sleep(100);
    const beatsWhileAlive = beats;
    ep[Symbol.dispose]();
    const atDispose = beats;
    await sleep(100);
    const grewAfterEntrypointDispose = beats - atDispose;
    const again = loaded.getEntrypoint<any>("Svc");
    const pingAgain = await again.ping();
    const terminatedAfterEntrypointDispose = loaded.terminated;
    loaded[Symbol.dispose]();
    await sleep(100);
    const atKill = beats;
    await sleep(150);
    channel.close();
    return {
      beatsWhileAlive,
      grewAfterEntrypointDispose,
      pingAgain,
      terminatedAfterEntrypointDispose,
      grewAfterLoadedDispose: beats - atKill,
      terminated: loaded.terminated,
    };
  },

  async loadFailure() {
    const missing = loader
      .load({
        mainModule: "main.js",
        modules: { "main.js": `import "./gone.js"; export default class {}` },
      })
      .getEntrypoint<any>();
    const unsupported = loader
      .load({
        mainModule: "main.js",
        modules: { "main.js": `import "node:fs"; export default class {}` },
      })
      .getEntrypoint<any>();
    const throws = loader
      .load({
        mainModule: "main.js",
        modules: { "main.js": `throw new Error("boom at eval"); export default class {}` },
      })
      .getEntrypoint<any>();
    return {
      missing: await settle(missing.anything()),
      unsupported: await settle(unsupported.anything()),
      throws: await settle(throws.anything()),
    };
  },
};

const OUTBOUND_ECHO: BrowserWorkerCode["globalOutbound"] = {
  async fetch(request: Request) {
    return new Response("via-outbound " + new URL(request.url).pathname, { status: 218 });
  },
};

const scenarios2 = {
  async lockdown() {
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          const attempt = async (f) => { try { return await f(); } catch (e) { return "err:" + e.name; } };
          const body = async (r) => r.status + ":" + await r.text();
          export class Svc extends WorkerEntrypoint {
            async probe() {
              const url = "https://never.example.invalid/x";
              const out = {};
              out.deleteFetch = await attempt(async () => { delete self.fetch; return await body(await fetch(url)); });
              out.protoFetch = await attempt(async () => body(await WorkerGlobalScope.prototype.fetch.call(self, url)));
              out.redefine = await attempt(async () => {
                Object.defineProperty(self, "fetch", { value: 1, configurable: true });
                return "redefined";
              });
              out.chainFetch = await attempt(async () =>
                body(await Object.getPrototypeOf(Object.getPrototypeOf(globalThis)).fetch.call(globalThis, url)),
              );
              out.protoOwners = [Object.getPrototypeOf(self), Object.getPrototypeOf(Object.getPrototypeOf(self))].filter((p) => Object.hasOwn(p, "fetch") || Object.hasOwn(p, "importScripts") || Object.hasOwn(p, "close")).length;
              out.protoLocation = Object.getOwnPropertyDescriptor(WorkerGlobalScope.prototype, "location");
              out.protoNavigator = Object.getOwnPropertyDescriptor(WorkerGlobalScope.prototype, "navigator");
              out.nativeClose = await attempt(async () => Object.getPrototypeOf(Object.getPrototypeOf(self)).close.call(self));
              out.closeConfigurable = Object.getOwnPropertyDescriptor(self, "close").configurable;
              await attempt(async () => delete self.caches);
              await attempt(async () => delete self.indexedDB);
              out.caches = typeof caches;
              out.indexedDB = typeof indexedDB;
              out.broadcast = typeof BroadcastChannel;
              out.fontFace = typeof FontFace;
              out.wsStream = typeof WebSocketStream;
              out.importScripts = typeof importScripts;
              out.protoCaches = typeof Object.getOwnPropertyDescriptor(WorkerGlobalScope.prototype, "caches")?.value;
              out.protoImportScripts = typeof WorkerGlobalScope.prototype.importScripts;
              return out;
            }
          }`,
      },
      globalOutbound: OUTBOUND_ECHO,
    };
    const loaded = loader.load(code);
    const ep = loaded.getEntrypoint<any>("Svc");
    const routed = await ep.probe();
    loaded.terminate();
    const blocked = loader.load({ ...code, globalOutbound: null }).getEntrypoint<any>("Svc");
    const blockedOut = await blocked.probe();
    return { routed, blockedFetch: blockedOut.deleteFetch, blockedProto: blockedOut.protoFetch };
  },

  async globalsHardening() {
    const source = `
      import { WorkerEntrypoint } from "cloudflare:workers";
      export class Svc extends WorkerEntrypoint {
        probe() {
          const out = {};
          let p = Object.getPrototypeOf(self);
          const owners = [];
          while (p && p !== Object.prototype) {
            for (const k of ["fetch", "importScripts", "close", "location", "navigator"]) {
              if (Object.hasOwn(p, k)) owners.push(k);
            }
            p = Object.getPrototypeOf(p);
          }
          out.owners = owners;
          out.fetchType = typeof fetch;
          out.importScripts = typeof importScripts;
          self.location = "assigned";
          out.locationAssigned = self.location;
          delete self.location;
          out.locationAfterDelete = typeof self.location;
          self.navigator = "assigned";
          out.navigatorAssigned = self.navigator;
          delete self.navigator;
          out.navigatorAfterDelete = typeof self.navigator;
          out.cryptoWritable = Object.getOwnPropertyDescriptor(self, "crypto")?.writable ?? "inherited";
          return out;
        }
      }`;
    const modes = {
      native: undefined,
      routed: OUTBOUND_ECHO,
      blocked: null,
    } as const;
    const out: Record<string, unknown> = {};
    for (const [mode, outbound] of Object.entries(modes)) {
      const loaded = loader.load({
        mainModule: "main.js",
        modules: { "main.js": source },
        globalOutbound: outbound,
      });
      out[mode] = await loaded.getEntrypoint<any>("Svc").probe();
      loaded.terminate();
    }
    return out;
  },

  async deathMessages() {
    const gone = /execution context which hosts this/i;
    const mk = (extra: Partial<BrowserWorkerCode> = {}) =>
      loader.load({
        mainModule: "main.js",
        modules: {
          "main.js": `
            import { WorkerEntrypoint, abortIsolate } from "cloudflare:workers";
            export class Svc extends WorkerEntrypoint {
              ping() { return 1; }
              hang() { return new Promise(() => {}); }
              die() { abortIsolate("x"); }
              nativeClose() { return Object.getPrototypeOf(Object.getPrototypeOf(self)).close.call(self); }
            }`,
        },
        ...extra,
      });
    const matches = async (p: Promise<unknown>) => gone.test(await settle(p));
    const out: Record<string, boolean> = {};
    const terminated = mk();
    const t = terminated.getEntrypoint<any>("Svc");
    await t.ping();
    const pending = matches(t.hang());
    terminated.terminate("x");
    out.terminatePending = await pending;
    out.terminateLater = await matches(t.ping());
    const disposed = mk();
    const d = disposed.getEntrypoint<any>("Svc");
    await d.ping();
    disposed[Symbol.dispose]();
    out.dispose = await matches(d.ping());
    const aborted = mk();
    const a = aborted.getEntrypoint<any>("Svc");
    await a.ping();
    out.abort = await matches(a.die());
    out.abortLater = await matches(a.ping());
    const throws = loader.load({
      mainModule: "main.js",
      modules: { "main.js": `throw new Error("boom");` },
    });
    out.failedStart = await matches(throws.getEntrypoint<any>("X").ping());
    out.failedWhenReady = await matches(throws.whenReady());
    const bypass = mk();
    const b = bypass.getEntrypoint<any>("Svc");
    await b.ping();
    out.nativeCloseBlocked = await Promise.race([
      settle(b.nativeClose()).then((r) => /rejected:.*(not a function|undefined)/.test(r)),
      sleep(1500).then(() => false),
    ]);
    return out;
  },

  async heartbeat() {
    const loaded = loader.load({
      heartbeatMs: 50,
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            ping() { return 1; }
            spin() { for (;;) {} }
          }`,
      },
    });
    const ep = loaded.getEntrypoint<any>("Svc");
    await ep.ping();
    await sleep(300);
    const aliveAfterIdle = loaded.terminated;
    const t0 = performance.now();
    const spin = await Promise.race([settle(ep.spin()), sleep(3000).then(() => "HANG")]);
    return { aliveAfterIdle, spin, elapsed: performance.now() - t0 };
  },

  async evalImportGap(url: string): Promise<string> {
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            async tryImport(url) {
              try { await (0, eval)("import(" + JSON.stringify(url) + ")"); return "loaded"; }
              catch (e) { return "blocked"; }
            }
          }`,
      },
      globalOutbound: OUTBOUND_ECHO,
    });
    return await loaded.getEntrypoint<any>("Svc").tryImport(url);
  },

  async sloppyCjs() {
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import sloppy from "./sloppy.cjs";
          import strict from "./strict.cjs";
          export class Svc extends WorkerEntrypoint {
            async inspect() {
              return { sloppy: { ...sloppy, dyn: undefined }, strict, dyn: await sloppy.dyn(), leaked: typeof globalThis.undeclaredGlobal };
            }
          }`,
        "sloppy.cjs": {
          cjs: `
            undeclaredGlobal = 5;
            var viaWith;
            with ({ w: 7 }) { viaWith = w; }
            // require("./boom.js") in a comment, and in a string: "require('./boom.js')"
            module.exports = {
              assigned: undeclaredGlobal,
              viaWith,
              thisIsExports: this === exports,
              thisIsModuleExports: this === module.exports,
              fnThis: (function () { return this === globalThis; })(),
              dyn: () => import("./esm.js").then((m) => m.value),
            };`,
        },
        "strict.cjs": {
          cjs: `"use strict";
            let r;
            try { undeclaredStrict = 1; r = "no throw"; } catch (e) { r = e.name; }
            module.exports = { r };`,
        },
        "esm.js": `export const value = "esm";`,
        "boom.js": `throw new Error("boom.js must not be evaluated");`,
      },
    };
    const ep = loader.load(code).getEntrypoint<any>("Svc");
    return await ep.inspect();
  },

  async abortFetch() {
    let outboundAborted = false;
    let outboundStarted = 0;
    const code: BrowserWorkerCode = {
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            async slow() {
              const c = new AbortController();
              setTimeout(() => c.abort(), 50);
              try { await fetch("https://x.test/slow", { signal: c.signal }); return "resolved"; }
              catch (e) { return e.name; }
            }
            async pre() {
              try { await fetch("https://x.test/pre", { signal: AbortSignal.abort() }); return "resolved"; }
              catch (e) { return e.name; }
            }
          }`,
      },
      globalOutbound: {
        async fetch(request: Request) {
          outboundStarted++;
          request.signal.addEventListener("abort", () => (outboundAborted = true));
          await sleep(1000);
          return new Response("late");
        },
      },
    };
    const loaded = loader.load(code);
    const ep = loaded.getEntrypoint<any>("Svc");
    await ep.pre();
    const startedAfterPre = outboundStarted;
    const t0 = performance.now();
    const name = await ep.slow();
    const elapsed = performance.now() - t0;
    await sleep(100);
    loaded.terminate();
    return { name, elapsed, outboundAborted, startedAfterPre };
  },

  async selfClose() {
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            ping() { return 1; }
            die() { close(); return new Promise(() => {}); }
          }`,
      },
    });
    const ep = loaded.getEntrypoint<any>("Svc");
    await ep.ping();
    const race = (p: Promise<string>) => Promise.race([p, sleep(1500).then(() => "HANG")]);
    const die = await race(settle(ep.die()));
    const after = await race(settle(ep.ping()));
    return { die, after, terminated: loaded.terminated };
  },

  async entrypointRpc() {
    const mk = () =>
      loader.load({
        mainModule: "main.js",
        modules: {
          "main.js": `
            import { WorkerEntrypoint } from "cloudflare:workers";
            export class Svc extends WorkerEntrypoint {
              ping() { return "pong:" + this.ctx.props.id; }
              async callPeer(peer) { return await peer.ping(); }
              async viaEnv() { return await this.env.peer.ping(); }
            }`,
        },
      });
    const bLoaded = mk();
    const b = bLoaded.getEntrypoint<any>("Svc", { props: { id: "b" } });
    const aLoaded = mk();
    const a = aLoaded.getEntrypoint<any>("Svc", { props: { id: "a" } });
    const viaArg = await a.callPeer(b);
    const stillUsableAfterArg = await b.ping();
    const loadedC = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            async viaEnv() { return await this.env.peer.ping(); }
          }`,
      },
      env: { peer: b },
    });
    const c = loadedC.getEntrypoint<any>("Svc");
    const viaEnv = await c.viaEnv();
    const viaEnvAgain = await c.viaEnv();
    const stillUsableAfterEnv = await b.ping();
    const awaited = await (async () => b)();
    const thenIsHidden = (b as any).then === undefined;
    return {
      viaArg,
      stillUsableAfterArg,
      viaEnv,
      viaEnvAgain,
      stillUsableAfterEnv,
      awaitedPing: await awaited.ping(),
      thenIsHidden,
    };
  },

  async entrypointShapes() {
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint {
            get g() { return "getter:" + this.ctx.props.x; }
            get env2() { return this.env.K; }
            m() { return "method"; }
          }
          export default {
            fetch(request, env, ctx) { return new Response("obj:" + env.K + ":" + ctx.props.x + ":" + new URL(request.url).pathname); },
            other() { return "other"; },
          };`,
      },
      env: { K: "k" },
    });
    const svc = loaded.getEntrypoint<any>("Svc", { props: { x: "p" } });
    const getter = await svc.g;
    const env2 = await svc.env2;
    const method = await svc.m();
    const obj = loaded.getEntrypoint<any>(undefined, { props: { x: "q" } });
    const res = await obj.fetch(new Request("https://h.test/path"));
    return { getter, env2, method, fetchText: await res.text(), other: await obj.other() };
  },

  async jsonProto() {
    const value = JSON.parse('{"__proto__":{"polluted":1},"a":2}');
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import conf from "./conf.json" with { type: "json" };
          export class Svc extends WorkerEntrypoint {
            inspect() {
              return {
                keys: Object.keys(conf),
                protoIsObject: Object.getPrototypeOf(conf) === Object.prototype,
                ownProto: JSON.stringify(Object.getOwnPropertyDescriptor(conf, "__proto__")?.value),
                polluted: conf.polluted ?? null,
              };
            }
          }`,
        "conf.json": { json: value },
      },
    });
    return await loaded.getEntrypoint<any>("Svc").inspect();
  },

  async readiness() {
    const t0 = performance.now();
    const slow = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          self.postMessage({ type: "ks-ready" });
          self.postMessage(null);
          self.postMessage(undefined);
          self.postMessage("ks-ready");
          await new Promise((r) => setTimeout(r, 300));
          export class Svc extends WorkerEntrypoint { ping() { return 1; } }`,
      },
    });
    await slow.whenReady();
    const slowMs = performance.now() - t0;
    const ok = await slow.getEntrypoint<any>("Svc").ping();
    const failing = loader.load({
      mainModule: "main.js",
      modules: { "main.js": `throw new Error("boom at eval");` },
    });
    const failed = await settle(failing.whenReady());
    const hanging = loader.load({
      mainModule: "main.js",
      modules: { "main.js": `await new Promise(() => {}); export default class {}` },
    });
    const pending = settle(hanging.whenReady());
    await sleep(50);
    hanging.terminate("test");
    const terminated = await pending;
    const afterTerminate = await settle(hanging.whenReady());
    const missing = await settle(
      loader
        .load({ mainModule: "main.js", modules: { "main.js": `import "./gone.js";` } })
        .whenReady(),
    );
    return { slowMs, ok, failed, terminated, afterTerminate, missing };
  },

  async resolution() {
    const dup = await settle(
      loader
        .load({
          mainModule: "a.js",
          modules: { "a.js": "export default 1", "./a.js": "export default 2" },
        })
        .whenReady(),
    );
    const blobName = "blob:https://e.test/a//b.js";
    const dataName = "data:text/javascript,export const v = 7";
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import b from ${JSON.stringify(blobName)};
          import { v } from ${JSON.stringify(dataName)};
          export class Svc extends WorkerEntrypoint { get() { return b + ":" + v; } }`,
        [blobName]: `export default "blob";`,
        [dataName]: `export const v = 7;`,
      },
    });
    return { dup, urlLike: await loaded.getEntrypoint<any>("Svc").get() };
  },

  async blobCache() {
    // Distinct text per test run so earlier scenarios' blobs cannot interfere.
    const tag = String(Math.random());
    const big = `export const filler = ${JSON.stringify(tag + "x".repeat(2000))};`;
    const code = (): BrowserWorkerCode => ({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import { filler } from "./big.js";
          import conf from "./conf.json";
          export class Svc extends WorkerEntrypoint { len() { return filler.length + conf.n; } }`,
        "big.js": big,
        "conf.json": { json: { n: 1 } },
      },
    });
    setBlobCacheBudget(32 * 1024 * 1024);
    const base = blobCacheStats();
    const first = loader.load(code());
    await first.whenReady();
    const afterFirst = blobCacheStats();
    const second = loader.load(code());
    await second.whenReady();
    const afterSecond = blobCacheStats();
    const len = await second.getEntrypoint<any>("Svc").len();
    first.terminate();
    second.terminate();
    const idleAfter = blobCacheStats();
    // A third load hits the idle blobs again.
    const third = loader.load(code());
    await third.whenReady();
    const afterThird = blobCacheStats();
    third.terminate();
    setBlobCacheBudget(0);
    const evicted = blobCacheStats();
    setBlobCacheBudget(32 * 1024 * 1024);
    return {
      createdFirst: afterFirst.created - base.created,
      createdSecond: afterSecond.created - afterFirst.created,
      createdThird: afterThird.created - idleAfter.created,
      liveWhileShared: afterSecond.live - base.live,
      liveBaseline: base.live,
      idleAfter: idleAfter.idle,
      liveAfterEvict: evicted.live,
      idleAfterEvict: evicted.idle,
      revokedByEvict: evicted.revoked - afterThird.revoked,
      len,
    };
  },

  async dataTransfer() {
    const source = new Uint8Array([9, 8, 7]);
    const loaded = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `
          import { WorkerEntrypoint } from "cloudflare:workers";
          import data from "./b.bin";
          export class Svc extends WorkerEntrypoint { bytes() { return Array.from(new Uint8Array(data)); } }`,
        "b.bin": { data: source },
      },
    });
    const bytes = await loaded.getEntrypoint<any>("Svc").bytes();
    return {
      bytes: Array.from(bytes as number[]),
      callerLength: source.byteLength,
      bufferLength: source.buffer.byteLength,
    };
  },
};

declare global {
  interface Window {
    __loaderTests: typeof scenarios & typeof scenarios2;
  }
}
window.__loaderTests = { ...scenarios, ...scenarios2 };
const statusEl = document.getElementById("status");
if (statusEl) statusEl.textContent = "ready";
