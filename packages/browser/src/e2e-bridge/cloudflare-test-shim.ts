// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Stands in for `cloudflare:test` when the engine e2e files run in Node against the in-browser
// engine. `env.ENGINE.fetch` upgrades to a WebSocket on the Node bridge; the engine's other
// bindings (fixtures, OTLP capture) do not exist here, so a test that needs them fails.

interface BridgeSocket {
  accept(): void;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: never) => void): void;
}

const base = process.env.KS_E2E_BRIDGE_URL;

function connect(path: string): BridgeSocket {
  if (!base) throw new Error("KS_E2E_BRIDGE_URL is not set; run scripts/e2e-in-browser.mjs");
  const socket = new WebSocket(base + path);
  const queued: string[] = [];
  socket.addEventListener("open", () => {
    for (const m of queued.splice(0)) socket.send(m);
  });
  return {
    accept() {},
    send(data) {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
      else queued.push(data);
    },
    close() {
      socket.close();
    },
    addEventListener(type, listener) {
      socket.addEventListener(type, listener as EventListener);
    },
  };
}

function binding(name: string): { fetch(input: string, init?: RequestInit): Promise<Response> } {
  return {
    async fetch(input, init) {
      const headers = new Headers(init?.headers);
      if (name === "ENGINE" && headers.get("upgrade") === "websocket") {
        const url = new URL(input);
        const response = new Response(null, { status: 200 });
        Object.defineProperty(response, "webSocket", {
          value: connect(url.pathname + url.search),
        });
        return response;
      }
      return new Response(`${name} is not available in the browser e2e bridge`, { status: 501 });
    },
  };
}

export const env = new Proxy({} as Record<string, ReturnType<typeof binding>>, {
  get: (_, name) => (typeof name === "string" ? binding(name) : undefined),
});
