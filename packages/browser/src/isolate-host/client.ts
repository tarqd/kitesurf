// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Engine side of the isolate host: a WorkerSpawner that asks the sandboxed iframe to create the
// Worker. BrowserWorkerLoader keeps everything else (the capnweb session, env, outbound,
// heartbeats), so stubs never pass through the iframe: it only holds the Worker.

import type { BrowserWorkerCode, SpawnArgs, WorkerSpawner } from "../loader/protocol.ts";
import type { EngineToHost, HostToEngine, WireCode, WireModule } from "./protocol.ts";

const SPAWN_TIMEOUT_MS = 60_000;

export interface RemoteSpawnerOptions {
  /**
   * Names a compiled wasm module so the iframe can build its own: a WebAssembly.Module cannot be
   * posted to the sandboxed iframe's agent cluster. `load` supplies the bytes, once per key.
   */
  wasm?: {
    keyOf(module: WebAssembly.Module): string | undefined;
    load(key: string): Promise<ArrayBuffer>;
  };
}

interface Pending {
  resolve(ctl: MessagePort): void;
  reject(error: Error): void;
  onError(text: string): void;
  timer: ReturnType<typeof setTimeout>;
}

export function createRemoteSpawner(
  port: MessagePort,
  options: RemoteSpawnerOptions = {},
): WorkerSpawner {
  const pending = new Map<number, Pending>();
  let nextId = 0;
  const post = (message: EngineToHost, transfer: Array<MessagePort | ArrayBuffer> = []) =>
    port.postMessage(message, transfer);
  port.onmessage = (event: MessageEvent) => {
    const message = event.data as HostToEngine;
    if (message.t === "spawned") {
      const entry = pending.get(message.id);
      if (!entry) {
        // The worker was killed while spawning; the iframe already dropped it.
        message.ctl.close();
        return;
      }
      clearTimeout(entry.timer);
      entry.resolve(message.ctl);
    } else if (message.t === "spawn-failed") {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (entry) clearTimeout(entry.timer);
      entry?.reject(new Error(message.message));
    } else if (message.t === "worker-error") {
      pending.get(message.id)?.onError(message.text);
    } else if (message.t === "need-wasm") {
      const key = message.key;
      const load = options.wasm?.load;
      const bytes = load ? load(key) : Promise.reject(new Error("no wasm source configured"));
      void bytes.then(
        (buffer) => post({ t: "wasm", key, bytes: buffer }, [buffer]),
        (error) => post({ t: "wasm-failed", key, message: String(error?.message ?? error) }),
      );
    }
  };
  port.start();

  const toWire = function (code: BrowserWorkerCode): WireCode {
    const modules: Record<string, WireModule> = {};
    for (const [name, source] of Object.entries(code.modules)) {
      const wasm = typeof source === "object" && "wasm" in source ? source.wasm : undefined;
      if (wasm instanceof WebAssembly.Module) {
        const key = options.wasm?.keyOf(wasm);
        if (key === undefined)
          throw new Error(`wasm module "${name}" cannot be sent to the iframe`);
        modules[name] = { wasmRef: key };
      } else {
        modules[name] = source;
      }
    }
    return { mainModule: code.mainModule, modules };
  };

  return function (args: SpawnArgs): Promise<MessagePort> {
    const id = ++nextId;
    const { signal } = args;
    return new Promise<MessagePort>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`the isolate host did not start "${args.name}" in time`));
      }, SPAWN_TIMEOUT_MS);
      pending.set(id, { resolve, reject, onError: args.onError, timer });
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          // A worker that is up keeps reporting errors, so only the spawn wait ends here.
          post({ t: "kill", id });
          pending.delete(id);
          reject(signal.reason);
        },
        { once: true },
      );
      try {
        post(
          {
            t: "spawn",
            id,
            name: args.name,
            code: toWire(args.code),
            outbound: args.outbound,
            heartbeatMs: args.heartbeatMs,
            port: args.port,
          },
          [args.port],
        );
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
}
