import fs from "node:fs/promises";
import path from "node:path";
import { findConnector, gatewayFetch } from "../connectors/gateway.ts";
import { queryEpisodeMemory, searchExa } from "../connectors/services.ts";
import { runProc } from "../media/assembler.ts";
import {
  CAST_ROOT,
  fetchCityWeather,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";
import {
  saveEpisodeScript,
  startRenderEpisodeJob,
  type EpisodeScriptBundle,
} from "../pipeline/studio.ts";

export interface BrandBrief {
  name: string;
  url?: string;
  goal?: string;
}

export interface SessionCard {
  type: "brand_pitches" | "episode_job" | "social_reply" | "weather_outfit";
  data: Record<string, unknown>;
}

export interface SessionMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolTraces?: Array<{ name: string; summary: string }>;
  cards?: SessionCard[];
  timestamp: string;
}

export interface BrandSession {
  id: string;
  personaId: string;
  brand: BrandBrief;
  createdAt: string;
  updatedAt: string;
  messages: SessionMessage[];
}

const DATA_ROOT = path.resolve(
  process.env.DATA_ROOT || path.join(process.cwd(), "data"),
);
const SESSIONS_DIR = path.join(DATA_ROOT, "sessions");

async function ensureDir() {
  await fs.mkdir(SESSIONS_DIR, { recursive: true });
}

export async function listSessions(): Promise<
  Array<{
    id: string;
    personaId: string;
    brand: BrandBrief;
    updatedAt: string;
    messageCount: number;
  }>
> {
  await ensureDir();
  const files = (await fs.readdir(SESSIONS_DIR)).filter((f) => f.endsWith(".json"));
  const out: BrandSession[] = [];
  for (const f of files) {
    try {
      out.push(
        JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, f), "utf-8")) as BrandSession,
      );
    } catch {}
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out.map((s) => ({
    id: s.id,
    personaId: s.personaId,
    brand: s.brand,
    updatedAt: s.updatedAt,
    messageCount: s.messages.length,
  }));
}

export async function getSession(id: string): Promise<BrandSession | null> {
  try {
    return JSON.parse(
      await fs.readFile(path.join(SESSIONS_DIR, `${id}.json`), "utf-8"),
    ) as BrandSession;
  } catch {
    return null;
  }
}

export async function saveSession(session: BrandSession): Promise<void> {
  await ensureDir();
  session.updatedAt = new Date().toISOString();
  await fs.writeFile(
    path.join(SESSIONS_DIR, `${session.id}.json`),
    JSON.stringify(session, null, 2) + "\n",
    "utf-8",
  );
}

