// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The proxy envelope, handler and client without a browser or a network: a fake upstream stands
// in for the real fetch.

import { expect, test } from "@playwright/test";
import { UnguardedRequest, UnguardedResponse, createProxyOutbound } from "../src/proxy/client.ts";
import { handleProxyRequest, type ProxyOptions } from "../src/proxy/handler.ts";
import {
  H_ERROR,
  PROXY_PATH,
  decodePairs,
  encodePairs,
  envelopeResponseHeaders,
  upstreamRequestHeaders,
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

const ORIGIN = "https://app.example";
const POST = { method: "POST", body: "x" };

/** A wrapped request carrying the headers a browser would add. */
async function gated(
  extra: Record<string, string>,
  target = "https://target.example/",
  init?: RequestInit,
) {
  const wrapped = await wrapRequest(BASE, new Request(target, init));
  const headers = new Headers(wrapped.init.headers as Headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return { url: wrapped.url, init: { ...wrapped.init, headers } };
}

test.describe("fetch proxy gating", () => {
  const ok: Upstream = async () => new Response("ok");

  test("a request needs an allowed Origin and the bearer token", async () => {
    const options: ProxyOptions = { allowOrigin: [ORIGIN], token: "s3cret", allowPrivate: false };
    const good = await gated({ origin: ORIGIN, authorization: "Bearer s3cret" });
    const reply = await through(ok, options)(good.url, good.init);
    expect(unwrapResponse(reply).status).toBe(200);
    expect(reply.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const cases: [Record<string, string>, number][] = [
      [{ authorization: "Bearer s3cret" }, 403],
      [{ origin: "https://evil.example", authorization: "Bearer s3cret" }, 403],
      [{ origin: ORIGIN }, 401],
      [{ origin: ORIGIN, authorization: "Bearer wrong" }, 401],
      [{ origin: ORIGIN, authorization: "s3cret" }, 401],
    ];
    for (const [headers, status] of cases) {
      const bad = await gated(headers);
      const refused = await through(ok, options)(bad.url, bad.init);
      expect(refused.status, JSON.stringify(headers)).toBe(status);
      expect(refused.headers.has("access-control-allow-origin") && status === 403).toBe(false);
    }
  });

  test("the preflight needs the origin and allows the authorization header", async () => {
    const options: ProxyOptions = { allowOrigin: [ORIGIN], token: "s3cret" };
    const preflight = (origin?: string) =>
      handleProxyRequest(
        new Request(BASE + PROXY_PATH, { method: "OPTIONS", headers: origin ? { origin } : {} }),
        options,
      );
    const reply = await preflight(ORIGIN);
    expect(reply.status).toBe(204);
    expect(reply.headers.get("access-control-allow-headers")).toContain("authorization");
    expect((await preflight("https://evil.example")).status).toBe(403);
    expect((await preflight()).status).toBe(403);
  });

  test("the client sends its token", async () => {
    let seen: Headers | undefined;
    const outbound = createProxyOutbound({
      proxyUrl: BASE,
      token: "s3cret",
      fetch: async (_url, init) => {
        seen = init.headers as Headers;
        return through(ok)(_url, init);
      },
    });
    await outbound.fetch(new Request("https://target.example/"));
    expect(seen?.get("authorization")).toBe("Bearer s3cret");
  });

  test("only the listed methods are proxied", async () => {
    let called = false;
    const upstream: Upstream = async () => {
      called = true;
      return new Response("ok");
    };
    for (const method of ["TRACE", "CONNECT", "PROPFIND"]) {
      const wrapped = await wrapRequest(BASE, new Request("https://target.example/"));
      const headers = new Headers(wrapped.init.headers as Headers);
      headers.set("x-ks-method", method);
      const reply = await through(upstream)(wrapped.url, { ...wrapped.init, headers });
      expect(reply.status, method).toBe(405);
    }
    expect(called).toBe(false);
    for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const wrapped = await wrapRequest(
        BASE,
        new Request("https://target.example/", { method, body: method === "OPTIONS" ? null : "x" }),
      );
      expect(unwrapResponse(await through(upstream)(wrapped.url, wrapped.init)).status).toBe(200);
    }
  });

  test("a target on the proxy's own host is refused", async () => {
    const wrapped = await wrapRequest(BASE, new Request("https://proxy.example/__ks_proxy"));
    const reply = await through(ok, { selfHost: "proxy.example" })(wrapped.url, wrapped.init);
    expect(reply.status).toBe(403);
    expect(reply.headers.get(H_ERROR)).toContain("itself");
  });

  test("the rate limit hook can refuse", async () => {
    const wrapped = await wrapRequest(BASE, new Request("https://target.example/"));
    const reply = await through(ok, { admit: async () => false })(wrapped.url, wrapped.init);
    expect(reply.status).toBe(429);
  });

  test("upstream failure detail goes to the log, not to the client", async () => {
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      const wrapped = await wrapRequest(BASE, new Request("https://target.example/"));
      const reply = await through(async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:80");
      })(wrapped.url, wrapped.init);
      expect(reply.status).toBe(502);
      expect(reply.headers.get(H_ERROR)).not.toContain("10.0.0.5");
      expect(logged.join("\n")).toContain("10.0.0.5");
    } finally {
      console.warn = warn;
    }
  });

  test("a resolver sees a name without brackets and is skipped for IP literals", async () => {
    const asked: string[] = [];
    const resolve = async (host: string): Promise<string[]> => {
      asked.push(host);
      return host === "rebind.example" ? ["10.0.0.1"] : ["93.184.216.34"];
    };
    const run = async (target: string) => {
      const wrapped = await wrapRequest(BASE, new Request(target));
      return await through(ok, { allowPrivate: false, resolve })(wrapped.url, wrapped.init);
    };
    expect((await run("https://rebind.example/")).status).toBe(403);
    expect((await run("https://fine.example/")).status).toBe(200);
    expect((await run("https://[2606:4700:4700::1111]/")).status).toBe(200);
    expect((await run("https://8.8.8.8/")).status).toBe(200);
    expect((await run("https://[::1]/")).status).toBe(403);
    expect(asked).toEqual(["rebind.example", "fine.example"]);
  });
});

