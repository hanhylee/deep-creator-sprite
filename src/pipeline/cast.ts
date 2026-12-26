import fs from "node:fs/promises";
import path from "node:path";
import { openRouterChat, searchExa, upsertEpisodeMemory } from "../connectors/services.ts";
import { renderProfileCard } from "../media/captions.ts";
import { runProc } from "../media/assembler.ts";

export interface WardrobeOutfit {
  id: string;
  weatherTag: string; // e.g. "Rainy / Cold", "Sunny / Crisp", "Overcast / Dry", "Mild / In-Car", "Indoor / Cozy"
  conditionKeys: Array<"rain" | "cold" | "sunny" | "overcast" | "mild" | "indoor">;
  name: string;
  garments: string;
  setting: string;
  referencePrompt: string;
}

export interface BelongingItem {
  category: string;
  spec: string;
  referenceNote: string;
}

export interface VoiceProfile {
  persona_id: string;
  display_name?: string;
  engine?: string;
  deepgram_tts_voice: string;
  veo_voice_lock: string;
  target_wpm: number;
  max_words_per_8s_clip: number;
  caption_style?: {
    words_per_chunk: string;
    safe_zone_1080x1920: { x_min: number; x_max: number; y_min: number; y_max: number };
  };
}

export interface StructuredCastBible {
  id: string;
  displayName: string;
  age: number;
  city: string;
  latitude: number;
  longitude: number;
  niche: string;
  archetype: string;
  creativeReference: string;
  cameraOptics: string;
  neverChangeIdentityLock: string;
  wardrobe: WardrobeOutfit[];
  belongings: BelongingItem[];
  locations: string[];
  storyArcs: Array<{ name: string; sharePct: number; description: string }>;
  continuityRules: string[];
  bannedAiSlop: string[];
  voice: VoiceProfile;
  createdAt: string;
}

export interface LiveWeatherSnapshot {
  city: string;
  temperatureC: number;
  precipitationMm: number;
  weatherCode: number;
  condition: "rain" | "cold" | "sunny" | "overcast" | "mild";
  summary: string;
  fetchedAt: string;
}

export interface CastProfile {
  id: string;
  dir: string;
  displayName: string;
  bible: StructuredCastBible | null;
  passportMd: string;
  personalityMd: string;
  voiceProfile: VoiceProfile;
  wardrobeRotation: string[];
  hasAvatar: boolean;
  avatarPath?: string;
  hasProfileCard: boolean;
  profileCardPath?: string;
  recentLogRows: string[];
  episodes: string[];
}

export const CAST_ROOT = path.resolve(
  process.env.CAST_ROOT || path.join(process.cwd(), "cast"),
);

async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return "";
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function extractWardrobeItems(passportMd: string): string[] {
  const lines = passportMd.split(/\r?\n/);
  const items: string[] = [];
  let inWardrobe = false;
  for (const line of lines) {
    if (/^##\s+.*wardrobe/i.test(line)) {
      inWardrobe = true;
      continue;
    }
    if (inWardrobe && /^##\s+/.test(line)) {
      inWardrobe = false;
      continue;
    }
    if (inWardrobe) {
      const m = line.match(/^\s*(?:[-*]|\d+\.)\s+\*?\*?([^:*]+):\*?\*?\s*(.+)$/);
      if (m) {
        items.push(`${m[1].trim()}: ${m[2].trim()}`);
      } else if (/^\s*[-*]\s+(.+)$/.test(line)) {
        items.push(line.replace(/^\s*[-*]\s+/, "").trim());
      }
    }
  }
  return items;
}

