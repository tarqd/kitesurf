// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Builds a URL on a fixed origin from a request's path and query. Never `new URL(path, origin)`:
// a path that starts with `//` is protocol-relative there and would pick another host.

/**
 * @param {string} origin The fixed origin; only its scheme, host and port are used.
 * @param {string} pathAndQuery A request path with optional `?query`, possibly starting `//`.
 * @returns {URL}
 */
export function urlOnOrigin(origin, pathAndQuery) {
  const url = new URL(origin);
  const hash = pathAndQuery.indexOf("#");
  const clean = hash === -1 ? pathAndQuery : pathAndQuery.slice(0, hash);
  const q = clean.indexOf("?");
  url.pathname = q === -1 ? clean : clean.slice(0, q);
  url.search = q === -1 ? "" : clean.slice(q);
  url.hash = "";
  if (url.origin !== new URL(origin).origin) throw new Error("path left the upstream origin");
  return url;
}
