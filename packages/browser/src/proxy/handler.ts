// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The proxy side of the envelope: unwraps a request, fetches it with manual redirects and
// deadlines, and streams the body back. The Node test server and the Worker both call this.

import {
  EXPOSED_HEADERS,
  H_ERROR,
  PROXY_PATH,
  isNullBodyStatus,
  unwrapRequest,
  upstreamRequestHeaders,
  wrapResponse,
} from "./envelope.ts";
import { addressRefusal, hostRefusal, isIpLiteral } from "./ssrf.ts";

export interface ProxyOptions {
  /** Lets targets on loopback and private addresses through; off by default. */
  allowPrivate?: boolean;
  /** Time to the upstream response headers. */
  headersTimeoutMs?: number;
  /** Time for the whole body once the headers are in. */
  bodyTimeoutMs?: number;
  /** Time to read the client's request body. */
  requestBodyTimeoutMs?: number;
  /** Largest request body or response body. */
  maxBodyBytes?: number;
  /** Methods the proxy performs for a page. */
  allowedMethods?: readonly string[];
  /** The origins that may call the proxy. When set, a request whose `Origin` is missing or not
   *  listed is refused, and the matching origin is echoed. Unset, no origin is checked and no
   *  CORS allow-origin header is sent (tests and same-process callers). */
  allowOrigin?: string | readonly string[];
  /** A bearer token every non-preflight request must carry in `Authorization`. */
  token?: string;
  /** The proxy's own `host`; a target on it is refused so the proxy cannot call itself. */
  selfHost?: string;
  /** Called after the origin and token checks; false answers 429. For rate limiting. */
  admit?: (request: Request) => Promise<boolean>;
  // Resolves a hostname to its addresses; a target is refused if any is not global unicast. A
  // Worker has no DNS API and relies on the platform's refusal of private destinations; Node
  // passes one. A lookup cannot close a DNS-rebinding race with the connection, so a Node host
  // should also validate at connect time (see scripts/guarded-fetch.mjs).
  resolve?: (hostname: string) => Promise<string[]>;
  /** The transport, for tests. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

export const DEFAULT_ALLOWED_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

const DEFAULTS = {
  headersTimeoutMs: 30_000,
  bodyTimeoutMs: 120_000,
  requestBodyTimeoutMs: 30_000,
  maxBodyBytes: 16 * 1024 * 1024,
};

function allowedOrigins(opts: ProxyOptions): readonly string[] | null {
  if (opts.allowOrigin === undefined) return null;
  return typeof opts.allowOrigin === "string" ? [opts.allowOrigin] : opts.allowOrigin;
}

function corsHeaders(opts: ProxyOptions, request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  const allowed = allowedOrigins(opts);
  const headers: Record<string, string> = {
    "access-control-expose-headers": EXPOSED_HEADERS,
    "cross-origin-resource-policy": "cross-origin",
    vary: "origin",
  };
  if (allowed && origin && allowed.includes(origin)) {
    headers["access-control-allow-origin"] = origin;
  }
  return headers;
}

function failure(opts: ProxyOptions, request: Request, status: number, reason: string): Response {
  const headers = new Headers(corsHeaders(opts, request));
  headers.set(H_ERROR, reason.slice(0, 500).replace(/[^\x20-\x7e]/g, "?"));
  headers.set("cache-control", "no-store");
  return new Response(null, { status, headers });
}

// A refusal for the client is generic about upstream failures: the detail goes to the log, not
// to a caller who could use it to probe the network behind the proxy.
function failureLogged(
  opts: ProxyOptions,
  request: Request,
  status: number,
  generic: string,
  detail: unknown,
): Response {
  console.warn(`kitesurf proxy: ${generic}: ${detail instanceof Error ? detail.message : detail}`);
  return failure(opts, request, status, generic);
}

/** Why a target URL is refused, or null; only http(s) and, by default, global unicast hosts
 *  pass, and never the proxy's own host. */
export function targetRefusal(
  target: URL,
  allowPrivate: boolean,
  selfHost?: string,
): string | null {
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return `scheme ${target.protocol} is not proxied`;
  }
  if (selfHost && target.host.toLowerCase() === selfHost.toLowerCase()) {
    return "the proxy does not fetch itself";
  }
  if (target.username !== "" || target.password !== "") return "credentials in the URL";
  if (!allowPrivate) {
    const why = hostRefusal(target);
    if (why) return `private-network: ${why}`;
  }
  return null;
}

