// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Proves the harness serves bundled entries and the page is cross-origin isolated.

export {};
const statusEl = document.getElementById("status");
if (statusEl) statusEl.textContent = `ready isolated=${String(globalThis.crossOriginIsolated)}`;
