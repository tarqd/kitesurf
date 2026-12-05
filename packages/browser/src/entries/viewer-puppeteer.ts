// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Puppeteer page: window.ksPuppeteer.connect() returns puppeteer-core's browser build, connected
// to a fresh engine worker over a MessagePort. The /internal path skips the Node-only export map.

import puppeteer from "puppeteer-core/internal/puppeteer-core-browser.js";
import { startEngineWorker } from "../viewer/engine-worker.ts";
import { messagePortPuppeteerTransport } from "../viewer/puppeteer-transport.ts";

type ConnectOptions = Parameters<typeof puppeteer.connect>[0];
type Browser = Awaited<ReturnType<typeof puppeteer.connect>>;

declare global {
  interface Window {
    ksPuppeteer: { connect(options?: Partial<ConnectOptions>): Promise<Browser> };
  }
}

window.ksPuppeteer = {
  async connect(options) {
    const engine = await startEngineWorker("/dist/engine-viewer.js");
    const transport = messagePortPuppeteerTransport(engine.port, () => engine.close());
    // A worker that dies or errors ends the session as an engine-initiated close.
    engine.onClose = () => transport.onclose?.();
    try {
      return await puppeteer.connect({ transport, ...options });
    } catch (e) {
      engine.close();
      throw e;
    }
  },
};
document.getElementById("status")!.textContent = "ready";
