// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The document side of the isolate host. It runs in a credentialless cross-site iframe whose CSP
// is the network boundary, and creates the loaded workers there, so they inherit the frame's
// origin and CSP. It holds no capnweb session: each worker's session port goes to the engine.

import { spawnLocalWorker } from "../loader/loader.ts";
import { hashText } from "../loader/transform.ts";
import type { BrowserWorkerCode, ModuleSource, WorkerSpawner } from "../loader/protocol.ts";
import {
  DEFAULT_PING_MS,
  MISSED_PINGS,
  type EngineToHost,
  type HostToEngine,
  type WireCode,
} from "./protocol.ts";

interface Live {
  abort: AbortController;
}

export interface IsolateHost {
  /** Kills every worker, revokes its blobs and closes the port. Idempotent. */
  dispose(): void;
  /** Workers starting or running for this port. */
  readonly liveCount: number;
  /** Settles when the host is disposed, by the caller or because the engine went away. */
  readonly closed: Promise<void>;
}

export function serveIsolateHost(
  port: MessagePort,
  spawn: WorkerSpawner = spawnLocalWorker,
): IsolateHost {
  const live = new Map<number, Live>();
  // A module compiled once serves every later load; the engine's copy cannot cross over.
  const wasmCache = new Map<string, Promise<WebAssembly.Module>>();
  const wasmWaiters = new Map<
    string,
    { resolve(bytes: ArrayBuffer): void; reject(error: Error): void }
  >();
  // The engine's interned source texts, and the hash of each (the blob cache's key), so a spawn
  // after the first neither receives nor hashes a module it already sent.
  interface Interned {
    text: string;
    hash?: Promise<string | null>;
  }
  const texts = new Map<number, Interned>();
  const byText = new Map<string, Interned>();
  let disposed = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const send = (message: HostToEngine, transfer: MessagePort[] = []) => {
    if (!disposed) port.postMessage(message, transfer);
  };

  // Only an interned text is remembered; any other (a JSON literal) is hashed each time.
  const hashOf = function (text: string): Promise<string | null> {
    const entry = byText.get(text);
    if (!entry) return hashText(text);
    return (entry.hash ??= hashText(text));
  };

  const getWasm = function (key: string): Promise<WebAssembly.Module> {
    let module = wasmCache.get(key);
    if (!module) {
      const bytes = new Promise<ArrayBuffer>((resolve, reject) => {
        wasmWaiters.set(key, { resolve, reject });
        send({ t: "need-wasm", key });
      });
      module = bytes.then((buffer) => WebAssembly.compile(buffer));
      module.catch(() => wasmCache.delete(key));
      wasmCache.set(key, module);
    }
    return module;
  };

  // Resolves every text ref now, before any await: a later message's `forget` may drop them.
  const readTexts = function (wire: WireCode): Record<string, ModuleSource | { wasmRef: string }> {
    const out: Record<string, ModuleSource | { wasmRef: string }> = {};
    for (const [name, source] of Object.entries(wire.modules)) {
      if (typeof source !== "object" || !("textRef" in source)) {
        out[name] = source;
        continue;
      }
      if (source.text !== undefined && !texts.has(source.textRef)) {
        const entry = { text: source.text };
        texts.set(source.textRef, entry);
        byText.set(source.text, entry);
      }
      const text = texts.get(source.textRef)?.text;
      if (text === undefined) throw new Error(`module "${name}" has an unknown text reference`);
      out[name] =
        source.kind === "js" ? { js: text } : source.kind === "cjs" ? { cjs: text } : { text };
    }
    return out;
  };

  const forget = function (refs: number[]): void {
    for (const ref of refs) {
      const entry = texts.get(ref);
      if (entry && byText.get(entry.text) === entry) byText.delete(entry.text);
      texts.delete(ref);
    }
  };

  const revive = async function (
    wire: WireCode,
    read: Record<string, ModuleSource | { wasmRef: string }>,
  ): Promise<BrowserWorkerCode> {
    const modules: Record<string, ModuleSource> = {};
    for (const [name, source] of Object.entries(read)) {
      modules[name] =
        typeof source === "object" && "wasmRef" in source
          ? { wasm: await getWasm(source.wasmRef) }
          : source;
    }
    return { mainModule: wire.mainModule, modules };
  };

  const onSpawn = async function (message: Extract<EngineToHost, { t: "spawn" }>): Promise<void> {
    const { id } = message;
    const entry: Live = { abort: new AbortController() };
    live.set(id, entry);
    try {
      let read;
      try {
        read = readTexts(message.code);
      } finally {
        forget(message.forget ?? []);
      }
      const code = await revive(message.code, read);
      const ctl = await spawn({
        code,
        name: message.name,
        port: message.port,
        outbound: message.outbound,
        heartbeatMs: message.heartbeatMs,
        signal: entry.abort.signal,
        onError: (text) => send({ t: "worker-error", id, text }),
        hashOf,
      });
      if (entry.abort.signal.aborted) ctl.close();
      else send({ t: "spawned", id, ctl }, [ctl]);
    } catch (error) {
      live.delete(id);
      if (!entry.abort.signal.aborted) {
        send({
          t: "spawn-failed",
          id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  let lastSeen = performance.now();
  let pingMs = DEFAULT_PING_MS;
  const dispose = function (): void {
    if (disposed) return;
    disposed = true;
    clearInterval(watchdog);
    for (const entry of live.values()) entry.abort.abort(new Error("isolate host closed"));
    live.clear();
    texts.clear();
    byText.clear();
    port.onmessage = null;
    port.close();
    resolveClosed();
  };

  port.onmessage = (event: MessageEvent) => {
    const message = event.data as EngineToHost;
    lastSeen = performance.now();
    if (message.t === "ping") {
      if (message.everyMs > 0) pingMs = message.everyMs;
    } else if (message.t === "spawn") {
      void onSpawn(message);
    } else if (message.t === "kill") {
      live.get(message.id)?.abort.abort(new Error("killed"));
      live.delete(message.id);
    } else if (message.t === "wasm") {
      wasmWaiters.get(message.key)?.resolve(message.bytes);
      wasmWaiters.delete(message.key);
    } else if (message.t === "wasm-failed") {
      wasmWaiters.get(message.key)?.reject(new Error(message.message));
      wasmWaiters.delete(message.key);
    }
  };
  // A port whose other end closed explicitly ends the host at once (Chromium 122+). An engine
  // that was terminated or crashed closes nothing, so the missed pings are what catch it.
  port.addEventListener("close", dispose);
  const watchdog = setInterval(() => {
    if (performance.now() - lastSeen > MISSED_PINGS * pingMs) dispose();
  }, 1000);
  port.start();
  send({ t: "hello" });
  return {
    dispose,
    get liveCount() {
      return live.size;
    },
    closed,
  };
}
