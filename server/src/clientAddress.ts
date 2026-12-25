/**
 * server/src/clientAddress.ts
 *
 * The real address of the device behind a request (LAUNCH-01).
 *
 * In production the game server sits behind Cloudflare and the cluster's
 * ingress, so the TCP peer of every request is a proxy. A proxy header names
 * the real client, but anyone can send that header, so it is honoured only
 * when the TCP peer is a proxy we trust:
 *
 *   CLIENT_IP_HEADER     unset            → always the socket address
 *                        cf-connecting-ip → Cloudflare's single-address header
 *                        x-forwarded-for  → the right-most address in the
 *                                           chain that is not itself trusted
 *   TRUSTED_PROXY_CIDRS  comma list of IPv4/IPv6 CIDRs (or bare addresses).
 *                        Unset with a header set: private ranges + loopback.
 *
 * Addresses are compared as 16 bytes, so an IPv4-mapped IPv6 address
 * (`::ffff:10.0.0.1`, how Node reports IPv4 peers on a dual-stack socket) is
 * the same address as `10.0.0.1`, and is reported as `10.0.0.1`.
 *
 * Used by the matchmaking guards (per-address room-creation limit) and
 * GammaRoom.onAuth. No dependency: the CIDR matcher is below.
 */
import type { IncomingHttpHeaders } from "http";

// ── Parsing ────────────────────────────────────────────────────────────────

/** An address as 16 bytes; IPv4 is stored IPv4-mapped (::ffff:a.b.c.d). */
export type IpBytes = Uint8Array;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;

function parseIPv4Octets(text: string): number[] | null {
  const m = IPV4_RE.exec(text);
  if (!m) return null;
  const octets: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const part = m[i];
    // "010" is octal to some parsers and decimal to others: refuse it.
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function mapped(octets: number[]): IpBytes {
  const bytes = new Uint8Array(16);
  bytes[10] = 0xff;
  bytes[11] = 0xff;
  bytes.set(octets, 12);
  return bytes;
}

function parseIPv6(text: string): IpBytes | null {
  let body = text;
  const zone = body.indexOf("%");
  if (zone !== -1) body = body.slice(0, zone); // fe80::1%eth0
  if (!body.includes(":")) return null;

  // A trailing dotted quad is the last two groups (::ffff:1.2.3.4).
  const lastColon = body.lastIndexOf(":");
  const quad = body.slice(lastColon + 1);
  if (quad.includes(".")) {
    const o = parseIPv4Octets(quad);
    if (!o) return null;
    body = `${body.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }

  const halves = body.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!HEX_GROUP_RE.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !rest) return null;
  const count = head.length + rest.length;
  // With "::" at least one group is elided; without it all eight are spelt out.
  if (halves.length === 2 ? count > 7 : count !== 8) return null;
  const all = [...head, ...new Array<number>(8 - count).fill(0), ...rest];
  const bytes = new Uint8Array(16);
  all.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

/**
 * Parse an IPv4 or IPv6 address. Tolerates what proxies and Node put around
 * one: surrounding whitespace, `[v6]` brackets, a `:port` after an IPv4 or a
 * bracketed IPv6 address, and an IPv6 zone. Null when it is not an address.
 */
export function parseIp(raw: string | null | undefined): IpBytes | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text || text.length > 64) return null;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text);
  if (bracketed) return parseIPv6(bracketed[1]);
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(text);
  if (v4WithPort) text = v4WithPort[1];
  const octets = parseIPv4Octets(text);
  if (octets) return mapped(octets);
  return parseIPv6(text);
}

/** True for an IPv4 address (stored IPv4-mapped). */
export function isIPv4(bytes: IpBytes): boolean {
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** Canonical text: dotted IPv4 (mapped addresses too), RFC 5952 IPv6. */
export function formatIp(bytes: IpBytes): string {
  if (isIPv4(bytes)) return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  // Longest run of two or more zero groups (the first, on a tie) becomes "::".
  let bestStart = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLen).join(":")}`;
}

/** Parse and re-format an address; null when it is not one. */
export function normalizeIp(raw: string | null | undefined): string | null {
  const bytes = parseIp(raw);
  return bytes ? formatIp(bytes) : null;
}

// ── CIDR matching ──────────────────────────────────────────────────────────

export interface Cidr {
  bytes: IpBytes;
  /** Prefix length over all 128 bits (an IPv4 /8 is 104 here). */
  prefix: number;
}

/**
 * Parse `10.0.0.0/8`, `2001:db8::/32`, or a bare address (a single host).
 * Host bits set below the prefix are ignored (`10.1.2.3/8` is `10.0.0.0/8`).
 */
export function parseCidr(raw: string): Cidr | null {
  const text = raw.trim();
  const slash = text.indexOf("/");
  const addr = slash === -1 ? text : text.slice(0, slash);
  if (addr.includes("[") || /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(addr)) return null; // no ports in a CIDR
  const bytes = parseIp(addr);
  if (!bytes) return null;
  const v4 = isIPv4(bytes) && !addr.includes(":");
  const max = v4 ? 32 : 128;
  let prefix = max;
  if (slash !== -1) {
    const bits = text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(bits)) return null;
    prefix = Number(bits);
    if (prefix > max) return null;
  }
  return { bytes, prefix: v4 ? prefix + 96 : prefix };
}

/** True when `addr` is inside `cidr`. */
export function cidrContains(cidr: Cidr, addr: IpBytes): boolean {
  const full = cidr.prefix >> 3;
  for (let i = 0; i < full; i++) if (cidr.bytes[i] !== addr[i]) return false;
  const bits = cidr.prefix & 7;
  if (bits === 0) return true;
  const mask = (0xff << (8 - bits)) & 0xff;
  return (cidr.bytes[full] & mask) === (addr[full] & mask);
}

export interface CidrMatcher {
  readonly cidrs: readonly Cidr[];
  /** True when the address is inside any of the ranges. */
  contains(addr: IpBytes | string | null | undefined): boolean;
}

/**
 * A matcher for a list of CIDRs (strings or a comma-separated list). Throws
 * on an entry that is not a CIDR: a typo here would silently trust the
 * wrong hop, or no hop at all.
 */
export function createCidrMatcher(list: string | readonly string[]): CidrMatcher {
  const entries = (typeof list === "string" ? list.split(",") : [...list])
    .map((s) => s.trim())
    .filter(Boolean);
  const cidrs = entries.map((entry) => {
    const cidr = parseCidr(entry);
    if (!cidr) throw new Error(`not a CIDR: "${entry}"`);
    return cidr;
  });
  return {
    cidrs,
    contains(addr) {
      const bytes = typeof addr === "string" || addr == null ? parseIp(addr) : addr;
      if (!bytes) return false;
      return cidrs.some((c) => cidrContains(c, bytes));
    },
  };
}

/** Trusted by default when a header is set but TRUSTED_PROXY_CIDRS is not. */
export const DEFAULT_TRUSTED_PROXY_CIDRS: readonly string[] = [
  "127.0.0.0/8", // loopback
  "10.0.0.0/8", // RFC 1918
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128", // loopback
  "fc00::/7", // unique local (RFC 4193)
];

// ── Configuration ──────────────────────────────────────────────────────────

export type ClientIpHeader = "cf-connecting-ip" | "x-forwarded-for";

export interface ClientAddressConfig {
  /** Proxy header to read, or null to always use the socket address. */
  header: ClientIpHeader | null;
  /** Peers whose header is believed (and, for XFF, hops that are skipped). */
  trusted: CidrMatcher;
}

/**
 * CLIENT_IP_HEADER + TRUSTED_PROXY_CIDRS. Throws on a value it cannot use, so
 * a misconfigured pod fails at boot instead of rate-limiting every player as
 * one address (or believing a forged header).
 */
export function clientAddressConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ClientAddressConfig {
  const rawHeader = (env.CLIENT_IP_HEADER ?? "").trim().toLowerCase();
  let header: ClientIpHeader | null = null;
  if (rawHeader === "cf-connecting-ip" || rawHeader === "x-forwarded-for") header = rawHeader;
  else if (rawHeader) {
    throw new Error(`CLIENT_IP_HEADER must be "cf-connecting-ip" or "x-forwarded-for" (got "${env.CLIENT_IP_HEADER}")`);
  }
  const rawCidrs = (env.TRUSTED_PROXY_CIDRS ?? "").trim();
  let trusted: CidrMatcher;
  try {
    trusted = createCidrMatcher(rawCidrs ? rawCidrs : DEFAULT_TRUSTED_PROXY_CIDRS);
  } catch (err) {
    throw new Error(`TRUSTED_PROXY_CIDRS: ${(err as Error).message}`);
  }
  return { header, trusted };
}

// ── Resolution ─────────────────────────────────────────────────────────────

/** What we read off a Node request (an HTTP request or a WebSocket upgrade). */
export interface RequestLike {
  headers?: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined } | null;
}

