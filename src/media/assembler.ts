import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  transcribeWithDeepgram,
  type WordTimestamp,
} from "../connectors/services.ts";
import {
  renderCaptionFrames,
  renderEditorialCover,
  renderPreviewWatermarkPng,
  type CaptionEvent,
} from "./captions.ts";

export interface ClipSpec {
  file: string;
  trim_in?: number;
  trim_out?: number;
  pre_pad?: number;
  post_pad?: number;
}

export interface BrollSpec {
  file: string;
  duration: number;
  bridge_seam?: number;
  pre_seam?: number;
  clip_index?: number;
  start_in_clip?: number;
  start_sec?: number;
  zoom?: "in" | "out";
  trim_start?: number;
}

export interface CoverSpec {
  frame?: string;
  title: string;
  kicker?: string;
  out?: string;
  position?: string;
}

export interface AssemblePlan {
  clips: Array<string | ClipSpec>;
  broll?: BrollSpec[];
  crossfade_sec?: number;
  ambient_db?: number | null;
  caption_y?: number;
  replacements?: Array<{ from: string; to: string }>;
  cover?: CoverSpec;
}

export interface AudioCheckReport {
  media: string;
  has_audio: boolean;
  measured_not_heard: boolean;
  codec?: string;
  sample_rate?: number;
  channels?: number;
  duration_sec?: number;
  integrated_lufs?: number | null;
  true_peak_dbtp?: number | null;
  lra?: number | null;
  silence_windows: Array<[number, number]>;
}

export interface AssembleResult {
  finalMp4: string;
  videoPath: string;
  previewPath: string;
  coverPath?: string;
  durationSec: number;
  clipCount: number;
  wordCount: number;
  transcript: string;
  warnings: string[];
  audioCheck: AudioCheckReport;
  qaSheets: { beats: string; phone_360: string };
}

