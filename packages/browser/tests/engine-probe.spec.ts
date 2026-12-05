// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test } from "@playwright/test";

interface CdpReply {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ProbeCdp {
  events: Array<{ method?: string; params?: Record<string, unknown> }>;
  workerErrors: string[];
  send(method: string, params?: object): Promise<CdpReply>;
}

test("engine session in a Web Worker answers CDP over a MessagePort", async ({ page }) => {
  await page.goto("/engine-probe.html");
  await expect(page.locator("#status")).toHaveText("connected");

  const version = await page.evaluate(() =>
    (Reflect.get(window, "cdp") as ProbeCdp).send("Browser.getVersion"),
  );
  expect(version.error).toBeUndefined();
  expect(version.result?.protocolVersion).toBeTruthy();
  expect(typeof version.result?.product).toBe("string");

  const targets = await page.evaluate(() =>
    (Reflect.get(window, "cdp") as ProbeCdp).send("Target.getTargets"),
  );
  expect(targets.error).toBeUndefined();
  const infos = targets.result?.targetInfos as Array<{ type: string; url: string }>;
  expect(infos.some((t) => t.type === "page" && t.url === "about:blank")).toBe(true);

  const created = await page.evaluate(() =>
    (Reflect.get(window, "cdp") as ProbeCdp).events.some(
      (e) => e.method === "Target.targetCreated",
    ),
  );
  expect(created).toBe(true);
  expect(await page.evaluate(() => (Reflect.get(window, "cdp") as ProbeCdp).workerErrors)).toEqual(
    [],
  );
});
