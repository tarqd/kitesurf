// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The browser side of the fetch proxy: an `ExternalOutbound` that sends each engine request
// through the envelope, plus `Request` and `Response` whose headers are not filtered. A browser
// drops `cookie`, `referer` and `origin` from a `Request`, and `set-cookie` from a `Response`;
// the engine sets the first three and reads the last, as it does on workerd.

import type { ExternalOutbound } from "../../../engine/src/eval/external-outbound.ts";
import { isNullBodyStatus, pairsToHeaders, unwrapResponse, wrapRequest } from "./envelope.ts";

// The engine's own header deadline is 10 s (25 s for a top-level document); this is the backstop.
const DEFAULT_HEADERS_TIMEOUT_MS = 45_000;

export interface ProxyOutboundOptions {
  /** The proxy base URL; requests go to `<proxyUrl>/__ks_proxy`. */
  proxyUrl: string;
  /** Time to the proxy's response headers. */
  headersTimeoutMs?: number;
  /** The browser fetch, for tests. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

type RequestCtor = new (input: RequestInfo | URL, init?: RequestInit) => Request;
type ResponseCtor = new (body?: BodyInit | null, init?: ResponseInit) => Response;

const NativeRequest: RequestCtor = Reflect.get(globalThis, "Request");
const NativeResponse: ResponseCtor = Reflect.get(globalThis, "Response");

function headersOf(input: RequestInfo | URL, init?: RequestInit): Headers {
  const source =
    init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined);
  return new Headers(source);
}

function own(target: object, headers: Headers): void {
  Object.defineProperty(target, "headers", {
    value: headers,
    enumerable: true,
    configurable: true,
  });
}

/** A `Request` that keeps every header the caller sets, forbidden ones included. */
export class UnguardedRequest extends NativeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const headers = headersOf(input, init);
    super(input, init);
    own(this, headers);
  }

  override clone(): Request {
    return new UnguardedRequest(super.clone(), { headers: new Headers(this.headers) });
  }
}

/** A `Response` that keeps `set-cookie`, as workerd does. */
export class UnguardedResponse extends NativeResponse {
  constructor(body: BodyInit | null, init: ResponseInit, headers: Headers) {
    super(body, { status: init.status, statusText: init.statusText });
    own(this, headers);
  }

  override clone(): Response {
    const copy = super.clone();
    return new UnguardedResponse(copy.body, copy, new Headers(this.headers));
  }
}

// Natively built messages must still count as instances once the global is replaced.
for (const [ours, native] of [
  [UnguardedRequest, NativeRequest],
  [UnguardedResponse, NativeResponse],
] as const) {
  Object.defineProperty(ours, Symbol.hasInstance, {
    value: (value: unknown): boolean => value instanceof native,
  });
}

// Replaces the global `Request` so every request the engine builds keeps its forbidden
// headers. Idempotent. It is the prototype's one patch of a global; `Response` needs none
// because only the proxy client builds responses that carry `set-cookie`.
export function installUnguardedRequest(scope: object = globalThis): void {
  if (Reflect.get(scope, "Request") === UnguardedRequest) return;
  Object.defineProperty(scope, "Request", {
    value: UnguardedRequest,
    writable: true,
    configurable: true,
  });
}

/** An `ExternalOutbound` whose every fetch goes through the proxy. */
export function createProxyOutbound(options: ProxyOutboundOptions): ExternalOutbound {
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const headersTimeoutMs = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  return {
    async fetch(request: Request): Promise<Response> {
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new Error(`kitesurf proxy: no response headers in ${headersTimeoutMs}ms`));
      }, headersTimeoutMs);
      const signal =
        typeof AbortSignal.any === "function" && request.signal
          ? AbortSignal.any([request.signal, deadline.signal])
          : deadline.signal;
      try {
        const wrapped = await wrapRequest(options.proxyUrl, request, signal);
        const response = unwrapResponse(await send(wrapped.url, wrapped.init));
        const body = isNullBodyStatus(response.status) ? null : response.body;
        if (body === null) void response.body?.cancel().catch(() => {});
        return new UnguardedResponse(
          body,
          { status: response.status, statusText: response.statusText },
          pairsToHeaders(response.headers),
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
