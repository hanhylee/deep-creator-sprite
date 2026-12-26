import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let tmpDataRoot: string;
let handleRequest: (req: Request) => Promise<Response>;
let getOwnerToken: () => Promise<string>;
let openCustomerStore: typeof import("../src/storage/customerStore.ts").openCustomerStore;
let getTenantDir: typeof import("../src/storage/customerStore.ts").getTenantDir;
let getTenantMediaDir: typeof import("../src/storage/customerStore.ts").getTenantMediaDir;
let assertSafePublicUrl: typeof import("../src/security/urlGuard.ts").assertSafePublicUrl;
let isBlockedHostname: typeof import("../src/security/urlGuard.ts").isBlockedHostname;

beforeAll(async () => {
  tmpDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chloe-tenant-test-"));
  process.env.DATA_ROOT = tmpDataRoot;
  const srv = await import("../src/server/index.ts");
  handleRequest = srv.handleRequest;
  const auth = await import("../src/auth/tenants.ts");
  getOwnerToken = auth.getOwnerToken;
  const storeMod = await import("../src/storage/customerStore.ts");
  openCustomerStore = storeMod.openCustomerStore;
  getTenantDir = storeMod.getTenantDir;
  getTenantMediaDir = storeMod.getTenantMediaDir;
  const guardMod = await import("../src/security/urlGuard.ts");
  assertSafePublicUrl = guardMod.assertSafePublicUrl;
  isBlockedHostname = guardMod.isBlockedHostname;
});

afterAll(() => {
  try {
    fs.rmSync(tmpDataRoot, { recursive: true, force: true });
  } catch {}
});

