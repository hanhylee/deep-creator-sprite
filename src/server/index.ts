import fs from "node:fs/promises";
import path from "node:path";
import {
  authenticateOwner,
  authenticateRequest,
  buildClearCookieHeader,
  buildSessionCookieHeader,
  getOrCreateDemoCustomer,
  isHttpsRequest,
  loginCustomer,
  registerCustomer,
  revokeAuthContext,
} from "../auth/tenants.ts";
import {
  listActivity,
  runAutonomousHeartbeat,
  updateActivityStatus,
} from "../agent/heartbeat.ts";
import {
  createRoutine,
  deleteRoutine,
  listRoutines,
  toggleRoutine,
} from "../agent/routines.ts";
import {
  getActiveBrainDriver,
  getAntigravityStatus,
  setActiveBrainDriver,
} from "../connectors/antigravity.ts";
import { getConnectorSummary } from "../connectors/gateway.ts";
import {
  checkNostaConnector,
  syncNostaProductionFlow,
} from "../connectors/nosta.ts";
import {
  checkBufferConnector,
  checkContextDevConnector,
  getGitHubUser,
  uploadEpisodeToBox,
} from "../connectors/services.ts";
import {
  getTenantJob,
  listTenantJobs,
  runContractorTurn,
  startDeliverableProduction,
} from "../contractor/engine.ts";
import { queryEpisodeMemory } from "../connectors/services.ts";
import { handleMcpRequest } from "../mcp/server.ts";
import { runProc } from "../media/assembler.ts";
import {
  resolveProductionConfig,
  type PartialProductionConfig,
} from "../media/pipeline.ts";
import {
  CAST_ROOT,
  fetchCityWeather,
  getActivePersonaId,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
  setActivePersonaId,
  regenerateProfileCard,
  saveCastProfile,
  type StructuredCastBible,
} from "../pipeline/cast.ts";
import { createSpriteCheckpoint } from "../pipeline/studio.ts";
import { assertSafePublicUrl, RateLimiter } from "../security/urlGuard.ts";
import {
  getTenantMediaDir,
  openCustomerStore,
  type DeliverableStatus,
  type QuoteStatus,
  type TalkingPoint,
} from "../storage/customerStore.ts";

const PORT = Number.parseInt(process.env.PORT || "8080", 10);
const PUBLIC_DIR = path.resolve(process.cwd(), "public");

// Rate limiters: protect LLM/render spend on public URL without impeding demos
const messageLimiter = new RateLimiter(30, 5 * 60_000); // 30 turns per 5 min per customer
const authLimiter = new RateLimiter(30, 5 * 60_000); // 30 auth attempts per 5 min per IP
const produceLimiter = new RateLimiter(3, 10 * 60_000); // 3 production starts per 10 min per customer

// Exact allowlist of customer-accessible files within an episode directory
const ALLOWED_TENANT_MEDIA_PATHS = new Set([
  "preview.mp4",
  "final.mp4",
  "cover-9x16.jpg",
  "qa/qa-beats.png",
  "qa/qa-phone-360.png",
]);

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      ...(extraHeaders || {}),
    },
  });
}

function safeSegment(seg: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(seg) || seg.includes("..")) {
    throw new Error(`Invalid path segment: ${seg}`);
  }
  return seg;
}

function clientIp(req: Request): string {
  return (
    req.headers.get("fly-client-ip")?.trim() ||
    req.headers.get("cf-connecting-ip")?.trim() ||
    "direct"
  );
}

async function listSpriteCheckpoints(): Promise<string> {
  try {
    const res = await runProc("sprite-env", ["checkpoint", "list"]);
    return res.stdout.trim() || res.stderr.trim() || "No checkpoints yet.";
  } catch {
    return "sprite-env unavailable (local mode)";
  }
}

