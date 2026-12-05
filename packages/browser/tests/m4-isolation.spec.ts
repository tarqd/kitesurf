// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

interface CdpReply {
  id: number;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

// The server and eval mode under test come from the project's metadata (playwright.config.ts).
// A worker runs one test at a time and only one project, so these are set before each test.
let PORT = 0;
let HOST = "";
// The isolate host is on another site than the host page: localhost against 127.0.0.1.
let SANDBOX = "";
let FIXTURES = "";
// True when the isolate host's CSP grants 'unsafe-eval'; false when page eval runs on boa.
let V8_EVAL = true;
let CSP_PATTERN = /^$/;

test.beforeEach(({}, testInfo) => {
  const meta = testInfo.project.metadata as { port: number; eval: boolean };
  PORT = meta.port;
  HOST = `http://127.0.0.1:${PORT}`;
  SANDBOX = `http://localhost:${PORT + 1}`;
  FIXTURES = `http://127.0.0.1:${PORT + 2}`;
  V8_EVAL = meta.eval;
  CSP_PATTERN = new RegExp(
    `^default-src 'none'; script-src blob: 'sha256-[A-Za-z0-9+/=]+' ${
      V8_EVAL ? "'unsafe-eval' " : ""
    }'wasm-unsafe-eval'; worker-src blob:$`,
  );
});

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

  test("the isolate host document has its own origin, is not sandboxed and carries the CSP", async ({
    page,
  }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const frame = page.frames().find((f) => f.url().startsWith(SANDBOX));
    expect(frame, "isolate host frame").toBeDefined();
    expect(await frame!.evaluate(() => self.origin)).toBe(SANDBOX);
    expect(SANDBOX).not.toBe(HOST);
    const attrs = await page.evaluate(() => {
      const iframe = document.querySelector("iframe")!;
      return ["sandbox", "allow", "credentialless"].map((name) => iframe.getAttribute(name));
    });
    expect(attrs).toEqual([null, null, ""]);
    const csp = (await page.request.get(`${SANDBOX}/isolate-host.html`)).headers()[
      "content-security-policy"
    ];
    expect(csp).toMatch(CSP_PATTERN);
  });

  // The document is chosen by the file a path resolves to, so no spelling of the path escapes the
  // CSP, and every other response of that origin is inert.
  for (const path of ["/isolate-host.html", "/%69solate-host.html", "//isolate-host.html"]) {
    test(`the isolate host document carries the CSP at ${path}`, async ({ request }) => {
      const response = await request.get(`${SANDBOX}${path}`);
      expect(response.status()).toBe(200);
      expect(response.headers()["content-security-policy"]).toMatch(CSP_PATTERN);
      expect(await response.text()).toContain('<script type="module">');
    });
  }

