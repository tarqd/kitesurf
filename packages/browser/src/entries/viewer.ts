// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Viewer page: URL or HTML box, a live canvas and window.ksViewer for tests.

import { CdpClient } from "../viewer/cdp-client.ts";
import { startEngineWorker } from "../viewer/engine-worker.ts";
import { Viewer } from "../viewer/viewer.ts";

declare global {
  interface Window {
    ksViewer: Viewer;
    ksWorkerErrors: string[];
  }
}

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};
const status = byId("status");
const format = new URLSearchParams(location.search).get("format") === "png" ? "png" : "jpeg";

const engine = await startEngineWorker("/dist/engine-viewer.js");
window.ksWorkerErrors = engine.workerErrors;
const viewer = new Viewer({
  canvas: byId<HTMLCanvasElement>("screen"),
  client: new CdpClient(engine.port),
  format,
});
await viewer.start();
window.ksViewer = viewer;

const input = byId<HTMLTextAreaElement>("input");
const go = async function (): Promise<void> {
  status.textContent = "loading";
  try {
    await viewer.load(input.value);
    status.textContent = "loaded";
  } catch (e) {
    status.textContent = "error: " + (e instanceof Error ? e.message : String(e));
  }
};
byId("go").addEventListener("click", () => void go());
status.textContent = "ready";
