// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Page side of the e2e bridge: one engine worker per CDP connection the Node bridge opens. Frames
// go in through window.ksE2e and come back through the functions Playwright exposes to the page.

import { startEngineWorker, type EngineConnection } from "../viewer/engine-worker.ts";

declare global {
  interface Window {
    // Playwright's exposeFunction adds these; the Node bridge receives the engine's frames here.
    __ksE2eFrame(id: number, data: string): void;
    __ksE2eClosed(id: number): void;
    ksE2e: {
      open(id: number, session: SessionRequest): Promise<void>;
      send(id: number, data: string): void;
      close(id: number): void;
    };
  }
}

/** The CDP upgrade request the test made: path with query, and its headers. */
interface SessionRequest {
  sessionPath: string;
  sessionHeaders: Record<string, string>;
}

const callbacks = window;
const connections = new Map<number, EngineConnection>();

window.ksE2e = {
  async open(id, session) {
    // Egress goes through the harness origin's fetch proxy, which keeps Cookie, Referer and
    // Sec-Fetch-*. The engine's private-network check stays on, as in the Workers e2e engine.
    const engine = await startEngineWorker("/dist/engine-viewer.js", {
      proxyUrl: location.origin,
      allowPrivateNetwork: false,
      ...session,
    });
    connections.set(id, engine);
    engine.port.onmessage = (ev: MessageEvent) => {
      const data: unknown = ev.data;
      if (typeof data === "string") callbacks.__ksE2eFrame(id, data);
      else if (typeof data === "object" && data !== null && "ksClose" in data) engine.close();
    };
    // A worker that errors, or a close frame, ends the session as an engine-initiated close.
    engine.onClose = () => {
      if (connections.delete(id)) callbacks.__ksE2eClosed(id);
    };
  },
  send(id, data) {
    connections.get(id)?.port.postMessage(data);
  },
  close(id) {
    const engine = connections.get(id);
    if (!engine) return;
    engine.port.postMessage({ ksClose: { code: 1000, reason: "client closed" } });
    connections.delete(id);
    engine.close();
  },
};
document.getElementById("status")!.textContent = "ready";
