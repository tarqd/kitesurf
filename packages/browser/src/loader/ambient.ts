// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// `import x from "./y.ts?worker-text"` yields y.ts bundled to one ES module string
// (scripts/build.mjs, the worker-text plugin).
declare module "*?worker-text" {
  const source: string;
  export default source;
}
