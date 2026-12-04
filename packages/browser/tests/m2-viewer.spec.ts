// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

interface ViewerApi {
  stats: { frames: number; lastFrameAt: number };
  load(input: string): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
}

async function open(page: Page): Promise<void> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/viewer.html?format=png");
  await expect(page.locator("#status")).toHaveText("ready", { timeout: 60_000 });
}

async function load(page: Page, html: string): Promise<void> {
  await page.evaluate((h) => (Reflect.get(window, "ksViewer") as ViewerApi).load(h), html);
}

async function evaluate(page: Page, expression: string): Promise<unknown> {
  return await page.evaluate(
    (e) => (Reflect.get(window, "ksViewer") as ViewerApi).evaluate(e),
    expression,
  );
}

function pixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(
    ([px, py]) =>
      Array.from(
        (document.getElementById("screen") as HTMLCanvasElement)
          .getContext("2d")!
          .getImageData(px, py, 1, 1).data,
      ),
    [x, y],
  );
}

// Polls the canvas pixel until it is close to rgb; returns the elapsed ms.
const TOLERANCE = 12;
async function close(page: Page, x: number, y: number, rgb: number[]): Promise<number> {
  const t0 = Date.now();
  await expect
    .poll(
      async () => {
        const px = await pixel(page, x, y);
        return rgb.every((v, i) => Math.abs(px[i]! - v) < TOLERANCE);
      },
      { timeout: 20_000, intervals: [10, 10, 25, 25, 50] },
    )
    .toBe(true);
  return Date.now() - t0;
}

test.describe("viewer canvas shows the page live and forwards input", () => {
  test.setTimeout(120_000);

  test("clicking a button on the canvas changes the page background", async ({ page }) => {
    await open(page);
    await load(
      page,
      `<body style="margin:0;background:#ffffff">
        <button id="btn" style="position:absolute;left:100px;top:100px;width:200px;height:100px"
          onclick="document.body.style.background='#00aa00'">go</button>`,
    );
    await close(page, 600, 400, [255, 255, 255]);
    const canvas = page.locator("#screen");
    const t0 = Date.now();
    await canvas.click({ position: { x: 200, y: 150 } });
    const ms = await close(page, 600, 400, [0, 170, 0]);
    console.log(`timing: click to updated canvas pixel ${Date.now() - t0}ms (poll ${ms}ms)`);
    expect(await evaluate(page, "document.body.style.background")).toContain("rgb(0, 170, 0)");
  });

  test("typing on the canvas fills an input", async ({ page }) => {
    await open(page);
    await load(
      page,
      `<body style="margin:0"><input id="f" style="position:absolute;left:50px;top:50px;width:300px;height:40px">`,
    );
    await close(page, 700, 500, [255, 255, 255]);
    const canvas = page.locator("#screen");
    await canvas.click({ position: { x: 100, y: 70 } });
    await page.keyboard.type("Hello kite", { delay: 5 });
    await expect
      .poll(() => evaluate(page, "document.getElementById('f').value"))
      .toBe("Hello kite");
    await page.keyboard.press("Backspace");
    await expect.poll(() => evaluate(page, "document.getElementById('f').value")).toBe("Hello kit");
    // The typed text is drawn: some pixel inside the field is no longer the field background.
    const dark = await page.evaluate(() => {
      const g = (document.getElementById("screen") as HTMLCanvasElement).getContext("2d")!;
      const d = g.getImageData(55, 55, 120, 30).data;
      for (let i = 0; i < d.length; i += 4) if (d[i]! < 100 && d[i + 1]! < 100) return true;
      return false;
    });
    expect(dark).toBe(true);
  });

  test("streams frames and reports the rate", async ({ page }) => {
    await open(page);
    await load(
      page,
      `<body style="margin:0"><div id="d" style="width:100px;height:100px;background:#f00"></div>
       <script>let n=0;setInterval(()=>{document.getElementById('d').style.background=
         'rgb('+((n++*40)%256)+',0,0)'},20)</script>`,
    );
    await page.waitForTimeout(500);
    const a = await page.evaluate(
      () => (Reflect.get(window, "ksViewer") as ViewerApi).stats.frames,
    );
    await page.waitForTimeout(2000);
    const b = await page.evaluate(
      () => (Reflect.get(window, "ksViewer") as ViewerApi).stats.frames,
    );
    console.log(`timing: ${((b - a) / 2).toFixed(1)} frames/s while the page animates`);
    expect(b).toBeGreaterThan(a);
  });
});
