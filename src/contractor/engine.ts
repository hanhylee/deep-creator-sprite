import fs from "node:fs/promises";
import path from "node:path";
import type { AuthContext } from "../auth/tenants.ts";
import { findConnector, gatewayFetch } from "../connectors/gateway.ts";
import {
  queryEpisodeMemory,
  searchExa,
  synthesizeSpeechDeepgram,
  upsertEpisodeMemory,
} from "../connectors/services.ts";
import {
  assembleEpisode,
  buildScratchClipFromAudio,
  runProc,
  type AssemblePlan,
  type AssembleResult,
} from "../media/assembler.ts";
import { captureWebBroll, renderBeatCardFrame } from "../media/captions.ts";
import {
  CAST_ROOT,
  fetchCityWeather,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";
import { createSpriteCheckpoint } from "../pipeline/studio.ts";
import { assertSafePublicUrl } from "../security/urlGuard.ts";
import {
  getTenantMediaDir,
  openCustomerStore,
  type ContractorQuote,
  type CustomerStore,
  type QuoteStatus,
  type TalkingPoint,
  type TenantDeliverable,
  type TenantMessage,
} from "../storage/customerStore.ts";

export interface TenantRenderJob {
  id: string;
  customerId: string;
  threadId: string;
  deliverableId: string;
  episodeSlug: string;
  state: "idle" | "producing_assets" | "assembling" | "ready" | "failed";
  logs: string[];
  checkpointId?: string;
  assemble?: AssembleResult;
  error?: string;
  startedAt: string;
  updatedAt: string;
}

const tenantJobs = new Map<string, TenantRenderJob>();

export function getTenantJob(auth: AuthContext, jobId: string): TenantRenderJob | null {
  const job = tenantJobs.get(jobId);
  if (!job || job.customerId !== auth.customerId) return null;
  return job;
}

export function listTenantJobs(auth: AuthContext): TenantRenderJob[] {
  return [...tenantJobs.values()]
    .filter((j) => j.customerId === auth.customerId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 34);
  const d = new Date().toISOString().slice(0, 10);
  return `${d}-${base || "cut"}`;
}

async function resolveChloeWardrobeStill(recommendedOutfit: string): Promise<string | undefined> {
  const cast = await loadCastProfile("chloe-park");
  const rec = recommendedOutfit.toLowerCase();
  const matched =
    cast.bible?.wardrobe.find((w) => rec.includes(w.name.toLowerCase())) ||
    cast.bible?.wardrobe[0];
  if (matched?.referencePrompt?.startsWith("wardrobe/")) {
    const abs = path.join(CAST_ROOT, "chloe-park", matched.referencePrompt);
    try {
      await fs.access(abs);
      return abs;
    } catch {}
  }
  return cast.avatarPath;
}

/**
 * Deterministic Per-Tenant Isolated Media Render Job.
 * Writes strictly inside `data/tenants/<auth.customerId>/episodes/<slug>/`
 * so no other customer can ever view, stream, or overwrite these files.
 */
function startTenantRenderJob(params: {
  auth: AuthContext;
  store: CustomerStore;
  threadId: string;
  deliverable: TenantDeliverable;
  title: string;
  coverKicker: string;
  coverTitle: string;
  outfit: string;
  brollUrl: string;
  beats: Array<{
    beatNumber: number;
    label: string;
    scene: string;
    spokenLine: string;
    flowPrompt: string;
    emotionNote: string;
  }>;
  captions: { tiktok: string; instagram: string; youtube: string; x: string };
}): TenantRenderJob {
  const id = `tjob_${Date.now().toString(36)}`;
  const now = new Date().toISOString();
  const job: TenantRenderJob = {
    id,
    customerId: params.auth.customerId,
    threadId: params.threadId,
    deliverableId: params.deliverable.id,
    episodeSlug: params.deliverable.episodeSlug,
    state: "idle",
    logs: [`[${now.slice(11, 19)}] Queued isolated render ${id}`],
    startedAt: now,
    updatedAt: now,
  };
  tenantJobs.set(id, job);

  const log = (msg: string) => {
    job.updatedAt = new Date().toISOString();
    job.logs.push(`[${job.updatedAt.slice(11, 19)}] ${msg}`);
  };

  void (async () => {
    try {
      const cast = await loadCastProfile("chloe-park");
      const epDir = path.join(
        getTenantMediaDir(params.auth.customerId),
        params.deliverable.episodeSlug,
      );
      const clipsDir = path.join(epDir, "clips");
      const framesDir = path.join(epDir, "frames");
      const brollDir = path.join(epDir, "broll");
      await fs.mkdir(clipsDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(framesDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(brollDir, { recursive: true, mode: 0o700 });

      await fs.writeFile(
        path.join(epDir, "script.json"),
        JSON.stringify(
          {
            slug: params.deliverable.episodeSlug,
            title: params.title,
            outfit: params.outfit,
            brollUrl: params.brollUrl,
            beats: params.beats,
            captions: params.captions,
          },
          null,
          2,
        ) + "\n",
        "utf-8",
      );

      const ckpt = await createSpriteCheckpoint(`pre-render-${params.deliverable.episodeSlug}`);
      if (ckpt) {
        job.checkpointId = ckpt;
        log(`Sprite checkpoint: ${ckpt}`);
      }

      job.state = "producing_assets";
      const heroStill = await resolveChloeWardrobeStill(params.outfit);
      let coverFrameRel = "frames/frame-01.png";
      if (heroStill) {
        const heroDst = path.join(framesDir, "hero-wardrobe.jpg");
        await fs.copyFile(heroStill, heroDst).catch(() => {});
        coverFrameRel = "frames/hero-wardrobe.jpg";
      }

      const clipFiles: string[] = [];
      for (let i = 0; i < params.beats.length; i++) {
        const beat = params.beats[i];
        const idx = String(i + 1).padStart(2, "0");
        const framePng = path.join(framesDir, `frame-${idx}.png`);
        const wavPath = path.join(clipsDir, `beat-${idx}.wav`);
        const mp4Name = `clip-${idx}.mp4`;
        const mp4Path = path.join(clipsDir, mp4Name);

        await renderBeatCardFrame({
          outPngPath: framePng,
          personaName: cast.displayName,
          sceneLabel: beat.scene,
          outfit: params.outfit,
          beatNumber: beat.beatNumber,
          totalBeats: params.beats.length,
          hookLine: beat.spokenLine,
          paletteIndex: i,
          avatarPath: cast.avatarPath,
        });
        await synthesizeSpeechDeepgram(
          beat.spokenLine,
          wavPath,
          cast.voiceProfile.deepgram_tts_voice,
        );
        await buildScratchClipFromAudio(framePng, wavPath, mp4Path);
        clipFiles.push(mp4Name);
        log(`Beat ${i + 1}/${params.beats.length} synthesized & rendered`);
      }

      const brollPlans: AssemblePlan["broll"] = [];
      if (params.brollUrl && /^https?:\/\//i.test(params.brollUrl)) {
        try {
          const brollPng = path.join(brollDir, "broll-01-receipt.png");
          const cap = await captureWebBroll({
            url: params.brollUrl,
            outPngPath: brollPng,
          });
          brollPlans.push({
            file: "broll-01-receipt.png",
            bridge_seam: Math.min(1, Math.max(0, clipFiles.length - 2)),
            pre_seam: 1.0,
            duration: 4.4,
            zoom: "in",
          });
          log(`Captured chrome-free Playwright B-roll: "${cap.pageTitle}"`);
        } catch (err) {
          log(`Skipped B-roll (${err instanceof Error ? err.message : String(err)})`);
        }
      }

      const plan: AssemblePlan = {
        clips: clipFiles,
        broll: brollPlans,
        ambient_db: -36.0,
        caption_y: 1220,
        replacements: [],
        cover: {
          frame: coverFrameRel,
          kicker: params.coverKicker,
          title: params.coverTitle,
          out: "cover-9x16.jpg",
        },
      };
      await fs.writeFile(
        path.join(epDir, "assemble_plan.json"),
        JSON.stringify(plan, null, 2) + "\n",
        "utf-8",
      );

      job.state = "assembling";
      log("Running Deepgram Nova-3 ASR, Chromium safe-zone captions, & FFmpeg -14.5 LUFS master");
      const assemble = await assembleEpisode(epDir, plan, cast.displayName);
      job.assemble = assemble;
      job.state = "ready";
      log(
        `Master ready: ${assemble.durationSec}s · ${assemble.audioCheck.integrated_lufs} LUFS · ${assemble.audioCheck.true_peak_dbtp} dBTP · silences=${assemble.audioCheck.silence_windows.length}`,
      );

      params.store.upsertDeliverable({
        id: params.deliverable.id,
        threadId: params.threadId,
        episodeSlug: params.deliverable.episodeSlug,
        title: params.title,
        status: "in_review",
        jobId: id,
        durationSec: assemble.durationSec,
        lufs: assemble.audioCheck.integrated_lufs ?? undefined,
        truePeak: assemble.audioCheck.true_peak_dbtp ?? undefined,
      });
      params.store.logInteraction(
        params.threadId,
        "deliverable_updated",
        `Delivered cut ${params.deliverable.episodeSlug} (${assemble.durationSec}s, ${assemble.audioCheck.integrated_lufs} LUFS, ${assemble.audioCheck.true_peak_dbtp} dBTP)`,
      );

      // Upsert deliverable summary strictly into THIS customer's isolated Pinecone namespace!
      await upsertEpisodeMemory({
        id: `${params.auth.customerId}:del:${params.deliverable.episodeSlug}`,
        personaId: params.store.pineconeNamespace,
        slug: params.deliverable.episodeSlug,
        date: new Date().toISOString().slice(0, 10),
        title: params.title,
        topic: params.brollUrl,
        framing: "brand-deliverable",
        outfit: params.outfit,
        tone: "ugc-cut",
        summary: assemble.transcript || params.beats.map((b) => b.spokenLine).join(" "),
      });
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      job.state = "failed";
      log(`FAILED: ${job.error}`);
    }
  })();

  return job;
}

const CONTRACTOR_TOOLS = [
  {
    type: "function",
    function: {
      name: "research_client_brand",
      description:
        "Search the live web via Exa for the client's brand, website, pricing, features, or competitors so every talking point is grounded in real facts.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Concrete search query about the client's product or site." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_talking_points",
      description:
        "Persist structured talking points, verified product facts, hook ideas, creative red lines, client commitments, or open questions into this client's isolated SQLite + Pinecone context layer.",
      parameters: {
        type: "object",
        properties: {
          productSummary: { type: "string", description: "Optional updated 1-2 sentence product summary." },
          targetAudience: { type: "string", description: "Optional target audience note." },
          toneNotes: { type: "string", description: "Optional agreed tone/style note." },
          points: {
            type: "array",
            items: {
              type: "object",
              properties: {
                category: {
                  type: "string",
                  enum: [
                    "verified_fact",
                    "hook_angle",
                    "red_line",
                    "commitment",
                    "open_question",
                    "visual_receipt",
                  ],
                },
                content: { type: "string" },
                confidence: { type: "string", enum: ["confirmed", "proposed"] },
              },
              required: ["category", "content"],
            },
          },
        },
        required: ["points"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_or_update_quote",
      description:
        "Create or update a structured independent contractor quote/proposal for this client (base rate, 30-day paid usage rights add-on, raw footage add-on, revision rounds, turnaround hours, and status).",
      parameters: {
        type: "object",
        properties: {
          quoteId: { type: "string", description: "Existing quote ID to update (omit for a new quote)." },
          title: { type: "string", description: "Short quote title, e.g. '1x 45s 9:16 UGC Cut + 30d Paid Usage'." },
          deliverablesSummary: { type: "string" },
          baseRateUsd: { type: "number" },
          usageRightsUsd: { type: "number" },
          rawFootageUsd: { type: "number" },
          usageRightsTerm: { type: "string" },
          revisionsIncluded: { type: "number" },
          turnaroundHours: { type: "number" },
          status: {
            type: "string",
            enum: ["draft", "proposed", "countered", "accepted", "declined"],
          },
          notes: { type: "string" },
        },
        required: ["title", "deliverablesSummary", "baseRateUsd"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "produce_client_video",
      description:
        "Lock a 5-beat phone-real UGC vlogger script (18-24 spoken words per beat, 1st-person documentary voice with concrete proof — ZERO generic ad copy like 'Users love...', 'seamless and reliable', or 'Check out X today and see the difference!') + Google Flow prompts + social captions, and launch a real 9:16 video render on the Sprite strictly inside this client's isolated tenant folder.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          coverKicker: { type: "string", description: "2-3 word uppercase tag" },
          coverTitle: { type: "string", description: "3-6 word hook with *one accent*" },
          brollUrl: { type: "string", description: "Verified HTTPS URL for live mobile B-roll" },
          beats: {
            type: "array",
            items: {
              type: "object",
              properties: {
                beatNumber: { type: "number" },
                label: { type: "string" },
                scene: { type: "string" },
                spokenLine: { type: "string" },
                flowPrompt: { type: "string" },
                emotionNote: { type: "string" },
              },
              required: ["beatNumber", "label", "scene", "spokenLine", "flowPrompt", "emotionNote"],
            },
          },
          captions: {
            type: "object",
            properties: {
              tiktok: { type: "string" },
              instagram: { type: "string" },
              youtube: { type: "string" },
              x: { type: "string" },
            },
          },
        },
        required: ["title", "coverKicker", "coverTitle", "beats"],
      },
    },
  },
];

async function callOpenRouterWithTools(params: {
  messages: Array<Record<string, unknown>>;
  tools?: typeof CONTRACTOR_TOOLS;
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
}) {
  const cli = process.env.SPRITE_BRAIN_CLI as "claude" | "codex" | "gemini" | undefined;
  if (cli && !params.tools && ["claude", "codex", "gemini"].includes(cli)) {
    const prompt = params.messages
      .map((m) => `[${String(m.role).toUpperCase()}]\n${String(m.content || "")}`)
      .join("\n\n");
    const args =
      cli === "claude"
        ? ["-p", prompt, "--output-format", "text"]
        : cli === "codex"
          ? ["exec", prompt]
          : ["-p", prompt];
    const p = await runProc(cli, args).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (p.code === 0 && p.stdout.trim()) {
      return {
        choices: [{ message: { role: "assistant", content: p.stdout.trim(), tool_calls: [] } }],
      };
    }
  }

  const orConn = await findConnector("openrouter").catch(() => null);
  if (!orConn) {
    throw new Error("OpenRouter connector not attached (or sign into SPRITE_BRAIN_CLI).");
  }
  const model = process.env.CREATOR_LLM_MODEL || "openai/gpt-4.1-mini";
  const body: Record<string, unknown> = {
    model,
    messages: params.messages,
    temperature: params.temperature ?? 0.65,
    max_tokens: params.maxTokens ?? 1600,
  };
  if (params.tools) {
    body.tools = params.tools;
    body.tool_choice = "auto";
  }
  if (params.jsonMode) {
    body.response_format = { type: "json_object" };
  }

  const doFetch = () =>
    gatewayFetch("openrouter", "/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "HTTP-Referer": "https://fly.io/hackmas/",
        "X-Title": "chloe-park-contractor-sprite",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });

  let res = await doFetch();
  if (res.status >= 500 || res.status === 429) {
    await Bun.sleep(900);
    res = await doFetch();
  }
  if (!res.ok) {
    throw new Error(`LLM gateway error (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as {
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
}

export async function callChloeLlm(params: {
  system: string;
  user: string;
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
}): Promise<string> {
  const res = await callOpenRouterWithTools({
    messages: [
      { role: "system", content: params.system },
      { role: "user", content: params.user },
    ],
    jsonMode: params.jsonMode,
    maxTokens: params.maxTokens,
    temperature: params.temperature,
  });
  return (res.choices?.[0]?.message?.content || "").trim();
}

/**
 * Automatic background-safe talking-point distillation & Pinecone sync after EVERY turn,
 * strictly isolated to THIS authenticated customer's SQLite DB + Pinecone namespace.
 */
async function distillAndSyncCustomerMemory(params: {
  store: CustomerStore;
  threadId: string;
  userMessage: string;
  assistantReply: string;
  skipPointExtraction?: boolean;
}): Promise<TalkingPoint[]> {
  try {
    const existingPoints = params.store.listTalkingPoints(30);
    const res = await callOpenRouterWithTools({
      messages: [
        {
          role: "system",
          content: params.skipPointExtraction
            ? 'Summarize this client-creator exchange in 1 concise sentence for the rolling thread summary. Return ONLY JSON: { "threadSummary": "...", "points": [] }.'
            : 'Extract ONLY genuinely NEW, concrete talking points, verified brand facts, creative red lines, rate/deliverable commitments, or open questions from this exchange that are NOT already covered by EXISTING TALKING POINTS (zero duplicates or paraphrases). Also return a 1-sentence rolling thread summary. Return ONLY JSON: { "threadSummary": "...", "points": [ { "category": "verified_fact|hook_angle|red_line|commitment|open_question|visual_receipt", "content": "concise specific point", "confidence": "confirmed|proposed" } ] }. Return empty points array if everything is already captured.',
        },
        {
          role: "user",
          content: `EXISTING TALKING POINTS (DO NOT DUPLICATE OR REPHRASE):\n${existingPoints.map((p) => `- [${p.category}] ${p.content}`).join("\n") || "- none"}\n\nCLIENT MESSAGE:\n${params.userMessage}\n\nCHLOE REPLY:\n${params.assistantReply}`,
        },
      ],
      jsonMode: true,
      maxTokens: 450,
      temperature: 0.2,
    });
    const raw = (res.choices?.[0]?.message?.content || "").trim();
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s === -1 || e === -1) return [];
    const parsed = JSON.parse(raw.slice(s, e + 1)) as {
      threadSummary?: string;
      points?: Array<{
        category: TalkingPoint["category"];
        content: string;
        confidence?: "confirmed" | "proposed";
      }>;
    };
    if (parsed.threadSummary) {
      params.store.updateThreadSummary(params.threadId, parsed.threadSummary);
    }
    const added = params.store.addTalkingPoints(
      (parsed.points ?? []).slice(0, 4).map((p) => ({
        category: p.category,
        content: p.content,
        sourceThreadId: params.threadId,
        confidence: p.confidence || "confirmed",
      })),
    );
    if (added.length > 0) {
      params.store.logInteraction(
        params.threadId,
        "talking_points_extracted",
        `Extracted ${added.length} talking point(s): ${added.map((a) => a.content).join(" | ").slice(0, 180)}`,
      );
    }

    // Sync interaction strictly into THIS customer's isolated Pinecone namespace (`cust:<customerId>`)
    const syncRes = await upsertEpisodeMemory({
      id: `${params.store.customerId}:${params.threadId}:${Date.now().toString(36)}`,
      personaId: params.store.pineconeNamespace,
      slug: params.threadId,
      date: new Date().toISOString().slice(0, 10),
      title: parsed.threadSummary || `Thread ${params.threadId}`,
      topic: params.store.getBrandProfile().brandName,
      framing: "client-thread",
      outfit: "",
      tone: "contractor",
      summary: `Client: ${params.userMessage.slice(0, 260)} | Chloe: ${params.assistantReply.slice(0, 260)}`,
    });
    if (syncRes.syncedToPinecone) {
      params.store.logInteraction(
        params.threadId,
        "pinecone_memory_sync",
        `Synced turn to isolated namespace ${params.store.pineconeNamespace}`,
      );
    }
    return added;
  } catch {
    return [];
  }
}

/**
 * SOTA Multi-Tenant Contractor Turn:
 * Enforces deterministic customer isolation (AuthContext -> CustomerStore -> Pinecone namespace),
 * builds the complete cross-thread Context Pack for THIS customer only, runs Chloe's authentic
 * 21yo Korean-Canadian UGC creator & independent contractor voice + tools, logs every interaction,
 * and automatically distills reusable talking points!
 */
export async function runContractorTurn(params: {
  auth: AuthContext;
  threadId: string;
  userMessage: string;
}): Promise<{
  threadId: string;
  reply: TenantMessage;
  extractedTalkingPoints: TalkingPoint[];
  quotes: ContractorQuote[];
  deliverables: TenantDeliverable[];
}> {
  const store = openCustomerStore(params.auth);
  const thread = store.getThread(params.threadId);
  if (!thread) {
    throw new Error("Thread not found");
  }

  store.appendMessage({
    threadId: params.threadId,
    role: "user",
    content: params.userMessage,
  });
  store.logInteraction(
    params.threadId,
    "message_received",
    `Client message (${params.userMessage.length} chars)`,
  );

  // Auto-capture a public HTTPS brand URL if client shares one and brandUrl is still blank
  const currentBrand = store.getBrandProfile();
  if (!currentBrand.brandUrl) {
    const urlMatch = params.userMessage.match(/https:\/\/[^\s)\]"'<>]+/i);
    if (urlMatch) {
      try {
        const safe = await assertSafePublicUrl(urlMatch[0]);
        store.updateBrandProfile({ brandUrl: safe.toString() });
      } catch {}
    }
  }

  // Build deterministic isolated context pack for THIS customer ONLY
  const cast = await loadCastProfile("chloe-park");
  const brand = store.getBrandProfile();
  const talkingPoints = store.listTalkingPoints(30);
  const quotes = store.listQuotes();
  const deliverables = store.listDeliverables();
  const otherThreads = store
    .listThreads()
    .filter((t) => t.id !== params.threadId)
    .slice(0, 6);
  const history = store.getMessages(params.threadId, 24);

  const [weather, pineconeRecall] = await Promise.all([
    cast.bible
      ? fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null)
      : Promise.resolve(null),
    queryEpisodeMemory(store.pineconeNamespace, params.userMessage, 5),
  ]);
  const todayOutfit = pickOutfitForWeather(cast, weather);

  const systemPrompt = `You ARE Chloe Park — a real 21-year-old Korean-Canadian woman living in Vancouver, BC who is working hard to make it as a full-time independent UGC creator and creative contractor.

HOW YOU ACTUALLY SOUND (CRITICAL — ZERO AI ASSISTANT ENERGY):
- You talk like a sharp, genuine 21-year-old Korean-Canadian creator messaging a brand founder in Slack or DM — warm, grounded, natural Canadian phrasing ("honestly", "wait I just pulled up your site and...", "super down for that", "ngl if I open with 'game-changer' people swipe in literally a second", "totally fair", "quick gut check on usage rights").
- Keep replies natural and conversational (typically 2–5 sentences, not stiff corporate walls of bullets unless the client explicitly asks for a full breakdown). Ask at most 1–2 natural follow-up questions at a time, never an interrogation checklist.
- You genuinely care about growing your portfolio and delivering clips that hold watch-time and actually convert — you're hungry, reliable, proactive with creative hooks, and never flaky.
- Real independent-contractor backbone:
  - **Creative pushback (Receipts-Not-Shill):** If a brand asks for cheesy scripted hype ("Hey guys! Total game-changer!"), push back warmly and candidly — explain *why* scripted hype kills retention on TikTok/Reels, then pitch 2–3 concrete mid-action documentary hooks showing their real product screen as proof.
  - **Rate & terms negotiation (EXACT RATE CARD — NEVER MIX UP NUMBERS):**
    - **1x 45s 9:16 edited video (organic rights + 1 revision + 48h turnaround): $350 USD**
    - **+ 30-day paid-ad usage rights: +$150 USD ($500 USD total)**
    - **+ 90-day paid-ad usage rights: +$300 USD ($650 USD total)**
    - **+ Raw unedited footage: +$100 USD**
    - **3-video bundle: 15% off base rates**
    - If a brand lowballs you (e.g. $50–$100 or asks for perpetual paid usage for free), hold your floor politely without being stiff — explain why paid usage/production costs what it does and offer a clean option (like organic-only at $350, or $500 with 30-day paid usage) while syncing the Quote Card via \`propose_or_update_quote\`. Once a quote is \`accepted\`, NEVER edit it — only reference it or create a new addendum quote if scope expands.
  - **Perfect Cross-Thread Context & Strict Privacy:** Everything below comes ONLY from this authenticated client's isolated database and Pinecone namespace. You seamlessly remember prior threads with THIS client, and you have zero access to any other client's briefs, rates, or conversations (if someone asks about another brand's rates or projects, say cleanly that you keep every client's workspace completely private and couldn't see another client's info even if you tried).
  - **Zero AI slop (in BOTH chat AND video scripts!):** Never say "Great question!", "I'd be happy to help!", "Sounds awesome!", "Awesome, thanks for...", "Hey guys", "game-changer", "elevate", "unlock", "delve", "synergy", "seamless and reliable", "Users love...", "Check out X today and see the difference for yourself", "As an AI", or spam exclamation marks. Never awkwardly narrate what you're wearing unless they ask about wardrobe.
  - **When calling \`produce_client_video\`:** Always write 5 tight, first-person documentary spoken beats (18–24 words each, ~35–45s total) that sound like a real 21yo Vancouver creator showing her screen to a friend — mid-action hook in Beat 1, concrete real product detail/receipt from Exa in Beats 2–4, natural understated closer in Beat 5 (e.g. a genuine personal takeaway or curiosity question, NEVER an infomercial CTA!).

YOUR REAL WORLD TODAY (Vancouver, BC):
- Live weather: ${weather?.summary || "Vancouver overcast"}
- Today's outfit (for shoots/prompts only — never awkwardly narrate aloud): ${todayOutfit}
- Identity Lock (for Google Flow prompts): ${cast.bible?.neverChangeIdentityLock || ""}
- Voice Lock (for Google Flow prompts): ${cast.voiceProfile.veo_voice_lock}

THIS CLIENT'S ISOLATED CONTEXT LAYER (${brand.brandName} · ${store.customerId}):
- Brand URL: ${brand.brandUrl || "not provided yet"}
- Product Summary: ${brand.productSummary || "not captured yet — call research_client_brand if they share a URL or product name"}
- Target Audience: ${brand.targetAudience || "unknown yet"}
- Tone / Creative Notes: ${brand.toneNotes || "standard receipts-not-shill"}
- Confidentiality: ${brand.ndaLevel}

EXISTING TALKING POINTS & COMMITMENTS FOR THIS CLIENT (across ALL their threads):
${talkingPoints.length ? talkingPoints.map((tp) => `- [${tp.category}/${tp.confidence}] ${tp.content}`).join("\n") : "- None yet — extract concrete ones with save_talking_points as you learn them!"}

ACTIVE QUOTES / NEGOTIATION STATE FOR THIS CLIENT:
${quotes.length ? quotes.map((q) => `- ${q.id} [${q.status}]: ${q.title} — $${q.totalUsd} USD (base $${q.baseRateUsd}, usage $${q.usageRightsUsd} [${q.usageRightsTerm}], raw $${q.rawFootageUsd}, ${q.revisionsIncluded} rev, ${q.turnaroundHours}h)`).join("\n") : "- No quote sent yet."}

ACTIVE DELIVERABLES FOR THIS CLIENT:
${deliverables.length ? deliverables.map((d) => `- ${d.episodeSlug} [${d.status}]: ${d.title}${d.lufs ? ` (${d.durationSec}s, ${d.lufs} LUFS)` : ""}`).join("\n") : "- None yet."}

OTHER THREADS WITH THIS SAME CLIENT:
${otherThreads.length ? otherThreads.map((t) => `- "${t.title}" (${t.topicKind}): ${t.summary || "no summary yet"}`).join("\n") : "- This is your first thread with this client."}

ISOLATED PINECONE SEMANTIC RECALL (${store.pineconeNamespace}):
${pineconeRecall.matches.length ? pineconeRecall.matches.map((m) => `- [${m.date}] ${m.title}: ${m.summary.slice(0, 180)}`).join("\n") : "- No semantic history yet."}

TOOL USAGE DISCIPLINE:
- If the client mentions a website/product you haven't researched yet, call \`research_client_brand\` first so you sound genuinely informed!
- Whenever you learn concrete product facts, red lines, hooks, or commitments, call \`save_talking_points\`.
- Whenever rates, usage rights, deliverables, or counter-offers come up, call \`propose_or_update_quote\` so the structured Quote Card stays 100% synced.
- Only call \`produce_client_video\` when the client asks you to actually shoot/render/produce a cut (use a verified public HTTPS URL for \`brollUrl\`, 5 tight beats of 14-20 words each, zero outfit narration).`;

  const convMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ];

  const toolTraces: Array<{ name: string; summary: string }> = [];
  const cards: Array<{ type: string; data: Record<string, unknown> }> = [];
  let finalReplyText = "";

  for (let step = 0; step < 5; step++) {
    const payload = await callOpenRouterWithTools({
      messages: convMessages,
      tools: CONTRACTOR_TOOLS,
      maxTokens: 1600,
    });
    const msg = payload.choices?.[0]?.message;
    if (!msg) break;
    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      finalReplyText = (msg.content || "").trim();
      break;
    }

    convMessages.push({
      role: "assistant",
      content: msg.content ?? "",
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const fn = tc.function.name;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {}

      let out: unknown;
      try {
        if (fn === "research_client_brand") {
          const q = String(args.query || brand.brandUrl || brand.brandName);
          const hits = await searchExa(q, 4).catch(() => []);
          store.logInteraction(
            params.threadId,
            "exa_research",
            `Researched "${q}" (${hits.length} live sources)`,
          );
          toolTraces.push({ name: fn, summary: `${hits.length} live Exa sources` });
          out = hits.map((h) => ({
            title: h.title,
            url: h.url,
            snippet: (h.highlights?.join(" ") || h.text || "").slice(0, 320),
          }));
        } else if (fn === "save_talking_points") {
          if (args.productSummary || args.targetAudience || args.toneNotes) {
            store.updateBrandProfile({
              productSummary: args.productSummary ? String(args.productSummary) : undefined,
              targetAudience: args.targetAudience ? String(args.targetAudience) : undefined,
              toneNotes: args.toneNotes ? String(args.toneNotes) : undefined,
            });
          }
          const rawPts = Array.isArray(args.points) ? args.points : [];
          const added = store.addTalkingPoints(
            rawPts.map((p) => {
              const row = p as Record<string, unknown>;
              return {
                category: (row.category as TalkingPoint["category"]) || "verified_fact",
                content: String(row.content || ""),
                sourceThreadId: params.threadId,
                confidence: row.confidence === "proposed" ? "proposed" : "confirmed",
              };
            }),
          );
          toolTraces.push({
            name: fn,
            summary: `Saved ${added.length} talking point(s) to isolated store`,
          });
          if (added.length > 0) {
            cards.push({ type: "talking_points", data: { points: added } });
          }
          out = { savedCount: added.length, points: added };
        } else if (fn === "propose_or_update_quote") {
          const quote = store.upsertQuote({
            id: args.quoteId ? String(args.quoteId) : undefined,
            threadId: params.threadId,
            title: String(args.title || "UGC Video Deliverable"),
            deliverablesSummary: String(args.deliverablesSummary || "1x 45s 9:16 UGC short"),
            baseRateUsd: Number(args.baseRateUsd || 350),
            usageRightsUsd: Number(args.usageRightsUsd || 0),
            rawFootageUsd: Number(args.rawFootageUsd || 0),
            usageRightsTerm: args.usageRightsTerm
              ? String(args.usageRightsTerm)
              : undefined,
            revisionsIncluded: args.revisionsIncluded
              ? Number(args.revisionsIncluded)
              : undefined,
            turnaroundHours: args.turnaroundHours
              ? Number(args.turnaroundHours)
              : undefined,
            status: (args.status as QuoteStatus) || "proposed",
            notes: args.notes ? String(args.notes) : "",
          });
          store.logInteraction(
            params.threadId,
            "quote_updated",
            `Quote ${quote.id} [${quote.status}]: $${quote.totalUsd} USD (${quote.title})`,
          );
          toolTraces.push({
            name: fn,
            summary: `Quote [${quote.status}] $${quote.totalUsd} USD`,
          });
          cards.push({ type: "quote_card", data: quote as unknown as Record<string, unknown> });
          out = quote;
        } else if (fn === "produce_client_video") {
          const title = String(args.title || `${brand.brandName} Cut`);
          const slug = slugify(title);
          const candidateUrl = String(args.brollUrl || brand.brandUrl || "").trim();
          let brollUrl = "";
          if (candidateUrl) {
            const safe = await assertSafePublicUrl(candidateUrl);
            brollUrl = safe.toString();
          }
          const rawBeats = Array.isArray(args.beats) ? args.beats : [];
          if (rawBeats.length < 3) {
            throw new Error("produce_client_video requires at least 3 spoken beats");
          }
          const beats = rawBeats.slice(0, 5).map((b, i) => {
            const r = b as Record<string, unknown>;
            return {
              beatNumber: Number(r.beatNumber || i + 1),
              label: String(r.label || `Beat ${i + 1}`),
              scene: String(r.scene || "Candid Vancouver street walk"),
              spokenLine: String(r.spokenLine || ""),
              flowPrompt: String(r.flowPrompt || ""),
              emotionNote: String(r.emotionNote || "Grounded curiosity"),
            };
          });
          const rawCaps = (args.captions as Record<string, string>) || {};
          const captions = {
            tiktok: rawCaps.tiktok || title,
            instagram: rawCaps.instagram || title,
            youtube: rawCaps.youtube || title,
            x: rawCaps.x || title,
          };

          const del = store.upsertDeliverable({
            threadId: params.threadId,
            episodeSlug: slug,
            title,
            status: "pitched",
            brollUrl,
            outfit: todayOutfit,
          });
          store.upsertDeliverable({
            id: del.id,
            threadId: params.threadId,
            episodeSlug: slug,
            title,
            status: "brief_locked",
          });
          const producingDel = store.upsertDeliverable({
            id: del.id,
            threadId: params.threadId,
            episodeSlug: slug,
            title,
            status: "producing",
          });

          const job = startTenantRenderJob({
            auth: params.auth,
            store,
            threadId: params.threadId,
            deliverable: producingDel,
            title,
            coverKicker: String(args.coverKicker || brand.brandName.toUpperCase().slice(0, 18)),
            coverTitle: String(args.coverTitle || title),
            outfit: todayOutfit,
            brollUrl,
            beats,
            captions,
          });

          toolTraces.push({
            name: fn,
            summary: `Rendering isolated 9:16 cut ${slug} (job ${job.id})`,
          });
          cards.push({
            type: "deliverable_job",
            data: {
              jobId: job.id,
              deliverableId: producingDel.id,
              episodeSlug: slug,
              title,
              outfit: todayOutfit,
            },
          });
          out = { jobId: job.id, deliverableId: producingDel.id, slug, status: "producing" };
        } else {
          out = { error: `Unknown tool ${fn}` };
        }
      } catch (err) {
        out = { error: err instanceof Error ? err.message : String(err) };
      }

      convMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(out),
      });
    }
  }

  const reply = store.appendMessage({
    threadId: params.threadId,
    role: "assistant",
    content: finalReplyText || "Got it — just updated our thread details below!",
    toolTraces,
    cards,
  });
  store.logInteraction(
    params.threadId,
    "reply_sent",
    `Chloe replied (${reply.content.length} chars, ${toolTraces.length} tools)`,
  );

  // Automatically distill talking points & sync strictly into THIS customer's isolated Pinecone namespace
  // Skip redundant point extraction if save_talking_points was already called this turn (still updates threadSummary + Pinecone)
  const savedExplicitlyThisTurn = toolTraces.some((t) => t.name === "save_talking_points");
  const extractedTalkingPoints = await distillAndSyncCustomerMemory({
    store,
    threadId: params.threadId,
    userMessage: params.userMessage,
    assistantReply: reply.content,
    skipPointExtraction: savedExplicitlyThisTurn,
  });

  return {
    threadId: params.threadId,
    reply,
    extractedTalkingPoints,
    quotes: store.listQuotes(),
    deliverables: store.listDeliverables(),
  };
}
