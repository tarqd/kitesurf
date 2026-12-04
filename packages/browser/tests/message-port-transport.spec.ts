// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Unit-level coverage of messagePortTransport, bundled and run in a page with real MessagePorts.

import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(
  new URL("../src/engine-host/message-port-transport.ts", import.meta.url),
);

function bundle(): string {
  const out = buildSync({
    entryPoints: [SOURCE],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "transportModule",
  });
  return out.outputFiles[0]!.text;
}

test.describe("messagePortTransport", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/__health");
    await page.addScriptTag({ content: bundle() });
  });

  test("frames queued before a listener exists are delivered before close", async ({ page }) => {
    const log = await page.evaluate(async () => {
      const make = Reflect.get(window, "transportModule").messagePortTransport;
      const { port1, port2 } = new MessageChannel();
      const transport = make(port1);
      port2.postMessage("a");
      port2.postMessage("b");
      port2.postMessage({ ksClose: { code: 1000, reason: "bye" } });
      // Let all three arrive with no listeners attached.
      await new Promise((r) => setTimeout(r, 50));
      const events: string[] = [];
      transport.onClose((c: { code: number }) => events.push(`close:${c.code}`));
      transport.onMessage((d: string) => events.push(`msg:${d}`));
      await new Promise((r) => setTimeout(r, 50));
      return events;
    });
    expect(log).toEqual(["msg:a", "msg:b", "close:1000"]);
  });

  test("a local close is delivered to the peer and fires once", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const make = Reflect.get(window, "transportModule").messagePortTransport;
      const { port1, port2 } = new MessageChannel();
      const transport = make(port1);
      const closes: number[] = [];
      transport.onMessage(() => {});
      transport.onClose((c: { code: number }) => closes.push(c.code));
      const peerFrames: unknown[] = [];
      port2.onmessage = (ev) => peerFrames.push(ev.data);
      transport.close(1001, "going");
      transport.close(1002, "again");
      await new Promise((r) => setTimeout(r, 50));
      let sendError = "";
      try {
        transport.send("x");
      } catch (e) {
        sendError = (e as Error).message;
      }
      return { closes, peerFrames, sendError };
    });
    expect(result.closes).toEqual([1001]);
    expect(result.peerFrames).toEqual([{ ksClose: { code: 1001, reason: "going" } }]);
    expect(result.sendError).toBe("transport is closed");
  });

  test("a dropped frame warns and the session carries on", async ({ page }) => {
    const warnings: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "warning") warnings.push(m.text());
    });
    const events = await page.evaluate(async () => {
      const make = Reflect.get(window, "transportModule").messagePortTransport;
      const { port1, port2 } = new MessageChannel();
      const transport = make(port1);
      const events: string[] = [];
      transport.onMessage((d: string) => events.push(d));
      transport.onError(() => events.push("error"));
      port1.dispatchEvent(new MessageEvent("messageerror"));
      port2.postMessage("still works");
      await new Promise((r) => setTimeout(r, 50));
      return events;
    });
    expect(events).toEqual(["still works"]);
    expect(warnings.some((w) => w.includes("undeserializable"))).toBe(true);
  });

  test("the port close event ends the session", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const make = Reflect.get(window, "transportModule").messagePortTransport;
      const { port1, port2 } = new MessageChannel();
      const transport = make(port1);
      const closes: Array<{ code: number; wasClean: boolean }> = [];
      transport.onMessage(() => {});
      transport.onClose((c: { code: number; wasClean: boolean }) => closes.push(c));
      // Chromium does not raise `close` on a surviving port yet, so dispatch the spec'd event.
      port1.dispatchEvent(new Event("close"));
      await new Promise((r) => setTimeout(r, 100));
      return closes;
    });
    expect(result).toEqual([{ code: 1006, reason: "message port closed", wasClean: false }]);
  });
});
