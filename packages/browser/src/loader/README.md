# Browser Worker Loader

`BrowserWorkerLoader` is the `env.LOADER` stand-in for the browser: one classic Web Worker per
`load()`, a capnweb session over a private `MessagePort`, and a `cloudflare:workers` shim. See
`transform.ts` (module rewrite), `bootstrap.ts` (worker entry) and `../shims/cloudflare-workers.ts`
(worker side).

## capnweb vs JSRPC gaps

- Errors cross the wire as name and message only; stacks are dropped and custom classes become
  `Error`.
- Plain objects and arrays are copied; class instances other than `RpcTarget` cannot be sent.
- A returned `RpcTarget` is exported until its stub is disposed. There is no per-call auto-dispose
  of returned stubs, so the receiver must dispose them (as in JSRPC) or they live to session end.
- Stubs are Proxies over the session, so `then` on one is a pipelined property read, not absent.
  `getEntrypoint` therefore returns a wrapper that hides `then` (a Fetcher is not thenable).
- A method named `map` on a stub is capnweb's magic `map()`, so an entrypoint cannot expose one.
- There is no `ExecutionContext.waitUntil` across the wire and no Durable Object or service binding
  classes; `env` values must be plain data, `RpcTarget`s, functions or stubs.

## Lifetime

`load()` returns a handle that keeps the worker alive, like the stub workerd returns. Disposing
entrypoints does not terminate it. It ends on `terminate()`, on disposing the handle, when the
worker calls `abortIsolate()` or `self.close()`, or when the handle is garbage collected.

## Network lockdown and CSP

With `globalOutbound` set (a fetcher or `null`) the shim redefines `fetch` and the other network
globals on the global and on `WorkerGlobalScope.prototype`. That is defence in depth: the real
boundary is the CSP the isolate host document applies (a credentialless iframe on another site,
`src/isolate-host`),
`default-src 'none'; script-src blob: 'sha256-…' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src blob:`
(`scripts/serve.mjs` drops `'unsafe-eval'` under `KS_ISOLATE_EVAL=0`, and page eval then runs on
boa). The shim also erases the same-origin state workers of that frame would share (`indexedDB`,
`caches`, `BroadcastChannel`, `navigator.locks`, `navigator.storage`) in the locked modes. Not
covered by the lockdown, so CSP-only: a native `import()` of a URL in code the lexer could not rewrite.

## Out of scope

- Circular imports: blob URLs embed their dependencies' URLs, so a cycle needs stable per-load
  URLs. `transform.ts` reports them as an error.
- The isolate host iframe and the CSP itself (`src/isolate-host`).
