// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

interface CdpReply {
  id: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

interface CdpEvent {
  method?: string;
  sessionId?: string;
  params?: Record<string, any>;
}

interface M1Cdp {
  events: CdpEvent[];
  workerErrors: string[];
  send(method: string, params?: object, sessionId?: string): Promise<CdpReply>;
}

async function send(page: Page, method: string, params?: object, sessionId?: string) {
  return await page.evaluate(([m, p, s]) => (Reflect.get(window, "cdp") as M1Cdp).send(m, p, s), [
    method,
    params,
    sessionId,
  ] as [string, object | undefined, string | undefined]);
}

async function ok(page: Page, method: string, params?: object, sessionId?: string) {
  const reply = await send(page, method, params, sessionId);
  expect(reply.error, `${method}: ${reply.error?.message}`).toBeUndefined();
  return reply.result ?? {};
}

async function openTarget(page: Page): Promise<string> {
  await page.goto("/m1.html");
  await expect(page.locator("#status")).toHaveText("connected");
  const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
  const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
  return sessionId;
}

async function evaluate(page: Page, sessionId: string, params: object) {
  const result = await ok(page, "Runtime.evaluate", { returnByValue: true, ...params }, sessionId);
  expect(result.exceptionDetails, JSON.stringify(result.exceptionDetails)).toBeUndefined();
  return result.result?.value;
}

test.describe("engine host runs page JS through the real engine paths", () => {
  test.setTimeout(120_000);

  test("Runtime.evaluate on the lazy about:blank isolate", async ({ page }) => {
    const t0 = Date.now();
    const sessionId = await openTarget(page);
    const created = Date.now() - t0;
    const t1 = Date.now();
    expect(await evaluate(page, sessionId, { expression: "1+1" })).toBe(2);
    console.log(`timing: createTarget+attach ${created}ms, first evaluate ${Date.now() - t1}ms`);
    expect(await page.evaluate(() => (Reflect.get(window, "cdp") as M1Cdp).workerErrors)).toEqual(
      [],
    );
  });

  test("setContent runs inline scripts", async ({ page }) => {
    const sessionId = await openTarget(page);
    const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
    const t0 = Date.now();
    await ok(
      page,
      "Page.setDocumentContent",
      {
        frameId: frameTree.frame.id,
        html: "<p id=x>hi</p><script>document.getElementById('x').textContent='js ran'</script>",
      },
      sessionId,
    );
    console.log(`timing: setContent ${Date.now() - t0}ms`);
    expect(
      await evaluate(page, sessionId, { expression: "document.getElementById('x').textContent" }),
    ).toBe("js ran");
  });

  test("awaitPromise resolves a timer-backed promise", async ({ page }) => {
    const sessionId = await openTarget(page);
    expect(
      await evaluate(page, sessionId, {
        expression: "new Promise(r=>setTimeout(()=>r(42),10))",
        awaitPromise: true,
      }),
    ).toBe(42);
  });

  test("page console output arrives as Runtime.consoleAPICalled", async ({ page }) => {
    const sessionId = await openTarget(page);
    await ok(page, "Runtime.enable", {}, sessionId);
    await evaluate(page, sessionId, { expression: "console.log('hello from page'), 1" });
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (Reflect.get(window, "cdp") as M1Cdp).events.some(
              (e) =>
                e.method === "Runtime.consoleAPICalled" &&
                e.params?.args?.some((a: { value?: unknown }) => a.value === "hello from page"),
            ),
          ),
        { timeout: 15_000 },
      )
      .toBe(true);
  });

  test("captureScreenshot returns a PNG with a red div", async ({ page }) => {
    const sessionId = await openTarget(page);
    const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
    await ok(
      page,
      "Page.setDocumentContent",
      {
        frameId: frameTree.frame.id,
        html: "<body style='margin:0'><div style='width:100px;height:100px;background:#f00'></div>",
      },
      sessionId,
    );
    const t0 = Date.now();
    const shot = await ok(page, "Page.captureScreenshot", { format: "png" }, sessionId);
    console.log(`timing: first screenshot ${Date.now() - t0}ms`);
    const px = await page.evaluate(async (b64) => {
      const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      return Array.from(g.getImageData(50, 50, 1, 1).data);
    }, shot.data);
    expect(px.slice(0, 3)).toEqual([255, 0, 0]);
  });
});
