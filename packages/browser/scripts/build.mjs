#!/usr/bin/env node
// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Bundles each harness entry (src/entries/*.ts) to dist/<name>.js and stages the core wasm
// and glue in dist/core/. Run after the core wasm is built (scripts/build-wasm.mjs).

import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workerTextPlugin } from "../src/loader/esbuild-plugin.mjs";
import { engineHostBuildOptions } from "../src/engine-host/esbuild-options.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// KS_BROWSER_DIST builds elsewhere (scripts/serve.mjs reads the same variable).
const DIST = process.env.KS_BROWSER_DIST
  ? resolve(process.env.KS_BROWSER_DIST)
  : join(ROOT, "dist");
const CORE_PKG = resolve(ROOT, "../core/pkg");
const ENTRIES = join(ROOT, "src/entries");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, "core"), { recursive: true });

for (const f of ["kitesurf_core_bg.wasm", "kitesurf_core.js", "kitesurf_core.glue.js"]) {
  const src = join(CORE_PKG, f);
  if (existsSync(src)) copyFileSync(src, join(DIST, "core", f));
  else console.warn(`[browser] missing ${src}; run node scripts/build-wasm.mjs first`);
}

// The engine bundle fetches the renderer wasm from here (src/engine-host/esbuild-options.mjs).
{
  const src = resolve(ROOT, "../renderer-core/pkg/renderer_core_bg.wasm");
  mkdirSync(join(DIST, "renderer-core"), { recursive: true });
  if (existsSync(src)) copyFileSync(src, join(DIST, "renderer-core", "renderer_core_bg.wasm"));
  else console.warn(`[browser] missing ${src}; the renderer wasm build is needed`);
}

// puppeteer-core's browser build still reaches Node-only code through dynamic imports (the
// `channel` connect path and launchers), which no browser run executes. Resolve it, from
// puppeteer-core alone, to a module whose every property access throws, so a use fails loudly.
const nodeOnlyEmptyPlugin = {
  name: "kitesurf-node-only-empty",
  setup(b) {
    b.onResolve({ filter: /^(node:.*|@puppeteer\/browsers)$/ }, (args) => {
      if (!args.importer.replaceAll("\\", "/").includes("/node_modules/puppeteer-core/")) return;
      return { path: args.path, namespace: "ks-node-only-empty" };
    });
    b.onLoad({ filter: /.*/, namespace: "ks-node-only-empty" }, (args) => ({
      // The interop helpers probe `__esModule` and `then`; anything else is a real use.
      contents: `const name = ${JSON.stringify(args.path)};
module.exports = new Proxy({}, {
  get(_, key) {
    if (key === "__esModule" || key === "then" || typeof key === "symbol") return undefined;
    throw new Error("kitesurf: " + name + " is Node-only and unavailable in the browser (" + String(key) + ")");
  },
});`,
      loader: "js",
    }));
  },
};

const allEntries = existsSync(ENTRIES)
  ? readdirSync(ENTRIES)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(ENTRIES, f))
  : [];
// Entries that bundle the engine's module graph need the Workers-only stubs and text loaders.
const isEngineEntry = (f) => /[\\/]engine-[^\\/]*\.ts$/.test(f);
const entryPoints = allEntries.filter((f) => !isEngineEntry(f));
const engineEntryPoints = allEntries.filter(isEngineEntry);

await build({
  entryPoints,
  outdir: DIST,
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "browser",
  sourcemap: true,
  logLevel: "info",
  // Loaded-worker sources (page-script, dom-shim, page-renderer bundles) import as text.
  loader: { ".glue.js": "text", ".wasm": "binary" },
  plugins: [workerTextPlugin, nodeOnlyEmptyPlugin],
});

if (engineEntryPoints.length > 0) {
  await build({
    entryPoints: engineEntryPoints,
    outdir: DIST,
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    sourcemap: true,
    logLevel: "info",
    ...engineHostBuildOptions,
  });
}