// SHA-256 first so the comparison is over equal-length values and takes the same time whatever
// the bytes are.
async function tokenMatches(given: string | null, expected: string): Promise<boolean> {
  if (given === null) return false;
  const digest = async (text: string): Promise<Uint8Array> =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

type BodyRead = { body: ArrayBuffer | null } | { error: "too-large" | "timeout" | "failed" };

// Reads the request body through a counter that stops at the cap and at the deadline, so an
// oversized or stalled upload is never held in full.
async function readCapped(
  request: Request,
  maxBytes: number,
  timeoutMs: number,
): Promise<BodyRead> {
  if (request.body === null) return { body: null };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let failed: "too-large" | "timeout" | null = null;
  const timer = setTimeout(() => {
    failed = "timeout";
    void reader.cancel().catch(() => {});
  }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        failed = "too-large";
        void reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch {
    return { error: failed ?? "failed" };
  } finally {
    clearTimeout(timer);
  }
  if (failed) return { error: failed };
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: joined.buffer };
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
  const refuse = (status: number, reason: string): Response => {
    void request.body?.cancel().catch(() => {});
    return failure(opts, request, status, reason);
  };
  if (new URL(request.url).pathname !== PROXY_PATH) return refuse(404, "not found");
  const origins = allowedOrigins(opts);
  if (origins) {
    const origin = request.headers.get("origin");
    if (!origin || !origins.includes(origin)) return refuse(403, "origin not allowed");
  }
  if (request.method === "OPTIONS") {
    const headers = new Headers(corsHeaders(opts, request));
    headers.set("access-control-allow-methods", "POST");
    headers.set(
      "access-control-allow-headers",
      "x-ks-url, x-ks-method, x-ks-headers, content-type, authorization",
    );
    headers.set("access-control-max-age", "600");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") return refuse(405, "use POST");
  if (opts.token !== undefined) {
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "");
    if (!(await tokenMatches(bearer?.[1] ?? null, opts.token))) return refuse(401, "unauthorized");
  }
  if (opts.admit && !(await opts.admit(request))) return refuse(429, "rate limited");

  let target: URL;
  let unwrapped: ReturnType<typeof unwrapRequest>;
  try {
    unwrapped = unwrapRequest(request);
    target = new URL(unwrapped.url);
  } catch {
    return refuse(400, "bad envelope");
  }
  if (!(opts.allowedMethods ?? DEFAULT_ALLOWED_METHODS).includes(unwrapped.method)) {
    return refuse(405, `method ${unwrapped.method.slice(0, 20)} is not proxied`);
  }
  let refusal = targetRefusal(target, opts.allowPrivate === true, opts.selfHost);
  if (!refusal && opts.resolve && opts.allowPrivate !== true && !isIpLiteral(target)) {
    try {
      for (const ip of await opts.resolve(target.hostname)) {
        if (addressRefusal(ip) !== null) {
          refusal = `private-network: ${target.hostname} resolves to a non-public address`;
          break;
        }
      }
    } catch (error) {
      return failureLogged(opts, request, 502, "cannot resolve host", error);
    }
  }
  if (refusal) return refuse(403, refusal);

  let body: ArrayBuffer | null = null;
  if (unwrapped.method !== "GET" && unwrapped.method !== "HEAD") {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > opts.maxBodyBytes) return refuse(413, "request body too large");
    const read = await readCapped(request, opts.maxBodyBytes, opts.requestBodyTimeoutMs);
    if ("error" in read) {
      const status = { "too-large": 413, timeout: 408, failed: 400 }[read.error];
      return failure(opts, request, status, `request body ${read.error}`);
    }
    body = read.body;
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
    return timedOut
      ? failure(opts, request, 504, "upstream headers deadline exceeded")
      : failureLogged(opts, request, 502, "upstream fetch failed", error);
  }
  clearTimeout(headersTimer);
  request.signal.removeEventListener("abort", onClientGone);

  // A 101 (WebSocket upgrade) never gets here: a plain fetch cannot complete one, so upgrades
  // cannot go through the proxy.
  if (upstream.status < 200 || upstream.status > 599) {
    void upstream.body?.cancel().catch(() => {});
    return failure(opts, request, 502, `unsupported upstream status ${upstream.status}`);
  }
  const cors = corsHeaders(opts, request);
  if (upstream.body === null || isNullBodyStatus(upstream.status) || unwrapped.method === "HEAD") {
    void upstream.body?.cancel().catch(() => {});
    return wrapResponse(upstream, null, cors);
  }
  const guarded = guardBody(upstream.body, abort, opts.bodyTimeoutMs, opts.maxBodyBytes);
  return wrapResponse(upstream, guarded, cors);
}
