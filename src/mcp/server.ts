import path from "node:path";
import { getConnectorSummary } from "../connectors/gateway.ts";
import {
  getGitHubUser,
  queryEpisodeMemory,
  searchExa,
} from "../connectors/services.ts";
import { captureWebBroll } from "../media/captions.ts";
import {
  CAST_ROOT,
  fetchCityWeather,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
  saveCastProfile,
  type StructuredCastBible,
} from "../pipeline/cast.ts";
import {
  createSpriteCheckpoint,
  getJob,
  saveEpisodeScript,
  startRenderEpisodeJob,
  syncCompletedEpisode,
  type EpisodeScriptBundle,
} from "../pipeline/studio.ts";
import { createRoutine, listRoutines } from "../agent/routines.ts";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Pure Zero-LLM MCP Server running on the Fly.io Sprite (`POST /mcp`).
 * All LLM reasoning runs on the user's OWN Claude Code / Codex / Gemini CLI / Antigravity / T3 Code
 * subscription ($0 extra LLM API spend). The Sprite executes persistent storage, Playwright/Chromium,
 * FFmpeg -14.5 LUFS mastering, Sprite checkpoints, and zero-secret Sprites Connectors.
 */
const MCP_TOOLS = [
  {
    name: "get_studio_status",
    description:
      "Inspect zero-secret Fly.io Sprites Connectors (Deepgram, Pinecone, Exa, GitHub, Box, Buffer), persisted Cast Personas, and scheduled routines.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "research_topic",
    description:
      "Search live local news/sources via the Exa Sprites Connector and query Pinecone semantic continuity memory so you never repeat topics or framings.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string", description: "Persona ID (or 'cast-bibles' for city research)." },
        query: { type: "string" },
        numResults: { type: "number" },
      },
      required: ["personaId", "query"],
    },
  },
  {
    name: "save_cast_profile",
    description:
      "Persist a structured Chloe-Park-depth Cast Bible authored by your agent (profile.json, passport.md, personality.md, voice-profile.json), render the visual Chromium profile-card.png, index it in Pinecone, and take a 1-second Sprite Checkpoint.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "object",
          description:
            "StructuredCastBible object with id, displayName, age, city, latitude, longitude, niche, archetype, creativeReference, cameraOptics, neverChangeIdentityLock, wardrobe (6 weather-matched outfits), belongings (8+ locked items), locations, storyArcs, continuityRules, bannedAiSlop, and voice.",
        },
      },
      required: ["profile"],
    },
  },
  {
    name: "get_cast_profile",
    description:
      "Load a persona's complete Cast Bible (Identity Lock, Personality Bible, Belongings, Wardrobe, Anti-Slop rules, Voice Lock), live Open-Meteo city weather, today's weather-matched non-repeating outfit, and recent episodes. Use this before BOTH scripting episodes AND replying in-character to viewer comments.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        memoryQuery: {
          type: "string",
          description: "Optional topic/comment text to also pull relevant past episodes from Pinecone.",
        },
      },
      required: ["personaId"],
    },
  },
  {
    name: "save_episode_script",
    description:
      "Save an agent-authored 5-beat vlogger script, verbatim Google Flow Omni 1.2 Flash prompts, and hook-only social captions (script.json, SCRIPT.md, CAPTIONS.md) onto the Sprite's persistent disk.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        script: {
          type: "object",
          description:
            "EpisodeScriptBundle with title, slug (optional), coverKicker, coverTitle, topic, framing, tone, outfit, brollUrl, brollCaption, beats (5 beats with beatNumber, label, scene, spokenLine, flowPrompt, emotionNote), captions ({tiktok, instagram, youtube, x}), and sources.",
        },
      },
      required: ["personaId", "script"],
    },
  },
  {
    name: "capture_web_broll",
    description:
      "Capture a chrome-free 9:16 mobile documentary B-roll PNG of any public URL using headless Playwright/Chromium inside the Sprite (strips navbars/footers).",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        episodeSlug: { type: "string" },
        url: { type: "string" },
        filename: { type: "string", description: "Default: broll-01-receipt.png" },
      },
      required: ["personaId", "episodeSlug", "url"],
    },
  },
  {
    name: "render_episode",
    description:
      "Start a deterministic media render job on the Sprite (zero LLM calls): creates a Sprite Checkpoint, optionally synthesizes Deepgram Aura-2 beat clips + Playwright B-roll ('scratch-tts') OR assembles uploaded Google Flow clips ('uploaded-clips'), runs Deepgram Nova-3 word-level ASR, Chromium safe-zone captions + 9:16 cover, FFmpeg -14.5 LUFS mastering, audio-check, and qa-beats.png / qa-phone-360.png.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        episodeSlug: { type: "string" },
        mode: {
          type: "string",
          enum: ["scratch-tts", "uploaded-clips"],
          description: "Use 'scratch-tts' to generate Deepgram Aura-2 beat clips automatically, or 'uploaded-clips' to assemble Google Flow clips already in clips/.",
        },
      },
      required: ["personaId", "episodeSlug"],
    },
  },
  {
    name: "get_job_status",
    description:
      "Check status, measured audio-check metrics (LUFS, true peak dBTP, silences), and rendered media paths/URLs (final.mp4, cover-9x16.jpg, qa-beats.png) for a render job.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
  },
  {
    name: "sync_episode",
    description:
      "After your agent visually inspects qa-beats.png & cover-9x16.jpg, save REVIEW.md, update LOG.md, upsert episode memory into Pinecone, commit LOG.md via GitHub connector (if githubRepo provided), and upload the finished bundle to Box (if connected).",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        episodeSlug: { type: "string" },
        qaVerdict: { type: "string", description: "e.g. 'PASS (P0:0 P1:0 P2:0)'" },
        qaSummary: { type: "string" },
        githubRepo: { type: "string", description: "Optional 'owner/repo'" },
      },
      required: ["personaId", "episodeSlug", "qaVerdict"],
    },
  },
  {
    name: "schedule_routine",
    description:
      "Register a recurring Fly Sprite routine (cron schedule) so weather + news checks stay organized without auto-publishing.",
    inputSchema: {
      type: "object",
      properties: {
        personaId: { type: "string" },
        name: { type: "string" },
        schedule: { type: "string" },
        prompt: { type: "string" },
      },
      required: ["personaId", "name", "schedule", "prompt"],
    },
  },
  {
    name: "create_checkpoint",
    description: "Create a 1-second Fly Sprite filesystem checkpoint for safe rollback.",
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
      const [connectors, personas, routines, ghUser] = await Promise.all([
        getConnectorSummary(),
        listPersonas(),
        listRoutines(),
        getGitHubUser().catch(() => null),
      ]);
      return {
        zeroSecretsOnSprite: true,
        zeroLlmApiSpendOnSprite: true,
        personas,
        githubUser: ghUser?.login ?? null,
        connectedConnectors: connectors.connected.map((c) => c.provider),
        routinesCount: routines.length,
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

    case "save_cast_profile": {
      const profileInput = args.profile as Omit<StructuredCastBible, "createdAt">;
      const res = await saveCastProfile(profileInput);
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
      const personaId = String(args.personaId);
      const cast = await loadCastProfile(personaId);
      const weather = cast.bible
        ? await fetchCityWeather(
            cast.bible.city,
            cast.bible.latitude,
            cast.bible.longitude,
          ).catch(() => null)
        : null;
      const memory = args.memoryQuery
        ? await queryEpisodeMemory(personaId, String(args.memoryQuery), 5)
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
        recentLogRows: cast.recentLogRows,
        recentEpisodes: cast.episodes.slice(0, 8),
        memoryMatches: memory?.matches ?? [],
      };
    }

    case "save_episode_script": {
      const personaId = String(args.personaId);
      const script = args.script as Omit<EpisodeScriptBundle, "slug"> & { slug?: string };
      const saved = await saveEpisodeScript(personaId, script);
      return {
        personaId,
        slug: saved.bundle.slug,
        title: saved.bundle.title,
        beatsCount: saved.bundle.beats.length,
        epDir: saved.epDir,
      };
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

    case "render_episode": {
      const job = startRenderEpisodeJob({
        personaId: String(args.personaId),
        episodeSlug: String(args.episodeSlug),
        mode: args.mode === "uploaded-clips" ? "uploaded-clips" : "scratch-tts",
      });
      return { jobId: job.id, state: job.state, personaId: job.personaId, episodeSlug: job.episodeSlug };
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
                qaPhone: `/api/media/${job.personaId}/${job.episodeSlug}/qa/qa-phone-360.png`,
              }
            : null,
      };
    }

    case "sync_episode": {
      return syncCompletedEpisode({
        personaId: String(args.personaId),
        episodeSlug: String(args.episodeSlug),
        qaVerdict: String(args.qaVerdict || "PASS"),
        qaSummary: args.qaSummary ? String(args.qaSummary) : undefined,
        githubRepo: args.githubRepo ? String(args.githubRepo) : undefined,
      });
    }

    case "schedule_routine": {
      return createRoutine({
        personaId: String(args.personaId),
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

export async function handleMcpRequest(req: Request): Promise<Response> {
  if (req.method === "GET") {
    return new Response(
      JSON.stringify({
        name: "deep-creator-sprite",
        protocol: "mcp-streamable-http",
        protocolVersion: "2025-03-26",
        zeroLlmApiSpendOnSprite: true,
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
          serverInfo: { name: "deep-creator-sprite", version: "0.3.0" },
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
      JSON.stringify({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } }),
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
