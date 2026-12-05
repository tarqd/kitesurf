// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Web Worker entry: runs the engine's CDP session over a MessagePort the page hands in.

import { startEngineProbe } from "../engine-host/probe.ts";

// The engine's Workers types declare a service-worker global; this entry runs as a dedicated one.
interface DedicatedScope {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown): void;
}
const scope: DedicatedScope = Reflect.get(globalThis, "self");

scope.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (port) startEngineProbe(port);
});
scope.postMessage({ type: "ready" });
