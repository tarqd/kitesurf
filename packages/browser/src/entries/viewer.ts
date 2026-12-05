// Copyright (c) 2026 Kitesurf Contributors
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

const input = byId<HTMLTextAreaElement>("input");
const go = async function (): Promise<void> {
  status.textContent = "loading";
  try {
    await window.ksViewer.load(input.value);
    status.textContent = "loaded";
  } catch (e) {
    if (!window.ksViewer.closedReason) {
      status.textContent = "error: " + (e instanceof Error ? e.message : String(e));
    }
  }
};
byId("go").addEventListener("click", () => void go());

// Startup failures land in the status line, where a test or a person sees them at once.
window.ksWorkerErrors = [];
try {
  const engine = await startEngineWorker("/dist/engine-viewer.js");
  window.ksWorkerErrors = engine.workerErrors;
  const client = new CdpClient(engine.port);
  // A dead engine ends the session: stop it, free the worker and show it.
  engine.onClose = () => client.fail("engine worker closed");
  const viewer = new Viewer({ canvas: byId<HTMLCanvasElement>("screen"), client, format });
  // Only the status: closing the worker here would reject the reply to the very request (such as
  // Target.closeTarget) whose event ended the viewer. A dead engine is already freed above.
  viewer.onclose = (reason) => {
    status.textContent = "closed: " + reason;
  };
  window.ksViewer = viewer;
  await viewer.start();
  status.textContent = "ready";
} catch (e) {
  status.textContent = "error: " + (e instanceof Error ? e.message : String(e));
}
