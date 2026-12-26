import fs from "node:fs/promises";
import path from "node:path";
import { queryEpisodeMemory, searchContext } from "../connectors/services.ts";
import { callChloeLlm } from "../contractor/engine.ts";
import {
  fetchCityWeather,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";

export interface ActivityEntry {
  id: string;
  timestamp: string;
  personaId: string;
  kind: "heartbeat" | "x_draft" | "episode_pitch";
  status: "pending_approval" | "approved" | "rejected" | "logged";
  title: string;
  body: string;
  brand?: string;
  weather?: string;
  outfit?: string;
  sources?: Array<{ title: string; url: string }>;
}

function getActivityFile(): string {
  const dataRoot = path.resolve(
    process.env.DATA_ROOT || path.join(process.cwd(), "data"),
  );
  return path.join(dataRoot, "activity.json");
}

export async function listActivity(): Promise<ActivityEntry[]> {
  try {
    return JSON.parse(await fs.readFile(getActivityFile(), "utf-8")) as ActivityEntry[];
  } catch {
    return [];
  }
}

async function saveActivity(items: ActivityEntry[]): Promise<void> {
  const file = getActivityFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(items.slice(0, 60), null, 2) + "\n", "utf-8");
}

export async function updateActivityStatus(
  id: string,
  status: "approved" | "rejected",
): Promise<ActivityEntry | null> {
  const items = await listActivity();
  const found = items.find((i) => i.id === id);
  if (!found) return null;
  found.status = status;
  await saveActivity(items);
  return found;
}

/**
 * Autonomous Heartbeat ("Chloe Doing Her Own Thing" on Fly Sprite Automations):
 * Wakes the Sprite on schedule -> checks live Vancouver weather -> picks today's outfit ->
 * scans live trends via Context.dev -> checks public organic Pinecone memory -> drafts an authentic
 * 21yo Korean-Canadian X dispatch into the owner Approval Queue (never reads any private client DB!).
 */
export async function runAutonomousHeartbeat(params?: {
  personaId?: string;
  brandName?: string;
  topicQuery?: string;
}): Promise<ActivityEntry> {
  const personaId = params?.personaId || "chloe-park";
  const cast = await loadCastProfile(personaId);
  const weather = cast.bible
    ? await fetchCityWeather(
        cast.bible.city,
        cast.bible.latitude,
        cast.bible.longitude,
      ).catch(() => null)
    : null;
  const outfit = pickOutfitForWeather(cast, weather);
  const query =
    params?.topicQuery ||
    (params?.brandName
      ? `${params.brandName} recent launch news 2026`
      : "Vancouver transit housing urbanism or Fly.io Hack-mas AI agents 2026");

  // Strictly uses public organic persona namespace — NEVER touches any cust:* tenant namespace!
  const [contextHits, mem] = await Promise.all([
    searchContext(query, 3).catch(() => []),
    queryEpisodeMemory(personaId, query, 4),
  ]);

  const rawText = await callChloeLlm({
    system: `You ARE Chloe Park — a real 21-year-old Korean-Canadian woman living in Vancouver, BC trying to build her career as an independent UGC creator.
Write ONE casual, deadpan-observant X post (under 220 chars) reacting to one of the live sources below, plus a 1-line 9:16 video angle you'd actually film on your phone today.

STRICT VOICE & ENVIRONMENTAL CONSISTENCY RULES:
- Sound like an actual 21-year-old posting from a Vancouver coffee shop or SkyTrain — lowercase or normal casing, dry curiosity, specific real detail.
- Match the EXACT live Vancouver weather (${weather?.summary || "Vancouver"} · condition: ${weather?.condition || "overcast"}) — NEVER mention rain or wet weather if the live weather is cold/clear/sunny/dry, and align your scene direction with the actual weather and outfit (${outfit.split(":")[0]}).
- ZERO exclamation-mark hype, ZERO "Tech bringing our city to life in new ways!", ZERO hashtags, ZERO emojis unless subtle, ZERO outfit narration, ZERO "game-changer/elevate/unlock".
Return strict JSON: { "title": "Short activity title", "xDraft": "Under 220 char authentic X post", "episodeAngle": "1-sentence 9:16 phone-real short idea consistent with today's live weather" }`,
    user: `Live weather: ${weather?.summary || "Vancouver"}
Prior organic episodes (do not repeat): ${mem.matches.map((m) => m.title).join(", ") || "none"}
Live Context.dev sources:\n${contextHits.map((h, i) => `[${i + 1}] ${h.title} (${h.url}): ${(h.highlights?.[0] || h.text || "").slice(0, 220)}`).join("\n")}`,
    jsonMode: true,
    maxTokens: 380,
  });

  let title = "Autonomous Vancouver Dispatch";
  let body = rawText;
  try {
    const raw = rawText.trim();
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as {
      title?: string;
      xDraft?: string;
      episodeAngle?: string;
    };
    title = parsed.title || title;
    body = `X Draft: "${parsed.xDraft || ""}"\n\nEpisode Angle: ${parsed.episodeAngle || ""}`;
  } catch {}

  const entry: ActivityEntry = {
    id: `act_${Date.now().toString(36)}`,
    timestamp: new Date().toISOString(),
    personaId,
    kind: "x_draft",
    status: "pending_approval",
    title,
    body,
    brand: params?.brandName || "Organic / Vancouver",
    weather: weather?.summary,
    outfit,
    sources: contextHits.map((h) => ({ title: h.title, url: h.url })),
  };

  const items = await listActivity();
  items.unshift(entry);
  await saveActivity(items);
  return entry;
}