export function runProc(
  cmd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function execOrThrow(cmd: string, args: string[]): Promise<string> {
  const res = await runProc(cmd, args);
  if (res.code !== 0) {
    throw new Error(
      `${cmd} failed (exit ${res.code}): ${res.stderr.slice(-800) || res.stdout.slice(-400)}`,
    );
  }
  return res.stdout;
}

export async function probeDuration(
  filePath: string,
  stream?: string,
): Promise<number> {
  const args = ["-v", "error"];
  if (stream) args.push("-select_streams", stream, "-show_entries", "stream=duration");
  else args.push("-show_entries", "format=duration");
  args.push("-of", "default=noprint_wrappers=1:nokey=1", filePath);
  const out = (await execOrThrow("ffprobe", args)).trim();
  if (!out || out === "N/A") {
    if (stream) return probeDuration(filePath);
    return 0;
  }
  return Number.parseFloat(out);
}

export function applyReplacements(
  items: Array<{ text: string; start: number; end: number }>,
  replacements: Array<{ from: string; to: string }> = [],
) {
  let current = items;
  for (const rep of replacements) {
    const srcTokens = rep.from.toLowerCase().split(/\s+/).filter(Boolean);
    const dstTokens = rep.to.split(/\s+/).filter(Boolean);
    const n = srcTokens.length;
    if (n === 0 || dstTokens.length === 0) continue;
    const out: Array<{ text: string; start: number; end: number }> = [];
    let i = 0;
    while (i < current.length) {
      const win = current.slice(i, i + n);
      if (
        win.length === n &&
        win.every(
          (w, idx) =>
            w.text.toLowerCase().replace(/[.,!?;:]+$/, "") === srcTokens[idx],
        )
      ) {
        const lastTxt = win[n - 1].text;
        const m = lastTxt.match(/[.,!?;:]$/);
        const trailingPunct =
          m && !dstTokens[dstTokens.length - 1].endsWith(m[0]) ? m[0] : "";
        const spanStart = win[0].start;
        const spanEnd = win[n - 1].end;
        const step = Math.max(0.04, (spanEnd - spanStart) / dstTokens.length);
        for (let k = 0; k < dstTokens.length; k++) {
          out.push({
            text: dstTokens[k] + (k === dstTokens.length - 1 ? trailingPunct : ""),
            start: spanStart + k * step,
            end:
              k < dstTokens.length - 1 ? spanStart + (k + 1) * step : spanEnd,
          });
        }
        i += n;
      } else {
        out.push(current[i]);
        i += 1;
      }
    }
    current = out;
  }
  return current;
}

export function buildCaptionChunks(
  words: WordTimestamp[],
  replacements: Array<{ from: string; to: string }> = [],
): Array<Array<{ text: string; start: number; end: number }>> {
  const base = words
    .filter((w) => w.text.trim().length > 0)
    .map((w) => ({
      text: w.text.trim(),
      start: w.startMs / 1000,
      end: w.endMs / 1000,
    }));
  const items = applyReplacements(base, replacements);

  const chunks: Array<Array<{ text: string; start: number; end: number }>> = [];
  let cur: Array<{ text: string; start: number; end: number }> = [];
  for (const tok of items) {
    if (cur.length > 0) {
      const prev = cur[cur.length - 1];
      const gap = tok.start - prev.end;
      const prevEndsSent = /[.!?,;—]$/.test(prev.text);
      const charLen =
        cur.reduce((acc, x) => acc + x.text.length + 1, 0) + tok.text.length;
      if (cur.length >= 3 || charLen > 22 || gap > 0.32 || prevEndsSent) {
        chunks.push(cur);
        cur = [];
      }
    }
    cur.push(tok);
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

async function buildCaptionTimeline(
  words: WordTimestamp[],
  totalDur: number,
  workDir: string,
  replacements: Array<{ from: string; to: string }> = [],
): Promise<string> {
  const chunks = buildCaptionChunks(words, replacements);
  const rawEvents: Array<{
    start: number;
    end: number;
    words: string[];
    active: number;
  }> = [];

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const cEnd = chunk[chunk.length - 1].end;
    const nextStart =
      ci + 1 < chunks.length
        ? chunks[ci + 1][0].start
        : Math.min(totalDur, cEnd + 0.25);
    for (let wi = 0; wi < chunk.length; wi++) {
      const w = chunk[wi];
      const evStart = Math.max(0, w.start);
      let evEnd =
        wi + 1 < chunk.length
          ? chunk[wi + 1].start
          : Math.min(cEnd + 0.14, nextStart);
      if (evEnd <= evStart) evEnd = evStart + 0.08;
      rawEvents.push({
        start: evStart,
        end: Math.min(totalDur, evEnd),
        words: chunk.map((t) => t.text),
        active: wi,
      });
    }
  }

  const timeline: CaptionEvent[] = [];
  let cursor = 0;
  for (const ev of rawEvents) {
    if (ev.start > cursor + 0.02) {
      timeline.push({ dur: ev.start - cursor, words: [], active: -1 });
      cursor = ev.start;
    }
    const dur = Math.max(0.04, ev.end - cursor);
    timeline.push({ dur, words: ev.words, active: ev.active });
    cursor += dur;
  }
  if (cursor < totalDur) {
    timeline.push({
      dur: Math.max(0.04, totalDur - cursor),
      words: [],
      active: -1,
    });
  }
  if (timeline.length === 0) {
    timeline.push({ dur: Math.max(0.1, totalDur), words: [], active: -1 });
  }

  const capDir = path.join(workDir, "cap_pngs");
  await renderCaptionFrames(timeline, capDir);

  const lines: string[] = [];
  for (let i = 0; i < timeline.length; i++) {
    const png = path.join(capDir, `cap_${String(i).padStart(4, "0")}.png`);
    lines.push(`file '${png}'`);
    lines.push(`duration ${timeline[i].dur.toFixed(4)}`);
  }
  const lastPng = path.join(
    capDir,
    `cap_${String(timeline.length - 1).padStart(4, "0")}.png`,
  );
  lines.push(`file '${lastPng}'`);

  const concatPath = path.join(workDir, "cap_concat.txt");
  await fs.writeFile(concatPath, `${lines.join("\n")}\n`, "utf-8");
  return concatPath;
}

async function renderBrollClip(
  mediaPath: string,
  dur: number,
  outMp4: string,
  zoomDir: "in" | "out" = "in",
  trimStart = 0,
): Promise<void> {
  const ext = path.extname(mediaPath).toLowerCase();
  if ([".webm", ".mp4", ".mov"].includes(ext)) {
    const vf =
      "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,fps=30,format=yuv420p";
    await execOrThrow("ffmpeg", [
      "-y",
      "-ss",
      trimStart.toFixed(3),
      "-i",
      mediaPath,
      "-t",
      dur.toFixed(3),
      "-vf",
      vf,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "16",
      "-pix_fmt",
      "yuv420p",
      "-color_range",
      "tv",
      "-an",
      outMp4,
    ]);
    return;
  }

  const frames = Math.max(1, Math.round(dur * 30));
  const zExpr =
    zoomDir === "in"
      ? `1.0+0.04*on/${frames}`
      : `1.04-0.04*on/${frames}`;
  const vf = `scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,zoompan=z='${zExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=30,format=yuv420p`;
  await execOrThrow("ffmpeg", [
    "-y",
    "-loop",
    "1",
    "-i",
    mediaPath,
    "-t",
    dur.toFixed(3),
    "-vf",
    vf,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
    "-color_range",
    "tv",
    "-an",
    outMp4,
  ]);
}

/**
 * Mux a still PNG frame + WAV voiceover into a clean 1080x1920 30fps A-roll clip
 * with subtle camera drift (for Demo/Scratch episodes without external Veo clips).
 */
export async function buildScratchClipFromAudio(
  framePngPath: string,
  audioWavPath: string,
  outMp4Path: string,
): Promise<string> {
  const dur = await probeDuration(audioWavPath);
  const frames = Math.max(15, Math.round((dur + 0.12) * 30));
  const vf = `scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,zoompan=z='1.0+0.025*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=30,format=yuv420p`;
  await fs.mkdir(path.dirname(outMp4Path), { recursive: true });
  // Gently tighten internal pauses >0.42s so TTS never leaves >0.6s dead silences
  await execOrThrow("ffmpeg", [
    "-y",
    "-loop",
    "1",
    "-i",
    framePngPath,
    "-i",
    audioWavPath,
    "-vf",
    vf,
    "-af",
    "silenceremove=stop_periods=-1:stop_duration=0.28:stop_threshold=-38dB:detection=peak",
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-color_range",
    "tv",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
    outMp4Path,
  ]);
  return outMp4Path;
}

export async function runAudioCheck(mediaPath: string): Promise<AudioCheckReport> {
  const probeRaw = await execOrThrow("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    mediaPath,
  ]);
  const info = JSON.parse(probeRaw) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      sample_rate?: string;
      channels?: number;
    }>;
  };
  const audioStream = (info.streams ?? []).find(
    (s) => s.codec_type === "audio",
  );
  if (!audioStream) {
    return {
      media: mediaPath,
      has_audio: false,
      measured_not_heard: true,
      silence_windows: [],
    };
  }

  const loudProc = await runProc("ffmpeg", [
    "-v",
    "info",
    "-i",
    mediaPath,
    "-af",
    "loudnorm=I=-14.5:TP=-1.0:LRA=11:print_format=json",
    "-f",
    "null",
    "-",
  ]);
  const loudMatch = loudProc.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/s);
  const loudData = loudMatch
    ? (JSON.parse(loudMatch[0]) as Record<string, string>)
    : {};

  const silProc = await runProc("ffmpeg", [
    "-v",
    "info",
    "-i",
    mediaPath,
    "-af",
    "silencedetect=noise=-45dB:d=0.6",
    "-f",
    "null",
    "-",
  ]);
  const silences: Array<[number, number]> = [];
  const silRegex =
    /silence_start:\s*([0-9.]+)[\s\S]*?silence_end:\s*([0-9.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = silRegex.exec(silProc.stderr)) !== null) {
    silences.push([Number.parseFloat(m[1]), Number.parseFloat(m[2])]);
  }

  return {
    media: mediaPath,
    has_audio: true,
    measured_not_heard: true,
    codec: audioStream.codec_name,
    sample_rate: Number.parseInt(audioStream.sample_rate || "0", 10),
    channels: audioStream.channels ?? 0,
    duration_sec: Number(
      Number.parseFloat(info.format?.duration || "0").toFixed(3),
    ),
    integrated_lufs: loudData.input_i ? Number.parseFloat(loudData.input_i) : null,
    true_peak_dbtp: loudData.input_tp ? Number.parseFloat(loudData.input_tp) : null,
    lra: loudData.input_lra ? Number.parseFloat(loudData.input_lra) : null,
    silence_windows: silences,
  };
}

