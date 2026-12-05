// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Favicons for the demo's bookmarks and tab, fetched through the demo's own fetch proxy so no
// third-party icon service sees what is browsed. An origin's icon is its /favicon.ico, else the
// first <link rel=icon> on its home page. Icons are kept as data URLs in localStorage for a day.

import { createProxyOutbound } from "../proxy/client.ts";

const MAX_ICON_BYTES = 64 * 1024;
const MAX_PAGE_BYTES = 512 * 1024;
const CACHE_PREFIX = "kiteloop:favicon:";
const CACHE_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 4;

const proxy = createProxyOutbound({ proxyUrl: location.origin, headersTimeoutMs: TIMEOUT_MS });
const inFlight = new Map<string, Promise<string | undefined>>();

interface CachedIcon {
  at: number;
  icon: string | null;
}

const readCache = (origin: string): string | null | undefined => {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + origin);
    if (!raw) return undefined;
    const cached = JSON.parse(raw) as CachedIcon;
    return Date.now() - cached.at < CACHE_MS ? cached.icon : undefined;
  } catch {
    return undefined;
  }
};

const writeCache = (origin: string, icon: string | null): void => {
  try {
    localStorage.setItem(CACHE_PREFIX + origin, JSON.stringify({ at: Date.now(), icon }));
  } catch {
    // Storage is full or off; the icon is simply fetched again next time.
  }
};

// Reads at most `limit` bytes; a longer body is cancelled and treated as missing.
const readCapped = async function (response: Response, limit: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

interface Fetched {
  response: Response;
  url: string;
}

// The proxy hands redirects back unfollowed, so follow a few here (www.rust-lang.org → apex).
const get = async function (url: string): Promise<Fetched> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hops = 0; ; hops++) {
    const response = await proxy.fetch(new Request(url, { signal }));
    const location = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !location || hops === MAX_REDIRECTS) {
      return { response, url };
    }
    await response.body?.cancel().catch(() => undefined);
    url = new URL(location, url).href;
  }
};

// An image response as a data URL; anything else (an HTML 404 page, say) is not an icon.
const fetchIcon = async function (url: string): Promise<string | null> {
  const { response } = await get(url);
  const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!response.ok || !type.startsWith("image/")) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readCapped(response, MAX_ICON_BYTES);
  if (!bytes || bytes.byteLength === 0) return null;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${type};base64,${btoa(binary)}`;
};

// The first icon the home page links to, resolved against the page.
const linkedIcon = async function (origin: string): Promise<string | null> {
  const { response, url } = await get(origin + "/");
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !type.includes("html")) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readCapped(response, MAX_PAGE_BYTES);
  if (!bytes) return null;
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
  const href = doc.querySelector('link[rel~="icon" i]')?.getAttribute("href");
  return href ? new URL(href, url).href : null;
};

const resolve = async function (origin: string, hint?: string): Promise<string | undefined> {
  const cached = readCache(origin);
  if (cached !== undefined) return cached ?? undefined;
  let icon: string | null = null;
  for (const candidate of [hint, `${origin}/favicon.ico`]) {
    if (!candidate || icon) continue;
    icon = await fetchIcon(candidate).catch(() => null);
  }
  if (!icon && !hint) {
    const linked = await linkedIcon(origin).catch(() => null);
    if (linked) icon = await fetchIcon(linked).catch(() => null);
  }
  writeCache(origin, icon);
  return icon ?? undefined;
};

/**
 * A data URL for the icon of the site at `pageUrl`, or undefined if it has none we can show.
 * `hint` is an icon URL the page itself names, tried first.
 */
export function faviconFor(pageUrl: string, hint?: string): Promise<string | undefined> {
  const parsed = URL.parse(pageUrl);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Promise.resolve(undefined);
  }
  const origin = parsed.origin;
  let pending = inFlight.get(origin);
  if (!pending) {
    pending = resolve(origin, hint);
    inFlight.set(origin, pending);
  }
  return pending;
}
