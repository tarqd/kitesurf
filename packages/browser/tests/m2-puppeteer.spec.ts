// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test } from "@playwright/test";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

test.describe("puppeteer-core's browser build drives the in-page engine", () => {
  test.setTimeout(120_000);

  test("newPage, setContent, click, evaluate and screenshot", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/viewer-puppeteer.html");
    await expect(page.locator("#status")).toHaveText("ready");

    const result = await page.evaluate(async () => {
      const t0 = performance.now();
      // The page-side API is typed in src/entries/viewer-puppeteer.ts.
      const ks = Reflect.get(window, "ksPuppeteer");
      const browser = await ks.connect();
      const p = await browser.newPage();
      await p.setContent(
        `<body style="margin:0"><button id="btn" style="width:200px;height:100px"
           onclick="document.title='clicked';document.body.style.background='#00aa00'">go</button>`,
      );
      await p.click("#btn");
      const title = await p.evaluate(() => document.title);
      const bg = await p.evaluate(() => document.body.style.background);
      const png = await p.screenshot({ type: "png" });
      const bmp = await createImageBitmap(new Blob([Uint8Array.from(png)], { type: "image/png" }));
      const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      const px = Array.from(g.getImageData(500, 300, 1, 1).data);
      const pageCount = (await browser.pages()).length;
      const ms = Math.round(performance.now() - t0);
      await browser.disconnect();
      return {
        title,
        bg,
        head: Array.from(png.subarray(0, 4)),
        length: png.length,
        px,
        pageCount,
        ms,
      };
    });

    console.log(`timing: connect+newPage+setContent+click+screenshot ${result.ms}ms`);
    expect(result.title).toBe("clicked");
    expect(result.bg).toContain("rgb(0, 170, 0)");
    expect(result.head).toEqual(PNG_MAGIC);
    expect(result.px.slice(0, 3)).toEqual([0, 170, 0]);
    expect(result.length).toBeGreaterThan(100);
    expect(errors).toEqual([]);
  });
});
