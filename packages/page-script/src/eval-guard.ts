// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Keeps a native import() out of runtime-generated code, which would skip the script gate.

// Page code can patch built-ins, so everything the guard calls is captured here at load time,
// before any page code runs. Between the check and the compile it looks up nothing else.
const apply = Reflect.apply;
const construct = Reflect.construct;
const regExpExec = RegExp.prototype.exec;
const stringIncludes = String.prototype.includes;
const NativeEvalError = EvalError;
const setProto = Object.setPrototypeOf;
// Not global or sticky, so the match never reads or writes lastIndex state.
const IMPORT_RE = /\bimport\b/;

// Native eval's import() bypasses __ks_import and its script-gate policy (SRI, page CSP, mixed
// content, loopback). Source that may contain one throws the error that selects Boa, whose
// import() goes through the gate. A conservative text test: false positives only cost speed.
export const routeDynamicImportToBoa = function (source: string): void {
  if (apply(regExpExec, IMPORT_RE, [source]) !== null) {
    throw new NativeEvalError("Code generation from strings disallowed for this context");
  }
};

const isCodegenError = function (e: unknown): boolean {
  const err = e as { name?: unknown; message?: unknown } | null;
  return (
    !!err &&
    err.name === "EvalError" &&
    typeof err.message === "string" &&
    apply(stringIncludes, err.message, ["Code generation from strings disallowed"]) === true
  );
};

// Runs generated source on Boa, or null where the realm has no Boa (page workers): the guard's
// EvalError then reaches the caller, as it does on Cloudflare Workers.
export type BoaEvaluator = ((source: string) => unknown) | null;

type FunctionKind = "function" | "async" | "generator" | "asyncGenerator";

const KIND_PREFIX: Record<FunctionKind, string> = {
  function: "function",
  async: "async function",
  generator: "function*",
  asyncGenerator: "async function*",
};

// Boa runs the plain and async kinds: a Boa promise crosses back as a thenable. A Boa generator
// object is not an iterable V8 can drive, so the generator kinds keep the EvalError.
const runsOnBoa = function (kind: FunctionKind): boolean {
  return kind === "function" || kind === "async";
};

// `Function.prototype.constructor` and the async and generator function constructors reach the
// same code generation as `Function`, so each is replaced by a guarded one that keeps the native
// prototype object: `instanceof` and `.constructor` identity are unchanged. Arguments are
// stringified once with ToString, so a stateful `toString` cannot show the guard different text
// than V8 parses, and only primitive strings reach the native constructor and Boa.
export const installGuardedFunctionConstructors = function (boa: BoaEvaluator): void {
  const NativeFunction = Function;
  const natives: Record<FunctionKind, FunctionConstructor> = {
    function: NativeFunction,
    async: Object.getPrototypeOf(async function () {}).constructor,
    generator: Object.getPrototypeOf(function* () {}).constructor,
    asyncGenerator: Object.getPrototypeOf(async function* () {}).constructor,
  };
  const guarded = {} as Record<FunctionKind, FunctionConstructor>;
  for (const kind of Object.keys(natives) as FunctionKind[]) {
    const Native = natives[kind];
    const Guarded: any = function (this: unknown, ...args: unknown[]) {
      // Null prototype: an Array.prototype accessor must not change what V8 reads back.
      const strs = setProto([], null) as string[];
      let joined = "";
      let params = "";
      for (let i = 0; i < args.length; i++) {
        const text = `${args[i]}`;
        strs[i] = text;
        joined = i === 0 ? text : joined + "," + text;
        if (i < args.length - 1) params = i === 0 ? text : params + "," + text;
      }
      try {
        routeDynamicImportToBoa(joined);
        return construct(Native, strs, new.target || Guarded);
      } catch (e) {
        if (boa && runsOnBoa(kind) && isCodegenError(e)) {
          const body = args.length ? strs[args.length - 1] : "";
          const fn = boa("(" + KIND_PREFIX[kind] + "(" + params + "\n){\n" + body + "\n})");
          if (typeof fn === "function") return fn;
        }
        throw e;
      }
    };
    Object.defineProperty(Guarded, "prototype", { value: Native.prototype, writable: false });
    Object.defineProperty(Guarded, "name", { value: Native.name, configurable: true });
    Object.defineProperty(Guarded, "length", { value: Native.length, configurable: true });
    guarded[kind] = Guarded;
  }
  for (const kind of Object.keys(natives) as FunctionKind[]) {
    // The async and generator constructors inherit from Function, as in the spec.
    if (kind !== "function") Object.setPrototypeOf(guarded[kind], guarded.function);
    Object.defineProperty(natives[kind].prototype, "constructor", {
      value: guarded[kind],
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  (globalThis as { Function: unknown }).Function = guarded.function;
};

// Indirect eval with the same guard. A realm with no Boa throws the guard's EvalError.
export const installGuardedEval = function (boa: BoaEvaluator): void {
  const nativeEval = globalThis.eval;
  globalThis.eval = function (src: unknown): unknown {
    if (typeof src !== "string") return src;
    try {
      routeDynamicImportToBoa(src);
      return nativeEval(src);
    } catch (e) {
      if (boa && isCodegenError(e)) return boa(src);
      throw e;
    }
  };
};
