// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Turns a Worker Loader module map into blob: URL ES modules a browser Worker can import.
// Every static specifier is rewritten to the blob URL of its target, and every import() is
// routed through the shim's runtime resolver, because blob modules have no usable base URL.
// CJS bodies run as classic scripts (importScripts) so they stay sloppy, as in workerd.

import { init as initLexer, parse } from "es-module-lexer";
import { canonicalName, resolveModuleName } from "./resolve.ts";
import type { BrowserWorkerCode, ModuleSource } from "./protocol.ts";

type Entry =
  | { kind: "esm"; source: string; hash: string | null }
  | { kind: "cjs"; source: string; hash: string | null }
  | { kind: "text"; text: string; hash: string | null }
  | { kind: "json"; literal: string; hash: string | null }
  | { kind: "data"; bytes: ArrayBuffer }
  | { kind: "wasm"; module: WebAssembly.Module | Promise<WebAssembly.Module> };

export interface PreparedModules {
  /** Blob URL of the main module. */
  mainUrl: string;
  /** Canonical module name to blob URL (what runtime import() resolves against). */
  modules: Record<string, string>;
  /** CJS module name to the blob URL of its classic factory script. */
  classic: Record<string, string>;
  wasm: Record<string, WebAssembly.Module>;
  /** Private copies, meant to be transferred to the worker. */
  data: Record<string, ArrayBuffer>;
  /** Releases every blob URL this load holds (shared ones live on while others hold them). */
  revoke(): void;
}

// ---- Blob URL cache -----------------------------------------------------------------------
// page-script, dom-shim and the glue are about 1.5 MB and identical across navigations, so a
// module's blob is keyed by its content hash plus the URLs of its resolved dependencies. Blobs
// are reference counted; a blob nobody holds lingers (up to a budget) so the next load hits it.

interface BlobEntry {
  key: string | null;
  url: string;
  bytes: number;
  refs: number;
}

const blobs = new Map<string, BlobEntry>();
const idle = new Set<BlobEntry>();
let idleBytes = 0;
let idleBudget = 32 * 1024 * 1024;
const counters = { created: 0, revoked: 0 };

/** Test hook: blob counters and the number of live and idle (unreferenced) cached blobs. */
export const blobCacheStats = function (): {
  created: number;
  revoked: number;
  live: number;
  idle: number;
} {
  return { ...counters, live: blobs.size, idle: idle.size };
};

/** Test hook: sets how many bytes of unreferenced blobs may linger, and evicts down to it. */
export const setBlobCacheBudget = function (bytes: number): void {
  idleBudget = bytes;
  evictIdle();
};

const revokeEntry = function (entry: BlobEntry): void {
  URL.revokeObjectURL(entry.url);
  counters.revoked++;
  if (entry.key !== null) blobs.delete(entry.key);
};

const evictIdle = function (): void {
  for (const entry of idle) {
    if (idleBytes <= idleBudget) break;
    idle.delete(entry);
    idleBytes -= entry.bytes;
    revokeEntry(entry);
  }
};

const acquireBlob = function (key: string | null, make: () => string): BlobEntry {
  const hit = key === null ? undefined : blobs.get(key);
  if (hit) {
    if (hit.refs === 0) {
      idle.delete(hit);
      idleBytes -= hit.bytes;
    }
    hit.refs++;
    return hit;
  }
  const text = make();
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  counters.created++;
  const entry: BlobEntry = { key, url, bytes: text.length, refs: 1 };
  if (key !== null) blobs.set(key, entry);
  return entry;
};

const releaseBlob = function (entry: BlobEntry): void {
  if (--entry.refs > 0) return;
  if (entry.key === null) {
    revokeEntry(entry);
    return;
  }
  idle.add(entry);
  idleBytes += entry.bytes;
  evictIdle();
};

const hexOf = function (bytes: ArrayBuffer): string {
  let out = "";
  for (const b of new Uint8Array(bytes)) out += b.toString(16).padStart(2, "0");
  return out;
};

/** SHA-256 hex of `text`, or null where crypto.subtle is unavailable (then nothing is cached). */
export const hashText = async function (text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  return hexOf(await subtle.digest("SHA-256", new TextEncoder().encode(text)));
};

