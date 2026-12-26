import fs from "node:fs/promises";
import path from "node:path";
import { gatewayFetch, getConnectorSummary } from "../connectors/gateway.ts";
import { getEngineSettings, unifiedChat } from "../connectors/llm.ts";
import { openRouterChat, queryEpisodeMemory, searchExa } from "../connectors/services.ts";
import {
  createPersonaProfile,
  fetchCityWeather,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";
import {
  createSpriteCheckpoint,
  generateEpisodePitch,
  respondAsPersona,
  startDemoProductionJob,
} from "../pipeline/studio.ts";
import { createRoutine, listRoutines } from "./routines.ts";

export interface ChatCard {
  type:
    | "profile_card"
    | "pitch_cards"
    | "episode_job"
    | "episode_preview"
    | "persona_reply"
    | "connectors"
    | "routine";
  data: Record<string, unknown>;
}

export interface ChatToolTrace {
  name: string;
  summary: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolTraces?: ChatToolTrace[];
  cards?: ChatCard[];
  timestamp: string;
}

export interface ChatThread {
  id: string;
  title: string;
  personaId: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

const DATA_ROOT = path.resolve(
  process.env.DATA_ROOT || path.join(process.cwd(), "data"),
);
const THREADS_DIR = path.join(DATA_ROOT, "threads");

async function ensureThreadsDir() {
  await fs.mkdir(THREADS_DIR, { recursive: true });
}

export async function listThreads(): Promise<
  Array<{ id: string; title: string; personaId: string; updatedAt: string; messageCount: number }>
> {
  await ensureThreadsDir();
  const files = (await fs.readdir(THREADS_DIR)).filter((f) => f.endsWith(".json"));
  const threads: ChatThread[] = [];
  for (const f of files) {
    try {
      const t = JSON.parse(
        await fs.readFile(path.join(THREADS_DIR, f), "utf-8"),
      ) as ChatThread;
      threads.push(t);
    } catch {}
  }
  threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return threads.map((t) => ({
    id: t.id,
    title: t.title,
    personaId: t.personaId,
    updatedAt: t.updatedAt,
    messageCount: t.messages.length,
  }));
}

export async function getThread(threadId: string): Promise<ChatThread | null> {
  try {
    const raw = await fs.readFile(
      path.join(THREADS_DIR, `${threadId}.json`),
      "utf-8",
    );
    return JSON.parse(raw) as ChatThread;
  } catch {
    return null;
  }
}

export async function saveThread(thread: ChatThread): Promise<void> {
  await ensureThreadsDir();
  thread.updatedAt = new Date().toISOString();
  await fs.writeFile(
    path.join(THREADS_DIR, `${thread.id}.json`),
    JSON.stringify(thread, null, 2) + "\n",
    "utf-8",
  );
}

export async function createThread(personaId = "sample-creator"): Promise<ChatThread> {
  const now = new Date().toISOString();
  const thread: ChatThread = {
    id: `thr_${Date.now().toString(36)}`,
    title: "New Studio Chat",
    personaId,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  await saveThread(thread);
  return thread;
}

const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "create_cast_profile",
      description:
        "Create a brand-new, Chloe-Park-depth Creator Cast Profile (Name, Identity Lock, Voice Lock, 6 Weather-Matched Outfits, 8+ Personal Belongings, Recurring Locations, Banned AI-Slop list, visual Chromium Profile Card PNG, and Sprite Checkpoint). Call this whenever the user asks to create/build a new creator persona or profile.",
      parameters: {
        type: "object",
        properties: {
          brief: {
            type: "string",
            description: "Full description of the creator persona, vibe, city, and content focus.",
          },
          name: { type: "string", description: "Creator's name (optional)." },
          city: { type: "string", description: "Home city & region, e.g. 'Vancouver, BC'." },
          niche: { type: "string", description: "Main content niche." },
          age: { type: "number", description: "Creator age." },
          voiceGender: { type: "string", enum: ["female", "male"] },
        },
        required: ["brief"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_cast_profile",
      description:
        "Show the active persona's visual Profile Card, live Open-Meteo city weather, today's weather-matched outfit, wardrobe, and continuity details.",
      parameters: {
        type: "object",
        properties: {
          personaId: { type: "string", description: "Persona ID to inspect (defaults to active thread persona)." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pitch_three_episodes",
      description:
        "Research today's live trends via Exa, check Pinecone episode continuity memory, check live city weather & outfit, and propose 3 distinct 5-beat vlogger episode pitches for the user to pick from.",
      parameters: {
        type: "object",
        properties: {
          personaId: { type: "string" },
          topicFocus: {
            type: "string",
            description: "Optional topic area or angle to research.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "produce_episode",
      description:
        "Start a full autonomous 9:16 episode production job on the Sprite (Exa research -> 5-beat script + Google Flow prompts -> Sprite checkpoint -> Deepgram TTS + Playwright live chrome-free B-roll -> Deepgram Nova-3 ASR + Chromium kinetic captions + 9:16 Cover + FFmpeg -14.5 LUFS master -> Vision QA -> Pinecone memory upsert).",
      parameters: {
        type: "object",
        properties: {
          personaId: { type: "string" },
          topicHint: {
            type: "string",
            description: "Exact episode topic/angle or pitch title to produce.",
          },
        },
        required: ["topicHint"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "draft_script_only",
      description:
        "Generate a single complete 5-beat script + verbatim Google Flow Omni 1.2 Flash prompts + hook-only social captions without rendering video yet.",
      parameters: {
        type: "object",
        properties: {
          personaId: { type: "string" },
          topicHint: { type: "string" },
        },
        required: ["topicHint"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reply_as_persona",
      description:
        "Draft an in-character reply to a viewer comment or DM strictly using the persona's Personality Bible, live city weather, belongings, anti-slop rules, and Pinecone episode memory.",
      parameters: {
        type: "object",
        properties: {
          personaId: { type: "string" },
          viewerMessage: { type: "string", description: "The comment or message to reply to." },
          channel: {
            type: "string",
            enum: ["chat", "tiktok-comment", "instagram-comment", "youtube-comment", "x-reply"],
          },
        },
        required: ["viewerMessage"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "schedule_routine",
      description:
        "Create a recurring daily or weekly routine (Sprite Automation) so the agent automatically checks weather + news and queues fresh pitches for approval.",
      parameters: {
        type: "object",
        properties: {
          personaId: { type: "string" },
          name: { type: "string", description: "Short routine title, e.g. 'Morning Weather + 3 Pitches'." },
          schedule: { type: "string", description: "5-field cron schedule in UTC, e.g. '0 15 * * *'." },
          prompt: { type: "string", description: "What the routine should check and prepare." },
        },
        required: ["name", "schedule", "prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_studio_status",
      description:
        "Inspect connected zero-secret Fly Sprites Connectors, available personas, recent episodes, and active routines.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "create_checkpoint",
      description: "Take a 1-second Fly Sprite filesystem checkpoint for safe rollback.",
      parameters: {
        type: "object",
        properties: { comment: { type: "string" } },
      },
    },
  },
];

async function generateThreePitches(personaId: string, topicFocus?: string) {
  const cast = await loadCastProfile(personaId);
  const weather = cast.bible
    ? await fetchCityWeather(
        cast.bible.city,
        cast.bible.latitude,
        cast.bible.longitude,
      ).catch(() => null)
    : null;
  const outfit = pickOutfitForWeather(cast, weather);
  const q =
    topicFocus?.trim() ||
    `${cast.bible?.city || ""} ${cast.bible?.niche || "local trends"} 2026`.trim();
  const sources = await searchExa(q, 5).catch(() => []);
  const mem = await queryEpisodeMemory(personaId, q, 5);

  const llm = await openRouterChat({
    messages: [
      {
        role: "system",
        content:
          "You pitch 3 genuinely distinct 40-55s pro-vlogger vertical episode angles. Positive-first mix (~70% uplifting/helpful/discovery, ~30% calm reality checks). Never use 'Hey guys', 'Okay genuinely curious', or 'If X, stop — do not Y'. Return ONLY JSON.",
      },
      {
        role: "user",
        content: `Persona: ${cast.displayName} (${cast.bible?.city || "local"}) — ${cast.bible?.niche || ""}
Weather today: ${weather?.summary || "mild"}
Today's outfit: ${outfit}
Prior episodes (avoid repeating): ${mem.matches.map((m) => m.title).join(", ") || "none"}
Live Exa sources:\n${sources.map((s, i) => `[${i + 1}] ${s.title} (${s.url}): ${(s.highlights?.[0] || s.text || "").slice(0, 220)}`).join("\n")}

Return JSON:
{
  "pitches": [
    {
      "number": 1,
      "title": "Punchy episode title",
      "tone": "positive-discovery | helpful-tip | sharp-reality-check",
      "framing": "first-person-observation | neighborhood-walk | data-receipt | viewer-question",
      "hook": "Opening 1-sentence mid-action lived hook",
      "receipt": "Concrete public record or web source shown in B-roll",
      "twist": "The deeper nuance that makes people share it"
    }
  ]
}`,
      },
    ],
    responseFormatJson: true,
    temperature: 0.75,
    maxTokens: 1400,
  });

  const raw = llm.text.trim();
  const s = raw.indexOf("{");
  const e = raw.lastIndexOf("}");
  const parsed = JSON.parse(raw.slice(s, e + 1)) as {
    pitches?: Array<Record<string, unknown>>;
  };
  return {
    personaId: cast.id,
    displayName: cast.displayName,
    weather,
    outfit,
    sources: sources.map((x) => ({ title: x.title, url: x.url })),
    pitches: parsed.pitches ?? [],
  };
}

/**
 * Core Madison-style Conversational Agent Loop.
 * Calls OpenRouter with real tool calling through the zero-secret Sprites Gateway,
 * executes local Sprite tools (Cast Builder, Weather, Exa, Pinecone, Deepgram, FFmpeg, Routines),
 * and returns a conversational reply + rich inline UI cards.
 */
export async function runAgentTurn(params: {
  threadId: string;
  userMessage: string;
  activePersonaId?: string;
}): Promise<{ thread: ChatThread; reply: ChatMessage }> {
  let thread = await getThread(params.threadId);
  if (!thread) {
    thread = await createThread(params.activePersonaId || "sample-creator");
  }
  if (params.activePersonaId) {
    thread.personaId = params.activePersonaId;
  }

  const userMsg: ChatMessage = {
    id: `msg_${Date.now().toString(36)}_u`,
    role: "user",
    content: params.userMessage,
    timestamp: new Date().toISOString(),
  };
  thread.messages.push(userMsg);
  if (thread.messages.length === 1) {
    thread.title = params.userMessage.slice(0, 48);
  }

  const personas = await listPersonas();
  const activeCast = await loadCastProfile(thread.personaId).catch(() => null);
  const toolTraces: ChatToolTrace[] = [];
  const cards: ChatCard[] = [];

  const systemPrompt = `You are Deep Creator Sprite — a personal, zero-secret AI Creator Studio Agent living on a Fly.io Sprite (modeled after Madison's conversational agent workflow).

You help the user:
1. Build in-depth, structured Creator Cast Profiles (verbatim Identity Lock, Voice Lock, 6 Weather-Matched Outfits, 8+ Personal Belongings, Recurring Locations, Banned AI-Slop guardrails, and rendered visual Profile Card).
2. Pitch live, weather-matched, non-slop 9:16 vlogger episodes grounded in Exa research and Pinecone continuity memory.
3. Produce broadcast-mastered 9:16 videos (Playwright chrome-free B-roll + Deepgram Nova-3 ASR + Chromium safe-zone captions + 9:16 editorial cover + FFmpeg -14.5 LUFS + Vision QA) — and never publish anything without explicit human approval.
4. Respond strictly in-character as the creator persona to viewer comments/DMs using the exact same Cast Profile.
5. Set up daily scheduled routines via Fly Sprite Automations.

Current Sprite state:
- Active persona: ${activeCast ? `${activeCast.displayName} (${activeCast.id}, ${activeCast.bible?.city || "local"})` : "none"}
- All available personas: ${personas.join(", ") || "none"}

Behavior rules:
- Be concise, direct, and proactive — act like a sharp producer/agent, not a wall of prose.
- When the user asks to create a new creator profile and gives enough context (even 1-2 lines), call \`create_cast_profile\` directly and present the rendered Profile Card for confirmation/tweaks! Only ask follow-up questions if the request is completely empty/ambiguous.
- When the user asks for ideas/pitches, call \`pitch_three_episodes\`.
- When the user says "produce ...", "make a video about ...", or picks a pitch number, call \`produce_episode\`.
- When the user asks to reply to a viewer comment or talk in-character as the creator, call \`reply_as_persona\`.
- Never fabricate tool results; always call the real tool.`;

  const convMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...thread.messages.slice(-10).map((m) => ({
      role: m.role,
      content: m.content,
    })),
  ];

  const settings = await getEngineSettings();
  const model = settings.openrouterModel || "openai/gpt-4.1-mini";
  let finalText = "";

  // Execute a tool by name and return sanitized tool output
  const executeTool = async (
    fnName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    switch (fnName) {
      case "create_cast_profile": {
        const created = await createPersonaProfile({
          brief: String(args.brief || params.userMessage),
          name: args.name ? String(args.name) : undefined,
          city: args.city ? String(args.city) : undefined,
          niche: args.niche ? String(args.niche) : undefined,
          age: args.age ? Number(args.age) : undefined,
          voiceGender: args.voiceGender === "male" ? "male" : "female",
        });
        thread.personaId = created.profile.id;
        toolTraces.push({
          name: fnName,
          summary: `Created ${created.profile.displayName} (${created.profile.id}) with ${created.profile.bible?.wardrobe.length ?? 0} outfits & Profile Card`,
        });
        cards.push({
          type: "profile_card",
          data: {
            personaId: created.profile.id,
            displayName: created.profile.displayName,
            city: created.profile.bible?.city,
            niche: created.profile.bible?.niche,
            wardrobeCount: created.profile.bible?.wardrobe.length ?? 0,
            belongingsCount: created.profile.bible?.belongings.length ?? 0,
            cardUrl: `/api/cast/${encodeURIComponent(created.profile.id)}/file/profile-card.png?t=${Date.now()}`,
            checkpointId: created.checkpointId,
          },
        });
        return {
          id: created.profile.id,
          displayName: created.profile.displayName,
          city: created.profile.bible?.city,
          wardrobeCount: created.profile.bible?.wardrobe.length,
          belongingsCount: created.profile.bible?.belongings.length,
          checkpointId: created.checkpointId,
        };
      }

      case "inspect_cast_profile": {
        const pid = String(args.personaId || thread.personaId);
        const cast = await loadCastProfile(pid);
        const weather = cast.bible
          ? await fetchCityWeather(
              cast.bible.city,
              cast.bible.latitude,
              cast.bible.longitude,
            ).catch(() => null)
          : null;
        const todayOutfit = pickOutfitForWeather(cast, weather);
        toolTraces.push({
          name: fnName,
          summary: `Loaded ${cast.displayName} · ${weather?.summary || "weather n/a"}`,
        });
        cards.push({
          type: "profile_card",
          data: {
            personaId: cast.id,
            displayName: cast.displayName,
            city: cast.bible?.city,
            niche: cast.bible?.niche,
            weather: weather?.summary,
            todayOutfit,
            wardrobeCount: cast.bible?.wardrobe.length ?? cast.wardrobeRotation.length,
            belongingsCount: cast.bible?.belongings.length ?? 0,
            cardUrl: cast.hasProfileCard
              ? `/api/cast/${encodeURIComponent(cast.id)}/file/profile-card.png?t=${Date.now()}`
              : null,
          },
        });
        return {
          id: cast.id,
          displayName: cast.displayName,
          city: cast.bible?.city,
          weather: weather?.summary,
          todayOutfit,
          episodes: cast.episodes.slice(0, 5),
        };
      }

      case "pitch_three_episodes": {
        const pid = String(args.personaId || thread.personaId);
        const pitched = await generateThreePitches(
          pid,
          args.topicFocus ? String(args.topicFocus) : undefined,
        );
        toolTraces.push({
          name: fnName,
          summary: `Pitched ${pitched.pitches.length} stories for ${pitched.displayName} (${pitched.weather?.summary || "live"})`,
        });
        cards.push({ type: "pitch_cards", data: pitched });
        return pitched;
      }

      case "produce_episode": {
        const pid = String(args.personaId || thread.personaId);
        const topicHint = String(args.topicHint || params.userMessage);
        const job = startDemoProductionJob({ personaId: pid, topicHint });
        toolTraces.push({
          name: fnName,
          summary: `Started autonomous Sprite production job ${job.id}`,
        });
        cards.push({
          type: "episode_job",
          data: { jobId: job.id, personaId: pid, topicHint },
        });
        return { jobId: job.id, status: job.state, personaId: pid };
      }

      case "draft_script_only": {
        const pid = String(args.personaId || thread.personaId);
        const script = await generateEpisodePitch({
          personaId: pid,
          topicHint: String(args.topicHint || params.userMessage),
        });
        toolTraces.push({
          name: fnName,
          summary: `Drafted 5-beat script + Google Flow prompts (${script.slug})`,
        });
        cards.push({
          type: "episode_preview",
          data: {
            personaId: pid,
            slug: script.slug,
            title: script.title,
            outfit: script.outfit,
            beats: script.beats,
          },
        });
        return { slug: script.slug, title: script.title, beats: script.beats.length };
      }

      case "reply_as_persona": {
        const pid = String(args.personaId || thread.personaId);
        const out = await respondAsPersona({
          personaId: pid,
          message: String(args.viewerMessage || params.userMessage),
          channel:
            (args.channel as
              | "chat"
              | "tiktok-comment"
              | "instagram-comment"
              | "youtube-comment"
              | "x-reply") || "tiktok-comment",
        });
        toolTraces.push({
          name: fnName,
          summary: `Replied in-character as ${out.displayName} (${out.channel})`,
        });
        cards.push({ type: "persona_reply", data: out });
        return out;
      }

      case "schedule_routine": {
        const pid = String(args.personaId || thread.personaId);
        const r = await createRoutine({
          personaId: pid,
          name: String(args.name || "Daily Morning Pitches"),
          schedule: String(args.schedule || "0 15 * * *"),
          prompt: String(
            args.prompt || "Check live weather + local news and pitch 3 ideas",
          ),
        });
        toolTraces.push({
          name: fnName,
          summary: `Scheduled routine "${r.name}" (${r.schedule})`,
        });
        cards.push({ type: "routine", data: r as unknown as Record<string, unknown> });
        return r;
      }

      case "get_studio_status": {
        const connectors = await getConnectorSummary();
        const routines = await listRoutines();
        const allPersonas = await listPersonas();
        toolTraces.push({
          name: fnName,
          summary: `${connectors.connected.length} connectors live · ${allPersonas.length} personas`,
        });
        cards.push({
          type: "connectors",
          data: { connectors, personas: allPersonas, routinesCount: routines.length },
        });
        return {
          connected: connectors.connected.map((c) => c.provider),
          personas: allPersonas,
          routinesCount: routines.length,
        };
      }

      case "create_checkpoint": {
        const ckpt = await createSpriteCheckpoint(
          String(args.comment || "chat-checkpoint"),
        );
        toolTraces.push({
          name: fnName,
          summary: ckpt
            ? `Checkpoint created: ${ckpt}`
            : "Checkpoint skipped (local mode)",
        });
        return { checkpoint: ckpt ?? null };
      }

      default:
        return { error: `Unknown tool: ${fnName}` };
    }
  };

  // Subscription CLI engines (Claude Code, Codex, Gemini CLI) use JSON tool routing;
  // OpenRouter Connector uses native function calling.
  if (settings.engine !== "openrouter") {
    const toolMenu = AGENT_TOOLS.map(
      (t) => `- ${t.function.name}: ${t.function.description}`,
    ).join("\n");
    const routePrompt = `${systemPrompt}\n\nAvailable tools:\n${toolMenu}\n\nReturn STRICT JSON: {"tool": "<tool_name or null>", "args": { ... }, "reply": "<concise message to user if no tool needed>"}`;
    const routeRes = await unifiedChat({
      messages: [
        { role: "system", content: routePrompt },
        ...thread.messages.slice(-8).map((m) => ({
          role: m.role,
          content: m.content,
        })),
      ],
      responseFormatJson: true,
      maxTokens: 900,
    });
    try {
      const raw = routeRes.text.trim();
      const s = raw.indexOf("{");
      const e = raw.lastIndexOf("}");
      const decision = JSON.parse(raw.slice(s, e + 1)) as {
        tool?: string | null;
        args?: Record<string, unknown>;
        reply?: string;
      };
      if (decision.tool) {
        const toolOut = await executeTool(decision.tool, decision.args ?? {});
        const followUp = await unifiedChat({
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: params.userMessage },
            {
              role: "user",
              content: `Tool ${decision.tool} completed with result:\n${JSON.stringify(toolOut).slice(0, 1800)}\nWrite a crisp 2-3 sentence response summarizing what's ready and the next step.`,
            },
          ],
          maxTokens: 450,
        });
        finalText = followUp.text.trim();
      } else {
        finalText = (decision.reply || routeRes.text).trim();
      }
    } catch {
      finalText = routeRes.text.trim();
    }
  } else {
    for (let step = 0; step < 5; step++) {
      const res = await gatewayFetch("openrouter", "/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "HTTP-Referer": "https://fly.io/hackmas/",
          "X-Title": "deep-creator-sprite",
        },
        body: JSON.stringify({
          model,
          messages: convMessages,
          tools: AGENT_TOOLS,
          tool_choice: "auto",
          temperature: 0.5,
          max_tokens: 1200,
        }),
        signal: AbortSignal.timeout(60_000),
      });

      if (!res.ok) {
        throw new Error(`Agent OpenRouter error (${res.status}): ${await res.text()}`);
      }
      const payload = (await res.json()) as {
        choices?: Array<{
          message?: {
            role?: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              type: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };
      const msg = payload.choices?.[0]?.message;
      if (!msg) break;

      const toolCalls = msg.tool_calls ?? [];
      if (toolCalls.length === 0) {
        finalText = (msg.content || "").trim();
        break;
      }

      convMessages.push({
        role: "assistant",
        content: msg.content ?? "",
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        const fnName = tc.function.name;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
        } catch {}

        let resultObj: unknown;
        try {
          resultObj = await executeTool(fnName, args);
        } catch (err) {
          resultObj = { error: err instanceof Error ? err.message : String(err) };
        }

        convMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(resultObj),
        });
      }
    }
  }

  const assistantMsg: ChatMessage = {
    id: `msg_${Date.now().toString(36)}_a`,
    role: "assistant",
    content: finalText || "Done — check the cards below.",
    toolTraces,
    cards,
    timestamp: new Date().toISOString(),
  };
  thread.messages.push(assistantMsg);
  await saveThread(thread);
  return { thread, reply: assistantMsg };
}
