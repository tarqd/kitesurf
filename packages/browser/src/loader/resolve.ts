// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Module-name resolution shared by the loader (parent) and the shim (worker, for import()).
// Worker Loader module names are paths in the map; a relative specifier resolves against the
// importing module's name. Names that look like URLs (the engine keys page modules by URL)
// resolve with URL semantics so "https://a/b/c.js" + "./d.js" is "https://a/b/d.js".

const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Strips the leading "./" and "/" from path-style names so "./a.js" and "a.js" are one name. */
export const canonicalName = function (name: string): string {
  if (URL_LIKE.test(name)) return name;
  return normalizePath(name);
};

const normalizePath = function (path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
};

const isRelative = function (spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || spec === "." || spec === "..";
};

/**
 * Resolves `spec` imported from module `importer` to a name present in `has`, or null.
 * An exact module name wins over relative resolution (bare names and URL names).
 */
export const resolveModuleName = function (
  importer: string,
  spec: string,
  has: (name: string) => boolean,
): string | null {
  if (!isRelative(spec)) {
    if (has(spec)) return spec;
    const canon = canonicalName(spec);
    if (has(canon)) return canon;
  }
  let candidate: string;
  if (URL_LIKE.test(spec)) {
    candidate = spec;
  } else if (URL_LIKE.test(importer)) {
    try {
      candidate = new URL(spec, importer).href;
    } catch {
      return null;
    }
  } else {
    const slash = importer.lastIndexOf("/");
    const dir = slash < 0 ? "" : importer.slice(0, slash + 1);
    candidate = normalizePath(spec.startsWith("/") ? spec : dir + spec);
  }
  return has(candidate) ? candidate : null;
};
