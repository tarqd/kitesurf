// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The document side of the isolate host. It runs in a sandboxed iframe whose CSP is the network
// and storage boundary, and creates the loaded workers there, so they inherit the opaque origin
// and the CSP. It holds no capnweb session: each worker's session port goes to the engine.

import { spawnLocalWorker } from "../loader/loader.ts";
import type { BrowserWorkerCode, ModuleSource, WorkerSpawner } from "../loader/protocol.ts";
import type { EngineToHost, HostToEngine, WireCode } from "./protocol.ts";

interface Live {
  abort: AbortController;
}

export function serveIsolateHost(
  port: MessagePort,
  spawn: WorkerSpawner = spawnLocalWorker,
): () => void {
  const live = new Map<number, Live>();
  // A module compiled once serves every later load; the engine's copy cannot cross over.
  const wasmCache = new Map<string, Promise<WebAssembly.Module>>();
  const wasmWaiters = new Map<
    string,
    { resolve(bytes: ArrayBuffer): void; reject(error: Error): void }
  >();
  const send = (message: HostToEngine, transfer: MessagePort[] = []) =>
    port.postMessage(message, transfer);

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

  const revive = async function (wire: WireCode): Promise<BrowserWorkerCode> {
    const modules: Record<string, ModuleSource> = {};
    for (const [name, source] of Object.entries(wire.modules)) {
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
      const code = await revive(message.code);
      const ctl = await spawn({
        code,
        name: message.name,
        port: message.port,
        outbound: message.outbound,
        heartbeatMs: message.heartbeatMs,
        signal: entry.abort.signal,
        onError: (text) => send({ t: "worker-error", id, text }),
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

  port.onmessage = (event: MessageEvent) => {
    const message = event.data as EngineToHost;
    if (message.t === "spawn") {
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
  port.start();
  send({ t: "hello" });
  return () => {
    for (const entry of live.values()) entry.abort.abort(new Error("isolate host closed"));
    live.clear();
    port.close();
  };
}
