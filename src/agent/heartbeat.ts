import fs from "node:fs/promises";
import path from "node:path";
import { queryEpisodeMemory, searchExa } from "../connectors/services.ts";
import {
  fetchCityWeather,
  loadCastProfile,
  pickOutfitForWeather,
} from "../pipeline/cast.ts";
import { runSpriteBrain } from "./sessions.ts";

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

const DATA_ROOT = path.resolve(
  process.env.DATA_ROOT || path.join(process.cwd(), "data"),
);
const ACTIVITY_FILE = path.join(DATA_ROOT, "activity.json");

export async function listActivity(): Promise<ActivityEntry[]> {
  try {
    return JSON.parse(await fs.readFile(ACTIVITY_FILE, "utf-8")) as ActivityEntry[];
  } catch {
    return [];
  }
}

async function saveActivity(items: ActivityEntry[]): Promise<void> {
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.writeFile(ACTIVITY_FILE, JSON.stringify(items.slice(0, 60), null, 2) + "\n", "utf-8");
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
 * scans live trends via Exa -> checks Pinecone memory -> drafts an in-character X dispatch
 * into the Approval Queue without publishing anything without human Go.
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

  const [exaHits, mem] = await Promise.all([
    searchExa(query, 3).catch(() => []),
    queryEpisodeMemory(personaId, query, 4),
  ]);

  const brain = await runSpriteBrain({
    system: `You ARE ${cast.displayName} (${cast.bible?.city || "Vancouver, BC"}).
Write ONE sharp, natural, non-slop X post (under 240 chars, zero hashtag spam, zero corporate hype, zero outfit narration) reacting to one of the live sources below, plus a 1-line episode angle you'd shoot today.
Return strict JSON: { "title": "Short activity title", "xDraft": "Under 240 char in-character X post", "episodeAngle": "1-sentence 9:16 short idea" }`,
    messages: [
      {
        role: "user",
        content: `Live weather: ${weather?.summary || "Vancouver"}
Prior episodes (do not repeat): ${mem.matches.map((m) => m.title).join(", ") || "none"}
Live Exa sources:\n${exaHits.map((h, i) => `[${i + 1}] ${h.title} (${h.url}): ${(h.highlights?.[0] || h.text || "").slice(0, 220)}`).join("\n")}`,
      },
    ],
    jsonMode: true,
    maxTokens: 400,
  });

  let title = "Autonomous Morning Dispatch";
  let body = brain.text;
  try {
    const raw = brain.text.trim();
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
    sources: exaHits.map((h) => ({ title: h.title, url: h.url })),
  };

  const items = await listActivity();
  items.unshift(entry);
  await saveActivity(items);
  return entry;
}