export async function createBrandSession(params: {
  personaId?: string;
  brand: BrandBrief;
}): Promise<BrandSession> {
  const now = new Date().toISOString();
  const session: BrandSession = {
    id: `ses_${Date.now().toString(36)}`,
    personaId: params.personaId || "chloe-park",
    brand: {
      name: params.brand.name.trim() || "General / Organic",
      url: params.brand.url?.trim() || "",
      goal: params.brand.goal?.trim() || "Authentic receipts-not-shill 9:16 content & X engagement",
    },
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  await saveSession(session);
  return session;
}

/**
 * Runs the Sprite's brain:
 * 1. Prefers the user's own signed-in subscription CLI inside the Sprite (`claude`, `codex`, `gemini`)
 *    when `SPRITE_BRAIN_CLI` is configured and authenticated ($0 extra API cost).
 * 2. Falls back cleanly to the zero-secret OpenRouter Sprites Connector so public Hack-mas judges
 *    can talk to Chloe Park live right out of the box without any setup.
 */
export async function runSpriteBrain(params: {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  jsonMode?: boolean;
  maxTokens?: number;
}): Promise<{ text: string; engine: string }> {
  const cli = process.env.SPRITE_BRAIN_CLI as "claude" | "codex" | "gemini" | undefined;
  if (cli && ["claude", "codex", "gemini"].includes(cli)) {
    const prompt = `[SYSTEM]\n${params.system}\n\n${params.messages
      .map((m) => `[${m.role.toUpperCase()}]\n${m.content}`)
      .join("\n\n")}`;
    const args =
      cli === "claude"
        ? ["-p", prompt, "--output-format", "text"]
        : cli === "codex"
          ? ["exec", prompt]
          : ["-p", prompt];
    const proc = await runProc(cli, args).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (proc.code === 0 && proc.stdout.trim()) {
      return { text: proc.stdout.trim(), engine: `sprite-cli:${cli}` };
    }
  }

  const orConn = await findConnector("openrouter").catch(() => null);
  if (!orConn) {
    throw new Error(
      "No Sprite brain available. Sign into claude/codex/gemini on the Sprite (SPRITE_BRAIN_CLI) or attach the OpenRouter Sprites Connector.",
    );
  }
  const model = process.env.CREATOR_LLM_MODEL || "openai/gpt-4.1-mini";
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "system", content: params.system }, ...params.messages],
    temperature: 0.65,
    max_tokens: params.maxTokens ?? 1800,
  };
  if (params.jsonMode) body.response_format = { type: "json_object" };

  const res = await gatewayFetch("openrouter", "/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "HTTP-Referer": "https://fly.io/hackmas/",
      "X-Title": "chloe-park-sprite",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(55_000),
  });
  if (!res.ok) {
    throw new Error(`Sprite brain error (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
  };
  return {
    text: (data.choices?.[0]?.message?.content || "").trim(),
    engine: data.model || model,
  };
}

function parseJson(raw: string): Record<string, unknown> {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const s = candidate.indexOf("{");
  const e = candidate.lastIndexOf("}");
  if (s === -1 || e === -1) throw new Error(`Expected JSON, got: ${raw.slice(0, 180)}`);
  return JSON.parse(candidate.slice(s, e + 1)) as Record<string, unknown>;
}

/**
 * Pick Chloe's actual wardrobe still image path (if present on disk) matching today's live weather.
 */
async function resolveTodayWardrobeFrame(
  personaId: string,
  recommendedOutfit: string,
): Promise<string | undefined> {
  const cast = await loadCastProfile(personaId);
  if (!cast.bible?.wardrobe?.length) return cast.avatarPath;
  const rec = recommendedOutfit.toLowerCase();
  const matched =
    cast.bible.wardrobe.find((w) => rec.includes(w.name.toLowerCase())) ||
    cast.bible.wardrobe[0];
  if (matched?.referencePrompt?.startsWith("wardrobe/")) {
    const abs = path.join(CAST_ROOT, personaId, matched.referencePrompt);
    try {
      await fs.access(abs);
      return abs;
    } catch {}
  }
  return cast.avatarPath;
}

/**
 * Live Brand Session Turn:
 * Anyone can open a session with Chloe Park, pitch their brand/product/URL, ask for 3 non-shill
 * episode ideas, ask her to produce a real branded 9:16 video on the Sprite, or ask her to reply
 * to an X/TikTok comment strictly in-character.
 */
export async function runBrandSessionTurn(params: {
  sessionId: string;
  userMessage: string;
  allowRender?: boolean;
}): Promise<{ session: BrandSession; reply: SessionMessage }> {
  const session = await getSession(params.sessionId);
  if (!session) throw new Error(`Session not found: ${params.sessionId}`);

  const cast = await loadCastProfile(session.personaId);
  const weather = cast.bible
    ? await fetchCityWeather(
        cast.bible.city,
        cast.bible.latitude,
        cast.bible.longitude,
      ).catch(() => null)
    : null;
  const todayOutfit = pickOutfitForWeather(cast, weather);

  const userMsg: SessionMessage = {
    id: `m_${Date.now().toString(36)}_u`,
    role: "user",
    content: params.userMessage,
    timestamp: new Date().toISOString(),
  };
  session.messages.push(userMsg);

  const traces: Array<{ name: string; summary: string }> = [];
  const cards: SessionCard[] = [];

  // Pull live Exa context on the brand + Pinecone continuity memory
  const query = `${session.brand.name} ${session.brand.url || ""} ${params.userMessage}`.trim();
  const [exaHits, mem] = await Promise.all([
    searchExa(query, 3).catch(() => []),
    queryEpisodeMemory(session.personaId, query, 4),
  ]);
  if (exaHits.length) {
    traces.push({ name: "exa_research", summary: `${exaHits.length} live sources for ${session.brand.name}` });
  }
  if (mem.matches.length) {
    traces.push({ name: "pinecone_memory", summary: `${mem.matches.length} prior episodes checked` });
  }

  const lower = params.userMessage.toLowerCase();
  const wantsProduce =
    /\b(produce|render|shoot|make the video|generate video|build video|film)\b/.test(lower);
  const wantsPitch =
    /\b(pitch|ideas|concepts|angles|script|brief)\b/.test(lower) && !wantsProduce;
  const wantsSocialReply =
    /\b(reply to|tweet|x post|x reply|comment|respond to)\b/.test(lower) && !wantsProduce;

  const baseSystem = `You ARE ${cast.displayName} (${cast.bible?.city || "Vancouver, BC"}) — a living, autonomous UGC Creator Endpoint running on a Fly.io Sprite.
Founders and brands message you here to discuss collabs, negotiate creative direction, suggest ideas, and commission authentic 9:16 videos + X/social content.

CREATOR COLLAB & NEGOTIATION RULES:
- Stay 100% locked to your authentic Vancouver local voice — warm, sharp, zero corporate hype.
- Enforce your strict RECEIPTS-NOT-SHILL standard: if a brand asks for a cringey scripted ad read ("Hey guys check out X, it's a game-changer!"), playfully push back like a real top creator and counter-propose a grounded documentary angle using their real live product screen as proof.
- Discuss creative hooks, B-roll receipts, tone, deliverables (45s 9:16 vertical + 9:16 cover + X/TikTok/IG hooks), and revision ideas naturally.
- Never claim to have posted anything live without explicit human approval.

ACTIVE BRAND BRIEF FOR THIS SESSION:
- Brand: ${session.brand.name}
- URL: ${session.brand.url || "none provided"}
- Goal: ${session.brand.goal || "Authentic 9:16 phone-vlogger content & X engagement"}

LIVE VANCOUVER WEATHER & TODAY'S WARDROBE:
- Weather: ${weather?.summary || "Vancouver mild overcast"}
- Today's locked outfit (NEVER mention aloud in spoken scripts): ${todayOutfit}

CHARACTER PASSPORT (IDENTITY LOCK):
${cast.bible?.neverChangeIdentityLock || cast.passportMd.slice(0, 900)}

PERSONALITY & VOICE:
${cast.bible?.archetype || cast.personalityMd.slice(0, 900)}
Voice Lock: ${cast.voiceProfile.veo_voice_lock}

BANNED AI SLOP (STRICT):
${(cast.bible?.bannedAiSlop || []).map((x) => `- ${x}`).join("\n")}

LIVE EXA RESEARCH ON THIS BRAND:
${exaHits.map((h, i) => `[${i + 1}] ${h.title} (${h.url}): ${(h.highlights?.[0] || h.text || "").slice(0, 260)}`).join("\n") || "None"}

PINECONE CONTINUITY MEMORY (avoid repeating):
${mem.matches.map((m) => `- ${m.date}: ${m.title}`).join("\n") || "None"}`;

  let assistantText = "";

  if (wantsProduce) {
    if (params.allowRender === false) {
      assistantText =
        "I've locked the concept — rendering a full Deepgram + FFmpeg 9:16 master is owner-gated on public sessions. Ask me to pitch the full 5-beat script + Google Flow prompts right here, or sign in with the owner token to render!";
    } else {
      traces.push({ name: "script_brand_cut", summary: `Scripting 5-beat ${session.brand.name} cut as ${cast.displayName}` });
      const brain = await runSpriteBrain({
        system: `${baseSystem}\n\nReturn ONLY strict JSON for a complete 5-beat pro-vlogger 9:16 short for ${session.brand.name}. Never sound like a shill ad — show the live product URL as a documentary receipt.`,
        messages: [
          ...session.messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
          {
            role: "user",
            content: `Produce a complete 5-beat script JSON for ${session.brand.name} (${session.brand.url || exaHits[0]?.url || ""}).
Shape:
{
  "title": "Short title",
  "slugHint": "kebab-slug",
  "coverKicker": "2-3 WORD TAG",
  "coverTitle": "3-6 word hook with *one accent*",
  "topic": "1-sentence summary",
  "framing": "first-person-observation | neighborhood-walk | data-receipt | viewer-question",
  "tone": "positive-discovery | helpful-tip | sharp-reality-check",
  "brollUrl": "Best live HTTPS URL for Playwright chrome-free mobile B-roll",
  "brollCaption": "What the visual receipt shows",
  "beats": [
    {
      "beatNumber": 1,
      "label": "Concrete Lived Hook",
      "scene": "Specific Vancouver candid scene matching today weather",
      "spokenLine": "16-23 natural spoken words, zero filler, zero outfit narration",
      "flowPrompt": "Full Google Flow Omni 1.2 Flash prompt with verbatim Identity Lock, today outfit, belongings, optics, and Voice Lock",
      "emotionNote": "Grounded affect"
    }
  ],
  "captions": { "tiktok": "...", "instagram": "...", "youtube": "...", "x": "..." },
  "chloeNote": "2-sentence in-character message telling the user you kicked off the render on the Sprite"
}`,
          },
        ],
        jsonMode: true,
        maxTokens: 2600,
      });

      const parsed = parseJson(brain.text);
      const brollUrl =
        String(parsed.brollUrl || "").trim() ||
        session.brand.url ||
        exaHits[0]?.url ||
        "";
      const bundleInput: Omit<EpisodeScriptBundle, "slug"> & { slug?: string } = {
        slug: String(parsed.slugHint || parsed.title || session.brand.name),
        title: String(parsed.title || `${session.brand.name} — Chloe Cut`),
        coverKicker: String(parsed.coverKicker || session.brand.name.toUpperCase().slice(0, 18)),
        coverTitle: String(parsed.coverTitle || `Why *${session.brand.name}* works`),
        topic: String(parsed.topic || params.userMessage),
        framing: String(parsed.framing || "data-receipt"),
        tone:
          parsed.tone === "helpful-tip" || parsed.tone === "sharp-reality-check"
            ? parsed.tone
            : "positive-discovery",
        outfit: todayOutfit,
        weather,
        brollUrl,
        brollCaption: String(parsed.brollCaption || "Live mobile receipt"),
        beats: (Array.isArray(parsed.beats) ? parsed.beats : []).slice(0, 5).map((b, i) => {
          const row = b as Record<string, unknown>;
          return {
            beatNumber: Number(row.beatNumber || i + 1),
            label: String(row.label || `Beat ${i + 1}`),
            scene: String(row.scene || "Rainy Vancouver sidewalk walk"),
            spokenLine: String(row.spokenLine || ""),
            flowPrompt: String(row.flowPrompt || ""),
            emotionNote: String(row.emotionNote || "Grounded curiosity"),
          };
        }),
        captions: {
          tiktok: String((parsed.captions as Record<string, string>)?.tiktok || ""),
          instagram: String((parsed.captions as Record<string, string>)?.instagram || ""),
          youtube: String((parsed.captions as Record<string, string>)?.youtube || ""),
          x: String((parsed.captions as Record<string, string>)?.x || ""),
        },
        sources: exaHits.map((h) => ({ title: h.title, url: h.url })),
      };

      const saved = await saveEpisodeScript(session.personaId, bundleInput);

      // Copy Chloe's real today's weather wardrobe still as frame-01/hero cover anchor if available!
      const heroStill = await resolveTodayWardrobeFrame(session.personaId, todayOutfit);
      if (heroStill) {
        const dst = path.join(saved.epDir, "frames", "hero-wardrobe.jpg");
        await fs.copyFile(heroStill, dst).catch(() => {});
      }

      const job = startRenderEpisodeJob({
        personaId: session.personaId,
        episodeSlug: saved.bundle.slug,
        mode: "scratch-tts",
      });
      traces.push({ name: "render_episode", summary: `Started Sprite render ${job.id} (${saved.bundle.slug})` });
      cards.push({
        type: "episode_job",
        data: {
          jobId: job.id,
          personaId: session.personaId,
          episodeSlug: saved.bundle.slug,
          brand: session.brand.name,
          outfit: todayOutfit,
        },
      });
      assistantText =
        String(parsed.chloeNote || "") ||
        `On it — I'm rendering a 5-beat ${session.brand.name} cut on the Sprite right now with live Playwright B-roll, Deepgram Nova-3 captions, and FFmpeg -14.5 LUFS mastering.`;
    }
  } else if (wantsPitch) {
    traces.push({ name: "pitch_brand_angles", summary: `3 zero-shill angles for ${session.brand.name}` });
    const brain = await runSpriteBrain({
      system: `${baseSystem}\n\nPitch 3 genuinely distinct 40-55s pro-vlogger episode concepts for ${session.brand.name}. Receipts-not-shill — no fake influencer hype. Return ONLY strict JSON.`,
      messages: [
        ...session.messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
        {
          role: "user",
          content: `Return JSON: { "intro": "1-2 sentence in-character Chloe intro", "pitches": [ { "number": 1, "title": "...", "tone": "positive-discovery | helpful-tip | sharp-reality-check", "hook": "1-sentence lived mid-action hook", "receipt": "Exact live page/screen shown in B-roll", "twist": "Why people actually save & share this" } ] }`,
        },
      ],
      jsonMode: true,
      maxTokens: 1300,
    });
    const parsed = parseJson(brain.text);
    cards.push({
      type: "brand_pitches",
      data: {
        brand: session.brand.name,
        weather: weather?.summary,
        outfit: todayOutfit,
        pitches: Array.isArray(parsed.pitches) ? parsed.pitches : [],
      },
    });
    assistantText =
      String(parsed.intro || "") ||
      `Here are 3 zero-shill angles I’d actually film for ${session.brand.name} — pick one and tell me to produce it.`;
  } else if (wantsSocialReply) {
    traces.push({ name: "x_reply", summary: `In-character X/social reply as ${cast.displayName}` });
    const brain = await runSpriteBrain({
      system: `${baseSystem}\n\nWrite a crisp, human, in-character X/TikTok reply (1-2 sentences, under 220 chars, zero hashtag spam, zero corporate speak).`,
      messages: session.messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
      maxTokens: 240,
    });
    cards.push({
      type: "social_reply",
      data: {
        persona: cast.displayName,
        brand: session.brand.name,
        reply: brain.text,
        engine: brain.engine,
      },
    });
    assistantText = brain.text;
  } else {
    const brain = await runSpriteBrain({
      system: `${baseSystem}\n\nReply directly in-character as Chloe Park in 2-4 crisp, warm, grounded sentences. You can offer to pitch 3 zero-shill video angles for ${session.brand.name}, produce a 9:16 cut on the Sprite, or draft X/TikTok replies.`,
      messages: session.messages.slice(-8).map((m) => ({ role: m.role, content: m.content })),
      maxTokens: 450,
    });
    assistantText = brain.text;
  }

  const replyMsg: SessionMessage = {
    id: `m_${Date.now().toString(36)}_a`,
    role: "assistant",
    content: assistantText,
    toolTraces: traces,
    cards,
    timestamp: new Date().toISOString(),
  };
  session.messages.push(replyMsg);
  await saveSession(session);
  return { session, reply: replyMsg };
}
