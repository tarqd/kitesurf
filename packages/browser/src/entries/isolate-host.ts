// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Entry of harness/isolate-host.html, the credentialless cross-site iframe document that creates
// the isolates.

import { serveIsolateHost, type IsolateHost } from "../isolate-host/host.ts";
import { PORT_MESSAGE } from "../isolate-host/protocol.ts";

const hosts = new Set<IsolateHost>();

window.addEventListener("message", (event) => {
  // Only the embedding page may hand over a port.
  if (event.source !== window.parent || event.data !== PORT_MESSAGE) return;
  const port = event.ports[0];
  if (!port) return;
  const host = serveIsolateHost(port);
  hosts.add(host);
  void host.closed.then(() => hosts.delete(host));
});

// The page is going away; its workers go with it.
window.addEventListener("pagehide", () => {
  for (const host of [...hosts]) host.dispose();
});

// Read by tests (Playwright evaluates in this frame); page code runs in workers and cannot.
Reflect.set(globalThis, "__ksIsolateHost", {
  liveWorkers: () => [...hosts].reduce((sum, host) => sum + host.liveCount, 0),
  ports: () => hosts.size,
});
