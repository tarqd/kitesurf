// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Web Worker entry: the engine host with its egress routed through the fetch proxy. The page
// that starts the worker sends `{ type: "connect", proxyUrl, allowPrivateNetwork }`.

import { startEngineHost } from "../engine-host/host.ts";

// The engine's Workers types declare a service-worker global; this entry runs as a dedicated one.
interface DedicatedScope {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown): void;
}
const scope: DedicatedScope = Reflect.get(globalThis, "self");

interface ConnectMessage {
  type?: string;
  proxyUrl?: string;
  allowPrivateNetwork?: boolean;
  proxyToken?: string;
}

scope.addEventListener("message", (event: MessageEvent) => {
  const port = event.ports[0];
  if (!port) return;
  const { proxyUrl, allowPrivateNetwork, proxyToken }: ConnectMessage = event.data;
  startEngineHost(port, { proxyUrl, allowPrivateNetwork, proxyToken });
});
scope.postMessage({ type: "ready" });
