// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The public demo page (demo/index.html): a small browser window around the live viewport, with
// back, forward, reload, an address bar, bookmarks and an HTML editor panel. The engine runs in a
// Web Worker; its network requests go to the same origin's proxy.

import { ABOUT_HTML, ABOUT_URL } from "../demo/about-page.ts";
import { faviconFor } from "../demo/favicons.ts";
import { CdpClient } from "../viewer/cdp-client.ts";
import { startEngineWorker, type EngineConnection } from "../viewer/engine-worker.ts";
import { MAX_PIXEL_RATIO, Viewer } from "../viewer/viewer.ts";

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
const tabIcon = byId("favicon");

const SAMPLE_HTML = `<title>My page</title>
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
<p>Edit this HTML and press <b>Render</b>. Kitesurf lays it out and paints it, and its
script runs in the engine's own worker.</p>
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
// Markup we render has no URL of its own: the address shows `url` (about:kiteloop, or blank for
// the editor's HTML) and reload renders it again, until a navigation (typed, history or a link
// in the page) replaces it.
let internal: { url: string; html: string } | undefined;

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
  if (internal) url = internal.url;
  address.value = url === "about:blank" || url.startsWith("data:") ? "" : url;
};

// A site's own icon when it has one, else a letter tile in the given colour.
const setIcon = function (
  el: HTMLElement,
  src: string | undefined,
  letter: string,
  color: string,
): void {
  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    el.replaceChildren(img);
    el.classList.add("has-image");
  } else {
    el.textContent = letter;
    el.style.background = color;
    el.classList.remove("has-image");
  }
};

let iconFor = "";
const refreshTabIcon = async function (v: Viewer, url: string): Promise<void> {
  const page = URL.parse(url);
  if (internal || !page || !page.protocol.startsWith("http")) {
    iconFor = "";
    setIcon(tabIcon, undefined, "K", "var(--accent)");
    return;
  }
  if (iconFor === page.origin) return;
  iconFor = page.origin;
  setIcon(
    tabIcon,
    undefined,
    page.hostname.replace(/^www\./, "")[0]?.toUpperCase() ?? "?",
    "#8a939e",
  );
  const r = await v
    .page("Runtime.evaluate", {
      expression: `document.querySelector('link[rel~="icon" i]')?.href ?? ""`,
      returnByValue: true,
    })
    .catch(() => undefined);
  const hint = typeof r?.result?.value === "string" && r.result.value ? r.result.value : undefined;
  const src = await faviconFor(url, hint);
  if (src && iconFor === page.origin) setIcon(tabIcon, src, "", "");
};

// The page renders at the screen's density, so text and borders are sharp on a HiDPI display.
const screenRatio = (): number => Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);

// Fits the viewport to the stage; the viewer restarts its screencast when the size changes. The
// canvas holds device pixels, so its attributes are the stage's CSS size times the ratio.
const fitCanvas = (): void => {
  const ratio = viewer?.pixelRatio ?? screenRatio();
  const width = Math.round(Math.max(320, Math.floor(stage.clientWidth)) * ratio);
  const height = Math.round(Math.max(240, Math.floor(stage.clientHeight)) * ratio);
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
    if (current) {
      showUrl(current.url);
      void refreshTabIcon(v, current.url);
    }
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
  client.on("Page.frameRequestedNavigation", (params, ev) => {
    if (!mine(ev)) return;
    // Markup we render has a synthetic origin the engine gives no network, so a link out of
    // it would fail in place. Open the target as a fresh top-level navigation instead.
    const leavingMarkup = internal !== undefined && /^https?:/.test(params.url);
    internal = undefined;
    if (leavingMarkup) navigate(params.url);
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
    const v = new Viewer({ canvas, client, format: "jpeg", pixelRatio: screenRatio() });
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
  if (url === ABOUT_URL) {
    history.replaceState(null, "", location.pathname);
    openAbout();
    return;
  }
  internal = undefined;
  address.value = url;
  address.blur();
  history.replaceState(null, "", `#${encodeURIComponent(url)}`);
  title.textContent = url;
  void run((v) => v.load(url), `load ${URL.parse(url)?.host || url}`).then(() => canvas.focus());
};

const renderMarkup = function (text: string, url = ""): void {
  internal = { url, html: text };
  address.value = url;
  void run((v) => v.load(text), url ? `open ${url}` : "render the HTML");
};

const openAbout = (): void => renderMarkup(ABOUT_HTML, ABOUT_URL);

// Back and forward move through the engine's history, which rendered markup is not part of.
// Its first entry is the blank document about:kiteloop was rendered into, so it shows that again.
const go = function (delta: number): void {
  internal = undefined;
  void run(async (v) => {
    const h = await v.page("Page.getNavigationHistory");
    const entries = h.entries ?? [];
    // A link out of rendered markup leaves the engine's failed attempt next to our own
    // navigation, so step over neighbouring entries for the same URL.
    let index = h.currentIndex + delta;
    while (entries[index]?.url === entries[h.currentIndex]?.url) index += delta;
    while (delta > 0 && entries[index] && entries[index + 1]?.url === entries[index].url) index++;
    const entry = entries[index];
    if (!entry) return;
    await v.page("Page.navigateToHistoryEntry", { entryId: entry.id });
    if (entry.url === "about:blank") {
      internal = { url: ABOUT_URL, html: ABOUT_HTML };
      await v.load(ABOUT_HTML);
    }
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
  if (internal) renderMarkup(internal.html, internal.url);
  else void run((v) => v.page("Page.reload"));
});
toggleEditor.addEventListener("click", () => {
  setEditor(!document.body.classList.contains("editing"));
});
// A fallback for a field the tap did not recognise; it must be a click, or no keyboard shows.
byId("show-keyboard").addEventListener("click", () => viewer?.showKeyboard());
byId("close-editor").addEventListener("click", () => setEditor(false));
byId("render").addEventListener("click", () => renderMarkup(html.value));
for (const el of document.querySelectorAll<HTMLButtonElement>(".bookmarks button")) {
  const url = el.dataset.url ?? ABOUT_URL;
  el.addEventListener("click", () => navigate(url));
  const tile = el.querySelector("b");
  if (tile && url.startsWith("http")) {
    void faviconFor(url).then((src) => {
      if (src) setIcon(tile, src, "", "");
    });
  }
}

html.value = SAMPLE_HTML;
// Zooming the page or moving the window to another screen changes the density; each change
// arms a query for the next one, since a resolution query only fires for its own value.
const followScreenRatio = (): void => {
  const query = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  query.addEventListener(
    "change",
    () => {
      if (viewer) void viewer.setPixelRatio(screenRatio());
      followScreenRatio();
    },
    { once: true },
  );
};
followScreenRatio();
new ResizeObserver(() => {
  if (viewer) fitCanvas();
}).observe(stage);

// A shared link names a URL to open, or #render for the editor; otherwise about:kiteloop shows.
const shared = location.hash.length > 1 ? decodeURIComponent(location.hash.slice(1)) : "";
if (shared === "render") {
  setEditor(true);
  renderMarkup(SAMPLE_HTML);
} else if (shared && !shared.startsWith("<")) {
  navigate(shared);
} else {
  openAbout();
}
