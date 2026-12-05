// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Runs the core wasm in a module Web Worker: HTML string in, RGBA pixels out. The glue is the
// workerd build, so init is `initSync({ module })` on a module this file compiles itself.

import {
  DomHandle,
  __setBridgeFetchResource,
  initSync,
  ks_render_html_to_image,
  register_ua_fonts,
  uaFontProfile,
} from "kitesurf-core";
import type {
  InitTimings,
  MemoryStats,
  WireError,
  WorkerRequest,
  WorkerResponse,
} from "./protocol.ts";

const WASM_URL = new URL("/dist/core/kitesurf_core_bg.wasm", self.location.href).href;
const FONT_BASE = new URL("/fonts/", self.location.href).href;
const FONT_PROFILE = "noto";
const MONO_FACE = "NotoSansMono.ttf";
const BASE_URL = "https://kitesurf.local/";

const FETCH_TIMEOUT_MS = 30_000;
let memory: WebAssembly.Memory | null = null;

const post = function (msg: WorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(msg, { transfer });
};

const isTimeout = function (e: unknown): boolean {
  return e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
};

// Runs a startup fetch step under a deadline; a timeout rejects with a message naming the URL.
const withDeadline = async function <T>(
  url: string,
  step: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  try {
    return await step(AbortSignal.timeout(FETCH_TIMEOUT_MS));
  } catch (e) {
    if (isTimeout(e)) throw new Error(`timed out after ${FETCH_TIMEOUT_MS}ms fetching ${url}`);
    throw e;
  }
};

const fetchBytes = function (url: string): Promise<Uint8Array> {
  return withDeadline(url, async (signal) => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  });
};

const toWireError = function (e: unknown): WireError {
  if (e instanceof Error) return { name: e.name, message: e.message, stack: e.stack };
  return { name: "Error", message: String(e) };
};

const memoryStats = function (): MemoryStats {
  return { wasmMemoryBytes: memory ? memory.buffer.byteLength : 0 };
};

// The profile names its own faces; "" paths are skipped (serif loads on demand upstream, so
// M0 fetches it up front and lets pages name serif families).
const initCore = async function (): Promise<InitTimings> {
  const t0 = performance.now();
  let wasmBytes = 0;
  const compiled = withDeadline(WASM_URL, async (signal) => {
    const res = await fetch(WASM_URL, { signal });
    if (!res.ok) throw new Error(`${WASM_URL}: HTTP ${res.status}`);
    const module = await WebAssembly.compileStreaming(res);
    // The streamed response has no content-length; resource timing has the decoded size.
    const entry = performance.getEntriesByName(WASM_URL)[0] as
      | PerformanceResourceTiming
      | undefined;
    wasmBytes = entry?.decodedBodySize ?? 0;
    return { module, at: performance.now() };
  });
  const fontsStart = performance.now();
  const fontData = (async () => {
    // The profile JSON needs core, so the face list is fixed here and checked after init.
    const names = ["NotoSans.ttf", "NotoSans-Italic.ttf", "NotoSerif.ttf", MONO_FACE];
    const bytes = await Promise.all(names.map((n) => fetchBytes(FONT_BASE + n)));
    return { bytes, at: performance.now() };
  })();
  const [{ module, at: compiledAt }, { bytes: fonts, at: fontsAt }] = await Promise.all([
    compiled,
    fontData,
  ]);
  const wasmFetchCompileMs = compiledAt - t0;
  const fontFetchMs = fontsAt - fontsStart;

  const tInst = performance.now();
  // The workerd bridge hook must be set before init; page resources are not fetched in M0.
  __setBridgeFetchResource(() => {});
  const exports = initSync({ module });
  const instantiateMs = performance.now() - tInst;
  memory = exports.memory;

  const profile: { faces: string[] } = JSON.parse(uaFontProfile(FONT_PROFILE));
  const want = [
    "/fonts/NotoSans.ttf",
    "/fonts/NotoSans-Italic.ttf",
    "",
    "",
    "/fonts/NotoSerif.ttf",
  ];
  if (
    profile.faces[0] !== want[0] ||
    profile.faces[1] !== want[1] ||
    profile.faces[4] !== want[4]
  ) {
    throw new Error(`UA font profile changed: ${JSON.stringify(profile.faces)}`);
  }
  const empty = new Uint8Array(0);
  const [sans, sansItalic, serif, mono] = fonts;
  const tReg = performance.now();
  const ok = register_ua_fonts(
    sans,
    sansItalic,
    empty,
    empty,
    serif,
    empty,
    empty,
    empty,
    empty,
    mono,
    FONT_PROFILE,
  );
  if (!ok) throw new Error("register_ua_fonts failed");
  const fontRegisterMs = performance.now() - tReg;

  return {
    wasmFetchCompileMs,
    instantiateMs,
    fontFetchMs,
    fontRegisterMs,
    totalMs: performance.now() - t0,
    wasmBytes,
    fontBytes: fonts.reduce((n, b) => n + b.byteLength, 0),
  };
};

