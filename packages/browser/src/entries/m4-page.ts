// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Host page for tests/m4-isolation.spec.ts: embeds the isolate host iframe, runs the engine
// worker against it (`window.cdp`, as in m1.html) and exposes a loader on the same iframe
// (`window.__m4.run`) for raw escape attempts.

import { BrowserWorkerLoader } from "../loader/index.ts";
import { createRemoteSpawner } from "../isolate-host/client.ts";
import { mountIsolateFrame } from "../isolate-host/frame.ts";

interface CdpMessage {
  id?: number;
}

// The server fills the meta tag with the isolate host's origin, which must be another site
// (scripts/serve.mjs: localhost for a page on 127.0.0.1, or KS_ISOLATE_ORIGIN).
const sandbox = document
  .querySelector<HTMLMetaElement>('meta[name="ks-isolate-origin"]')!
  .content.replace(/\/$/, "");
if (!sandbox.startsWith("http")) throw new Error("the page has no isolate host origin");
const frame = mountIsolateFrame(`${sandbox}/isolate-host.html`);
// ?helloTimeoutMs=… shortens the wait for a host that fails to boot (tests).
const helloTimeoutMs =
  Number(new URLSearchParams(location.search).get("helloTimeoutMs")) || undefined;

const engine = new Worker("/dist/engine-m4.js", { type: "module" });
const channel = new MessageChannel();
const pending = new Map<number, (message: unknown) => void>();
const events: unknown[] = [];
const workerErrors: string[] = [];
let nextId = 1;
engine.addEventListener("error", (event) => workerErrors.push(event.message));
channel.port1.onmessage = (event) => {
  if (typeof event.data !== "string") return;
  const message: CdpMessage = JSON.parse(event.data);
  const resolve = message.id === undefined ? undefined : pending.get(message.id);
  if (message.id !== undefined && resolve) {
    resolve(message);
    pending.delete(message.id);
  } else events.push(message);
};
Reflect.set(window, "cdp", {
  events,
  workerErrors,
  send(method: string, params?: object, sessionId?: string) {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      channel.port1.postMessage(JSON.stringify({ id, method, params, sessionId }));
    });
  },
});
engine.addEventListener("message", function onReady(event) {
  if (event.data?.type !== "ready") return;
  engine.removeEventListener("message", onReady);
  engine.postMessage({ type: "connect", helloTimeoutMs }, [channel.port2, frame.openPort()]);
  document.getElementById("status")!.textContent = "connected";
});

// A second client of the same iframe, on this thread: `run` loads a worker with `body` as an
// async method and returns what it resolves to. `lockdown` selects the shim's globalOutbound
// mode; without it the CSP alone confines the worker.
const loader = new BrowserWorkerLoader({
  spawner: createRemoteSpawner(frame.openPort(), { helloTimeoutMs }),
});
Reflect.set(window, "__m4", {
  origin: sandbox,
  /** Ends the engine worker without a word, as a crash would. */
  terminateEngine: () => engine.terminate(),
  /**
   * Spawns the same large module twice, then a second one, through a spawner whose host is a
   * recorder, and reports what each spawn message carried.
   */
  async internProbe(): Promise<unknown> {
    const { port1, port2 } = new MessageChannel();
    const seen: Array<Record<string, unknown>> = [];
    port2.onmessage = (event) => {
      const message = event.data;
      if (message.t === "spawn") {
        const refs = Object.values(message.code.modules as Record<string, any>).map((m) => ({
          textRef: m.textRef,
          hasText: m.text !== undefined,
          inline: typeof m === "string" || m.js !== undefined,
        }));
        seen.push({ refs, forget: message.forget ?? [] });
      }
    };
    port2.postMessage({ t: "hello" });
    const spawner = createRemoteSpawner(port1, { internBudgetChars: 3000, pingMs: 60_000 });
    const abort = new AbortController();
    const spawn = (source: string) => {
      const channel = new MessageChannel();
      void spawner({
        code: { mainModule: "m.js", modules: { "m.js": source, "tiny.js": "export {};" } },
        name: "probe",
        port: channel.port2,
        outbound: "blocked",
        heartbeatMs: 0,
        signal: abort.signal,
        onError() {},
      }).catch(() => {});
    };
    const a = `export const a = "${"a".repeat(2000)}";`;
    const b = `export const b = "${"b".repeat(2000)}";`;
    spawn(a);
    spawn(a);
    spawn(b);
    spawn(a);
    await new Promise((resolve) => setTimeout(resolve, 300));
    abort.abort();
    spawner.close();
    return seen;
  },
  async run(body: string, arg: unknown, lockdown = false): Promise<unknown> {
    const worker = loader.load({
      mainModule: "main.js",
      modules: {
        "main.js": `import { WorkerEntrypoint } from "cloudflare:workers";
          export class Svc extends WorkerEntrypoint { async run(arg) { ${body} } }`,
      },
      ...(lockdown ? { globalOutbound: null } : {}),
    });
    const entry = worker.getEntrypoint<{
      run(arg: unknown): Promise<unknown>;
      [Symbol.dispose](): void;
    }>("Svc");
    try {
      return await entry.run(arg);
    } finally {
      entry[Symbol.dispose]();
      worker.terminate();
    }
  },
});