export async function renderQaSheets(
  videoPath: string,
  outDir: string,
  extraTimestampsSec: number[] = [],
): Promise<{ beats: string; phone_360: string }> {
  await fs.mkdir(outDir, { recursive: true });
  const duration = await probeDuration(videoPath);
  // Build 6 sorted timestamps that always include B-roll midpoints when present
  const baseFracs = [0.06, 0.22, 0.4, 0.58, 0.76, 0.92];
  const sampled = baseFracs.map((f) =>
    Math.min(Math.max(0.1, duration * f), Math.max(0.1, duration - 0.08)),
  );
  const validExtras = extraTimestampsSec
    .filter((t) => t > 0.2 && t < duration - 0.2)
    .slice(0, 2);
  if (validExtras.length >= 1) sampled[2] = validExtras[0];
  if (validExtras.length >= 2) sampled[3] = validExtras[1];
  sampled.sort((a, b) => a - b);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qa_sheets_"));

  try {
    for (let i = 0; i < sampled.length; i++) {
      const ts = Math.min(
        Math.max(0, sampled[i]),
        Math.max(0, duration - 0.04),
      );
      const beatPng = path.join(
        tmpDir,
        `beat_${String(i).padStart(4, "0")}.png`,
      );
      const phonePng = path.join(
        tmpDir,
        `phone_${String(i).padStart(4, "0")}.png`,
      );
      await execOrThrow("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-ss",
        ts.toFixed(3),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        "scale=640:-2:flags=lanczos",
        beatPng,
      ]);
      await execOrThrow("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-ss",
        ts.toFixed(3),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        "scale=360:-2:flags=lanczos",
        phonePng,
      ]);
    }

    const beatsSheet = path.join(outDir, "qa-beats.png");
    const phoneSheet = path.join(outDir, "qa-phone-360.png");

    await execOrThrow("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      path.join(tmpDir, "beat_%04d.png"),
      "-vf",
      "tile=3x2:padding=8:margin=8:color=0x161922",
      "-frames:v",
      "1",
      beatsSheet,
    ]);
    await execOrThrow("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      path.join(tmpDir, "phone_%04d.png"),
      "-vf",
      "tile=3x2:padding=8:margin=8:color=0x161922",
      "-frames:v",
      "1",
      phoneSheet,
    ]);

    return { beats: beatsSheet, phone_360: phoneSheet };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Full Linux-native UGC Episode Assembler:
 * 1. Extracts per-clip audio and transcribes via Deepgram Nova-3 Connector for tight speech trims.
 * 2. Concatenates N clips with 80ms triangular audio crossfades & sample-exact A/V sync.
 * 3. Re-transcribes stitched audio via Deepgram Nova-3 for zero-drift 2-3 word kinetic captions.
 * 4. Composites full-bleed 9:16 B-roll J/L-cuts + Chromium kinetic safe-zone captions.
 * 5. Adds subtle -36 dB ambient room-tone bed + 2-pass broadcast loudnorm (-14.5 LUFS, <= -1.0 dBTP).
 * 6. Renders 9:16 editorial cover + QA contact sheets + measured audio-check report.
 */
