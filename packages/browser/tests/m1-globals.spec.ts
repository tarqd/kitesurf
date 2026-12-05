// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Named element globals in a browser worker, whose global has an immutable prototype chain.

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

async function evaluate(page: Page, sessionId: string, expression: string) {
  const result = await ok(page, "Runtime.evaluate", { expression, returnByValue: true }, sessionId);
  expect(result.exceptionDetails, JSON.stringify(result.exceptionDetails)).toBeUndefined();
  return result.result?.value;
}

test.describe("named element globals in a browser worker", () => {
  test.setTimeout(120_000);

  test("bare id lookup, strict unresolvable assignment and shadowing", async ({ page }) => {
    await page.goto("/m1.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
    const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
    const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
    await ok(
      page,
      "Page.setDocumentContent",
      { frameId: frameTree.frame.id, html: "<div id=foo></div>" },
      sessionId,
    );
    expect(await evaluate(page, sessionId, "typeof foo")).toBe("object");
    expect(await evaluate(page, sessionId, "window.foo === document.getElementById('foo')")).toBe(
      true,
    );
    expect(
      await evaluate(
        page,
        sessionId,
        `(() => { "use strict"; try { undeclaredX = 1; return "no throw"; } catch (e) { return e.name; } })()`,
      ),
    ).toBe("ReferenceError");
    // A page assignment shadows the named property.
    expect(await evaluate(page, sessionId, "foo = 5; typeof foo + ':' + foo")).toBe("number:5");
    // Deleting the shadow exposes the element again.
    expect(await evaluate(page, sessionId, "delete globalThis.foo; typeof foo")).toBe("object");
  });
});