export function renderPassportMarkdown(b: StructuredCastBible): string {
  const wardrobeLines = b.wardrobe
    .map(
      (w, idx) =>
        `${idx + 1}. **${w.weatherTag} (\`${w.id}\` — ${w.name}):** \`${w.garments}\` · *Setting:* ${w.setting}`,
    )
    .join("\n");

  const belongingRows = b.belongings
    .map(
      (item) =>
        `| **${item.category.replace(/\|/g, "/")}** | ${item.spec.replace(/\|/g, "/")} | ${item.referenceNote.replace(/\|/g, "/")} |`,
    )
    .join("\n");

  const rules = b.continuityRules.map((r) => `- ${r}`).join("\n");

  return `# Character Passport — ${b.displayName} (\`${b.id}\`)

## Profile Metadata
- **Name:** ${b.displayName} (Age ${b.age})
- **Home City:** ${b.city} (${b.latitude.toFixed(4)}, ${b.longitude.toFixed(4)})
- **Niche:** ${b.niche}
- **Camera Optics Lock:** ${b.cameraOptics}

## Never-Change Identity Lock (paste word-for-word into EVERY image and video prompt)

> ${b.neverChangeIdentityLock}

## Weather-Matched Rotating Wardrobe (**1 outfit per day** — NEVER repeat yesterday's outfit)

${wardrobeLines}

## Personal Belongings & Continuity Inventory (DOCUMENT EVERYTHING OWNED — NEVER DRIFT)

| Category | Locked Specification (Exact Details) | Continuity Reference |
| :--- | :--- | :--- |
${belongingRows}

## Recurring Locations (${b.city})
${b.locations.map((l) => `- ${l}`).join("\n")}

## Never-Change Continuity Rules
${rules}
`;
}

export function renderPersonalityMarkdown(b: StructuredCastBible): string {
  const arcs = b.storyArcs
    .map((a, i) => `${i + 1}. **${a.name} (~${a.sharePct}%):** ${a.description}`)
    .join("\n");
  const banned = b.bannedAiSlop.map((x) => `- ${x}`).join("\n");

  return `# Personality Bible — ${b.displayName} (\`${b.id}\`)

## Core Archetype
- **Who they are:** ${b.archetype}
- **Creative reference:** ${b.creativeReference}

## Tone, Accent & Speaking Cadence
- **Voice Lock:** ${b.voice.veo_voice_lock}
- **Pacing:** ~${b.voice.target_wpm} wpm (max ${b.voice.max_words_per_8s_clip} spoken words per 8s clip).

## Dynamic Pro-Vlogger Story Arcs (40–55s, 5 Beats)
${arcs}

## Banned AI Slop Habits (NEVER USE)
${banned}
`;
}