export async function assembleEpisode(
  epDir: string,
  plan: AssemblePlan,
  personaName?: string,
  watermarkHandle?: string,
): Promise<AssembleResult> {
  const clipsDir = path.join(epDir, "clips");
  const brollDir = path.join(epDir, "broll");
  const qaDir = path.join(epDir, "qa");
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "sprite_ugc_"));
  const warnings: string[] = [];

  try {
    if (!plan.clips || plan.clips.length === 0) {
      throw new Error("assemble_plan.json must contain at least 1 clip");
    }

    const trimmedClips: string[] = [];
    const clipDurations: number[] = [];

    for (let idx = 0; idx < plan.clips.length; idx++) {
      const cspec = plan.clips[idx];
      const cname = typeof cspec === "string" ? cspec : cspec.file;
      const trimIn = typeof cspec === "string" ? undefined : cspec.trim_in;
      const trimOut = typeof cspec === "string" ? undefined : cspec.trim_out;
      const prePad = typeof cspec === "string" ? 0.05 : (cspec.pre_pad ?? 0.05);
      const postPad = typeof cspec === "string" ? 0.05 : (cspec.post_pad ?? 0.05);

      const src = path.join(clipsDir, cname);
      const dur = await probeDuration(src);
      const clipWav = path.join(work, `clip_${idx + 1}.wav`);
      await execOrThrow("ffmpeg", [
        "-y",
        "-i",
        src,
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "16000",
        "-ac",
        "1",
        clipWav,
      ]);

      const { words } = await transcribeWithDeepgram(clipWav, "audio/wav");

      for (let wi = 1; wi < words.length; wi++) {
        const gap = (words[wi].startMs - words[wi - 1].endMs) / 1000;
        if (gap > 0.75) {
          warnings.push(
            `Pause >0.75s in ${cname}: ${gap.toFixed(2)}s between '${words[wi - 1].text}' and '${words[wi].text}'`,
          );
        }
      }

      let t0 = 0;
      let t1 = dur;
      if (trimIn !== undefined && trimOut !== undefined) {
        t0 = trimIn;
        t1 = Math.min(dur, trimOut);
      } else if (words.length > 0) {
        t0 =
          trimIn !== undefined
            ? trimIn
            : Math.max(0, words[0].startMs / 1000 - prePad);
        t1 =
          trimOut !== undefined
            ? Math.min(dur, trimOut)
            : Math.min(dur, words[words.length - 1].endMs / 1000 + postPad);
      }
      if (t1 - t0 < 0.25) {
        t0 = 0;
        t1 = dur;
      }

      const outSeg = path.join(work, `aroll_${String(idx + 1).padStart(2, "0")}.mp4`);
      await execOrThrow("ffmpeg", [
        "-y",
        "-ss",
        t0.toFixed(3),
        "-to",
        t1.toFixed(3),
        "-i",
        src,
        "-vf",
        "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,unsharp=3:3:0.35:3:3:0.0,fps=30,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "16",
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "tv",
        "-c:a",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        outSeg,
      ]);

      trimmedClips.push(outSeg);
      const vDur = await probeDuration(outSeg, "v:0");
      const aDur = await probeDuration(outSeg, "a:0");
      clipDurations.push(Math.min(vDur, aDur));
    }

    const n = trimmedClips.length;
    const cf = plan.crossfade_sec ?? 0.08;
    let arollFull = path.join(work, "aroll_full.mp4");
    const seams: number[] = [];
    const offsets: number[] = [0];

    if (n === 1) {
      arollFull = trimmedClips[0];
    } else {
      const inputs: string[] = [];
      for (const p of trimmedClips) inputs.push("-i", p);

      const fcV: string[] = [];
      const fcAPrep: string[] = [];
      const vLabels: string[] = [];
      for (let i = 0; i < n; i++) {
        const dI = clipDurations[i];
        fcAPrep.push(`[${i}:a]atrim=0:${dI.toFixed(4)},asetpts=PTS-STARTPTS[ap${i}]`);
        const vEnd = i < n - 1 ? Math.max(0.1, dI - cf) : dI;
        fcV.push(`[${i}:v]trim=0:${vEnd.toFixed(4)},setpts=PTS-STARTPTS[v${i}]`);
        vLabels.push(`[v${i}]`);
      }
      fcV.push(`${vLabels.join("")}concat=n=${n}:v=1:a=0[vcat]`);

      const fcA: string[] = [];
      let prevA = "[ap0]";
      for (let i = 1; i < n; i++) {
        const outA = i === n - 1 ? "[acat]" : `[a0_${i}]`;
        fcA.push(`${prevA}[ap${i}]acrossfade=d=${cf.toFixed(3)}:c1=tri:c2=tri${outA}`);
        prevA = outA;
      }

      await execOrThrow("ffmpeg", [
        "-y",
        ...inputs,
        "-filter_complex",
        [...fcV, ...fcAPrep, ...fcA].join(";"),
        "-map",
        "[vcat]",
        "-map",
        "[acat]",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "16",
        "-pix_fmt",
        "yuv420p",
        "-r",
        "30",
        "-c:a",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        arollFull,
      ]);

      let acc = 0;
      for (let i = 0; i < n - 1; i++) {
        acc += clipDurations[i] - cf;
        seams.push(acc);
        offsets.push(acc);
      }
    }

    const totalDur = await probeDuration(arollFull);

    // Re-transcribe stitched voice via Deepgram Nova-3 for zero-drift kinetic captions
    const stitchedWav = path.join(work, "stitched_voice.wav");
    await execOrThrow("ffmpeg", [
      "-y",
      "-i",
      arollFull,
      "-vn",
      "-acodec",
      "pcm_s16le",
      "-ar",
      "16000",
      "-ac",
      "1",
      stitchedWav,
    ]);
    const stitchedAsr = await transcribeWithDeepgram(stitchedWav, "audio/wav");
    const capConcat = await buildCaptionTimeline(
      stitchedAsr.words,
      totalDur,
      work,
      plan.replacements ?? [],
    );

    // Render B-roll overlays
    const overlays: Array<{ mp4: string; start: number; end: number }> = [];
    for (const item of plan.broll ?? []) {
      let ovStart = 0;
      let ovDur = item.duration;
      if (item.start_sec !== undefined) {
        ovStart = Math.max(0, item.start_sec);
        ovDur = Math.min(item.duration, totalDur - ovStart - 0.1);
      } else if (item.bridge_seam !== undefined && seams[item.bridge_seam] !== undefined) {
        ovStart = Math.max(0.5, seams[item.bridge_seam] - (item.pre_seam ?? 0.9));
        ovDur = Math.min(item.duration, totalDur - ovStart - 0.6);
      } else if (item.clip_index !== undefined && offsets[item.clip_index] !== undefined) {
        const ci = item.clip_index;
        ovStart =
          offsets[ci] +
          Math.min(item.start_in_clip ?? 0, Math.max(0, clipDurations[ci] - 1));
        ovDur = Math.min(item.duration, totalDur - ovStart - 0.4);
      }
      if (ovDur < 0.6) continue;
      const mediaSrc = path.join(brollDir, item.file);
      try {
        await fs.access(mediaSrc);
      } catch {
        warnings.push(`Skipped missing B-roll file: ${item.file}`);
        continue;
      }
      const bMp4 = path.join(
        work,
        `broll_${String(overlays.length + 1).padStart(2, "0")}.mp4`,
      );
      await renderBrollClip(
        mediaSrc,
        ovDur,
        bMp4,
        item.zoom ?? "in",
        item.trim_start ?? 0,
      );
      overlays.push({ mp4: bMp4, start: ovStart, end: ovStart + ovDur });
    }

    // Audit minimum A-roll hold (>= 2.0s)
    const sortedOv = [...overlays].sort((a, b) => a.start - b.start);
    let holdCursor = 0;
    for (const ov of sortedOv) {
      if (ov.start > holdCursor && ov.start - holdCursor < 2.0) {
        warnings.push(
          `Short A-roll hold (${(ov.start - holdCursor).toFixed(2)}s) at ${holdCursor.toFixed(2)}s..${ov.start.toFixed(2)}s`,
        );
      }
      holdCursor = Math.max(holdCursor, ov.end);
    }

    // Composite overlays + kinetic captions
    const compInputs: string[] = ["-i", arollFull];
    const fcParts: string[] = [];
    let prevV = "[0:v]";
    for (let i = 0; i < overlays.length; i++) {
      const idx = i + 1;
      const ov = overlays[i];
      compInputs.push("-i", ov.mp4);
      fcParts.push(`[${idx}:v]setpts=PTS-STARTPTS+${ov.start.toFixed(3)}/TB[ov${idx}]`);
      fcParts.push(
        `${prevV}[ov${idx}]overlay=0:0:enable='between(t,${ov.start.toFixed(3)},${ov.end.toFixed(3)})'[v${idx}]`,
      );
      prevV = `[v${idx}]`;
    }
    const capIdx = overlays.length + 1;
    compInputs.push("-f", "concat", "-safe", "0", "-i", capConcat);
    const capY = plan.caption_y ?? 1220;
    fcParts.push(`[${capIdx}:v]fps=30,format=rgba[caps]`);
    fcParts.push(`${prevV}[caps]overlay=x=0:y=${capY}:shortest=1[vout]`);

    const videoCaptioned = path.join(work, "video_captioned.mp4");
    await execOrThrow("ffmpeg", [
      "-y",
      ...compInputs,
      "-filter_complex",
      fcParts.join(";"),
      "-map",
      "[vout]",
      "-map",
      "0:a",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "17",
      "-pix_fmt",
      "yuv420p",
      "-color_range",
      "tv",
      "-r",
      "30",
      "-c:a",
      "pcm_s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      videoCaptioned,
    ]);

    // Subtle pink-noise ambient room-tone bed
    const ambientDb = plan.ambient_db === undefined ? -36.0 : plan.ambient_db;
    let audioPreNorm = videoCaptioned;
    if (ambientDb !== null) {
      audioPreNorm = path.join(work, "video_with_bed.mp4");
      const bedAf = `anoisesrc=color=pink:sample_rate=48000:amplitude=0.015:duration=${totalDur.toFixed(3)},lowpass=f=900,highpass=f=90,volume=${ambientDb}dB,aformat=channel_layouts=stereo[bed];[0:a]highpass=f=85[voice];[voice][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amixed]`;
      await execOrThrow("ffmpeg", [
        "-y",
        "-i",
        videoCaptioned,
        "-filter_complex",
        bedAf,
        "-map",
        "0:v",
        "-map",
        "[amixed]",
        "-c:v",
        "copy",
        "-c:a",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        audioPreNorm,
      ]);
    }

    // 2-pass broadcast loudnorm (-14.5 LUFS, TP <= -2.2 dBTP + brickwall limiter so AAC stays safely <= -1.0 dBTP)
    const pass1 = await runProc("ffmpeg", [
      "-y",
      "-i",
      audioPreNorm,
      "-af",
      "loudnorm=I=-14.5:TP=-2.2:LRA=9:print_format=json",
      "-f",
      "null",
      "-",
    ]);
    const statsMatch = pass1.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/s);
    if (!statsMatch) {
      throw new Error("Failed to parse ffmpeg loudnorm pass 1 stats");
    }
    const stats = JSON.parse(statsMatch[0]) as Record<string, string>;
    const af = `loudnorm=I=-14.5:TP=-2.2:LRA=9:linear=true:measured_I=${stats.input_i}:measured_TP=${stats.input_tp}:measured_LRA=${stats.input_lra}:measured_thresh=${stats.input_thresh}:offset=${stats.target_offset},alimiter=limit=0.77:attack=1:release=40:level=disabled`;

    const finalMp4 = path.join(epDir, "final.mp4");
    await execOrThrow("ffmpeg", [
      "-y",
      "-i",
      audioPreNorm,
      "-c:v",
      "copy",
      "-af",
      af,
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      finalMp4,
    ]);

    // Generate watermarked 540x960 review preview alongside clean 1080x1920 final.mp4
    const previewPath = path.join(epDir, "preview.mp4");
    const watermarkPng = path.join(work, "preview-watermark.png");
    const handle =
      (watermarkHandle || "").trim() ||
      (personaName
        ? `@${personaName.toLowerCase().replace(/[^a-z0-9]+/g, "")}`
        : "@creator");
    await renderPreviewWatermarkPng({ outPath: watermarkPng, handle });
    await execOrThrow("ffmpeg", [
      "-y",
      "-i",
      finalMp4,
      "-i",
      watermarkPng,
      "-filter_complex",
      "[0:v]scale=540:960:flags=lanczos[scaled];[scaled][1:v]overlay=0:0[vprev]",
      "-map",
      "[vprev]",
      "-map",
      "0:a?",
      "-c:v",
      "libx264",
      "-crf",
      "24",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      previewPath,
    ]);

    // Optional editorial 9:16 cover image
    let coverPath: string | undefined;
    if (plan.cover) {
      const frameResolved = plan.cover.frame
        ? path.isAbsolute(plan.cover.frame)
          ? plan.cover.frame
          : path.join(epDir, plan.cover.frame)
        : undefined;
      coverPath = path.join(epDir, plan.cover.out || "cover-9x16.jpg");
      await renderEditorialCover({
        framePath: frameResolved,
        title: plan.cover.title,
        kicker: plan.cover.kicker,
        positionY: plan.cover.position,
        outPath: coverPath,
        personaName,
      });
    }

    const audioCheck = await runAudioCheck(finalMp4);
    const brollMidpoints = overlays.map((o) => (o.start + o.end) / 2);
    const qaSheets = await renderQaSheets(finalMp4, qaDir, brollMidpoints);

    return {
      finalMp4,
      videoPath: finalMp4,
      previewPath,
      coverPath,
      durationSec: audioCheck.duration_sec ?? totalDur,
      clipCount: n,
      wordCount: stitchedAsr.words.length,
      transcript: stitchedAsr.transcript,
      warnings,
      audioCheck,
      qaSheets,
    };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
