import fs from "node:fs/promises";
import path from "node:path";
import {
  commitEpisodeLogToGitHub,
  getGitHubUser,
  synthesizeSpeechDeepgram,
  uploadEpisodeToBox,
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
  appendEpisodeLog,
  CAST_ROOT,
  loadCastProfile,
  type LiveWeatherSnapshot,
} from "./cast.ts";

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
  weather?: LiveWeatherSnapshot | null;
  brollUrl?: string;
  brollCaption?: string;
  beats: BeatDraft[];
  captions: {
    tiktok: string;
    instagram: string;
    youtube: string;
    x: string;
  };
  sources?: Array<{ title: string; url: string }>;
}

export type JobState =
  | "idle"
  | "producing_assets"
  | "assembling"
  | "ready"
  | "failed";

export interface ProductionJob {
  id: string;
  personaId: string;
  episodeSlug: string;
  mode: "scratch-tts" | "uploaded-clips";
  state: JobState;
  startedAt: string;
  updatedAt: string;
  logs: string[];
  checkpointId?: string;
  assemble?: AssembleResult;
  error?: string;
}

const activeJobs = new Map<string, ProductionJob>();

export function listJobs(): ProductionJob[] {
  return [...activeJobs.values()].sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt),
  );
}

export function getJob(id: string): ProductionJob | undefined {
  return activeJobs.get(id);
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
      const m = `${res.stdout} ${res.stderr}`.match(/"local_id"\s*:\s*"([^"]+)"/);
      return m ? `${m[1]} (${comment})` : comment;
    }
  } catch {
    // local dev mode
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
  return /^\d{4}-\d{2}-\d{2}-/.test(base) ? base : `${d}-${base || "episode"}`;
}

function renderScriptMarkdown(b: EpisodeScriptBundle): string {
  const beatBlocks = b.beats
    .map(
      (beat) =>
        `### Beat ${beat.beatNumber}: ${beat.label}\n- **Scene:** ${beat.scene}\n- **Emotion:** ${beat.emotionNote}\n- **Spoken:** "${beat.spokenLine}"\n- **Google Flow Prompt:**\n\`\`\`text\n${beat.flowPrompt}\n\`\`\`\n`,
    )
    .join("\n");
  const sources = (b.sources ?? []).map((s) => `- [${s.title}](${s.url})`).join("\n");
  return `# ${b.title}\n\n- **Slug:** \`${b.slug}\`\n- **Weather:** ${b.weather?.summary || "n/a"}\n- **Outfit:** ${b.outfit}\n- **Framing:** ${b.framing}\n- **Tone:** ${b.tone}\n- **B-Roll URL:** ${b.brollUrl || "none"}\n\n## 5-Beat Story\n\n${beatBlocks}\n## Sources\n${sources || "- None"}\n`;
}

/**
 * Deterministic Zero-LLM Episode Script Save:
 * Persists the agent-authored script, Google Flow prompts, and hook-only social captions on Sprite disk.
 */
export async function saveEpisodeScript(
  personaId: string,
  input: Omit<EpisodeScriptBundle, "slug"> & { slug?: string },
): Promise<{ epDir: string; bundle: EpisodeScriptBundle }> {
  await loadCastProfile(personaId);
  const slug = slugify(input.slug || input.title);
  const bundle: EpisodeScriptBundle = { ...input, slug };

  const epDir = path.join(CAST_ROOT, personaId, "episodes", slug);
  await fs.mkdir(path.join(epDir, "clips"), { recursive: true });
  await fs.mkdir(path.join(epDir, "frames"), { recursive: true });
  await fs.mkdir(path.join(epDir, "broll"), { recursive: true });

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

  return { epDir, bundle };
}

/**
 * Deterministic Sprite Render Job (ZERO LLM calls):
 * 1. Creates a 1-second Sprite Checkpoint.
 * 2. If mode === "scratch-tts", synthesizes Deepgram Aura-2 voice tracks + renders Chromium beat frames
 *    + captures live chrome-free Playwright web B-roll from script.brollUrl.
 * 3. Runs Deepgram Nova-3 word-level ASR, Chromium 1080x340 kinetic captions, 1080x1920 editorial cover,
 *    FFmpeg 2-pass -14.5 LUFS mastering, measured audio-check, and qa-beats.png / qa-phone-360.png!
 *    (Then the user's OWN frontier coding agent inspects qa-beats.png & cover-9x16.jpg directly!)
 */
