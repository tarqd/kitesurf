// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A page's Request keeps the mode it was built with: only the shim's transport Request is forced
// to "cors" (a no-cors one would drop PageScript's x-kitesurf-* headers).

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

test.describe("Request mode in a browser worker", () => {
  test.setTimeout(120_000);

  test("a no-cors Request keeps its mode and clones with it", async ({ page }) => {
    await page.goto("/m1.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
    const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
    const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
    await ok(
      page,
      "Page.setDocumentContent",
      { frameId: frameTree.frame.id, html: "<body><p>mode</p></body>" },
      sessionId,
    );
    const result = await ok(
      page,
      "Runtime.evaluate",
      {
        expression: `(() => {
          const req = new Request("https://other.invalid/x", { mode: "no-cors" });
          return [req.mode, req.clone().mode, new Request(req).mode];
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
    expect(result.exceptionDetails, JSON.stringify(result.exceptionDetails)).toBeUndefined();
    expect(result.result?.value).toEqual(["no-cors", "no-cors", "no-cors"]);
  });
});
