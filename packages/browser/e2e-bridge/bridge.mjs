// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Node side of the e2e bridge. Chromium loads harness/e2e-bridge.html; each CDP WebSocket a test
// opens on the bridge port becomes one engine Web Worker in that page, and frames are relayed
// both ways through page.evaluate and page.exposeFunction.

import { chromium } from "@playwright/test";
import { createWsServer } from "./ws-server.mjs";

// The shim (src/e2e-bridge/cloudflare-test-shim.ts) carries the upgrade headers in a query
// parameter; what remains is the path and query the engine would have seen.
function sessionRequest(requestUrl) {
  const url = new URL(requestUrl, "http://bridge.invalid");
  const encoded = url.searchParams.get("__ks_upgrade_headers");
  url.searchParams.delete("__ks_upgrade_headers");
  const sessionHeaders = encoded ? JSON.parse(Buffer.from(encoded, "base64url").toString()) : {};
  return { sessionPath: url.pathname + url.search, sessionHeaders };
}

/**
 * @typedef {{ connections: number, pageErrors: string[] }} BridgeStats
 * @typedef {{ url: string, stats: BridgeStats, close(): Promise<void> }} Bridge
 * The engine's egress is the harness origin's fetch proxy (scripts/serve.mjs).
 * @param {{ harnessUrl: string, port: number }} o
 * @returns {Promise<Bridge>}
 */
export async function startBridge({ harnessUrl, port }) {
  const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  const context = await browser.newContext();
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
  const server = createWsServer((socket, requestUrl) => {
    const id = nextId++;
    stats.connections++;
    sockets.set(id, socket);
    const session = sessionRequest(requestUrl);
    let chain = page
      .evaluate(([i, s]) => window.ksE2e.open(i, s), [id, session])
      .catch(() => socket.close());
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
