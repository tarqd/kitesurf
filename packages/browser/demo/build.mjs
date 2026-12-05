#!/usr/bin/env node
// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Assembles demo/.site, the demo Worker's static assets: the page, the two bundles it loads, the
// core and renderer wasm and the engine fonts. Needs the core wasm staged (pnpm run build).

import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEMO = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(DEMO, "..");
const SITE = join(DEMO, ".site");
// Workers static assets refuse a file over 25 MiB.
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

const dist = mkdtempSync(join(tmpdir(), "kiteloop-dist-"));
try {
  execFileSync(process.execPath, [join(ROOT, "scripts/build.mjs")], {
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, KS_BROWSER_DIST: dist },
  });
  rmSync(SITE, { recursive: true, force: true });
  mkdirSync(join(SITE, "dist"), { recursive: true });
  copyFileSync(join(DEMO, "index.html"), join(SITE, "index.html"));
  for (const file of ["demo.js", "engine-viewer.js"]) {
    copyFileSync(join(dist, file), join(SITE, "dist", file));
  }
  // The engine bundle fetches these relative to itself (src/engine-host/esbuild-options.mjs).
  cpSync(join(dist, "core"), join(SITE, "dist", "core"), { recursive: true });
  cpSync(join(dist, "renderer-core"), join(SITE, "dist", "renderer-core"), { recursive: true });
  // env.FONT_ASSETS serves /fonts/* from the page origin (src/engine-host/env.ts).
  cpSync(resolve(ROOT, "../engine/public/fonts"), join(SITE, "fonts"), {
    recursive: true,
    dereference: true,
  });
} finally {
  rmSync(dist, { recursive: true, force: true });
}

const wasm = join(SITE, "dist/core/kitesurf_core_bg.wasm");
const size = statSync(wasm).size;
if (size > MAX_ASSET_BYTES) {
  console.error(`[kiteloop] ${wasm} is ${size} bytes, over the 25 MiB static asset limit`);
  process.exitCode = 1;
} else {
  console.log(`[kiteloop] site ready in ${SITE} (core wasm ${(size / 2 ** 20).toFixed(1)} MiB)`);
}
