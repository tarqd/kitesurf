// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Stand-in for node:async_hooks. A synchronous stack: the store is visible to everything the
// callback runs before it first awaits, and lost after that. Local tracing (KITESURF_ENV=local)
// relies on context surviving awaits, so it must stay off in this host. A real port needs zones.

const unsupported = function (method: string): never {
  throw new Error(`AsyncLocalStorage.${method} is not supported in the browser host`);
};

export class AsyncLocalStorage<T> {
  #store: T | undefined;

  getStore(): T | undefined {
    return this.#store;
  }

  run<R, A extends unknown[]>(store: T, callback: (...args: A) => R, ...args: A): R {
    const previous = this.#store;
    this.#store = store;
    try {
      return callback(...args);
    } finally {
      this.#store = previous;
    }
  }

  enterWith(_store: T): void {
    unsupported("enterWith");
  }

  exit<R>(_callback: () => R): R {
    return unsupported("exit");
  }

  static snapshot(): never {
    return unsupported("snapshot");
  }

  static bind(_fn: unknown): never {
    return unsupported("bind");
  }
}
