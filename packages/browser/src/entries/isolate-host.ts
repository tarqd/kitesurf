// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Entry of harness/isolate-host.html, the sandboxed iframe document that creates the isolates.

import { serveIsolateHost } from "../isolate-host/host.ts";
import { PORT_MESSAGE } from "../isolate-host/protocol.ts";

window.addEventListener("message", (event) => {
  // Only the embedding page may hand over a port.
  if (event.source !== window.parent || event.data !== PORT_MESSAGE) return;
  const port = event.ports[0];
  if (port) serveIsolateHost(port);
});
