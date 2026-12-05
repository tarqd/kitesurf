// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The public demo page (demo/index.html): an address bar, an HTML editor and the live viewport.
// The engine runs in a Web Worker here; its network requests go to the same origin's proxy.

import { CdpClient } from "../viewer/cdp-client.ts";
import { startEngineWorker, type EngineConnection } from "../viewer/engine-worker.ts";
import { Viewer } from "../viewer/viewer.ts";

declare global {
  interface Window {
    ksDemo: Viewer | undefined;
  }
}

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const status = byId("status");
const address = byId<HTMLInputElement>("address");
const html = byId<HTMLTextAreaElement>("html");
const canvas = byId<HTMLCanvasElement>("screen");
const stage = byId("stage");

const setStatus = (text: string, kind: "busy" | "ok" | "error" = "ok"): void => {
  status.textContent = text;
  status.dataset.kind = kind;
};

const SAMPLE_HTML = `<style>
  body { font: 18px/1.5 system-ui, sans-serif; margin: 0; padding: 32px;
         background: linear-gradient(135deg, #fef6e4, #f3d2c1); }
  h1 { color: #d1495b; margin: 0 0 8px; }
  .cards { display: flex; gap: 16px; margin: 24px 0; }
  .card { flex: 1; padding: 16px; border-radius: 12px; background: #8bd3dd;
          box-shadow: 0 4px 12px rgb(0 0 0 / 0.15); }
  button { font: inherit; padding: 8px 16px; border-radius: 8px; border: 0;
           background: #001858; color: white; cursor: pointer; }
</style>
<h1>Hello from Kitesurf</h1>
<p>This page was laid out and painted by a browser engine running in WebAssembly,
inside your browser tab.</p>
<div class="cards">
  <div class="card">Flexbox</div>
  <div class="card">Shadows &amp; gradients</div>
  <div class="card">Page JavaScript</div>
</div>
<button id="b">Clicked 0 times</button>
<script>
  let n = 0;
  document.getElementById("b").addEventListener("click", (e) => {
    e.target.textContent = "Clicked " + ++n + " times";
  });
</script>`;

let viewer: Viewer | undefined;
let engine: EngineConnection | undefined;
let starting: Promise<Viewer> | undefined;

// Fits the viewport to the stage; the viewer restarts its screencast when the size changes.
const fitCanvas = (): void => {
  const width = Math.max(320, Math.floor(stage.clientWidth));
  const height = Math.max(240, Math.floor(stage.clientHeight));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
};

// One engine per tab; a dead engine is replaced on the next load.
const ensureViewer = function (): Promise<Viewer> {
  if (viewer && !viewer.closedReason) return Promise.resolve(viewer);
  starting ??= (async () => {
    engine?.close();
    setStatus("Starting engine…", "busy");
    fitCanvas();
    const conn = await startEngineWorker("/dist/engine-viewer.js", { proxyUrl: location.origin });
    engine = conn;
    const client = new CdpClient(conn.port);
    conn.onClose = () => client.fail("engine worker closed");
    const v = new Viewer({ canvas, client, format: "jpeg" });
    v.onclose = (reason) => setStatus(`Engine stopped: ${reason}. Load again to restart.`, "error");
    await v.start();
    viewer = v;
    window.ksDemo = v;
    return v;
  })().finally(() => {
    starting = undefined;
  });
  return starting;
};

const load = async function (input: string): Promise<void> {
  const text = input.trim();
  if (!text) return;
  const isMarkup = text.startsWith("<");
  setStatus(isMarkup ? "Rendering…" : `Loading ${text}…`, "busy");
  const started = performance.now();
  try {
    const v = await ensureViewer();
    await v.load(text);
    setStatus(`Done in ${Math.round(performance.now() - started)} ms`);
    canvas.focus();
  } catch (e) {
    setStatus(e instanceof Error ? e.message : String(e), "error");
  }
};

// A bare host name becomes an https URL, as in a browser's address bar.
const normalizeAddress = (value: string): string => {
  const text = value.trim();
  if (!text || text.startsWith("<") || /^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  return `https://${text}`;
};

// Browse (address bar) and Render HTML (editor) share the one viewport; CSS keys off the mode.
type Mode = "browse" | "render";
const tabs = document.querySelectorAll<HTMLButtonElement>('[role="tab"]');
const setMode = function (mode: Mode): void {
  document.body.dataset.mode = mode;
  for (const tab of tabs) tab.setAttribute("aria-selected", String(tab.dataset.mode === mode));
};
for (const tab of tabs) {
  tab.addEventListener("click", () => {
    const mode: Mode = tab.dataset.mode === "render" ? "render" : "browse";
    setMode(mode);
    if (mode === "render") history.replaceState(null, "", "#render");
    (mode === "render" ? html : address).focus();
  });
}

const go = function (): void {
  const url = normalizeAddress(address.value);
  if (!url) return;
  address.value = url;
  address.blur();
  history.replaceState(null, "", `#${encodeURIComponent(url)}`);
  void load(url);
};

byId("address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  go();
});
byId("render").addEventListener("click", () => {
  history.replaceState(null, "", "#render");
  void load(html.value);
});
for (const el of document.querySelectorAll<HTMLButtonElement>("[data-url]")) {
  el.addEventListener("click", () => {
    address.value = el.dataset.url ?? "";
    go();
  });
}

html.value = SAMPLE_HTML;
new ResizeObserver(() => {
  if (viewer) fitCanvas();
}).observe(stage);

// A shared link names a URL to browse, or #render for the editor; otherwise the sample shows.
const shared = location.hash.length > 1 ? decodeURIComponent(location.hash.slice(1)) : "";
if (shared === "render") {
  setMode("render");
  void load(SAMPLE_HTML);
} else if (shared && !shared.startsWith("<")) {
  address.value = shared;
  void load(shared);
} else {
  void load(SAMPLE_HTML);
}
