import fs from "node:fs/promises";
import path from "node:path";
import {
  commitEpisodeLogToGitHub,
  getGitHubUser,
  openRouterChat,
  queryEpisodeMemory,
  searchExa,
  synthesizeSpeechDeepgram,
  uploadEpisodeToBox,
  upsertEpisodeMemory,
  type EpisodeMemoryRecord,
  type ExaSearchResult,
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
  appendEpisodeLog,
  CAST_ROOT,
  loadCastProfile,
  pickNextOutfit,
} from "./cast.ts";

export type JobState =
  | "idle"
  | "researching"
  | "scripting"
  | "producing_assets"
  | "assembling"
  | "reviewing"
  | "ready"
  | "failed";

export interface BeatDraft {
  beatNumber: number;
  label: string;
  scene: string;
  spokenLine: string;
  flowPrompt: string;
  emotionNote: string;
}

export interface EpisodeScriptBundle {
  slug: string;
  title: string;
  coverKicker: string;
  coverTitle: string;
  topic: string;
  framing: string;
  tone: "positive-discovery" | "helpful-tip" | "sharp-reality-check";
  outfit: string;
  brollUrl?: string;
  brollCaption?: string;
  beats: BeatDraft[];
  captions: {
    tiktok: string;
    instagram: string;
    youtube: string;
    x: string;
  };
  sources: Array<{ title: string; url: string }>;
  memoryHits: EpisodeMemoryRecord[];
}

export interface VisionQaReport {
  verdict: "PASS" | "NEEDS_FIX";
  model: string;
  p0: number;
  p1: number;
  p2: number;
  summary: string;
  findings: string[];
}

export interface ProductionJob {
  id: string;
  personaId: string;
  episodeSlug: string;
  mode: "demo-scratch" | "uploaded-clips" | "pitch-only";
  state: JobState;
  startedAt: string;
  updatedAt: string;
  logs: string[];
  checkpointId?: string;
  script?: EpisodeScriptBundle;
  assemble?: AssembleResult;
  qa?: VisionQaReport;
  integrations?: {
    pinecone?: { syncedToPinecone: boolean; detail: string };
    github?: { ok: boolean; htmlUrl?: string; detail: string };
    box?: { ok: boolean; uploaded: string[]; detail: string };
  };
  error?: string;
}

const ALLOWED_TRANSITIONS: Record<JobState, JobState[]> = {
  idle: ["researching", "producing_assets", "assembling", "failed"],
  researching: ["scripting", "failed"],
  scripting: ["producing_assets", "ready", "failed"],
  producing_assets: ["assembling", "failed"],
  assembling: ["reviewing", "failed"],
  reviewing: ["ready", "failed"],
  ready: ["assembling", "reviewing"],
  failed: ["researching", "assembling"],
};

const activeJobs = new Map<string, ProductionJob>();

export function listJobs(): ProductionJob[] {
  return [...activeJobs.values()].sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt),
  );
}

export function getJob(id: string): ProductionJob | undefined {
  return activeJobs.get(id);
}

function transitionJob(job: ProductionJob, next: JobState, note?: string) {
  const allowed = ALLOWED_TRANSITIONS[job.state] ?? [];
  if (!allowed.includes(next)) {
    throw new Error(`Invalid job state transition: ${job.state} -> ${next}`);
  }
  job.state = next;
  job.updatedAt = new Date().toISOString();
  if (note) job.logs.push(`[${job.updatedAt.slice(11, 19)}] ${note}`);
}

function logJob(job: ProductionJob, note: string) {
  job.updatedAt = new Date().toISOString();
  job.logs.push(`[${job.updatedAt.slice(11, 19)}] ${note}`);
}

