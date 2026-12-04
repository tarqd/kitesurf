// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// M0 page: renders HTML from the textarea or `?html=` on a canvas through the core worker.

import { CoreWorkerClient } from "../m0/client.ts";
import type { InitTimings, MemoryStats, RenderResult } from "../m0/protocol.ts";

interface KsRenderInfo extends RenderResult {
  init: InitTimings;
}
declare global {
  interface Window {
    ksRender: (html: string, w?: number, h?: number) => Promise<KsRenderInfo>;
    ksPanic: () => Promise<{ threw: boolean; message: string; terminated: boolean }>;
    ksStats: () => Promise<
      MemoryStats & { mainJsHeapUsedBytes: number | null; agentMemoryBytes: number | null }
    >;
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
window.ksStats = async () => {
  const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
  // Needs cross-origin isolation; its total covers the page and its workers (JS heap + wasm).
  const agent = (performance as Performance & {
    measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
  }).measureUserAgentSpecificMemory;
  const agentMemoryBytes = await (agent ? agent.call(performance) : Promise.reject(new Error("n/a")))
    .then((r) => r.bytes)
    .catch(() => null);
  return {
    ...(await client.stats()),
    mainJsHeapUsedBytes: perf.memory?.usedJSHeapSize ?? null,
    agentMemoryBytes,
  };
};

const run = async function (): Promise<void> {
  const info = await window.ksRender(textarea.value, 400, 300);
  status.textContent = `rendered ${info.width}x${info.height} core=${info.timings.coreMs.toFixed(0)}ms`;
};
byId("render").addEventListener("click", () => void run());
const q = new URLSearchParams(location.search).get("html");
if (q !== null) textarea.value = q;
if (textarea.value) void run();
