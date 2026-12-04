// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The proxy side of the envelope: unwraps a request, fetches it with manual redirects and
// deadlines, and streams the body back. The Node test server and the Worker both call this.

import { addressSpaceOf } from "../../../engine/src/eval/private-network.ts";
import {
  EXPOSED_HEADERS,
  H_ERROR,
  PROXY_PATH,
  isNullBodyStatus,
  unwrapRequest,
  upstreamRequestHeaders,
  wrapResponse,
} from "./envelope.ts";

export interface ProxyOptions {
  /** Lets targets on loopback and private addresses through; off by default. */
  allowPrivate?: boolean;
  /** Time to the upstream response headers. */
  headersTimeoutMs?: number;
  /** Time for the whole body once the headers are in. */
  bodyTimeoutMs?: number;
  /** Largest upstream body, request body or response body. */
  maxBodyBytes?: number;
  /** Value for Access-Control-Allow-Origin; "*" suits a credential-free proxy. */
  allowOrigin?: string;
  /**
   * Resolves a hostname to the addresses a connection would use; a target is refused when any
   * is not public. A Worker has no DNS API and relies on `global_fetch_strictly_public`
   * instead; a Node server passes one. It cannot close a rebinding race between this lookup
   * and the connection, so it narrows the hostname-only check rather than replacing a
   * network-level egress policy.
   */
  resolve?: (hostname: string) => Promise<string[]>;
  /** The transport, for tests. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

const DEFAULTS = {
  headersTimeoutMs: 30_000,
  bodyTimeoutMs: 120_000,
  maxBodyBytes: 64 * 1024 * 1024,
};

function corsHeaders(opts: ProxyOptions): Record<string, string> {
  return {
    "access-control-allow-origin": opts.allowOrigin ?? "*",
    "access-control-expose-headers": EXPOSED_HEADERS,
    "cross-origin-resource-policy": "cross-origin",
    vary: "origin",
  };
}

function failure(opts: ProxyOptions, status: number, reason: string): Response {
  const headers = new Headers(corsHeaders(opts));
  headers.set(H_ERROR, reason.slice(0, 500).replace(/[^\x20-\x7e]/g, "?"));
  headers.set("cache-control", "no-store");
  return new Response(null, { status, headers });
}

/** Why a target URL is refused, or null; only http(s) and, by default, public hosts pass. */
export function targetRefusal(target: URL, allowPrivate: boolean): string | null {
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return `scheme ${target.protocol} is not proxied`;
  }
  if (!allowPrivate && addressSpaceOf(target) !== "public") {
    return `private-network: ${target.hostname} is not a public address`;
  }
  return null;
}

// Streams `upstream` through, counting bytes and ending it when the deadline passes, the cap is
// hit or the reader cancels; every exit aborts the upstream fetch so no socket outlives it.
function guardBody(
  upstream: ReadableStream<Uint8Array>,
  abort: AbortController,
  timeoutMs: number,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  let total = 0;
  let clearDeadline = (): void => {};
  const stop = (reason: unknown): void => {
    clearDeadline();
    abort.abort(reason);
    void reader.cancel(reason).catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const timer = setTimeout(() => {
        const error = new Error(`proxy body deadline of ${timeoutMs}ms exceeded`);
        stop(error);
        try {
          controller.error(error);
        } catch {}
      }, timeoutMs);
      clearDeadline = () => clearTimeout(timer);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clearDeadline();
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) throw new Error(`proxy body exceeds ${maxBytes} bytes`);
        controller.enqueue(value);
      } catch (error) {
        stop(error);
        controller.error(error);
      }
    },
    cancel(reason) {
      stop(reason);
    },
  });
}

/** Serves one `POST /__ks_proxy`, or an OPTIONS preflight for it. */
export async function handleProxyRequest(
  request: Request,
  options: ProxyOptions = {},
): Promise<Response> {
  const opts = { ...DEFAULTS, ...options };
  if (new URL(request.url).pathname !== PROXY_PATH) return failure(opts, 404, "not found");
  if (request.method === "OPTIONS") {
    const headers = new Headers(corsHeaders(opts));
    headers.set("access-control-allow-methods", "POST");
    headers.set(
      "access-control-allow-headers",
      "x-ks-url, x-ks-method, x-ks-headers, content-type",
    );
    headers.set("access-control-max-age", "600");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") return failure(opts, 405, "use POST");

  let target: URL;
  let unwrapped: ReturnType<typeof unwrapRequest>;
  try {
    unwrapped = unwrapRequest(request);
    target = new URL(unwrapped.url);
  } catch (error) {
    void request.body?.cancel().catch(() => {});
    return failure(opts, 400, `bad envelope: ${error instanceof Error ? error.message : error}`);
  }
  let refusal = targetRefusal(target, opts.allowPrivate === true);
  if (!refusal && opts.resolve && opts.allowPrivate !== true) {
    try {
      for (const ip of await opts.resolve(target.hostname)) {
        const literal = new URL(ip.includes(":") ? `http://[${ip}]/` : `http://${ip}/`);
        if (addressSpaceOf(literal) !== "public") {
          refusal = `private-network: ${target.hostname} resolves to ${ip}`;
          break;
        }
      }
    } catch (error) {
      refusal = `cannot resolve ${target.hostname}: ${error instanceof Error ? error.message : error}`;
    }
  }
  if (refusal) {
    void request.body?.cancel().catch(() => {});
    return failure(opts, 403, refusal);
  }

  let body: ArrayBuffer | null = null;
  if (unwrapped.method !== "GET" && unwrapped.method !== "HEAD") {
    body = await request.arrayBuffer();
    if (body.byteLength > opts.maxBodyBytes) return failure(opts, 413, "request body too large");
  } else {
    void request.body?.cancel().catch(() => {});
  }

  const abort = new AbortController();
  const onClientGone = (): void => abort.abort(request.signal.reason);
  if (request.signal.aborted) onClientGone();
  else request.signal.addEventListener("abort", onClientGone, { once: true });
  const headersTimer = setTimeout(() => {
    abort.abort(new Error(`upstream headers deadline of ${opts.headersTimeoutMs}ms exceeded`));
  }, opts.headersTimeoutMs);

  let upstream: Response;
  try {
    const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
    upstream = await doFetch(target.href, {
      method: unwrapped.method,
      headers: upstreamRequestHeaders(unwrapped.headers),
      body,
      redirect: "manual",
      signal: abort.signal,
    });
  } catch (error) {
    clearTimeout(headersTimer);
    request.signal.removeEventListener("abort", onClientGone);
    const timedOut = abort.signal.aborted && !request.signal.aborted;
    const message = error instanceof Error ? error.message : String(error);
    return failure(opts, timedOut ? 504 : 502, timedOut ? String(abort.signal.reason) : message);
  }
  clearTimeout(headersTimer);
  request.signal.removeEventListener("abort", onClientGone);

  if (upstream.status < 200 || upstream.status > 599) {
    void upstream.body?.cancel().catch(() => {});
    return failure(opts, 502, `unsupported upstream status ${upstream.status}`);
  }
  if (upstream.body === null || isNullBodyStatus(upstream.status) || unwrapped.method === "HEAD") {
    void upstream.body?.cancel().catch(() => {});
    return wrapResponse(upstream, null, corsHeaders(opts));
  }
  const guarded = guardBody(upstream.body, abort, opts.bodyTimeoutMs, opts.maxBodyBytes);
  return wrapResponse(upstream, guarded, corsHeaders(opts));
}
