// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import type { CDPSession } from "@cloudflare/puppeteer";

import { expect, test } from "./harness";
import { decodePng } from "./png";
import { setContent } from "./set-content";

const MARKUP =
  '<body style="margin:0;background:#fff"><div id="box" style="position:absolute;left:10px;' +
  'top:5px;width:20px;height:10px;background:rgb(255,0,0)"></div></body>';

function setDeviceMetrics(cdpSession: CDPSession, deviceScaleFactor: number) {
  return cdpSession.send("Emulation.setDeviceMetricsOverride", {
    width: 200,
    height: 100,
    deviceScaleFactor,
    mobile: false,
  });
}

test("screenshots render at the emulated device pixel ratio", async ({ page, cdpSession }) => {
  await page.setViewport({ width: 200, height: 100 });
  await setContent(page, MARKUP);
  await setDeviceMetrics(cdpSession, 2);

  const shot = (await cdpSession.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  const png = await decodePng(Buffer.from(shot.data, "base64"));
  expect([png.width, png.height]).toEqual([400, 200]);

  const at = (x: number, y: number) => {
    const o = (y * png.width + x) * 4;
    return [png.data[o], png.data[o + 1], png.data[o + 2]];
  };
  expect(at(25, 15)).toEqual([255, 0, 0]);
  expect(at(19, 15)).toEqual([255, 255, 255]);
  expect(at(25, 9)).toEqual([255, 255, 255]);
}, 120_000);

test("window.devicePixelRatio follows the emulated ratio", async ({ page, cdpSession }) => {
  await page.setViewport({ width: 200, height: 100 });
  await setContent(page, MARKUP);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1);

  await setDeviceMetrics(cdpSession, 2);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
  // Layout stays in CSS pixels.
  expect(
    await page.evaluate(() => document.getElementById("box")!.getBoundingClientRect().width),
  ).toBe(20);

  await setDeviceMetrics(cdpSession, 1);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1);
}, 120_000);

test("a css-scale clip keeps CSS-pixel output at a device ratio of 2", async ({
  page,
  cdpSession,
}) => {
  await page.setViewport({ width: 200, height: 100 });
  await setContent(page, MARKUP);
  await setDeviceMetrics(cdpSession, 2);

  const css = (await cdpSession.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width: 100, height: 50, scale: 0.5 },
  })) as { data: string };
  const png = await decodePng(Buffer.from(css.data, "base64"));
  expect([png.width, png.height]).toEqual([100, 50]);

  const device = (await cdpSession.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width: 100, height: 50, scale: 1 },
  })) as { data: string };
  const sharp = await decodePng(Buffer.from(device.data, "base64"));
  expect([sharp.width, sharp.height]).toEqual([200, 100]);
}, 120_000);

test("screencast frames are device-sized and idle polls stay quiet", async ({
  page,
  cdpSession,
}) => {
  await page.setViewport({ width: 200, height: 100 });
  await setContent(page, MARKUP);
  await setDeviceMetrics(cdpSession, 2);

  const frames: Array<{
    data: string;
    metadata: { deviceWidth: number; deviceHeight: number };
  }> = [];
  cdpSession.on(
    "Page.screencastFrame",
    (ev: {
      data: string;
      sessionId: number;
      metadata: { deviceWidth: number; deviceHeight: number };
    }) => {
      frames.push({ data: ev.data, metadata: ev.metadata });
      cdpSession.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
    },
  );
  await cdpSession.send("Page.startScreencast", {
    format: "png",
    maxWidth: 200,
    maxHeight: 100,
  });
  await expect.poll(() => frames.length, { timeout: 10_000 }).toBeGreaterThan(0);

  const first = frames[0]!;
  // The metadata stays in CSS pixels, so input maps onto the page; the image is in device pixels.
  expect([first.metadata.deviceWidth, first.metadata.deviceHeight]).toEqual([200, 100]);
  const png = await decodePng(Buffer.from(first.data, "base64"));
  expect([png.width, png.height]).toEqual([400, 200]);
  const o = (15 * png.width + 25) * 4;
  expect([png.data[o], png.data[o + 1], png.data[o + 2]]).toEqual([255, 0, 0]);

  // Nothing changed, so polling must not re-send an identical 4x-pixel frame.
  const settled = frames.length;
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(frames.length).toBe(settled);

  await cdpSession.send("Page.stopScreencast");
}, 120_000);

test("an oversized deviceScaleFactor is clamped so the ratio and the pixels agree", async ({
  page,
  cdpSession,
}) => {
  await page.setViewport({ width: 200, height: 100 });
  await setContent(page, MARKUP);
  await setDeviceMetrics(cdpSession, 100);

  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(8);
  const shot = (await cdpSession.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  const png = await decodePng(Buffer.from(shot.data, "base64"));
  expect([png.width, png.height]).toEqual([1600, 800]);
}, 120_000);

test("a zero deviceScaleFactor means no override and a negative one is rejected", async ({
  page,
  cdpSession,
}) => {
  await page.setViewport({ width: 200, height: 100 });
  await setContent(page, MARKUP);
  await setDeviceMetrics(cdpSession, 2);

  await setDeviceMetrics(cdpSession, 0);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1);

  await setDeviceMetrics(cdpSession, 2);
  await expect(setDeviceMetrics(cdpSession, -1)).rejects.toThrow(/deviceScaleFactor/);
  // The rejected call changes nothing.
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
}, 120_000);

test("screencast frames stay inside the device-pixel budget", async ({ page, cdpSession }) => {
  await page.setViewport({ width: 2560, height: 1440 });
  await setContent(page, MARKUP);
  await cdpSession.send("Emulation.setDeviceMetricsOverride", {
    width: 2560,
    height: 1440,
    deviceScaleFactor: 4,
    mobile: false,
  });

  const frames: Array<{
    data: string;
    metadata: { deviceWidth: number; deviceHeight: number };
  }> = [];
  cdpSession.on(
    "Page.screencastFrame",
    (ev: {
      data: string;
      sessionId: number;
      metadata: { deviceWidth: number; deviceHeight: number };
    }) => {
      frames.push({ data: ev.data, metadata: ev.metadata });
      cdpSession.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
    },
  );
  await cdpSession.send("Page.startScreencast", {
    format: "jpeg",
    quality: 30,
    maxWidth: 2560,
    maxHeight: 1440,
  });
  await expect.poll(() => frames.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await cdpSession.send("Page.stopScreencast");

  const first = frames[0]!;
  expect([first.metadata.deviceWidth, first.metadata.deviceHeight]).toEqual([2560, 1440]);
  // 4x would be 10240x5760; the budget is 3840x2160 device pixels.
  const jpeg = Buffer.from(first.data, "base64");
  let w = 0;
  let h = 0;
  for (let i = 2; i + 9 < jpeg.length;) {
    if (jpeg[i] !== 0xff) break;
    const marker = jpeg[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xc3) {
      h = jpeg.readUInt16BE(i + 5);
      w = jpeg.readUInt16BE(i + 7);
      break;
    }
    i += 2 + jpeg.readUInt16BE(i + 2);
  }
  expect(w * h).toBeLessThanOrEqual(3840 * 2160);
  expect(w).toBeGreaterThan(2560);
}, 180_000);
