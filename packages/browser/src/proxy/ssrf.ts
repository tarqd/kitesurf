// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The proxy's target classifier. It is stricter than the engine's Private Network Access check:
// only a global unicast address passes, so every IANA special-purpose range (loopback, private,
// shared, link-local, documentation, benchmarking, multicast, reserved) is refused, and an IPv6
// address that embeds an IPv4 one is judged by the IPv4 address inside it.

type Cidr4 = readonly [string, number];

// IANA IPv4 Special-Purpose Address Registry, plus multicast and the reserved class E block.
const SPECIAL_V4: readonly Cidr4[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function v4ToNumber(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

const SPECIAL_V4_RANGES = SPECIAL_V4.map(([base, bits]) => {
  const start = v4ToNumber(base) ?? 0;
  return [start, start + 2 ** (32 - bits) - 1] as const;
});

function v4Refusal(value: number): string | null {
  for (const [start, end] of SPECIAL_V4_RANGES) {
    if (value >= start && value <= end) return "is in an IPv4 special-purpose range";
  }
  return null;
}

/** Eight 16-bit groups of an IPv6 text address, or null when it does not parse. */
function parseV6(text: string): number[] | null {
  const address = text.split("%")[0] ?? "";
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    const pieces = part.split(":");
    for (const [i, piece] of pieces.entries()) {
      if (i === pieces.length - 1 && piece.includes(".")) {
        const v4 = v4ToNumber(piece);
        if (v4 === null) return null;
        groups.push(Math.floor(v4 / 65536), v4 % 65536);
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        groups.push(Number.parseInt(piece, 16));
      } else return null;
    }
    return groups;
  };
  const head = toGroups(halves[0] ?? "");
  const tail = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function embeddedV4(g: readonly number[]): number | null {
  const low = (g[6] ?? 0) * 65536 + (g[7] ?? 0);
  const zeros = (from: number, to: number): boolean => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 6)) return low; // ::/96 IPv4-compatible, also :: and ::1
  if (zeros(0, 5) && g[5] === 0xffff) return low; // ::ffff:0:0/96 IPv4-mapped
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return low; // ::ffff:0:0:0/96 SIIT
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return low; // 64:ff9b::/96 NAT64
  if (g[0] === 0x2002) return (g[1] ?? 0) * 65536 + (g[2] ?? 0); // 2002::/16 6to4
  return null;
}

function v6Refusal(g: readonly number[]): string | null {
  const [first = 0, second = 0] = g;
  if ((first & 0xe000) !== 0x2000) return "is not in the IPv6 global unicast block 2000::/3";
  // Special-purpose ranges inside 2000::/3: 2001::/23 (protocol assignments, Teredo, ORCHID,
  // benchmarking), 2001:db8::/32 and 3fff::/20 (documentation).
  const special =
    (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) ||
    (first === 0x3fff && second < 0x1000);
  return special ? "is in an IPv6 special-purpose range" : null;
}

/** Why an IP literal (no brackets) is not a global unicast address, or null when it is. */
export function addressRefusal(ip: string): string | null {
  const v4 = v4ToNumber(ip);
  if (v4 !== null) return v4Refusal(v4);
  const groups = parseV6(ip);
  if (!groups) return "is not a valid IP address";
  if (ip.includes("%")) return "has an IPv6 zone";
  const inner = embeddedV4(groups);
  if (inner !== null) return v4Refusal(inner) ?? null;
  // 64:ff9b:1::/48 local-use NAT64 and everything else outside 2000::/3 falls to this check.
  return v6Refusal(groups);
}

// Names that never reach the public internet.
const RESERVED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];

/** Why a URL's host is refused, or null: IP literals must be global unicast, names must be
 *  dotted and outside the reserved suffixes. A public name can still resolve to a private
 *  address; the caller checks that where it can resolve. */
export function hostRefusal(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (host.startsWith("[") || v4ToNumber(host) !== null) {
    const why = addressRefusal(literal);
    return why ? `${host} ${why}` : null;
  }
  if (host === "" || host === "localhost" || !host.includes(".")) {
    return `${host || "(empty host)"} is not a public host name`;
  }
  if (RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return `${host} is in a reserved name space`;
  }
  return null;
}

/** Whether the URL's host is an IP literal, which needs no DNS lookup. */
export function isIpLiteral(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, "");
  return host.startsWith("[") || v4ToNumber(host) !== null;
}
