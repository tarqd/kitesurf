// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Runs the engine's hermetic e2e files in Node with `cloudflare:test` replaced by the shim that
// connects to the in-browser engine. KS_E2E_FILES (JSON array, engine-relative) selects files.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE = resolve(HERE, "../../engine");

export default {
  root: ENGINE,
  resolve: {
    alias: { "cloudflare:test": resolve(HERE, "../src/e2e-bridge/cloudflare-test-shim.ts") },
  },
  test: {
    environment: "node",
    include: JSON.parse(process.env.KS_E2E_FILES ?? "[]"),
    fileParallelism: false,
    testTimeout: Number(process.env.KS_E2E_TEST_TIMEOUT ?? 60_000),
    hookTimeout: 60_000,
  },
};
