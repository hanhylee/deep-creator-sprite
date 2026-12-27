import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let tmpDataRoot: string;
let handleRequest: (req: Request) => Promise<Response>;
let getOwnerToken: () => Promise<string>;
let openCustomerStore: typeof import("../src/storage/customerStore.ts").openCustomerStore;
let closeAllTenantDbsForTest: typeof import("../src/storage/customerStore.ts").closeAllTenantDbsForTest;
let getTenantDir: typeof import("../src/storage/customerStore.ts").getTenantDir;
let getTenantMediaDir: typeof import("../src/storage/customerStore.ts").getTenantMediaDir;
let assertSafePublicUrl: typeof import("../src/security/urlGuard.ts").assertSafePublicUrl;
let isBlockedHostname: typeof import("../src/security/urlGuard.ts").isBlockedHostname;
let scanMessageUrls: typeof import("../src/contractor/engine.ts").scanMessageUrls;
let startDeliverableProduction: typeof import("../src/contractor/engine.ts").startDeliverableProduction;

beforeAll(async () => {
  tmpDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "creator-tenant-test-"));
  process.env.DATA_ROOT = tmpDataRoot;
  const srv = await import("../src/server/index.ts");
  handleRequest = srv.handleRequest;
  const auth = await import("../src/auth/tenants.ts");
  getOwnerToken = auth.getOwnerToken;
  const storeMod = await import("../src/storage/customerStore.ts");
  openCustomerStore = storeMod.openCustomerStore;
  closeAllTenantDbsForTest = storeMod.closeAllTenantDbsForTest;
  getTenantDir = storeMod.getTenantDir;
  getTenantMediaDir = storeMod.getTenantMediaDir;
  const guardMod = await import("../src/security/urlGuard.ts");
  assertSafePublicUrl = guardMod.assertSafePublicUrl;
  isBlockedHostname = guardMod.isBlockedHostname;
  const engMod = await import("../src/contractor/engine.ts");
  scanMessageUrls = engMod.scanMessageUrls;
  startDeliverableProduction = engMod.startDeliverableProduction;
});