export async function createSpriteCheckpoint(
  comment: string,
): Promise<string | undefined> {
  try {
    const res = await runProc("sprite-env", ["checkpoint", "create"]);
    if (res.code === 0) {
      const m = `${res.stdout} ${res.stderr}`.match(/\b(v\d+|[a-z0-9_-]{4,})\b/i);
      return m ? `${m[1]} (${comment})` : comment;
    }
  } catch {
    // Not running on a Sprite (e.g. local dev)
  }
  return undefined;
}

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const d = new Date().toISOString().slice(0, 10);
  return `${d}-${base || "episode"}`;
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`Model did not return JSON: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
}

/**
 * Stage 1 + 2: Live Exa Research + Pinecone Continuity Memory + OpenRouter 5-Beat Scripting.
 */
export async function generateEpisodePitch(params: {
  personaId: string;
  topicHint?: string;
  job?: ProductionJob;
}): Promise<EpisodeScriptBundle> {
  const cast = await loadCastProfile(params.personaId);
  const outfit = pickNextOutfit(cast);
  const today = new Date().toISOString().slice(0, 10);
  const query =
    params.topicHint?.trim() ||
    "interesting recent developer tools AI agent infrastructure or city urbanism trend 2026";

  if (params.job) transitionJob(params.job, "researching", `Querying Exa for "${query}"`);

  let exaResults: ExaSearchResult[] = [];
  try {
    exaResults = await searchExa(query, 4);
    if (params.job) logJob(params.job, `Exa returned ${exaResults.length} live sources`);
  } catch (err) {
    if (params.job) {
      logJob(
        params.job,
        `Exa fallback (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  // Query Pinecone continuity memory to avoid duplicate topics & framing
  const mem = await queryEpisodeMemory(params.personaId, query, 5);
  if (params.job) {
    logJob(
      params.job,
      `Continuity memory (${mem.source}): ${mem.matches.length} prior episodes checked`,
    );
  }

  if (params.job) transitionJob(params.job, "scripting", "Drafting 5-beat vlogger script via OpenRouter");

  const sourcesText = exaResults
    .map(
      (r, idx) =>
        `[${idx + 1}] ${r.title} (${r.url})\n${(r.highlights?.join(" ") || r.text || "").slice(0, 420)}`,
    )
    .join("\n\n");

  const memoryText =
    mem.matches.length > 0
      ? mem.matches
          .map(
            (m) =>
              `- ${m.date} ${m.slug}: ${m.topic} (framing: ${m.framing}, outfit: ${m.outfit})`,
          )
          .join("\n")
      : cast.recentLogRows.join("\n") || "No prior episodes yet.";

  const systemPrompt = `You are the showrunner for a phone-real, anti-AI-slop 9:16 vertical creator.
Follow these strict craft rules:
1. 5-beat vlogger arc (~40-50s total, 95-125 words total across 5 beats of 16-24 words each):
   - Beat 1: Concrete lived mid-action hook (NEVER "Hey guys", "Okay genuinely curious", or "If X, stop — do not Y").
   - Beat 2: Real-world friction & stakes.
   - Beat 3: Documentary visual receipt grounded in a real source URL below.
   - Beat 4: Deeper twist or nuance most people miss.
   - Beat 5: Earned creator landing — cut cleanly on the final beat (no forced catchphrase outro).
2. NEVER narrate the persona's visible outfit, room decor, or props aloud ("in my puffer", "sitting in my car").
3. Positive-first tone by default unless the topic clearly demands a calm reality check.
4. Keep every spoken line crisp, human, and natural to read aloud at ~150 wpm.
5. Social captions must be 1-2 punchy hook lines — NEVER a transcript dump.
6. Return ONLY valid JSON matching the requested schema.`;

  const userPrompt = `Today's date: ${today}
Persona ID: ${cast.id} (${cast.displayName})
Selected today's outfit (rotate daily, do not mention aloud): ${outfit}

CHARACTER PASSPORT:
${cast.passportMd.slice(0, 1800)}

PERSONALITY BIBLE:
${cast.personalityMd.slice(0, 1400)}

VOICE LOCK:
${cast.voiceProfile.veo_voice_lock}

PRIOR EPISODE MEMORY (do NOT repeat these topics or back-to-back framings):
${memoryText}

LIVE EXA RESEARCH SOURCES:
${sourcesText || "No live Exa sources returned; use concrete verified facts about the requested topic."}

TOPIC REQUEST: ${params.topicHint || "Pick the single sharpest, most shareable angle from the research above."}

Return JSON with this exact shape:
{
  "title": "Short episode title",
  "slugHint": "short-kebab-slug",
  "coverKicker": "2-3 WORD TAG",
  "coverTitle": "3-6 word hook with *one accent*",
  "topic": "1-sentence topic summary",
  "framing": "first-person-observation | neighborhood-walk | data-receipt | viewer-question",
  "tone": "positive-discovery | helpful-tip | sharp-reality-check",
  "brollUrl": "Best clean HTTPS URL from sources above for live mobile documentary B-roll (or empty string)",
  "brollCaption": "What the visual receipt proves",
  "beats": [
    {
      "beatNumber": 1,
      "label": "Concrete Hook",
      "scene": "Specific candid micro-location & camera angle",
      "spokenLine": "16-24 spoken words, zero filler",
      "flowPrompt": "Full Google Flow Omni 1.2 Flash prompt embedding verbatim Identity Lock, outfit, scene, physical optics, and Voice Lock",
      "emotionNote": "Exact grounded facial/vocal affect"
    }
  ],
  "captions": {
    "tiktok": "1-2 line scroll-stopping hook + 3 clean hashtags",
    "instagram": "1-2 line scroll-stopping hook + 3 clean hashtags",
    "youtube": "Short punchy Shorts title + 1-line hook",
    "x": "Under 240 chars, zero hashtag spam"
  }
}`;

  const llm = await openRouterChat({
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    responseFormatJson: true,
    temperature: 0.65,
    maxTokens: 2600,
  });

  const parsed = extractJsonObject(llm.text);
  const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
  const beats: BeatDraft[] = rawBeats.slice(0, 6).map((b, idx) => {
    const row = b as Record<string, unknown>;
    return {
      beatNumber: Number(row.beatNumber || idx + 1),
      label: String(row.label || `Beat ${idx + 1}`),
      scene: String(row.scene || "Candid handheld street walk"),
      spokenLine: String(row.spokenLine || ""),
      flowPrompt: String(row.flowPrompt || ""),
      emotionNote: String(row.emotionNote || "Grounded conversational sincerity"),
    };
  });

  if (beats.length === 0) {
    throw new Error("OpenRouter returned zero script beats");
  }

  const slug = slugify(String(parsed.slugHint || parsed.title || "episode"));
  const captionsObj = (parsed.captions as Record<string, string>) || {};
  const toneRaw = String(parsed.tone || "positive-discovery");
  const tone =
    toneRaw === "helpful-tip" || toneRaw === "sharp-reality-check"
      ? toneRaw
      : "positive-discovery";

  const brollUrl =
    String(parsed.brollUrl || "").trim() || exaResults[0]?.url || "";

  const bundle: EpisodeScriptBundle = {
    slug,
    title: String(parsed.title || "Untitled Episode"),
    coverKicker: String(parsed.coverKicker || "DAILY DISPATCH"),
    coverTitle: String(parsed.coverTitle || String(parsed.title || "Watch *This*")),
    topic: String(parsed.topic || query),
    framing: String(parsed.framing || "first-person-observation"),
    tone,
    outfit,
    brollUrl,
    brollCaption: String(parsed.brollCaption || "Live documentary receipt"),
    beats,
    captions: {
      tiktok: captionsObj.tiktok || String(parsed.title || ""),
      instagram: captionsObj.instagram || String(parsed.title || ""),
      youtube: captionsObj.youtube || String(parsed.title || ""),
      x: captionsObj.x || String(parsed.title || ""),
    },
    sources: exaResults.map((r) => ({ title: r.title, url: r.url })),
    memoryHits: mem.matches,
  };

  // Persist SCRIPT.md, FLOW_PROMPTS.md, CAPTIONS.md, and script.json on the Sprite's persistent disk
  const epDir = path.join(CAST_ROOT, params.personaId, "episodes", slug);
  await fs.mkdir(epDir, { recursive: true });
  await fs.writeFile(
    path.join(epDir, "script.json"),
    JSON.stringify(bundle, null, 2) + "\n",
    "utf-8",
  );
  await fs.writeFile(
    path.join(epDir, "SCRIPT.md"),
    renderScriptMarkdown(bundle),
    "utf-8",
  );
  await fs.writeFile(
    path.join(epDir, "CAPTIONS.md"),
    `# Social Captions — ${bundle.title}\n\n## TikTok\n${bundle.captions.tiktok}\n\n## Instagram Reels\n${bundle.captions.instagram}\n\n## YouTube Shorts\n${bundle.captions.youtube}\n\n## X\n${bundle.captions.x}\n`,
    "utf-8",
  );

  return bundle;
}

