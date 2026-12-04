// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Turns a Worker Loader module map into blob: URL ES modules a browser Worker can import.
// Every static specifier is rewritten to the blob URL of its target, and every import() is
// routed through the shim's runtime resolver, because blob modules have no usable base URL.

import { init as initLexer, parse } from "es-module-lexer";
import { canonicalName, resolveModuleName } from "./resolve.ts";
import type { BrowserWorkerCode, ModuleSource } from "./protocol.ts";

type Entry =
  | { kind: "esm"; source: string }
  | { kind: "cjs"; source: string }
  | { kind: "text"; text: string }
  | { kind: "json"; value: unknown }
  | { kind: "data"; bytes: ArrayBuffer }
  | { kind: "wasm"; module: WebAssembly.Module | Promise<WebAssembly.Module> };

export interface PreparedModules {
  /** Blob URL of the generated entry module: it imports the shim, then the main module. */
  entryUrl: string;
  /** Canonical module name to blob URL (what runtime import() resolves against). */
  modules: Record<string, string>;
  wasm: Record<string, WebAssembly.Module>;
  data: Record<string, ArrayBuffer>;
  /** Revokes every blob URL created for this worker. */
  revoke(): void;
}

const wasmCache = new WeakMap<object, Promise<WebAssembly.Module>>();

const toArrayBuffer = function (view: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (view instanceof ArrayBuffer) return view;
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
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
  if (typeof source === "string") return { kind: "esm", source };
  if ("js" in source) return { kind: "esm", source: source.js };
  if ("cjs" in source) return { kind: "cjs", source: source.cjs };
  if ("text" in source) return { kind: "text", text: source.text };
  if ("json" in source) return { kind: "json", value: source.json };
  if ("data" in source) return { kind: "data", bytes: toArrayBuffer(source.data).slice(0) };
  if ("wasm" in source) {
    const wasm = source.wasm;
    if (wasm instanceof WebAssembly.Module) return { kind: "wasm", module: wasm };
    return { kind: "wasm", module: compileWasm(wasm) };
  }
  throw new TypeError(`Unsupported module type for "${name}" (only js, cjs, text, data, json, wasm)`);
};

const REQUIRE_CALL = /\brequire\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
const CJS_HEAD = "(function(exports,require,module,__filename,__dirname){";

