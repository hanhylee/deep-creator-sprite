import dns from "node:dns/promises";
import net from "node:net";

/**
 * Deterministic SSRF Guard for Fly.io Sprites:
 * Prevents Playwright headless Chromium (B-roll capture) from EVER reaching
 * `http://sprite.internal/v1/gateway/...`, localhost, cloud metadata (`169.254.169.254`),
 * or RFC1918/private IPv4/IPv6 ranges.
 */

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Fly 6pn / Tailscale
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const norm = ip.toLowerCase();
  if (norm === "::1" || norm === "::") return true;
  if (norm.startsWith("fc") || norm.startsWith("fd")) return true; // ULA (includes Fly 6PN fdaa::/16)
  if (norm.startsWith("fe80:") || norm.startsWith("fe8") || norm.startsWith("fe9") || norm.startsWith("fea") || norm.startsWith("feb")) {
    return true; // link-local
  }
  if (norm.startsWith("::ffff:")) {
    const v4 = norm.slice(7);
    if (net.isIPv4(v4)) return isPrivateIpv4(v4);
    return true;
  }
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateIpv4(ip);
  if (v === 6) return isPrivateIpv6(ip);
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h.endsWith(".local") ||
    h.endsWith(".flycast") ||
    h.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}

export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Only public HTTPS URLs are allowed for web capture (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new Error(`Blocked internal/private host: ${parsed.hostname}`);
  }
  const addrs = await dns.lookup(parsed.hostname, { all: true }).catch(() => []);
  if (addrs.length === 0) {
    throw new Error(`Could not resolve hostname: ${parsed.hostname}`);
  }
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error(`Blocked private/internal IP resolution for ${parsed.hostname}`);
    }
  }
  return parsed;
}

/**
 * Simple sliding-window in-memory rate limiter for public HTTP endpoints.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string): { ok: boolean; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= this.maxRequests) {
      const oldest = list[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.hits.set(key, list);
      return { ok: false, retryAfterSec };
    }
    list.push(now);
    this.hits.set(key, list);
    return { ok: true, retryAfterSec: 0 };
  }
}
