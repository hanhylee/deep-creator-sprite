import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Database } from "bun:sqlite";

export interface CustomerAccount {
  customerId: string;
  email: string;
  brandName: string;
  brandUrl: string;
  createdAt: string;
}

export interface AuthContext {
  role: "customer" | "owner";
  customerId: string;
  email: string;
  brandName: string;
  jti?: string;
  authVia?: "session" | "gateway" | "owner";
  fundedDeliverableId?: string;
}

function getDataRoot(): string {
  return path.resolve(process.env.DATA_ROOT || path.join(process.cwd(), "data"));
}

const signingKeyCache = new Map<string, Buffer>();
const authDbCache = new Map<string, Database>();
const ownerTokenCache = new Map<string, string>();
const gatewaySecretCache = new Map<string, string>();

/**
 * Optional shared secret for trusted commercial billing gateways (e.g. Cloudflare Worker + D1).
 * Fail-closed when unconfigured: never auto-generates a file. Reads `process.env.SPRITE_GATEWAY_SECRET`
 * first, then falls back to `<DATA_ROOT>/.gateway.secret` (0600) so the secret persists cleanly
 * across Sprite restarts and checkpoints.
 */
export async function getGatewaySecret(): Promise<string> {
  const fromEnv = process.env.SPRITE_GATEWAY_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) {
      throw new Error("SPRITE_GATEWAY_SECRET must be at least 32 characters");
    }
    return fromEnv;
  }

  const root = getDataRoot();
  const cached = gatewaySecretCache.get(root);
  if (cached) return cached;

  const secretPath = path.join(root, ".gateway.secret");
  try {
    const raw = (await fs.readFile(secretPath, "utf-8")).trim();
    if (raw.length >= 32) {
      gatewaySecretCache.set(root, raw);
      return raw;
    }
  } catch {}
  return "";
}

