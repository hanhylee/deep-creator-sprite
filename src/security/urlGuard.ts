import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";

/**
 * Deterministic SSRF Guard for Fly.io Sprites:
 * Prevents Playwright headless Chromium (B-roll capture) from EVER reaching
 * `http://sprite.internal/v1/gateway/...`, localhost, cloud metadata (`169.254.169.254`),
 * or RFC1918/private IPv4/IPv6 ranges.
 */

export function isPrivateIpv4(ip: string): boolean {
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

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function canonicalizeIpv6ToHextets(rawIp: string): number[] | null {
  let norm = rawIp.trim().toLowerCase();
  if (norm.startsWith("[") && norm.endsWith("]")) {
    norm = norm.slice(1, -1);
  }
  const zoneIdx = norm.indexOf("%");
  if (zoneIdx !== -1) {
    norm = norm.slice(0, zoneIdx);
  }
  if (!norm) return null;

  // Convert optional embedded IPv4 tail (e.g. ::ffff:127.0.0.1, 64:ff9b::127.0.0.1) to two hex groups
  const lastColon = norm.lastIndexOf(":");
  if (lastColon !== -1 && norm.slice(lastColon + 1).includes(".")) {
    const v4Part = norm.slice(lastColon + 1);
    const octets = v4Part.split(".").map((s) => Number.parseInt(s, 10));
    if (
      octets.length !== 4 ||
      octets.some((n) => Number.isNaN(n) || n < 0 || n > 255) ||
      !net.isIPv4(v4Part)
    ) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    norm = `${norm.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = norm.split("::");
  if (dblParts.length > 2) return null;

  let groups: string[];
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(":") : [];
    const right = dblParts[1] ? dblParts[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = norm.split(":");
    if (groups.length !== 8) return null;
  }

  const hextets: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    hextets.push(Number.parseInt(g, 16));
  }
  return hextets.length === 8 ? hextets : null;
}

export function isPrivateIpv6(ip: string): boolean {
  const h = canonicalizeIpv6ToHextets(ip);
  if (!h) return true; // fail closed on unparseable IPv6

  // Unspecified :: (0:0:0:0:0:0:0:0)
  if (h.every((x) => x === 0)) return true;

  // Loopback ::1 (0:0:0:0:0:0:0:1)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 1
  ) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96 (0:0:0:0:0:ffff:xxxx:xxxx)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0xffff
  ) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }

  // IPv4-compatible ::/96 (0:0:0:0:0:0:xxxx:xxxx)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0
  ) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }

  // IPv4-translated ::ffff:0:0:0/96 (0:0:0:0:ffff:0:xxxx:xxxx)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0xffff &&
    h[5] === 0
  ) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]));
  }

  // NAT64 well-known (0064:ff9b::/96) & local-use (0064:ff9b:1::/48)
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (
      (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) ||
      h[2] === 0x0001
    ) {
      return true;
    }
  }

  // 6to4 (2002::/16)
  if (h[0] === 0x2002) return true;

  // Teredo (2001:0000::/32)
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;

  // Documentation (2001:db8::/32)
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;

  // ULA fc00::/7 (includes Fly 6PN fdaa::/16)
  if ((h[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;

  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const zoneIdx = clean.indexOf("%");
  const candidate = zoneIdx !== -1 ? clean.slice(0, zoneIdx) : clean;
  const v = net.isIP(candidate);
  if (v === 4) return isPrivateIpv4(candidate);
  if (v === 6) return isPrivateIpv6(candidate);
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  let h = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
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
  const ipCandidate = h.includes("%") ? h.slice(0, h.indexOf("%")) : h;
  if (net.isIP(ipCandidate)) return isPrivateIp(ipCandidate);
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
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(cleanHost)) {
    if (isPrivateIp(cleanHost)) {
      throw new Error(`Blocked private/internal IP: ${parsed.hostname}`);
    }
    return parsed;
  }
  const addrs = await dns.lookup(cleanHost, { all: true }).catch(() => []);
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

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const m = trimmed.match(/^\[([^\]]+)\]:(\d+)$/);
    if (!m) return null;
    const port = Number.parseInt(m[2], 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: `[${m[1]}]`, port };
  }
  const m = trimmed.match(/^([^:\s/]+):(\d+)$/);
  if (!m) return null;
  const port = Number.parseInt(m[2], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

export interface SafeEgressProxy {
  url: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Localhost HTTPS-CONNECT-only egress proxy that pins DNS resolution to a validated
 * public IP before opening any TCP socket (eliminating DNS rebinding & 3xx SSRF).
 */
export async function startSafeEgressProxy(): Promise<SafeEgressProxy> {
  const trackedSockets = new Set<net.Socket>();
  const trackSocket = (sock: net.Socket) => {
    trackedSockets.add(sock);
    sock.once("close", () => trackedSockets.delete(sock));
  };

  const server = http.createServer((_req, res) => {
    res.writeHead(403, {
      "Content-Type": "text/plain; charset=utf-8",
      Connection: "close",
    });
    res.end("Forbidden: HTTPS CONNECT only");
  });

  server.on("connect", (req, clientSocket, head) => {
    const sock = clientSocket as net.Socket;
    trackSocket(sock);
    sock.on("error", () => {
      try {
        sock.destroy();
      } catch {}
    });

    const rejectConnect = (status = 403, reason = "Forbidden") => {
      if (sock.destroyed) return;
      try {
        sock.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`, () => {
          try {
            sock.destroy();
          } catch {}
        });
      } catch {
        try {
          sock.destroy();
        } catch {}
      }
    };

    void (async () => {
      const parsed = parseConnectAuthority(req.url || "");
      if (!parsed || parsed.port !== 443) {
        rejectConnect(403, "Forbidden");
        return;
      }
      if (isBlockedHostname(parsed.host)) {
        rejectConnect(403, "Forbidden");
        return;
      }

      const cleanHost = parsed.host.replace(/^\[|\]$/g, "");
      let candidates: Array<{ address: string; family: number }> = [];
      const literalFamily = net.isIP(cleanHost);
      if (literalFamily) {
        if (isPrivateIp(cleanHost)) {
          rejectConnect(403, "Forbidden");
          return;
        }
        candidates = [{ address: cleanHost, family: literalFamily }];
      } else {
        candidates = await dns.lookup(cleanHost, { all: true }).catch(() => []);
        if (candidates.length === 0) {
          rejectConnect(403, "Forbidden");
          return;
        }
        for (const a of candidates) {
          if (isPrivateIp(a.address)) {
            rejectConnect(403, "Forbidden");
            return;
          }
        }
      }

      if (sock.destroyed) return;

      const chosen =
        candidates.find((a) => net.isIPv4(a.address)) ?? candidates[0];
      const upstream = net.connect({
        host: chosen.address,
        port: 443,
      });
      trackSocket(upstream);

      let connected = false;
      upstream.on("error", () => {
        if (!connected) {
          rejectConnect(502, "Bad Gateway");
        } else {
          try {
            sock.destroy();
          } catch {}
        }
        try {
          upstream.destroy();
        } catch {}
      });

      sock.once("close", () => {
        try {
          upstream.destroy();
        } catch {}
      });
      upstream.once("close", () => {
        try {
          sock.destroy();
        } catch {}
      });

      upstream.once("connect", () => {
        connected = true;
        if (sock.destroyed) {
          try {
            upstream.destroy();
          } catch {}
          return;
        }
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(sock);
        sock.pipe(upstream);
      });
    })().catch(() => {
      rejectConnect(403, "Forbidden");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as net.AddressInfo;
  const port = addr.port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: async () => {
      for (const s of trackedSockets) {
        try {
          s.destroy();
        } catch {}
      }
      trackedSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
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
