// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Starts the engine host in a Web Worker and returns the page's end of its CDP MessagePort.

export interface EngineConnection {
  worker: Worker;
  port: MessagePort;
  workerErrors: string[];
}

/** Resolves once the worker has announced readiness and received its end of the channel. */
export async function startEngineWorker(workerUrl: string): Promise<EngineConnection> {
  const worker = new Worker(workerUrl, { type: "module" });
  const workerErrors: string[] = [];
  worker.addEventListener("error", (e) => workerErrors.push(e.message));
  const channel = new MessageChannel();
  await new Promise<void>((resolve, reject) => {
    const onMessage = function (ev: MessageEvent): void {
      if (ev.data?.type !== "ready") return;
      worker.removeEventListener("message", onMessage);
      worker.postMessage({ type: "connect" }, [channel.port2]);
      resolve();
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", (e) => reject(new Error(e.message)), { once: true });
  });
  return { worker, port: channel.port1, workerErrors };
}
