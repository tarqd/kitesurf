// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

// The page types are only visible to the harness bundle, so scenarios are called by name.
const run = async (page: Page, name: string): Promise<any> => {
  await page.goto("/loader.html");
  await expect(page.locator("#status")).toHaveText("ready");
  return await page.evaluate((n) => (window as any).__loaderTests[n](), name);
};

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

test("disposing the last entrypoint keeps the worker; disposing the loaded handle ends it", async ({
  page,
}) => {
  const out = await run(page, "disposeKeepsWorker");
  expect(out.beatsWhileAlive).toBeGreaterThan(3);
  expect(out.grewAfterEntrypointDispose).toBeGreaterThan(3);
  expect(out.pingAgain).toBe("pong");
  expect(out.terminatedAfterEntrypointDispose).toBe(false);
  expect(out.grewAfterLoadedDispose).toBe(0);
  expect(out.terminated).toBe(true);
});

test("load failures reject calls with a clear message", async ({ page }) => {
  const out = await run(page, "loadFailure");
  expect(out.missing).toContain('Module not found: "./gone.js"');
  expect(out.unsupported).toContain('"node:fs"');
  expect(out.throws).toContain("failed to start");
});

test("fetch lockdown: delete and prototype calls cannot reach the network", async ({ page }) => {
  const { routed, blockedFetch, blockedProto } = await run(page, "lockdown");
  // Still the routed fetch after `delete self.fetch` (which throws: non-configurable).
  expect(routed.deleteFetch).toBe("err:TypeError");
  // No prototype in the chain has fetch, importScripts or close any more.
  expect(routed.protoFetch).toBe("err:TypeError");
  expect(routed.chainFetch).toBe("err:TypeError");
  expect(routed.nativeClose).toBe("err:TypeError");
  expect(routed.protoOwners).toBe(0);
  expect(routed.redefine).toBe("err:TypeError");
  expect(routed.closeConfigurable).toBe(false);
  expect(blockedFetch).toBe("err:TypeError");
  expect(blockedProto).toBe("err:TypeError");
  for (const key of ["caches", "indexedDB", "broadcast", "fontFace", "wsStream", "importScripts"]) {
    expect(routed[key], key).toBe("undefined");
  }
  expect(routed.protoCaches).toBe("undefined");
  expect(routed.protoImportScripts).toBe("undefined");
  // The routed fetch is what a routed worker keeps.
  const direct = await run(page, "outbound");
  expect(direct.get).toBe("218:intercepted /path");
});

test("host-leaking accessors leave the prototype in every mode", async ({ page }) => {
  const out = await run(page, "globalsHardening");
  for (const mode of ["native", "routed", "blocked"]) {
    expect(out[mode].owners, mode).toEqual([]);
    expect(out[mode].importScripts, mode).toBe("undefined");
    expect(out[mode].locationAssigned, mode).toBe("assigned");
    expect(out[mode].navigatorAssigned, mode).toBe("assigned");
    // `delete self.location` must not bring the native WorkerLocation back.
    expect(out[mode].locationAfterDelete, mode).toBe("undefined");
    expect(out[mode].navigatorAfterDelete, mode).toBe("undefined");
    expect(out[mode].cryptoWritable, mode).toBe("inherited");
  }
  // Native mode keeps a working fetch as an own property.
  expect(out.native.fetchType).toBe("function");
});

test("every way a worker dies carries the message the engine recognises", async ({ page }) => {
  const out = await run(page, "deathMessages");
  expect(out).toEqual({
    terminatePending: true,
    terminateLater: true,
    dispose: true,
    abort: true,
    abortLater: true,
    failedStart: true,
    failedWhenReady: true,
    nativeCloseBlocked: true,
  });
});

test("a worker that stops beating fails its calls", async ({ page }) => {
  const out = await run(page, "heartbeat");
  expect(out.aliveAfterIdle).toBe(false);
  expect(out.spin).toContain("stopped responding");
  expect(out.elapsed).toBeLessThan(2000);
});

// Known gap, CSP-only: native eval is on in the worker and `(0, eval)('import(url)')` is not
// rewritten by __ksDI, so it loads over the native network. M4's `script-src blob:` (without
// http(s)) must close it; until then this documents the desired behaviour.
test.fixme("eval'd import() of a network URL is blocked", async ({ page }) => {
  await page.goto("/loader.html");
  await expect(page.locator("#status")).toHaveText("ready");
  const out = await page.evaluate(
    (u) => (window as any).__loaderTests.evalImportGap(u),
    new URL("/dist/smoke.js", page.url()).href,
  );
  expect(out).toBe("blocked");
});

