// Copyright (c) 2026 Kitesurf Contributors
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
  /** Bearer token for a proxy that requires one (`PROXY_TOKEN` on the Worker). */
  token?: string;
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

// A browser throws for a stream body unless `duplex` is "half".
function withDuplex(init?: RequestInit): RequestInit | undefined {
  if (!init || !(init.body instanceof ReadableStream) || "duplex" in init) return init;
  return { ...init, duplex: "half" } as RequestInit;
}

/** A `Request` that keeps every header the caller sets, forbidden ones included. */
export class UnguardedRequest extends NativeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const requested = headersOf(input, init);
    super(input, withDuplex(init));
    // Start from the native headers so the automatic `content-type` of a string, form, search
    // params or blob body stays, then add only the names the guard dropped.
    const native = super.headers;
    const headers = new Headers(native);
    requested.forEach((value, name) => {
      if (!native.has(name)) headers.append(name, value);
    });
    own(this, headers);
  }

  // The clone keeps the referrer, referrer policy, signal and body of the original, which a
  // non-empty init would reset; only its headers are swapped for the unguarded set.
  override clone(): Request {
    const copy = super.clone();
    own(copy, new Headers(this.headers));
    Object.setPrototypeOf(copy, UnguardedRequest.prototype);
    return copy;
  }
}

/** A `Response` that keeps `set-cookie`, as workerd does, and reports its target URL. */
export class UnguardedResponse extends NativeResponse {
  constructor(body: BodyInit | null, init: ResponseInit, headers: Headers, url = "") {
    // The content type goes to the native response so `blob().type` follows the header.
    const contentType = headers.get("content-type");
    super(body, {
      status: init.status,
      statusText: init.statusText,
      ...(contentType === null ? {} : { headers: { "content-type": contentType } }),
    });
    own(this, headers);
    Object.defineProperty(this, "url", { value: url, enumerable: true, configurable: true });
  }

  override clone(): Response {
    const copy = super.clone();
    return new UnguardedResponse(copy.body, copy, new Headers(this.headers), this.url);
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
        if (options.token)
          (wrapped.init.headers as Headers).set("authorization", `Bearer ${options.token}`);
        const response = unwrapResponse(await send(wrapped.url, wrapped.init));
        const body = isNullBodyStatus(response.status) ? null : response.body;
        if (body === null) void response.body?.cancel().catch(() => {});
        try {
          return new UnguardedResponse(
            body,
            { status: response.status, statusText: response.statusText },
            pairsToHeaders(response.headers),
            request.url,
          );
        } catch (error) {
          void body?.cancel().catch(() => {});
          throw error;
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
