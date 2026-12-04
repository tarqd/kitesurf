// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Node side of the e2e bridge. Chromium loads harness/e2e-bridge.html; each CDP WebSocket a test
// opens on the bridge port becomes one engine Web Worker in that page, and frames are relayed
// both ways through page.evaluate and page.exposeFunction.

import { chromium } from "@playwright/test";
import { createWsServer } from "./ws-server.mjs";

// The engine worker fetches fixtures cross-origin from the page, so the browser applies CORS.
// Answer with permissive CORS unless the fixture sets its own, as the workerd loopback has none.
async function fulfillFixture(route, app) {
  const request = route.request();
  if (request.method() === "OPTIONS") {
    return route.fulfill({
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "*",
        "access-control-allow-headers": "*",
      },
    });
  }
  const body = request.postDataBuffer();
  const response = await app(
    new Request(request.url(), {
      method: request.method(),
      headers: request.headers(),
      ...(body ? { body } : {}),
    }),
  );
  const headers = Object.fromEntries(response.headers);
  headers["access-control-allow-origin"] ??= "*";
  headers["access-control-expose-headers"] ??= "*";
  return route.fulfill({
    status: response.status,
    headers,
    body: Buffer.from(await response.arrayBuffer()),
  });
}

/**
 * @typedef {{ connections: number, pageErrors: string[] }} BridgeStats
 * @typedef {{ url: string, stats: BridgeStats, close(): Promise<void> }} Bridge
 * `fixtures`, when given, answers the page's /__fixtures/ requests.
 * @param {{ harnessUrl: string, port: number, fixtures?: (r: Request) => Promise<Response> }} o
 * @returns {Promise<Bridge>}
 */
export async function startBridge({ harnessUrl, port, fixtures }) {
  const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  const context = await browser.newContext();
  if (fixtures) {
    await context.route(/\/__fixtures\//, (route) =>
      fulfillFixture(route, fixtures).catch((e) => route.abort().catch(() => console.error(e))),
    );
  }
  const page = await context.newPage();
  const stats = { connections: 0, pageErrors: [] };
  const sockets = new Map();
  page.on("pageerror", (e) => stats.pageErrors.push(String(e)));
  await page.exposeFunction("__ksE2eFrame", (id, data) => sockets.get(id)?.send(data));
  await page.exposeFunction("__ksE2eClosed", (id) => {
    const socket = sockets.get(id);
    sockets.delete(id);
    socket?.close();
  });
  await page.goto(`${harnessUrl}/e2e-bridge.html`);
  await page.waitForFunction(() => document.getElementById("status")?.textContent === "ready");

  let nextId = 1;
  const server = createWsServer((socket) => {
    const id = nextId++;
    stats.connections++;
    sockets.set(id, socket);
    let chain = page.evaluate((i) => window.ksE2e.open(i), id).catch(() => socket.close());
    // Evaluate calls reach the page in order, but the engine opens asynchronously: queue frames.
    socket.onmessage = (data) => {
      chain = chain.then(() => page.evaluate(([i, d]) => window.ksE2e.send(i, d), [id, data]));
    };
    socket.onclose = () => {
      if (!sockets.delete(id)) return;
      chain = chain
        .then(() => page.evaluate((i) => window.ksE2e.close(i), id))
        .catch(() => undefined);
    };
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${port}`,
    stats,
    async close() {
      server.close();
      server.closeAllConnections?.();
      await browser.close();
    },
  };
}