function headerValues(req: RequestLike, name: string): string[] {
  const value = req.headers?.[name];
  if (Array.isArray(value)) return value;
  return typeof value === "string" ? [value] : [];
}

/**
 * The client's address, normalised ("" when even the socket address is
 * unknown, e.g. a socket that already closed). The proxy header counts only
 * when the TCP peer is trusted; for X-Forwarded-For the chain is walked from
 * the right (the hop nearest us), skipping trusted proxies, and the first
 * address that is not trusted is the client. When every hop is trusted the
 * left-most one is used. An unreadable entry ends the walk at the last good
 * hop: whatever is left of it was written by the client and proves nothing.
 */
export function resolveClientAddress(req: RequestLike | null | undefined, config: ClientAddressConfig): string {
  if (!req) return "";
  const peer = parseIp(req.socket?.remoteAddress);
  if (!peer) return "";
  if (!config.header || !config.trusted.contains(peer)) return formatIp(peer);

  if (config.header === "cf-connecting-ip") {
    const claimed = parseIp(headerValues(req, "cf-connecting-ip")[0]);
    return formatIp(claimed ?? peer);
  }

  const chain = headerValues(req, "x-forwarded-for")
    .join(",")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let client = peer;
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = parseIp(chain[i]);
    if (!hop) break;
    client = hop;
    if (!config.trusted.contains(hop)) break;
  }
  return formatIp(client);
}

/**
 * The key a per-address limit counts under: the address itself for IPv4, its
 * /64 for IPv6 — one subscriber usually holds a whole /64 and could otherwise
 * walk through addresses to dodge the limit.
 */
export function addressLimitKey(address: string): string {
  const bytes = parseIp(address);
  if (!bytes) return address || "unknown";
  if (isIPv4(bytes)) return formatIp(bytes);
  const prefix = new Uint8Array(16);
  prefix.set(bytes.subarray(0, 8));
  return `${formatIp(prefix)}/64`;
}
