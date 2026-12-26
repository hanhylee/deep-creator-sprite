import fs from "node:fs/promises";
import path from "node:path";
import { upsertEpisodeMemory } from "../connectors/services.ts";
import { renderProfileCard } from "../media/captions.ts";
import { runProc } from "../media/assembler.ts";

export interface WardrobeOutfit {
  id: string;
  weatherTag: string;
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

function getDataRoot(): string {
  return path.resolve(process.env.DATA_ROOT || path.join(process.cwd(), "data"));
}

/**
 * Resolves the active creator persona ID for this Sprite instance:
 * 1. `process.env.CREATOR_PERSONA_ID` (explicit env override)
 * 2. `<DATA_ROOT>/.active-persona` (persisted on Sprite disk across restarts/checkpoints)
 * 3. Fallback: `"sample-creator"` (bundled open-source demo creator)
 */
export async function getActivePersonaId(): Promise<string> {
  const fromEnv = process.env.CREATOR_PERSONA_ID?.trim();
  if (fromEnv && /^[a-z0-9][a-z0-9_-]{1,63}$/i.test(fromEnv)) {
    return fromEnv;
  }
  const activeFile = path.join(getDataRoot(), ".active-persona");
  try {
    const raw = (await fs.readFile(activeFile, "utf-8")).trim();
    if (raw && /^[a-z0-9][a-z0-9_-]{1,63}$/i.test(raw)) {
      return raw;
    }
  } catch {}
  return "sample-creator";
}

export async function setActivePersonaId(personaId: string): Promise<string> {
  const clean = personaId.trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(clean)) {
    throw new Error("Invalid personaId");
  }
  // Verify persona exists on disk
  await loadCastProfile(clean);
  const root = getDataRoot();
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, ".active-persona"), clean + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  return clean;
}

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

/**
 * Deterministic Zero-LLM Cast Profile Persistence:
 * The user's own LLM agent (Claude Code / Codex / Gemini CLI / Antigravity / T3 Code)
 * authors the StructuredCastBible using their existing subscription, then calls
 * `save_cast_profile` over MCP to persist it on the Sprite, render `profile-card.png`
 * in headless Chromium, index it in Pinecone, and snapshot a 1-second Sprite Checkpoint.
 */
export async function saveCastProfile(
  input: Omit<StructuredCastBible, "createdAt"> & { createdAt?: string },
): Promise<{
  profile: CastProfile;
  checkpointId?: string;
  pineconeSync: { syncedToPinecone: boolean; detail: string };
}> {
  const id = slugifyPersona(input.id || input.displayName);
  const bible: StructuredCastBible = {
    ...input,
    id,
    createdAt: input.createdAt || new Date().toISOString(),
    voice: {
      ...input.voice,
      persona_id: id,
      display_name: input.displayName,
      engine: input.voice.engine || "flow-omni-1.2-flash",
      caption_style: input.voice.caption_style || {
        words_per_chunk: "2-3",
        safe_zone_1080x1920: { x_min: 88, x_max: 910, y_min: 260, y_max: 1440 },
      },
    },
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

  const avatarJpg = path.join(castDir, "avatar-orig.jpg");
  const avatarPng = path.join(castDir, "avatar-orig.png");
  const avatarPath = (await exists(avatarJpg))
    ? avatarJpg
    : (await exists(avatarPng))
      ? avatarPng
      : undefined;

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
      avatarPath,
    },
    path.join(castDir, "profile-card.png"),
  );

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
    // local mode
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
