// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Bundles the engine's fixtures Worker (a Hono app) for Node, so the bridge can answer the
// engine's /__fixtures/* requests the way the workerd loopback does in the Workers e2e suite.

import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(HERE, "../../engine/test/fixtures-worker/src/index.ts");
const TEXT = /\.(html|css|svg|js|mjs|txt|json)$/;
const DATA = /\.(woff2|png|wasm|bin)$/;

/** Loads the assets as the fixtures wrangler.jsonc does: text or bytes, only under assets/. */
const assetRules = {
  name: "fixture-assets",
  setup(b) {
    b.onLoad({ filter: /[\\/]fixtures-worker[\\/]assets[\\/]/ }, async (args) => {
      const bytes = await readFile(args.path);
      if (TEXT.test(args.path)) return { contents: bytes.toString("utf8"), loader: "text" };
      // A Data module is an ArrayBuffer; esbuild's binary loader yields a Uint8Array.
      if (DATA.test(args.path)) {
        const base64 = JSON.stringify(bytes.toString("base64"));
        const copy = `Uint8Array.from(Buffer.from(${base64}, "base64")).buffer`;
        return { contents: `export default ${copy};`, loader: "js" };
      }
      return undefined;
    });
  },
};

/**
 * @param {string} outDir
 * @returns {Promise<(request: Request) => Promise<Response>>} the fixtures app
 */
export async function loadFixturesApp(outDir) {
  const outfile = join(outDir, "fixtures-app.mjs");
  await build({
    entryPoints: [ENTRY],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    plugins: [assetRules],
    // The fixtures' own png.ts relies on Uint8Array.fromBase64, which Node 22 lacks.
    banner: {
      js: "Uint8Array.fromBase64 ??= (s) => Uint8Array.from(Buffer.from(s, 'base64'));",
    },
    logLevel: "error",
  });
  const mod = await import(pathToFileURL(outfile).href);
  return (request) => mod.default.fetch(request);
}
