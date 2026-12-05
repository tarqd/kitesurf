// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Web Worker entry: the engine host with every isolate created in the sandboxed iframe. The
// connect message carries the CDP port first and a port to the isolate host second.

import { startEngineHost } from "../engine-host/host.ts";

interface DedicatedScope {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown): void;
}
const scope: DedicatedScope = Reflect.get(globalThis, "self");

scope.addEventListener("message", (event) => {
  const [port, isolatePort] = event.ports;
  if (port && isolatePort) {
    startEngineHost(port, { isolatePort, helloTimeoutMs: event.data?.helloTimeoutMs });
  }
});
scope.postMessage({ type: "ready" });
