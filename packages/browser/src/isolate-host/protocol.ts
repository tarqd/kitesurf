// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Raw MessagePort protocol between the engine (client.ts) and the isolate host (host.ts): worker
// lifecycle only, since each worker's RPC and control ports travel as transferables. The engine
// pings, and the host kills every worker after MISSED_PINGS silent intervals.

import type { KsInitMessage, ModuleSource } from "../loader/protocol.ts";

/**
 * A source text interned per port: the first spawn sends `text` with a new `textRef`, later ones
 * only the ref. The host keeps text and hash until the engine says to `forget` the ref.
 */
export interface WireText {
  /** How the host rebuilds the module: `js` is also a bare string. */
  kind: "js" | "cjs" | "text";
  textRef: number;
  text?: string;
}

/**
 * A module entry as sent: `{wasm: Module}` cannot cross agent clusters, so it is named, and a
 * long source string is interned (a short one goes as is).
 */
export type WireModule = ModuleSource | { wasmRef: string } | WireText;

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
      /** Text refs the engine dropped; the host drops them after reading this message's refs. */
      forget?: number[];
    }
  | { t: "kill"; id: number }
  | { t: "ping"; everyMs: number }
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

/** Silent ping intervals after which the host treats the engine as gone. */
export const MISSED_PINGS = 3;
export const DEFAULT_PING_MS = 2000;
