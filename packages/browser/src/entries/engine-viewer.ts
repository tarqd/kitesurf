// Copyright (c) 2026 Kitesurf Contributors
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

// The page may add fetch-proxy options to its connect message; without them egress is `fetch`.
interface ConnectMessage {
  proxyUrl?: string;
  proxyToken?: string;
  allowPrivateNetwork?: boolean;
  sessionPath?: string;
  sessionHeaders?: Record<string, string>;
}

scope.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port) return;
  const message: ConnectMessage = event.data ?? {};
  startEngineHost(port, message);
});
scope.postMessage({ type: "ready" });