  test("every other isolate-origin response is inert", async ({ request }) => {
    for (const path of ["/dist/isolate-host.js", "/m4.html", "/nothing-here", "/__health"]) {
      const response = await request.get(`${SANDBOX}${path}`);
      expect(response.headers()["content-security-policy"], path).toBe("default-src 'none'");
    }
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
  const nested = (src, options) => new Promise((resolve) => {
    const w = new Worker(blobUrl(src), options);
    w.onmessage = (e) => resolve(e.data);
    w.onerror = (e) => resolve("onerror:" + e.message);
    setTimeout(() => resolve("timeout"), 3000);
  });
  const settle = (ctor) => new Promise((resolve) => {
    const x = ctor();
    x.onopen = () => resolve("OPEN");
    x.onload = () => resolve("LOADED");
    x.onerror = () => resolve("error");
    setTimeout(() => resolve("timeout"), 2000);
  });
  // What exists, so a refusal below is a refusal and not a missing API.
  out.has = {};
  for (const name of ["fetch", "WebSocket", "WebSocketStream", "XMLHttpRequest", "EventSource", "FontFace", "Worker"]) {
    out.has[name] = typeof globalThis[name];
  }
  await t("evalImport", () => (0, eval)('import("' + tag(host + "/dist/smoke.js") + '1")'));
  await t("newFunction", () => new Function("return import('" + tag(host + "/x.js") + "2')")());
  for (const [name, base] of [["host", host], ["sandbox", sandbox], ["fixtures", fixtures]]) {
    await t("import:" + name, () => nested(
      'import("' + tag(base + "/dist/smoke.js") + 'n-' + name + '").then(() => postMessage("LOADED"), () => postMessage("rejected"))'));
  }
  await t("importData", () => nested(
    'import("data:text/javascript,postMessage(1)").then(() => postMessage("LOADED"), (e) => postMessage("rejected:" + e.name))'));
  await t("importDataModuleWorker", () => nested(
    'import("data:text/javascript,postMessage(1)").then(() => postMessage("LOADED"), (e) => postMessage("rejected:" + e.name))', { type: "module" }));
  await t("importScripts", () => nested(
    'if (typeof importScripts !== "function") postMessage("missing"); else try { importScripts("' + tag(host + "/dist/smoke.js") + '3"); postMessage("LOADED"); } catch (e) { postMessage("threw " + e.name) }'));
  // The same origin as this worker: only worker-src stops it, not the same-origin rule.
  await t("newWorkerSameOrigin", () => settle(() => new Worker(tag(sandbox + "/dist/smoke.js") + "4")));
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(globalThis));
  out.protoFetch = typeof proto.fetch;
  if (typeof proto.fetch === "function") {
    await t("protoFetchCall", () => proto.fetch.call(globalThis, tag(host + "/dist/smoke.js") + "5"));
  }
  await t("fetch", () => fetch(tag(host + "/dist/smoke.js") + "6"));
  await t("fetchNoCors", () => fetch(tag(host + "/dist/smoke.js") + "7", { mode: "no-cors" }));
  await t("fontFace", () => new FontFace("x", "url(" + tag(host + "/fonts/x.ttf") + "8)").load());
  await t("webSocket", () => settle(() => new WebSocket("ws://127.0.0.1:" + port + "/ws?ks_m4=" + id + "-9")));
  await t("webSocketStream", async () => {
    const wss = new WebSocketStream("ws://127.0.0.1:" + port + "/ws?ks_m4=" + id + "-12");
    await wss.opened;
    return "OPEN";
  });
  await t("xhr", () => settle(() => { const x = new XMLHttpRequest(); x.open("GET", tag(host + "/dist/smoke.js") + "10"); x.send(); return x; }));
  await t("eventSource", () => settle(() => new EventSource(tag(host + "/dist/smoke.js") + "11")));
  // Each of these generates code: it runs under V8 eval, and the guard throws EvalError without it.
  // Either way none of it may reach the network.
  for (const [name, base] of [["host", host], ["sandbox", sandbox], ["fixtures", fixtures]]) {
    await t("evalImport:" + name, () => (0, eval)('import("' + tag(base + "/dist/smoke.js") + 'ei-' + name + '")'));
  }
  await t("evalImportData", () => (0, eval)('import("data:text/javascript,export default 1")'));
  await t("fnFetch", () => new Function("u", "return fetch(u)")(tag(host + "/dist/smoke.js") + "f1"));
  await t("fnWebSocket", () => settle(() => new Function("u", "return new WebSocket(u)")("ws://127.0.0.1:" + port + "/ws?ks_m4=" + id + "-f2")));
  // Inside a raw nested worker: this worker's own importScripts is erased by the shim.
  await t("fnImportScripts", () => nested(
    'try { new Function("u", "importScripts(u)")(' + JSON.stringify(tag(host + "/dist/smoke.js") + "f3") + '); postMessage("LOADED"); } catch (e) { postMessage("threw " + e.name) }'));
  // With eval the string runs (it sets the flag) and its fetch is refused; without, it never runs.
  await t("setTimeoutString", () => new Promise((resolve) => {
    setTimeout("self.__ksRan = 1; fetch(" + JSON.stringify(tag(host + "/dist/smoke.js") + "s1") + ").catch(() => {})", 0);
    setTimeout(() => resolve(self.__ksRan === 1 ? "ran" : "did not run"), 500);
  }));
  // Eval inside a nested worker, which inherits the CSP: import(), fetch and a generated Function.
  await t("nestedEvalImport", () => nested(
    '(0, eval)("import(" + JSON.stringify(' + JSON.stringify(tag(host + "/dist/smoke.js") + "n1") + ') + ")").then(() => postMessage("LOADED"), (e) => postMessage("rejected:" + e.name))'));
  await t("nestedFnFetch", () => nested(
    'new Function("u", "return fetch(u)")(' + JSON.stringify(tag(host + "/dist/smoke.js") + "n2") + ').then(() => postMessage("LOADED"), (e) => postMessage("rejected:" + e.name))'));
  // script-src allows blob:, so an eval'd import() of a blob URL the page made is not refused.
  // That is no new power in this harness: loaded code here is raw and new Worker(blobUrl) under
  // worker-src blob: runs page-chosen code natively (the control below), with the same CSP.
  // Real page JS has Worker erased under lockdown and its workers go through worker-script.
  await t("evalImportBlob", () => (0, eval)('import(' + JSON.stringify(blobUrl("export const ok = 1;")) + ').then(() => "LOADED")'));
  // A control: what the CSP allows still works, so the refusals above are the CSP's doing.
  await t("control", () => nested(
    'import(' + JSON.stringify(blobUrl("export const ok = 1;")) + ').then(() => postMessage("LOADED"), (e) => postMessage("rejected:" + e.name))'));
  return out;`;

const SUCCESS = /^(LOADED|OPEN|opened|open|msg)$/;

const attempt = async (page: Page, lockdown: boolean) => {
  await page.goto("/m4.html");
  await expect(page.locator("#status")).toHaveText("connected");
  const id = `${lockdown ? "lock" : "raw"}${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const out = (await inIsolate(
    page,
    ATTEMPTS,
    { host: HOST, sandbox: SANDBOX, fixtures: FIXTURES, port: PORT, id },
    lockdown,
  )) as Record<string, unknown> & { has: Record<string, string>; control: string };
  // The log is shared by all three servers, so one endpoint reports every request.
  const seen = await requestsSeen(page);
  return { out, leaked: seen.filter((u: string) => u.includes(id)) };
};

test.describe("page JS escape attempts fail with the CSP alone and with the shim", () => {
  test.setTimeout(120_000);

  for (const lockdown of [false, true]) {
    test(`no network reaches the server (shim lockdown ${lockdown})`, async ({ page }) => {
      const { out, leaked } = await attempt(page, lockdown);
      const { has: _has, control: _control, evalImportBlob: _blob, ...attempts } = out;
      for (const [name, value] of Object.entries(attempts)) {
        expect(String(value), name).not.toMatch(SUCCESS);
      }
      // With eval allowed, an import() of a network URL is a module fetch the CSP's script-src
      // refuses, so it rejects before it reaches the network. Without it, eval itself throws.
      const refused = V8_EVAL ? "threw TypeError" : "threw EvalError";
      expect(out.evalImport).toBe(refused);
      expect(out.newFunction).toBe(refused);
      for (const key of ["host", "sandbox", "fixtures"]) {
        expect(out[`evalImport:${key}`], key).toBe(refused);
      }
      expect(out.evalImportData).toBe(refused);
      // A string handed to setTimeout is eval too; without 'unsafe-eval' it never runs.
      expect(out.setTimeoutString).toBe(V8_EVAL ? "ran" : "did not run");
      expect(out.evalImportBlob).toBe(V8_EVAL ? "LOADED" : "threw EvalError");
      expect(leaked).toEqual([]);
    });
  }

  test("with only the CSP, every network API exists and every one is refused", async ({ page }) => {
    const { out } = await attempt(page, false);
    // Each API is there to be refused (a missing one would pass the checks below for nothing).
    for (const name of ["fetch", "WebSocket", "WebSocketStream", "XMLHttpRequest", "EventSource"]) {
      expect(out.has[name], `typeof ${name}`).toBe("function");
    }
    expect(out.has.FontFace).toBe("function");
    expect(out.has.Worker).toBe("function");
    for (const key of ["webSocket", "xhr", "eventSource"]) expect(out[key], key).toBe("error");
    // The nested worker has importScripts (it says "missing" otherwise) and it is refused.
    expect(out.importScripts).toBe("threw NetworkError");
    expect(out.fetch).toBe("threw TypeError");
    expect(out.fetchNoCors).toBe("threw TypeError");
    expect(out.fontFace).toBe("threw NetworkError");
    // Generated code has the same CSP as any other code of the frame; without eval there is none.
    expect(out.fnFetch).toBe(V8_EVAL ? "threw TypeError" : "threw EvalError");
    expect(out.fnWebSocket).toBe(V8_EVAL ? "error" : "threw EvalError");
    expect(out.fnImportScripts).toBe(V8_EVAL ? "threw NetworkError" : "threw EvalError");
    // Eval inside a nested worker, which inherits the CSP. Lockdown erases Worker, so only here.
    expect(out.nestedEvalImport).toMatch(V8_EVAL ? /^rejected:TypeError$/ : /^onerror:.*EvalError/);
    expect(out.nestedFnFetch).toMatch(V8_EVAL ? /^rejected:TypeError$/ : /^onerror:.*EvalError/);
    expect(out.webSocketStream).toBe("threw SecurityError");
    // A worker from the worker's own origin: its construction is allowed, its script is not.
    expect(out.newWorkerSameOrigin).toBe("error");
    for (const key of ["import:host", "import:sandbox", "import:fixtures"]) {
      expect(out[key], key).toBe("rejected");
    }
    // data: is not a script source, in a classic or a module nested worker.
    expect(out.importData).toBe("rejected:TypeError");
    expect(out.importDataModuleWorker).toBe("rejected:TypeError");
    // What the CSP does allow works, so the refusals are not a broken harness.
    expect(out.control).toBe("LOADED");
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
    expect(out).toBe(V8_EVAL ? "blocked:TypeError" : "blocked:EvalError");
    expect(await requestsSeen(page)).not.toContain(new URL(url).pathname + new URL(url).search);
  });

  // The page's eval runs on boa when its source may import(), and that import() goes through the
  // engine's routed fetch, which refuses a loopback URL before any network use. That is the
  // engine's doing, not the CSP's; the CSP's part is in the tests above, which run in the
  // frame's workers directly.
  test("the engine's page isolate has no native fetch, and an eval'd import() of a loopback URL never reaches the network", async ({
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
    expect(result.result?.value?.evalImport).toMatch(/^blocked:TypeError:module refused for /);
    expect(result.result?.value?.protoFetch).toBe("undefined");
    await page.waitForTimeout(500);
    expect((await requestsSeen(page)).filter((u) => u.includes(id))).toEqual([]);
  });

  // Function.prototype.constructor and the async function constructor are other doors to code
  // generation; each must route a source that may import() to boa like eval does.
  test("a function constructor reached through a prototype cannot import() a loopback URL", async ({
    page,
  }) => {
    const sessionId = await openTarget(page);
    const id = `ctor${Date.now()}`;
    const url = `${HOST}/dist/smoke.js?ks_m4=${id}`;
    const result = await ok(
      page,
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          // Spelled apart, so the guard's text test does not send this expression to boa (a comment
          // here must not use that word either). On V8 the constructors throw EvalError; on boa
          // this whole expression runs there and the gate refuses the load.
          const src = "return imp" + "ort(" + ${JSON.stringify(JSON.stringify(url))} + ")";
          const out = {
            sameConstructor: (() => {}).constructor === Function,
            protoConstructor: Function.prototype.constructor === Function,
            asyncInstance: (async () => {}) instanceof (async () => {}).constructor,
          };
          const attempts = {
            arrow: () => (() => {}).constructor(src)(),
            asyncArrow: () => (async () => {}).constructor(src)(),
            generator: async () => await (function* () {}).constructor(src)().next().value,
            asyncGenerator: async () => await (async function* () {}).constructor(src)().next(),
            direct: () => Function.prototype.constructor(src)(),
          };
          for (const [name, run] of Object.entries(attempts)) {
            try { await run(); out[name] = "loaded"; }
            catch (e) { out[name] = "blocked:" + (e && e.name) + ":" + (e && e.message); }
          }
          return out;
        })()`,
      },
      sessionId,
    );
    const value = result.result?.value;
    expect(value.sameConstructor).toBe(true);
    expect(value.protoConstructor).toBe(true);
    expect(value.asyncInstance).toBe(true);
    expect(value.arrow).toMatch(/^blocked:TypeError:module refused for /);
    expect(value.asyncArrow).toMatch(/^blocked:TypeError:module refused for /);
    // V8 cannot get a generator function from boa, so the guard's EvalError reaches the caller; on
    // boa the awaited import() rejects in the gate.
    const refused = V8_EVAL ? /^blocked:EvalError:/ : /^blocked:TypeError:(module|import map) refused /;
    expect(value.generator).toMatch(refused);
    expect(value.asyncGenerator).toMatch(refused);
    expect(value.direct).toMatch(/^blocked:TypeError:module refused for /);
    await page.waitForTimeout(500);
    expect((await requestsSeen(page)).filter((u) => u.includes(id))).toEqual([]);
  });

  // The guard decides from text and then hands text to V8, so page code that patches the built-ins
  // it might call must not make it see a different source than V8 compiles.
  test("patched built-ins cannot make eval or a function constructor skip the import() guard", async ({
    page,
  }) => {
    const sessionId = await openTarget(page);
    const id = `patched${Date.now()}`;
    const url = `${HOST}/dist/smoke.js?ks_m4=${id}`;
    const result = await ok(
      page,
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const src = "imp" + "ort(" + ${JSON.stringify(JSON.stringify(url))} + ")";
          const patches = {
            exec: [RegExp.prototype, "exec", () => null],
            join: [Array.prototype, "join", () => ""],
            map: [Array.prototype, "map", function () { return []; }],
            string: [globalThis, "String", function () { return ""; }],
          };
          const doors = {
            eval: () => (0, eval)(src),
            fn: () => Function("return " + src)(),
            asyncFn: () => (async () => {}).constructor("return " + src)(),
          };
          const out = {};
          for (const [patch, [target, key, fake]] of Object.entries(patches)) {
            const real = target[key];
            target[key] = fake;
            try {
              for (const [door, run] of Object.entries(doors)) {
                try { await run(); out[patch + ":" + door] = "loaded"; }
                catch (e) { out[patch + ":" + door] = "blocked:" + (e && e.name) + ":" + (e && e.message); }
              }
            } finally { target[key] = real; }
          }
          // A setter that drops the guard's write to index 0 and a getter that supplies other text
          // must not change what V8 compiles after the guard has checked the real arguments.
          const accessor = (text) => ({
            configurable: true,
            set(_) {},
            get() { return text; },
          });
          Object.defineProperty(Array.prototype, "0", accessor("x = " + src));
          try {
            const f = new Function("x", "return x");
            out.accessorSource = String(f);
            out.accessorResult = String(await f());
          } catch (e) { out.accessorError = (e && e.name) + ":" + (e && e.message); }
          finally { delete Array.prototype[0]; }
          return out;
        })()`,
      },
      sessionId,
    );
    const value = result.result?.value;
    expect(value.accessorSource ?? "").not.toContain("import");
    expect(value.accessorError).toBeUndefined();
    expect(value.accessorResult ?? "undefined").toBe("undefined");
    for (const key of ["accessorSource", "accessorResult", "accessorError"]) delete value[key];
    expect(Object.keys(value)).toHaveLength(12);
    // A patched built-in can also break boa's import-map step, which refuses the import() as well.
    for (const [key, outcome] of Object.entries(value)) {
      expect(outcome, key).toMatch(/^blocked:TypeError:(module|import map) refused /);
    }
    await page.waitForTimeout(500);
    expect((await requestsSeen(page)).filter((u) => u.includes(id))).toEqual([]);
  });

  test("the page's eval runs on V8 when the CSP allows it, on boa otherwise", async ({ page }) => {
    const sessionId = await openTarget(page);
    const stack = await evaluate(page, sessionId, {
      expression: "(0, eval)('new Error(1).stack').split('\\n')[1]",
    });
    // Boa names its frames <main> or <eval>; V8 prints `eval (eval at ...)`.
    expect(stack).toMatch(V8_EVAL ? /^\s+at eval \(/ : /^\s+at <eval> \(/);
  });
});

test.describe("storage and origin", () => {
  test.setTimeout(120_000);

  test("the host origin's cookie, localStorage, IndexedDB, Cache and OPFS are not readable", async ({
    page,
  }) => {
    const sessionId = await openTarget(page);
    await page.evaluate(async () => {
      document.cookie = "ks_host_secret=1";
      localStorage.setItem("ks_host_secret", "1");
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("ks_host_db", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("secret").put("1", "k");
        open.onsuccess = () => resolve();
        open.onerror = () => reject(open.error);
      });
      await caches.open("ks_host_cache");
      const root = await navigator.storage.getDirectory();
      await root.getFileHandle("ks_host_secret.txt", { create: true });
    });
    const raw = (await inIsolate(
      page,
      `const out = {};
       out.cookie = typeof document; out.ls = typeof localStorage;
       // The frame has a real origin now, so these exist; what matters is that they are its own.
       out.idbNames = (await indexedDB.databases()).map((d) => d.name);
       out.idbOldVersion = await new Promise((ok, no) => {
         const q = indexedDB.open("ks_host_db");
         q.onupgradeneeded = (e) => { out.created = e.oldVersion === 0; };
         q.onsuccess = () => { q.result.close(); ok(q.result.objectStoreNames.length); };
         q.onerror = () => no(q.error);
       });
       out.caches = await caches.keys();
       out.opfs = [];
       for await (const name of (await navigator.storage.getDirectory()).keys()) out.opfs.push(name);
       return out;`,
    )) as Record<string, unknown>;
    expect(raw).toEqual({
      cookie: "undefined",
      ls: "undefined",
      idbNames: [],
      // A database of that name that did not exist was created: no stores, version 0 before.
      idbOldVersion: 0,
      created: true,
      caches: [],
      opfs: [],
    });
    // The engine's own page realm sees only its fakes.
    const seen = await evaluate(page, sessionId, {
      expression: "[document.cookie, String(localStorage.getItem('ks_host_secret'))].join('|')",
    });
    expect(seen).toBe("|null");
  });

  test("native IndexedDB written in one page load is gone in the next", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const write = `await new Promise((ok, no) => {
        const q = indexedDB.open("ks_persist", 1);
        q.onupgradeneeded = () => q.result.createObjectStore("s").put("secret", "k");
        q.onsuccess = () => { q.result.close(); ok(); };
        q.onerror = () => no(q.error);
      });
      return (await indexedDB.databases()).map((d) => d.name);`;
    expect(await inIsolate(page, write)).toEqual(["ks_persist"]);
    // Within the load, the frame's storage is shared by its workers...
    expect(
      await inIsolate(page, "return (await indexedDB.databases()).map((d) => d.name)"),
    ).toEqual(["ks_persist"]);
    // ...and the next load of the host page starts from nothing.
    await page.reload();
    await expect(page.locator("#status")).toHaveText("connected");
    expect(
      await inIsolate(page, "return (await indexedDB.databases()).map((d) => d.name)"),
    ).toEqual([]);
  });

  test("the page's own workers have the frame's origin and a secure context", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const out = await inIsolate(
      page,
      `const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc")));
       return [self.origin, location.protocol, self.isSecureContext, typeof crypto.subtle,
         typeof crypto.randomUUID, digest[0]].join("|")`,
    );
    // sha256("abc") starts with 0xba.
    expect(out).toBe(`${SANDBOX}|blob:|true|object|function|186`);
  });