test.describe("fetch proxy request body", () => {
  const ok: Upstream = async () => new Response("ok");

  test("a declared oversize body is refused before it is read", async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(new Uint8Array(100));
        },
      },
      { highWaterMark: 0 },
    );
    const wrapped = await gated({ "content-length": "1000" }, undefined, POST);
    const reply = await handleProxyRequest(
      new Request(wrapped.url, { ...wrapped.init, body, duplex: "half" } as RequestInit),
      { allowPrivate: true, fetch: ok, maxBodyBytes: 10 },
    );
    expect(reply.status).toBe(413);
    expect(pulled).toBe(false);
  });

  test("an undeclared oversize body stops at the cap", async () => {
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks++;
        controller.enqueue(new Uint8Array(100));
      },
    });
    const wrapped = await gated({}, undefined, POST);
    const reply = await handleProxyRequest(
      new Request(wrapped.url, { ...wrapped.init, body, duplex: "half" } as RequestInit),
      { allowPrivate: true, fetch: ok, maxBodyBytes: 250 },
    );
    expect(reply.status).toBe(413);
    expect(chunks).toBeLessThan(10);
  });

  test("a stalled request body ends at its deadline", async () => {
    const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    const wrapped = await gated({}, undefined, POST);
    const reply = await handleProxyRequest(
      new Request(wrapped.url, { ...wrapped.init, body, duplex: "half" } as RequestInit),
      { allowPrivate: true, fetch: ok, requestBodyTimeoutMs: 50 },
    );
    expect(reply.status).toBe(408);
  });
});