test("cjs modules are sloppy; use strict still opts in", async ({ page }) => {
  const out = await run(page, "sloppyCjs");
  expect(out.sloppy).toMatchObject({
    assigned: 5,
    viaWith: 7,
    thisIsExports: true,
    thisIsModuleExports: true,
    fnThis: true,
  });
  expect(out.dyn).toBe("esm");
  expect(out.leaked).toBe("number");
  expect(out.strict).toEqual({ r: "ReferenceError" });
});

test("an aborted routed fetch rejects locally and aborts the outbound request", async ({
  page,
}) => {
  const out = await run(page, "abortFetch");
  expect(out.name).toBe("AbortError");
  expect(out.elapsed).toBeLessThan(200);
  expect(out.outboundAborted).toBe(true);
  // An already-aborted signal never reaches the outbound.
  expect(out.startedAfterPre).toBe(0);
});

test("self.close() terminates the worker and rejects calls", async ({ page }) => {
  const out = await run(page, "selfClose");
  expect(out.die).toContain("abortIsolate() was called");
  expect(out.after).toContain("abortIsolate() was called");
  expect(out.terminated).toBe(true);
});

test("an entrypoint can be sent as an argument and inside env", async ({ page }) => {
  const out = await run(page, "entrypointRpc");
  expect(out.viaArg).toBe("pong:b");
  expect(out.stillUsableAfterArg).toBe("pong:b");
  expect(out.viaEnv).toBe("pong:b");
  expect(out.viaEnvAgain).toBe("pong:b");
  expect(out.stillUsableAfterEnv).toBe("pong:b");
  expect(out.awaitedPing).toBe("pong:b");
  expect(out.thenIsHidden).toBe(true);
});

test("entrypoint getters and export-default handler objects", async ({ page }) => {
  const out = await run(page, "entrypointShapes");
  expect(out).toEqual({
    getter: "getter:p",
    env2: "k",
    method: "method",
    fetchText: "obj:k:q:/path",
    other: "other",
  });
});

test("json modules keep __proto__ as an own key and accept import attributes", async ({ page }) => {
  const out = await run(page, "jsonProto");
  expect(out.keys).toEqual(["__proto__", "a"]);
  expect(out.protoIsObject).toBe(true);
  expect(out.ownProto).toBe('{"polluted":1}');
  expect(out.polluted).toBeNull();
});

test("readiness cannot be forged and whenReady rejects on failure", async ({ page }) => {
  const out = await run(page, "readiness");
  expect(out.slowMs).toBeGreaterThan(250);
  expect(out.ok).toBe(1);
  expect(out.failed).toContain("failed to start");
  expect(out.failed).toContain("boom at eval");
  expect(out.terminated).toContain("abortIsolate() was called");
  expect(out.afterTerminate).toContain("abortIsolate() was called");
  expect(out.missing).toContain("Module not found");
});

test("duplicate canonical names error; data: and blob: names are URL-like", async ({ page }) => {
  const out = await run(page, "resolution");
  expect(out.dup).toContain("same module");
  expect(out.urlLike).toBe("blob:7");
});

test("blob URLs are cached across loads and revoked when unreferenced", async ({ page }) => {
  const out = await run(page, "blobCache");
  expect(out.createdFirst).toBeGreaterThanOrEqual(3);
  // The second load is identical, so every static module blob is shared.
  expect(out.createdSecond).toBe(0);
  expect(out.createdThird).toBe(0);
  expect(out.liveWhileShared).toBeGreaterThan(0);
  expect(out.idleAfter).toBeGreaterThan(0);
  expect(out.liveBaseline).toBe(0);
  expect(out.liveAfterEvict).toBe(0);
  expect(out.idleAfterEvict).toBe(0);
  expect(out.revokedByEvict).toBeGreaterThan(0);
  expect(out.len).toBeGreaterThan(2000);
});

test("data modules are moved to the worker without detaching the caller's buffer", async ({
  page,
}) => {
  const out = await run(page, "dataTransfer");
  expect(out.bytes).toEqual([9, 8, 7]);
  expect(out.callerLength).toBe(3);
  expect(out.bufferLength).toBe(3);
});
