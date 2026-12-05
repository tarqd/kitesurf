// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RENDERER_BUNDLE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../page-renderer/dist/page-renderer.js",
);

test("the real page-renderer bundle runs behind the loader", async ({ page }) => {
  test.skip(!existsSync(RENDERER_BUNDLE), "page-renderer bundle is not built");
  await page.goto("/loader-real.html");
  await expect(page.locator("#status")).toHaveText("ready");
  const source = readFileSync(RENDERER_BUNDLE, "utf8");
  const out = await page.evaluate((s) => (window as any).__realTests.renderer(s), source);
  expect(out.pong).toBe("number");
  expect(out.memory.bytes).toBe(65536);
  expect(out.kill).toContain("abortIsolate() was called");
  expect(out.terminated).toBe(true);
});

test("the real page-script bundle boots behind the loader", async ({ page }) => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const files = {
    pageScript: resolve(root, "page-script/dist/page-script.js"),
    domShim: resolve(root, "dom-shim/dist/dom-shim.js"),
    internalState: resolve(root, "page-script/dist/internal-state.js"),
    coreGlue: resolve(root, "core/pkg/kitesurf_core.glue.js"),
  };
  test.skip(!Object.values(files).every(existsSync), "page-script bundles or core glue not built");
  test.setTimeout(120_000);
  const logs: string[] = [];
  page.on("console", (m) => logs.push(m.text()));
  page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
  await page.goto("/loader-real.html");
  await expect(page.locator("#status")).toHaveText("ready");
  const sources = {
    pageScript: readFileSync(files.pageScript, "utf8"),
    domShim: readFileSync(files.domShim, "utf8"),
    internalState: readFileSync(files.internalState, "utf8"),
    coreGlue: readFileSync(files.coreGlue, "utf8"),
    coreWasmUrl: "/dist/core/kitesurf_core_bg.wasm",
  };
  const out = await page
    .evaluate((s) => (window as any).__realTests.pageScript(s), sources)
    .catch((e) => ({ error: String(e), logs }));
  console.log(JSON.stringify(out));
  expect(out.status).toBe(404);
  expect(out.text).toBe("PageScript");
  expect(out.kill).toContain("abortIsolate() was called");
});
