// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Navigation through the fetch proxy: a cross-origin fixtures site with no CORS headers loads
// only because the engine's egress goes through /__ks_proxy.

import { expect, test, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

interface M3Cdp {
  events: CdpEvent[];
  workerErrors: string[];
  send(method: string, params?: object, sessionId?: string): Promise<CdpReply>;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The default server refuses private proxy targets. This one, started below, allows them so the
// fixtures origin (a loopback address) is reachable; the engine's own check is a separate switch.
// It picks free ports, so parallel runs and other servers never collide with it.
let OPEN = "";
let FIXTURES = "";

let server: ChildProcess | undefined;

// A detached child leads its own process group, so one signal ends it and anything it spawned.
function stopServer(): void {
  const pid = server?.pid;
  server = undefined;
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}

// Resolves with the ports the server reports once all its origins listen; rejects as soon as
// the child exits or errors, instead of polling a port nothing will open.
function serverPorts(child: ChildProcess): Promise<{ host: number; fixtures: number }> {
  return new Promise((resolvePorts, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`the server reported no ports in 15s:\n${output}`)),
      15_000,
    );
    const fail = (reason: string): void => {
      clearTimeout(timer);
      reject(new Error(`${reason}:\n${output}`));
    };
    child.once("error", (error) => fail(`the server failed to start (${error.message})`));
    child.once("exit", (code, signal) => fail(`the server exited (${code ?? signal})`));
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const ready = /\[browser-harness\] ready (\{.*\})/.exec(output);
      if (!ready?.[1]) return;
      clearTimeout(timer);
      resolvePorts(JSON.parse(ready[1]));
    });
    child.stderr?.on("data", (chunk: Buffer) => void (output += chunk.toString()));
  });
}

