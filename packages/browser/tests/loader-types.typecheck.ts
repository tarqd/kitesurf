// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Type-level test, checked by `tsc -p packages/browser` (never run): the Workers-typed engine
// program sees the loader through src/engine-host/loader-types.ts, so that twin must keep
// matching the real BrowserWorkerLoader. Each check wraps both sides in a tuple, so it compares
// object types covariantly and a method's bivariance cannot hide drift.

import type { BrowserWorkerLoader as RealClass } from "../src/loader/index.ts";
import type { BrowserWorkerLoader as TwinClass } from "../src/engine-host/loader-types.ts";

type Real = InstanceType<typeof RealClass>;
type Twin = InstanceType<typeof TwinClass>;

type Assignable<From, To> = [From] extends [To] ? true : false;
type Mutual<A, B> = Assignable<A, B> extends true ? Assignable<B, A> : false;
type Expect<T extends true> = T;

type LoadParam<L> = L extends { load(code: infer C): unknown } ? C : never;
type LoadResult<L> = L extends { load(code: never): infer R } ? R : never;
type EntrypointParams<W> = W extends { getEntrypoint(...args: infer A): unknown } ? A : never;

// What the engine passes to load() is exactly what the real loader accepts.
export type CodeMatches = Expect<Mutual<LoadParam<Real>, LoadParam<Twin>>>;
// The real loaded worker satisfies what the engine calls on it.
export type ResultSatisfiesTwin = Expect<Assignable<LoadResult<Real>, LoadResult<Twin>>>;
export type EntrypointArgsMatch = Expect<
  Mutual<EntrypointParams<LoadResult<Real>>, EntrypointParams<LoadResult<Twin>>>
>;
// The real class stands in for the twin.
export type ClassSatisfiesTwin = Expect<Assignable<Real, Twin>>;

// The check is not vacuous: a drifted parameter type is reported as false.
type Drifted = { load(code: { mainModule: number }): unknown };
export type DriftIsCaught = Expect<
  Mutual<LoadParam<Real>, LoadParam<Drifted>> extends false ? true : false
>;
