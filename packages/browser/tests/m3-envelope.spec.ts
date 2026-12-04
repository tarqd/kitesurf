// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The proxy envelope, handler and client without a browser or a network: a fake upstream stands
// in for the real fetch.

import { expect, test } from "@playwright/test";
import { createProxyOutbound } from "../src/proxy/client.ts";
import { handleProxyRequest, type ProxyOptions } from "../src/proxy/handler.ts";
import {
  H_ERROR,
  PROXY_PATH,
  decodePairs,
  encodePairs,
  unwrapResponse,
  wrapRequest,
} from "../src/proxy/envelope.ts";

type Upstream = (url: string, init: RequestInit) => Promise<Response>;

const BASE = "https://proxy.example";

/** A transport that hands the wrapped request straight to the handler. */
function through(upstream: Upstream, options: ProxyOptions = {}) {
  return (url: string, init: RequestInit): Promise<Response> =>
    handleProxyRequest(new Request(url, init), { allowPrivate: true, fetch: upstream, ...options });
}

function allBytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(1024));
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  return bytes;
}

test.describe("fetch proxy envelope", () => {
  test("header pairs survive non-ASCII values and repeats", () => {
    const pairs = [
      ["x-a", "café ☃"],
      ["x-a", "second"],
      ["cookie", "a=1; b=2"],
    ] as const;
    const wire = encodePairs(pairs);
    expect(wire).toMatch(/^[\x20-\x7e]*$/);
    expect(decodePairs(wire)).toEqual(pairs.map((p) => [...p]));
    expect(() => decodePairs('{"not":"an array"}')).toThrow();
    expect(() => decodePairs("[[1,2]]")).toThrow();
  });

  test("request round trip keeps forbidden headers, method and a binary body", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const upstream: Upstream = async (url, init) => {
      seen = { url, init };
      return new Response("ok");
    };
    const request = new Request("https://target.example/p?q=1", {
      method: "POST",
      headers: { "x-custom": "yes", "content-type": "application/x-test" },
      body: allBytes(),
    });
    // The Request constructor of a browser would drop these; Node's does not, as workerd's.
    request.headers.set("cookie", "a=1");
    request.headers.append("cookie", "b=2");
    request.headers.set("user-agent", "Engine/1.0");
    request.headers.set("referer", "https://referrer.example/");
    request.headers.set("accept-encoding", "gzip");
    const wrapped = await wrapRequest(BASE, request);
    expect(wrapped.url).toBe(BASE + PROXY_PATH);
    expect(wrapped.init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
    const reply = await through(upstream)(wrapped.url, wrapped.init);
    expect(unwrapResponse(reply).status).toBe(200);
    expect(seen!.url).toBe("https://target.example/p?q=1");
    expect(seen!.init.method).toBe("POST");
    expect(seen!.init.redirect).toBe("manual");
    const headers = seen!.init.headers as Headers;
    expect(headers.get("cookie")).toBe("a=1; b=2");
    expect(headers.get("user-agent")).toBe("Engine/1.0");
    expect(headers.get("referer")).toBe("https://referrer.example/");
    expect(headers.get("x-custom")).toBe("yes");
    expect(headers.has("accept-encoding")).toBe(false);
    expect(new Uint8Array(seen!.init.body as ArrayBuffer)).toEqual(allBytes());
  });

  test("response round trip keeps status, several set-cookie, location and a binary body", async () => {
    const upstream: Upstream = async () => {
      const headers = new Headers({ location: "/next", "content-type": "image/png" });
      headers.append("set-cookie", "a=1; Path=/; HttpOnly");
      headers.append("set-cookie", "b=2; Path=/; Expires=Wed, 21 Oct 2037 07:28:00 GMT");
      headers.append("set-cookie", "c=é; Path=/");
      headers.set("content-encoding", "gzip");
      return new Response(allBytes(), { status: 302, statusText: "Found é", headers });
    };
    const outbound = createProxyOutbound({ proxyUrl: BASE, fetch: through(upstream) });
    const response = await outbound.fetch(new Request("https://target.example/"));
    expect(response.status).toBe(302);
    expect(response.statusText).toBe("Found é");
    expect(response.headers.get("location")).toBe("/next");
    expect(response.headers.has("content-encoding")).toBe(false);
    expect(response.headers.getSetCookie()).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Path=/; Expires=Wed, 21 Oct 2037 07:28:00 GMT",
      "c=é; Path=/",
    ]);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(allBytes());
  });

  test("a null-body status carries no body", async () => {
    const outbound = createProxyOutbound({
      proxyUrl: BASE,
      fetch: through(async () => new Response(null, { status: 304 })),
    });
    const response = await outbound.fetch(new Request("https://target.example/"));
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
  });

  test("private and non-http targets are refused unless allowed", async () => {
    let called = false;
    const upstream: Upstream = async () => {
      called = true;
      return new Response("secret");
    };
    for (const target of [
      "http://127.0.0.1:1/",
      "http://localhost/",
      "http://10.1.2.3/",
      "http://[::1]/",
    ]) {
      const wrapped = await wrapRequest(BASE, new Request(target));
      const reply = await through(upstream, { allowPrivate: false })(wrapped.url, wrapped.init);
      expect(reply.status).toBe(403);
      expect(reply.headers.get(H_ERROR)).toContain("private-network");
      await expect(
        createProxyOutbound({
          proxyUrl: BASE,
          fetch: through(upstream, { allowPrivate: false }),
        }).fetch(new Request(target)),
      ).rejects.toThrow(/private-network/);
    }
    const ftp = await wrapRequest(BASE, new Request("https://target.example/"));
    ftp.init.headers = new Headers(ftp.init.headers as Headers);
    (ftp.init.headers as Headers).set("x-ks-url", "ftp://target.example/");
    expect((await through(upstream)(ftp.url, ftp.init)).status).toBe(403);
    expect(called).toBe(false);
    const allowed = await wrapRequest(BASE, new Request("http://127.0.0.1:1/"));
    expect(unwrapResponse(await through(upstream)(allowed.url, allowed.init)).status).toBe(200);
    expect(called).toBe(true);
  });

  test("a stalled upstream ends at the headers deadline", async () => {
    const upstream: Upstream = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const wrapped = await wrapRequest(BASE, new Request("https://target.example/"));
    const reply = await through(upstream, { headersTimeoutMs: 50 })(wrapped.url, wrapped.init);
    expect(reply.status).toBe(504);
    expect(reply.headers.get(H_ERROR)).toContain("headers deadline");
  });

  test("a stalled body is cut at the body deadline and the upstream is aborted", async () => {
    let upstreamSignal: AbortSignal | null | undefined;
    const upstream: Upstream = async (_url, init) => {
      upstreamSignal = init.signal;
      return new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
    };
    const wrapped = await wrapRequest(BASE, new Request("https://target.example/"));
    const reply = await through(upstream, { bodyTimeoutMs: 50 })(wrapped.url, wrapped.init);
    const { body } = unwrapResponse(reply);
    await expect(body!.getReader().read()).rejects.toThrow(/body deadline/);
    expect(upstreamSignal?.aborted).toBe(true);
  });

  test("the body cap and a reader cancel both abort the upstream", async () => {
    let signals: AbortSignal[] = [];
    const upstream: Upstream = async (_url, init) => {
      signals.push(init.signal!);
      return new Response(new Uint8Array(100));
    };
    const wrapped = await wrapRequest(BASE, new Request("https://target.example/"));
    const capped = await through(upstream, { maxBodyBytes: 10 })(wrapped.url, wrapped.init);
    await expect(unwrapResponse(capped).body!.getReader().read()).rejects.toThrow(/exceeds/);
    const cancelled = await through(upstream)(wrapped.url, wrapped.init);
    await unwrapResponse(cancelled).body!.cancel();
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });
});