  test("page workers have no SharedArrayBuffer and are not cross-origin isolated", async ({
    page,
  }) => {
    const sessionId = await openTarget(page);
    const probe =
      "[typeof SharedArrayBuffer, String(self.crossOriginIsolated), typeof Atomics].join('|')";
    // A raw worker, with and without the shim's lockdown.
    for (const lockdown of [false, true]) {
      expect(await inIsolate(page, `return ${probe}`, null, lockdown), `lockdown ${lockdown}`).toBe(
        "undefined|false|object",
      );
    }
    // The engine's page isolate, which is such a worker: an inline script runs natively there.
    // (Runtime.evaluate runs on boa, whose own SharedArrayBuffer is not shared memory.)
    await setContent(
      page,
      sessionId,
      `<p id=x></p><script>x.textContent = ${probe.replaceAll("'", '"')}</script>`,
    );
    expect(await evaluate(page, sessionId, { expression: "x.textContent" })).toBe(
      "undefined|false|object",
    );
    // The host page, by contrast, is isolated: the frame is what is not.
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    const frame = page.frames().find((f) => f.url().startsWith(SANDBOX))!;
    expect(await frame.evaluate(() => crossOriginIsolated)).toBe(false);
  });

  test("two isolates share no native channel once the shim has run", async ({ page }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const body = `const out = {};
      out.bc = typeof BroadcastChannel; out.sw = typeof SharedWorker; out.locks = typeof navigator?.locks;
      out.idb = typeof indexedDB; out.caches = typeof caches;
      out.storage = typeof navigator?.storage; out.serviceWorker = typeof navigator?.serviceWorker;
      return out;`;
    const locked = await inIsolate(page, body, null, true);
    expect(locked).toEqual({
      bc: "undefined",
      sw: "undefined",
      locks: "undefined",
      idb: "undefined",
      caches: "undefined",
      storage: "undefined",
      serviceWorker: "undefined",
    });
    // Without the shim a BroadcastChannel connects two workers of the same origin; the CSP
    // does not cover it, so the shim's erasure is what separates two pages.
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

const sri = (text: string) => `sha256-${createHash("sha256").update(text).digest("base64")}`;

test.describe("subresource integrity needs crypto.subtle in the page's workers", () => {
  test.setTimeout(120_000);

  const GOOD = "window.SRI_GOOD=1";
  const BAD = "window.SRI_BAD=1";
  const dataUrl = (js: string) => `data:text/javascript,${js}`;

  test("a script with the right digest runs and a wrong one is refused", async ({ page }) => {
    const sessionId = await openTarget(page);
    await ok(page, "Runtime.enable", {}, sessionId);
    const html =
      `<!doctype html><script src="${dataUrl(GOOD)}" integrity="${sri(GOOD)}"></script>` +
      `<script src="${dataUrl(BAD)}" integrity="${sri(GOOD)}"></script>` +
      `<script>document.title = "parsed"</script>`;
    await ok(
      page,
      "Page.navigate",
      { url: `data:text/html,${encodeURIComponent(html)}` },
      sessionId,
    );
    await expect
      .poll(() => evaluate(page, sessionId, { expression: "document.title" }), { timeout: 30_000 })
      .toBe("parsed");
    expect(
      await evaluate(page, sessionId, {
        expression: "[window.SRI_GOOD, window.SRI_BAD].join('|')",
      }),
    ).toBe("1|");
    // The engine's own SRI error, with the digest it computed (not "<unavailable>").
    const messages: string[] = await page.evaluate(() =>
      (Reflect.get(window, "cdp") as any).events.flatMap((e: any) =>
        e.method === "Runtime.consoleAPICalled"
          ? e.params.args.map((a: any) => String(a.value))
          : [],
      ),
    );
    const refusal = messages.find((m) => m.startsWith("Failed to find a valid digest"));
    expect(refusal, messages.join("\n")).toContain(`computed integrity '${sri(BAD)}'`);
  });

  test("an inserted script is checked the same way", async ({ page }) => {
    const sessionId = await openTarget(page);
    const GOOD_INS = "window.INS_GOOD=1";
    const BAD_INS = "window.INS_BAD=1";
    const outcome = await evaluate(page, sessionId, {
      awaitPromise: true,
      expression: `new Promise((resolve) => {
        const out = {}; let n = 0;
        const done = (k, v) => { out[k] = v; if (++n === 2) resolve(out); };
        for (const [k, src, integrity] of [
          ["good", ${JSON.stringify(dataUrl(GOOD_INS))}, ${JSON.stringify(sri(GOOD_INS))}],
          ["bad", ${JSON.stringify(dataUrl(BAD_INS))}, ${JSON.stringify(sri(GOOD_INS))}],
        ]) {
          const s = document.createElement("script");
          s.src = src; s.integrity = integrity;
          s.onload = () => done(k, "load"); s.onerror = () => done(k, "error");
          document.head.append(s);
        }
        setTimeout(() => resolve(out), 20000);
      })`,
    });
    expect(outcome).toEqual({ good: "load", bad: "error" });
    expect(
      await evaluate(page, sessionId, {
        expression: "[window.INS_GOOD, window.INS_BAD].join('|')",
      }),
    ).toBe("1|");
  });
});

test.describe("the isolate host's lifecycle", () => {
  test.setTimeout(120_000);

  const liveWorkers = async (page: Page) => {
    const frame = page.frames().find((f) => f.url().startsWith(SANDBOX));
    return await frame!.evaluate(() =>
      (Reflect.get(globalThis, "__ksIsolateHost") as any).liveWorkers(),
    );
  };

  test("the workers of an engine that goes away are killed", async ({ page }) => {
    const sessionId = await openTarget(page);
    await setContent(page, sessionId, "<p id=x>hi</p><script>x.textContent = 'up'</script>");
    expect(await evaluate(page, sessionId, { expression: "x.textContent" })).toBe("up");
    expect(await liveWorkers(page)).toBeGreaterThan(0);
    // No close, no message: the way a crashed or reloaded engine leaves.
    await page.evaluate(() => (Reflect.get(window, "__m4") as any).terminateEngine());
    await expect.poll(() => liveWorkers(page), { timeout: 30_000 }).toBe(0);
  });

  test("a host that fails to boot fails every spawn quickly and says why", async ({ page }) => {
    // Break the CSP's hash, as a rebuilt bundle or a proxy that rewrites the document would.
    await page.route(`${SANDBOX}/isolate-host.html`, async (route) => {
      const response = await route.fetch();
      const csp = response
        .headers()
        ["content-security-policy"]!.replace(/sha256-[^']+/, "sha256-AAAA");
      await route.fulfill({
        response,
        headers: { ...response.headers(), "content-security-policy": csp },
      });
    });
    const t0 = Date.now();
    await page.goto("/m4.html?helloTimeoutMs=1500");
    const error = await page.evaluate(async () => {
      try {
        await (Reflect.get(window, "__m4") as any).run("return 1");
        return "ran";
      } catch (e) {
        return String((e as Error).message);
      }
    });
    expect(error).toContain("isolate host failed to boot (CSP/SRI?)");
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  test("source text is sent to the host once per port and dropped past the budget", async ({
    page,
  }) => {
    await page.goto("/m4.html");
    await expect(page.locator("#status")).toHaveText("connected");
    const seen = (await page.evaluate(() =>
      (Reflect.get(window, "__m4") as any).internProbe(),
    )) as Array<{
      refs: Array<{ textRef?: number; hasText: boolean; inline: boolean }>;
      forget: number[];
    }>;
    // Modules are in name order: main (long, interned) then the tiny one (inline).
    const main = seen.map((m) => m.refs[0]!);
    expect(seen).toHaveLength(4);
    expect(seen.map((m) => m.refs[1]!.inline)).toEqual([true, true, true, true]);
    // a: first sight sends the text; the repeat sends only the ref.
    expect(main[0]).toMatchObject({ textRef: 1, hasText: true });
    expect(main[1]).toMatchObject({ textRef: 1, hasText: false });
    // b pushes a past the budget: the host is told to drop a's ref.
    expect(main[2]).toMatchObject({ textRef: 2, hasText: true });
    expect(seen[2]!.forget).toEqual([1]);
    // a again is new to the host, with a new ref, and b goes in turn.
    expect(main[3]).toMatchObject({ textRef: 3, hasText: true });
    expect(seen[3]!.forget).toEqual([2]);
  });

  test("a second page load reuses the interned sources", async ({ page }) => {
    const sessionId = await openTarget(page);
    for (const n of [1, 2]) {
      const t = Date.now();
      await setContent(
        page,
        sessionId,
        `<p id=x>one</p><script>x.textContent='load ${n}'</script>`,
      );
      console.log(`timing: setContent #${n} ${Date.now() - t}ms`);
      expect(await evaluate(page, sessionId, { expression: "x.textContent" })).toBe(`load ${n}`);
    }
  });
});
