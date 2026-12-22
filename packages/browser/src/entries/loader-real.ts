// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Loads the real page-renderer bundle (packages/page-renderer/dist) through the loader. The
// renderer's own wasm (renderer-core/pkg) is not built in this checkout, so wasm-glue.js is a
// stub whose initSync instantiates a tiny wasm that exports a memory; everything else is the
// production bundle running unmodified.

import { BrowserWorkerLoader, type BrowserWorkerCode } from "../loader/index.ts";

// (module (memory (export "memory") 1))
const MEMORY_WASM = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 1, 7, 10, 1, 6, 109, 101, 109, 111, 114, 121, 2, 0,
]);

const GLUE_STUB = `
  export function initSync({ module }) { return new WebAssembly.Instance(module, {}); }
  export class SceneRasterizer { resetResources() {} reserveFrame() {} }
  export function set_ks_tracing() {}
  export function set_ks_trace_parent() {}
  export function ks_set_emit_hook() {}
`;

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const scenarios = {
  async renderer(bundleSource: string) {
    const code: BrowserWorkerCode = {
      mainModule: "renderer.js",
      modules: {
        "renderer.js": bundleSource,
        "wasm-glue.js": GLUE_STUB,
        "core_bg.wasm": { wasm: MEMORY_WASM },
      },
      env: { KS_TAIL_TOKEN: "t", KS_INITIAL_RES: "64x64" },
    };
    const loaded = new BrowserWorkerLoader().load(code);
    const ep = loaded.getEntrypoint<any>("PageRenderer");
    const ping = await ep.ping();
    const memory = await ep.memoryStats();
    const kill = await ep.killIsolate("test").then(
      () => "resolved",
      (e: unknown) => message(e),
    );
    return { pong: typeof ping.pong, memory, kill, terminated: loaded.terminated };
  },
};

const STARTUP_INPUT = `
  export const hasHtml = false, htmlLength = 0, url = "about:blank", cookies = "";
  export const scriptDescriptors = [], userAgent = "ks-test", referrer = "", referrerPolicy = "";
  export const hasPreNav = false, hasClassicRegular = false, hasClassicAsync = false, moduleScriptCount = 0;
  export const moduleScriptUrls = [], moduleLoadErrors = {}, inlinedFonts = {};
  export const jsonModuleUrls = [], cdpDebug = false, lagWatchdog = false;
  export const pixelFree = true, fontDefer = false, fontProfile = "", resourceDrainQuietTurns = 0;
  export const csp = null, metaCsp = null, insertedBaked = [];
`;
const IMPORT_MAP = `
  export function resolveImportMap(spec) { return String(spec); }
  export function resolveModuleRegistryUrl(url) { return String(url); }
`;
const WASM_REGISTRY = `
  import empty from "./__ks_empty.wasm";
  export const emptyModule = empty, bakedWasm = {}, manifest = {};
`;

export interface PageScriptSources {
  pageScript: string;
  domShim: string;
  internalState: string;
  coreGlue: string;
  coreWasmUrl: string;
}

const scenariosReal = {
  async pageScript(src: PageScriptSources) {
    const bytes = await (await fetch(src.coreWasmUrl)).arrayBuffer();
    const code: BrowserWorkerCode = {
      mainModule: "page.js",
      modules: {
        "page.js": src.pageScript,
        "dom-shim.js": src.domShim,
        "internal-state.js": src.internalState,
        "wasm-glue.js": src.coreGlue,
        "core_bg.wasm": { wasm: bytes },
        "__ks_empty.wasm": { wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) },
        "__ks_startup_probe_input.js": STARTUP_INPUT,
        "__ks_import_map.js": IMPORT_MAP,
        "__ks_wasm_registry.js": WASM_REGISTRY,
      },
      env: {},
    };
    const loaded = new BrowserWorkerLoader().load(code);
    const ep = loaded.getEntrypoint<any>("PageScript", {
      props: { KS_TAIL_TOKEN: "t", KS_ISOLATE_STAMP: "s" },
    });
    const t0 = performance.now();
    const response = await ep.fetch(new Request("https://page.test/"));
    const bootMs = Math.round(performance.now() - t0);
    const status = response.status;
    const text = await response.text();
    const kill = await ep.killIsolate("test").then(
      () => "resolved",
      (e: unknown) => message(e),
    );
    return { status, text, kill, bootMs };
  },
};

declare global {
  interface Window {
    __realTests: typeof scenarios & typeof scenariosReal;
  }
}
window.__realTests = { ...scenarios, ...scenariosReal };
const statusEl = document.getElementById("status");
if (statusEl) statusEl.textContent = "ready";
