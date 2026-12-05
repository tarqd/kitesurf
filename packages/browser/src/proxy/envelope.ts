// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The fetch-proxy wire format. Request: `POST <proxy>/__ks_proxy`, target in `x-ks-url` and
// `x-ks-method`, headers as a JSON [name, value] array in `x-ks-headers`, raw body. Response:
// 200 with `x-ks-status`, `x-ks-status-text`, upstream pairs in `x-ks-headers` (each set-cookie
// its own pair) and the raw body; a failure has `x-ks-error`. A 101 (WebSocket) cannot pass.

export const PROXY_PATH = "/__ks_proxy";
export const H_URL = "x-ks-url";
export const H_METHOD = "x-ks-method";
export const H_HEADERS = "x-ks-headers";
export const H_STATUS = "x-ks-status";
export const H_STATUS_TEXT = "x-ks-status-text";
export const H_ERROR = "x-ks-error";

/** The response headers a cross-origin browser client needs exposed to read the envelope. */
export const EXPOSED_HEADERS = [H_STATUS, H_STATUS_TEXT, H_HEADERS, H_ERROR].join(", ");

export type HeaderPair = readonly [string, string];

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** Whether a response with this status must have a null body. */
export function isNullBodyStatus(status: number): boolean {
  return NULL_BODY_STATUSES.has(status);
}

/** Headers as pairs, with each `set-cookie` kept as its own pair. */
export function headerPairs(headers: Headers): HeaderPair[] {
  const pairs: HeaderPair[] = [];
  headers.forEach((value, name) => {
    if (name.toLowerCase() !== "set-cookie") pairs.push([name, value]);
  });
  for (const cookie of headers.getSetCookie()) pairs.push(["set-cookie", cookie]);
  return pairs;
}

/** Headers from pairs, with an unguarded `Headers` so nothing is filtered by name. */
export function pairsToHeaders(pairs: readonly HeaderPair[]): Headers {
  const headers = new Headers();
  for (const [name, value] of pairs) headers.append(name, value);
  return headers;
}

// A header value must be Latin-1 in a browser, so the JSON is escaped down to ASCII.
function escapeAscii(json: string): string {
  return json.replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function encodePairs(pairs: readonly HeaderPair[]): string {
  return escapeAscii(JSON.stringify(pairs));
}

export function decodePairs(text: string | null): HeaderPair[] {
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new TypeError("x-ks-headers is not an array");
  const pairs: HeaderPair[] = [];
  for (const entry of parsed) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
      throw new TypeError("x-ks-headers holds a malformed pair");
    }
    pairs.push([entry[0], entry[1]]);
  }
  return pairs;
}

export interface ProxyRequestInit {
  url: string;
  init: RequestInit;
}

/** Wraps an outbound request for `<proxyBase>/__ks_proxy`; the body is buffered. */
export async function wrapRequest(
  proxyBase: string,
  request: Request,
  signal?: AbortSignal,
): Promise<ProxyRequestInit> {
  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
  const body = hasBody ? await request.arrayBuffer() : null;
  const outer = new Headers();
  outer.set(H_URL, request.url);
  outer.set(H_METHOD, method);
  outer.set(H_HEADERS, encodePairs(headerPairs(request.headers)));
  outer.set("content-type", "application/octet-stream");
  // credentials "omit" keeps the host origin's cookies and auth out of the proxy call; "error"
  // because the proxy never redirects; no referrer so the host page URL is not disclosed.
  const init: RequestInit & { credentials: "omit"; referrer: string } = {
    method: "POST",
    headers: outer,
    body,
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    referrer: "",
    ...(signal ? { signal } : {}),
  };
  return { url: proxyBase.replace(/\/+$/, "") + PROXY_PATH, init };
}

export interface UnwrappedRequest {
  url: string;
  method: string;
  headers: HeaderPair[];
}

/** Reads the target from a wrapped request; the body stays on `request`. */
export function unwrapRequest(request: Request): UnwrappedRequest {
  const url = request.headers.get(H_URL);
  if (!url) throw new TypeError(`missing ${H_URL}`);
  return {
    url,
    method: (request.headers.get(H_METHOD) ?? "GET").toUpperCase(),
    headers: decodePairs(request.headers.get(H_HEADERS)),
  };
}

// Hop-by-hop and transport-owned headers: the proxy's own fetch sets these for its connection.
const DROPPED_UPSTREAM_REQUEST = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "accept-encoding",
  "proxy-authorization",
  "proxy-connection",
]);

/** The headers to send upstream: the client's pairs minus the connection-owned ones. */
export function upstreamRequestHeaders(pairs: readonly HeaderPair[]): Headers {
  const headers = new Headers();
  for (const [name, value] of pairs) {
    if (DROPPED_UPSTREAM_REQUEST.has(name.toLowerCase())) continue;
    headers.append(name, value);
  }
  // A range is a byte offset into the identity representation; a compressed answer would
  // not line up with it.
  if (headers.has("range")) headers.set("accept-encoding", "identity");
  return headers;
}

// fetch has already decoded the body, so the encoding no longer describes it, and the length
// describes it only when there was no encoding to undo.
const DROPPED_UPSTREAM_RESPONSE = new Set([
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

export function envelopeResponseHeaders(upstream: Headers): HeaderPair[] {
  const encoding = upstream.get("content-encoding")?.trim().toLowerCase();
  const decoded = encoding !== undefined && encoding !== "" && encoding !== "identity";
  return headerPairs(upstream).filter(
    ([name]) => !DROPPED_UPSTREAM_RESPONSE.has(name) && !(decoded && name === "content-length"),
  );
}

/** The envelope response for an upstream response; `body` replaces its body stream. */
export function wrapResponse(
  upstream: Response,
  body: BodyInit | null,
  corsHeaders: Record<string, string>,
): Response {
  const outer = new Headers(corsHeaders);
  outer.set(H_STATUS, String(upstream.status));
  outer.set(H_STATUS_TEXT, encodeURIComponent(upstream.statusText));
  outer.set(H_HEADERS, encodePairs(envelopeResponseHeaders(upstream.headers)));
  outer.set("content-type", "application/octet-stream");
  outer.set("x-content-type-options", "nosniff");
  outer.set("cache-control", "no-store");
  return new Response(body, { status: 200, headers: outer });
}

export interface UnwrappedResponse {
  status: number;
  statusText: string;
  headers: HeaderPair[];
  body: ReadableStream<Uint8Array> | null;
}

/** Reads an envelope response, or throws with the proxy's reason when it is not one. */
export function unwrapResponse(response: Response): UnwrappedResponse {
  const status = Number(response.headers.get(H_STATUS));
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    const reason = response.headers.get(H_ERROR) ?? `HTTP ${response.status}`;
    void response.body?.cancel().catch(() => {});
    throw new TypeError(`kitesurf proxy: ${reason}`);
  }
  try {
    return {
      status,
      statusText: decodeURIComponent(response.headers.get(H_STATUS_TEXT) ?? ""),
      headers: decodePairs(response.headers.get(H_HEADERS)),
      body: response.body,
    };
  } catch (error) {
    // A malformed envelope still holds a connection to the proxy until its body is dropped.
    void response.body?.cancel().catch(() => {});
    throw error;
  }
}
