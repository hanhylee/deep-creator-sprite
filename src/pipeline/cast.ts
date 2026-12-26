import fs from "node:fs/promises";
import path from "node:path";

export interface VoiceProfile {
  persona_id: string;
  deepgram_tts_voice: string;
  veo_voice_lock: string;
  target_wpm: number;
  max_words_per_8s_clip: number;
}

export interface CastProfile {
  id: string;
  dir: string;
  displayName: string;
  passportMd: string;
  personalityMd: string;
  voiceProfile: VoiceProfile;
  wardrobeRotation: string[];
  hasAvatar: boolean;
  avatarPath?: string;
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
      const m = line.match(/^\s*[-*]\s+\*?\*?([^:*]+):\*?\*?\s*(.+)$/);
      if (m) {
        items.push(`${m[1].trim()}: ${m[2].trim()}`);
      } else if (/^\s*[-*]\s+(.+)$/.test(line)) {
        items.push(line.replace(/^\s*[-*]\s+/, "").trim());
      }
    }
  }
  return items;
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

  const passportMd = await readTextIfExists(path.join(dir, "passport.md"));
  const personalityMd = await readTextIfExists(path.join(dir, "personality.md"));
  const voiceRaw = await readTextIfExists(
    path.join(dir, "voice", "voice-profile.json"),
  );
  const voiceProfile: VoiceProfile = voiceRaw
    ? (JSON.parse(voiceRaw) as VoiceProfile)
    : {
        persona_id: personaId,
        deepgram_tts_voice: "aura-2-thalia-en",
        veo_voice_lock:
          "Natural conversational North American voice, ~150 wpm, dry close iPhone mic acoustics, zero background music.",
        target_wpm: 152,
        max_words_per_8s_clip: 22,
      };

  const titleMatch = passportMd.match(/^#\s+(.+)$/m);
  const displayName = titleMatch
    ? titleMatch[1].replace(/\s*[-—].*$/, "").trim()
    : personaId;

  const avatarJpg = path.join(dir, "avatar-orig.jpg");
  const avatarPng = path.join(dir, "avatar-orig.png");
  const avatarPath = (await exists(avatarJpg))
    ? avatarJpg
    : (await exists(avatarPng))
      ? avatarPng
      : undefined;

  const logMd = await readTextIfExists(path.join(dir, "episodes", "LOG.md"));
  const recentLogRows = logMd
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith("|") && !l.includes("---") && !l.toLowerCase().includes("| date"))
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

  return {
    id: personaId,
    dir,
    displayName,
    passportMd,
    personalityMd,
    voiceProfile,
    wardrobeRotation: extractWardrobeItems(passportMd),
    hasAvatar: Boolean(avatarPath),
    avatarPath,
    recentLogRows,
    episodes,
  };
}

export function pickNextOutfit(cast: CastProfile): string {
  if (cast.wardrobeRotation.length === 0) {
    return "Everyday casual weather-matched jacket over neutral knit sweater";
  }
  const lastRow = cast.recentLogRows[cast.recentLogRows.length - 1] ?? "";
  for (const outfit of cast.wardrobeRotation) {
    const label = outfit.split(":")[0].trim().toLowerCase();
    if (!lastRow.toLowerCase().includes(label)) {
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
