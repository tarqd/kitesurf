// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The dev proxy's Node transport, which validates the address it connects to.

import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

// The Node proxy's transport checks the address it connects to, not just the name it was given.
test.describe("guarded upstream fetch", () => {
  type GuardedFetch = (input: string, init?: RequestInit) => Promise<Response>;
  const load = async (): Promise<{
    createGuardedFetch(options?: { allowPrivate?: boolean }): GuardedFetch;
  }> => await import(new URL("../scripts/guarded-fetch.mjs", import.meta.url).href);

  test("a name that resolves to loopback is refused at connect time", async () => {
    const { createGuardedFetch } = await load();
    await expect(createGuardedFetch()("http://localhost:9/")).rejects.toThrow(/private-network/);
  });

  test("gzip is undone and the encoding headers dropped", async () => {
    const upstream = createServer((req, res) => {
      const body = gzipSync("hello from upstream");
      res.writeHead(200, {
        "content-encoding": "gzip",
        "content-length": String(body.length),
        "set-cookie": ["a=1", "b=2"],
      });
      res.end(body);
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    try {
      const { createGuardedFetch } = await load();
      const { port } = upstream.address() as AddressInfo;
      const response = await createGuardedFetch({ allowPrivate: true })(
        `http://127.0.0.1:${port}/`,
      );
      expect(await response.text()).toBe("hello from upstream");
      expect(response.headers.has("content-encoding")).toBe(false);
      expect(response.headers.has("content-length")).toBe(false);
      expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    } finally {
      upstream.close();
    }
  });
});
