// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// esbuild plugin: `import src from "./x.ts?worker-text"` bundles x.ts (with its dependencies)
// into one ES module and yields that module's source as a string. The loader injects such strings
// into Web Workers as blob: modules.

import { build } from "esbuild";
import { resolve } from "node:path";

export const workerTextPlugin = {
  name: "worker-text",
  /** @param {import("esbuild").PluginBuild} b @returns {void} */
  setup(b) {
    b.onResolve({ filter: /\?worker-text$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?worker-text$/, "")),
      namespace: "worker-text",
    }));
    b.onLoad({ filter: /.*/, namespace: "worker-text" }, async (args) => {
      const result = await build({
        entryPoints: [args.path],
        bundle: true,
        write: false,
        format: "esm",
        target: "es2022",
        platform: "browser",
        logLevel: "silent",
        metafile: true,
      });
      return {
        contents: result.outputFiles[0].text,
        loader: "text",
        watchFiles: Object.keys(result.metafile.inputs).map((f) => resolve(f)),
      };
    });
  },
};