async function serveFileWithRange(
  baseDir: string,
  relParts: string[],
  req: Request,
): Promise<Response> {
  const safeParts = relParts.map(safeSegment);
  const absBase = path.resolve(baseDir);
  const resolved = path.resolve(absBase, ...safeParts);
  if (resolved !== absBase && !resolved.startsWith(absBase + path.sep)) {
    return json({ error: "Forbidden path" }, 403);
  }
  const file = Bun.file(resolved);
  if (!(await file.exists())) {
    return new Response("Not found", { status: 404 });
  }
  const size = file.size;
  const contentType = file.type || "application/octet-stream";
  const range = req.headers.get("range");
  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number.parseInt(m[1], 10);
      const end = m[2] ? Math.min(Number.parseInt(m[2], 10), size - 1) : size - 1;
      if (start < size && end >= start) {
        return new Response(file.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    }
  }
  return new Response(file, {
    headers: {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Strict allowlist of public static Cast files (never serves episodes/ or private data)
const PUBLIC_CAST_FILE_RE =
  /^(avatar-orig\.(jpg|png)|profile-card\.png|reference-sheet\.png|wardrobe\/[a-zA-Z0-9._-]+\.(jpg|png)|belongings\/[a-zA-Z0-9._-]+\.(jpg|png))$/;

export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const { pathname } = url;

  try {
    // -----------------------------------------------------------------------
    // 1. PUBLIC STUDIO UI & MCP ENDPOINT
    // -----------------------------------------------------------------------
    if (pathname === "/" || pathname === "/index.html") {
      return new Response(Bun.file(path.join(PUBLIC_DIR, "index.html")), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (pathname === "/mcp") {
      return handleMcpRequest(req);
    }

    if (pathname === "/api/health" && req.method === "GET") {
      return json({
        ok: true,
        service: "deep-creator-sprite",
        status: "ok",
      });
    }

    if (pathname === "/api/owner/health" && req.method === "GET") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const connectors = await getConnectorSummary();
      const ghUser = await getGitHubUser().catch(() => null);
      const buffer = await checkBufferConnector().catch(() => ({
        connected: false,
        detail: "unavailable",
      }));
      const contextDev = await checkContextDevConnector().catch(() => ({
        connected: false,
        via: "context-public" as const,
        detail: "unavailable",
      }));
      const activePersonaId = await getActivePersonaId();
      const [brainDriver, antigravity, nosta, productionConfig] = await Promise.all([
        getActiveBrainDriver(),
        getAntigravityStatus(),
        checkNostaConnector(),
        resolveProductionConfig({ castDir: path.join(CAST_ROOT, activePersonaId) }),
      ]);
      return json({
        ok: true,
        status: "ok",
        service: "deep-creator-sprite",
        activePersonaId,
        brain: {
          driver: brainDriver,
          antigravity,
        },
        nosta,
        productionConfig,
        zeroSecretsOnSprite: true,
        deterministicTenantIsolation: true,
        isolationModel: {
          auth: "HMAC-SHA256 HttpOnly SameSite=Strict cookie + Bearer token (scrypt password hashes, JTI revocation)",
          storage: "Physical per-customer SQLite WAL DB (data/tenants/<customerId>/state.sqlite, 0600)",
          vectors: "Per-customer Pinecone namespace (cust:<customerId>)",
          media: "Per-customer isolated episode directory (data/tenants/<customerId>/episodes/)",
        },
        mcpEndpoint: "/mcp",
        connectors,
        contextDev,
        githubUser: ghUser?.login ?? null,
        buffer,
        timestamp: new Date().toISOString(),
      });
    }

    // -----------------------------------------------------------------------
    // 2. PUBLIC READ-ONLY CREATOR PORTFOLIO & ORGANIC ACTIVITY
    // -----------------------------------------------------------------------
    if (pathname === "/api/creator/active" && req.method === "GET") {
      const activePersonaId = await getActivePersonaId();
      const cast = await loadCastProfile(activePersonaId);
      const weather = cast.bible
        ? await fetchCityWeather(
            cast.bible.city,
            cast.bible.latitude,
            cast.bible.longitude,
          ).catch(() => null)
        : null;
      return json({
        activePersonaId,
        id: cast.id,
        displayName: cast.displayName,
        hasAvatar: cast.hasAvatar,
        hasProfileCard: cast.hasProfileCard,
        bible: cast.bible,
        voiceProfile: cast.voiceProfile,
        weather,
        recommendedOutfit: pickOutfitForWeather(cast, weather),
      });
    }

    if (pathname === "/api/creator/active" && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as { personaId?: string };
      if (!body.personaId) return json({ error: "personaId is required" }, 400);
      const activePersonaId = await setActivePersonaId(safeSegment(body.personaId));
      return json({ ok: true, activePersonaId });
    }

    if (pathname === "/api/brain/driver" && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as { driver?: string };
      if (body.driver !== "antigravity" && body.driver !== "openrouter") {
        return json({ error: "driver must be 'antigravity' or 'openrouter'" }, 400);
      }
      const driver = await setActiveBrainDriver(body.driver);
      const antigravity = await getAntigravityStatus();
      return json({ ok: true, driver, antigravity });
    }

    if (pathname === "/api/cast" && req.method === "GET") {
      const ids = await listPersonas();
      const profiles = await Promise.all(ids.map((id) => loadCastProfile(id)));
      return json({
        personas: profiles.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          hasProfileCard: p.hasProfileCard,
          bible: p.bible,
          voiceProfile: p.voiceProfile,
        })),
      });
    }

    const castMatch = pathname.match(/^\/api\/cast\/([^/]+)$/);
    if (castMatch && req.method === "GET") {
      const p = await loadCastProfile(safeSegment(castMatch[1]));
      return json({
        id: p.id,
        displayName: p.displayName,
        hasProfileCard: p.hasProfileCard,
        bible: p.bible,
        voiceProfile: p.voiceProfile,
      });
    }

    const weatherMatch = pathname.match(/^\/api\/cast\/([^/]+)\/weather$/);
    if (weatherMatch && req.method === "GET") {
      const cast = await loadCastProfile(safeSegment(weatherMatch[1]));
      if (!cast.bible) {
        return json({ weather: null, recommendedOutfit: pickOutfitForWeather(cast, null) });
      }
      const weather = await fetchCityWeather(
        cast.bible.city,
        cast.bible.latitude,
        cast.bible.longitude,
      ).catch(() => null);
      return json({ weather, recommendedOutfit: pickOutfitForWeather(cast, weather) });
    }

    const castFileMatch = pathname.match(/^\/api\/cast\/([^/]+)\/file\/(.+)$/);
    if (castFileMatch && req.method === "GET") {
      const personaId = safeSegment(castFileMatch[1]);
      const rel = castFileMatch[2];
      if (!PUBLIC_CAST_FILE_RE.test(rel)) {
        return json({ error: "Not found" }, 404);
      }
      return serveFileWithRange(
        path.join(CAST_ROOT, personaId),
        rel.split("/"),
        req,
      );
    }

    if (pathname === "/api/activity" && req.method === "GET") {
      return json({ activity: await listActivity() });
    }

    // -----------------------------------------------------------------------
    // 3. CUSTOMER AUTHENTICATION (REGISTER / LOGIN / DEMO / LOGOUT / ME)
    // -----------------------------------------------------------------------
    if (pathname === "/api/auth/register" && req.method === "POST") {
      if (process.env.REQUIRE_GATEWAY_AUTH === "1") {
        return json(
          { error: "Direct authentication is disabled; authenticate through the gateway." },
          403,
        );
      }
      const lim = authLimiter.allow(`reg:${clientIp(req)}`);
      if (!lim.ok) {
        return json({ error: "Too many auth requests, try again shortly." }, 429, {
          "Retry-After": String(lim.retryAfterSec),
        });
      }
      const body = (await req.json()) as {
        email?: string;
        password?: string;
        brandName?: string;
        brandUrl?: string;
      };
      if (body.brandUrl?.trim()) {
        try {
          await assertSafePublicUrl(body.brandUrl.trim());
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      try {
        const { account, token } = await registerCustomer({
          email: body.email || "",
          password: body.password || "",
          brandName: body.brandName || "",
          brandUrl: body.brandUrl || "",
        });
        // Initialize isolated tenant SQLite store immediately with brandUrl
        const store = openCustomerStore({
          role: "customer",
          customerId: account.customerId,
          email: account.email,
          brandName: account.brandName,
        });
        if (account.brandUrl) {
          store.updateBrandProfile({ brandUrl: account.brandUrl });
        }
        return json(
          {
            ok: true,
            account,
            token,
            isolation: {
              customerId: store.customerId,
              sqliteFile: `tenants/${store.customerId}/state.sqlite`,
              pineconeNamespace: store.pineconeNamespace,
            },
          },
          201,
          { "Set-Cookie": buildSessionCookieHeader(token, isHttpsRequest(req)) },
        );
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (pathname === "/api/auth/login" && req.method === "POST") {
      if (process.env.REQUIRE_GATEWAY_AUTH === "1") {
        return json(
          { error: "Direct authentication is disabled; authenticate through the gateway." },
          403,
        );
      }
      const lim = authLimiter.allow(`login:${clientIp(req)}`);
      if (!lim.ok) {
        return json({ error: "Too many login attempts, try again shortly." }, 429, {
          "Retry-After": String(lim.retryAfterSec),
        });
      }
      const body = (await req.json()) as { email?: string; password?: string };
      try {
        const { account, token } = await loginCustomer({
          email: body.email || "",
          password: body.password || "",
        });
        const store = openCustomerStore({
          role: "customer",
          customerId: account.customerId,
          email: account.email,
          brandName: account.brandName,
        });
        return json(
          {
            ok: true,
            account,
            token,
            isolation: {
              customerId: store.customerId,
              sqliteFile: `tenants/${store.customerId}/state.sqlite`,
              pineconeNamespace: store.pineconeNamespace,
            },
          },
          200,
          { "Set-Cookie": buildSessionCookieHeader(token, isHttpsRequest(req)) },
        );
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 401);
      }
    }

    if (pathname === "/api/auth/demo" && req.method === "POST") {
      if (process.env.ENABLE_DEMO_AUTH !== "1") {
        return json({ error: "Demo authentication is disabled" }, 403);
      }
      const lim = authLimiter.allow(`demo:${clientIp(req)}`);
      if (!lim.ok) {
        return json({ error: "Too many auth requests, try again shortly." }, 429, {
          "Retry-After": String(lim.retryAfterSec),
        });
      }
      const body = (await req.json().catch(() => ({}))) as { slot?: string };
      const slot = body.slot === "stealth" ? "stealth" : "fly";
      const { account, token } = await getOrCreateDemoCustomer(slot);
      const store = openCustomerStore({
        role: "customer",
        customerId: account.customerId,
        email: account.email,
        brandName: account.brandName,
      });
      if (account.brandUrl && !store.getBrandProfile().brandUrl) {
        store.updateBrandProfile({ brandUrl: account.brandUrl });
      }
      return json(
        {
          ok: true,
          slot,
          account,
          token,
          isolation: {
            customerId: store.customerId,
            sqliteFile: `tenants/${store.customerId}/state.sqlite`,
            pineconeNamespace: store.pineconeNamespace,
          },
        },
        200,
        { "Set-Cookie": buildSessionCookieHeader(token, isHttpsRequest(req)) },
      );
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
      const auth = await authenticateRequest(req);
      await revokeAuthContext(auth);
      return json({ ok: true }, 200, {
        "Set-Cookie": buildClearCookieHeader(isHttpsRequest(req)),
      });
    }

    if (pathname === "/api/auth/me" && req.method === "GET") {
      const auth = await authenticateRequest(req);
      if (!auth) return json({ authenticated: false }, 401);
      const store = openCustomerStore(auth);
      return json({
        authenticated: true,
        account: {
          customerId: auth.customerId,
          email: auth.email,
          brandName: auth.brandName,
          role: auth.role,
        },
        isolation: {
          customerId: store.customerId,
          sqliteFile: `tenants/${store.customerId}/state.sqlite`,
          pineconeNamespace: store.pineconeNamespace,
        },
      });
    }

    // -----------------------------------------------------------------------
    // 4. STRICTLY ISOLATED PER-TENANT CONTRACTOR ROUTES (`/api/tenant/*`)
    //    Deterministic Privacy: AuthContext comes ONLY from signed cookie/Bearer.
    //    Every DB call opens ONLY `data/tenants/<auth.customerId>/state.sqlite`.
    // -----------------------------------------------------------------------
    if (pathname.startsWith("/api/tenant/")) {
      const auth = await authenticateRequest(req);
      if (!auth) {
        return json(
          { error: "Authentication required. Sign in or pass Authorization: Bearer <token>." },
          401,
        );
      }
      const store = openCustomerStore(auth);

      if (pathname === "/api/tenant/workspace" && req.method === "GET") {
        return json({
          isolation: {
            customerId: store.customerId,
            sqliteFile: `tenants/${store.customerId}/state.sqlite`,
            pineconeNamespace: store.pineconeNamespace,
          },
          brandProfile: store.getBrandProfile(),
          threads: store.listThreads(),
          talkingPoints: store.listTalkingPoints(50),
          quotes: store.listQuotes(),
          deliverables: store.listDeliverables(),
          interactions: store.listInteractions(40),
          jobs: listTenantJobs(auth),
        });
      }

      if (pathname === "/api/tenant/profile" && req.method === "GET") {
        return json({
          isolation: {
            customerId: store.customerId,
            sqliteFile: `tenants/${store.customerId}/state.sqlite`,
            pineconeNamespace: store.pineconeNamespace,
          },
          brandProfile: store.getBrandProfile(),
        });
      }

      if (pathname === "/api/tenant/profile" && req.method === "PATCH") {
        const body = (await req.json()) as {
          brandName?: string;
          brandUrl?: string;
          productSummary?: string;
          targetAudience?: string;
          toneNotes?: string;
          ndaLevel?: "standard" | "strict_confidential";
        };
        if (body.brandUrl?.trim()) {
          try {
            await assertSafePublicUrl(body.brandUrl.trim());
          } catch (err) {
            return json({ error: err instanceof Error ? err.message : String(err) }, 400);
          }
        }
        const updated = store.updateBrandProfile({
          brandName: body.brandName?.trim() || undefined,
          brandUrl: body.brandUrl !== undefined ? body.brandUrl.trim() : undefined,
          productSummary: body.productSummary,
          targetAudience: body.targetAudience,
          toneNotes: body.toneNotes,
          ndaLevel:
            body.ndaLevel === "strict_confidential" || body.ndaLevel === "standard"
              ? body.ndaLevel
              : undefined,
        });
        return json({ ok: true, brandProfile: updated });
      }

      if (pathname === "/api/tenant/threads" && req.method === "GET") {
        return json({ threads: store.listThreads() });
      }

      if (pathname === "/api/tenant/threads" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          title?: string;
          topicKind?: "collab" | "negotiation" | "creative" | "social" | "general";
        };
        const thread = store.createThread({
          title: body.title?.trim() || "New Collab Thread",
          topicKind: body.topicKind || "collab",
        });
        return json({ ok: true, thread }, 201);
      }

      const thrMatch = pathname.match(/^\/api\/tenant\/threads\/([^/]+)$/);
      if (thrMatch && req.method === "GET") {
        const tid = safeSegment(thrMatch[1]);
        const thread = store.getThread(tid);
        if (!thread) return json({ error: "Thread not found" }, 404);
        return json({
          thread,
          messages: store.getMessages(tid, 100),
          quotes: store.listQuotes().filter((q) => q.threadId === tid),
          deliverables: store.listDeliverables().filter((d) => d.threadId === tid),
        });
      }

      const thrStatusMatch = pathname.match(/^\/api\/tenant\/threads\/([^/]+)\/status$/);
      if (thrStatusMatch && req.method === "PATCH") {
        const tid = safeSegment(thrStatusMatch[1]);
        const body = (await req.json()) as { status?: "open" | "resolved" };
        if (body.status !== "open" && body.status !== "resolved") {
          return json({ error: "status must be 'open' or 'resolved'" }, 400);
        }
        try {
          const thread = store.transitionThreadStatus(tid, body.status);
          return json({ ok: true, thread });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return json({ error: msg }, msg.includes("not found") ? 404 : 409);
        }
      }

      const thrMsgMatch = pathname.match(/^\/api\/tenant\/threads\/([^/]+)\/messages$/);
      if (thrMsgMatch && req.method === "POST") {
        const lim = messageLimiter.allow(`msg:${auth.customerId}`);
        if (!lim.ok) {
          return json(
            { error: "Rate limit reached for this workspace. Try again in a moment." },
            429,
            { "Retry-After": String(lim.retryAfterSec) },
          );
        }
        const tid = safeSegment(thrMsgMatch[1]);
        if (!store.getThread(tid)) {
          return json({ error: "Thread not found" }, 404);
        }
        const body = (await req.json()) as { message?: string };
        const text = (body.message || "").trim();
        if (!text) return json({ error: "message is required" }, 400);
        if (text.length > 2000) {
          return json({ error: "message exceeds 2000 character limit" }, 400);
        }
        const out = await runContractorTurn({
          auth,
          threadId: tid,
          userMessage: text,
        });
        return json({ ok: true, ...out });
      }

      if (pathname === "/api/tenant/talking-points" && req.method === "GET") {
        const includeSuperseded = url.searchParams.get("includeSuperseded") === "1";
        return json({ talkingPoints: store.listTalkingPoints(50, includeSuperseded) });
      }

      if (pathname === "/api/tenant/pinecone-search" && req.method === "GET") {
        const q = (url.searchParams.get("q") || "").trim();
        if (!q) return json({ error: "q query parameter is required" }, 400);
        const recall = await queryEpisodeMemory(store.pineconeNamespace, q, 5);
        return json({
          customerId: store.customerId,
          pineconeNamespace: store.pineconeNamespace,
          ...recall,
        });
      }

      if (pathname === "/api/tenant/talking-points" && req.method === "POST") {
        const body = (await req.json()) as {
          category?: TalkingPoint["category"];
          content?: string;
          sourceThreadId?: string;
          confidence?: "confirmed" | "proposed";
        };
        if (!body.content?.trim()) return json({ error: "content is required" }, 400);
        const added = store.addTalkingPoints([
          {
            category: body.category || "verified_fact",
            content: body.content.trim(),
            sourceThreadId: body.sourceThreadId || "",
            confidence: body.confidence || "confirmed",
          },
        ]);
        return json({ ok: true, added }, 201);
      }

      const tpDelMatch = pathname.match(/^\/api\/tenant\/talking-points\/([^/]+)$/);
      if (tpDelMatch && req.method === "DELETE") {
        const ok = store.deleteTalkingPoint(safeSegment(tpDelMatch[1]));
        return json({ ok }, ok ? 200 : 404);
      }

      if (pathname === "/api/tenant/quotes" && req.method === "GET") {
        return json({ quotes: store.listQuotes() });
      }

      const qtStatusMatch = pathname.match(/^\/api\/tenant\/quotes\/([^/]+)\/status$/);
      if (qtStatusMatch && req.method === "POST") {
        const qid = safeSegment(qtStatusMatch[1]);
        const body = (await req.json()) as { status?: QuoteStatus; notes?: string };
        const allowed: QuoteStatus[] = [
          "accepted",
          "declined",
          "countered",
        ];
        if (!body.status || !allowed.includes(body.status)) {
          return json({ error: "Valid quote status is required" }, 400);
        }
        try {
          const quote = store.transitionQuoteStatus(qid, body.status, {
            notes: body.notes,
            actorEmail: auth.email,
          });
          if (store.getThread(quote.threadId)) {
            store.appendMessage({
              threadId: quote.threadId,
              role: "assistant",
              content:
                quote.status === "accepted"
                  ? `Locked in! Quote "${quote.title}" ($${quote.totalUsd} USD, ${quote.usageRightsTerm}) is officially accepted by ${auth.email}. Next step: lock the creative brief card (or ask me to pitch one) and I'll roll production.`
                  : `Updated quote "${quote.title}" to ${quote.status}${body.notes ? ` (${body.notes})` : ""}.`,
              cards: [{ type: "quote_card", data: quote as unknown as Record<string, unknown> }],
            });
          }
          return json({ ok: true, quote });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return json({ error: msg }, msg.includes("not found") ? 404 : 409);
        }
      }

      if (pathname === "/api/tenant/deliverables" && req.method === "GET") {
        return json({ deliverables: store.listDeliverables() });
      }

      const delStatusMatch = pathname.match(/^\/api\/tenant\/deliverables\/([^/]+)\/status$/);
      if (delStatusMatch && req.method === "POST") {
        const did = safeSegment(delStatusMatch[1]);
        const body = (await req.json()) as {
          status?: DeliverableStatus;
          revisionNotes?: string;
        };
        // Only customer-controlled transitions are callable here; `producing` and `in_review`
        // are strictly controlled by the server render + Vision QA pipeline!
        const allowedCustomerStatuses: DeliverableStatus[] = [
          "brief_locked",
          "revision_requested",
          "approved",
        ];
        if (!body.status || !allowedCustomerStatuses.includes(body.status)) {
          return json(
            {
              error:
                "Customer deliverable status must be 'brief_locked', 'revision_requested', or 'approved'.",
            },
            400,
          );
        }
        try {
          const deliverable = store.transitionDeliverableStatus(did, body.status, {
            revisionNotes: body.revisionNotes,
          });
          if (deliverable.status === "approved") {
            const nostaMeta = deliverable.evidence?.nosta as
              | { flowId?: string }
              | undefined;
            if (nostaMeta?.flowId) {
              void syncNostaProductionFlow({
                flowId: nostaMeta.flowId,
                status: "complete",
                steps: [
                  {
                    id: "customer_approval",
                    name: "Client Cut Review & Approval",
                    kind: "approval",
                    status: "complete",
                    actor: auth.email,
                    summary: `Approved cut v${deliverable.version} by ${auth.email}`,
                    output: `Deliverable ${deliverable.id} approved`,
                  },
                ],
              });
            }
          }
          if (store.getThread(deliverable.threadId)) {
            const label =
              deliverable.status === "brief_locked"
                ? `Brief locked for "${deliverable.title}" (${deliverable.minDurationSec}-${deliverable.maxDurationSec}s window). Hit Start Production whenever you want me to capture live receipts and cut v${deliverable.version}.`
                : deliverable.status === "revision_requested"
                  ? `Got your revision notes for "${deliverable.title}" v${deliverable.version}: "${deliverable.revisionNotes}". Ready to cut v${deliverable.version + 1} whenever you trigger Render Revision.`
                  : deliverable.status === "approved"
                    ? `Deliverable "${deliverable.title}" (v${deliverable.version}) is officially approved! Thanks for working together.`
                    : `Deliverable "${deliverable.title}" moved to ${deliverable.status}.`;
            store.appendMessage({
              threadId: deliverable.threadId,
              role: "assistant",
              content: label,
              cards: [{ type: "brief_card", data: deliverable as unknown as Record<string, unknown> }],
            });
          }
          return json({ ok: true, deliverable });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes("not found")
            ? 404
            : msg.includes("Revision notes are required")
              ? 400
              : 409;
          return json({ error: msg }, code);
        }
      }

      const delProdMatch = pathname.match(/^\/api\/tenant\/deliverables\/([^/]+)\/produce$/);
      if (delProdMatch && req.method === "POST") {
        const lim = produceLimiter.allow(`prod:${auth.customerId}`);
        if (!lim.ok) {
          return json(
            { error: "Production rate limit reached for this workspace. Try again shortly." },
            429,
            { "Retry-After": String(lim.retryAfterSec) },
          );
        }
        const did = safeSegment(delProdMatch[1]);
        const body = (await req.json().catch(() => ({}))) as {
          revisionNotes?: string;
        };
        try {
          // Intentionally strip any tenant-supplied productionConfig
          const started = await startDeliverableProduction({
            auth,
            deliverableId: did,
            revisionNotesOverride: body.revisionNotes,
          });
          if (store.getThread(started.deliverable.threadId)) {
            store.appendMessage({
              threadId: started.deliverable.threadId,
              role: "assistant",
              content: `Started editorial render v${started.deliverable.version} for "${started.deliverable.title}" (${started.deliverable.minDurationSec}-${started.deliverable.maxDurationSec}s window, quote ${started.deliverable.quoteId}).`,
              cards: [
                {
                  type: "deliverable_job",
                  data: {
                    jobId: started.job.id,
                    deliverableId: started.deliverable.id,
                    version: started.deliverable.version,
                    episodeSlug: started.deliverable.episodeSlug,
                    title: started.deliverable.title,
                    outfit: started.deliverable.outfit,
                  },
                },
              ],
            });
          }
          return json({ ok: true, ...started }, 202);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const statusCode = (err as { statusCode?: number }).statusCode;
          const code =
            statusCode === 402 || msg.includes("engagement_fee_required")
              ? 402
              : msg.includes("not found")
                ? 404
                : msg.includes("Only public HTTPS") || msg.includes("Blocked")
                  ? 400
                  : 409;
          return json({ error: msg }, code);
        }
      }

      if (pathname === "/api/tenant/jobs" && req.method === "GET") {
        return json({ jobs: listTenantJobs(auth) });
      }

      const tJobMatch = pathname.match(/^\/api\/tenant\/jobs\/([^/]+)$/);
      if (tJobMatch && req.method === "GET") {
        const job = getTenantJob(auth, safeSegment(tJobMatch[1]));
        if (!job) return json({ error: "Job not found" }, 404);
        return json({ job });
      }

      if (pathname === "/api/tenant/interactions" && req.method === "GET") {
        return json({ interactions: store.listInteractions(50) });
      }

      const tMediaMetaMatch = pathname.match(/^\/api\/tenant\/media\/([^/]+)\/meta$/);
      if (tMediaMetaMatch && req.method === "GET") {
        let slug: string;
        try {
          slug = safeSegment(tMediaMetaMatch[1]);
        } catch {
          return json({ error: "Invalid media slug" }, 400);
        }
        const meta = store.lookupMediaMetaBySlug(slug);
        if (!meta) return json({ error: "Media metadata not found" }, 404);
        return json({ ok: true, ...meta });
      }

      const tMediaMatch = pathname.match(/^\/api\/tenant\/media\/([^/]+)\/(.+)$/);
      if (tMediaMatch && req.method === "GET") {
        let slug: string;
        let relParts: string[];
        try {
          slug = safeSegment(tMediaMatch[1]);
          relParts = tMediaMatch[2].split("/").map(safeSegment);
        } catch {
          return json({ error: "Forbidden media path" }, 403);
        }
        if (!ALLOWED_TENANT_MEDIA_PATHS.has(relParts.join("/"))) {
          return json({ error: "Forbidden media path" }, 403);
        }
        return serveFileWithRange(
          path.join(getTenantMediaDir(auth.customerId), slug),
          relParts,
          req,
        );
      }

      return json({ error: "Not found" }, 404);
    }

    // -----------------------------------------------------------------------
    // 5. OWNER-ONLY ADMINISTRATIVE ROUTES (FAIL-CLOSED via X-Owner-Token)
    // -----------------------------------------------------------------------
    if (pathname === "/api/heartbeat" && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as {
        personaId?: string;
        brandName?: string;
        topicQuery?: string;
      };
      const entry = await runAutonomousHeartbeat({
        personaId: body.personaId ? safeSegment(body.personaId) : await getActivePersonaId(),
        brandName: body.brandName,
        topicQuery: body.topicQuery,
      });
      return json({ ok: true, entry }, 201);
    }

    const actMatch = pathname.match(/^\/api\/activity\/([^/]+)$/);
    if (actMatch && req.method === "PATCH") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json()) as { status?: "approved" | "rejected" };
      if (body.status !== "approved" && body.status !== "rejected") {
        return json({ error: "status must be approved or rejected" }, 400);
      }
      const updated = await updateActivityStatus(safeSegment(actMatch[1]), body.status);
      if (!updated) return json({ error: "Activity not found" }, 404);
      return json({ ok: true, entry: updated });
    }

    if (pathname === "/api/cast/save" && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json()) as {
        profile?: Omit<StructuredCastBible, "createdAt">;
      };
      if (!body.profile) return json({ error: "profile is required" }, 400);
      const saved = await saveCastProfile(body.profile);
      return json({ ok: true, ...saved }, 201);
    }

    const cardRefreshMatch = pathname.match(/^\/api\/cast\/([^/]+)\/render-card$/);
    if (cardRefreshMatch && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const cardPath = await regenerateProfileCard(safeSegment(cardRefreshMatch[1]));
      return json({ ok: true, profileCardPath: cardPath });
    }

    if (pathname === "/api/routines" && req.method === "GET") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      return json({ routines: await listRoutines() });
    }

    if (pathname === "/api/routines" && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json()) as {
        personaId?: string;
        name?: string;
        schedule?: string;
        prompt?: string;
      };
      const r = await createRoutine({
        personaId: safeSegment(body.personaId || (await getActivePersonaId())),
        name: body.name?.trim() || "Daily Weather + Research",
        schedule: body.schedule?.trim() || "0 15 * * *",
        prompt: body.prompt?.trim() || "Check live weather and local trends via Context.dev",
      });
      return json({ ok: true, routine: r }, 201);
    }

    const rtnMatch = pathname.match(/^\/api\/routines\/([^/]+)$/);
    if (rtnMatch && req.method === "PATCH") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json()) as { enabled?: boolean };
      const updated = await toggleRoutine(safeSegment(rtnMatch[1]), Boolean(body.enabled));
      if (!updated) return json({ error: "Routine not found" }, 404);
      return json({ ok: true, routine: updated });
    }
    if (rtnMatch && req.method === "DELETE") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      return json({ ok: await deleteRoutine(safeSegment(rtnMatch[1])) });
    }

    if (pathname === "/api/owner/production-config" && req.method === "GET") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const activePersonaId = await getActivePersonaId();
      const productionConfig = await resolveProductionConfig({
        castDir: path.join(CAST_ROOT, activePersonaId),
      });
      return json({ activePersonaId, productionConfig });
    }

    const ownerClipMatch = pathname.match(
      /^\/api\/owner\/tenants\/([^/]+)\/deliverables\/([^/]+)\/clips$/,
    );
    if (ownerClipMatch && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const cid = safeSegment(ownerClipMatch[1]);
      const did = safeSegment(ownerClipMatch[2]);
      const filename = safeSegment(url.searchParams.get("filename") || "clip-01.mp4");
      if (!/^[a-zA-Z0-9._-]+\.mp4$/i.test(filename)) {
        return json({ error: "filename must end with .mp4" }, 400);
      }
      const ownerAuth = {
        customerId: cid,
        email: "owner@studio.local",
        brandName: cid,
        role: "owner" as const,
        authVia: "owner" as const,
        jti: "owner_clip_upload",
      };
      const store = openCustomerStore(ownerAuth);
      const del = store.getDeliverable(did);
      if (!del) return json({ error: "Deliverable not found" }, 404);
      const targetVersion =
        del.status === "revision_requested" && !del.lastError ? del.version + 1 : del.version;
      const epSlug = `${del.episodeSlug.replace(/-v\d+$/, "")}-v${targetVersion}`;
      const clipsDir = path.join(getTenantMediaDir(cid), epSlug, "clips");
      await fs.mkdir(clipsDir, { recursive: true, mode: 0o700 });
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength === 0) return json({ error: "Empty MP4 body" }, 400);
      const outPath = path.join(clipsDir, filename);
      await fs.writeFile(outPath, bytes);
      return json({ ok: true, episodeSlug: epSlug, filename, bytes: bytes.byteLength }, 201);
    }

    const ownerAssembleMatch = pathname.match(
      /^\/api\/owner\/tenants\/([^/]+)\/deliverables\/([^/]+)\/assemble$/,
    );
    if (ownerAssembleMatch && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const cid = safeSegment(ownerAssembleMatch[1]);
      const did = safeSegment(ownerAssembleMatch[2]);
      const body = (await req.json().catch(() => ({}))) as {
        productionConfig?: PartialProductionConfig;
        revisionNotes?: string;
      };
      const ownerAuth = {
        customerId: cid,
        email: "owner@studio.local",
        brandName: cid,
        role: "owner" as const,
        authVia: "owner" as const,
        jti: "owner_assemble",
      };
      try {
        const started = await startDeliverableProduction({
          auth: ownerAuth,
          deliverableId: did,
          revisionNotesOverride: body.revisionNotes,
          productionConfig: body.productionConfig ?? {
            aRoll: { provider: "external_clips" },
          },
        });
        return json({ ok: true, ...started }, 202);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return json({ error: msg }, msg.includes("not found") ? 404 : 409);
      }
    }

    const ownerExportBoxMatch = pathname.match(
      /^\/api\/owner\/tenants\/([^/]+)\/deliverables\/([^/]+)\/export-box$/,
    );
    if (ownerExportBoxMatch && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const cid = safeSegment(ownerExportBoxMatch[1]);
      const did = safeSegment(ownerExportBoxMatch[2]);
      const store = openCustomerStore({
        customerId: cid,
        email: "owner@studio.local",
        brandName: cid,
        role: "owner",
      });
      const del = store.getDeliverable(did);
      if (!del) return json({ error: "Deliverable not found" }, 404);
      const epSlug = safeSegment(del.episodeSlug);
      const epDir = path.join(getTenantMediaDir(cid), epSlug);
      const candidates = ["final.mp4", "qa-beats.png", "qa-audio.json", "captions.srt"];
      const existingFiles: string[] = [];
      for (const name of candidates) {
        const fp = path.join(epDir, name);
        try {
          await fs.access(fp);
          existingFiles.push(fp);
        } catch {
          // optional file not present
        }
      }
      if (existingFiles.length === 0) {
        return json({ error: "No rendered deliverable files found to export" }, 409);
      }
      const result = await uploadEpisodeToBox(`${cid}-${epSlug}`, existingFiles);
      if (!result.ok) {
        return json(result, 503);
      }
      return json(
        {
          ok: true,
          customerId: cid,
          deliverableId: did,
          episodeSlug: epSlug,
          uploaded: result.uploaded,
          detail: result.detail,
        },
        200,
      );
    }

    if (pathname === "/api/checkpoints" && req.method === "GET") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      return json({ output: await listSpriteCheckpoints() });
    }

    if (pathname === "/api/checkpoints" && req.method === "POST") {
      if (!(await authenticateOwner(req))) {
        return json({ error: "Owner token required" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as { comment?: string };
      const created = await createSpriteCheckpoint(body.comment || "manual");
      return json({ ok: Boolean(created), checkpoint: created ?? null });
    }

    return json({ error: "Not found" }, 404);
  } catch (err) {
    console.error("[server] unhandled error:", err);
    return json({ error: "Internal server error" }, 500);
  }
}

export function startServer(port = PORT) {
  return Bun.serve({
    port,
    hostname: "0.0.0.0",
    idleTimeout: 120,
    fetch: handleRequest,
  });
}

if (import.meta.main) {
  const server = startServer(PORT);
  console.log(
    `deep-creator-sprite listening on http://${server.hostname}:${server.port}`,
  );
}
