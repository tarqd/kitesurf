// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Real sites through the dev fetch proxy, in the engine's default in-worker isolate mode. They
// need the internet, so they run only with KS_REAL_SITES=1 (an HTTPS_PROXY is honoured).

import { expect, test, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
const SHOTS = process.env.KS_REAL_SHOTS ?? "/tmp/claude-0/s/004521194881/scratchpad";
let OPEN = "";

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

test.describe.configure({ mode: "serial" });
test.skip(process.env.KS_REAL_SITES !== "1", "needs the internet; set KS_REAL_SITES=1");

test.beforeAll(async () => {
  try {
    // The default server: public targets only, so the SSRF guard is on for real sites too.
    server = spawn("node", ["scripts/serve.mjs"], {
      cwd: ROOT,
      detached: true,
      env: { ...process.env, KS_BROWSER_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    OPEN = `http://127.0.0.1:${(await serverPorts(server)).host}`;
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

// The article was renamed: /wiki/Kitesurfing redirects to "Kiteboarding".
const KITE_TITLE = /Kite(surfing|boarding)/;

function saveShot(name: string, base64: string): string {
  mkdirSync(SHOTS, { recursive: true });
  const path = resolve(SHOTS, name);
  writeFileSync(path, Buffer.from(base64, "base64"));
  return path;
}

/** Counts the distinct colours and the share of non-white pixels in a PNG. */
async function paintStats(page: Page, b64: string) {
  return await page.evaluate(async (data) => {
    const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
    const bmp = await createImageBitmap(blob);
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
    g.drawImage(bmp, 0, 0);
    const px = g.getImageData(0, 0, bmp.width, bmp.height).data;
    const colours = new Set<number>();
    let nonWhite = 0;
    for (let i = 0; i < px.length; i += 4) {
      colours.add((px[i]! << 16) | (px[i + 1]! << 8) | px[i + 2]!);
      if (px[i]! < 250 || px[i + 1]! < 250 || px[i + 2]! < 250) nonWhite++;
    }
    return { colours: colours.size, nonWhite: nonWhite / (px.length / 4) };
  }, b64);
}

async function openTarget(page: Page): Promise<string> {
  await page.goto(`${OPEN}/m3.html`);
  await expect(page.locator("#status")).toHaveText("connected");
  const { targetId } = await ok(page, "Target.createTarget", { url: "about:blank" });
  const { sessionId } = await ok(page, "Target.attachToTarget", { targetId, flatten: true });
  await ok(page, "Network.enable", {}, sessionId);
  await ok(page, "Page.enable", {}, sessionId);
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

/** Navigates and resolves with the milliseconds to the load event. */
async function navigate(page: Page, sessionId: string, url: string): Promise<number> {
  const t0 = Date.now();
  const before = (await events(page, "Page.loadEventFired")).length;
  const result = await ok(page, "Page.navigate", { url }, sessionId);
  expect(result.errorText, `navigate ${url}`).toBeUndefined();
  await expect
    .poll(async () => (await events(page, "Page.loadEventFired")).length, { timeout: 60_000 })
    .toBeGreaterThan(before);
  return Date.now() - t0;
}

async function diagnostics(page: Page): Promise<string> {
  const logs = (await events(page, "Log.entryAdded")).map((e) => e.params?.entry?.text);
  const errors = await page.evaluate(() => (Reflect.get(window, "cdp") as M3Cdp).workerErrors);
  const failed = (await events(page, "Network.loadingFailed")).map(
    (e) => `${e.params?.errorText} ${e.params?.requestId}`,
  );
  return JSON.stringify({ logs: logs.slice(-15), errors, failed: failed.slice(-15) }, null, 1);
}

test.describe("real sites through the fetch proxy", () => {
  test.setTimeout(180_000);

  test("Wikipedia: Kitesurfing renders with its stylesheet", async ({ page }) => {
    const sessionId = await openTarget(page);
    const loadMs = await navigate(page, sessionId, "https://en.wikipedia.org/wiki/Kitesurfing");
    const requests = (await events(page, "Network.requestWillBeSent")).length;
    console.log(`timing: wikipedia load event ${loadMs}ms, ${requests} requests`);
    const info = await evaluate(
      page,
      sessionId,
      `({
        title: document.title,
        heading: document.getElementById("firstHeading")?.textContent,
        links: document.querySelectorAll("a").length,
        bodyFont: getComputedStyle(document.body).fontFamily,
        sheets: document.styleSheets.length,
      })`,
    );
    console.log(`wikipedia: ${JSON.stringify(info)}`);
    expect(info.title, await diagnostics(page)).toMatch(KITE_TITLE);
    expect(info.heading).toMatch(KITE_TITLE);
    expect(info.links).toBeGreaterThan(200);
    // The UA default is a serif (Times); the Vector skin sets a sans-serif stack.
    expect(info.bodyFont).not.toMatch(/^"?Times/i);
    expect(info.bodyFont.length).toBeGreaterThan(0);
    const shot = await ok(page, "Page.captureScreenshot", { format: "png" }, sessionId);
    const path = saveShot("real-wikipedia.png", shot.data);
    const stats = await paintStats(page, shot.data);
    console.log(`wikipedia screenshot ${path}: ${JSON.stringify(stats)}`);
    expect(stats.colours).toBeGreaterThan(20);
    expect(stats.nonWhite).toBeGreaterThan(0.02);
  });

  test("TodoMVC React: add, toggle and count todos", async ({ page }) => {
    const sessionId = await openTarget(page);
    const loadMs = await navigate(page, sessionId, "https://todomvc.com/examples/react/dist/");
    console.log(`timing: todomvc load event ${loadMs}ms`);
    const selector = ".new-todo";
    await expect
      .poll(() => evaluate(page, sessionId, `!!document.querySelector("${selector}")`), {
        timeout: 30_000,
        message: await diagnostics(page),
      })
      .toBe(true);
    const addTodo = async (text: string) => {
      await evaluate(page, sessionId, `document.querySelector("${selector}").focus()`);
      await ok(page, "Input.insertText", { text }, sessionId);
      for (const type of ["keyDown", "keyUp"]) {
        const key = { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
        await ok(
          page,
          "Input.dispatchKeyEvent",
          type === "keyDown" ? { ...key, text: "\r" } : key,
          sessionId,
        );
      }
    };
    await addTodo("buy kite");
    await addTodo("fly kite");
    const count = (css: string) =>
      evaluate(page, sessionId, `document.querySelectorAll("${css}").length`);
    await expect.poll(() => count(".todo-list li"), { timeout: 15_000 }).toBe(2);
    await evaluate(page, sessionId, `document.querySelector(".todo-list li .toggle").click()`);
    await expect.poll(() => count(".todo-list li.completed"), { timeout: 15_000 }).toBe(1);
    const counter = await evaluate(
      page,
      sessionId,
      `document.querySelector(".todo-count").textContent`,
    );
    expect(counter).toMatch(/1\s+item\s+left/);
    const labels = await evaluate(
      page,
      sessionId,
      `[...document.querySelectorAll(".todo-list li label")].map((l) => l.textContent)`,
    );
    expect(labels).toEqual(["buy kite", "fly kite"]);
    const shot = await ok(page, "Page.captureScreenshot", { format: "png" }, sessionId);
    console.log(`todomvc screenshot ${saveShot("real-todomvc.png", shot.data)}`);
    expect((await paintStats(page, shot.data)).colours).toBeGreaterThan(5);
  });

  // Page-realm network: the page's own fetch and XHR go through the loader's outbound and the
  // engine's egress, then the proxy.
  test("Wikipedia: page JS fetch and XHR reach its REST API", async ({ page }) => {
    const sessionId = await openTarget(page);
    await navigate(page, sessionId, "https://en.wikipedia.org/wiki/Special:BlankPage");
    const api = "/api/rest_v1/page/summary/Kitesurfing";
    const viaFetch = await evaluate(
      page,
      sessionId,
      `fetch(${JSON.stringify(api)}).then((r) => r.json()).then((j) => j.title, (e) => String(e))`,
    );
    expect(viaFetch, await diagnostics(page)).toMatch(KITE_TITLE);
    const viaXhr = await evaluate(
      page,
      sessionId,
      `new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open("GET", ${JSON.stringify(api)});
        x.onload = () => resolve(JSON.parse(x.responseText).title);
        x.onerror = () => resolve("xhr failed");
        x.send();
      })`,
    );
    expect(viaXhr).toMatch(KITE_TITLE);
  });
});
