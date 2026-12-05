// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// M0 page: renders HTML from the textarea or `?html=` on a canvas through the core worker.

import { CoreWorkerClient, type PanicReport } from "../m0/client.ts";
import type { InitTimings, MemoryStats, RenderResult } from "../m0/protocol.ts";

interface KsRenderInfo extends RenderResult {
  init: InitTimings;
}
declare global {
  interface Window {
    ksRender: (html: string, w?: number, h?: number) => Promise<KsRenderInfo>;
    ksPanic: () => Promise<PanicReport>;
    ksStats: () => Promise<MemoryStats>;
    ksReady: Promise<InitTimings>;
  }
}

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};
const canvas = byId<HTMLCanvasElement>("out");
const textarea = byId<HTMLTextAreaElement>("html");
const status = byId<HTMLElement>("status");
const client = new CoreWorkerClient(canvas);
let init: InitTimings | null = null;

window.ksReady = client.ready.then((r) => {
  init = r.timings;
  status.textContent = "ready";
  return r.timings;
});
window.ksRender = async (html, w = 400, h = 300) => {
  await window.ksReady;
  const result = await client.render(html, w, h);
  return { ...result, init: init as InitTimings };
};
window.ksPanic = () => client.panic();
window.ksStats = () => client.stats();

const run = async function (): Promise<void> {
  const info = await window.ksRender(textarea.value, 400, 300);
  status.textContent = `rendered ${info.width}x${info.height} core=${info.timings.coreMs.toFixed(0)}ms`;
};
byId("render").addEventListener("click", () => void run());
// Render on load only when `?html=` asks for it; otherwise the first render is the caller's.
const q = new URLSearchParams(location.search).get("html");
if (q !== null) {
  textarea.value = q;
  void run();
}