export async function listPersonas(): Promise<string[]> {
  try {
    const entries = await fs.readdir(CAST_ROOT, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export async function loadCastProfile(personaId: string): Promise<CastProfile> {
  const dir = path.join(CAST_ROOT, personaId);
  if (!(await exists(dir))) {
    throw new Error(`Cast persona "${personaId}" not found in ${CAST_ROOT}`);
  }

  const profileJsonRaw = await readTextIfExists(path.join(dir, "profile.json"));
  const bible = profileJsonRaw
    ? (JSON.parse(profileJsonRaw) as StructuredCastBible)
    : null;

  const passportMd = await readTextIfExists(path.join(dir, "passport.md"));
  const personalityMd = await readTextIfExists(path.join(dir, "personality.md"));
  const voiceRaw = await readTextIfExists(
    path.join(dir, "voice", "voice-profile.json"),
  );
  const voiceProfile: VoiceProfile = voiceRaw
    ? (JSON.parse(voiceRaw) as VoiceProfile)
    : bible?.voice ?? {
        persona_id: personaId,
        deepgram_tts_voice: "aura-2-thalia-en",
        veo_voice_lock:
          "Natural conversational voice, ~150 wpm, dry close iPhone mic acoustics, zero background music.",
        target_wpm: 152,
        max_words_per_8s_clip: 22,
      };

  const titleMatch = passportMd.match(/^#\s+(?:Character Passport\s*[—-]\s*)?(.+)$/m);
  const displayName =
    bible?.displayName ||
    (titleMatch ? titleMatch[1].replace(/\s*\(`[^`]+`\)\s*$/, "").replace(/\s*[—-].*$/, "").trim() : personaId);

  const avatarJpg = path.join(dir, "avatar-orig.jpg");
  const avatarPng = path.join(dir, "avatar-orig.png");
  const avatarPath = (await exists(avatarJpg))
    ? avatarJpg
    : (await exists(avatarPng))
      ? avatarPng
      : undefined;

  const cardPath = path.join(dir, "profile-card.png");
  const hasProfileCard = await exists(cardPath);

  const logMd = await readTextIfExists(path.join(dir, "episodes", "LOG.md"));
  const recentLogRows = logMd
    .split(/\r?\n/)
    .filter(
      (l) =>
        l.trim().startsWith("|") &&
        !l.includes("---") &&
        !l.toLowerCase().includes("| date"),
    )
    .slice(-10);

  let episodes: string[] = [];
  const epRoot = path.join(dir, "episodes");
  if (await exists(epRoot)) {
    const entries = await fs.readdir(epRoot, { withFileTypes: true });
    episodes = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort()
      .reverse();
  }

  const wardrobeRotation = bible
    ? bible.wardrobe.map((w) => `${w.weatherTag} (${w.name}): ${w.garments}`)
    : extractWardrobeItems(passportMd);

  return {
    id: personaId,
    dir,
    displayName,
    bible,
    passportMd,
    personalityMd,
    voiceProfile,
    wardrobeRotation,
    hasAvatar: Boolean(avatarPath),
    avatarPath,
    hasProfileCard,
    profileCardPath: hasProfileCard ? cardPath : undefined,
    recentLogRows,
    episodes,
  };
}

/**
 * Fetch live ground-truth weather for the persona's city via Open-Meteo (free, zero API key).
 */
export async function fetchCityWeather(
  city: string,
  latitude: number,
  longitude: number,
): Promise<LiveWeatherSnapshot> {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,precipitation,weather_code&timezone=auto`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) {
    throw new Error(`Open-Meteo weather HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    current?: {
      temperature_2m?: number;
      precipitation?: number;
      weather_code?: number;
    };
  };
  const temp = Number(data.current?.temperature_2m ?? 12);
  const precip = Number(data.current?.precipitation ?? 0);
  const code = Number(data.current?.weather_code ?? 0);

  let condition: LiveWeatherSnapshot["condition"] = "mild";
  if (precip > 0.1 || (code >= 51 && code <= 82) || code >= 95) {
    condition = "rain";
  } else if (temp < 9) {
    condition = "cold";
  } else if (code === 0 || code === 1) {
    condition = "sunny";
  } else if (code === 2 || code === 3 || code === 45 || code === 48) {
    condition = "overcast";
  }

  const summary = `${city}: ${temp.toFixed(1)}°C, ${condition}${precip > 0 ? ` (${precip}mm precip)` : ""}`;
  return {
    city,
    temperatureC: temp,
    precipitationMm: precip,
    weatherCode: code,
    condition,
    summary,
    fetchedAt: new Date().toISOString(),
  };
}

export function pickOutfitForWeather(
  cast: CastProfile,
  weather?: LiveWeatherSnapshot | null,
): string {
  const lastRow = (cast.recentLogRows[cast.recentLogRows.length - 1] ?? "").toLowerCase();

  if (cast.bible?.wardrobe?.length) {
    const outfits = cast.bible.wardrobe;
    const notYesterday = outfits.filter(
      (o) =>
        !lastRow.includes(o.id.toLowerCase()) &&
        !lastRow.includes(o.name.toLowerCase()),
    );
    const pool = notYesterday.length > 0 ? notYesterday : outfits;
    if (weather) {
      const matched = pool.find((o) =>
        o.conditionKeys.includes(weather.condition),
      );
      if (matched) {
        return `${matched.weatherTag} (${matched.name}): ${matched.garments}`;
      }
      // Enforce cold-weather warmth rule (< 9°C)
      if (weather.temperatureC < 9) {
        const warm = pool.find(
          (o) =>
            o.conditionKeys.includes("cold") || o.conditionKeys.includes("rain"),
        );
        if (warm) return `${warm.weatherTag} (${warm.name}): ${warm.garments}`;
      }
    }
    const chosen = pool[0];
    return `${chosen.weatherTag} (${chosen.name}): ${chosen.garments}`;
  }

  return pickNextOutfit(cast);
}

export function pickNextOutfit(cast: CastProfile): string {
  if (cast.bible?.wardrobe?.length) {
    return pickOutfitForWeather(cast, null);
  }
  if (cast.wardrobeRotation.length === 0) {
    return "Everyday casual weather-matched jacket over neutral knit sweater";
  }
  const lastRow = (cast.recentLogRows[cast.recentLogRows.length - 1] ?? "").toLowerCase();
  for (const outfit of cast.wardrobeRotation) {
    const label = outfit.split(":")[0].trim().toLowerCase();
    const paren = label.match(/\(([^)]+)\)/)?.[1]?.trim();
    if (!lastRow.includes(label) && (!paren || !lastRow.includes(paren))) {
      return outfit;
    }
  }
  return cast.wardrobeRotation[0];
}

export async function appendEpisodeLog(
  personaId: string,
  row: {
    date: string;
    slug: string;
    outfit: string;
    framing: string;
    tone: string;
    topic: string;
    verdict: string;
  },
): Promise<string> {
  const logPath = path.join(CAST_ROOT, personaId, "episodes", "LOG.md");
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  let existing = await readTextIfExists(logPath);
  if (!existing.trim()) {
    existing = `# Episode Production Log (${personaId})\n\n| Date | Slug | Outfit | Framing | Tone | Topic | QA Verdict |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
  }
  const clean = (s: string) => s.replace(/\|/g, "/").replace(/\n/g, " ").trim();
  const line = `| ${clean(row.date)} | ${clean(row.slug)} | ${clean(row.outfit)} | ${clean(row.framing)} | ${clean(row.tone)} | ${clean(row.topic)} | ${clean(row.verdict)} |\n`;
  const updated = existing.endsWith("\n") ? existing + line : `${existing}\n${line}`;
  await fs.writeFile(logPath, updated, "utf-8");
  return updated;
}

function slugifyPersona(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || `creator-${Date.now().toString(36)}`
  );
}

function parseJsonStrict(raw: string): Record<string, unknown> {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const s = candidate.indexOf("{");
  const e = candidate.lastIndexOf("}");
  if (s === -1 || e === -1) throw new Error(`Invalid JSON from LLM: ${raw.slice(0, 180)}`);
  return JSON.parse(candidate.slice(s, e + 1)) as Record<string, unknown>;
}

/**
 * Step 1 of the Agent Process:
 * Build a complete, Chloe-Park-depth Cast Profile (Passport, Weather-Matched Wardrobe,
 * Personal Belongings Continuity Inventory, Personality Bible, Voice Lock, Locations,
 * Banned AI-Slop Rules, and visual Chromium Profile Card) using Exa + OpenRouter + Pinecone + Sprite Checkpoint.
 */
export async function createPersonaProfile(params: {
  brief: string;
  name?: string;
  city?: string;
  niche?: string;
  age?: number;
  voiceGender?: "female" | "male";
}): Promise<{
  profile: CastProfile;
  checkpointId?: string;
  pineconeSync: { syncedToPinecone: boolean; detail: string };
}> {
  const cityHint = params.city?.trim() || "";
  const nicheHint = params.niche?.trim() || "";
  let localContext = "";

  if (cityHint || nicheHint || params.brief) {
    try {
      const q = `${cityHint} ${nicheHint} local neighborhoods cafes transit street culture ${params.brief}`.trim();
      const hits = await searchExa(q, 3);
      localContext = hits
        .map((h) => `- ${h.title} (${h.url}): ${(h.highlights?.join(" ") || h.text || "").slice(0, 260)}`)
        .join("\n");
    } catch {
      localContext = "";
    }
  }

  const defaultVoice =
    params.voiceGender === "male" ? "aura-2-apollo-en" : "aura-2-thalia-en";

  const systemPrompt = `You are a world-class AI creator casting director building an ultra-consistent, anti-AI-slop vertical vlogger Cast Bible (modeled after pro documentary-lifestyle phone vloggers).
Every detail must be concrete, physical, and repeatable across 50+ episodes — zero generic adjectives like "stunning", "cinematic", "photorealistic", or "flawless".
Return ONLY strict JSON matching the requested schema.`;

  const userPrompt = `Create a deep, production-ready Creator Profile from this brief:
Brief: ${params.brief}
${params.name ? `Preferred Name: ${params.name}` : ""}
${cityHint ? `City: ${cityHint}` : ""}
${nicheHint ? `Niche: ${nicheHint}` : ""}
${params.age ? `Age: ${params.age}` : ""}

Real local context from Exa:
${localContext || "Use real, accurate neighborhoods, transit corridors, and local culture for the chosen city."}

Return strict JSON with this exact shape:
{
  "id": "kebab-case-persona-id",
  "displayName": "Full Name",
  "age": 24,
  "city": "City, Region",
  "latitude": 49.2827,
  "longitude": -123.1207,
  "niche": "Concise content niche",
  "archetype": "2-sentence lived-in creator archetype",
  "creativeReference": "1-sentence documentary/vlogger pacing reference",
  "cameraOptics": "Exact phone model, lens, daylight auto-exposure, sensor grain & imperfection cues",
  "neverChangeIdentityLock": "Single verbatim 60-90 word physical appearance lock (age, ethnicity/features, skin texture, hair, jewelry, everyday phone/case) safe to paste word-for-word into every image and video prompt",
  "wardrobe": [
    {
      "id": "kebab-outfit-id",
      "weatherTag": "Sunny / Crisp",
      "conditionKeys": ["sunny", "mild"],
      "name": "Short outfit title",
      "garments": "Exact fabrics, colors, layering, and accessories",
      "setting": "Specific real neighborhood street/spot",
      "referencePrompt": "Full 9:16 anchor still prompt for this outfit"
    }
  ],
  "belongings": [
    {
      "category": "Smartphone (Strict Lock)",
      "spec": "Exact model, color, case material, zero charms/patterns",
      "referenceNote": "Locked across all episodes"
    }
  ],
  "locations": ["6-8 concrete real neighborhoods / micro-locations in the city"],
  "storyArcs": [
    { "name": "Local Discovery & Gems", "sharePct": 45, "description": "..." },
    { "name": "Practical Wins & Math", "sharePct": 25, "description": "..." },
    { "name": "Sharp Reality Checks", "sharePct": 30, "description": "..." }
  ],
  "continuityRules": [
    "6 concrete continuity rules (weather-matching, anti-static-image drape variation, hand/prop budget, lived-in space variation, emotional alignment, anti-my-friend framing cap)"
  ],
  "bannedAiSlop": [
    "6 concrete banned AI habits (no 'Hey guys', no narrating outfits/props aloud, no age self-intros, no catchphrase outros, no corporate buzzwords, no synthetic Canva text-bubble cards)"
  ],
  "voice": {
    "deepgram_tts_voice": "${defaultVoice}",
    "veo_voice_lock": "Exact verbatim voice & acoustic lock paragraph (accent, register, ~150 wpm cadence, emotional alignment, raw iPhone mic acoustics, zero music)",
    "target_wpm": 152,
    "max_words_per_8s_clip": 22
  }
}

Requirements:
- Provide exactly 6 distinct outfits in "wardrobe" covering: sunny, rainy, cold, overcast, mild/in-car, and indoor/cozy.
- Provide at least 8 locked items in "belongings": Smartphone, Vehicle/Commute, Rain Umbrella, Everyday Jewelry, Everyday Bag, Drinkware, Sunglasses, Apartment/Room Backdrop.`;

  const res = await openRouterChat({
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    responseFormatJson: true,
    temperature: 0.7,
    maxTokens: 3200,
  });

  const parsed = parseJsonStrict(res.text);
  const displayName = String(parsed.displayName || params.name || "New Creator").trim();
  const id = slugifyPersona(String(parsed.id || displayName));
  const rawVoice = (parsed.voice as Record<string, unknown>) || {};

  const bible: StructuredCastBible = {
    id,
    displayName,
    age: Number(parsed.age || params.age || 24),
    city: String(parsed.city || cityHint || "Vancouver, BC"),
    latitude: Number(parsed.latitude ?? 49.2827),
    longitude: Number(parsed.longitude ?? -123.1207),
    niche: String(parsed.niche || nicheHint || "Local tech & city life"),
    archetype: String(parsed.archetype || ""),
    creativeReference: String(parsed.creativeReference || ""),
    cameraOptics: String(
      parsed.cameraOptics ||
        "Shot on iPhone 15 Pro handheld/propped vertical 9:16, natural daylight auto-exposure, subtle shadow grain, visible skin texture.",
    ),
    neverChangeIdentityLock: String(parsed.neverChangeIdentityLock || ""),
    wardrobe: Array.isArray(parsed.wardrobe)
      ? (parsed.wardrobe as WardrobeOutfit[])
      : [],
    belongings: Array.isArray(parsed.belongings)
      ? (parsed.belongings as BelongingItem[])
      : [],
    locations: Array.isArray(parsed.locations)
      ? parsed.locations.map(String)
      : [],
    storyArcs: Array.isArray(parsed.storyArcs)
      ? (parsed.storyArcs as Array<{
          name: string;
          sharePct: number;
          description: string;
        }>)
      : [],
    continuityRules: Array.isArray(parsed.continuityRules)
      ? parsed.continuityRules.map(String)
      : [],
    bannedAiSlop: Array.isArray(parsed.bannedAiSlop)
      ? parsed.bannedAiSlop.map(String)
      : [],
    voice: {
      persona_id: id,
      display_name: displayName,
      engine: "flow-omni-1.2-flash",
      deepgram_tts_voice: String(rawVoice.deepgram_tts_voice || defaultVoice),
      veo_voice_lock: String(rawVoice.veo_voice_lock || ""),
      target_wpm: Number(rawVoice.target_wpm || 152),
      max_words_per_8s_clip: Number(rawVoice.max_words_per_8s_clip || 22),
      caption_style: {
        words_per_chunk: "2-3",
        safe_zone_1080x1920: { x_min: 88, x_max: 910, y_min: 260, y_max: 1440 },
      },
    },
    createdAt: new Date().toISOString(),
  };

  const castDir = path.join(CAST_ROOT, id);
  await fs.mkdir(path.join(castDir, "wardrobe"), { recursive: true });
  await fs.mkdir(path.join(castDir, "belongings"), { recursive: true });
  await fs.mkdir(path.join(castDir, "voice"), { recursive: true });
  await fs.mkdir(path.join(castDir, "episodes"), { recursive: true });

  await fs.writeFile(
    path.join(castDir, "profile.json"),
    JSON.stringify(bible, null, 2) + "\n",
    "utf-8",
  );
  await fs.writeFile(
    path.join(castDir, "passport.md"),
    renderPassportMarkdown(bible),
    "utf-8",
  );
  await fs.writeFile(
    path.join(castDir, "personality.md"),
    renderPersonalityMarkdown(bible),
    "utf-8",
  );
  await fs.writeFile(
    path.join(castDir, "voice", "voice-profile.json"),
    JSON.stringify(bible.voice, null, 2) + "\n",
    "utf-8",
  );
  const logPath = path.join(castDir, "episodes", "LOG.md");
  if (!(await exists(logPath))) {
    await fs.writeFile(
      logPath,
      `# Episode Production Log (${id})\n\n| Date | Slug | Outfit | Framing | Tone | Topic | QA Verdict |\n| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`,
      "utf-8",
    );
  }

  // Render visual 1400x920 Cast Profile Card via Chromium on the Sprite
  await renderProfileCard(
    {
      id: bible.id,
      displayName: bible.displayName,
      age: bible.age,
      city: bible.city,
      niche: bible.niche,
      archetype: bible.archetype,
      identityLock: bible.neverChangeIdentityLock,
      voiceLock: bible.voice.veo_voice_lock,
      wardrobe: bible.wardrobe,
      belongings: bible.belongings,
      locations: bible.locations,
      continuityRules: bible.continuityRules,
    },
    path.join(castDir, "profile-card.png"),
  );

  // Sync Cast Bible summary to Pinecone memory
  const pineconeSync = await upsertEpisodeMemory({
    id: `cast-bible:${id}`,
    personaId: "cast-bibles",
    slug: id,
    date: bible.createdAt.slice(0, 10),
    title: `${bible.displayName} (${bible.city})`,
    topic: bible.niche,
    framing: "cast-profile",
    outfit: `${bible.wardrobe.length} weather-matched outfits`,
    tone: "cast-bible",
    summary: `${bible.archetype} Identity: ${bible.neverChangeIdentityLock.slice(0, 260)}`,
  });

  let checkpointId: string | undefined;
  try {
    const ck = await runProc("sprite-env", ["checkpoint", "create"]);
    if (ck.code === 0) {
      const m = ck.stdout.match(/"local_id"\s*:\s*"([^"]+)"/);
      checkpointId = m ? m[1] : "created";
    }
  } catch {
    // local dev mode
  }

  return {
    profile: await loadCastProfile(id),
    checkpointId,
    pineconeSync,
  };
}

export async function regenerateProfileCard(personaId: string): Promise<string> {
  const cast = await loadCastProfile(personaId);
  if (!cast.bible) {
    throw new Error(`Persona ${personaId} has no structured profile.json`);
  }
  const outPath = path.join(cast.dir, "profile-card.png");
  return renderProfileCard(
    {
      id: cast.bible.id,
      displayName: cast.bible.displayName,
      age: cast.bible.age,
      city: cast.bible.city,
      niche: cast.bible.niche,
      archetype: cast.bible.archetype,
      identityLock: cast.bible.neverChangeIdentityLock,
      voiceLock: cast.bible.voice.veo_voice_lock,
      wardrobe: cast.bible.wardrobe,
      belongings: cast.bible.belongings,
      locations: cast.bible.locations,
      continuityRules: cast.bible.continuityRules,
      avatarPath: cast.avatarPath,
    },
    outPath,
  );
}
