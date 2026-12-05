// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The worker-script bundle is stubbed by the esbuild plugin when packages/worker-script/dist is
// not built.
declare module "@kitesurf/worker-script" {
  export const WORKER_SCRIPT_SOURCE: string;
}
