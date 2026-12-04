// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

type Scenarios = Window["__loaderTests"];

// The page types are only visible to the harness bundle, so scenarios are called by name.
const run = async (page: Page, name: string): Promise<any> => {
  await page.goto("/loader.html");
  await expect(page.locator("#status")).toHaveText("ready");
  return await page.evaluate((n) => (window as any).__loaderTests[n](), name);
};
void (null as unknown as Scenarios);

test("esm import graph with relative specifiers and import()", async ({ page }) => {
  const out = await run(page, "esmGraph");
  expect(out.graph).toBe("a(b,c)|c");
  expect(out.dyn).toBe("c|b");
  expect(out.missing).toContain("Module not found");
});

test("cjs, text, json, data and wasm modules", async ({ page }) => {
  const out = await run(page, "moduleKinds");
  expect(out.cjs).toBe("helper+esm+object");
  expect(out.text).toBe('hello "text"\nline2');
  expect(out.json).toEqual({ a: [1, 2, { b: null }], c: "d" });
  expect(out.dataBytes).toEqual([1, 2, 3, 250]);
  expect(out.wasm).toBe(42);
  expect(out.wasmIsModule).toBe(true);
  expect(out.viaString).toBe("plain");
  expect(out.prebuilt).toBe(11);
});

test("entrypoint methods see props and env (data, function, RpcTarget)", async ({ page }) => {
  const out = await run(page, "propsEnv");
  expect(out.a).toEqual({
    greeting: "hi alice",
    nested: { list: [1, 2, 3], when: 7 },
    doubled: 42,
    sum: 3,
    freshInstance: 1,
  });
  // Each call gets a new instance, as in workerd.
  expect(out.a2.freshInstance).toBe(1);
  expect(out.b.greeting).toBe("hi bob");
});

test("a returned RpcTarget becomes a stub", async ({ page }) => {
  const out = await run(page, "rpcTarget");
  expect(out).toEqual({ first: 1, second: 2, label: "counter", piped: 1 });
});

test("a function argument becomes a callable stub", async ({ page }) => {
  const out = await run(page, "callback");
  expect(out).toEqual({ mapped: [10, 20, 30], seen: [1, 2, 3] });
});

test("global fetch routes to globalOutbound and native network APIs are gone", async ({ page }) => {
  const out = await run(page, "outbound");
  expect(out.get).toBe("218:intercepted /path");
  expect(out.post).toEqual({ body: "payload", header: "1" });
  expect(out.natives).toEqual(["undefined", "undefined", "undefined", "undefined"]);
  expect(out.seen).toEqual([
    "GET https://never.example.invalid/path?q=1",
    "POST https://never.example.invalid/post",
  ]);
});

test("abortIsolate fails in-flight and later calls", async ({ page }) => {
  const out = await run(page, "abort");
  expect(out.before).toBe("pong");
  expect(out.hang).toContain("abortIsolate() was called");
  expect(out.die).toContain("abortIsolate() was called");
  expect(out.after).toContain("abortIsolate() was called");
  expect(out.terminated).toBe(true);
});

test("terminate() from the parent fails in-flight calls", async ({ page }) => {
  const out = await run(page, "parentTerminate");
  expect(out.hang).toContain("abortIsolate() was called");
  expect(out.after).toContain("abortIsolate() was called");
});

test("disposing the entrypoint terminates the worker", async ({ page }) => {
  const out = await run(page, "disposeTerminates");
  expect(out.beatsWhileAlive).toBeGreaterThan(3);
  expect(out.grewAfterDispose).toBe(0);
  expect(out.terminated).toBe(true);
});

test("load failures reject calls with a clear message", async ({ page }) => {
  const out = await run(page, "loadFailure");
  expect(out.missing).toContain('Module not found: "./gone.js"');
  expect(out.unsupported).toContain('"node:fs"');
  expect(out.throws).toContain("failed to start");
});
