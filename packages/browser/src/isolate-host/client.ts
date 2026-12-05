// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Engine side of the isolate host: a WorkerSpawner that asks the sandboxed iframe to create the
// Worker. BrowserWorkerLoader keeps everything else (the capnweb session, env, outbound,
// heartbeats), so stubs never pass through the iframe: it only holds the Worker.

import type { BrowserWorkerCode, SpawnArgs, WorkerSpawner } from "../loader/protocol.ts";
import {
  DEFAULT_PING_MS,
  type EngineToHost,
  type HostToEngine,
  type WireCode,
  type WireModule,
} from "./protocol.ts";

const SPAWN_TIMEOUT_MS = 60_000;
const HELLO_TIMEOUT_MS = 10_000;
// Sources shorter than this are cheaper to resend than to name.
const INTERN_MIN_CHARS = 1024;
// Interned characters the engine keeps the host holding, oldest dropped first.
const INTERN_BUDGET_CHARS = 32 * 1024 * 1024;
export const BOOT_FAILED = "isolate host failed to boot (CSP/SRI?)";

export interface RemoteSpawnerOptions {
  /**
   * Names a compiled wasm module so the iframe can build its own: a WebAssembly.Module cannot be
   * posted to the sandboxed iframe's agent cluster. `load` supplies the bytes, once per key.
   */
  wasm?: {
    keyOf(module: WebAssembly.Module): string | undefined;
    load(key: string): Promise<ArrayBuffer>;
  };
  /** How long the host may take to say hello before every spawn fails. Default 10 s. */
  helloTimeoutMs?: number;
  /** Interval of the liveness ping; the host kills its workers after three silent ones. */
  pingMs?: number;
  /** Characters of interned source the host may hold for this port; default 32 Mi. */
  internBudgetChars?: number;
}

export type RemoteSpawner = WorkerSpawner & {
  /** Stops pinging. The host then ends its workers on its own. */
  close(): void;
};

interface Pending {
  resolve(ctl: MessagePort): void;
  reject(error: Error): void;
  onError(text: string): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export function createRemoteSpawner(
  port: MessagePort,
  options: RemoteSpawnerOptions = {},
): RemoteSpawner {
  const pending = new Map<number, Pending>();
  let nextId = 0;
  const post = (message: EngineToHost, transfer: Array<MessagePort | ArrayBuffer> = []) =>
    port.postMessage(message, transfer);

  // A host that never loads (its CSP or SRI hash rejects the bundle) never answers; without this
  // a spawn would wait out its whole timeout.
  let onHello!: () => void;
  const hello = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(BOOT_FAILED)),
      options.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
    );
    onHello = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  hello.catch(() => {});

  port.onmessage = (event: MessageEvent) => {
    const message = event.data as HostToEngine;
    if (message.t === "hello") {
      onHello();
    } else if (message.t === "spawned") {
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

  const pingMs = options.pingMs ?? DEFAULT_PING_MS;
  const ping = () => post({ t: "ping", everyMs: pingMs });
  ping();
  const pinger = setInterval(ping, pingMs);

  // Source text the host already holds, in least recently used order, and the refs to drop.
  const textRefs = new Map<string, number>();
  let textChars = 0;
  let nextRef = 0;

  const toWire = function (code: BrowserWorkerCode): {
    wire: WireCode;
    forget: number[];
    /** Takes back the refs this call added, when the message carrying them was not posted. */
    undo(): void;
  } {
    const modules: Record<string, WireModule> = {};
    const added: string[] = [];
    const intern = function (kind: "js" | "cjs" | "text", text: string): WireModule {
      if (text.length < INTERN_MIN_CHARS) {
        return kind === "js" ? { js: text } : kind === "cjs" ? { cjs: text } : { text };
      }
      const known = textRefs.get(text);
      if (known !== undefined) {
        textRefs.delete(text);
        textRefs.set(text, known);
        return { kind, textRef: known };
      }
      const textRef = ++nextRef;
      textRefs.set(text, textRef);
      textChars += text.length;
      added.push(text);
      return { kind, textRef, text };
    };
    const undo = function (): void {
      for (const text of added.splice(0)) {
        textChars -= text.length;
        textRefs.delete(text);
      }
    };
    try {
      for (const [name, source] of Object.entries(code.modules)) {
        if (typeof source === "string") modules[name] = intern("js", source);
        else if ("js" in source) modules[name] = intern("js", source.js);
        else if ("cjs" in source) modules[name] = intern("cjs", source.cjs);
        else if ("text" in source) modules[name] = intern("text", source.text);
        else if ("wasm" in source && source.wasm instanceof WebAssembly.Module) {
          const key = options.wasm?.keyOf(source.wasm);
          if (key === undefined)
            throw new Error(`wasm module "${name}" cannot be sent to the iframe`);
          modules[name] = { wasmRef: key };
        } else modules[name] = source;
      }
    } catch (error) {
      undo();
      throw error;
    }
    const forget: number[] = [];
    for (const [text, ref] of textRefs) {
      if (textChars <= (options.internBudgetChars ?? INTERN_BUDGET_CHARS)) break;
      textRefs.delete(text);
      textChars -= text.length;
      forget.push(ref);
    }
    return { wire: { mainModule: code.mainModule, modules }, forget, undo };
  };

  const spawner = function (args: SpawnArgs): Promise<MessagePort> {
    const id = ++nextId;
    const { signal } = args;
    return new Promise<MessagePort>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const entry: Pending = {
        resolve,
        reject,
        onError: args.onError,
        timer: undefined,
      };
      let started = false;
      const onAbort = () => {
        clearTimeout(entry.timer);
        // A worker that is up keeps reporting errors, so only the spawn wait ends here.
        if (started) post({ t: "kill", id });
        pending.delete(id);
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const fail = (error: Error) => {
        clearTimeout(entry.timer);
        signal.removeEventListener("abort", onAbort);
        pending.delete(id);
        reject(error);
      };
      hello.then(() => {
        if (signal.aborted) return;
        let undo = () => {};
        try {
          const wired = toWire(args.code);
          undo = wired.undo;
          const { wire, forget } = wired;
          pending.set(id, entry);
          entry.timer = setTimeout(() => {
            // The host may still be building it; tell it to stop.
            post({ t: "kill", id });
            fail(new Error(`the isolate host did not start "${args.name}" in time`));
          }, SPAWN_TIMEOUT_MS);
          started = true;
          post(
            {
              t: "spawn",
              id,
              name: args.name,
              code: wire,
              outbound: args.outbound,
              heartbeatMs: args.heartbeatMs,
              port: args.port,
              ...(forget.length > 0 ? { forget } : {}),
            },
            [args.port],
          );
        } catch (error) {
          undo();
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      }, fail);
    });
  };
  return Object.assign(spawner, {
    close() {
      clearInterval(pinger);
    },
  });
}
