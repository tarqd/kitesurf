// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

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

test("text renders dark pixels inside the heading box", async ({ page }) => {
  const dark = await page.evaluate(async () => {
    await window.ksRender("<body style='margin:0'><h1 style='margin:0'>Hello</h1></body>", 300, 200);
    const ctx = (document.getElementById("out") as HTMLCanvasElement).getContext("2d")!;
    // An h1 is 2em (32px) tall with a ~37px line box; scan its top-left 120x40 area.
    const { data } = ctx.getImageData(0, 0, 120, 40);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 100 && data[i + 3] === 255) n++;
    return n;
  });
  expect(dark).toBeGreaterThan(100);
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

test("reports init timings and memory, and a forced panic leaves the module usable", async ({
  page,
}, testInfo) => {
  const init = await page.evaluate(() => window.ksReady);
  const simple = await page.evaluate(() => window.ksRender("<h1>Hello</h1>", 800, 600));
  const big = Array.from(
    { length: 200 },
    (_, i) => `<div style="padding:2px;border:1px solid #ccc"><b>Item ${i}</b> <span>lorem ipsum</span></div>`,
  ).join("");
  const large = await page.evaluate((h) => window.ksRender(h, 800, 600), big);
  const stats = await page.evaluate(() => window.ksStats());
  const panic = await page.evaluate(() => window.ksPanic());
  const after = await renderAndSample(
    page,
    '<div style="background:rgb(255,0,0);width:100px;height:100px"></div>',
    [[50, 50]],
  ).catch((e) => ({ error: String(e) }));
  const report = { init, simple, large, stats, panic, after };
  console.log(JSON.stringify(report, null, 1));
  await testInfo.attach("m0-report", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
  expect(init.wasmBytes).toBeGreaterThan(1_000_000);
  expect(panic.threw).toBe(true);
  expect(panic.terminated).toBe(false);
  expect("px" in after && after.px[0]).toEqual([255, 0, 0, 255]);
});
