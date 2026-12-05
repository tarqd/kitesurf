// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { readFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const WASM_PATH = fileURLToPath(new URL("../../core/pkg/kitesurf_core_bg.wasm", import.meta.url));

// Renders through the page's `ksRender` and reads RGBA back from the canvas it drew on.
async function renderAndSample(page: Page, html: string, points: [number, number][]) {
  return page.evaluate(
    async ({ html, points }) => {
      const info = await window.ksRender(html, 300, 200);
      const canvas = document.getElementById("out") as HTMLCanvasElement;
      const ctx = canvas.getContext("2d")!;
      const px = points.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
      return { info, px };
    },
    { html, points },
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto("/m0.html");
  await page.evaluate(() => window.ksReady);
});

test("a red box renders red, with white outside it", async ({ page }) => {
  const { px, info } = await renderAndSample(
    page,
    '<div style="background:rgb(255,0,0);width:100px;height:100px"></div>',
    [
      [50, 50],
      [150, 150],
    ],
  );
  expect(info.width).toBe(300);
  expect(px[0]).toEqual([255, 0, 0, 255]);
  expect(px[1]).toEqual([255, 255, 255, 255]);
});

// Ink statistics for a text render: bounding-box width of non-white pixels, the count of
// antialiased gray pixels, and a hash of the whole canvas.
async function inkOf(page: Page, text: string) {
  return page.evaluate(async (text) => {
    await window.ksRender(
      `<body style="margin:0;font:32px sans-serif"><div style="white-space:nowrap">${text}</div></body>`,
      400,
      60,
    );
    const ctx = (document.getElementById("out") as HTMLCanvasElement).getContext("2d")!;
    const { data, width, height } = ctx.getImageData(0, 0, 400, 60);
    let minX = width;
    let maxX = -1;
    let gray = 0;
    let hash = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const v = data[i];
        hash = (Math.imul(hash, 31) + v) | 0;
        if (v < 250) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
        }
        if (v > 40 && v < 215) gray++;
      }
    }
    return { inkWidth: maxX < 0 ? 0 : maxX - minX + 1, gray, hash };
  }, text);
}

test("text renders real glyphs, not missing-glyph boxes", async ({ page }) => {
  // Tofu boxes have one width whatever the letter; real glyphs have 'i' far narrower than 'm'.
  const narrow = await inkOf(page, "iiiiii");
  const wide = await inkOf(page, "mmmmmm");
  expect(narrow.inkWidth).toBeGreaterThan(0);
  expect(narrow.inkWidth).toBeLessThan(wide.inkWidth * 0.6);
  // Unassigned code points render as nothing or tofu; "Hello" must differ in shape from them.
  const hello = await inkOf(page, "Hello");
  const missing = await inkOf(page, "&#x378;&#x379;&#x37F;&#x380;&#x381;");
  expect(hello.inkWidth).toBeGreaterThan(0);
  expect(hello.hash).not.toBe(missing.hash);
  expect(hello.gray).toBeGreaterThan(0);
});

test("flex children sit side by side", async ({ page }) => {
  const html =
    '<body style="margin:0"><div style="display:flex">' +
    '<div style="width:50px;height:50px;background:rgb(255,0,0)"></div>' +
    '<div style="width:50px;height:50px;background:rgb(0,0,255)"></div></div></body>';
  const { px } = await renderAndSample(page, html, [
    [25, 25],
    [75, 25],
    [25, 75],
    [125, 25],
  ]);
  expect(px[0]).toEqual([255, 0, 0, 255]);
  expect(px[1]).toEqual([0, 0, 255, 255]);
  expect(px[2]).toEqual([255, 255, 255, 255]);
  expect(px[3]).toEqual([255, 255, 255, 255]);
});

test("a second render on the same worker is independent of the first", async ({ page }) => {
  const first = await renderAndSample(
    page,
    '<div style="background:rgb(255,0,0);width:100px;height:100px"></div>',
    [[50, 50]],
  );
  const second = await renderAndSample(
    page,
    '<div style="background:rgb(0,128,0);width:100px;height:100px"></div>',
    [
      [50, 50],
      [150, 150],
    ],
  );
  expect(first.px[0]).toEqual([255, 0, 0, 255]);
  expect(second.px[0]).toEqual([0, 128, 0, 255]);
  expect(second.px[1]).toEqual([255, 255, 255, 255]);
});

test("reports cold and warm timings and memory, and a forced panic leaves the module usable", async ({
  page,
}, testInfo) => {
  const init = await page.evaluate(() => window.ksReady);
  // No render has run yet (the page renders on load only with ?html=), so this one is cold.
  const cold = await page.evaluate(() => window.ksRender("<h1>Hello</h1>", 800, 600));
  const warm = await page.evaluate(() => window.ksRender("<h1>Hello</h1>", 800, 600));
  const big = Array.from(
    { length: 200 },
    (_, i) =>
      `<div style="padding:2px;border:1px solid #ccc"><b>Item ${i}</b> <span>lorem ipsum</span></div>`,
  ).join("");
  const warmLarge = await page.evaluate((h) => window.ksRender(h, 800, 600), big);
  const stats = await page.evaluate(() => window.ksStats());
  const panic = await page.evaluate(() => window.ksPanic());
  const after = await renderAndSample(
    page,
    '<div style="background:rgb(255,0,0);width:100px;height:100px"></div>',
    [[50, 50]],
  ).catch((e) => ({ error: String(e) }));
  const wasm = readFileSync(WASM_PATH);
  const wasmSizes = {
    raw: wasm.byteLength,
    gzip: gzipSync(wasm, { level: 9 }).byteLength,
    brotli: brotliCompressSync(wasm, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_SIZE_HINT]: wasm.byteLength,
      },
    }).byteLength,
  };
  const report = { wasmSizes, init, cold, warm, warmLarge, stats, panic, after };
  console.log(JSON.stringify(report, null, 1));
  await testInfo.attach("m0-report", {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
  expect(init.wasmBytes).toBeGreaterThan(1_000_000);
  expect(wasmSizes.brotli).toBeLessThan(wasmSizes.gzip);
  expect(panic.threw).toBe(true);
  expect(panic.message).toContain("[panic-probe]");
  expect(panic.isPoisoned).toBe(false);
  expect(panic.nodeCount).toBeGreaterThan(0);
  expect(panic.terminated).toBe(false);
  expect("px" in after && after.px[0]).toEqual([255, 0, 0, 255]);
});
