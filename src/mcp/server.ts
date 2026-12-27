import {
  authenticateOwner,
  authenticateRequest,
  type AuthContext,
} from "../auth/tenants.ts";
import { getConnectorSummary } from "../connectors/gateway.ts";
import { getGitHubUser } from "../connectors/services.ts";
import {
  getTenantJob,
  runContractorTurn,
} from "../contractor/engine.ts";
import {
  fetchCityWeather,
  getActivePersonaId,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";
import { createSpriteCheckpoint } from "../pipeline/studio.ts";
import { createRoutine, listRoutines } from "../agent/routines.ts";
import { runAutonomousHeartbeat } from "../agent/heartbeat.ts";
import { RateLimiter } from "../security/urlGuard.ts";
import { openCustomerStore } from "../storage/customerStore.ts";

const mcpMessageLimiter = new RateLimiter(30, 5 * 60_000);

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string") {
    const trimmed = requested.trim();
    if (SUPPORTED_PROTOCOL_VERSIONS.has(trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function getMcpServerName(): string {
  return (process.env.MCP_SERVER_NAME || "creator-studio-mcp").trim() || "creator-studio-mcp";
}

function getPublicWorkspaceUrl(): string | null {
  const trimmed = process.env.PUBLIC_WORKSPACE_URL?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Authenticated Multi-Tenant Streamable HTTP MCP Endpoint (`POST /mcp`).
 *
 * Security boundary:
 * - Non-owner callers see ONLY the 5 brand tools (`get_creator_profile`, `list_my_threads`,
 *   `talk_to_creator`, `get_my_context_layer`, `get_my_render_job`).
 * - Authenticated Customer (`Authorization: Bearer <customer-token>` or session cookie):
 *   Strictly scoped to THAT customer's isolated workspace.
 * - Authenticated Owner (`X-Owner-Token: <owner-token>`):
 *   All 9 tools, including studio status, checkpoints, routines, and autonomous heartbeat.
 */
const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const CONVERSATION_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const BRAND_MCP_TOOLS = [
  {
    name: "get_creator_profile",
    description:
      "Public read-only portfolio: inspect the active creator's public profile, live local weather, today's weather-matched outfit, and standard indie UGC contractor rate card.",
    inputSchema: { type: "object", properties: {} },
    annotations: { ...READ_ONLY_TOOL_ANNOTATIONS, title: "Get Creator Profile" },
  },
  {
    name: "list_my_threads",
    description:
      "[Requires Customer Auth] List discussion threads strictly inside your authenticated brand workspace.",
    inputSchema: { type: "object", properties: {} },
    annotations: { ...READ_ONLY_TOOL_ANNOTATIONS, title: "List Brand Threads" },
  },
  {
    name: "talk_to_creator",
    description:
      "[Requires Customer Auth] Start or continue a threaded discussion with the active UGC creator (negotiate quotes, refine talking points, or pitch creative briefs) inside your isolated brand workspace.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Existing thread ID in your workspace (omit to create a new thread).",
        },
        threadTitle: {
          type: "string",
          description: "Title if creating a new thread.",
        },
        topicKind: {
          type: "string",
          enum: ["collab", "negotiation", "creative", "social", "general"],
        },
        message: { type: "string" },
      },
      required: ["message"],
    },
    annotations: { ...CONVERSATION_TOOL_ANNOTATIONS, title: "Message Creator" },
  },
  {
    name: "get_my_context_layer",
    description:
      "[Requires Customer Auth] Inspect your isolated brand profile, extracted talking points, quotes, deliverables, and interaction audit log.",
    inputSchema: { type: "object", properties: {} },
    annotations: { ...READ_ONLY_TOOL_ANNOTATIONS, title: "Get Brand Workspace" },
  },
  {
    name: "get_my_render_job",
    description:
      "[Requires Customer Auth] Check status & measured LUFS/dBTP metrics for one of your isolated video render jobs.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
    annotations: { ...READ_ONLY_TOOL_ANNOTATIONS, title: "Get Render Job Status" },
  },
];

const OWNER_MCP_TOOLS = [
  {
    name: "owner_studio_status",
    description:
      "[Requires Owner Auth] Inspect zero-secret Fly.io Sprites Connectors, personas, and scheduled routines.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "owner_create_checkpoint",
    description: "[Requires Owner Auth] Create a 1-second Fly Sprite filesystem checkpoint.",
    inputSchema: {
      type: "object",
      properties: { comment: { type: "string" } },
    },
  },
  {
    name: "owner_run_heartbeat",
    description: "[Requires Owner Auth] Run the active creator's organic X heartbeat into the approval queue.",
    inputSchema: {
      type: "object",
      properties: { topicQuery: { type: "string" } },
    },
  },
  {
    name: "owner_schedule_routine",
    description: "[Requires Owner Auth] Register a recurring Sprite routine.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        schedule: { type: "string" },
        prompt: { type: "string" },
      },
      required: ["name", "schedule", "prompt"],
    },
  },
];