test.describe("fetch proxy headers", () => {
  test("content-length survives unless the upstream was encoded", () => {
    const plain = new Headers({ "content-length": "5", "content-type": "text/plain" });
    expect(envelopeResponseHeaders(plain).map(([n]) => n)).toContain("content-length");
    const gzip = new Headers({ "content-length": "5", "content-encoding": "gzip" });
    const names = envelopeResponseHeaders(gzip).map(([n]) => n);
    expect(names).not.toContain("content-length");
    expect(names).not.toContain("content-encoding");
    const identity = new Headers({ "content-length": "5", "content-encoding": "identity" });
    expect(envelopeResponseHeaders(identity).map(([n]) => n)).toContain("content-length");
  });

  test("a range request asks for the identity encoding", () => {
    const ranged = upstreamRequestHeaders([
      ["range", "bytes=0-9"],
      ["accept-encoding", "gzip, br"],
    ]);
    expect(ranged.get("accept-encoding")).toBe("identity");
    expect(upstreamRequestHeaders([["accept-encoding", "gzip"]]).has("accept-encoding")).toBe(
      false,
    );
  });

  test("a malformed envelope cancels the proxy response body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel: () => void (cancelled = true),
    });
    const bad = new Response(body, {
      headers: { "x-ks-status": "200", "x-ks-headers": "{not json" },
    });
    expect(() => unwrapResponse(bad)).toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelled).toBe(true);
  });
});

test.describe("unguarded request and response", () => {
  test("automatic content types survive", async () => {
    const form = new FormData();
    form.set("a", "1");
    const cases: [BodyInit, RegExp][] = [
      ["text", /^text\/plain;charset=UTF-8$/],
      [new URLSearchParams({ a: "1" }), /^application\/x-www-form-urlencoded/],
      [form, /^multipart\/form-data; boundary=/],
      [new Blob(["x"], { type: "image/png" }), /^image\/png$/],
    ];
    for (const [body, type] of cases) {
      const request = new UnguardedRequest("https://target.example/", { method: "POST", body });
      expect(request.headers.get("content-type")).toMatch(type);
    }
    const explicit = new UnguardedRequest("https://target.example/", {
      method: "POST",
      body: "x",
      headers: { "content-type": "application/json", "x-a": "1" },
    });
    expect(explicit.headers.get("content-type")).toBe("application/json");
    expect(explicit.headers.get("x-a")).toBe("1");
  });

  test("a stream body defaults to half duplex", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed"));
        controller.close();
      },
    });
    const request = new UnguardedRequest("https://target.example/", { method: "POST", body });
    expect(await request.text()).toBe("streamed");
  });

  test("clone keeps the referrer, referrer policy and headers", async () => {
    const request = new UnguardedRequest("https://target.example/", {
      method: "POST",
      body: "x",
      headers: { "x-a": "1" },
      referrer: "",
      referrerPolicy: "no-referrer",
    });
    request.headers.set("x-b", "2");
    const copy = request.clone();
    expect(copy).toBeInstanceOf(UnguardedRequest);
    expect(copy.referrer).toBe(request.referrer);
    expect(copy.referrerPolicy).toBe("no-referrer");
    expect(copy.headers.get("x-b")).toBe("2");
    expect(copy.clone().headers.get("x-b")).toBe("2");
    expect(await copy.text()).toBe("x");
  });

  test("a response reports its URL and a blob follows the content type", async () => {
    const response = new UnguardedResponse(
      new Blob(["abc"]).stream(),
      { status: 200 },
      new Headers({ "content-type": "image/png", "set-cookie": "a=1" }),
      "https://target.example/img",
    );
    expect(response.url).toBe("https://target.example/img");
    expect(response.headers.get("set-cookie")).toBe("a=1");
    const copy = response.clone();
    expect(copy.url).toBe("https://target.example/img");
    expect((await response.blob()).type).toBe("image/png");
    const outbound = createProxyOutbound({
      proxyUrl: BASE,
      fetch: through(async () => new Response("x", { headers: { "content-type": "text/html" } })),
    });
    const viaProxy = await outbound.fetch(new Request("https://target.example/page"));
    expect(viaProxy.url).toBe("https://target.example/page");
    expect((await viaProxy.blob()).type).toBe("text/html");
  });
});
