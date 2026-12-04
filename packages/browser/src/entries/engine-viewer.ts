// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Web Worker entry for the viewer and in-browser Puppeteer pages: the engine host on a port.

import { startEngineHost } from "../engine-host/host.ts";

// The engine's Workers types declare a service-worker global; this entry runs as a dedicated one.
interface DedicatedScope {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown): void;
}
const scope: DedicatedScope = Reflect.get(globalThis, "self");

scope.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (port) startEngineHost(port);
});
scope.postMessage({ type: "ready" });
