// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Raw MessagePort protocol between the engine (client.ts) and the isolate host document (host.ts).
// Nothing here is capnweb: it carries only worker lifecycle. The worker's own RPC session port
// and control port travel as transferables, so after spawn the engine talks to the worker
// directly and the iframe only owns the Worker object.

import type { BrowserWorkerCode, KsInitMessage } from "../loader/protocol.ts";

/** A module entry as sent: `{wasm: Module}` cannot cross agent clusters, so it is named. */
export type WireModule = BrowserWorkerCode["modules"][string] | { wasmRef: string };

/** The cloneable part of BrowserWorkerCode. */
export interface WireCode {
  mainModule: string;
  modules: Record<string, WireModule>;
}

export type EngineToHost =
  | {
      t: "spawn";
      id: number;
      name: string;
      code: WireCode;
      outbound: KsInitMessage["outbound"];
      heartbeatMs: number;
      /** Moved into the worker's init message. */
      port: MessagePort;
    }
  | { t: "kill"; id: number }
  | { t: "wasm"; key: string; bytes: ArrayBuffer }
  | { t: "wasm-failed"; key: string; message: string };

export type HostToEngine =
  | { t: "hello" }
  | { t: "spawned"; id: number; ctl: MessagePort }
  | { t: "spawn-failed"; id: number; message: string }
  | { t: "worker-error"; id: number; text: string }
  | { t: "need-wasm"; key: string };

/** The window message that hands the isolate host its port. */
export const PORT_MESSAGE = "ks-isolate-port";