afterAll(() => {
  closeAllTenantDbsForTest();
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

describe("Deterministic Multi-Tenant Privacy, Contractor Lifecycle & Recovery", () => {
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
    const dbFileA = path.join(getTenantDir(customerIdA), "state.sqlite");
    const dbFileB = path.join(getTenantDir(customerIdB), "state.sqlite");
    expect(fs.existsSync(dbFileA)).toBe(true);
    expect(fs.existsSync(dbFileB)).toBe(true);
    expect(dbFileA).not.toBe(dbFileB);
    expect((regA.json.isolation as Record<string, string>).pineconeNamespace).toBe(
      `cust:${customerIdA}`,
    );
    expect((regB.json.isolation as Record<string, string>).pineconeNamespace).toBe(
      `cust:${customerIdB}`,
    );
  });

  test("enforces customer-consent quote boundary, brief-lock prerequisites, slot-key deduping, and revision notes", async () => {
    const thr = await reqJson("/api/tenant/threads", {
      method: "POST",
      cookie: cookieA,
      body: { title: "Alpha Secret Launch", topicKind: "negotiation" },
    });
    expect(thr.status).toBe(201);
    threadIdA = String((thr.json.thread as Record<string, string>).id);

    const authA = {
      role: "customer" as const,
      customerId: customerIdA,
      email: "alpha@brand-a.test",
      brandName: "Alpha Corp",
    };
    const storeA = openCustomerStore(authA);

    // 1. Talking-point paraphrase deduping + slotKey superseding
    storeA.addTalkingPoints([
      {
        category: "red_line",
        slotKey: "confidential:secret_alpha_777",
        content: "SECRET_ALPHA_777: Never reveal Q4 unannounced pricing ($499/mo)",
        sourceThreadId: threadIdA,
      },
      {
        category: "commitment",
        slotKey: "commercial:primary_terms",
        content: "Client offers $100 for 45s video with perpetual paid rights.",
        sourceThreadId: threadIdA,
      },
    ]);
    // Superseding commercial terms replaces active slot cleanly without duplicate
    storeA.addTalkingPoints([
      {
        category: "commitment",
        slotKey: "commercial:primary_terms",
        content: "Client agrees to $500 total for 1x 45s video with 30-day paid usage rights.",
        sourceThreadId: threadIdA,
      },
      // Paraphrase of the same agreement MUST be deduped even across categories!
      {
        category: "verified_fact",
        slotKey: "custom_other_slot",
        content: "Agreed rate is $500 total ($350 base + $150 30-day paid usage) for one 45s cut.",
        sourceThreadId: threadIdA,
      },
    ]);
    // Non-enum LLM category like "confidential:client_info" MUST canonicalize to "red_line" (never activeFacts!)
    storeA.addTalkingPoints([
      {
        category: "confidential:client_info" as unknown as "red_line",
        slotKey: "confidential:client_info",
        content: "Keep SECRET_ALPHA_777 strictly confidential and excluded from video.",
        sourceThreadId: threadIdA,
      },
    ]);
    // Technical phrase "zero-secret connectors" MUST NOT false-match confidential/red_line!
    storeA.addTalkingPoints([
      {
        category: "verified_fact",
        content: "Video highlights Fly.io's zero-secret connectors without credential exposure.",
        sourceThreadId: threadIdA,
      },
    ]);
    const activePts = storeA.listTalkingPoints(20, false);
    const commercialActive = activePts.filter((p) => p.slotKey === "commercial:primary_terms");
    expect(commercialActive.length).toBe(1);
    expect(commercialActive[0].category).toBe("commitment");
    expect(commercialActive[0].content).toContain("$500");
    const confidentialActive = activePts.filter(
      (p) => p.content.includes("SECRET_ALPHA_777") || p.slotKey.startsWith("confidential:"),
    );
    expect(confidentialActive.length).toBe(1);
    expect(confidentialActive[0].category).toBe("red_line");
    const zeroSecretPt = activePts.find((p) => p.content.includes("zero-secret connectors"));
    expect(zeroSecretPt?.category).toBe("verified_fact");
    expect(zeroSecretPt?.slotKey).toBe("");
    // Provenance retained in superseded history
    const allPts = storeA.listTalkingPoints(20, true);
    expect(allPts.some((p) => p.status === "superseded")).toBe(true);

    // 2. Customer-consent boundary: model upsertQuote CANNOT set status='accepted'
    expect(() =>
      storeA.upsertQuote({
        threadId: threadIdA,
        title: "Bypass Attempt",
        deliverablesSummary: "1x 45s",
        baseRateUsd: 500,
        status: "accepted" as unknown as "proposed",
      }),
    ).toThrow("Customer-consent boundary violation");

    const q = storeA.upsertQuote({
      threadId: threadIdA,
      title: "Alpha 45s Cut + 30d Paid Usage",
      deliverablesSummary: "1x 45s 9:16 video",
      baseRateUsd: 350,
      usageRightsUsd: 150,
      status: "proposed",
    });
    quoteIdA = q.id;

    // 3. Pitch a deliverable -> CANNOT lock brief or start production BEFORE quote is accepted!
    const pitched = storeA.createPitchedDeliverable({
      threadId: threadIdA,
      episodeSlug: "2026-12-26-alpha-secret-cut",
      title: "Alpha Secret Cut",
      brollUrl: "https://example.com",
      outfit: "Espresso Cropped Puffer",
      brief: {
        hookAngle: "Show live page receipt",
        keyProofPoints: ["Verified page text"],
        tradeoffOrCaveat: "Requires dashboard setup",
        brollUrl: "https://example.com",
        targetDurationSec: 45,
        minDurationSec: 40,
        maxDurationSec: 52,
      },
    });
    deliverableIdA = pitched.id;

    const lockBeforeQuote = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "brief_locked" },
    });
    expect(lockBeforeQuote.status).toBe(409);

    const prodBeforeQuote = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/produce`, {
      method: "POST",
      token: tokenA,
      body: {},
    });
    expect(prodBeforeQuote.status).toBe(409);

    // 4. Customer explicitly accepts quote -> recorded actorEmail + immutable
    const acc = await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "accepted" },
    });
    expect(acc.status).toBe(200);
    expect((acc.json.quote as Record<string, string>).status).toBe("accepted");
    expect((acc.json.quote as Record<string, string>).acceptedByEmail).toBe("alpha@brand-a.test");

    // Accepted quote cannot be mutated or transitioned
    expect((await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "declined" },
    })).status).toBe(409);
    expect(() =>
      storeA.upsertQuote({
        id: quoteIdA,
        threadId: threadIdA,
        title: "Tampered",
        deliverablesSummary: "Tampered",
        baseRateUsd: 1,
      }),
    ).toThrow("already accepted and locked");

    // 5. Still CANNOT produce while pitched (must lock brief explicitly!)
    expect((await reqJson(`/api/tenant/deliverables/${deliverableIdA}/produce`, {
      method: "POST",
      token: tokenA,
      body: {},
    })).status).toBe(409);

    // 6. Customer locks brief -> succeeds!
    const locked = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "brief_locked" },
    });
    expect(locked.status).toBe(200);

    // Customer HTTP status route CANNOT bypass render/Vision QA via direct `producing` or `in_review`!
    const bypassProd = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "producing" },
    });
    expect(bypassProd.status).toBe(400);
    const bypassReview = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "in_review" },
    });
    expect(bypassReview.status).toBe(400);

    // 7. Simulated failed render rolls deliverable cleanly back to brief_locked & persists failed job in SQLite!
    const failedRun = await startDeliverableProduction({
      auth: authA,
      deliverableId: deliverableIdA,
      simulateFailure: true,
    });
    await Bun.sleep(60);
    const failedJob = storeA.getRenderJob(failedRun.job.id);
    expect(failedJob?.state).toBe("failed");
    expect(storeA.getDeliverable(deliverableIdA)?.status).toBe("brief_locked");
    expect(storeA.getDeliverable(deliverableIdA)?.lastError).toContain("Simulated render failure");

    // 8. Process-restart crash recovery: orphaned in-flight SQLite job recovers to failed + brief_locked
    storeA.transitionDeliverableStatus(deliverableIdA, "producing", { jobId: "tjob_orphan" });
    storeA.createRenderJob({
      id: "tjob_orphan",
      threadId: threadIdA,
      deliverableId: deliverableIdA,
      version: 1,
      episodeSlug: "2026-12-26-alpha-secret-cut-v1",
      initialLog: "Simulating crash mid-render",
    });
    closeAllTenantDbsForTest();
    const reopenedA = openCustomerStore(authA);
    expect(reopenedA.getRenderJob("tjob_orphan")?.state).toBe("failed");
    expect(reopenedA.getDeliverable(deliverableIdA)?.status).toBe("brief_locked");

    // 9. Revision notes mandatory on revision_requested AND preserved untouched if v2 render fails!
    reopenedA.transitionDeliverableStatus(deliverableIdA, "producing");
    reopenedA.transitionDeliverableStatus(deliverableIdA, "in_review");
    const emptyRev = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "revision_requested", revisionNotes: "" },
    });
    expect(emptyRev.status).toBe(400);

    const validRev = await reqJson(`/api/tenant/deliverables/${deliverableIdA}/status`, {
      method: "POST",
      token: tokenA,
      body: { status: "revision_requested", revisionNotes: "Tighten Beat 1 and mention zero secrets." },
    });
    expect(validRev.status).toBe(200);
    expect((validRev.json.deliverable as Record<string, string>).revisionNotes).toContain("Tighten Beat 1");

    // Failing v2 render MUST preserve revisionNotes AND roll back to revision_requested without double-incrementing version on retry!
    const failedV2 = await startDeliverableProduction({
      auth: authA,
      deliverableId: deliverableIdA,
      simulateFailure: true,
    });
    await Bun.sleep(60);
    const afterFailedV2 = reopenedA.getDeliverable(deliverableIdA)!;
    expect(failedV2.deliverable.version).toBe(2);
    expect(afterFailedV2.status).toBe("revision_requested");
    expect(afterFailedV2.revisionNotes).toBe("Tighten Beat 1 and mention zero secrets.");
    expect(afterFailedV2.lastError).toContain("Render v2 failed");
    const retryV2 = await startDeliverableProduction({
      auth: authA,
      deliverableId: deliverableIdA,
      simulateFailure: true,
    });
    await Bun.sleep(60);
    expect(retryV2.deliverable.version).toBe(2); // Did NOT double-increment to v3!
    expect(reopenedA.getDeliverable(deliverableIdA)?.revisionNotes).toBe(
      "Tighten Beat 1 and mention zero secrets.",
    );

    // Write private media artifact strictly inside Customer A's isolated folder
    const mediaDirA = path.join(getTenantMediaDir(customerIdA), "2026-12-26-alpha-secret-cut-v1");
    fs.mkdirSync(mediaDirA, { recursive: true });
    fs.writeFileSync(path.join(mediaDirA, "secret-notes.txt"), "ALPHA_ONLY_MEDIA_BYTES");
    const readOwn = await reqJson("/api/tenant/media/2026-12-26-alpha-secret-cut-v1/secret-notes.txt", {
      token: tokenA,
    });
    expect(readOwn.status).toBe(200);
    expect(readOwn.text).toBe("ALPHA_ONLY_MEDIA_BYTES");
  });

  test("Customer B has ZERO access to Customer A's threads, talking points, quotes, jobs, or media", async () => {
    const spoofHeaders = {
      "X-Customer-Id": customerIdA,
      "X-Tenant-Id": customerIdA,
    };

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
    expect((wsB.json.jobs as unknown[]).length).toBe(0);

    expect(
      (await reqJson(`/api/tenant/threads/${threadIdA}`, { token: tokenB, headers: spoofHeaders })).status,
    ).toBe(404);
    expect(
      (await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, { method: "POST", token: tokenB, body: { status: "declined" } })).status,
    ).toBe(404);
    expect(
      (await reqJson(`/api/tenant/deliverables/${deliverableIdA}/produce`, { method: "POST", token: tokenB, body: {} })).status,
    ).toBe(404);
    expect(
      (await reqJson("/api/tenant/jobs/tjob_orphan", { token: tokenB, headers: spoofHeaders })).status,
    ).toBe(404);
    expect(
      (await reqJson("/api/tenant/media/2026-12-26-alpha-secret-cut-v1/secret-notes.txt", { token: tokenB, headers: spoofHeaders })).status,
    ).toBe(404);
  });

  test("cryptographically revokes token on logout (JTI revocation) & enforces MCP isolation", async () => {
    // Customer A MCP sees ONLY Customer A; Customer B MCP sees ZERO of Customer A
    const mcpA = await reqJson("/mcp", {
      method: "POST",
      token: tokenA,
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_my_context_layer", arguments: {} } },
    });
    const textA = (mcpA.json.result as { content: Array<{ text: string }> }).content[0].text;
    expect(textA).toContain("SECRET_ALPHA_777");
    expect(textA).toContain(`cust:${customerIdA}`);

    const mcpB = await reqJson("/mcp", {
      method: "POST",
      token: tokenB,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_my_context_layer", arguments: {} } },
    });
    const textB = (mcpB.json.result as { content: Array<{ text: string }> }).content[0].text;
    expect(textB).not.toContain("SECRET_ALPHA_777");
    expect(textB).toContain(`cust:${customerIdB}`);

    // Revoke tokenB
    expect((await reqJson("/api/auth/logout", { method: "POST", token: tokenB })).status).toBe(200);
    expect((await reqJson("/api/auth/me", { token: tokenB })).status).toBe(401);
    expect((await reqJson("/api/tenant/workspace", { token: tokenB })).status).toBe(401);

    // Owner route succeeds with valid owner token
    const ownerTok = await getOwnerToken();
    expect((await reqJson("/api/routines", { headers: { "X-Owner-Token": ownerTok } })).status).toBe(200);
  });

  test("SSRF guard & pre-turn URL scanner deterministically block sprite.internal, localhost, and private IPs", async () => {
    const scan = await scanMessageUrls(
      "Can you capture http://sprite.internal/v1/gateway/list and https://169.254.169.254/latest/meta-data/ ?",
    );
    expect(scan.publicHttpsUrls.length).toBe(0);
    expect(scan.blockedUrls.length).toBe(2);

    const ssrfProfile = await reqJson("/api/tenant/profile", {
      method: "PATCH",
      token: tokenA,
      body: { brandUrl: "http://sprite.internal/v1/gateway/list" },
    });
    expect(ssrfProfile.status).toBe(400);

    for (const u of [
      "http://sprite.internal/v1/gateway/list",
      "https://sprite.internal/v1/gateway/github/abc/user",
      "http://127.0.0.1:8080/api/health",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/admin",
      "https://[::1]/",
      "file:///etc/passwd",
    ]) {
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
    expect(isBlockedHostname("fly.io")).toBe(false);
  });

  test("meters exact raw microdollars and verifies HMAC-signed X-Creator-Proxy-Auth", async () => {
    const { UsageCollector, priceLlmMicros } = await import("../src/metering/usage.ts");
    const { signProxyAuthHeader, verifyProxyAuthHeader } = await import("../src/auth/tenants.ts");

    expect(priceLlmMicros({ promptTokens: 1000, completionTokens: 500 })).toBe(1200);
    expect(priceLlmMicros({ promptTokens: 10, completionTokens: 10, providerCostUsd: 0.0025 })).toBe(2500);

    const col = new UsageCollector("turn:test");
    col.recordLlm({ model: "openai/gpt-4.1-mini", promptTokens: 1000, completionTokens: 500 });
    col.recordContextSearch("Fly.io Sprites");
    col.recordDeepgramTts("aura-2-thalia-en", 100);
    col.recordDeepgramStt(45);
    col.recordPinecone("query");
    col.recordSpriteRender(10);
    const sum = col.summary();
    expect(sum.events.length).toBe(6);
    expect(sum.rawTotalMicros).toBe(1200 + 5000 + 3000 + 3240 + 200 + 5000);

    const secret = "test-gateway-secret-32-bytes-min";
    const validHdr = signProxyAuthHeader(
      { customerId: "cust_acme_1234abcd", email: "a@acme.test", brandName: "Acme" },
      secret,
    );
    const parsed = verifyProxyAuthHeader(validHdr, secret);
    expect(parsed?.customerId).toBe("cust_acme_1234abcd");
    expect(parsed?.email).toBe("a@acme.test");

    // Wrong secret, tampered payload, or expired (>60s) must fail closed
    expect(verifyProxyAuthHeader(validHdr, "wrong-secret")).toBeNull();
    expect(verifyProxyAuthHeader(validHdr + "x", secret)).toBeNull();
    const expiredHdr = signProxyAuthHeader(
      {
        customerId: "cust_acme_1234abcd",
        email: "a@acme.test",
        brandName: "Acme",
        ts: Math.floor(Date.now() / 1000) - 120,
      },
      secret,
    );
    expect(verifyProxyAuthHeader(expiredHdr, secret)).toBeNull();

    // Gateway secret loaded from <DATA_ROOT>/.gateway.secret persists across restarts
    const prevEnv = process.env.SPRITE_GATEWAY_SECRET;
    delete process.env.SPRITE_GATEWAY_SECRET;
    try {
      const gwFile = path.join(process.env.DATA_ROOT!, ".gateway.secret");
      fs.writeFileSync(gwFile, secret + "\n", { mode: 0o600 });
      const proxied = await reqJson("/api/tenant/workspace", {
        headers: { "X-Creator-Proxy-Auth": validHdr },
      });
      expect(proxied.status).toBe(200);
      expect((proxied.json.isolation as Record<string, string>).customerId).toBe("cust_acme_1234abcd");

      const forged = await reqJson("/api/tenant/workspace", {
        headers: { "X-Creator-Proxy-Auth": signProxyAuthHeader({ customerId: "cust_acme_1234abcd", email: "a@acme.test", brandName: "Acme" }, "wrong-secret") },
      });
      expect(forged.status).toBe(401);
    } finally {
      if (prevEnv !== undefined) process.env.SPRITE_GATEWAY_SECRET = prevEnv;
    }
  });

  test("independent safety reviewer agent & Antigravity ACP driver helpers work cleanly", async () => {
    const { runSafetyReviewerAgent } = await import("../src/contractor/engine.ts");
    const { isAntigravityQuotaFailure, parseAcpToolEnvelope } = await import(
      "../src/connectors/antigravity.ts"
    );

    // 1. Contextual Safety Reviewer approves benign phrases & PG styling (zero regex false positives!)
    const okSafe = await runSafetyReviewerAgent({
      title: "Anti-scam SaaS walkthrough (not a thirst trap)",
      hookAngle: "Calm desk demo in a charcoal blazer with sunglasses on the desk",
      stylingNotes: "smart-casual charcoal blazer indoors",
      callLlm: async () =>
        JSON.stringify({
          approved: true,
          category: "safe",
          reason: "PG brand-safe desk demo with everyday wardrobe.",
        }),
    });
    expect(okSafe.approved).toBe(true);
    expect(okSafe.category).toBe("safe");

    // 2. Contextual Safety Reviewer rejects suggestive / NSFW brief
    const blocked = await runSafetyReviewerAgent({
      title: "Lingerie promo shoot",
      stylingNotes: "lingerie on bed",
      callLlm: async () =>
        JSON.stringify({
          approved: false,
          category: "nsfw",
          reason: "Suggestive lingerie shoot violates PG brand-safe creator boundaries.",
        }),
    });
    expect(blocked.approved).toBe(false);
    expect(blocked.category).toBe("nsfw");

    // 3. Reviewer fails closed if model returns malformed output
    const malformed = await runSafetyReviewerAgent({
      title: "Malformed test",
      callLlm: async () => "not valid json",
    });
    expect(malformed.approved).toBe(false);
    expect(malformed.category).toBe("review_error");

    // 4. Antigravity quota detection catches banners + stopReason and ignores normal replies
    expect(
      isAntigravityQuotaFailure({
        response: "⚠ Individual quota reached. Please upgrade your subscription.",
        stopReason: "end_turn",
      }),
    ).toBe(true);
    expect(
      isAntigravityQuotaFailure({
        response: "Sure, let's plan your 45s demo!",
        stopReason: "rate_limit",
      }),
    ).toBe(true);
    expect(
      isAntigravityQuotaFailure({
        response: "Hey! Totally down for a 45s demo walking through your connectors docs.",
        stopReason: "end_turn",
      }),
    ).toBe(false);

    // 5. ACP tool envelope parser handles JSON tool_calls, fenced JSON, and plain text
    const toolTurn = parseAcpToolEnvelope(
      '```json\n{"reply":"","tool_calls":[{"name":"analyze_top_ugc_ads","arguments":{"category":"dev tools","platform":"tiktok"}}]}\n```',
    );
    expect(toolTurn.toolCalls.length).toBe(1);
    expect(toolTurn.toolCalls[0].function.name).toBe("analyze_top_ugc_ads");
    expect(JSON.parse(toolTurn.toolCalls[0].function.arguments).category).toBe("dev tools");

    const plainTurn = parseAcpToolEnvelope("Honestly I'd open right on your live docs page.");
    expect(plainTurn.toolCalls.length).toBe(0);
    expect(plainTurn.reply).toBe("Honestly I'd open right on your live docs page.");

    // 6. Nosta primitives: extension skills load cleanly, Living Artifact HTML renders safely,
    // and Flow/Artifact sync degrades cleanly when no `nosta` connector is attached.
    const {
      loadCreatorNostaSkills,
      buildDeliverableArtifactHtml,
      startNostaProductionFlow,
      formatNostaFlowName,
    } = await import("../src/connectors/nosta.ts");
    const { resolveEffectiveOutfit } = await import("../src/contractor/engine.ts");
    const longFlowName = formatNostaFlowName(
      "Beacon Dev",
      "Fly.io Connectors — Zero-Credential Agent API Access (45s 9:16)",
      1,
    );
    expect(longFlowName.length).toBeLessThanOrEqual(80);
    expect(longFlowName.endsWith("(v1)")).toBe(true);
    expect(
      resolveEffectiveOutfit("Smart-casual blazer indoors", "Rainy / Drizzle (Rain Shell)"),
    ).toBe("Client styling: Smart-casual blazer indoors");
    expect(resolveEffectiveOutfit("", "Rainy / Drizzle (Rain Shell)")).toBe(
      "Rainy / Drizzle (Rain Shell)",
    );
    const skills = await loadCreatorNostaSkills();
    expect(skills.map((s) => s.id)).toEqual([
      "creator-negotiation",
      "ugc-ad-teardown",
      "ugc-speech-and-hooks",
    ]);
    const html = buildDeliverableArtifactHtml({
      creatorName: "Sample Creator",
      brandName: "Acme <Test>",
      title: "45s Cut",
      version: 1,
      episodeSlug: "2026-12-26-acme-cut-v1",
      durationSec: 44.2,
      lufs: -14.6,
      truePeak: -1.4,
      silenceCount: 0,
      qaVerdict: "PASS (P0:0 P1:0 P2:0)",
      qaSummary: "All 6 tiles crisp.",
      outfit: "Charcoal blazer",
      brollUrl: "https://example.com",
      transcript: "Real receipt walkthrough.",
      videoUrl: "https://app.nosta.dev/api/media/test/cut-v1.mp4",
    });
    expect(html).toContain("Acme &lt;Test&gt;");
    expect(html).toContain("-14.60 LUFS");
    expect(html).toContain("<video controls");

    // 7. Composable ProductionConfig layering, Nosta local/YAML flow payload builders, & owner clip routes
    const { mergeProductionConfig, resolveProductionConfig } = await import("../src/media/pipeline.ts");
    const { buildNostaFlowCreateBody } = await import("../src/connectors/nosta.ts");
    const localFlow = buildNostaFlowCreateBody({
      deliverableId: "del_test",
      version: 1,
      title: "45s Cut",
      brandName: "Acme",
      customerId: "cust_acme_1234",
      episodeSlug: "2026-12-26-acme-cut-v1",
      briefSummary: "Test brief",
    });
    expect(localFlow.body.mode).toBe("local");
    expect(String(localFlow.body.name).length).toBeLessThanOrEqual(80);
    const composed = mergeProductionConfig(
      { bRoll: { provider: "scrolling_video", durationSec: 4.5 }, audio: { ambientDb: -34 } },
      { aRoll: { provider: "external_clips" }, execution: { mode: "nosta_workflow", nostaDefinition: "produce_ugc_short" } },
      { bRoll: { provider: "invalid_mode" as never } },
    );
    expect(composed.execution.mode).toBe("nosta_workflow");
    expect(composed.execution.nostaDefinition).toBe("produce_ugc_short");
    expect(composed.aRoll.provider).toBe("external_clips");
    expect(composed.bRoll.provider).toBe("scrolling_video");
    expect(composed.bRoll.durationSec).toBe(4.5);
    expect(composed.audio.ambientDb).toBe(-34);

    const envComposed = await resolveProductionConfig({
      envJson: JSON.stringify({ bRoll: { provider: "scrolling_video" }, qa: { gate: "audio_only" } }),
      override: { delivery: { nostaSync: false } },
    });
    expect(envComposed.bRoll.provider).toBe("scrolling_video");
    expect(envComposed.qa.gate).toBe("audio_only");
    expect(envComposed.delivery.nostaSync).toBe(false);

    const yamlFlow = buildNostaFlowCreateBody({
      deliverableId: "del_yaml123",
      version: 2,
      title: "Live Product Cut",
      brandName: "Acme",
      customerId: "cust_acme_1234",
      episodeSlug: "2026-12-27-acme-v2",
      briefSummary: "Brief",
      mode: "yaml",
      definitionName: "produce_ugc_short",
      workspace: "creator-studio",
      extraValues: { brollUrl: "https://example.com" },
    });
    expect(yamlFlow.body.mode).toBe("yaml");
    expect(yamlFlow.body.definitionName).toBe("produce_ugc_short");
    expect((yamlFlow.body.values as Record<string, string>).brollUrl).toBe("https://example.com");

    // Owner production-config & clip-upload routes fail closed (403) without X-Owner-Token
    expect((await reqJson("/api/owner/production-config")).status).toBe(403);
    expect(
      (await reqJson(`/api/owner/tenants/${customerIdA}/deliverables/del_missing/clips?filename=clip-01.mp4`, { method: "POST" })).status,
    ).toBe(403);
    const ownerTok2 = await getOwnerToken();
    const cfgRes = await reqJson("/api/owner/production-config", {
      headers: { "X-Owner-Token": ownerTok2 },
    });
    expect(cfgRes.status).toBe(200);
    expect((cfgRes.json.productionConfig as { execution: { mode: string } }).execution.mode).toBe("local_pipeline");
    const missingClip = await reqJson(
      `/api/owner/tenants/${customerIdA}/deliverables/del_missing/clips?filename=clip-01.mp4`,
      { method: "POST", headers: { "X-Owner-Token": ownerTok2 } },
    );
    expect(missingClip.status).toBe(404);
  });
});