// ---- Source analysis (lexing) cache -------------------------------------------------------

interface ImportInfo {
  n: string | undefined;
  s: number;
  e: number;
  ss: number;
  se: number;
  d: number;
  a: number;
}
interface Analysis {
  imports: ImportInfo[];
  /** Static import with no specifier value, for a clear error at build time. */
  badStatic: number | null;
  /** CJS only: distinct literal require() specifiers. */
  requires: string[];
}

const analyses = new Map<string, Analysis>();

const CJS_HEAD = "(function(exports,require,module,__filename,__dirname){";
const CJS_TAIL = "\n})";

// The lexer decodes a specifier with (0, eval), which a CSP without 'unsafe-eval' blocks, and
// then reports none. Decodes the literal without eval: a plain one, or one with only JSON escapes.
const decodeLiteral = function (raw: string, quoted: boolean): string | undefined {
  const inner = quoted ? /^(["'])((?:(?!\1)[^\\\n]|\\.)*)\1$/.exec(raw)?.[2] : raw;
  if (inner === undefined) return undefined;
  if (!inner.includes("\\")) return inner;
  try {
    return JSON.parse(`"${inner}"`) as string;
  } catch {
    return undefined;
  }
};

const lexImports = function (name: string, text: string, shift: number): ImportInfo[] {
  const [imports] = parse(text, name);
  const out: ImportInfo[] = [];
  for (const imp of imports) {
    if (imp.d === -2) continue; // import.meta
    out.push({
      n: imp.n ?? decodeLiteral(text.slice(imp.s, imp.e), imp.d !== -1),
      s: imp.s - shift,
      e: imp.e - shift,
      ss: imp.ss - shift,
      se: imp.se - shift,
      d: imp.d === -1 ? -1 : imp.d - shift,
      a: imp.a < 0 ? -1 : imp.a - shift,
    });
  }
  return out;
};

const analyze = function (name: string, entry: Entry & { kind: "esm" | "cjs" }): Analysis {
  const key = entry.hash === null ? null : `${entry.kind}|${entry.hash}`;
  const cached = key === null ? undefined : analyses.get(key);
  if (cached) return cached;
  let analysis: Analysis;
  if (entry.kind === "esm") {
    const imports = lexImports(name, entry.source, 0);
    const bad = imports.find((imp) => imp.d === -1 && imp.n === undefined);
    analysis = { imports, badStatic: bad ? bad.ss : null, requires: [] };
  } else {
    let imports: ImportInfo[] = [];
    try {
      // Only import() is rewritten in a CJS body; static imports are not CJS syntax.
      imports = lexImports(name, CJS_HEAD + entry.source + CJS_TAIL, CJS_HEAD.length).filter(
        (imp) => imp.d !== -1,
      );
    } catch {
      // Unlexable source: keep it verbatim; import() inside it then resolves natively.
    }
    analysis = { imports, badStatic: null, requires: scanRequires(entry.source) };
  }
  if (key !== null) {
    if (analyses.size >= 256) analyses.delete(analyses.keys().next().value!);
    analyses.set(key, analysis);
  }
  return analysis;
};

// ---- require() scan -----------------------------------------------------------------------

const REQUIRE_BEFORE = /(?:^|[^\w$.])require\s*\(\s*$/;
const CLOSE_AFTER = /^\s*\)/;

const skipString = function (src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === quote) return i + 1;
    else if (c === "\n") return i; // unterminated; stop at the line end
    else i++;
  }
  return src.length;
};

const skipTemplate = function (src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === "`") return i + 1;
    else if (c === "$" && src[i + 1] === "{") i = skipBraces(src, i + 1);
    else i++;
  }
  return src.length;
};

const skipBraces = function (src: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
    else if (c === '"' || c === "'") {
      i = skipString(src, i, c);
      continue;
    } else if (c === "`") {
      i = skipTemplate(src, i);
      continue;
    }
    i++;
  }
  return src.length;
};

const skipRegex = function (src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === "\n") return i;
    else if (c === "[") ((inClass = true), i++);
    else if (c === "]") ((inClass = false), i++);
    else if (c === "/" && !inClass) return i + 1;
    else i++;
  }
  return src.length;
};