async function getSigningKey(): Promise<Buffer> {
  if (process.env.SESSION_SIGNING_SECRET) {
    const secret = process.env.SESSION_SIGNING_SECRET.trim();
    if (secret.length < 32) {
      throw new Error("SESSION_SIGNING_SECRET must be at least 32 characters");
    }
    return crypto
      .createHash("sha256")
      .update(secret)
      .digest();
  }
  const root = getDataRoot();
  const cached = signingKeyCache.get(root);
  if (cached) return cached;

  const secretPath = path.join(root, ".signing.key");
  await fs.mkdir(root, { recursive: true });
  try {
    const raw = await fs.readFile(secretPath, "utf-8");
    const buf = Buffer.from(raw.trim(), "hex");
    if (buf.length === 32) {
      signingKeyCache.set(root, buf);
      return buf;
    }
  } catch {}
  const key = crypto.randomBytes(32);
  await fs.writeFile(secretPath, key.toString("hex") + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  signingKeyCache.set(root, key);
  return key;
}

/**
 * Fail-closed owner token for administrative Sprite endpoints (heartbeat, checkpoints, cast edits).
 * Uses process.env.OWNER_TOKEN when configured, otherwise auto-generates a 0600 file on Sprite disk.
 */
export async function getOwnerToken(): Promise<string> {
  if (process.env.OWNER_TOKEN?.trim()) {
    return process.env.OWNER_TOKEN.trim();
  }
  const root = getDataRoot();
  const cached = ownerTokenCache.get(root);
  if (cached) return cached;

  const ownerPath = path.join(root, ".owner.token");
  await fs.mkdir(root, { recursive: true });
  try {
    const raw = (await fs.readFile(ownerPath, "utf-8")).trim();
    if (raw.length >= 24) {
      ownerTokenCache.set(root, raw);
      return raw;
    }
  } catch {}
  const generated = `own_${crypto.randomBytes(24).toString("hex")}`;
  await fs.writeFile(ownerPath, generated + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  ownerTokenCache.set(root, generated);
  return generated;
}

export async function authenticateOwner(req: Request): Promise<boolean> {
  const expected = await getOwnerToken();
  const headerToken = (req.headers.get("x-owner-token") || "").trim();
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const candidate = headerToken || bearer;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function getAuthDb(): Promise<Database> {
  const root = getDataRoot();
  const existing = authDbCache.get(root);
  if (existing) return existing;

  await fs.mkdir(root, { recursive: true });
  const dbPath = path.join(root, "auth.sqlite");
  const db = new Database(dbPath, { create: true });
  try {
    await fs.chmod(dbPath, 0o600);
  } catch {}
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      customer_id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      brand_name TEXT NOT NULL,
      brand_url TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      revoked_at TEXT NOT NULL
    );
  `);
  authDbCache.set(root, db);
  return db;
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SCRYPT_KEYLEN = 32;

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${salt}$${derived.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts[0] !== "scrypt") return false;
  let costN = 16384;
  let salt = "";
  let hex = "";
  if (parts.length === 4) {
    costN = Number.parseInt(parts[1], 10);
    if (
      !Number.isInteger(costN) ||
      costN < 16384 ||
      costN > 131072 ||
      (costN & (costN - 1)) !== 0
    ) {
      return false;
    }
    salt = parts[2];
    hex = parts[3];
  } else if (parts.length === 3) {
    salt = parts[1];
    hex = parts[2];
  } else {
    return false;
  }
  if (!salt || !hex || hex.length % 2 !== 0) return false;
  const expected = Buffer.from(hex, "hex");
  if (expected.length !== SCRYPT_KEYLEN) return false;
  const maxmem = Math.max(SCRYPT_MAXMEM, 256 * costN * SCRYPT_R);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: costN,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem,
  });
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function makeCustomerId(brandName: string): string {
  const slug =
    brandName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 18) || "client";
  const rand = crypto.randomBytes(4).toString("hex");
  return `cust_${slug}_${rand}`;
}

export async function signToken(payload: {
  role: "customer" | "owner";
  customerId: string;
  email: string;
  brandName: string;
  ttlSec?: number;
}): Promise<string> {
  const key = await getSigningKey();
  const now = Math.floor(Date.now() / 1000);
  const body = {
    jti: crypto.randomBytes(12).toString("hex"),
    role: payload.role,
    customerId: payload.customerId,
    email: payload.email,
    brandName: payload.brandName,
    iat: now,
    exp: now + (payload.ttlSec ?? 60 * 60 * 24 * 14),
  };
  const encoded = Buffer.from(JSON.stringify(body), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", key)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export async function verifyToken(token: string): Promise<AuthContext | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const key = await getSigningKey();
  const expected = crypto
    .createHmac("sha256", key)
    .update(encoded)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as {
      jti?: string;
      role?: "customer" | "owner";
      customerId?: string;
      email?: string;
      brandName?: string;
      exp?: number;
    };
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    if (!parsed.customerId || !parsed.role) return null;
    const db = await getAuthDb();
    if (parsed.jti) {
      const revoked = db
        .query("SELECT jti FROM revoked_tokens WHERE jti = ?")
        .get(parsed.jti);
      if (revoked) return null;
    }
    return {
      role: parsed.role,
      customerId: parsed.customerId,
      email: parsed.email || "",
      brandName: parsed.brandName || "",
      jti: parsed.jti,
      authVia: "session",
    };
  } catch {
    return null;
  }
}

export async function revokeAuthContext(auth: AuthContext | null): Promise<void> {
  if (!auth?.jti) return;
  const db = await getAuthDb();
  db.query("INSERT OR IGNORE INTO revoked_tokens (jti, revoked_at) VALUES (?, ?)").run(
    auth.jti,
    new Date().toISOString(),
  );
}

export async function registerCustomer(params: {
  email: string;
  password: string;
  brandName: string;
  brandUrl?: string;
}): Promise<{ account: CustomerAccount; token: string }> {
  const email = params.email.trim().toLowerCase();
  const brandName = params.brandName.trim();
  const brandUrl = (params.brandUrl || "").trim();
  if (!email || !email.includes("@")) throw new Error("Valid email is required");
  if (!brandName) throw new Error("Brand name is required");
  if (!params.password || params.password.length < 12) {
    throw new Error("Password must be at least 12 characters");
  }

  const db = await getAuthDb();
  const existing = db
    .query("SELECT customer_id FROM customers WHERE email = ?")
    .get(email);
  if (existing) {
    throw new Error("An account with this email already exists — please sign in.");
  }

  const customerId = makeCustomerId(brandName);
  const createdAt = new Date().toISOString();
  const pwHash = await hashPassword(params.password);
  db.query(
    "INSERT INTO customers (customer_id, email, brand_name, brand_url, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(customerId, email, brandName, brandUrl, pwHash, createdAt);

  const token = await signToken({
    role: "customer",
    customerId,
    email,
    brandName,
  });
  return {
    account: { customerId, email, brandName, brandUrl, createdAt },
    token,
  };
}

export async function loginCustomer(params: {
  email: string;
  password: string;
}): Promise<{ account: CustomerAccount; token: string }> {
  const email = params.email.trim().toLowerCase();
  const db = await getAuthDb();
  const row = db
    .query(
      "SELECT customer_id, email, brand_name, brand_url, password_hash, created_at FROM customers WHERE email = ?",
    )
    .get(email) as
    | {
        customer_id: string;
        email: string;
        brand_name: string;
        brand_url: string;
        password_hash: string;
        created_at: string;
      }
    | null;

  if (!row || !(await verifyPassword(params.password, row.password_hash))) {
    throw new Error("Invalid email or password");
  }

  const token = await signToken({
    role: "customer",
    customerId: row.customer_id,
    email: row.email,
    brandName: row.brand_name,
  });
  return {
    account: {
      customerId: row.customer_id,
      email: row.email,
      brandName: row.brand_name,
      brandUrl: row.brand_url,
      createdAt: row.created_at,
    },
    token,
  };
}

const DEMO_SLOTS: Record<
  "fly" | "stealth",
  { email: string; brandName: string; brandUrl: string }
> = {
  fly: {
    email: "demo-fly@fly-sandbox.local",
    brandName: "Fly.io Sprites",
    brandUrl: "https://fly.io/sprites/",
  },
  stealth: {
    email: "demo-stealth@stealth-sandbox.local",
    brandName: "Stealth Coffee App",
    brandUrl: "https://example.com",
  },
};

/**
 * Isolated 1-click sandbox accounts so Hack-mas judges can immediately test
 * deterministic cross-tenant isolation (separate cryptographic cookies, separate
 * SQLite files, separate Pinecone namespaces) without typing credentials.
 */
export async function getOrCreateDemoCustomer(
  slot: "fly" | "stealth",
): Promise<{ account: CustomerAccount; token: string }> {
  const spec = DEMO_SLOTS[slot];
  const db = await getAuthDb();
  const row = db
    .query(
      "SELECT customer_id, email, brand_name, brand_url, created_at FROM customers WHERE email = ?",
    )
    .get(spec.email) as
    | {
        customer_id: string;
        email: string;
        brand_name: string;
        brand_url: string;
        created_at: string;
      }
    | null;

  if (row) {
    const token = await signToken({
      role: "customer",
      customerId: row.customer_id,
      email: row.email,
      brandName: row.brand_name,
    });
    return {
      account: {
        customerId: row.customer_id,
        email: row.email,
        brandName: row.brand_name,
        brandUrl: row.brand_url,
        createdAt: row.created_at,
      },
      token,
    };
  }

  return registerCustomer({
    email: spec.email,
    password: crypto.randomBytes(18).toString("hex"),
    brandName: spec.brandName,
    brandUrl: spec.brandUrl,
  });
}

export function parseCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/**
 * Signed Proxy Authentication (for commercial billing gateways like Cloudflare Workers + D1).
 * ONLY active when `SPRITE_GATEWAY_SECRET` (env or `data/.gateway.secret`) is configured.
 * Header format: `X-Creator-Proxy-Auth: <base64url(json)>.<base64url(hmac-sha256)>`
 * Payload: `{ customerId, email, brandName, ts }` (60s replay window).
 */
export function signProxyAuthHeader(
  payload: {
    customerId: string;
    email: string;
    brandName: string;
    fundedDeliverableId?: string;
    ts?: number;
  },
  secret: string,
): string {
  const body: Record<string, unknown> = {
    customerId: payload.customerId,
    email: payload.email,
    brandName: payload.brandName,
    ts: payload.ts ?? Math.floor(Date.now() / 1000),
  };
  if (payload.fundedDeliverableId) {
    body.fundedDeliverableId = payload.fundedDeliverableId;
  }
  const encoded = Buffer.from(JSON.stringify(body), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyProxyAuthHeader(
  header: string | null,
  secret = process.env.SPRITE_GATEWAY_SECRET?.trim() || "",
): AuthContext | null {
  if (!secret || secret.length < 32 || !header) return null;
  const parts = header.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as {
      customerId?: string;
      email?: string;
      brandName?: string;
      fundedDeliverableId?: string;
      ts?: number;
    };
    const now = Math.floor(Date.now() / 1000);
    if (!parsed.ts || Math.abs(now - parsed.ts) > 60) return null;
    if (!parsed.customerId || !/^cust_[a-z0-9-]+_[a-f0-9]{8}$/.test(parsed.customerId)) {
      return null;
    }
    const fundedDeliverableId =
      typeof parsed.fundedDeliverableId === "string" &&
      parsed.fundedDeliverableId.trim().length > 0
        ? parsed.fundedDeliverableId.trim()
        : undefined;
    return {
      role: "customer",
      customerId: parsed.customerId,
      email: parsed.email || "",
      brandName: parsed.brandName || "Partner Brand",
      authVia: "gateway",
      ...(fundedDeliverableId ? { fundedDeliverableId } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Deterministic Authentication Extractor:
 * Resolves verified customer identity ONLY from:
 * 1. HMAC-signed `X-Creator-Proxy-Auth` (when `SPRITE_GATEWAY_SECRET` is configured), OR
 * 2. Cryptographically signed Bearer token / HttpOnly cookie (rejected when REQUIRE_GATEWAY_AUTH=1).
 * NEVER trusts unsigned X-Customer-Id, query params, or JSON body fields.
 */
export async function authenticateRequest(req: Request): Promise<AuthContext | null> {
  const proxyHeader = req.headers.get("x-creator-proxy-auth");
  if (proxyHeader) {
    const gatewaySecret = await getGatewaySecret();
    const proxyVerified = verifyProxyAuthHeader(proxyHeader, gatewaySecret);
    if (proxyVerified) return proxyVerified;
  }

  if (process.env.REQUIRE_GATEWAY_AUTH === "1") {
    return null;
  }

  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const tok = authHeader.slice(7).trim();
    const verified = await verifyToken(tok);
    if (verified) return verified;
  }
  const cookieTok = parseCookie(req, "creator_session");
  if (cookieTok) {
    const verified = await verifyToken(cookieTok);
    if (verified) return verified;
  }
  return null;
}

export function isHttpsRequest(req: Request): boolean {
  const xf = req.headers.get("x-forwarded-proto") || "";
  if (xf.toLowerCase().includes("https")) return true;
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function buildSessionCookieHeader(token: string, secure = false): string {
  const parts = [
    `creator_session=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${60 * 60 * 24 * 14}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookieHeader(secure = false): string {
  const parts = [
    "creator_session=",
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
