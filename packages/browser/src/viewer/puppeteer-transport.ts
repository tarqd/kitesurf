// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A Puppeteer ConnectionTransport over the engine-host MessagePort, so puppeteer-core's browser
// build drives the in-page engine. The session is the browser endpoint (/devtools/browser).

import type { ConnectionTransport } from "puppeteer-core";

export function messagePortPuppeteerTransport(port: MessagePort): ConnectionTransport {
  const transport: ConnectionTransport = {
    send(message) {
      port.postMessage(message);
    },
    close() {
      port.postMessage({ ksClose: { code: 1000, reason: "puppeteer closed" } });
      port.close();
    },
  };
  port.onmessage = (ev: MessageEvent) => {
    const data: unknown = ev.data;
    if (typeof data === "string") transport.onmessage?.(data);
    else if (typeof data === "object" && data !== null && "ksClose" in data) transport.onclose?.();
  };
  return transport;
}