function renderScriptMarkdown(b: EpisodeScriptBundle): string {
  const beatBlocks = b.beats
    .map(
      (beat) =>
        `### Beat ${beat.beatNumber}: ${beat.label}\n- **Scene:** ${beat.scene}\n- **Emotion:** ${beat.emotionNote}\n- **Spoken:** "${beat.spokenLine}"\n- **Google Flow Prompt:**\n\`\`\`text\n${beat.flowPrompt}\n\`\`\`\n`,
    )
    .join("\n");
  const sources = b.sources.map((s) => `- [${s.title}](${s.url})`).join("\n");
  return `# ${b.title}\n\n- **Slug:** \`${b.slug}\`\n- **Outfit:** ${b.outfit}\n- **Framing:** ${b.framing}\n- **Tone:** ${b.tone}\n- **B-Roll URL:** ${b.brollUrl || "none"}\n\n## 5-Beat Story\n\n${beatBlocks}\n## Sources\n${sources || "- None"}\n`;
}

/**
 * Independent Vision QA Anomaly Review inspecting qa-beats.png + cover-9x16.jpg + audio-check metrics.
 */
export async function runVisionQaReview(
  epDir: string,
  assemble: AssembleResult,
): Promise<VisionQaReport> {
  const beatsBytes = await fs.readFile(assemble.qaSheets.beats);
  const beatsUri = `data:image/png;base64,${beatsBytes.toString("base64")}`;

  const contentParts: Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string } }
  > = [
    {
      type: "text",
      text: `You are an independent read-only video QA reviewer inspecting a 9:16 vertical creator short.
Audit the attached 6-frame contact sheet (qa-beats.png)${assemble.coverPath ? " and editorial cover (cover-9x16.jpg)" : ""} plus these measured audio metrics:
${JSON.stringify(assemble.audioCheck, null, 2)}
Assembly warnings: ${JSON.stringify(assemble.warnings)}
Transcript: "${assemble.transcript}"

Check:
1. Safe-zone caption legibility (no clipping, no unreadable collisions).
2. Audio mastering compliance (-14 to -15.5 LUFS, true peak <= -1.0 dBTP, zero >0.6s dead silences).
3. Editorial cover clarity & framing.
Return strict JSON: { "verdict": "PASS" | "NEEDS_FIX", "p0": 0, "p1": 0, "p2": 0, "summary": "...", "findings": ["..."] }`,
    },
    { type: "image_url", image_url: { url: beatsUri } },
  ];

  if (assemble.coverPath) {
    try {
      const covBytes = await fs.readFile(assemble.coverPath);
      const covUri = `data:image/jpeg;base64,${covBytes.toString("base64")}`;
      contentParts.push({ type: "image_url", image_url: { url: covUri } });
    } catch {
      // cover optional
    }
  }

  const res = await openRouterChat({
    messages: [{ role: "user", content: contentParts }],
    responseFormatJson: true,
    temperature: 0.2,
    maxTokens: 900,
  });

  const parsed = extractJsonObject(res.text);
  const report: VisionQaReport = {
    verdict: parsed.verdict === "NEEDS_FIX" ? "NEEDS_FIX" : "PASS",
    model: res.model,
    p0: Number(parsed.p0 ?? 0),
    p1: Number(parsed.p1 ?? 0),
    p2: Number(parsed.p2 ?? 0),
    summary: String(parsed.summary || "QA review complete."),
    findings: Array.isArray(parsed.findings)
      ? parsed.findings.map(String)
      : [],
  };

  const reviewMd = `# QA Review — ${path.basename(epDir)}\n\n- **Verdict:** ${report.verdict} (P0: ${report.p0} · P1: ${report.p1} · P2: ${report.p2})\n- **Reviewer Model:** ${report.model}\n- **Measured Audio:** ${assemble.audioCheck.integrated_lufs ?? "?"} LUFS · ${assemble.audioCheck.true_peak_dbtp ?? "?"} dBTP · ${assemble.audioCheck.duration_sec ?? "?"}s · silences: ${assemble.audioCheck.silence_windows.length}\n\n## Summary\n${report.summary}\n\n## Findings\n${report.findings.length ? report.findings.map((f) => `- ${f}`).join("\n") : "- None"}\n`;
  await fs.writeFile(path.join(epDir, "REVIEW.md"), reviewMd, "utf-8");
  return report;
}