const decodePng = async function (png: Uint8Array): Promise<ImageData> {
  const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: "image/png" }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
};

const render = async function (id: number, html: string, width: number, height: number) {
  const t0 = performance.now();
  // Parse, style, layout and raster in one core call. Fonts are the registered UA faces.
  const png = ks_render_html_to_image(html, BASE_URL, width, height, "png", 90);
  const coreMs = performance.now() - t0;
  // The core API reports an empty image with no error text; the Rust message is not exposed.
  if (png.byteLength === 0) throw new Error("core returned no image (error text not exposed)");
  const t1 = performance.now();
  const image = await decodePng(png);
  const decodeMs = performance.now() - t1;
  const pixels = image.data.buffer as ArrayBuffer;
  post(
    {
      type: "frame",
      id,
      width: image.width,
      height: image.height,
      pixels,
      timings: { coreMs, decodeMs, pngBytes: png.byteLength },
      memory: memoryStats(),
    },
    [pixels],
  );
};

// A deliberate Rust panic: `panicProbe` panics while holding the document's borrow_mut guard.
// The same handle must survive it: not poisoned, node table intact.
const panicProbe = function (id: number): void {
  const dom = new DomHandle("<p>probe</p>", BASE_URL);
  try {
    let threw = false;
    let message = "";
    try {
      dom.panicProbe("borrow-mut-then-panic");
    } catch (e) {
      threw = true;
      message = e instanceof Error ? e.message : String(e);
    }
    const isPoisoned = dom.isPoisoned();
    const nodeCount = dom.nodeCount();
    let terminated = false;
    try {
      ks_render_html_to_image("<p>after</p>", BASE_URL, 8, 8, "png", 90);
    } catch (e) {
      terminated = true;
      message += ` | after-panic render: ${String(e)}`;
    }
    post({ type: "panic-result", id, threw, message, isPoisoned, nodeCount, terminated });
  } finally {
    dom.free();
  }
};

// Requests run one at a time, in arrival order, so frames come back in request order.
let queue: Promise<void> = Promise.resolve();
let ready: Promise<void> = Promise.resolve();

self.addEventListener("message", (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  queue = queue.then(async () => {
    try {
      await ready;
      if (req.type === "render") await render(req.id, req.html, req.width, req.height);
      else if (req.type === "panic") panicProbe(req.id);
      else post({ type: "stats", id: req.id, memory: memoryStats() });
    } catch (e) {
      post({ type: "error", id: req.id, error: toWireError(e) });
    }
  });
});

ready = initCore().then(
  (timings) => post({ type: "ready", timings, memory: memoryStats() }),
  (e) => {
    post({ type: "init-error", error: toWireError(e) });
    throw e;
  },
);
ready.catch(() => {});
