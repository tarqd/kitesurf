// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// esbuild settings for bundling the engine's module graph for a browser Web Worker. Missing
// build outputs (core wasm, loaded-worker bundles) resolve to stubs so the graph still links.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workerTextPlugin } from "../loader/esbuild-plugin.mjs";
import { esbuildTwinGuard } from "../../../../scripts/declaration-twin-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGES = resolve(HERE, "../../..");
const STUBS = join(HERE, "stubs");
// The staged wasm packages are linked by default. KS_ENGINE_HOST_REAL_WASM=0 stubs them, for a
// quick build of entries (the probe) that never parse a page.
const REAL_WASM = process.env.KS_ENGINE_HOST_REAL_WASM !== "0";
// src/shims/cloudflare-workers.ts is the loaded-worker runtime: it blocks on top-level await
// until a parent's init message arrives, so it cannot back the engine's own (parent) worker.
// The engine host uses its own minimal stub; KS_ENGINE_HOST_CF_SHIM=1 aliases the shim instead.
const CF_SHIM = resolve(HERE, "../shims/cloudflare-workers.ts");
const USE_CF_SHIM = process.env.KS_ENGINE_HOST_CF_SHIM === "1";

const WASM_URL_NAMESPACE = "ks-wasm-url";
const WASM_FETCH_TIMEOUT_MS = 60_000;
// The bundle's globalThis slot holding each compiled module, keyed by its staged path.
const WASM_SLOT = "__ksCompiledWasm";

// packages/<pkg>/pkg/<file>_bg.wasm is staged by scripts/build.mjs at dist/<pkg>/<file>_bg.wasm,
// and the bundle sits at dist/<entry>.js.
const stagedWasmPath = (real) => {
  const parts = real.replaceAll("\\", "/").split("/");
  return `./${parts.at(-3)}/${parts.at(-1)}`;
};

const WASM_OUTPUTS = ["core/pkg/kitesurf_core_bg.wasm", "renderer-core/pkg/renderer_core_bg.wasm"];

// A wasm stub with its own top-level await deadlocks the bundle: esbuild wraps the cyclic engine
// graph in lazy async initialisers that never settle. So the one top-level await lives in a
// banner, ahead of every module, and the stubs read the result synchronously. Every consumer
// shares one WebAssembly.Module (workerd's CompiledWasm shape), compiled once.
const wasmBanner = () => {
  const entries = WASM_OUTPUTS.filter((rel) => REAL_WASM && existsSync(join(PACKAGES, rel))).map(
    (rel) => `${JSON.stringify(stagedWasmPath(join(PACKAGES, rel)))}: WebAssembly.compileStreaming(
      fetch(new URL(${JSON.stringify(stagedWasmPath(join(PACKAGES, rel)))}, import.meta.url), {
        signal: AbortSignal.timeout(${WASM_FETCH_TIMEOUT_MS}),
      }),
    )`,
  );
  if (entries.length === 0) return "";
  return `globalThis.${WASM_SLOT} = Object.fromEntries(
  await Promise.all(Object.entries({
    ${entries.join(",\n    ")},
  }).map(async ([key, pending]) => [key, await pending])),
);
`;
};

const wasmSlotModule = (url) => `export default globalThis.${WASM_SLOT}[${JSON.stringify(url)}];\n`;

/** Resolves a module only the Workers runtime or a wasm build provides. */
function engineHostPlugin() {
  const stub = (name) => join(STUBS, name);
  const built = (pkgRelative) => existsSync(join(PACKAGES, pkgRelative));
  return {
    name: "kitesurf-engine-host",
    setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
        path: USE_CF_SHIM && existsSync(CF_SHIM) ? CF_SHIM : stub("cloudflare-workers.ts"),
      }));
      b.onResolve({ filter: /^node:async_hooks$/ }, () => ({ path: stub("async-hooks.ts") }));
      // The wasm-bindgen package: real once core/pkg is staged by the wasm build.
      b.onResolve({ filter: /^kitesurf-core$/ }, () =>
        REAL_WASM && built("core/pkg/kitesurf_core.glue.js")
          ? undefined
          : { path: stub("core-missing.ts") },
      );
      b.onResolve({ filter: /^@kitesurf\/worker-script$/ }, () =>
        built("worker-script/dist/index.js") ? undefined : { path: stub("empty-text.ts") },
      );
      // Relative imports of unbuilt wasm outputs: *.glue.js is text, *_bg.wasm is bytes.
      b.onResolve({ filter: /\/pkg\/[^/]+\.glue\.js$/ }, (args) => {
        const real = resolve(args.resolveDir, args.path);
        return REAL_WASM && existsSync(real) ? { path: real } : { path: stub("empty-text.ts") };
      });
      // A built wasm stays out of the bundle: the banner (wasmBanner) compiles the file that
      // scripts/build.mjs stages in dist/, and this stub hands every importer that Module.
      b.onResolve({ filter: /\/pkg\/[^/]+_bg\.wasm$/ }, (args) => {
        const real = resolve(args.resolveDir, args.path);
        return REAL_WASM && existsSync(real)
          ? { path: real, namespace: WASM_URL_NAMESPACE }
          : { path: stub("empty-wasm.ts") };
      });
      b.onLoad({ filter: /.*/, namespace: WASM_URL_NAMESPACE }, (args) => ({
        contents: wasmSlotModule(stagedWasmPath(args.path)),
        loader: "js",
      }));
    },
  };
}

// The engine's wrangler.jsonc rules import these as text.
export const engineHostBuildOptions = {
  // workerTextPlugin: the loader embeds its worker-side shim as text.
  // The engine program is Workers-typed, so env.ts sees the loader through loader-types.ts.
  alias: { "browser-worker-loader": join(HERE, "../loader/index.ts") },
  // esbuildTwinGuard: fails the build if a declaration twin (loader-types.ts) is ever bundled.
  plugins: [workerTextPlugin, engineHostPlugin(), esbuildTwinGuard],
  banner: { js: wasmBanner() },
  loader: { ".glue.js": "text", ".wasm": "binary", ".css": "text", ".dat": "text" },
  define: { "process.env.NODE_ENV": '"production"' },
};