/** Distinct literal `require("x")` specifiers, ignoring comments and other string literals. */
const scanRequires = function (src: string): string[] {
  const found = new Set<string>();
  let prev = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "/") {
      const next = src[i + 1];
      if (next === "/") {
        const end = src.indexOf("\n", i);
        i = end < 0 ? src.length : end;
        continue;
      }
      if (next === "*") {
        const end = src.indexOf("*/", i + 2);
        i = end < 0 ? src.length : end + 2;
        continue;
      }
      // A "/" after an operand is division; elsewhere it opens a regex literal.
      if (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev)) {
        i = skipRegex(src, i);
        prev = ")";
        continue;
      }
    } else if (c === '"' || c === "'") {
      const end = skipString(src, i, c);
      if (
        REQUIRE_BEFORE.test(src.slice(Math.max(0, i - 64), i)) &&
        CLOSE_AFTER.test(src.slice(end, end + 16))
      ) {
        const spec = src.slice(i + 1, end - 1);
        if (!spec.includes("\\") && !spec.includes("\n")) found.add(spec);
      }
      prev = '"';
      i = end;
      continue;
    } else if (c === "`") {
      i = skipTemplate(src, i);
      prev = '"';
      continue;
    }
    if (c > " ") prev = c;
    i++;
  }
  return [...found];
};

// ---- Module classification ----------------------------------------------------------------

const wasmCache = new WeakMap<object, Promise<WebAssembly.Module>>();

const toArrayBuffer = function (view: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (view instanceof ArrayBuffer) return view;
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
};

/** One copy the caller can't observe, so the worker can take it by transfer. */
const privateCopy = function (view: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  return view instanceof ArrayBuffer ? view.slice(0) : toArrayBuffer(view);
};

const compileWasm = function (bytes: ArrayBuffer | ArrayBufferView): Promise<WebAssembly.Module> {
  const whole = bytes instanceof ArrayBuffer || bytes.byteLength === bytes.buffer.byteLength;
  const key = bytes instanceof ArrayBuffer ? bytes : bytes.buffer;
  const cached = whole ? wasmCache.get(key) : undefined;
  if (cached) return cached;
  const compiled = WebAssembly.compile(toArrayBuffer(bytes) as BufferSource);
  if (whole) wasmCache.set(key, compiled);
  return compiled;
};

const classify = function (name: string, source: ModuleSource): Entry {
  if (typeof source === "string") return { kind: "esm", source, hash: null };
  if ("js" in source) return { kind: "esm", source: source.js, hash: null };
  if ("cjs" in source) return { kind: "cjs", source: source.cjs, hash: null };
  if ("text" in source) return { kind: "text", text: source.text, hash: null };
  if ("json" in source) {
    // JSON.stringify yields undefined for undefined, functions and symbols.
    const literal = JSON.stringify(source.json) as string | undefined;
    if (literal === undefined) throw new TypeError(`{json} module "${name}" is not serializable`);
    return { kind: "json", literal, hash: null };
  }
  if ("data" in source) return { kind: "data", bytes: privateCopy(source.data) };
  if ("wasm" in source) {
    const wasm = source.wasm;
    if (wasm instanceof WebAssembly.Module) return { kind: "wasm", module: wasm };
    return { kind: "wasm", module: compileWasm(wasm) };
  }
  throw new TypeError(
    `Unsupported module type for "${name}" (only js, cjs, text, data, json, wasm)`,
  );
};

const payloadOf = function (entry: Entry): string | null {
  switch (entry.kind) {
    case "esm":
    case "cjs":
      return entry.source;
    case "text":
      return entry.text;
    case "json":
      return entry.literal;
    default:
      return null;
  }
};

type Edit = { start: number; end: number; text: string };

const applyEdits = function (source: string, edits: Edit[]): string {
  edits.sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const edit of edits) {
    out += source.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + source.slice(at);
};