// One worker runs the file, so the one server it starts is not shared with another worker.
test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  try {
    server = spawn("node", ["scripts/serve.mjs"], {
      cwd: ROOT,
      detached: true,
      env: { ...process.env, KS_BROWSER_PORT: "0", KS_PROXY_ALLOW_PRIVATE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const ports = await serverPorts(server);
    OPEN = `http://127.0.0.1:${ports.host}`;
    FIXTURES = `http://127.0.0.1:${ports.fixtures}`;
    const health = await fetch(`${OPEN}/__health`);
    await health.body?.cancel();
    if (!health.ok) throw new Error(`the server's health check answered ${health.status}`);
  } catch (error) {
    stopServer();
    throw error;
  }
});

test.afterAll(() => {
  stopServer();
});

async function send(page: Page, method: string, params?: object, sessionId?: string) {
  return await page.evaluate(([m, p, s]) => (Reflect.get(window, "cdp") as M3Cdp).send(m, p, s), [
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

/** Opens the harness (on `origin`) and attaches a flat session to a fresh target. */
async function openTarget(page: Page, origin: string, query = ""): Promise<string> {
  await page.goto(`${origin}/m3.html${query}`);
  await expect(page.locator("#status")).toHaveText("connected");
  const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
  const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
  await ok(page, "Network.enable", {}, sessionId);
  await ok(page, "Log.enable", {}, sessionId);
  return sessionId;
}

async function evaluate(page: Page, sessionId: string, expression: string) {
  const result = await ok(
    page,
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  );
  expect(result.exceptionDetails, JSON.stringify(result.exceptionDetails)).toBeUndefined();
  return result.result?.value;
}

async function events(page: Page, method: string): Promise<CdpEvent[]> {
  return await page.evaluate(
    (m) => (Reflect.get(window, "cdp") as M3Cdp).events.filter((e) => e.method === m),
    method,
  );
}

async function navigate(page: Page, sessionId: string, url: string) {
  const result = await ok(page, "Page.navigate", { url }, sessionId);
  expect(result.errorText, `navigate ${url}`).toBeUndefined();
}

async function pixel(page: Page, b64: string, x: number, y: number): Promise<number[]> {
  return await page.evaluate(
    async ([data, px, py]) => {
      const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      return Array.from(g.getImageData(px as number, py as number, 1, 1).data);
    },
    [b64, x, y] as [string, number, number],
  );
}

test.describe("navigation through the fetch proxy", () => {
  test.setTimeout(120_000);

  test("the fixtures origin has no CORS headers, so the host page cannot read it", async ({
    page,
  }) => {
    await page.goto(`${OPEN}/m3.html`);
    const blocked = await page.evaluate(async (url) => {
      try {
        await fetch(url);
        return "read";
      } catch (e) {
        return String(e);
      }
    }, `${FIXTURES}/echo.html`);
    expect(blocked).toContain("TypeError");
  });

  test("a cookie set on a 302 is sent to the redirect target with the engine's UA", async ({
    page,
  }) => {
    const sessionId = await openTarget(page, OPEN, `?allowPrivate=1`);
    const t0 = Date.now();
    await navigate(page, sessionId, `${FIXTURES}/cookie-redirect`);
    await expect
      .poll(() => evaluate(page, sessionId, "document.body ? document.body.textContent : ''"), {
        timeout: 30_000,
      })
      .toContain("cookie=[");
    console.log(`timing: navigate through a redirect ${Date.now() - t0}ms`);
    const text: string = await evaluate(page, sessionId, "document.body.textContent");
    expect(text).toContain("cookie=[ks_session=abc123; ks_second=two]");
    const ua = /ua=\[(.*)\]/.exec(text)?.[1] ?? "";
    const browserUa = await page.evaluate(() => navigator.userAgent);
    expect(ua).toMatch(/^Mozilla\/5\.0 .* Chrome\/\d+/);
    expect(ua).not.toContain("Headless");
    expect(ua).not.toBe(browserUa);
    const cdp = await ok(page, "Network.getCookies", { urls: [FIXTURES] }, sessionId);
    expect(cdp.cookies.map((c: { name: string }) => c.name).sort()).toEqual([
      "ks_second",
      "ks_session",
    ]);
    const redirected = (await events(page, "Network.requestWillBeSent")).filter(
      (e) => e.params?.redirectResponse?.status === 302,
    );
    expect(redirected.length).toBeGreaterThan(0);
    expect(await page.evaluate(() => (Reflect.get(window, "cdp") as M3Cdp).workerErrors)).toEqual(
      [],
    );
  });

  test("an external script, stylesheet and image load and show in Network events", async ({
    page,
  }) => {
    const sessionId = await openTarget(page, OPEN, `?allowPrivate=1`);
    await navigate(page, sessionId, `${FIXTURES}/subresources.html`);
    await expect
      .poll(() => evaluate(page, sessionId, "document.getElementById('status')?.textContent"), {
        timeout: 30_000,
      })
      .toBe("script ran");
    expect(
      await evaluate(page, sessionId, "getComputedStyle(document.getElementById('title')).color"),
    ).toBe("rgb(0, 128, 0)");
    const shot = await ok(page, "Page.captureScreenshot", { format: "png" }, sessionId);
    // The heading is 30px and the status line 20px, so the 40px image spans y 50 to 90.
    const px = await pixel(page, shot.data, 20, 70);
    expect(px.slice(0, 3)).toEqual([255, 0, 0]);
    for (const name of ["app.js", "style.css", "red.png"]) {
      const url = `${FIXTURES}/${name}`;
      const sent = (await events(page, "Network.requestWillBeSent")).find(
        (e) => e.params?.request?.url === url,
      );
      expect(sent, `requestWillBeSent for ${name}`).toBeTruthy();
      const received = (await events(page, "Network.responseReceived")).find(
        (e) => e.params?.response?.url === url,
      );
      expect(received, `responseReceived for ${name}`).toBeTruthy();
      expect(received?.params?.response.status).toBe(200);
    }
  });

  test("a page request to the host origin carries no host cookies", async ({ page }) => {
    await page.context().addCookies([{ name: "host_secret", value: "1", url: OPEN }]);
    const sessionId = await openTarget(page, OPEN, `?allowPrivate=1`);
    expect(await page.evaluate(() => fetch("/__echo-cookie").then((r) => r.text()))).toContain(
      "host_secret=1",
    );
    await navigate(page, sessionId, `${OPEN}/__echo-cookie`);
    await expect
      .poll(() => evaluate(page, sessionId, "document.body ? document.body.textContent : ''"), {
        timeout: 30_000,
      })
      .toContain("cookie=[");
    expect(await evaluate(page, sessionId, "document.body.textContent")).toBe("cookie=[(none)]");
  });

  test("the default proxy refuses a loopback navigation", async ({ page }) => {
    // The default server has no KS_PROXY_ALLOW_PRIVATE, and the engine flag is off.
    const sessionId = await openTarget(page, "", "");
    const result = await ok(page, "Page.navigate", { url: `${FIXTURES}/echo.html` }, sessionId);
    expect(result.errorText).toContain("private-network");
  });

  test("the engine's private-network check stays on without the flag", async ({ page }) => {
    // The proxy here would allow it, so the refusal is the engine's: a document with an opaque
    // origin counts as public and may not fetch a loopback address.
    const sessionId = await openTarget(page, OPEN);
    const frame = (await ok(page, "Page.getFrameTree", {}, sessionId)).frameTree.frame.id;
    await ok(page, "Page.setDocumentContent", { frameId: frame, html: "<p>x</p>" }, sessionId);
    const outcome = await evaluate(
      page,
      sessionId,
      `fetch(${JSON.stringify(`${FIXTURES}/echo.html`)}).then(() => "read", (e) => String(e))`,
    );
    expect(outcome).toContain("TypeError");
    await expect
      .poll(async () =>
        (await events(page, "Log.entryAdded")).some((e) =>
          String(e.params?.entry?.text).includes("may not reach"),
        ),
      )
      .toBe(true);
  });
});

interface Echo {
  method: string;
  contentType: string | null;
  body: string;
  length: number;
}

test.describe("request bodies through the fetch proxy", () => {
  test.setTimeout(120_000);

  // A page on the fixtures origin, so its own POSTs to /echo-body are same-origin and the only
  // thing under test is the engine's egress path with a body.
  async function pageOnFixtures(page: Page): Promise<string> {
    const sessionId = await openTarget(page, OPEN, `?allowPrivate=1`);
    await navigate(page, sessionId, `${FIXTURES}/echo.html`);
    await expect
      .poll(() => evaluate(page, sessionId, "document.body ? document.body.textContent : ''"), {
        timeout: 30_000,
      })
      .toContain("cookie=[");
    return sessionId;
  }

  test("a fetch POST with a string body keeps its body and content type", async ({ page }) => {
    const sessionId = await pageOnFixtures(page);
    const echo: Echo = await evaluate(
      page,
      sessionId,
      `fetch("/echo-body", { method: "POST", body: "hello=world" }).then((r) => r.json())`,
    );
    expect(echo.method).toBe("POST");
    expect(echo.body).toBe("hello=world");
    expect(echo.contentType).toMatch(/^text\/plain/);
    expect(await page.evaluate(() => (Reflect.get(window, "cdp") as M3Cdp).workerErrors)).toEqual(
      [],
    );
  });

  test("a FormData POST reaches the server as multipart", async ({ page }) => {
    const sessionId = await pageOnFixtures(page);
    const echo: Echo = await evaluate(
      page,
      sessionId,
      `(() => { const f = new FormData(); f.append("field", "v\u00e9"); f.append("other", "2");
        return fetch("/echo-body", { method: "POST", body: f }).then((r) => r.json()); })()`,
    );
    expect(echo.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(echo.body).toContain('name="field"');
    expect(echo.body).toContain('name="other"');
  });

  test("an XHR POST keeps its body and content type", async ({ page }) => {
    const sessionId = await pageOnFixtures(page);
    const echo: Echo = await evaluate(
      page,
      sessionId,
      `new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open("POST", "/echo-body");
        x.setRequestHeader("content-type", "application/x-www-form-urlencoded");
        x.onload = () => resolve(JSON.parse(x.responseText));
        x.onerror = () => reject(new Error("xhr failed"));
        x.send("a=1&b=2");
      })`,
    );
    expect(echo.method).toBe("POST");
    expect(echo.body).toBe("a=1&b=2");
    expect(echo.contentType).toBe("application/x-www-form-urlencoded");
  });

  test("a POST paused and continued under Fetch.enable keeps its body", async ({ page }) => {
    const sessionId = await pageOnFixtures(page);
    await ok(page, "Fetch.enable", { patterns: [{ urlPattern: "*/echo-body*" }] }, sessionId);
    await evaluate(
      page,
      sessionId,
      `window.__echo = fetch("/echo-body", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paused: true }),
      }).then((r) => r.json()); 0`,
    );
    await expect
      .poll(async () => (await events(page, "Fetch.requestPaused")).length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    const paused = (await events(page, "Fetch.requestPaused"))[0]!.params!;
    const headers = Object.entries(paused.request.headers as Record<string, string>).map(
      ([name, value]) => ({ name, value }),
    );
    headers.push({ name: "x-continued", value: "1" });
    await ok(page, "Fetch.continueRequest", { requestId: paused.requestId, headers }, sessionId);
    const echo: Echo = await evaluate(page, sessionId, "window.__echo");
    expect(echo.body).toBe('{"paused":true}');
    expect(echo.contentType).toBe("application/json");
  });
});

test.describe("the dev proxy's own gate", () => {
  // `fetch` cannot set Host, so this talks HTTP directly.
  function post(headers: Record<string, string>): Promise<number> {
    return new Promise((resolveStatus, reject) => {
      const req = httpRequest(
        `${OPEN}/__ks_proxy`,
        { method: "POST", headers: { "x-ks-url": `${FIXTURES}/echo.html`, ...headers } },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  test("a foreign Origin or Host is refused", async () => {
    expect(await post({ origin: "https://evil.example" })).toBe(403);
    expect(await post({})).toBe(403);
    expect(await post({ origin: OPEN, host: "evil.example" })).toBe(403);
    expect(await post({ origin: OPEN })).toBe(200);
  });
});
