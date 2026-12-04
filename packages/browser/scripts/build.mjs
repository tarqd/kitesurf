#!/usr/bin/env node
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Bundles each harness entry (src/entries/*.ts) to dist/<name>.js and stages the core wasm
// and glue in dist/core/. Run after the core wasm is built (scripts/build-wasm.mjs).

import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const CORE_PKG = resolve(ROOT, "../core/pkg");
const ENTRIES = join(ROOT, "src/entries");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, "core"), { recursive: true });

for (const f of ["kitesurf_core_bg.wasm", "kitesurf_core.js", "kitesurf_core.glue.js"]) {
  const src = join(CORE_PKG, f);
  if (existsSync(src)) copyFileSync(src, join(DIST, "core", f));
  else console.warn(`[browser] missing ${src}; run node scripts/build-wasm.mjs first`);
}

const entryPoints = existsSync(ENTRIES)
  ? readdirSync(ENTRIES)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(ENTRIES, f))
  : [];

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
});
