// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { defineConfig } from "@playwright/test";

const port = Number(process.env.KS_BROWSER_PORT || 4173);

export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  fullyParallel: true,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "off",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer: {
    command: "node scripts/serve.mjs",
    url: `http://127.0.0.1:${port}/__health`,
    env: { KS_BROWSER_PORT: String(port) },
    reuseExistingServer: false,
  },
});
