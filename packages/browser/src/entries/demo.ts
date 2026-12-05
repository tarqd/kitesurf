// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The public demo page (demo/index.html): a small browser window around the live viewport, with
// back, forward, reload, an address bar, bookmarks and an HTML editor panel. The engine runs in a
// Web Worker; its network requests go to the same origin's proxy.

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

const address = byId<HTMLInputElement>("address");
const html = byId<HTMLTextAreaElement>("html");
const canvas = byId<HTMLCanvasElement>("screen");
const stage = byId("stage");
const title = byId("title");
const errorBox = byId("error");
const timing = byId("timing");
const back = byId<HTMLButtonElement>("back");
const forward = byId<HTMLButtonElement>("forward");
const toggleEditor = byId<HTMLButtonElement>("toggle-editor");

const SAMPLE_HTML = `<title>Welcome to Kiteloop</title>
<style>
  body { font: 18px/1.5 system-ui, sans-serif; margin: 0; padding: 32px;
         background: linear-gradient(135deg, #fef6e4, #f3d2c1); }
  h1 { color: #d1495b; margin: 0 0 8px; }
  .cards { display: flex; flex-wrap: wrap; gap: 16px; margin: 24px 0; }
  .card { flex: 1 1 160px; padding: 16px; border-radius: 12px; background: #8bd3dd;
          box-shadow: 0 4px 12px rgb(0 0 0 / 0.15); }
  button { font: inherit; padding: 8px 16px; border-radius: 8px; border: 0;
           background: #001858; color: white; cursor: pointer; }
</style>
<h1>Hello from Kitesurf</h1>
<p>This page was laid out and painted by a browser engine running in WebAssembly,
inside your browser tab. Pick a bookmark or type a URL above, or press
<b>&lt;/&gt;</b> to render your own HTML.</p>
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
// Loads in flight, ours or the page's own (a clicked link); the progress bar shows while any run.
let pending = 0;
let pageLoading = false;
// Rendered markup has no URL of its own: the address stays blank, and reload renders it again,
// until a navigation (typed, history or a link in the page) replaces it.
let markup: string | undefined;

const setBusy = (): void => {
  document.body.classList.toggle("busy", pending > 0 || pageLoading);
};

const showError = (message: string | undefined): void => {
  errorBox.textContent = message ?? "";
  errorBox.classList.toggle("shown", Boolean(message));
};

// The address bar shows where the page is, except for rendered markup, which has no URL.
const showUrl = (url: string): void => {
  if (document.activeElement === address) return;
  if (markup !== undefined) url = "";
  address.value = url === "about:blank" || url.startsWith("data:") ? "" : url;
};

// Fits the viewport to the stage; the viewer restarts its screencast when the size changes.
const fitCanvas = (): void => {
  const width = Math.max(320, Math.floor(stage.clientWidth));
  const height = Math.max(240, Math.floor(stage.clientHeight));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
};

const refreshChrome = async function (v: Viewer): Promise<void> {
  try {
    const history = await v.page("Page.getNavigationHistory");
    const index: number = history.currentIndex ?? 0;
    const entries: Array<{ url: string }> = history.entries ?? [];
    back.disabled = index <= 0;
    forward.disabled = index >= entries.length - 1;
    const current = entries[index];
    if (current) showUrl(current.url);
  } catch {
    back.disabled = forward.disabled = true;
  }
  try {
    const r = await v.page("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    });
    const text = typeof r.result?.value === "string" ? r.result.value.trim() : "";
    title.textContent = text || address.value || "New Tab";
    document.title = `${title.textContent} · Kiteloop`;
  } catch {
    // The page is between documents; the next navigation event refreshes the title.
  }
};

// Follows the page's own navigations (links, history, script) as well as the ones we start.
const watchPage = function (v: Viewer, client: CdpClient): void {
  const mine = (ev: { sessionId?: string }): boolean => ev.sessionId === v.sessionId;
  client.on("Page.frameRequestedNavigation", (_params, ev) => {
    if (mine(ev)) markup = undefined;
  });
  client.on("Page.frameNavigated", (params, ev) => {
    if (!mine(ev) || params.frame?.parentId) return;
    showUrl(params.frame?.url ?? "");
    void refreshChrome(v);
  });
  client.on("Page.navigatedWithinDocument", (params, ev) => {
    if (!mine(ev)) return;
    showUrl(params.url ?? "");
    void refreshChrome(v);
  });
  client.on("Page.frameStartedLoading", (_params, ev) => {
    if (!mine(ev)) return;
    pageLoading = true;
    setBusy();
  });
  client.on("Page.frameStoppedLoading", (_params, ev) => {
    if (!mine(ev)) return;
    pageLoading = false;
    setBusy();
    void refreshChrome(v);
  });
};

// One engine per tab; a dead engine is replaced on the next load.
const ensureViewer = function (): Promise<Viewer> {
  if (viewer && !viewer.closedReason) return Promise.resolve(viewer);
  starting ??= (async () => {
    engine?.close();
    fitCanvas();
    const conn = await startEngineWorker("/dist/engine-viewer.js", { proxyUrl: location.origin });
    engine = conn;
    const client = new CdpClient(conn.port);
    conn.onClose = () => client.fail("engine worker closed");
    const v = new Viewer({ canvas, client, format: "jpeg" });
    v.onclose = (reason) => {
      pageLoading = false;
      setBusy();
      showError(`The engine stopped (${reason}). Load a page to start it again.`);
    };
    await v.start();
    await v.page("Page.enable").catch(() => undefined);
    watchPage(v, client);
    viewer = v;
    window.ksDemo = v;
    return v;
  })().finally(() => {
    starting = undefined;
  });
  return starting;
};

// Runs one engine action with the progress bar, the error banner and the timing line.
const run = async function (
  action: (v: Viewer) => Promise<unknown>,
  what = "load the page",
): Promise<void> {
  pending++;
  setBusy();
  showError(undefined);
  const started = performance.now();
  try {
    const v = await ensureViewer();
    await action(v);
    timing.textContent = `Last load: ${Math.round(performance.now() - started)} ms.`;
    await refreshChrome(v);
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).replace(/^kitesurf proxy: /, "");
    showError(`Couldn't ${what}: ${reason}`);
  } finally {
    pending--;
    setBusy();
  }
};

