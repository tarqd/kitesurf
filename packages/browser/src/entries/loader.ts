// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Scenarios for tests/loader.spec.ts. Each runs a tiny worker bundle through BrowserWorkerLoader
// and reports plain data, so the spec only asserts on the results.

import { BrowserWorkerLoader, RpcTarget, type BrowserWorkerCode } from "../loader/index.ts";

const loader = new BrowserWorkerLoader();

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const ADD_WASM = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100,
  100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11,
]);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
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
        "note.txt": { text: "hello \"text\"\nline2" },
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
    const mapped = await ep.mapAll((n: number) => {
      seen.push(n);
      return n * 10;
    }, [1, 2, 3]);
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
            return Response.json({ body: await request.text(), header: request.headers.get("x-test") });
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

  async disposeTerminates() {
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
    await sleep(100);
    const atDispose = beats;
    await sleep(200);
    channel.close();
    return { beatsWhileAlive, grewAfterDispose: beats - atDispose, terminated: loaded.terminated };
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

declare global {
  interface Window {
    __loaderTests: typeof scenarios;
  }
}
window.__loaderTests = scenarios;
const statusEl = document.getElementById("status");
if (statusEl) statusEl.textContent = "ready";