export const prepareModules = async function (
  code: BrowserWorkerCode,
  shimUrl: string,
): Promise<PreparedModules> {
  await initLexer;
  const entries = new Map<string, Entry>();
  for (const [rawName, source] of Object.entries(code.modules)) {
    entries.set(canonicalName(rawName), classify(rawName, source));
  }
  const mainName = canonicalName(code.mainModule);
  if (!entries.has(mainName)) throw new Error(`mainModule "${code.mainModule}" is not in modules`);

  const wasm: Record<string, WebAssembly.Module> = {};
  const data: Record<string, ArrayBuffer> = {};
  const compiling: Promise<void>[] = [];
  for (const [name, entry] of entries) {
    if (entry.kind === "wasm") {
      compiling.push(Promise.resolve(entry.module).then((m) => void (wasm[name] = m)));
    } else if (entry.kind === "data") {
      data[name] = entry.bytes;
    }
  }
  await Promise.all(compiling);

  const has = (name: string): boolean => entries.has(name);
  const urls = new Map<string, string>();
  const created: string[] = [];
  const visiting: string[] = [];
  const shimLiteral = JSON.stringify(shimUrl);

  const makeBlob = function (text: string): string {
    const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    created.push(url);
    return url;
  };

  const urlForSpecifier = function (importer: string, spec: string): string {
    if (spec === "cloudflare:workers") return shimUrl;
    if (/^(cloudflare|node):/.test(spec)) {
      throw new Error(
        `Module "${spec}" imported from "${importer}" is not available in the browser loader`,
      );
    }
    const resolved = resolveModuleName(importer, spec, has);
    if (resolved === null) throw new Error(`Module not found: "${spec}" imported from "${importer}"`);
    return urlFor(resolved);
  };

  const applyEdits = function (
    source: string,
    edits: { start: number; end: number; text: string }[],
  ): string {
    let out = source;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    return out;
  };

  // Rewrites static specifiers (when `rewriteStatic`) and all import() calls of `source`.
  const rewriteImports = function (name: string, source: string, rewriteStatic: boolean) {
    const edits: { start: number; end: number; text: string }[] = [];
    let usesDynamic = false;
    const [imports] = parse(source, name);
    for (const imp of imports) {
      if (imp.d === -2) continue;
      if (imp.d === -1) {
        if (!rewriteStatic || imp.n === undefined) continue;
        edits.push({ start: imp.s, end: imp.e, text: urlForSpecifier(name, imp.n) });
      } else {
        usesDynamic = true;
        edits.push({ start: imp.ss, end: imp.d, text: `__ksDI(${JSON.stringify(name)})` });
      }
    }
    return { text: applyEdits(source, edits), usesDynamic };
  };

  const buildEsm = function (name: string, source: string): string {
    const { text, usesDynamic } = rewriteImports(name, source, true);
    return (usesDynamic ? `import{__ksDI}from${shimLiteral};` : "") + text;
  };

  const buildCjs = function (name: string, source: string): string {
    let body = source;
    let usesDynamic = false;
    try {
      const wrapped = rewriteImports(name, CJS_HEAD + source + "\n})", false);
      body = wrapped.text.slice(CJS_HEAD.length, wrapped.text.length - 3);
      usesDynamic = wrapped.usesDynamic;
    } catch {
      // Unlexable source: keep it verbatim; import() inside it then resolves natively.
    }
    const deps: string[] = [];
    const table: string[] = [];
    const seen = new Map<string, number>();
    for (const match of source.matchAll(REQUIRE_CALL)) {
      const spec = match[2]!;
      if (seen.has(spec)) continue;
      const target = spec === "cloudflare:workers" ? null : resolveModuleName(name, spec, has);
      let depUrl: string;
      try {
        depUrl = urlForSpecifier(name, spec);
      } catch {
        continue; // require() of an unavailable module throws when called, not at load
      }
      const index = deps.length;
      seen.set(spec, index);
      const depKind = target === null ? "esm" : entries.get(target)!.kind;
      deps.push(
        depKind === "esm"
          ? `import*as __r${index} from${JSON.stringify(depUrl)};`
          : `import __r${index} from${JSON.stringify(depUrl)};`,
      );
      table.push(`${JSON.stringify(spec)}:__r${index}`);
    }
    const dir = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
    return (
      (usesDynamic ? `import{__ksDI}from${shimLiteral};` : "") +
      deps.join("") +
      `const __deps={${table.join(",")}};` +
      `const module={exports:{}};` +
      `const require=function(s){if(!Object.prototype.hasOwnProperty.call(__deps,s))` +
      `throw new Error("require("+JSON.stringify(s)+") is not a known module");return __deps[s]};` +
      `(function(exports,require,module,__filename,__dirname){${body}\n}).call(module.exports,` +
      `module.exports,require,module,${JSON.stringify(name)},${JSON.stringify(dir)});` +
      `export default module.exports;`
    );
  };

  const urlFor = function (name: string): string {
    const cached = urls.get(name);
    if (cached !== undefined) return cached;
    if (visiting.includes(name)) {
      throw new Error(`Circular import is not supported: ${[...visiting, name].join(" -> ")}`);
    }
    visiting.push(name);
    const entry = entries.get(name)!;
    let text: string;
    try {
      text = buildText(name, entry);
    } finally {
      visiting.pop();
    }
    const url = makeBlob(text);
    urls.set(name, url);
    return url;
  };

  const buildText = function (name: string, entry: Entry): string {
    let text: string;
    switch (entry.kind) {
      case "esm":
        text = buildEsm(name, entry.source);
        break;
      case "cjs":
        text = buildCjs(name, entry.source);
        break;
      case "text":
        text = `export default ${JSON.stringify(entry.text)};`;
        break;
      case "json":
        text = `export default ${JSON.stringify(entry.value)};`;
        break;
      case "data":
        text = `import{__ksData}from${shimLiteral};export default __ksData(${JSON.stringify(name)});`;
        break;
      case "wasm":
        text = `import{__ksWasm}from${shimLiteral};export default __ksWasm(${JSON.stringify(name)});`;
        break;
    }
    return text;
  };

  try {
    // Worker Loader loads lazily; building every module up front also surfaces import errors.
    for (const name of entries.keys()) urlFor(name);
    const mainUrl = urls.get(mainName)!;
    const entryUrl = makeBlob(
      `import{__ksBoot}from${shimLiteral};import*as __m from${JSON.stringify(mainUrl)};__ksBoot(__m);`,
    );
    return {
      entryUrl,
      modules: Object.fromEntries(urls),
      wasm,
      data,
      revoke() {
        for (const url of created) URL.revokeObjectURL(url);
      },
    };
  } catch (error) {
    for (const url of created) URL.revokeObjectURL(url);
    throw error;
  }
};
