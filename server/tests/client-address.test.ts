/**
 * server/tests/client-address.test.ts
 *
 * LAUNCH-01: address parsing, the CIDR matcher (IPv4 and IPv6) and which
 * address a request is attributed to behind trusted / untrusted proxies.
 */
import { describe, expect, it } from "vitest";
import {
  addressLimitKey,
  cidrContains,
  clientAddressConfigFromEnv,
  createCidrMatcher,
  DEFAULT_TRUSTED_PROXY_CIDRS,
  formatIp,
  normalizeIp,
  parseCidr,
  parseIp,
  resolveClientAddress,
  type ClientAddressConfig,
} from "../src/clientAddress";

describe("parseIp / normalizeIp", () => {
  it("reads IPv4", () => {
    expect(normalizeIp("192.168.1.20")).toBe("192.168.1.20");
    expect(normalizeIp(" 8.8.8.8 ")).toBe("8.8.8.8");
    expect(normalizeIp("0.0.0.0")).toBe("0.0.0.0");
    expect(normalizeIp("255.255.255.255")).toBe("255.255.255.255");
  });

  it("refuses malformed IPv4", () => {
    for (const bad of ["256.1.1.1", "1.2.3", "1.2.3.4.5", "1.2.3.-4", "01.2.3.4", "1.2.3.4/8", "a.b.c.d", ""]) {
      expect(normalizeIp(bad), bad).toBeNull();
    }
  });

  it("reads IPv6 and writes it in RFC 5952 form", () => {
    expect(normalizeIp("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe("2001:db8::1");
    expect(normalizeIp("2001:DB8::1")).toBe("2001:db8::1");
    expect(normalizeIp("::")).toBe("::");
    expect(normalizeIp("::1")).toBe("::1");
    expect(normalizeIp("fe80::")).toBe("fe80::");
    expect(normalizeIp("1:2:3:4:5:6:7:8")).toBe("1:2:3:4:5:6:7:8");
    // A single zero group is not shortened; the longest run (first on a tie) is.
    expect(normalizeIp("2001:db8:0:1:1:1:1:1")).toBe("2001:db8:0:1:1:1:1:1");
    expect(normalizeIp("2001:0:0:1:0:0:0:1")).toBe("2001:0:0:1::1");
    expect(normalizeIp("2001:db8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1");
  });

  it("refuses malformed IPv6", () => {
    for (const bad of ["1::2::3", "12345::", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7", ":1:2:3:4:5:6:7", "::g", "1:2:3:4:5:6:7::8", ":::"]) {
      expect(normalizeIp(bad), bad).toBeNull();
    }
  });

  it("treats IPv4-mapped IPv6 as the IPv4 address", () => {
    expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeIp("::FFFF:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("::ffff:a00:1")).toBe("10.0.0.1");
    expect(normalizeIp("0:0:0:0:0:ffff:192.168.0.1")).toBe("192.168.0.1");
    // IPv4-compatible (no ffff) is a different, IPv6 address.
    expect(normalizeIp("::1.2.3.4")).toBe("::102:304");
    expect(normalizeIp("::ffff:1.2.3.256")).toBeNull();
  });

  it("strips brackets, ports and zones", () => {
    expect(normalizeIp("[2001:db8::1]")).toBe("2001:db8::1");
    expect(normalizeIp("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(normalizeIp("203.0.113.9:51234")).toBe("203.0.113.9");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
  });

  it("is null for non-strings and absurd lengths", () => {
    expect(parseIp(undefined)).toBeNull();
    expect(parseIp(null)).toBeNull();
    expect(parseIp("1".repeat(100))).toBeNull();
  });
});

describe("CIDR matching", () => {
  const contains = (cidr: string, addr: string) => cidrContains(parseCidr(cidr)!, parseIp(addr)!);

  it("matches IPv4 ranges on and off octet boundaries", () => {
    expect(contains("10.0.0.0/8", "10.255.1.2")).toBe(true);
    expect(contains("10.0.0.0/8", "11.0.0.1")).toBe(false);
    expect(contains("172.16.0.0/12", "172.31.255.255")).toBe(true);
    expect(contains("172.16.0.0/12", "172.32.0.0")).toBe(false);
    expect(contains("172.16.0.0/12", "172.15.255.255")).toBe(false);
    expect(contains("192.0.2.128/25", "192.0.2.200")).toBe(true);
    expect(contains("192.0.2.128/25", "192.0.2.127")).toBe(false);
  });

  it("handles /0, /32 and bare addresses", () => {
    expect(contains("0.0.0.0/0", "203.0.113.7")).toBe(true);
    expect(contains("203.0.113.7/32", "203.0.113.7")).toBe(true);
    expect(contains("203.0.113.7/32", "203.0.113.8")).toBe(false);
    expect(contains("203.0.113.7", "203.0.113.7")).toBe(true);
    // An IPv4 /0 is all of IPv4, not all of IPv6.
    expect(contains("0.0.0.0/0", "2001:db8::1")).toBe(false);
  });

  it("matches IPv6 ranges, including odd prefixes", () => {
    expect(contains("2001:db8::/32", "2001:db8:ffff::1")).toBe(true);
    expect(contains("2001:db8::/32", "2001:db9::1")).toBe(false);
    expect(contains("fc00::/7", "fd12:3456::1")).toBe(true);
    expect(contains("fc00::/7", "fe00::1")).toBe(false);
    expect(contains("2001:db8::/127", "2001:db8::1")).toBe(true);
    expect(contains("2001:db8::/127", "2001:db8::2")).toBe(false);
    expect(contains("2001:db8::1/128", "2001:db8::1")).toBe(true);
    expect(contains("::/0", "2001:db8::1")).toBe(true);
    expect(contains("2400:cb00::/32", "2400:cb00:2049:1::a29f:1804")).toBe(true);
  });

  it("matches IPv4-mapped addresses against IPv4 ranges and vice versa", () => {
    expect(contains("10.0.0.0/8", "::ffff:10.1.2.3")).toBe(true);
    expect(contains("::ffff:10.0.0.0/104", "10.1.2.3")).toBe(true);
    expect(contains("::ffff:0:0/96", "8.8.8.8")).toBe(true);
  });

  it("ignores host bits below the prefix", () => {
    expect(contains("10.1.2.3/8", "10.9.9.9")).toBe(true);
    expect(contains("2001:db8::1/32", "2001:db8:1::")).toBe(true);
  });

  it("refuses entries that are not CIDRs", () => {
    for (const bad of ["10.0.0.0/33", "2001:db8::/129", "10.0.0.0/", "10.0.0.0/x", "nope", "1.2.3.4:80", "[::1]/128", "10.0.0.0/-1"]) {
      expect(parseCidr(bad), bad).toBeNull();
    }
  });

  it("builds a matcher from a list and rejects a bad entry", () => {
    const m = createCidrMatcher(" 10.0.0.0/8, 2001:db8::/32 ,, ");
    expect(m.cidrs).toHaveLength(2);
    expect(m.contains("10.2.3.4")).toBe(true);
    expect(m.contains("2001:db8::5")).toBe(true);
    expect(m.contains("8.8.8.8")).toBe(false);
    expect(m.contains("garbage")).toBe(false);
    expect(m.contains(undefined)).toBe(false);
    expect(() => createCidrMatcher("10.0.0.0/8,10.0.0.0/99")).toThrow(/10\.0\.0\.0\/99/);
  });

  it("trusts private ranges and loopback by default — nothing public", () => {
    const m = createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS);
    for (const addr of ["127.0.0.1", "10.244.1.7", "172.20.0.2", "192.168.1.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      expect(m.contains(addr), addr).toBe(true);
    }
    for (const addr of ["8.8.8.8", "172.32.0.1", "100.64.0.1", "2001:db8::1", "fe80::1", "::"]) {
      expect(m.contains(addr), addr).toBe(false);
    }
  });
});

describe("clientAddressConfigFromEnv", () => {
  it("uses the socket address when no header is set", () => {
    expect(clientAddressConfigFromEnv({}).header).toBeNull();
    expect(clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "  " }).header).toBeNull();
  });

  it("accepts the two headers, case-insensitively", () => {
    expect(clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "CF-Connecting-IP" }).header).toBe("cf-connecting-ip");
    expect(clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "x-forwarded-for" }).header).toBe("x-forwarded-for");
  });

  it("fails at boot on a header or CIDR it cannot use", () => {
    expect(() => clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "x-real-ip" })).toThrow(/CLIENT_IP_HEADER/);
    expect(() => clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "x-forwarded-for", TRUSTED_PROXY_CIDRS: "10.0.0.0/8,oops" }))
      .toThrow(/TRUSTED_PROXY_CIDRS.*oops/);
  });

  it("defaults the trusted proxies to private ranges + loopback", () => {
    const cfg = clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "cf-connecting-ip" });
    expect(cfg.trusted.cidrs).toHaveLength(DEFAULT_TRUSTED_PROXY_CIDRS.length);
    const custom = clientAddressConfigFromEnv({ CLIENT_IP_HEADER: "cf-connecting-ip", TRUSTED_PROXY_CIDRS: "10.244.0.0/16" });
    expect(custom.trusted.contains("10.244.3.3")).toBe(true);
    expect(custom.trusted.contains("192.168.1.1")).toBe(false);
  });
});

