// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The proxy's SSRF classifier: only a global unicast address passes, whatever form it is
// written in.

import { expect, test } from "@playwright/test";
import { targetRefusal } from "../src/proxy/handler.ts";
import { addressRefusal } from "../src/proxy/ssrf.ts";

const REFUSED = [
  // IPv4 special-purpose space, in every spelling the URL parser normalises.
  "http://169.254.169.254/",
  "http://2130706433/",
  "http://0x7f.1/",
  "http://017700000001/",
  "http://127.1/",
  "http://0/",
  "http://0.0.0.0/",
  "http://10.1.2.3/",
  "http://172.16.0.1/",
  "http://192.168.1.1/",
  "http://192.0.0.192/",
  "http://192.0.2.1/",
  "http://192.88.99.1/",
  "http://198.18.0.1/",
  "http://198.51.100.1/",
  "http://203.0.113.1/",
  "http://100.64.0.1/",
  "http://100.100.100.200/",
  "http://224.0.0.1/",
  "http://240.0.0.1/",
  "http://255.255.255.255/",
  "http://①②⑦.0.0.1/",
  "http://127。0。0。1/",
  // Names that are not public.
  "http://localhost./",
  "http://LOCALHOST/",
  "http://a.localhost./",
  "http://printer.local/",
  "http://db.internal/",
  "http://intranet/",
  // IPv6 outside 2000::/3 or special-purpose inside it.
  "http://[::]/",
  "http://[::1]/",
  "http://[fd00:ec2::254]/",
  "http://[fe80::1]/",
  "http://[fec0::1]/",
  "http://[ff02::1]/",
  "http://[2001:db8::1]/",
  "http://[2001::1]/",
  "http://[2001:1::1]/",
  "http://[3fff::1]/",
  "http://[64:ff9b:1::1]/",
  // IPv6 forms that embed an IPv4 address: the inner address decides.
  "http://[::ffff:127.0.0.1]/",
  "http://[0:0:0:0:0:ffff:7f00:1]/",
  "http://[::127.0.0.1]/",
  "http://[::ffff:0:127.0.0.1]/",
  "http://[64:ff9b::169.254.169.254]/",
  "http://[2002:7f00:1::]/",
  "http://[2002:a9fe:a9fe::]/",
  // Schemes the proxy does not carry.
  "file:///etc/passwd",
  "data:,x",
  "ftp://example.com/",
  "http://user:pass@example.com/",
];

const ALLOWED = [
  "http://example.com/",
  "http://8.8.8.8/",
  "http://1.1.1.1/",
  "http://172.32.0.1/",
  "http://100.128.0.1/",
  "http://[2606:4700:4700::1111]/",
  "http://[2001:4860:4860::8888]/",
  "http://[2001:200::1]/",
  "http://[::ffff:8.8.8.8]/",
  "http://[64:ff9b::808:808]/",
  "http://[2002:808:808::]/",
  "https://sub.example.co.uk:8443/path?q=1",
];

test.describe("proxy SSRF classifier", () => {
  for (const url of REFUSED) {
    test(`refuses ${url}`, () => {
      expect(targetRefusal(new URL(url), false)).not.toBeNull();
    });
  }

  for (const url of ALLOWED) {
    test(`allows ${url}`, () => {
      expect(targetRefusal(new URL(url), false)).toBeNull();
    });
  }

  test("allowPrivate lifts the address check but not the scheme check", () => {
    expect(targetRefusal(new URL("http://127.0.0.1:8080/"), true)).toBeNull();
    expect(targetRefusal(new URL("file:///etc/passwd"), true)).not.toBeNull();
  });

  test("the proxy's own host is refused, with or without a default port", () => {
    expect(targetRefusal(new URL("https://proxy.example/x"), false, "proxy.example")).toContain(
      "itself",
    );
    expect(
      targetRefusal(new URL("http://proxy.example:8787/"), true, "proxy.example:8787"),
    ).toContain("itself");
    expect(targetRefusal(new URL("https://other.example/"), false, "proxy.example")).toBeNull();
  });

  test("a resolved address is judged by the same table", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "::1", "fe80::1", "::ffff:10.0.0.1", "not an ip"]) {
      expect(addressRefusal(ip), ip).not.toBeNull();
    }
    for (const ip of ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(addressRefusal(ip), ip).toBeNull();
    }
  });
});