function getVisibleTools(isOwner: boolean) {
  return isOwner ? [...BRAND_MCP_TOOLS, ...OWNER_MCP_TOOLS] : BRAND_MCP_TOOLS;
}

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  auth: AuthContext | null,
  isOwner: boolean,
): Promise<unknown> {
  if (name === "get_creator_profile") {
    const activeId = await getActivePersonaId();
    const cast = await loadCastProfile(activeId);
    const weather = cast.bible
      ? await fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null)
      : null;
    return {
      id: cast.id,
      displayName: cast.displayName,
      city: cast.bible?.city ?? "Unknown",
      age: cast.bible?.age ?? 25,
      niche: cast.bible?.niche,
      weather,
      recommendedOutfitToday: pickOutfitForWeather(cast, weather),
      profileCardUrl: `/api/cast/${cast.id}/file/profile-card.png`,
      rateCard: {
        engagementDepositUsd: 49,
        depositCreditedTowardLicense: true,
        base45sOrganicUsd: 199,
        darkPosting30dUsd: 299,
        darkPosting90dUsd: 399,
        rawFootageUsd: 75,
        revisionsIncluded: 1,
        turnaroundHours: 48,
      },
      privacyModel:
        "Isolated per-brand workspace with authenticated access",
    };
  }

  // Customer-scoped tools
  if (
    name === "list_my_threads" ||
    name === "talk_to_creator" ||
    name === "get_my_context_layer" ||
    name === "get_my_render_job"
  ) {
    if (!auth) {
      throw new Error(
        "Unauthorized: pass Authorization: Bearer <customer-token> (sign up via POST /api/auth/register or POST /api/auth/login).",
      );
    }
    const store = openCustomerStore(auth);

    if (name === "list_my_threads") {
      return {
        customerId: store.customerId,
        threads: store.listThreads(),
      };
    }

    if (name === "get_my_context_layer") {
      const workspaceUrl = getPublicWorkspaceUrl();
      return {
        isolation: {
          customerId: store.customerId,
          workspaceScope: "isolated-brand-workspace",
        },
        ...(workspaceUrl ? { workspaceUrl } : {}),
        brandProfile: store.getBrandProfile(),
        talkingPoints: store.listTalkingPoints(40),
        quotes: store.listQuotes(),
        deliverables: store.listDeliverables(),
        interactions: store.listInteractions(25),
      };
    }

    if (name === "get_my_render_job") {
      const job = getTenantJob(auth, String(args.jobId || ""));
      if (!job) throw new Error("Render job not found in your workspace");
      return {
        ...job,
        mediaUrls:
          job.state === "ready"
            ? {
                previewVideo: `/api/tenant/media/${job.episodeSlug}/preview.mp4`,
                video: `/api/tenant/media/${job.episodeSlug}/final.mp4`,
                cover: `/api/tenant/media/${job.episodeSlug}/cover-9x16.jpg`,
                qaBeats: `/api/tenant/media/${job.episodeSlug}/qa/qa-beats.png`,
              }
            : null,
      };
    }

    if (name === "talk_to_creator") {
      const message = String(args.message || "").trim();
      if (!message) throw new Error("message is required");
      if (message.length > 2000) {
        throw new Error("message exceeds 2000 character limit");
      }
      const lim = mcpMessageLimiter.allow(`mcp_msg:${auth.customerId}`);
      if (!lim.ok) {
        throw new Error(
          `Rate limit reached for this workspace. Try again in ${lim.retryAfterSec}s.`,
        );
      }
      let threadId = args.threadId ? String(args.threadId) : "";
      if (!threadId) {
        const created = store.createThread({
          title: String(args.threadTitle || message.slice(0, 48)),
          topicKind:
            (args.topicKind as "collab" | "negotiation" | "creative" | "social" | "general") ||
            "collab",
        });
        threadId = created.id;
      } else if (!store.getThread(threadId)) {
        throw new Error("Thread not found in your authenticated workspace");
      }
      const turnResult = await runContractorTurn({ auth, threadId, userMessage: message });
      const workspaceUrl = getPublicWorkspaceUrl();
      return workspaceUrl ? { ...turnResult, workspaceUrl } : turnResult;
    }
  }

  // Owner-scoped tools
  if (name.startsWith("owner_")) {
    if (!isOwner) {
      throw new Error("Forbidden: valid X-Owner-Token is required for owner studio tools.");
    }
    if (name === "owner_studio_status") {
      const [connectors, personas, routines, ghUser] = await Promise.all([
        getConnectorSummary(),
        listPersonas(),
        listRoutines(),
        getGitHubUser().catch(() => null),
      ]);
      return {
        zeroSecretsOnSprite: true,
        personas,
        githubUser: ghUser?.login ?? null,
        connectedConnectors: connectors.connected.map((c) => c.provider),
        routinesCount: routines.length,
      };
    }
    if (name === "owner_create_checkpoint") {
      const ckpt = await createSpriteCheckpoint(String(args.comment || "mcp-checkpoint"));
      return { ok: Boolean(ckpt), checkpoint: ckpt ?? null };
    }
    if (name === "owner_run_heartbeat") {
      return runAutonomousHeartbeat({
        personaId: await getActivePersonaId(),
        topicQuery: args.topicQuery ? String(args.topicQuery) : undefined,
      });
    }
    if (name === "owner_schedule_routine") {
      return createRoutine({
        personaId: await getActivePersonaId(),
        name: String(args.name),
        schedule: String(args.schedule),
        prompt: String(args.prompt),
      });
    }
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

export async function handleMcpRequest(req: Request): Promise<Response> {
  if (req.method === "GET") {
    const isOwner = await authenticateOwner(req);
    const visibleTools = getVisibleTools(isOwner);
    return new Response(
      JSON.stringify({
        name: getMcpServerName(),
        protocol: "mcp-streamable-http",
        protocolVersion: negotiateProtocolVersion(req.headers.get("mcp-protocol-version")),
        privacyModel: "isolated-per-brand-workspace",
        tools: visibleTools.map((t) => t.name),
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }

  let body: JsonRpcRequest;
  try {
    body = (await req.json()) as JsonRpcRequest;
  } catch {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  if (
    typeof body.method === "string" &&
    body.method.startsWith("notifications/") &&
    body.id === undefined
  ) {
    return new Response(null, { status: 202 });
  }

  const id = body.id ?? null;

  if (body.method === "initialize") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(
            body.params?.protocolVersion ?? req.headers.get("mcp-protocol-version"),
          ),
          capabilities: { tools: {} },
          serverInfo: { name: getMcpServerName(), version: "1.0.0" },
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }

  if (body.method === "ping") {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  if (body.method === "tools/list") {
    const isOwner = await authenticateOwner(req);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id, result: { tools: getVisibleTools(isOwner) } }),
      { headers: { "Content-Type": "application/json" } },
    );
  }

  if (body.method === "tools/call") {
    const toolName = String(body.params?.name || "");
    const toolArgs = (body.params?.arguments as Record<string, unknown>) || {};
    const [auth, isOwner] = await Promise.all([
      authenticateRequest(req),
      authenticateOwner(req),
    ]);
    try {
      const result = await callMcpTool(toolName, toolArgs, auth, isOwner);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    } catch (err) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
  }

  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${body.method}` },
    }),
    { status: 404, headers: { "Content-Type": "application/json" } },
  );
}
