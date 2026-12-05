// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A Puppeteer ConnectionTransport over the engine-host MessagePort, so puppeteer-core's browser
// build drives the in-page engine. The session is the browser endpoint (/devtools/browser).

import type { ConnectionTransport } from "puppeteer-core";

/** `dispose` frees what backs the port (the engine worker); it runs once, on either end's close. */
export function messagePortPuppeteerTransport(
  port: MessagePort,
  dispose: () => void,
): ConnectionTransport {
  let disposed = false;
  const release = function (): void {
    if (disposed) return;
    disposed = true;
    dispose();
  };
  const transport: ConnectionTransport = {
    send(message) {
      port.postMessage(message);
    },
    close() {
      if (!disposed) port.postMessage({ ksClose: { code: 1000, reason: "puppeteer closed" } });
      release();
    },
  };
  port.onmessage = (ev: MessageEvent) => {
    const data: unknown = ev.data;
    if (typeof data === "string") transport.onmessage?.(data);
    else if (typeof data === "object" && data !== null && "ksClose" in data) {
      release();
      transport.onclose?.();
    }
  };
  return transport;
}
