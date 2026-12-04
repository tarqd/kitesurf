// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Type-only view of src/loader for the Workers-typed engine program (tsconfig `paths`). The
// esbuild pass aliases the same specifier to the real module; src/loader is checked by the
// package's DOM-typed tsconfig.

export declare class BrowserWorkerLoader {
  load(code: unknown): unknown;
  get(name: string, getCode: () => unknown): unknown;
}