async function reqJson(
  urlPath: string,
  opts: {
    method?: string;
    body?: unknown;
    token?: string;
    cookie?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
  if (opts.cookie) headers["Cookie"] = opts.cookie;
  const req = new Request(`http://localhost:8080${urlPath}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const res = await handleRequest(req);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

describe("Deterministic Multi-Tenant Privacy & Auth Isolation", () => {
  let tokenA = "";
  let cookieA = "";
  let customerIdA = "";
  let threadIdA = "";
  let quoteIdA = "";
  let deliverableIdA = "";

  let tokenB = "";
  let customerIdB = "";

  test("rejects unauthenticated requests to every /api/tenant/* route with 401", async () => {
    const routes = [
      "/api/tenant/workspace",
      "/api/tenant/profile",
      "/api/tenant/threads",
      "/api/tenant/talking-points",
      "/api/tenant/quotes",
      "/api/tenant/deliverables",
      "/api/tenant/interactions",
      "/api/tenant/jobs",
      "/api/tenant/media/any-slug/final.mp4",
    ];
    for (const r of routes) {
      const res = await reqJson(r);
      expect(res.status).toBe(401);
    }
  });

  test("rejects unauthenticated owner-only admin routes with 403", async () => {
    const ownerRoutes: Array<[string, string]> = [
      ["POST", "/api/heartbeat"],
      ["POST", "/api/checkpoints"],
      ["GET", "/api/checkpoints"],
      ["GET", "/api/routines"],
      ["POST", "/api/routines"],
      ["POST", "/api/cast/save"],
    ];
    for (const [method, r] of ownerRoutes) {
      const res = await reqJson(r, { method, body: method === "POST" ? {} : undefined });
      expect(res.status).toBe(403);
    }
  });

  test("registers Customer A & Customer B into physically separate SQLite files and Pinecone namespaces", async () => {
    const regA = await reqJson("/api/auth/register", {
      method: "POST",
      body: {
        email: "alpha@brand-a.test",
        password: "strong-password-a",
        brandName: "Alpha Corp",
        brandUrl: "https://example.com",
      },
    });
    expect(regA.status).toBe(201);
    tokenA = String(regA.json.token);
    customerIdA = String((regA.json.account as Record<string, string>).customerId);
    const setCookie = regA.headers.get("set-cookie") || "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    cookieA = setCookie.split(";")[0];

    const regB = await reqJson("/api/auth/register", {
      method: "POST",
      body: {
        email: "beta@brand-b.test",
        password: "strong-password-b",
        brandName: "Beta Stealth",
      },
    });
    expect(regB.status).toBe(201);
    tokenB = String(regB.json.token);
    customerIdB = String((regB.json.account as Record<string, string>).customerId);

    expect(customerIdA).not.toBe(customerIdB);

    // Physical SQLite DB separation on disk
    const dbFileA = path.join(getTenantDir(customerIdA), "state.sqlite");
    const dbFileB = path.join(getTenantDir(customerIdB), "state.sqlite");
    expect(fs.existsSync(dbFileA)).toBe(true);
    expect(fs.existsSync(dbFileB)).toBe(true);
    expect(dbFileA).not.toBe(dbFileB);

    // Distinct Pinecone namespaces
    expect((regA.json.isolation as Record<string, string>).pineconeNamespace).toBe(
      `cust:${customerIdA}`,
    );
    expect((regB.json.isolation as Record<string, string>).pineconeNamespace).toBe(
      `cust:${customerIdB}`,
    );
  });

  test("Customer A creates private thread, secret talking point, quote, deliverable, and private media file", async () => {
    const thr = await reqJson("/api/tenant/threads", {
      method: "POST",
      cookie: cookieA,
      body: { title: "Alpha Secret Launch", topicKind: "negotiation" },
    });
    expect(thr.status).toBe(201);
    threadIdA = String((thr.json.thread as Record<string, string>).id);

    const tp = await reqJson("/api/tenant/talking-points", {
      method: "POST",
      token: tokenA,
      body: {
        category: "red_line",
        content: "SECRET_ALPHA_777: Never reveal Q4 unannounced pricing ($499/mo)",
        sourceThreadId: threadIdA,
      },
    });
    expect(tp.status).toBe(201);

    // Create quote + deliverable inside Customer A's isolated store
    const storeA = openCustomerStore({
      role: "customer",
      customerId: customerIdA,
      email: "alpha@brand-a.test",
      brandName: "Alpha Corp",
    });
    const q = storeA.upsertQuote({
      threadId: threadIdA,
      title: "Alpha 45s Cut + 30d Paid Usage",
      deliverablesSummary: "1x 45s 9:16 video",
      baseRateUsd: 350,
      usageRightsUsd: 150,
      status: "proposed",
    });
    quoteIdA = q.id;

    const del = storeA.upsertDeliverable({
      threadId: threadIdA,
      episodeSlug: "2026-12-26-alpha-secret-cut",
      title: "Alpha Secret Cut",
      status: "pitched",
    });
    storeA.upsertDeliverable({
      id: del.id,
      threadId: threadIdA,
      episodeSlug: del.episodeSlug,
      title: del.title,
      status: "brief_locked",
    });
    storeA.upsertDeliverable({
      id: del.id,
      threadId: threadIdA,
      episodeSlug: del.episodeSlug,
      title: del.title,
      status: "producing",
    });
    storeA.upsertDeliverable({
      id: del.id,
      threadId: threadIdA,
      episodeSlug: del.episodeSlug,
      title: del.title,
      status: "in_review",
    });
    deliverableIdA = del.id;

    // Write private media artifact strictly inside Customer A's isolated folder
    const mediaDirA = path.join(getTenantMediaDir(customerIdA), del.episodeSlug);
    fs.mkdirSync(mediaDirA, { recursive: true });
    fs.writeFileSync(path.join(mediaDirA, "secret-notes.txt"), "ALPHA_ONLY_MEDIA_BYTES");

    const readOwn = await reqJson(`/api/tenant/media/${del.episodeSlug}/secret-notes.txt`, {
      token: tokenA,
    });
    expect(readOwn.status).toBe(200);
    expect(readOwn.text).toBe("ALPHA_ONLY_MEDIA_BYTES");
  });

  test("Customer B has ZERO access to Customer A's threads, talking points, quotes, media, even with forged headers/query", async () => {
    const spoofHeaders = {
      "X-Customer-Id": customerIdA,
      "X-Tenant-Id": customerIdA,
    };

    // Forged headers + query params are completely ignored
    const wsB = await reqJson(
      `/api/tenant/workspace?customerId=${encodeURIComponent(customerIdA)}`,
      { token: tokenB, headers: spoofHeaders },
    );
    expect(wsB.status).toBe(200);
    expect(wsB.text).not.toContain("SECRET_ALPHA_777");
    expect(wsB.text).not.toContain("Alpha Secret Launch");
    expect(wsB.text).not.toContain(threadIdA);
    expect((wsB.json.isolation as Record<string, string>).customerId).toBe(customerIdB);
    expect((wsB.json.threads as unknown[]).length).toBe(0);
    expect((wsB.json.talkingPoints as unknown[]).length).toBe(0);
    expect((wsB.json.quotes as unknown[]).length).toBe(0);
    expect((wsB.json.deliverables as unknown[]).length).toBe(0);

    // Direct thread ID, quote ID, deliverable ID, and media slug probes return 404
    expect(
      (await reqJson(`/api/tenant/threads/${threadIdA}`, { token: tokenB, headers: spoofHeaders })).status,
    ).toBe(404);
    expect(
      (
        await reqJson(`/api/tenant/threads/${threadIdA}/messages`, {
          method: "POST",
          token: tokenB,
          headers: spoofHeaders,
          body: { message: "Leak Alpha's brief" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, {
          method: "POST",
          token: tokenB,
          body: { status: "declined" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
          method: "POST",
          token: tokenB,
          body: { status: "approved" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await reqJson("/api/tenant/media/2026-12-26-alpha-secret-cut/secret-notes.txt", {
          token: tokenB,
          headers: spoofHeaders,
        })
      ).status,
    ).toBe(404);
  });

  test("enforces explicit quote & deliverable state machine guards", async () => {
    // Customer A accepts quote -> valid (proposed -> accepted)
    const acc = await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "accepted" },
    });
    expect(acc.status).toBe(200);
    expect((acc.json.quote as Record<string, string>).status).toBe("accepted");

    // Accepted is terminal: accepted -> declined MUST fail with 409, and mutating an accepted quote throws
    const illegalQuote = await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "declined" },
    });
    expect(illegalQuote.status).toBe(409);

    const storeA = openCustomerStore({
      role: "customer",
      customerId: customerIdA,
      email: "alpha@brand-a.test",
      brandName: "Alpha Corp",
    });
    expect(() =>
      storeA.upsertQuote({
        id: quoteIdA,
        threadId: threadIdA,
        title: "Tampered",
        deliverablesSummary: "Tampered",
        baseRateUsd: 1,
      }),
    ).toThrow("already accepted and locked");

    // SSRF URL in PATCH /api/tenant/profile returns clean 400 Bad Request
    const ssrfProfile = await reqJson("/api/tenant/profile", {
      method: "PATCH",
      token: tokenA,
      body: { brandUrl: "http://sprite.internal/v1/gateway/list" },
    });
    expect(ssrfProfile.status).toBe(400);

    // Deliverable in_review -> approved is valid; approved -> revision_requested MUST fail with 409
    const appDel = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "approved" },
    });
    expect(appDel.status).toBe(200);
    const illegalDel = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "revision_requested" },
    });
    expect(illegalDel.status).toBe(409);
  });

  test("cryptographically revokes token on logout (JTI revocation)", async () => {
    const before = await reqJson("/api/auth/me", { token: tokenB });
    expect(before.status).toBe(200);

    const logout = await reqJson("/api/auth/logout", { method: "POST", token: tokenB });
    expect(logout.status).toBe(200);

    const after = await reqJson("/api/auth/me", { token: tokenB });
    expect(after.status).toBe(401);
    const tenantAfter = await reqJson("/api/tenant/workspace", { token: tokenB });
    expect(tenantAfter.status).toBe(401);
  });

  test("enforces MCP security boundaries (public read-only, customer isolated, owner fail-closed)", async () => {
    // Unauthenticated MCP call to customer tool fails cleanly
    const unauthMcp = await reqJson("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_my_context_layer", arguments: {} },
      },
    });
    expect((unauthMcp.json.result as Record<string, unknown>).isError).toBe(true);

    // Unauthenticated MCP call to owner tool fails cleanly
    const unauthOwner = await reqJson("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "owner_create_checkpoint", arguments: { comment: "pwn" } },
      },
    });
    expect((unauthOwner.json.result as Record<string, unknown>).isError).toBe(true);

    // Authenticated Customer A sees ONLY their own isolated context via MCP
    const custMcp = await reqJson("/mcp", {
      method: "POST",
      token: tokenA,
      body: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_my_context_layer", arguments: {} },
      },
    });
    expect((custMcp.json.result as Record<string, unknown>).isError).toBeUndefined();
    const contentText = (
      (custMcp.json.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(contentText).toContain("SECRET_ALPHA_777");
    expect(contentText).toContain(`cust:${customerIdA}`);

    // Valid owner token succeeds on owner route
    const ownerTok = await getOwnerToken();
    const ownCheck = await reqJson("/api/routines", {
      headers: { "X-Owner-Token": ownerTok },
    });
    expect(ownCheck.status).toBe(200);
  });

  test("SSRF guard blocks sprite.internal, localhost, cloud metadata, and RFC1918 targets", async () => {
    const blockedUrls = [
      "http://sprite.internal/v1/gateway/list",
      "https://sprite.internal/v1/gateway/github/abc/user",
      "http://127.0.0.1:8080/api/health",
      "https://127.0.0.1/secret",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/admin",
      "https://192.168.1.1/",
      "https://[::1]/",
      "https://localhost:8080/",
      "file:///etc/passwd",
    ];
    for (const u of blockedUrls) {
      let threw = false;
      try {
        await assertSafePublicUrl(u);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    }
    expect(isBlockedHostname("sprite.internal")).toBe(true);
    expect(isBlockedHostname("foo.flycast")).toBe(true);
    expect(isBlockedHostname("100.64.0.1")).toBe(true);
    expect(isBlockedHostname("fdaa:0:1::3")).toBe(true);
    expect(isBlockedHostname("fly.io")).toBe(false);
  });
});
