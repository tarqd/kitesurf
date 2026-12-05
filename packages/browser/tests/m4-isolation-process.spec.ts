// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test } from "@playwright/test";

const PORT = Number(process.env.KS_BROWSER_PORT || 4173);
const SANDBOX = `http://localhost:${PORT + 1}`;

// Playwright's headless Chromium (the headless shell) does not isolate sites unless asked to, so
// the frame shares the host page's renderer there; Chrome on a desktop isolates them by default.
// The frame is on another site, so with site isolation on it must be an out-of-process iframe.
test.use({ launchOptions: { args: ["--site-per-process"] } });

test("the isolate host frame is an out-of-process iframe", async ({ page, browser }) => {
  await page.goto("/m4.html");
  await expect(page.locator("#status")).toHaveText("connected");
  const cdp = await browser.newBrowserCDPSession();
  const { targetInfos } = await cdp.send("Target.getTargets");
  const frames = targetInfos.filter((t) => t.type === "iframe" && t.url.startsWith(SANDBOX));
  expect(frames, JSON.stringify(targetInfos.map((t) => [t.type, t.url]))).toHaveLength(1);
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  expect(processInfo.filter((p) => p.type === "renderer").length).toBeGreaterThanOrEqual(2);
});
