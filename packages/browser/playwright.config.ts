// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { defineConfig } from "@playwright/test";

const port = Number(process.env.KS_BROWSER_PORT || 4173);
// The boa project's server (KS_ISOLATE_EVAL=0) takes the three ports after the default one's.
const boaPort = port + 10;

// Tests learn their server from project metadata: the port the harness listens on (it also uses
// port+1 and port+2) and whether the isolate host CSP grants 'unsafe-eval'.
export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  fullyParallel: true,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "off",
  },
  projects: [
    { name: "chromium", use: { browserName: "chromium" }, metadata: { port, eval: true } },
    {
      // The eval-dependent M4 tests again, with eval on boa. Storage, lifecycle and SRI tests do
      // not depend on the mode, so the default project's run covers them.
      name: "chromium-boa",
      testMatch: "m4-isolation.spec.ts",
      grepInvert: /storage and origin|subresource integrity|isolate host's lifecycle/,
      use: { browserName: "chromium", baseURL: `http://127.0.0.1:${boaPort}` },
      metadata: { port: boaPort, eval: false },
    },
  ],
  webServer: [
    {
      command: "node scripts/serve.mjs",
      url: `http://127.0.0.1:${port}/__health`,
      env: { KS_BROWSER_PORT: String(port) },
      reuseExistingServer: false,
    },
    // Always started, even for unrelated specs (Playwright starts every webServer): needs ports
    // boaPort to boaPort+2 free.
    {
      command: "node scripts/serve.mjs",
      url: `http://127.0.0.1:${boaPort}/__health`,
      env: { KS_BROWSER_PORT: String(boaPort), KS_ISOLATE_EVAL: "0" },
      reuseExistingServer: false,
    },
  ],
});
