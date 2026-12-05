// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

// Opens the harness page; the returned array collects its page errors.
async function openPage(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/viewer-puppeteer.html");
  await expect(page.locator("#status")).toHaveText("ready");
  return errors;
}

test.describe("puppeteer-core's browser build drives the in-page engine", () => {
  test.setTimeout(120_000);

  test("newPage, setContent, click, evaluate and screenshot", async ({ page }) => {
    const errors = await openPage(page);

    const result = await page.evaluate(async () => {
      const t0 = performance.now();
      // The page-side API is typed in src/entries/viewer-puppeteer.ts.
      const ks = Reflect.get(window, "ksPuppeteer");
      const browser = await ks.connect();
      const p = await browser.newPage();
      await p.setContent(
        `<body style="margin:0;background:#3366cc"><button id="btn" style="width:200px;height:100px"
           onclick="document.title='clicked';document.body.style.background='#00aa00'">go</button>`,
      );
      const shot = async (): Promise<number[]> => {
        const png = await p.screenshot({ type: "png" });
        const bmp = await createImageBitmap(
          new Blob([Uint8Array.from(png)], { type: "image/png" }),
        );
        const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
        g.drawImage(bmp, 0, 0);
        return Array.from(g.getImageData(500, 300, 1, 1).data);
      };
      const before = await shot();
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
        before,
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
    expect(result.before.slice(0, 3)).toEqual([51, 102, 204]);
    expect(result.length).toBeGreaterThan(100);
    expect(errors).toEqual([]);
  });

  test("every connection frees its worker, however it ends", async ({ page }) => {
    const errors = await openPage(page);
    const connect = async (end: "disconnect" | "close"): Promise<void> => {
      await page.evaluate(async (how) => {
        const ks = Reflect.get(window, "ksPuppeteer");
        const browser = await ks.connect();
        await browser[how]();
      }, end);
    };
    for (let i = 0; i < 3; i++) await connect("disconnect");
    await connect("close");
    await expect.poll(() => page.workers().length).toBe(0);

    // An engine-initiated close frees it too, and a worker that dies ends the session.
    const ended = await page.evaluate(async () => {
      const ks = Reflect.get(window, "ksPuppeteer");
      const browser = await ks.connect();
      const gone = new Promise((resolve) => browser.on("disconnected", () => resolve("gone")));
      await browser.newPage();
      await browser.close();
      return await gone;
    });
    expect(ended).toBe("gone");
    await expect.poll(() => page.workers().length).toBe(0);
    expect(errors).toEqual([]);
  });

  test("a connect that throws frees its worker", async ({ page }) => {
    const errors = await openPage(page);
    // Puppeteer refuses a second endpoint beside the transport, after the worker has started.
    const message = await page.evaluate(async () => {
      const ks = Reflect.get(window, "ksPuppeteer");
      try {
        await ks.connect({ browserURL: "http://127.0.0.1:1" });
        return "connected";
      } catch (e) {
        return String(e);
      }
    });
    expect(message).not.toBe("connected");
    await expect.poll(() => page.workers().length).toBe(0);
    expect(errors).toEqual([]);
  });
});
