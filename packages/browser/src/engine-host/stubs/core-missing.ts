// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Stand-in for the `kitesurf-core` wasm-bindgen package when packages/core/pkg is not built.
// Importing it succeeds; any use throws, so the probe cannot render or parse a page.

const missing = function (): never {
  throw new Error("kitesurf-core wasm is not available in this bundle");
};

export const initSync = missing;
export const ks_parse_stylesheet_structured = missing;
export const ks_render_html_to_image = missing;
export const stripFontForShaping = missing;
export const __setBridgeFetchResource = missing;
export class DomHandle {
  constructor() {
    missing();
  }
}
export class DocScanner {
  constructor() {
    missing();
  }
}
export type KsNodeInfo = never;
