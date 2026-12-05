// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Starts the engine host in a Web Worker and returns the page's end of its CDP MessagePort.

export interface EngineConnection {
  worker: Worker;
  port: MessagePort;
  workerErrors: string[];
  /** Runs once when the worker errors or `close()` is called, whichever is first. */
  onClose: (() => void) | undefined;
  /** Terminates the worker and closes the port. Idempotent. */
  close(): void;
}

/**
 * Resolves once the worker has announced readiness and received its end of the channel.
 * `connect` fields (proxyUrl, ...) ride on the connect message for the worker's entry to read.
 */
export async function startEngineWorker(
  workerUrl: string,
  connect: Record<string, unknown> = {},
): Promise<EngineConnection> {
  const worker = new Worker(workerUrl, { type: "module" });
  const workerErrors: string[] = [];
  const channel = new MessageChannel();
  let closed = false;
  const conn: EngineConnection = {
    worker,
    port: channel.port1,
    workerErrors,
    onClose: undefined,
    close() {
      if (closed) return;
      closed = true;
      worker.terminate();
      channel.port1.close();
      conn.onClose?.();
    },
  };
  // A worker that errors or cannot deserialize a message is not trusted to answer again.
  worker.addEventListener("error", (e) => {
    workerErrors.push(e.message);
    conn.close();
  });
  worker.addEventListener("messageerror", () => {
    workerErrors.push("messageerror");
    conn.close();
  });
  await new Promise<void>((resolve, reject) => {
    const onMessage = function (ev: MessageEvent): void {
      if (ev.data?.type !== "ready") return;
      worker.removeEventListener("message", onMessage);
      worker.postMessage({ ...connect, type: "connect" }, [channel.port2]);
      resolve();
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", (e) => reject(new Error(e.message)), { once: true });
  }).catch((e) => {
    conn.close();
    throw e;
  });
  return conn;
}
