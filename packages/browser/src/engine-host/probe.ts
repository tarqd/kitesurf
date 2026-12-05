// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Starts an engine CDP session on a MessagePort inside a Web Worker. The env and context are the
// minimum the session constructor and the browser-level CDP methods read.

import { createTransportSession, type BrowserSession } from "../../../engine/src/cdp/connection.ts";
import { baseEnv } from "./env-base.ts";
import { messagePortTransport } from "./message-port-transport.ts";

// Bindings the Workers runtime would supply. The probe wires none; touching one throws.
function probeEnv(): Env {
  return baseEnv({}, { KITESURF_ENV: "browser", KITESURF_VERSION: "probe" });
}

function probeContext(): ExecutionContext {
  const pending = new Set<Promise<unknown>>();
  return Object.assign({} as ExecutionContext, {
    waitUntil(p: Promise<unknown>) {
      pending.add(p);
      void p.finally(() => pending.delete(p));
    },
    passThroughOnException() {},
    exports: {},
    props: {},
  });
}

export function startEngineProbe(port: MessagePort): BrowserSession {
  const { session } = createTransportSession(
    messagePortTransport(port),
    probeEnv(),
    probeContext(),
    {
      url: "https://kitesurf.invalid/devtools/browser",
    },
  );
  return session;
}
