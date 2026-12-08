// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The e2e runner's upstream mode must keep every request on the fixed upstream origin.

import { expect, test } from "@playwright/test";
import { request } from "node:http";

const urlModule = new URL("../scripts/upstream-url.mjs", import.meta.url).href;
const serverModule = new URL("../e2e-bridge/fixtures-server.mjs", import.meta.url).href;

test.describe("upstream URL building", () => {
  test("a protocol-relative path stays on the upstream origin", async () => {
    const { urlOnOrigin } = (await import(urlModule)) as {
      urlOnOrigin(origin: string, path: string): URL;
    };
    for (const path of ["//169.254.169.254/x?a=1", "///evil.example/x", "/\\evil.example/x"]) {
      const url = urlOnOrigin("http://127.0.0.1:9", path);
      expect(url.origin).toBe("http://127.0.0.1:9");
    }
    expect(urlOnOrigin("http://127.0.0.1:9", "//169.254.169.254/x?a=1").href).toBe(
      "http://127.0.0.1:9//169.254.169.254/x?a=1",
    );
    expect(urlOnOrigin("http://127.0.0.1:9", "/a/b?c=d#frag").href).toBe(
      "http://127.0.0.1:9/a/b?c=d",
    );
  });

  test("the fixtures server rebuilds the page URL without changing host", async () => {
    const { startFixturesServer } = (await import(serverModule)) as {
      startFixturesServer(app: (r: Request) => Promise<Response>): Promise<{
        origin: string;
        close(): Promise<void>;
      }>;
    };
    const server = await startFixturesServer(async (req) => new Response(req.url));
    try {
      const { port } = new URL(server.origin);
      const body = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: Number(port),
            path: "//169.254.169.254/x?q=1",
            headers: { "x-ks-original-origin": "https://ks.invalid" },
          },
          (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve(text));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(body).toBe("https://ks.invalid//169.254.169.254/x?q=1");
    } finally {
      await server.close();
    }
  });
});
