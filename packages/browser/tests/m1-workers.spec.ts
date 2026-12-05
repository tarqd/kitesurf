// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Retired page isolates must be terminated promptly, not left for GC: the number of live Web
// Workers (the engine host plus its loaded workers) stays bounded across navigations and drops
// when a target closes.

import { expect, test, type Page } from "@playwright/test";

interface CdpReply {
  id: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

interface M1Cdp {
  send(method: string, params?: object, sessionId?: string): Promise<CdpReply>;
}

async function ok(page: Page, method: string, params?: object, sessionId?: string) {
  const reply = await page.evaluate(
    ([m, p, s]) => (Reflect.get(window, "cdp") as M1Cdp).send(m, p, s),
    [method, params, sessionId] as [string, object | undefined, string | undefined],
  );
  expect(reply.error, `${method}: ${reply.error?.message}`).toBeUndefined();
  return reply.result ?? {};
}

test("page workers stay bounded across navigations and end with the target", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/m1.html");
  await expect(page.locator("#status")).toHaveText("connected");
  const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
  const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
  const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
  const frameId = frameTree.frame.id;
  let peak = 0;
  for (let i = 0; i < 5; i++) {
    await ok(
      page,
      "Page.setDocumentContent",
      { frameId, html: `<p>${i}</p><script>1</script>` },
      sessionId,
    );
    await ok(page, "Page.captureScreenshot", {}, sessionId);
    peak = Math.max(peak, page.workers().length);
  }
  for (let i = 0; i < 4; i++) {
    await ok(page, "Page.navigate", { frameId, url: `data:text/html,<p>nav${i}</p>` }, sessionId);
    await page.waitForTimeout(300);
    peak = Math.max(peak, page.workers().length);
  }
  // The engine host, one page-script isolate and the connection's renderer.
  expect(peak).toBeLessThanOrEqual(3);
  await ok(page, "Target.closeTarget", { targetId });
  // The page isolate ends with its target; only the engine and the connection renderer remain.
  await expect.poll(() => page.workers().length, { timeout: 10_000 }).toBeLessThanOrEqual(2);
});