export function startRenderEpisodeJob(params: {
  personaId: string;
  episodeSlug: string;
  mode: "scratch-tts" | "uploaded-clips";
}): ProductionJob {
  const id = `job_${Date.now().toString(36)}`;
  const now = new Date().toISOString();
  const job: ProductionJob = {
    id,
    personaId: params.personaId,
    episodeSlug: params.episodeSlug,
    mode: params.mode,
    state: "idle",
    startedAt: now,
    updatedAt: now,
    logs: [`[${now.slice(11, 19)}] Started ${params.mode} render job ${id}`],
  };
  activeJobs.set(id, job);

  void (async () => {
    try {
      const cast = await loadCastProfile(params.personaId);
      const epDir = path.join(CAST_ROOT, params.personaId, "episodes", params.episodeSlug);
      const clipsDir = path.join(epDir, "clips");
      const framesDir = path.join(epDir, "frames");
      const brollDir = path.join(epDir, "broll");
      await fs.mkdir(clipsDir, { recursive: true });
      await fs.mkdir(framesDir, { recursive: true });
      await fs.mkdir(brollDir, { recursive: true });

      const ckpt = await createSpriteCheckpoint(`pre-render-${params.episodeSlug}`);
      if (ckpt) {
        job.checkpointId = ckpt;
        logJob(job, `Sprite checkpoint created: ${ckpt}`);
      }

      let bundle: EpisodeScriptBundle | null = null;
      try {
        bundle = JSON.parse(
          await fs.readFile(path.join(epDir, "script.json"), "utf-8"),
        ) as EpisodeScriptBundle;
      } catch {
        bundle = null;
      }

      let plan: AssemblePlan;

      if (params.mode === "scratch-tts") {
        if (!bundle || !bundle.beats.length) {
          throw new Error(`Missing script.json with beats in ${epDir}. Call save_episode_script first.`);
        }
        job.state = "producing_assets";
        logJob(job, `Generating ${bundle.beats.length} Deepgram Aura-2 beat clips + Playwright B-roll`);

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
          logJob(job, `Rendered Beat ${i + 1}/${bundle.beats.length}`);
        }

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
            logJob(job, `Captured Playwright B-roll: "${cap.pageTitle}"`);
          } catch (err) {
            logJob(
              job,
              `Skipped web B-roll (${err instanceof Error ? err.message : String(err)})`,
            );
          }
        }

        const heroWardrobePath = path.join(framesDir, "hero-wardrobe.jpg");
        let coverFrameRel = "frames/frame-01.png";
        try {
          await fs.access(heroWardrobePath);
          coverFrameRel = "frames/hero-wardrobe.jpg";
        } catch {}

        plan = {
          clips: clipFiles,
          broll: brollPlans,
          ambient_db: -36.0,
          caption_y: 1220,
          replacements: [],
          cover: {
            frame: coverFrameRel,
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
      } else {
        try {
          plan = JSON.parse(
            await fs.readFile(path.join(epDir, "assemble_plan.json"), "utf-8"),
          ) as AssemblePlan;
        } catch {
          const clips = (await fs.readdir(clipsDir))
            .filter((f) => /\.(mp4|mov|webm)$/i.test(f))
            .sort();
          if (clips.length === 0) {
            throw new Error(`No .mp4 clips found in ${clipsDir}`);
          }
          plan = {
            clips,
            ambient_db: -36.0,
            caption_y: 1220,
            ...(bundle
              ? {
                  cover: {
                    kicker: bundle.coverKicker,
                    title: bundle.coverTitle,
                    out: "cover-9x16.jpg",
                  },
                }
              : {}),
          };
        }
      }

      job.state = "assembling";
      logJob(job, "Running Deepgram Nova-3 ASR, Chromium captions, & FFmpeg -14.5 LUFS master");
      const assemble = await assembleEpisode(epDir, plan, cast.displayName);
      job.assemble = assemble;
      job.state = "ready";
      logJob(
        job,
        `Master ready: ${assemble.durationSec}s · ${assemble.audioCheck.integrated_lufs} LUFS · ${assemble.audioCheck.true_peak_dbtp} dBTP · ${assemble.wordCount} words`,
      );
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      job.state = "failed";
      logJob(job, `FAILED: ${job.error}`);
    }
  })();

  return job;
}