export const prepareModules = async function (
  code: BrowserWorkerCode,
  shimUrl: string,
  // A caller that has already hashed a text (the isolate host's intern table) supplies it.
  hashOf: (text: string) => Promise<string | null> = hashText,
): Promise<PreparedModules> {
  await initLexer;
  const entries = new Map<string, Entry>();
  const rawNames = new Map<string, string>();
  for (const [rawName, source] of Object.entries(code.modules)) {
    const name = canonicalName(rawName);
    const previous = rawNames.get(name);
    if (previous !== undefined) {
      throw new Error(
        `Module names "${previous}" and "${rawName}" are the same module ("${name}") in the browser loader`,
      );
    }
    rawNames.set(name, rawName);
    entries.set(name, classify(rawName, source));
  }
  const mainName = canonicalName(code.mainModule);
  if (!entries.has(mainName)) throw new Error(`mainModule "${code.mainModule}" is not in modules`);

  const wasm: Record<string, WebAssembly.Module> = {};
  const data: Record<string, ArrayBuffer> = {};
  const pending: Promise<void>[] = [];
  for (const [name, entry] of entries) {
    if (entry.kind === "wasm") {
      pending.push(Promise.resolve(entry.module).then((m) => void (wasm[name] = m)));
    } else if (entry.kind === "data") {
      data[name] = entry.bytes;
    } else {
      pending.push(hashOf(payloadOf(entry)!).then((h) => void (entry.hash = h)));
    }
  }
  await Promise.all(pending);

  const has = (name: string): boolean => entries.has(name);
  const urls = new Map<string, string>();
  const classicUrls = new Map<string, string>();
  const held: BlobEntry[] = [];
  const visiting: string[] = [];
  const shimLiteral = JSON.stringify(shimUrl);

  const hold = function (key: string | null, make: () => string): string {
    const entry = acquireBlob(key, make);
    held.push(entry);
    return entry.url;
  };

  const urlForSpecifier = function (importer: string, spec: string): string {
    if (spec === "cloudflare:workers") return shimUrl;
    if (/^(cloudflare|node):/.test(spec)) {
      throw new Error(
        `Module "${spec}" imported from "${importer}" is not available in the browser loader`,
      );
    }
    const resolved = resolveModuleName(importer, spec, has);
    if (resolved === null)
      throw new Error(`Module not found: "${spec}" imported from "${importer}"`);
    return urlFor(resolved);
  };

  const buildEsm = function (name: string, entry: Entry & { kind: "esm" }): string {
    const analysis = analyze(name, entry);
    if (analysis.badStatic !== null) {
      throw new Error(
        `Cannot rewrite the static import at offset ${analysis.badStatic} of "${name}": ` +
          `the lexer produced no specifier value`,
      );
    }
    // Resolving also acquires every dependency blob, which the cache key needs.
    const depUrls = analysis.imports.map((imp) =>
      imp.d === -1 ? urlForSpecifier(name, imp.n!) : "",
    );
    const key = entry.hash === null ? null : `esm|${name}|${entry.hash}|${depUrls.join(",")}`;
    return hold(key, () => {
      const edits: Edit[] = [];
      let usesDynamic = false;
      analysis.imports.forEach((imp, index) => {
        if (imp.d === -1) {
          edits.push({ start: imp.s, end: imp.e, text: depUrls[index]! });
          // Every target is rewritten to plain JS, so `with {type:"json"}` must go.
          if (imp.a >= 0) edits.push({ start: imp.e + 1, end: imp.se, text: "" });
        } else {
          usesDynamic = true;
          edits.push({ start: imp.ss, end: imp.d, text: `__ksDI(${JSON.stringify(name)})` });
        }
      });
      return (
        (usesDynamic ? `import{__ksDI}from${shimLiteral};` : "") + applyEdits(entry.source, edits)
      );
    });
  };

  // A CJS module is two blobs: a classic script that registers the sloppy-mode factory
  // (importScripts evaluates it as a classic script, so `with` and implicit globals work), and an
  // ES module that imports the dependencies, fetches the factory and exposes module.exports.
  const buildCjs = function (name: string, entry: Entry & { kind: "cjs" }): string {
    const analysis = analyze(name, entry);
    const classicKey = entry.hash === null ? null : `classic|${name}|${entry.hash}`;
    classicUrls.set(
      name,
      hold(classicKey, () => {
        const edits: Edit[] = analysis.imports.map((imp) => ({
          start: imp.ss,
          end: imp.d,
          text: `__ksDI(${JSON.stringify(name)})`,
        }));
        const body = applyEdits(entry.source, edits);
        return `__ksReg(function(exports,require,module,__filename,__dirname,__ksDI){${body}\n});`;
      }),
    );
    const deps: { spec: string; url: string; esm: boolean }[] = [];
    for (const spec of analysis.requires) {
      const target = spec === "cloudflare:workers" ? null : resolveModuleName(name, spec, has);
      let url: string;
      try {
        url = urlForSpecifier(name, spec);
      } catch {
        continue; // require() of an unavailable module throws when called, not at load
      }
      deps.push({ spec, url, esm: target === null || entries.get(target)!.kind === "esm" });
    }
    const key =
      entry.hash === null
        ? null
        : `cjs|${name}|${entry.hash}|${deps.map((d) => `${d.esm ? "n" : "d"}${d.url}`).join(",")}`;
    return hold(key, () => {
      const dir = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
      const imports = deps
        .map((d, i) =>
          d.esm
            ? `import*as __r${i} from${JSON.stringify(d.url)};`
            : `import __r${i} from${JSON.stringify(d.url)};`,
        )
        .join("");
      const table = deps.map((d, i) => `${JSON.stringify(d.spec)}:__r${i}`).join(",");
      return (
        `import{__ksDI,__ksCjs}from${shimLiteral};` +
        imports +
        `const __deps={${table}};` +
        `const module={exports:{}};` +
        `const require=function(s){if(!Object.prototype.hasOwnProperty.call(__deps,s))` +
        `throw new Error("require("+JSON.stringify(s)+") is not a known module");return __deps[s]};` +
        `__ksCjs(${JSON.stringify(name)}).call(module.exports,module.exports,require,module,` +
        `${JSON.stringify(name)},${JSON.stringify(dir)},__ksDI);` +
        `export default module.exports;`
      );
    });
  };

  const buildStatic = function (name: string, entry: Entry): string {
    switch (entry.kind) {
      case "esm":
        return buildEsm(name, entry);
      case "cjs":
        return buildCjs(name, entry);
      case "text":
        return hold(
          entry.hash && `text|${name}|${entry.hash}`,
          () => `export default ${JSON.stringify(entry.text)};`,
        );
      case "json":
        // JSON.parse, not an object literal: a "__proto__" key must stay an own property.
        return hold(
          entry.hash && `json|${name}|${entry.hash}`,
          () => `export default JSON.parse(${JSON.stringify(entry.literal)});`,
        );
      case "data":
        return hold(
          `data|${name}`,
          () =>
            `import{__ksData}from${shimLiteral};export default __ksData(${JSON.stringify(name)});`,
        );
      case "wasm":
        return hold(
          `wasm|${name}`,
          () =>
            `import{__ksWasm}from${shimLiteral};export default __ksWasm(${JSON.stringify(name)});`,
        );
    }
  };

  const urlFor = function (name: string): string {
    const cached = urls.get(name);
    if (cached !== undefined) return cached;
    // Circular imports are unsupported: blob URLs embed their dependencies' URLs, so a cycle
    // would need stable per-load URLs first. That is a separate task.
    if (visiting.includes(name)) {
      throw new Error(`Circular import is not supported: ${[...visiting, name].join(" -> ")}`);
    }
    visiting.push(name);
    let url: string;
    try {
      url = buildStatic(name, entries.get(name)!);
    } finally {
      visiting.pop();
    }
    urls.set(name, url);
    return url;
  };

  let released = false;
  const revoke = function (): void {
    if (released) return;
    released = true;
    for (const entry of held) releaseBlob(entry);
  };

  try {
    // Worker Loader loads lazily; building every module up front also surfaces import errors.
    for (const name of entries.keys()) urlFor(name);
    return {
      mainUrl: urls.get(mainName)!,
      modules: Object.fromEntries(urls),
      classic: Object.fromEntries(classicUrls),
      wasm,
      data,
      revoke,
    };
  } catch (error) {
    revoke();
    throw error;
  }
};