// A bare host name becomes an https URL, as in a browser's address bar.
const normalizeAddress = (value: string): string => {
  const text = value.trim();
  if (!text || /^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  return `https://${text}`;
};

const navigate = function (url: string): void {
  if (!url) return;
  markup = undefined;
  address.value = url;
  address.blur();
  history.replaceState(null, "", `#${encodeURIComponent(url)}`);
  title.textContent = url;
  void run((v) => v.load(url), `load ${URL.parse(url)?.host || url}`).then(() => canvas.focus());
};

const renderMarkup = function (text: string): void {
  markup = text;
  address.value = "";
  void run((v) => v.load(text), "render the HTML");
};

// Back and forward move through the engine's history, which rendered markup is not part of.
const go = function (delta: number): void {
  markup = undefined;
  void run(async (v) => {
    const h = await v.page("Page.getNavigationHistory");
    const entry = h.entries?.[h.currentIndex + delta];
    if (entry) await v.page("Page.navigateToHistoryEntry", { entryId: entry.id });
  });
};

const setEditor = function (open: boolean): void {
  document.body.classList.toggle("editing", open);
  toggleEditor.setAttribute("aria-pressed", String(open));
  history.replaceState(null, "", open ? "#render" : location.pathname);
  if (open) html.focus();
};

byId("address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  navigate(normalizeAddress(address.value));
});
address.addEventListener("focus", () => address.select());
back.addEventListener("click", () => go(-1));
forward.addEventListener("click", () => go(1));
byId("reload").addEventListener("click", () => {
  if (markup !== undefined) renderMarkup(markup);
  else void run((v) => v.page("Page.reload"));
});
toggleEditor.addEventListener("click", () => {
  setEditor(!document.body.classList.contains("editing"));
});
byId("close-editor").addEventListener("click", () => setEditor(false));
byId("render").addEventListener("click", () => renderMarkup(html.value));
for (const el of document.querySelectorAll<HTMLButtonElement>(".bookmarks button")) {
  el.addEventListener("click", () => {
    if (el.dataset.url) navigate(el.dataset.url);
    else renderMarkup(SAMPLE_HTML);
  });
}

html.value = SAMPLE_HTML;
new ResizeObserver(() => {
  if (viewer) fitCanvas();
}).observe(stage);

// A shared link names a URL to open, or #render for the editor; otherwise the welcome page shows.
const shared = location.hash.length > 1 ? decodeURIComponent(location.hash.slice(1)) : "";
if (shared === "render") {
  setEditor(true);
  renderMarkup(SAMPLE_HTML);
} else if (shared && !shared.startsWith("<")) {
  navigate(shared);
} else {
  renderMarkup(SAMPLE_HTML);
}
