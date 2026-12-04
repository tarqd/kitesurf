// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Puppeteer page: window.ksPuppeteer.connect() returns puppeteer-core's browser build, connected
// to a fresh engine worker over a MessagePort. The /internal path skips the Node-only export map.

import puppeteer from "puppeteer-core/internal/puppeteer-core-browser.js";
import { startEngineWorker } from "../viewer/engine-worker.ts";
import { messagePortPuppeteerTransport } from "../viewer/puppeteer-transport.ts";

type Browser = Awaited<ReturnType<typeof puppeteer.connect>>;

declare global {
  interface Window {
    ksPuppeteer: { connect(): Promise<Browser> };
  }
}

window.ksPuppeteer = {
  async connect() {
    const engine = await startEngineWorker("/dist/engine-viewer.js");
    return await puppeteer.connect({ transport: messagePortPuppeteerTransport(engine.port) });
  },
};
document.getElementById("status")!.textContent = "ready";