/**
 * Full Autonomous End-to-End Production Run on the Sprite:
 * Research (Exa) → Continuity Check (Pinecone) → Script (OpenRouter) →
 * Checkpoint (Sprite) → Scratch Voice (Deepgram TTS) + Live Web B-Roll (Playwright) →
 * Assembly + Zero-Drift Captions (Deepgram STT + Chromium + FFmpeg -14.5 LUFS) →
 * Vision QA (OpenRouter) → Memory Sync (Pinecone) + GitHub + Box!
 */
export function startDemoProductionJob(params: {
  personaId: string;
  topicHint?: string;
  githubRepo?: string; // optional "owner/repo"
}): ProductionJob {
  const id = `job_${Date.now().toString(36)}`;
  const now = new Date().toISOString();
  const job: ProductionJob = {
    id,
    personaId: params.personaId,
    episodeSlug: "pending",
    mode: "demo-scratch",
    state: "idle",
    startedAt: now,
    updatedAt: now,
    logs: [`[${now.slice(11, 19)}] Created demo production job ${id}`],
  };
  activeJobs.set(id, job);

  void (async () => {
    try {
      const cast = await loadCastProfile(params.personaId);
      const bundle = await generateEpisodePitch({
        personaId: params.personaId,
        topicHint: params.topicHint,
        job,
      });
      job.episodeSlug = bundle.slug;
      job.script = bundle;

      const epDir = path.join(CAST_ROOT, params.personaId, "episodes", bundle.slug);
      const clipsDir = path.join(epDir, "clips");
      const framesDir = path.join(epDir, "frames");
      const brollDir = path.join(epDir, "broll");
      await fs.mkdir(clipsDir, { recursive: true });
      await fs.mkdir(framesDir, { recursive: true });
      await fs.mkdir(brollDir, { recursive: true });

      transitionJob(
        job,
        "producing_assets",
        "Creating Sprite checkpoint & producing scratch A-roll + live Playwright B-roll",
      );
      const ckpt = await createSpriteCheckpoint(`pre-render-${bundle.slug}`);
      if (ckpt) {
        job.checkpointId = ckpt;
        logJob(job, `Sprite checkpoint created: ${ckpt}`);
      }

      // Generate beat frame + Deepgram Aura-2 voice track per beat
      const clipFiles: string[] = [];
      for (let i = 0; i < bundle.beats.length; i++) {
        const beat = bundle.beats[i];
        const idxStr = String(i + 1).padStart(2, "0");
        const framePng = path.join(framesDir, `frame-${idxStr}.png`);
        const wavPath = path.join(clipsDir, `beat-${idxStr}.wav`);
        const mp4Name = `clip-${idxStr}.mp4`;
        const mp4Path = path.join(clipsDir, mp4Name);

        await renderBeatCardFrame({
          outPngPath: framePng,
          personaName: cast.displayName,
          sceneLabel: beat.scene,
          outfit: bundle.outfit,
          beatNumber: beat.beatNumber,
          totalBeats: bundle.beats.length,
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
        logJob(job, `Rendered Beat ${i + 1}/${bundle.beats.length} (Deepgram TTS + 9:16 video)`);
      }

      // Capture real live chrome-free documentary B-roll via Playwright inside the Sprite
      const brollPlans: AssemblePlan["broll"] = [];
      if (bundle.brollUrl && /^https?:\/\//i.test(bundle.brollUrl)) {
        try {
          const brollPng = path.join(brollDir, "broll-01-receipt.png");
          const cap = await captureWebBroll({
            url: bundle.brollUrl,
            outPngPath: brollPng,
          });
          brollPlans.push({
            file: "broll-01-receipt.png",
            bridge_seam: Math.min(1, Math.max(0, clipFiles.length - 2)),
            pre_seam: 0.8,
            duration: 3.4,
            zoom: "in",
          });
          logJob(job, `Captured chrome-free web B-roll: "${cap.pageTitle}"`);
        } catch (err) {
          logJob(
            job,
            `Skipped web B-roll (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      const plan: AssemblePlan = {
        clips: clipFiles,
        broll: brollPlans,
        ambient_db: -36.0,
        caption_y: 1220,
        replacements: [],
        cover: {
          frame: "frames/frame-01.png",
          kicker: bundle.coverKicker,
          title: bundle.coverTitle,
          out: "cover-9x16.jpg",
        },
      };
      await fs.writeFile(
        path.join(epDir, "assemble_plan.json"),
        JSON.stringify(plan, null, 2) + "\n",
        "utf-8",
      );

      transitionJob(
        job,
        "assembling",
        "Running Deepgram Nova-3 word-level ASR, Chromium kinetic captions, & FFmpeg -14.5 LUFS master",
      );
      const assemble = await assembleEpisode(epDir, plan, cast.displayName);
      job.assemble = assemble;
      logJob(
        job,
        `Master ready: ${assemble.durationSec}s · ${assemble.audioCheck.integrated_lufs} LUFS · ${assemble.wordCount} captioned words`,
      );

      transitionJob(
        job,
        "reviewing",
        "Running independent Vision QA Anomaly Review via OpenRouter",
      );
      const qa = await runVisionQaReview(epDir, assemble);
      job.qa = qa;
      logJob(job, `QA Verdict: ${qa.verdict} (P0:${qa.p0} P1:${qa.p1} P2:${qa.p2})`);

      // Append persistent LOG.md + sync Pinecone, GitHub, Box
      const today = new Date().toISOString().slice(0, 10);
      const updatedLogMd = await appendEpisodeLog(params.personaId, {
        date: today,
        slug: bundle.slug,
        outfit: bundle.outfit.split(":")[0],
        framing: bundle.framing,
        tone: bundle.tone,
        topic: bundle.title,
        verdict: `${qa.verdict} (${assemble.audioCheck.integrated_lufs ?? "?"} LUFS)`,
      });

      const pineconeRes = await upsertEpisodeMemory({
        id: `${params.personaId}:${bundle.slug}`,
        personaId: params.personaId,
        slug: bundle.slug,
        date: today,
        title: bundle.title,
        topic: bundle.topic,
        framing: bundle.framing,
        outfit: bundle.outfit,
        tone: bundle.tone,
        summary: assemble.transcript || bundle.beats.map((b) => b.spokenLine).join(" "),
      });
      logJob(job, `Pinecone memory: ${pineconeRes.detail}`);

      const boxFiles = [
        assemble.finalMp4,
        assemble.qaSheets.beats,
        path.join(epDir, "CAPTIONS.md"),
        path.join(epDir, "REVIEW.md"),
        ...(assemble.coverPath ? [assemble.coverPath] : []),
      ];
      const boxRes = await uploadEpisodeToBox(bundle.slug, boxFiles);

      let githubRes: { ok: boolean; htmlUrl?: string; detail: string } = {
        ok: false,
        detail: "Set githubRepo (owner/repo) to auto-commit LOG.md via GitHub connector",
      };
      if (params.githubRepo && params.githubRepo.includes("/")) {
        const [owner, repo] = params.githubRepo.split("/");
        githubRes = await commitEpisodeLogToGitHub({
          owner,
          repo,
          filePath: `cast/${params.personaId}/episodes/LOG.md`,
          content: updatedLogMd,
          message: `chore(studio): log episode ${bundle.slug}`,
        });
        logJob(job, `GitHub sync: ${githubRes.detail}`);
      } else {
        const ghUser = await getGitHubUser();
        if (ghUser) {
          githubRes = {
            ok: true,
            detail: `GitHub connector authenticated as @${ghUser.login} (pass owner/repo to auto-commit LOG.md)`,
          };
        }
      }

      job.integrations = {
        pinecone: pineconeRes,
        github: githubRes,
        box: boxRes,
      };
      transitionJob(job, "ready", "Episode complete and ready for review");
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      logJob(job, `FAILED: ${job.error}`);
      try {
        transitionJob(job, "failed");
      } catch {
        job.state = "failed";
      }
    }
  })();

  return job;
}

/**
 * Assemble an episode from uploaded Google Flow Ultra (.mp4) clips + assemble_plan.json.
 */
export function startAssembleUploadedJob(params: {
  personaId: string;
  episodeSlug: string;
}): ProductionJob {
  const id = `asm_${Date.now().toString(36)}`;
  const now = new Date().toISOString();
  const job: ProductionJob = {
    id,
    personaId: params.personaId,
    episodeSlug: params.episodeSlug,
    mode: "uploaded-clips",
    state: "idle",
    startedAt: now,
    updatedAt: now,
    logs: [`[${now.slice(11, 19)}] Starting assembly for ${params.episodeSlug}`],
  };
  activeJobs.set(id, job);

  void (async () => {
    try {
      const cast = await loadCastProfile(params.personaId);
      const epDir = path.join(
        CAST_ROOT,
        params.personaId,
        "episodes",
        params.episodeSlug,
      );
      const planPath = path.join(epDir, "assemble_plan.json");
      let plan: AssemblePlan;
      try {
        plan = JSON.parse(await fs.readFile(planPath, "utf-8")) as AssemblePlan;
      } catch {
        const clips = (await fs.readdir(path.join(epDir, "clips")))
          .filter((f) => /\.(mp4|mov|webm)$/i.test(f))
          .sort();
        plan = { clips, ambient_db: -36.0, caption_y: 1220 };
      }

      const ckpt = await createSpriteCheckpoint(`pre-assemble-${params.episodeSlug}`);
      if (ckpt) job.checkpointId = ckpt;

      transitionJob(job, "assembling", `Assembling ${plan.clips.length} clips via Deepgram + FFmpeg`);
      const assemble = await assembleEpisode(epDir, plan, cast.displayName);
      job.assemble = assemble;

      transitionJob(job, "reviewing", "Running Vision QA Anomaly Review");
      const qa = await runVisionQaReview(epDir, assemble);
      job.qa = qa;

      transitionJob(job, "ready", `Master ready: ${assemble.durationSec}s`);
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      logJob(job, `FAILED: ${job.error}`);
      job.state = "failed";
    }
  })();

  return job;
}
