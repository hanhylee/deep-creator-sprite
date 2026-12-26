import { getConnectorSummary } from "../connectors/gateway.ts";
import { detectEngines } from "../connectors/llm.ts";
import { queryEpisodeMemory, searchExa } from "../connectors/services.ts";
import { captureWebBroll } from "../media/captions.ts";
import {
  CAST_ROOT,
  createPersonaProfile,
  fetchCityWeather,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";
import {
  createSpriteCheckpoint,
  generateEpisodePitch,
  getJob,
  respondAsPersona,
  startDemoProductionJob,
} from "../pipeline/studio.ts";
import { createRoutine, listRoutines } from "../agent/routines.ts";
import path from "node:path";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: "get_studio_status",
    description:
      "Check live zero-secret Fly.io Sprites Connectors (Deepgram, Pinecone, Exa, OpenRouter, GitHub, Box, Buffer), installed agent engines, personas, and routines.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_cast_profile",
    description:
      "Create a complete, structured Creator Cast Profile (Name, Identity Lock, Voice Lock, 6 weather-matched outfits, 8+ locked personal belongings, recurring locations, continuity & anti-slop guardrails, visual Chromium profile-card.png, and Sprite checkpoint).",
    inputSchema: {
      type: "object",
      properties: {
        brief: { type: "string", description: "Description of the persona, vibe, city, and niche." },
        name: { type: "string" },
        city: { type: "string" },
        niche: { type: "string" },
        age: { type: "number" },
        voiceGender: { type: "string", enum: ["female", "male"] },
      },
      required: ["brief"],
    },
  },
  {
    name: "get_cast_profile",
    description:
      "Fetch a persona's full Cast Bible, live Open-Meteo city weather, today's weather-matched non-repeating outfit, and recent episode history.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string", description: "Persona ID (e.g. sora-kim, sample-creator)." },
      },
      required: ["personaId"],
    },
  },
  {
    name: "research_topic",
    description:
      "Run live web/local research via the Exa Sprites Connector and check Pinecone semantic continuity memory to prevent repeating past episode angles.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        query: { type: "string" },
        numResults: { type: "number" },
      },
      required: ["personaId", "query"],
    },
  },
  {
    name: "pitch_episode",
    description:
      "Draft a full 5-beat vlogger episode script, verbatim Google Flow Omni 1.2 Flash shot prompts, and hook-only social captions grounded in live Exa research, Open-Meteo weather, and Pinecone memory.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        topicHint: { type: "string" },
      },
      required: ["personaId"],
    },
  },
  {
    name: "capture_web_broll",
    description:
      "Use headless Playwright/Chromium inside the Sprite to capture a chrome-free 9:16 mobile documentary B-roll screenshot of any public URL (strips navbars/footers for safe-zone clarity).",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        episodeSlug: { type: "string" },
        url: { type: "string" },
        filename: { type: "string", description: "Output filename inside broll/ (default: broll-01-receipt.png)" },
      },
      required: ["personaId", "episodeSlug", "url"],
    },
  },
  {
    name: "produce_episode",
    description:
      "Start an autonomous end-to-end 9:16 episode production job on the Sprite (Exa -> 5-beat script -> Sprite checkpoint -> Deepgram TTS + Playwright B-roll -> Deepgram Nova-3 ASR + Chromium kinetic captions + 9:16 cover + FFmpeg -14.5 LUFS master -> Vision QA -> Pinecone/GitHub/Box sync). Returns jobId.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        topicHint: { type: "string" },
        githubRepo: { type: "string", description: "Optional owner/repo to commit LOG.md via GitHub connector." },
      },
      required: ["personaId"],
    },
  },
  {
    name: "get_job_status",
    description:
      "Read live progress, measured FFmpeg audio-check metrics (LUFS, dBTP, silences), Vision QA verdict, and media URLs for a production job.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
      },
      required: ["jobId"],
    },
  },
  {
    name: "reply_as_persona",
    description:
      "Generate an in-character reply to a viewer comment or DM strictly using the persona's Cast Profile, Personality Bible, live weather, and Pinecone episode memory.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        message: { type: "string" },
        channel: {
          type: "string",
          enum: ["chat", "tiktok-comment", "instagram-comment", "youtube-comment", "x-reply"],
        },
      },
      required: ["personaId", "message"],
    },
  },
  {
    name: "schedule_routine",
    description:
      "Schedule a recurring Fly Sprite routine (e.g. daily morning weather + Exa pitches) that stages ideas without auto-publishing.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        name: { type: "string" },
        schedule: { type: "string", description: "5-field UTC cron, e.g. '0 15 * * *'" },
        prompt: { type: "string" },
      },
      required: ["personaId", "name", "schedule", "prompt"],
    },
  },
  {
    name: "create_checkpoint",
    description: "Create a 1-second Fly Sprite filesystem checkpoint for instant rollback.",
    inputSchema: {
      type: "object",
      properties: { comment: { type: "string" } },
    },
  },
];

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "get_studio_status": {
      const [connectors, engines, personas, routines] = await Promise.all([
        getConnectorSummary(),
        detectEngines(),
        listPersonas(),
        listRoutines(),
      ]);
      return {
        zeroSecretsOnSprite: true,
        personas,
        activeEngine: engines.active.engine,
        engines: engines.engines,
        connectedConnectors: connectors.connected.map((c) => c.provider),
        routinesCount: routines.length,
      };
    }
    case "create_cast_profile": {
      const res = await createPersonaProfile({
        brief: String(args.brief || ""),
        name: args.name ? String(args.name) : undefined,
        city: args.city ? String(args.city) : undefined,
        niche: args.niche ? String(args.niche) : undefined,
        age: args.age ? Number(args.age) : undefined,
        voiceGender: args.voiceGender === "male" ? "male" : "female",
      });
      return {
        id: res.profile.id,
        displayName: res.profile.displayName,
        city: res.profile.bible?.city,
        wardrobeCount: res.profile.bible?.wardrobe.length ?? 0,
        belongingsCount: res.profile.bible?.belongings.length ?? 0,
        profileCardUrl: `/api/cast/${res.profile.id}/file/profile-card.png`,
        checkpointId: res.checkpointId,
        pineconeSync: res.pineconeSync,
      };
    }
    case "get_cast_profile": {
      const cast = await loadCastProfile(String(args.personaId));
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
        weather,
        recommendedOutfitToday: pickOutfitForWeather(cast, weather),
        profileCardUrl: cast.hasProfileCard
          ? `/api/cast/${cast.id}/file/profile-card.png`
          : null,
        bible: cast.bible,
        recentEpisodes: cast.episodes.slice(0, 8),
      };
    }
    case "research_topic": {
      const personaId = String(args.personaId || "sample-creator");
      const query = String(args.query || "");
      const [exa, memory] = await Promise.all([
        searchExa(query, Number(args.numResults || 5)),
        queryEpisodeMemory(personaId, query, 5),
      ]);
      return { exa, continuityMemory: memory };
    }
    case "pitch_episode": {
      return generateEpisodePitch({
        personaId: String(args.personaId || "sample-creator"),
        topicHint: args.topicHint ? String(args.topicHint) : undefined,
      });
    }
    case "capture_web_broll": {
      const personaId = String(args.personaId);
      const slug = String(args.episodeSlug);
      const fname = String(args.filename || "broll-01-receipt.png");
      const outPath = path.join(CAST_ROOT, personaId, "episodes", slug, "broll", fname);
      const cap = await captureWebBroll({ url: String(args.url), outPngPath: outPath });
      return {
        ...cap,
        mediaUrl: `/api/media/${personaId}/${slug}/broll/${fname}`,
      };
    }
    case "produce_episode": {
      const job = startDemoProductionJob({
        personaId: String(args.personaId || "sample-creator"),
        topicHint: args.topicHint ? String(args.topicHint) : undefined,
        githubRepo: args.githubRepo ? String(args.githubRepo) : undefined,
      });
      return { jobId: job.id, state: job.state, personaId: job.personaId };
    }
    case "get_job_status": {
      const job = getJob(String(args.jobId));
      if (!job) throw new Error(`Job not found: ${args.jobId}`);
      return {
        ...job,
        mediaUrls:
          job.state === "ready"
            ? {
                video: `/api/media/${job.personaId}/${job.episodeSlug}/final.mp4`,
                cover: `/api/media/${job.personaId}/${job.episodeSlug}/cover-9x16.jpg`,
                qaBeats: `/api/media/${job.personaId}/${job.episodeSlug}/qa/qa-beats.png`,
              }
            : null,
      };
    }
    case "reply_as_persona": {
      return respondAsPersona({
        personaId: String(args.personaId || "sample-creator"),
        message: String(args.message || ""),
        channel:
          (args.channel as
            | "chat"
            | "tiktok-comment"
            | "instagram-comment"
            | "youtube-comment"
            | "x-reply") || "tiktok-comment",
      });
    }
    case "schedule_routine": {
      return createRoutine({
        personaId: String(args.personaId || "sample-creator"),
        name: String(args.name),
        schedule: String(args.schedule),
        prompt: String(args.prompt),
      });
    }
    case "create_checkpoint": {
      const ckpt = await createSpriteCheckpoint(String(args.comment || "mcp-checkpoint"));
      return { ok: Boolean(ckpt), checkpoint: ckpt ?? null };
    }
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

/**
 * Streamable HTTP MCP endpoint handler (`POST /mcp`).
 * Plugs directly into Claude Code, Codex, Antigravity, Cursor, and T3 Code.
 */
export async function handleMcpRequest(req: Request): Promise<Response> {
  if (req.method === "GET") {
    return new Response(
      JSON.stringify({
        name: "deep-creator-sprite",
        protocol: "mcp-streamable-http",
        protocolVersion: "2025-03-26",
        tools: MCP_TOOLS.map((t) => t.name),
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

  const id = body.id ?? null;

  if (body.method === "initialize") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "deep-creator-sprite", version: "0.2.0" },
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }

  if (body.method === "notifications/initialized" || body.method === "ping") {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id, result: {} }),
      { headers: { "Content-Type": "application/json" } },
    );
  }

  if (body.method === "tools/list") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }

  if (body.method === "tools/call") {
    const toolName = String(body.params?.name || "");
    const toolArgs = (body.params?.arguments as Record<string, unknown>) || {};
    try {
      const result = await callMcpTool(toolName, toolArgs);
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
