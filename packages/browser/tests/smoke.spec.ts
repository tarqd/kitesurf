// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test } from "@playwright/test";

test("harness serves a cross-origin isolated page", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toHaveText("ready isolated=true");
});

test("sandbox origin is reachable on port+1", async ({ request, baseURL }) => {
  const url = new URL(baseURL!);
  url.port = String(Number(url.port) + 1);
  const res = await request.get(new URL("/__health", url).toString());
  expect(res.headers()["x-ks-origin"]).toBe("sandbox");
});
