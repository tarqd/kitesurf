// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// PageScript imports a baked module script through `new AsyncFunction("spec", "return await
// import(spec);")`, whose native import() cannot see the loader's module map. The shim answers
// that idiom once, so inline module scripts run and page JS still sees the native constructor.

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

test.describe("module scripts in a browser worker", () => {
  test.setTimeout(120_000);

  test("an inline module script runs and the constructor is restored", async ({ page }) => {
    await page.goto("/m1.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
    const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
    const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
    await ok(
      page,
      "Page.setDocumentContent",
      {
        frameId: frameTree.frame.id,
        html:
          "<body><script>globalThis.c = 1; globalThis.n = String((async () => {}).constructor)" +
          '.includes("[native code]")</script><script type=module>globalThis.m = 1</script></body>',
      },
      sessionId,
    );
    const result = await ok(
      page,
      "Runtime.evaluate",
      {
        expression: `new Promise((r) => setTimeout(() => r([globalThis.c, globalThis.m, globalThis.n]), 500))`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    expect(result.exceptionDetails, JSON.stringify(result.exceptionDetails)).toBeUndefined();
    expect(result.result?.value).toEqual([1, 1, true]);
  });
});
