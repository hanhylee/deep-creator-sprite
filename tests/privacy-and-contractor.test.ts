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

    // Write private media artifacts strictly inside Customer A's isolated folder
    const mediaDirA = path.join(getTenantMediaDir(customerIdA), "2026-12-26-alpha-secret-cut-v1");
    fs.mkdirSync(path.join(mediaDirA, "qa"), { recursive: true });
    fs.mkdirSync(path.join(mediaDirA, "clips"), { recursive: true });
    fs.writeFileSync(path.join(mediaDirA, "preview.mp4"), "ALPHA_PREVIEW_BYTES");
    fs.writeFileSync(path.join(mediaDirA, "final.mp4"), "ALPHA_FINAL_BYTES");
    fs.writeFileSync(path.join(mediaDirA, "cover-9x16.jpg"), "ALPHA_COVER_BYTES");
    fs.writeFileSync(path.join(mediaDirA, "qa", "qa-beats.png"), "ALPHA_QA_BEATS");
    fs.writeFileSync(path.join(mediaDirA, "qa", "qa-phone-360.png"), "ALPHA_QA_PHONE");
    fs.writeFileSync(path.join(mediaDirA, "script.json"), "{\"secret\":true}");
    fs.writeFileSync(path.join(mediaDirA, "clips", "clip-01.mp4"), "RAW_CLIP_BYTES");

    for (const allowedFile of [
      "preview.mp4",
      "final.mp4",
      "cover-9x16.jpg",
      "qa/qa-beats.png",
      "qa/qa-phone-360.png",
    ]) {
      const readOwn = await reqJson(
        `/api/tenant/media/2026-12-26-alpha-secret-cut-v1/${allowedFile}`,
        { token: tokenA },
      );
      expect(readOwn.status).toBe(200);
    }
    expect(
      (await reqJson("/api/tenant/media/2026-12-26-alpha-secret-cut-v1/script.json", {
        token: tokenA,
      })).status,
    ).toBe(403);
    expect(
      (await reqJson("/api/tenant/media/2026-12-26-alpha-secret-cut-v1/clips/clip-01.mp4", {
        token: tokenA,
      })).status,
    ).toBe(403);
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
      (await reqJson("/api/tenant/media/2026-12-26-alpha-secret-cut-v1/preview.mp4", { token: tokenB, headers: spoofHeaders })).status,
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
    expect(textA).toContain(customerIdA);
    expect(textA.toLowerCase()).not.toContain("pinecone");
    expect(textA.toLowerCase()).not.toContain("sqlite");

    const mcpB = await reqJson("/mcp", {
      method: "POST",
      token: tokenB,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_my_context_layer", arguments: {} } },
    });
    const textB = (mcpB.json.result as { content: Array<{ text: string }> }).content[0].text;
    expect(textB).not.toContain("SECRET_ALPHA_777");
    expect(textB).toContain(customerIdB);
    expect(textB.toLowerCase()).not.toContain("pinecone");
    expect(textB.toLowerCase()).not.toContain("sqlite");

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

  test("P0-1, P1-4: removes produce_locked_deliverable tool, enforces fundedDeliverableId, strips tenant productionConfig, preserves owner /assemble", async () => {
    const { CONTRACTOR_TOOLS } = await import("../src/contractor/engine.ts");
    const { signProxyAuthHeader } = await import("../src/auth/tenants.ts");

    // 1. LLM toolset must not expose produce_locked_deliverable
    expect(CONTRACTOR_TOOLS.some((t) => t.function.name === "produce_locked_deliverable")).toBe(
      false,
    );

    // Create isolated customer & locked deliverable
    const secret = "test-gateway-secret-32-bytes-min";
    const custId = "cust_gate_abcd1234";
    const baseAuth = {
      role: "customer" as const,
      customerId: custId,
      email: "founder@gate.test",
      brandName: "Gate Brand",
      authVia: "gateway" as const,
    };
    const store = openCustomerStore(baseAuth);
    const thr = store.createThread({ title: "Funded Cut" });
    const q = store.upsertQuote({
      threadId: thr.id,
      title: "Gate Quote",
      deliverablesSummary: "1x 45s",
      baseRateUsd: 199,
      status: "proposed",
    });
    store.transitionQuoteStatus(q.id, "accepted", { actorEmail: baseAuth.email });
    const del = store.createPitchedDeliverable({
      threadId: thr.id,
      quoteId: q.id,
      episodeSlug: "2026-12-27-gate-cut",
      title: "Gate Cut",
      brollUrl: "",
      outfit: "Charcoal Blazer",
      brief: {
        hookAngle: "Direct walkthrough",
        keyProofPoints: ["Verified fact"],
        tradeoffOrCaveat: "Requires setup",
        brollUrl: "",
        targetDurationSec: 45,
        minDurationSec: 40,
        maxDurationSec: 52,
      },
    });
    store.transitionDeliverableStatus(del.id, "brief_locked");

    const prevGw = process.env.SPRITE_GATEWAY_SECRET;
    process.env.SPRITE_GATEWAY_SECRET = secret;
    const origFetch = globalThis.fetch;
    try {
      // 2. Gateway-authenticated /produce WITHOUT fundedDeliverableId fails closed (402)
      const unfundedHdr = signProxyAuthHeader(
        { customerId: custId, email: baseAuth.email, brandName: baseAuth.brandName },
        secret,
      );
      const resUnfunded = await reqJson(`/api/tenant/deliverables/${del.id}/produce`, {
        method: "POST",
        headers: { "X-Creator-Proxy-Auth": unfundedHdr },
        body: {},
      });
      expect(resUnfunded.status).toBe(402);

      // Mismatched fundedDeliverableId also fails closed (402)
      const wrongFundedHdr = signProxyAuthHeader(
        {
          customerId: custId,
          email: baseAuth.email,
          brandName: baseAuth.brandName,
          fundedDeliverableId: "del_other99999",
        },
        secret,
      );
      const resWrong = await reqJson(`/api/tenant/deliverables/${del.id}/produce`, {
        method: "POST",
        headers: { "X-Creator-Proxy-Auth": wrongFundedHdr },
        body: {},
      });
      expect(resWrong.status).toBe(402);

      // Stub local gateway discovery + safety reviewer approve so we can verify 202 + stripped productionConfig
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes("/v1/gateway/list")) {
          return new Response(
            JSON.stringify({
              connections: [
                {
                  id: "conn_or",
                  provider: "openrouter",
                  gateway_base_url: "http://sprite.internal/v1/gateway/openrouter/conn_or",
                },
              ],
              restricted: [],
              available: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/v1/chat/completions")) {
          const bodyStr = typeof init?.body === "string" ? init.body : "";
          if (bodyStr.includes("Brand Safety & Creator Boundary Reviewer")) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        approved: true,
                        category: "safe",
                        reason: "PG brand-safe brief",
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("simulated offline script stop", { status: 400 });
        }
        return new Response("offline", { status: 400 });
      }) as typeof fetch;

      // 3. Matching fundedDeliverableId succeeds AND strips tenant-supplied productionConfig (P1-4)
      const fundedHdr = signProxyAuthHeader(
        {
          customerId: custId,
          email: baseAuth.email,
          brandName: baseAuth.brandName,
          fundedDeliverableId: del.id,
        },
        secret,
      );
      const resFunded = await reqJson(`/api/tenant/deliverables/${del.id}/produce`, {
        method: "POST",
        headers: { "X-Creator-Proxy-Auth": fundedHdr },
        body: {
          productionConfig: {
            qa: { gate: "none" },
            execution: { mode: "nosta_workflow" },
          },
        },
      });
      expect(resFunded.status).toBe(202);
      const resolvedCfg = resFunded.json.productionConfig as {
        qa: { gate: string };
        execution: { mode: string };
      };
      expect(resolvedCfg.qa.gate).not.toBe("none");
      expect(resolvedCfg.execution.mode).toBe("local_pipeline");

      // Wait briefly for the background render IIFE to fail fast (HTTP 400) and roll back to brief_locked
      for (let i = 0; i < 25 && store.getDeliverable(del.id)?.status === "producing"; i++) {
        await Bun.sleep(20);
      }
      expect(store.getDeliverable(del.id)?.status).toBe("brief_locked");

      // 4. Owner /assemble still works with role="owner" even when REQUIRE_GATEWAY_AUTH=1
      const prevReqGw = process.env.REQUIRE_GATEWAY_AUTH;
      process.env.REQUIRE_GATEWAY_AUTH = "1";
      try {
        const ownerTok = await getOwnerToken();
        const ownerAssemble = await reqJson(
          `/api/owner/tenants/${custId}/deliverables/${del.id}/assemble`,
          {
            method: "POST",
            headers: { "X-Owner-Token": ownerTok },
            body: { productionConfig: { aRoll: { provider: "external_clips" } } },
          },
        );
        expect(ownerAssemble.status).toBe(202);
        await Bun.sleep(80);
      } finally {
        if (prevReqGw === undefined) delete process.env.REQUIRE_GATEWAY_AUTH;
        else process.env.REQUIRE_GATEWAY_AUTH = prevReqGw;
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevGw === undefined) delete process.env.SPRITE_GATEWAY_SECRET;
      else process.env.SPRITE_GATEWAY_SECRET = prevGw;
    }
  });

  test("P0-2: /api/tenant/media/:slug/meta resolves v1 and v2 slugs uncapped", async () => {
    const metaV1 = await reqJson(
      "/api/tenant/media/2026-12-26-alpha-secret-cut-v1/meta",
      { token: tokenA },
    );
    expect(metaV1.status).toBe(200);
    expect(metaV1.json.ok).toBe(true);
    expect(metaV1.json.deliverableId).toBe(deliverableIdA);
    expect(metaV1.json.version).toBe(1);
    expect(metaV1.json.episodeSlug).toBe("2026-12-26-alpha-secret-cut-v1");

    const metaV2 = await reqJson(
      "/api/tenant/media/2026-12-26-alpha-secret-cut-v2/meta",
      { token: tokenA },
    );
    expect(metaV2.status).toBe(200);
    expect(metaV2.json.deliverableId).toBe(deliverableIdA);
    expect(metaV2.json.version).toBe(2);
    expect(metaV2.json.episodeSlug).toBe("2026-12-26-alpha-secret-cut-v2");

    const metaMissing = await reqJson("/api/tenant/media/does-not-exist-v9/meta", {
      token: tokenA,
    });
    expect(metaMissing.status).toBe(404);
  });

  test("P0-3: canonical IPv6 SSRF blocking, bracketed hostnames, and live startSafeEgressProxy() enforcement", async () => {
    const net = await import("node:net");
    const { isPrivateIpv6, isPrivateIp, startSafeEgressProxy } = await import(
      "../src/security/urlGuard.ts"
    );

    // Canonical IPv6 blocks expanded loopback, IPv4-mapped, NAT64, 6to4, Teredo, ULA, link-local, multicast, doc
    for (const privV6 of [
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "0000:0000:0000:0000:0000:0000:0000:0001",
      "::ffff:127.0.0.1",
      "0:0:0:0:0:ffff:127.0.0.1",
      "0:0:0:0:0:ffff:7f00:0001",
      "0:0:0:0:0:0:127.0.0.1",
      "64:ff9b::127.0.0.1",
      "0064:ff9b:1::1",
      "2002:7f00:0001::1",
      "2001:0000:4136:e378::1",
      "2001:db8::1",
      "fdaa:0:1::2",
      "fe80::1",
      "ff02::1",
    ]) {
      expect(isPrivateIpv6(privV6)).toBe(true);
      expect(isPrivateIp(privV6)).toBe(true);
    }
    expect(isPrivateIpv6("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);

    // Bracketed IPv6 hostnames are caught by isBlockedHostname
    expect(isBlockedHostname("[::1]")).toBe(true);
    expect(isBlockedHostname("[::ffff:127.0.0.1]")).toBe(true);
    expect(isBlockedHostname("[0:0:0:0:0:0:0:1]")).toBe(true);
    expect(isBlockedHostname("[fdaa::1]")).toBe(true);
    expect(isBlockedHostname("[2606:4700:4700::1111]")).toBe(false);

    // Live startSafeEgressProxy() rejects plain HTTP & private/internal/non-443 CONNECT
    const proxy = await startSafeEgressProxy();
    try {
      const plainRes = await fetch(`${proxy.url}/test`);
      expect(plainRes.status).toBe(403);

      const sendRawConnect = (authority: string) =>
        new Promise<string>((resolve, reject) => {
          const sock = net.connect({ host: "127.0.0.1", port: proxy.port }, () => {
            sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
          });
          let data = "";
          sock.on("data", (chunk) => {
            data += chunk.toString("utf-8");
          });
          sock.on("end", () => resolve(data));
          sock.on("close", () => resolve(data));
          sock.on("error", reject);
        });

      expect(await sendRawConnect("127.0.0.1:443")).toContain("403 Forbidden");
      expect(await sendRawConnect("sprite.internal:443")).toContain("403 Forbidden");
      expect(await sendRawConnect("example.com:80")).toContain("403 Forbidden");
      expect(await sendRawConnect("[::1]:443")).toContain("403 Forbidden");
    } finally {
      await proxy.close();
    }
  });

  test("P1-2, P3-5: MCP talk_to_creator enforces 2000-char cap + rate limit, aligns rate card, and HTTP rejects invalid quote statuses", async () => {
    // 1. MCP get_creator_profile rate card aligns with engine.ts ($49/$199/$299/$399/$75)
    const profRes = await reqJson("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "get_creator_profile", arguments: {} },
      },
    });
    const profText = (profRes.json.result as { content: Array<{ text: string }> }).content[0].text;
    const prof = JSON.parse(profText) as { rateCard: Record<string, number | boolean> };
    expect(prof.rateCard.engagementDepositUsd).toBe(49);
    expect(prof.rateCard.base45sOrganicUsd).toBe(199);
    expect(prof.rateCard.darkPosting30dUsd).toBe(299);
    expect(prof.rateCard.darkPosting90dUsd).toBe(399);
    expect(prof.rateCard.rawFootageUsd).toBe(75);

    // 2. MCP talk_to_creator rejects > 2000-char messages
    const tooLong = await reqJson("/mcp", {
      method: "POST",
      token: tokenA,
      body: {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "talk_to_creator",
          arguments: { threadId: "thr_missing", message: "a".repeat(2001) },
        },
      },
    });
    const tooLongRes = tooLong.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(tooLongRes.isError).toBe(true);
    expect(tooLongRes.content[0].text).toContain("2000");

    // HTTP chat message endpoint also rejects > 2000-char messages
    const httpTooLong = await reqJson(`/api/tenant/threads/${threadIdA}/messages`, {
      method: "POST",
      token: tokenA,
      body: { message: "b".repeat(2001) },
    });
    expect(httpTooLong.status).toBe(400);

    // 3. MCP talk_to_creator rate-limits bursts (>30 calls)
    let hitRateLimit = false;
    for (let i = 0; i < 32; i++) {
      const r = await reqJson("/mcp", {
        method: "POST",
        token: tokenA,
        body: {
          jsonrpc: "2.0",
          id: 100 + i,
          method: "tools/call",
          params: {
            name: "talk_to_creator",
            arguments: { threadId: "thr_nonexistent", message: "hello" },
          },
        },
      });
      const txt = (r.json.result as { content: Array<{ text: string }> }).content[0].text;
      if (txt.includes("Rate limit reached")) {
        hitRateLimit = true;
        break;
      }
    }
    expect(hitRateLimit).toBe(true);

    // 4. Customer quote status route rejects "draft" and "proposed" (400)
    for (const badStatus of ["draft", "proposed"]) {
      const r = await reqJson(`/api/tenant/quotes/${quoteIdA}/status`, {
        method: "POST",
        token: tokenA,
        body: { status: badStatus },
      });
      expect(r.status).toBe(400);
    }
  });

  test("P2-1, P2-4, P3-3: minimizes /api/health, adds /api/owner/health, gates /api/auth/demo, enforces REQUIRE_GATEWAY_AUTH & 12-char password + 2-part tokens", async () => {
    const { verifyToken, verifyProxyAuthHeader } = await import("../src/auth/tenants.ts");

    // 1. Unauthenticated /api/health is minimal and omits internal diagnostics
    const health = await reqJson("/api/health");
    expect(health.status).toBe(200);
    expect(health.json).toEqual({
      ok: true,
      service: "deep-creator-sprite",
      status: "ok",
    });
    expect(health.text).not.toContain("gatewayBaseUrl");
    expect(health.text).not.toContain("binaryPath");
    expect(health.text).not.toContain("homeDir");

    // /api/owner/health fails closed without owner token and returns diagnostics with owner token
    expect((await reqJson("/api/owner/health")).status).toBe(403);
    const ownerTok = await getOwnerToken();
    const ownerHealth = await reqJson("/api/owner/health", {
      headers: { "X-Owner-Token": ownerTok },
    });
    expect(ownerHealth.status).toBe(200);
    expect(ownerHealth.json.brain).toBeDefined();
    expect(ownerHealth.json.connectors).toBeDefined();

    // 2. /api/auth/demo is disabled by default (403) when ENABLE_DEMO_AUTH is unset
    const prevDemo = process.env.ENABLE_DEMO_AUTH;
    delete process.env.ENABLE_DEMO_AUTH;
    try {
      const demoOff = await reqJson("/api/auth/demo", {
        method: "POST",
        body: { slot: "fly" },
      });
      expect(demoOff.status).toBe(403);
    } finally {
      if (prevDemo !== undefined) process.env.ENABLE_DEMO_AUTH = prevDemo;
    }

    // 3. Password minimum >= 12 chars
    const shortPw = await reqJson("/api/auth/register", {
      method: "POST",
      body: {
        email: "short@brand.test",
        password: "shortpw123",
        brandName: "Short PW",
      },
    });
    expect(shortPw.status).toBe(400);
    expect(String(shortPw.json.error)).toContain("12");

    // 4. Strict 2-part dot-delimited HMAC token check
    expect(await verifyToken(`${tokenA}.extra`)).toBeNull();
    expect(
      verifyProxyAuthHeader("a.b.c", "test-gateway-secret-32-bytes-min"),
    ).toBeNull();

    // 5. REQUIRE_GATEWAY_AUTH=1 blocks /api/auth/register, /api/auth/login (403) and direct Bearer auth (401)
    const prevReqGw = process.env.REQUIRE_GATEWAY_AUTH;
    process.env.REQUIRE_GATEWAY_AUTH = "1";
    try {
      expect(
        (await reqJson("/api/auth/register", {
          method: "POST",
          body: { email: "x@y.test", password: "very-strong-password-1", brandName: "X" },
        })).status,
      ).toBe(403);
      expect(
        (await reqJson("/api/auth/login", {
          method: "POST",
          body: { email: "alpha@brand-a.test", password: "strong-password-a" },
        })).status,
      ).toBe(403);
      expect(
        (await reqJson("/api/tenant/workspace", { token: tokenA })).status,
      ).toBe(401);
      // Owner routes still work
      expect(
        (await reqJson("/api/owner/health", { headers: { "X-Owner-Token": ownerTok } })).status,
      ).toBe(200);
    } finally {
      if (prevReqGw === undefined) delete process.env.REQUIRE_GATEWAY_AUTH;
      else process.env.REQUIRE_GATEWAY_AUTH = prevReqGw;
    }
  });

  test("P2-3, P2-5: atomic claimDeliverableForProduction, attachProductionJob, orphan producing recovery, and thread-scoped getAcceptedQuote", async () => {
    const authC = {
      role: "customer" as const,
      customerId: "cust_race_99887766",
      email: "race@brand-c.test",
      brandName: "Race Brand",
    };
    const storeC = openCustomerStore(authC);
    const thr1 = storeC.createThread({ title: "Thread One" });
    const thr2 = storeC.createThread({ title: "Thread Two" });

    // P2-5: Accepted quote in Thread 1 MUST NOT be returned when querying Thread 2 (no cross-thread fallback!)
    const q1 = storeC.upsertQuote({
      threadId: thr1.id,
      title: "Thread 1 Quote",
      deliverablesSummary: "1x 45s",
      baseRateUsd: 199,
      status: "proposed",
    });
    storeC.transitionQuoteStatus(q1.id, "accepted", { actorEmail: authC.email });
    expect(storeC.getAcceptedQuote(undefined, thr1.id)?.id).toBe(q1.id);
    expect(storeC.getAcceptedQuote(undefined, thr2.id)).toBeNull();
    expect(storeC.getAcceptedQuote(q1.id, thr2.id)).toBeNull();
    expect(storeC.getAcceptedQuote()).toBeNull();

    // P2-3: Atomic claim allows only 1 concurrent claim; attachProductionJob works on 'producing' row
    const del = storeC.createPitchedDeliverable({
      threadId: thr1.id,
      quoteId: q1.id,
      episodeSlug: "2026-12-27-race-cut",
      title: "Race Cut",
      brollUrl: "https://example.com",
      outfit: "Rain Shell",
      brief: {
        hookAngle: "Hook",
        keyProofPoints: ["Proof"],
        tradeoffOrCaveat: "Caveat",
        brollUrl: "https://example.com",
        targetDurationSec: 45,
        minDurationSec: 40,
        maxDurationSec: 52,
      },
    });
    storeC.transitionDeliverableStatus(del.id, "brief_locked");

    const claim1 = storeC.claimDeliverableForProduction(del.id);
    const claim2 = storeC.claimDeliverableForProduction(del.id);
    expect(claim1.claimed).toBe(true);
    expect(claim1.previousStatus).toBe("brief_locked");
    expect(claim2.claimed).toBe(false);

    const attached = storeC.attachProductionJob(del.id, {
      episodeSlug: "2026-12-27-race-cut-v1",
      outfit: "Rain Shell",
      activeJobId: "tjob_attached_1",
      quoteId: q1.id,
      version: 1,
    });
    expect(attached.status).toBe("producing");
    expect(attached.jobId).toBe("tjob_attached_1");
    expect(attached.episodeSlug).toBe("2026-12-27-race-cut-v1");

    // Orphaned 'producing' deliverable with ZERO render_jobs rows recovers cleanly on DB reopen!
    expect(storeC.listRenderJobs().length).toBe(0);
    closeAllTenantDbsForTest();
    const reopenedC = openCustomerStore(authC);
    expect(reopenedC.getDeliverable(del.id)?.status).toBe("brief_locked");
  });

  test("P2-7, P3-1: public/index.html has zero inline onclick handlers + escapes single quotes; buildSanitizedAcpEnv strips secrets", async () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), "public", "index.html"), "utf-8");
    expect(html).not.toMatch(/\bonclick\s*=/i);
    expect(html).toContain("replace(/'/g,'&#39;')");
    expect(html).toContain("document.addEventListener('click'");

    const { buildSanitizedAcpEnv } = await import("../src/connectors/antigravity.ts");
    const sanitized = buildSanitizedAcpEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/home/sprite",
      OWNER_TOKEN: "own_super_secret",
      SESSION_SIGNING_SECRET: "sess_super_secret_32_bytes_long_xx",
      SPRITE_GATEWAY_SECRET: "gw_super_secret_32_bytes_long_xxxx",
      RANDOM_API_KEY: "should_not_pass",
    });
    expect(sanitized.PATH).toBe("/usr/bin:/bin");
    expect(sanitized.HOME).toBe("/home/sprite");
    expect(sanitized.OWNER_TOKEN).toBeUndefined();
    expect(sanitized.SESSION_SIGNING_SECRET).toBeUndefined();
    expect(sanitized.SPRITE_GATEWAY_SECRET).toBeUndefined();
    expect(sanitized.RANDOM_API_KEY).toBeUndefined();
  });

  test("MCP brand surface role-filters owner_* tools, scrubs internal jargon, handles Streamable HTTP notifications/ping, and exposes optional PUBLIC_WORKSPACE_URL", async () => {
    const expectedBrandTools = [
      "get_creator_profile",
      "list_my_threads",
      "talk_to_creator",
      "get_my_context_layer",
      "get_my_render_job",
    ];
    const forbiddenJargon = ["sqlite", "pinecone", "sprite", "cast bible", "fly.io"];

    // 1. Non-owner (both unauthenticated and customer-authenticated) GET /mcp & tools/list return ONLY 5 brand tools and zero internal jargon
    for (const authOpts of [{}, { token: tokenA }]) {
      const getRes = await reqJson("/mcp", authOpts);
      expect(getRes.status).toBe(200);
      expect(getRes.json.name).toBe("creator-studio-mcp");
      expect(getRes.json.protocolVersion).toBe("2025-06-18");
      const getTools = getRes.json.tools as string[];
      expect(getTools).toEqual(expectedBrandTools);
      expect(getTools.some((t) => t.startsWith("owner_"))).toBe(false);
      for (const term of forbiddenJargon) {
        expect(getRes.text.toLowerCase()).not.toContain(term);
      }

      const listRes = await reqJson("/mcp", {
        method: "POST",
        ...authOpts,
        body: { jsonrpc: "2.0", id: 201, method: "tools/list" },
      });
      expect(listRes.status).toBe(200);
      const listTools = (listRes.json.result as { tools: Array<{ name: string }> }).tools;
      expect(listTools.map((t) => t.name)).toEqual(expectedBrandTools);
      expect(listTools.some((t) => t.name.startsWith("owner_"))).toBe(false);
      for (const term of forbiddenJargon) {
        expect(listRes.text.toLowerCase()).not.toContain(term);
      }
    }

    // Customer-visible tool payloads also scrub internal jargon
    const profileCall = await reqJson("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 202,
        method: "tools/call",
        params: { name: "get_creator_profile", arguments: {} },
      },
    });
    const threadsCall = await reqJson("/mcp", {
      method: "POST",
      token: tokenA,
      body: {
        jsonrpc: "2.0",
        id: 203,
        method: "tools/call",
        params: { name: "list_my_threads", arguments: {} },
      },
    });
    for (const payloadText of [profileCall.text, threadsCall.text]) {
      for (const term of forbiddenJargon) {
        expect(payloadText.toLowerCase()).not.toContain(term);
      }
    }

    // 2. Owner GET /mcp & tools/list return all 9 tools
    const ownerTok = await getOwnerToken();
    const ownerGet = await reqJson("/mcp", {
      headers: { "X-Owner-Token": ownerTok },
    });
    expect(ownerGet.status).toBe(200);
    expect((ownerGet.json.tools as string[]).length).toBe(9);
    expect((ownerGet.json.tools as string[]).filter((t) => t.startsWith("owner_")).length).toBe(4);

    const ownerList = await reqJson("/mcp", {
      method: "POST",
      headers: { "X-Owner-Token": ownerTok },
      body: { jsonrpc: "2.0", id: 204, method: "tools/list" },
    });
    expect(ownerList.status).toBe(200);
    const ownerListTools = (
      ownerList.json.result as {
        tools: Array<{
          name: string;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>;
      }
    ).tools;
    expect(ownerListTools.length).toBe(9);
    expect(ownerListTools.filter((t) => t.name.startsWith("owner_")).length).toBe(4);

    // 2b. Brand read-only tools expose readOnlyHint: true + title; talk_to_creator marks readOnlyHint: false, destructiveHint: false + title
    const byName = new Map(ownerListTools.map((t) => [t.name, t]));
    const expectedReadOnlyTitles: Record<string, string> = {
      get_creator_profile: "Get Creator Profile",
      list_my_threads: "List Brand Threads",
      get_my_context_layer: "Get Brand Workspace",
      get_my_render_job: "Get Render Job Status",
    };
    for (const [roName, title] of Object.entries(expectedReadOnlyTitles)) {
      expect(byName.get(roName)?.annotations).toEqual({
        title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    expect(byName.get("talk_to_creator")?.annotations).toEqual({
      title: "Message Creator",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });

    // 3. initialize echoes 2025-06-18 / 2025-03-26, defaults to 2025-06-18, and returns generic serverInfo.name (or MCP_SERVER_NAME)
    const initDefault = await reqJson("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 205, method: "initialize", params: {} },
    });
    expect(initDefault.status).toBe(200);
    const initDefaultRes = initDefault.json.result as {
      protocolVersion: string;
      serverInfo: { name: string; version: string };
    };
    expect(initDefaultRes.protocolVersion).toBe("2025-06-18");
    expect(initDefaultRes.serverInfo.name).toBe("creator-studio-mcp");

    const init20250618 = await reqJson("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 206,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      },
    });
    expect((init20250618.json.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");

    const init20250326 = await reqJson("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 207,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      },
    });
    expect((init20250326.json.result as { protocolVersion: string }).protocolVersion).toBe("2025-03-26");

    const get20250326 = await reqJson("/mcp", {
      headers: { "MCP-Protocol-Version": "2025-03-26" },
    });
    expect(get20250326.json.protocolVersion).toBe("2025-03-26");

    const prevServerName = process.env.MCP_SERVER_NAME;
    process.env.MCP_SERVER_NAME = "custom-studio-mcp";
    try {
      const initCustom = await reqJson("/mcp", {
        method: "POST",
        body: { jsonrpc: "2.0", id: 208, method: "initialize", params: {} },
      });
      expect(
        (initCustom.json.result as { serverInfo: { name: string } }).serverInfo.name,
      ).toBe("custom-studio-mcp");
      const getCustom = await reqJson("/mcp");
      expect(getCustom.json.name).toBe("custom-studio-mcp");
    } finally {
      if (prevServerName === undefined) delete process.env.MCP_SERVER_NAME;
      else process.env.MCP_SERVER_NAME = prevServerName;
    }

    // 4. notifications/* (no id) returns 202 empty body; ping (with id) returns 200 JSON-RPC result
    const notifInit = await reqJson("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(notifInit.status).toBe(202);
    expect(notifInit.text).toBe("");

    const notifCancel = await reqJson("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
    });
    expect(notifCancel.status).toBe(202);
    expect(notifCancel.text).toBe("");

    const pingRes = await reqJson("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 209, method: "ping" },
    });
    expect(pingRes.status).toBe(200);
    expect(pingRes.json).toEqual({ jsonrpc: "2.0", id: 209, result: {} });

    // 5. PUBLIC_WORKSPACE_URL appears in get_my_context_layer when configured and is omitted when unset
    const prevWorkspaceUrl = process.env.PUBLIC_WORKSPACE_URL;
    delete process.env.PUBLIC_WORKSPACE_URL;
    try {
      const ctxUnset = await reqJson("/mcp", {
        method: "POST",
        token: tokenA,
        body: {
          jsonrpc: "2.0",
          id: 210,
          method: "tools/call",
          params: { name: "get_my_context_layer", arguments: {} },
        },
      });
      const parsedUnset = JSON.parse(
        (ctxUnset.json.result as { content: Array<{ text: string }> }).content[0].text,
      ) as Record<string, unknown>;
      expect("workspaceUrl" in parsedUnset).toBe(false);

      process.env.PUBLIC_WORKSPACE_URL = "https://studio.example.com/app";
      const ctxSet = await reqJson("/mcp", {
        method: "POST",
        token: tokenA,
        body: {
          jsonrpc: "2.0",
          id: 211,
          method: "tools/call",
          params: { name: "get_my_context_layer", arguments: {} },
        },
      });
      const parsedSet = JSON.parse(
        (ctxSet.json.result as { content: Array<{ text: string }> }).content[0].text,
      ) as Record<string, unknown>;
      expect(parsedSet.workspaceUrl).toBe("https://studio.example.com/app");
    } finally {
      if (prevWorkspaceUrl === undefined) delete process.env.PUBLIC_WORKSPACE_URL;
      else process.env.PUBLIC_WORKSPACE_URL = prevWorkspaceUrl;
    }
  });

  test("Zero-secret Box Sprites connector export endpoint and delivery.boxExport config", async () => {
    const ownerTok = await getOwnerToken();
    const authBox = {
      role: "customer" as const,
      customerId: "cust_box_a1b2c3d4",
      email: "box@brand-box.test",
      brandName: "Box Brand",
    };
    const storeBox = openCustomerStore(authBox);
    const thr = storeBox.createThread({ title: "Box Delivery Thread" });
    const del = storeBox.createPitchedDeliverable({
      threadId: thr.id,
      episodeSlug: "2026-12-27-box-cut-v1",
      title: "Box Cut",
      brollUrl: "https://example.com",
      outfit: "Rain Shell",
      brief: {
        hookAngle: "Hook",
        keyProofPoints: ["Proof"],
        tradeoffOrCaveat: "Caveat",
        brollUrl: "https://example.com",
        targetDurationSec: 45,
        minDurationSec: 40,
        maxDurationSec: 52,
      },
    });
    const epDir = path.join(getTenantMediaDir(authBox.customerId), del.episodeSlug);
    fs.mkdirSync(epDir, { recursive: true });
    fs.writeFileSync(path.join(epDir, "final.mp4"), Buffer.from("fake-mp4-bytes"));
    fs.writeFileSync(path.join(epDir, "captions.srt"), "1\n00:00:00,000 --> 00:00:01,000\nHello\n");

    // 1. Unauthorized call rejected with 403
    const unauth = await reqJson(
      `/api/owner/tenants/${authBox.customerId}/deliverables/${del.id}/export-box`,
      { method: "POST" },
    );
    expect(unauth.status).toBe(403);

    // 2. Loopback fake Fly.io Sprites Gateway verifies zero-secret Box folder + file upload
    const boxCalls: Array<{ method: string; path: string }> = [];
    let gwPort = 0;
    const fakeGateway = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req: Request): Promise<Response> {
        const u = new URL(req.url);
        if (u.pathname === "/v1/gateway/list") {
          return Response.json({
            connections: [
              {
                id: "box_conn_test",
                provider: "box",
                display_name: "Box",
                gateway_base_url: `http://127.0.0.1:${gwPort}/v1/gateway/box/box_conn_test`,
              },
            ],
            restricted: [],
            available: [],
          });
        }
        boxCalls.push({ method: req.method, path: u.pathname });
        if (u.pathname.endsWith("/2.0/folders")) {
          return Response.json({ id: "folder_999" }, { status: 201 });
        }
        if (u.pathname.endsWith("/api/2.0/files/content")) {
          return Response.json({ entries: [{ id: "file_1" }] }, { status: 201 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    gwPort = fakeGateway.port ?? 0;

    const prevGwOrigin = process.env.SPRITE_GATEWAY_ORIGIN;
    process.env.SPRITE_GATEWAY_ORIGIN = `http://127.0.0.1:${gwPort}`;
    try {
      const okRes = await reqJson(
        `/api/owner/tenants/${authBox.customerId}/deliverables/${del.id}/export-box`,
        {
          method: "POST",
          headers: { "X-Owner-Token": ownerTok },
        },
      );
      expect(okRes.status).toBe(200);
      expect(okRes.json.ok).toBe(true);
      expect(okRes.json.uploaded).toEqual(["final.mp4", "captions.srt"]);
      expect(boxCalls.some((c) => c.path.endsWith("/2.0/folders"))).toBe(true);
      expect(boxCalls.filter((c) => c.path.endsWith("/api/2.0/files/content")).length).toBe(2);
    } finally {
      fakeGateway.stop(true);
      if (prevGwOrigin === undefined) delete process.env.SPRITE_GATEWAY_ORIGIN;
      else process.env.SPRITE_GATEWAY_ORIGIN = prevGwOrigin;
    }
  });
});