describe("resolveClientAddress", () => {
  const req = (peer: string | undefined, headers: Record<string, string | string[]> = {}) => ({
    socket: { remoteAddress: peer },
    headers,
  });
  const cfg = (header: "cf-connecting-ip" | "x-forwarded-for" | null, cidrs = "10.0.0.0/8,::1"): ClientAddressConfig => ({
    header,
    trusted: createCidrMatcher(cidrs),
  });

  it("uses the socket address when no header is configured, even from a trusted peer", () => {
    expect(resolveClientAddress(req("10.0.0.5", { "cf-connecting-ip": "1.2.3.4" }), cfg(null))).toBe("10.0.0.5");
    expect(resolveClientAddress(req("::ffff:203.0.113.4"), cfg(null))).toBe("203.0.113.4");
  });

  it("is empty when the request or its socket address is missing", () => {
    expect(resolveClientAddress(undefined, cfg(null))).toBe("");
    expect(resolveClientAddress({ headers: {} }, cfg("cf-connecting-ip"))).toBe("");
    expect(resolveClientAddress(req(undefined, { "cf-connecting-ip": "1.2.3.4" }), cfg("cf-connecting-ip"))).toBe("");
  });

  describe("cf-connecting-ip", () => {
    it("believes the header from a trusted peer", () => {
      expect(resolveClientAddress(req("10.244.0.9", { "cf-connecting-ip": "198.51.100.23" }), cfg("cf-connecting-ip"))).toBe("198.51.100.23");
      expect(resolveClientAddress(req("::ffff:10.0.0.2", { "cf-connecting-ip": "2001:DB8::7" }), cfg("cf-connecting-ip"))).toBe("2001:db8::7");
    });

    it("ignores the header from an untrusted peer (a forged header)", () => {
      expect(resolveClientAddress(req("203.0.113.66", { "cf-connecting-ip": "198.51.100.23" }), cfg("cf-connecting-ip"))).toBe("203.0.113.66");
    });

    it("falls back to the peer when the header is missing or junk", () => {
      expect(resolveClientAddress(req("10.0.0.2"), cfg("cf-connecting-ip"))).toBe("10.0.0.2");
      expect(resolveClientAddress(req("10.0.0.2", { "cf-connecting-ip": "not-an-ip" }), cfg("cf-connecting-ip"))).toBe("10.0.0.2");
    });

    it("does not read X-Forwarded-For in this mode", () => {
      expect(resolveClientAddress(req("10.0.0.2", { "x-forwarded-for": "198.51.100.1" }), cfg("cf-connecting-ip"))).toBe("10.0.0.2");
    });
  });

  describe("x-forwarded-for", () => {
    it("takes the right-most address that is not a trusted proxy", () => {
      // client 198.51.100.7 → Cloudflare (trusted here) → ingress 10.0.0.3 → pod
      const c = cfg("x-forwarded-for", "10.0.0.0/8,173.245.48.0/20");
      const r = req("10.0.0.3", { "x-forwarded-for": "198.51.100.7, 173.245.48.10" });
      expect(resolveClientAddress(r, c)).toBe("198.51.100.7");
    });

    it("ignores whatever the client wrote to the left of the real address", () => {
      const r = req("10.0.0.3", { "x-forwarded-for": "6.6.6.6, 1.1.1.1, 198.51.100.7" });
      expect(resolveClientAddress(r, cfg("x-forwarded-for"))).toBe("198.51.100.7");
    });

    it("ignores the header from an untrusted peer", () => {
      const r = req("198.51.100.99", { "x-forwarded-for": "1.2.3.4" });
      expect(resolveClientAddress(r, cfg("x-forwarded-for"))).toBe("198.51.100.99");
    });

    it("uses the left-most hop when every hop is trusted", () => {
      const r = req("10.0.0.3", { "x-forwarded-for": "10.1.1.1, 10.2.2.2" });
      expect(resolveClientAddress(r, cfg("x-forwarded-for"))).toBe("10.1.1.1");
    });

    it("stops at an unreadable hop and keeps the last good one", () => {
      const r = req("10.0.0.3", { "x-forwarded-for": "198.51.100.7, garbage, 10.9.9.9" });
      expect(resolveClientAddress(r, cfg("x-forwarded-for"))).toBe("10.9.9.9");
    });

    it("joins repeated headers and normalises each hop", () => {
      const r = req("::1", { "x-forwarded-for": ["::ffff:198.51.100.7", "[2001:db8::1]:443, 10.0.0.1"] });
      expect(resolveClientAddress(r, cfg("x-forwarded-for"))).toBe("2001:db8::1");
    });

    it("uses the peer when the header is empty", () => {
      expect(resolveClientAddress(req("10.0.0.3", { "x-forwarded-for": " , " }), cfg("x-forwarded-for"))).toBe("10.0.0.3");
    });
  });
});

describe("addressLimitKey", () => {
  it("keys IPv4 by address and IPv6 by its /64", () => {
    expect(addressLimitKey("198.51.100.7")).toBe("198.51.100.7");
    expect(addressLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(addressLimitKey("2001:db8:1:2::9")).toBe(addressLimitKey("2001:db8:1:2:ffff::1"));
    expect(addressLimitKey("2001:db8:1:3::9")).not.toBe(addressLimitKey("2001:db8:1:2::9"));
  });

  it("keeps unknown addresses in one bucket", () => {
    expect(addressLimitKey("")).toBe("unknown");
  });

  it("formats round-trip", () => {
    expect(formatIp(parseIp("2001:db8::")!)).toBe("2001:db8::");
  });
});
