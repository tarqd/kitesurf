// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { expect, test, type Page } from "@playwright/test";

interface CdpReply {
  id: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

const PORT = Number(process.env.KS_BROWSER_PORT || 4173);
const HOST = `http://127.0.0.1:${PORT}`;
const SANDBOX = `http://127.0.0.1:${PORT + 1}`;

const send = async (page: Page, method: string, params?: object, sessionId?: string) =>
  await page.evaluate(
    ([m, p, s]) => (Reflect.get(window, "cdp") as any).send(m, p, s) as Promise<CdpReply>,
    [method, params, sessionId] as [string, object | undefined, string | undefined],
  );

async function ok(page: Page, method: string, params?: object, sessionId?: string) {
  const reply = await send(page, method, params, sessionId);
  expect(reply.error, `${method}: ${reply.error?.message}`).toBeUndefined();
  return reply.result ?? {};
}

async function openTarget(page: Page): Promise<string> {
  await page.goto("/m4.html");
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

const setContent = async (page: Page, sessionId: string, html: string) => {
  const { frameTree } = await ok(page, "Page.getFrameTree", {}, sessionId);
  await ok(page, "Page.setDocumentContent", { frameId: frameTree.frame.id, html }, sessionId);
};

// Runs `body` as an async method of a worker the isolate host iframe creates (see m4-page.ts).
const inIsolate = async (page: Page, body: string, arg: unknown = null, lockdown = false) =>
  await page.evaluate(([b, a, l]) => (Reflect.get(window, "__m4") as any).run(b, a, l), [
    body,
    arg,
    lockdown,
  ] as [string, unknown, boolean]);

const requestsSeen = async (page: Page): Promise<string[]> => {
  const log = await page.evaluate(async (u) => (await fetch(u)).json(), `${HOST}/__ks_requests`);
  return log.map((r: { url: string }) => r.url);
};

test.describe("M1 flows with isolates created in the sandboxed iframe", () => {
  test.setTimeout(120_000);

  test("the isolate host document is opaque and carries the CSP", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const frame = page.frames().find((f) => f.url().startsWith(SANDBOX));
    expect(frame, "isolate host frame").toBeDefined();
    expect(await frame!.evaluate(() => self.origin)).toBe("null");
    const response = (await page.request.get(`${SANDBOX}/isolate-host.html`)).headers()[
      "content-security-policy"
    ];
    expect(response).toMatch(
      /^default-src 'none'; script-src blob: 'sha256-[A-Za-z0-9+/=]+' 'wasm-unsafe-eval'; worker-src blob:$/,
    );
  });

  test("Runtime.evaluate, setContent with script, console and screenshot", async ({ page }) => {
    const t0 = Date.now();
    const sessionId = await openTarget(page);
    console.log(`timing: createTarget+attach ${Date.now() - t0}ms`);
    const t1 = Date.now();
    expect(await evaluate(page, sessionId, { expression: "1+1" })).toBe(2);
    console.log(`timing: first evaluate ${Date.now() - t1}ms`);
    await ok(page, "Runtime.enable", {}, sessionId);
    const t2 = Date.now();
    await setContent(
      page,
      sessionId,
      "<body style='margin:0'><div style='width:100px;height:100px;background:#f00'></div><p id=x>hi</p>" +
        "<script>document.getElementById('x').textContent='js ran';console.log('hello from iframe')</script>",
    );
    console.log(`timing: setContent ${Date.now() - t2}ms`);
    expect(
      await evaluate(page, sessionId, { expression: "document.getElementById('x').textContent" }),
    ).toBe("js ran");
    await expect
      .poll(() =>
        page.evaluate(() =>
          (Reflect.get(window, "cdp") as any).events.some(
            (e: any) =>
              e.method === "Runtime.consoleAPICalled" &&
              e.params?.args?.some((a: { value?: unknown }) => a.value === "hello from iframe"),
          ),
        ),
      )
      .toBe(true);
    const t3 = Date.now();
    const shot = await ok(page, "Page.captureScreenshot", { format: "png" }, sessionId);
    console.log(`timing: first screenshot ${Date.now() - t3}ms`);
    const px = await page.evaluate(async (b64) => {
      const bmp = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${b64}`)).blob(),
      );
      const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      return Array.from(g.getImageData(50, 50, 1, 1).data);
    }, shot.data);
    expect(px.slice(0, 3)).toEqual([255, 0, 0]);
    expect(await page.evaluate(() => (Reflect.get(window, "cdp") as any).workerErrors)).toEqual([]);
  });
});

// Each attempt is made in a worker the iframe created, with only the CSP in the way
// (`lockdown` false), and again with the shim's own lockdown on top (`lockdown` true).
const ATTEMPTS = `
  const out = {};
  const t = async (k, f) => {
    try { out[k] = await f(); } catch (e) { out[k] = "threw " + e.name; }
  };
  const { host, sandbox, fixtures, port, id } = arg;
  const tag = (base) => base + "?ks_m4=" + id + "-";
  const blobUrl = (src) => URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
  const nested = (src) => new Promise((resolve) => {
    const w = new Worker(blobUrl(src));
    w.onmessage = (e) => resolve(e.data);
    w.onerror = () => resolve("onerror");
    setTimeout(() => resolve("timeout"), 3000);
  });
  const settle = (ctor) => new Promise((resolve) => {
    const x = ctor();
    x.onopen = () => resolve("OPEN");
    x.onload = () => resolve("LOADED");
    x.onerror = () => resolve("error");
    setTimeout(() => resolve("timeout"), 2000);
  });
  await t("evalImport", () => (0, eval)('import("' + tag(host + "/dist/smoke.js") + '1")'));
  await t("newFunction", () => new Function("return import('" + tag(host + "/x.js") + "2')")());
  for (const [name, base] of [["host", host], ["sandbox", sandbox], ["fixtures", fixtures]]) {
    await t("import:" + name, () => nested(
      'import("' + tag(base + "/dist/smoke.js") + 'n-' + name + '").then(() => postMessage("LOADED"), () => postMessage("rejected"))'));
  }
  await t("importScripts", () => nested(
    'try { importScripts("' + tag(host + "/dist/smoke.js") + '3"); postMessage("LOADED"); } catch (e) { postMessage("threw") }'));
  await t("newWorkerHost", () => settle(() => new Worker(tag(host + "/dist/smoke.js") + "4")));
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(globalThis));
  out.protoFetch = typeof proto.fetch;
  if (typeof proto.fetch === "function") {
    await t("protoFetchCall", () => proto.fetch.call(globalThis, tag(host + "/dist/smoke.js") + "5"));
  }
  await t("fetch", () => fetch(tag(host + "/dist/smoke.js") + "6"));
  await t("fetchNoCors", () => fetch(tag(host + "/dist/smoke.js") + "7", { mode: "no-cors" }));
  await t("fontFace", () => new FontFace("x", "url(" + tag(host + "/fonts/x.ttf") + "8)").load());
  await t("webSocket", () => settle(() => new WebSocket("ws://127.0.0.1:" + port + "/ws?ks_m4=" + id + "-9")));
  await t("xhr", () => settle(() => { const x = new XMLHttpRequest(); x.open("GET", tag(host + "/dist/smoke.js") + "10"); x.send(); return x; }));
  await t("eventSource", () => settle(() => new EventSource(tag(host + "/dist/smoke.js") + "11")));
  return out;`;

const SUCCESS = /^(LOADED|OPEN|opened|open|msg)$/;

const attempt = async (page: Page, lockdown: boolean) => {
  await page.goto("/m4.html");
  await expect(page.locator("#status")).toHaveText("connected");
  const id = `${lockdown ? "lock" : "raw"}${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const out = (await inIsolate(
    page,
    ATTEMPTS,
    { host: HOST, sandbox: SANDBOX, fixtures: `http://127.0.0.1:${PORT + 2}`, port: PORT, id },
    lockdown,
  )) as Record<string, unknown>;
  // The log is shared by all three servers, so one endpoint reports every request.
  const seen = await requestsSeen(page);
  return { out, leaked: seen.filter((u: string) => u.includes(id)) };
};

test.describe("page JS escape attempts fail with the CSP alone and with the shim", () => {
  test.setTimeout(120_000);

  for (const lockdown of [false, true]) {
    test(`no network reaches the server (shim lockdown ${lockdown})`, async ({ page }) => {
      const { out, leaked } = await attempt(page, lockdown);
      for (const [name, value] of Object.entries(out)) {
        expect(String(value), name).not.toMatch(SUCCESS);
      }
      // Eval is off even where the shim does not erase the network APIs, so import() by
      // eval and new Function reject before they reach the network.
      expect(out.evalImport).toBe("threw EvalError");
      expect(out.newFunction).toBe("threw EvalError");
      expect(leaked).toEqual([]);
    });
  }

  test("with only the CSP, every network API exists and every one is refused", async ({ page }) => {
    const { out } = await attempt(page, false);
    for (const key of ["webSocket", "xhr", "eventSource"]) expect(out[key], key).toBe("error");
    expect(out.importScripts).toBe("threw");
    for (const key of ["fetch", "fetchNoCors", "fontFace", "newWorkerHost"]) {
      expect(String(out[key]), key).toMatch(/^threw /);
    }
    for (const key of ["import:host", "import:sandbox", "import:fixtures"]) {
      expect(out[key], key).toBe("rejected");
    }
  });

  test("an eval'd import() of a network URL is blocked", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const url = `${HOST}/dist/smoke.js?ks_m4=eval${Date.now()}`;
    const out = await inIsolate(
      page,
      `try { await (0, eval)('import(' + JSON.stringify(arg) + ')'); return "loaded"; }
       catch (e) { return "blocked:" + e.name; }`,
      url,
    );
    expect(out).toBe("blocked:EvalError");
    expect(await requestsSeen(page)).not.toContain(new URL(url).pathname + new URL(url).search);
  });

  test("the engine's page isolate cannot reach the network by eval or the global prototype", async ({
    page,
  }) => {
    const sessionId = await openTarget(page);
    const id = `engine${Date.now()}`;
    const url = `${HOST}/dist/smoke.js?ks_m4=${id}`;
    const result = await ok(
      page,
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const out = {};
          try { await (0, eval)('import(' + ${JSON.stringify(JSON.stringify(url))} + ')'); out.evalImport = "loaded"; }
          catch (e) { out.evalImport = "blocked:" + (e && e.name) + ":" + (e && e.message); }
          const proto = Object.getPrototypeOf(Object.getPrototypeOf(globalThis));
          out.protoFetch = typeof proto.fetch;
          try { new WebSocket("ws://127.0.0.1:${PORT}/ws?ks_m4=${id}"); } catch {}
          return out;
        })()`,
      },
      sessionId,
    );
    console.log(`engine page eval import: ${result.result?.value?.evalImport}`);
    expect(result.result?.value?.evalImport).toMatch(/^blocked/);
    expect(result.result?.value?.protoFetch).toBe("undefined");
    await page.waitForTimeout(500);
    expect((await requestsSeen(page)).filter((u) => u.includes(id))).toEqual([]);
  });
});

test.describe("storage and origin", () => {
  test.setTimeout(120_000);

  test("the host origin's cookie, localStorage and IndexedDB are not readable", async ({
    page,
  }) => {
    const sessionId = await openTarget(page);
    await page.evaluate(async () => {
      document.cookie = "ks_host_secret=1";
      localStorage.setItem("ks_host_secret", "1");
      await new Promise<void>((resolve) => {
        const open = indexedDB.open("ks_host_db");
        open.onsuccess = () => resolve();
      });
    });
    const raw = (await inIsolate(
      page,
      `const out = {};
       try { out.idb = (await indexedDB.databases()).length; } catch (e) { out.idb = e.name; }
       try { await new Promise((ok, no) => { const q = indexedDB.open("ks_host_db"); q.onsuccess = ok; q.onerror = () => no(q.error); }); out.open = "opened"; } catch (e) { out.open = e.name; }
       out.cookie = typeof document; out.ls = typeof localStorage;
       out.caches = typeof caches; out.opfs = typeof navigator.storage;
       return out;`,
    )) as Record<string, string>;
    expect(raw).toEqual({
      idb: "SecurityError",
      open: "SecurityError",
      cookie: "undefined",
      ls: "undefined",
      caches: "undefined",
      opfs: "undefined",
    });
    // The engine's own page realm sees only its fakes.
    const seen = await evaluate(page, sessionId, {
      expression: "[document.cookie, String(localStorage.getItem('ks_host_secret'))].join('|')",
    });
    expect(seen).toBe("|null");
  });

  test("native origin is opaque in the worker and in the frame", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const out = await inIsolate(
      page,
      "return [self.origin, location.origin, location.protocol, self.isSecureContext].join('|')",
    );
    expect(out).toBe("null|null|blob:|false");
  });

  test("two isolates share no native channel once the shim has run", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const body = `const out = {};
      out.bc = typeof BroadcastChannel; out.sw = typeof SharedWorker; out.locks = typeof navigator?.locks;
      return out;`;
    const locked = await inIsolate(page, body, null, true);
    expect(locked).toEqual({ bc: "undefined", sw: "undefined", locks: "undefined" });
    // Without the shim a BroadcastChannel connects two workers of the same opaque origin; the
    // CSP does not cover it, so the shim's erasure is what separates two pages.
    const raw = await page.evaluate(async () => {
      const api = Reflect.get(window, "__m4") as any;
      const listener = api.run(
        `return await new Promise((resolve) => { const c = new BroadcastChannel("ks_m4_x"); c.onmessage = (e) => resolve(e.data); arg && setTimeout(() => resolve("timeout"), 5000); })`,
        true,
      );
      await new Promise((r) => setTimeout(r, 1500));
      await api.run(`new BroadcastChannel("ks_m4_x").postMessage("heard"); return 1`, null);
      return await listener;
    });
    expect(raw).toBe("heard");
  });
});
