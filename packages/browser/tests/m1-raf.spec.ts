// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A Chromium worker global has a native requestAnimationFrame that throws NotSupportedError.
// The loader shim removes it so PageScript installs the engine's own.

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

test.describe("requestAnimationFrame in a browser worker", () => {
  test.setTimeout(120_000);

  test("callbacks fire and cancelAnimationFrame cancels", async ({ page }) => {
    await page.goto("/m1.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
    const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
    const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
    await ok(
      page,
      "Page.setDocumentContent",
      { frameId: frameTree.frame.id, html: "<body><p>raf</p></body>" },
      sessionId,
    );
    const result = await ok(
      page,
      "Runtime.evaluate",
      {
        expression: `new Promise((resolve) => {
          const fired = [];
          const cancelled = requestAnimationFrame(() => fired.push("cancelled"));
          cancelAnimationFrame(cancelled);
          requestAnimationFrame((t) => {
            fired.push(typeof t);
            requestAnimationFrame(() => resolve(fired.join(",")));
          });
        })`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    expect(result.exceptionDetails, JSON.stringify(result.exceptionDetails)).toBeUndefined();
    expect(result.result?.value).toBe("number");
  });
});