/**
 * Deterministic Sync Step after the user's agent finishes visual QA:
 * Writes REVIEW.md, appends LOG.md, upserts Pinecone memory, commits to GitHub (if repo provided),
 * and uploads finished media bundle to Box (if Box connector is attached).
 */
export async function syncCompletedEpisode(params: {
  personaId: string;
  episodeSlug: string;
  qaVerdict: string;
  qaSummary?: string;
  githubRepo?: string;
}): Promise<{
  logUpdated: boolean;
  pinecone: { syncedToPinecone: boolean; detail: string };
  github: { ok: boolean; htmlUrl?: string; detail: string };
  box: { ok: boolean; uploaded: string[]; detail: string };
}> {
  const epDir = path.join(CAST_ROOT, params.personaId, "episodes", params.episodeSlug);
  const bundle = JSON.parse(
    await fs.readFile(path.join(epDir, "script.json"), "utf-8"),
  ) as EpisodeScriptBundle;

  const reviewMd = `# QA Review — ${params.episodeSlug}\n\n- **Verdict:** ${params.qaVerdict}\n\n## Notes\n${params.qaSummary || "Reviewed visually by coding agent."}\n`;
  await fs.writeFile(path.join(epDir, "REVIEW.md"), reviewMd, "utf-8");

  const today = new Date().toISOString().slice(0, 10);
  const updatedLogMd = await appendEpisodeLog(params.personaId, {
    date: today,
    slug: params.episodeSlug,
    outfit: bundle.outfit.split(":")[0],
    framing: bundle.framing,
    tone: bundle.tone,
    topic: bundle.title,
    verdict: params.qaVerdict,
  });

  const pinecone = await upsertEpisodeMemory({
    id: `${params.personaId}:${params.episodeSlug}`,
    personaId: params.personaId,
    slug: params.episodeSlug,
    date: today,
    title: bundle.title,
    topic: bundle.topic,
    framing: bundle.framing,
    outfit: bundle.outfit,
    tone: bundle.tone,
    summary: bundle.beats.map((b) => b.spokenLine).join(" "),
  });

  const candidateBoxFiles = [
    path.join(epDir, "final.mp4"),
    path.join(epDir, "cover-9x16.jpg"),
    path.join(epDir, "qa", "qa-beats.png"),
    path.join(epDir, "CAPTIONS.md"),
    path.join(epDir, "REVIEW.md"),
  ];
  const existingBoxFiles: string[] = [];
  for (const fp of candidateBoxFiles) {
    try {
      await fs.access(fp);
      existingBoxFiles.push(fp);
    } catch {}
  }
  const box = await uploadEpisodeToBox(params.episodeSlug, existingBoxFiles);

  let github: { ok: boolean; htmlUrl?: string; detail: string } = {
    ok: false,
    detail: "Pass githubRepo (owner/repo) to commit LOG.md via GitHub connector",
  };
  if (params.githubRepo && params.githubRepo.includes("/")) {
    const [owner, repo] = params.githubRepo.split("/");
    github = await commitEpisodeLogToGitHub({
      owner,
      repo,
      filePath: `cast/${params.personaId}/episodes/LOG.md`,
      content: updatedLogMd,
      message: `chore(studio): log episode ${params.episodeSlug}`,
    });
  } else {
    const ghUser = await getGitHubUser();
    if (ghUser) {
      github = {
        ok: true,
        detail: `GitHub connector authenticated as @${ghUser.login}`,
      };
    }
  }

  return { logUpdated: true, pinecone, github, box };
}
