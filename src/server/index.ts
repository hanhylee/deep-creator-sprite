import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getConnectorSummary } from "../connectors/gateway.ts";
import {
  checkBufferConnector,
  getGitHubUser,
  synthesizeSpeechDeepgram,
  transcribeWithDeepgram,
} from "../connectors/services.ts";
import { runProc } from "../media/assembler.ts";
import { handleMcpRequest } from "../mcp/server.ts";
import {
  CAST_ROOT,
  createPersonaProfile,
  fetchCityWeather,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
  regenerateProfileCard,
} from "../pipeline/cast.ts";
import {
  createSpriteCheckpoint,
  generateEpisodePitch,
  getJob,
  listJobs,
  respondAsPersona,
  startAssembleUploadedJob,
  startDemoProductionJob,
} from "../pipeline/studio.ts";
import {
  createThread,
  getThread,
  listThreads,
  runAgentTurn,
} from "../agent/brain.ts";
import {
  createRoutine,
  deleteRoutine,
  listRoutines,
  toggleRoutine,
} from "../agent/routines.ts";
import {
  detectEngines,
  saveEngineSettings,
  type EngineId,
} from "../connectors/llm.ts";

const PORT = Number.parseInt(process.env.PORT || "8080", 10);
const PUBLIC_DIR = path.resolve(process.cwd(), "public");

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function safeSegment(seg: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(seg) || seg.includes("..")) {
    throw new Error(`Invalid path segment: ${seg}`);
  }
  return seg;
}

async function listSpriteCheckpoints(): Promise<string> {
  try {
    const res = await runProc("sprite-env", ["checkpoint", "list"]);
    return res.stdout.trim() || res.stderr.trim() || "No checkpoints yet.";
  } catch {
    return "sprite-env unavailable (local mode)";
  }
}

async function inspectEpisodeFiles(personaId: string, slug: string) {
  const epDir = path.join(CAST_ROOT, personaId, "episodes", slug);
  const exists = async (rel: string) => {
    try {
      await fs.access(path.join(epDir, rel));
      return true;
    } catch {
      return false;
    }
  };
  const readJson = async (rel: string) => {
    try {
      return JSON.parse(await fs.readFile(path.join(epDir, rel), "utf-8"));
    } catch {
      return null;
    }
  };
  const readText = async (rel: string) => {
    try {
      return await fs.readFile(path.join(epDir, rel), "utf-8");
    } catch {
      return null;
    }
  };

  let clips: string[] = [];
  try {
    clips = (await fs.readdir(path.join(epDir, "clips")))
      .filter((f) => /\.(mp4|mov|webm)$/i.test(f))
      .sort();
  } catch {
    clips = [];
  }

  return {
    personaId,
    slug,
    hasFinalMp4: await exists("final.mp4"),
    hasCover: await exists("cover-9x16.jpg"),
    hasQaBeats: await exists("qa/qa-beats.png"),
    hasQaPhone: await exists("qa/qa-phone-360.png"),
    clips,
    script: await readJson("script.json"),
    reviewMd: await readText("REVIEW.md"),
    captionsMd: await readText("CAPTIONS.md"),
    scriptMd: await readText("SCRIPT.md"),
  };
}

async function serveFileWithRange(
  filePath: string,
  req: Request,
): Promise<Response> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    return new Response("Not found", { status: 404 });
  }
  const size = file.size;
  const contentType = file.type || "application/octet-stream";
  const range = req.headers.get("range");
  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number.parseInt(m[1], 10);
      const end = m[2] ? Math.min(Number.parseInt(m[2], 10), size - 1) : size - 1;
      if (start < size && end >= start) {
        return new Response(file.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
          },
        });
      }
    }
  }
  return new Response(file, {
    headers: {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
    },
  });
}

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;

    try {
      if (pathname === "/" || pathname === "/index.html") {
        return new Response(Bun.file(path.join(PUBLIC_DIR, "index.html")), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      if (pathname === "/pill" || pathname === "/pill.html") {
        return new Response(Bun.file(path.join(PUBLIC_DIR, "pill.html")), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // Streamable HTTP MCP Server (Claude Code, Codex, Antigravity, Cursor, T3 Code)
      if (pathname === "/mcp") {
        return handleMcpRequest(req);
      }

      // Push-to-Talk Voice Pipeline (Floating Voice Pill -> Deepgram Nova-3 STT -> Agent -> Deepgram Aura-2 TTS)
      if (pathname === "/api/voice" && req.method === "POST") {
        const form = await req.formData();
        const audio = form.get("audio");
        const personaId = safeSegment(String(form.get("personaId") || "sample-creator"));
        const threadIdRaw = form.get("threadId");
        const threadId = threadIdRaw ? safeSegment(String(threadIdRaw)) : `thr_${Date.now().toString(36)}`;
        const wantVoiceReply = String(form.get("tts") ?? "true") !== "false";

        if (!(audio instanceof File)) {
          return json({ error: "audio file field is required" }, 400);
        }

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sprite_voice_"));
        try {
          const inPath = path.join(tmpDir, audio.name || "input.webm");
          const wavPath = path.join(tmpDir, "input.wav");
          await fs.writeFile(inPath, Buffer.from(await audio.arrayBuffer()));

          // Normalize any browser/desktop recording format (webm/ogg/m4a/wav) to 16kHz mono WAV
          const conv = await runProc("ffmpeg", [
            "-y",
            "-i",
            inPath,
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            wavPath,
          ]);
          if (conv.code !== 0) {
            return json({ error: `Audio transcode failed: ${conv.stderr.slice(-300)}` }, 400);
          }

          const asr = await transcribeWithDeepgram(wavPath, "audio/wav");
          const transcript = asr.transcript.trim();
          if (!transcript) {
            return json({ ok: true, transcript: "", reply: null, note: "No speech detected" });
          }

          const turn = await runAgentTurn({
            threadId,
            userMessage: transcript,
            activePersonaId: personaId,
          });

          let audioBase64: string | null = null;
          if (wantVoiceReply && turn.reply.content) {
            try {
              const cast = await loadCastProfile(turn.thread.personaId).catch(() => null);
              const voice = cast?.voiceProfile.deepgram_tts_voice || "aura-2-thalia-en";
              const spokenText = turn.reply.content
                .replace(/[`*_#>-]/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 380);
              const outWav = path.join(tmpDir, "reply.wav");
              await synthesizeSpeechDeepgram(spokenText, outWav, voice);
              audioBase64 = (await fs.readFile(outWav)).toString("base64");
            } catch {
              audioBase64 = null;
            }
          }

          return json({
            ok: true,
            transcript,
            thread: turn.thread,
            reply: turn.reply,
            audioMime: audioBase64 ? "audio/wav" : null,
            audioBase64,
          });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      }

      if (pathname === "/api/health" && req.method === "GET") {
        const connectors = await getConnectorSummary();
        const engines = await detectEngines();
        const ghUser = await getGitHubUser().catch(() => null);
        const buffer = await checkBufferConnector().catch(() => ({
          connected: false,
          detail: "unavailable",
        }));
        return json({
          status: "ok",
          service: "deep-creator-sprite",
          zeroSecretsOnSprite: true,
          activeEngine: engines.active.engine,
          llmModel: engines.active.openrouterModel,
          engines: engines.engines,
          connectors,
          githubUser: ghUser?.login ?? null,
          buffer,
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname === "/api/engines" && req.method === "GET") {
        return json(await detectEngines());
      }
      if (pathname === "/api/engines" && req.method === "POST") {
        const body = (await req.json()) as {
          engine?: EngineId;
          openrouterModel?: string;
        };
        const valid: EngineId[] = ["openrouter", "claude", "codex", "gemini"];
        if (body.engine && !valid.includes(body.engine)) {
          return json({ error: `Unsupported engine: ${body.engine}` }, 400);
        }
        const saved = await saveEngineSettings({
          engine: body.engine,
          openrouterModel: body.openrouterModel,
        });
        return json({ ok: true, active: saved });
      }

      // --- CONVERSATIONAL AGENT CHAT THREADS & ROUTINES (MADISON-STYLE) ---
      if (pathname === "/api/chat/threads" && req.method === "GET") {
        return json({ threads: await listThreads() });
      }
      if (pathname === "/api/chat/threads" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { personaId?: string };
        const thread = await createThread(
          body.personaId ? safeSegment(body.personaId) : "sample-creator",
        );
        return json({ ok: true, thread }, 201);
      }
      const thrMatch = pathname.match(/^\/api\/chat\/threads\/([^/]+)$/);
      if (thrMatch && req.method === "GET") {
        const thread = await getThread(safeSegment(thrMatch[1]));
        if (!thread) return json({ error: "Thread not found" }, 404);
        return json({ thread });
      }
      if (pathname === "/api/chat/message" && req.method === "POST") {
        const body = (await req.json()) as {
          threadId?: string;
          message?: string;
          personaId?: string;
        };
        if (!body.message?.trim()) {
          return json({ error: "message is required" }, 400);
        }
        const out = await runAgentTurn({
          threadId: body.threadId ? safeSegment(body.threadId) : `thr_${Date.now().toString(36)}`,
          userMessage: body.message.trim(),
          activePersonaId: body.personaId ? safeSegment(body.personaId) : undefined,
        });
        return json({ ok: true, ...out });
      }

      if (pathname === "/api/routines" && req.method === "GET") {
        return json({ routines: await listRoutines() });
      }
      if (pathname === "/api/routines" && req.method === "POST") {
        const body = (await req.json()) as {
          personaId?: string;
          name?: string;
          schedule?: string;
          prompt?: string;
        };
        const r = await createRoutine({
          personaId: safeSegment(body.personaId || "sample-creator"),
          name: body.name?.trim() || "Daily Weather + 3 Pitches",
          schedule: body.schedule?.trim() || "0 15 * * *",
          prompt: body.prompt?.trim() || "Check live weather + local news and pitch 3 ideas",
        });
        return json({ ok: true, routine: r }, 201);
      }
      const rtnMatch = pathname.match(/^\/api\/routines\/([^/]+)$/);
      if (rtnMatch && req.method === "PATCH") {
        const body = (await req.json()) as { enabled?: boolean };
        const updated = await toggleRoutine(safeSegment(rtnMatch[1]), Boolean(body.enabled));
        if (!updated) return json({ error: "Routine not found" }, 404);
        return json({ ok: true, routine: updated });
      }
      if (rtnMatch && req.method === "DELETE") {
        const ok = await deleteRoutine(safeSegment(rtnMatch[1]));
        return json({ ok });
      }

      // --- STEP 1: CAST PROFILE BUILDER & MANAGEMENT ---
      if (pathname === "/api/cast" && req.method === "GET") {
        const ids = await listPersonas();
        const profiles = await Promise.all(ids.map((id) => loadCastProfile(id)));
        return json({ personas: profiles });
      }

      if (pathname === "/api/cast/create" && req.method === "POST") {
        const body = (await req.json()) as {
          brief?: string;
          name?: string;
          city?: string;
          niche?: string;
          age?: number;
          voiceGender?: "female" | "male";
        };
        if (!body.brief?.trim()) {
          return json({ error: "brief is required" }, 400);
        }
        const created = await createPersonaProfile({
          brief: body.brief.trim(),
          name: body.name,
          city: body.city,
          niche: body.niche,
          age: body.age,
          voiceGender: body.voiceGender,
        });
        return json({ ok: true, ...created }, 201);
      }

      const castMatch = pathname.match(/^\/api\/cast\/([^/]+)$/);
      if (castMatch && req.method === "GET") {
        const personaId = safeSegment(castMatch[1]);
        const profile = await loadCastProfile(personaId);
        return json(profile);
      }

      const weatherMatch = pathname.match(/^\/api\/cast\/([^/]+)\/weather$/);
      if (weatherMatch && req.method === "GET") {
        const personaId = safeSegment(weatherMatch[1]);
        const cast = await loadCastProfile(personaId);
        if (!cast.bible) return json({ weather: null, recommendedOutfit: pickOutfitForWeather(cast, null) });
        const weather = await fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null);
        return json({
          weather,
          recommendedOutfit: pickOutfitForWeather(cast, weather),
        });
      }

      const avatarMatch = pathname.match(/^\/api\/cast\/([^/]+)\/avatar$/);
      if (avatarMatch && req.method === "POST") {
        const personaId = safeSegment(avatarMatch[1]);
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) {
          return json({ error: "file is required" }, 400);
        }
        const ext = file.name.toLowerCase().endsWith(".png") ? ".png" : ".jpg";
        const dest = path.join(CAST_ROOT, personaId, `avatar-orig${ext}`);
        await fs.writeFile(dest, Buffer.from(await file.arrayBuffer()));
        await regenerateProfileCard(personaId).catch(() => {});
        return json({ ok: true, avatar: `avatar-orig${ext}` });
      }

      const cardRefreshMatch = pathname.match(/^\/api\/cast\/([^/]+)\/render-card$/);
      if (cardRefreshMatch && req.method === "POST") {
        const personaId = safeSegment(cardRefreshMatch[1]);
        const cardPath = await regenerateProfileCard(personaId);
        return json({ ok: true, profileCardPath: cardPath });
      }

      // In-character Agent Response (chat & social comment replies grounded in Cast Profile + Pinecone)
      const respondMatch = pathname.match(/^\/api\/cast\/([^/]+)\/respond$/);
      if (respondMatch && req.method === "POST") {
        const personaId = safeSegment(respondMatch[1]);
        const body = (await req.json()) as {
          message?: string;
          channel?: "chat" | "tiktok-comment" | "instagram-comment" | "youtube-comment" | "x-reply";
          history?: Array<{ role: "user" | "assistant"; content: string }>;
        };
        if (!body.message?.trim()) {
          return json({ error: "message is required" }, 400);
        }
        const out = await respondAsPersona({
          personaId,
          message: body.message.trim(),
          channel: body.channel,
          history: body.history,
        });
        return json({ ok: true, ...out });
      }

      const castFileMatch = pathname.match(/^\/api\/cast\/([^/]+)\/file\/(.+)$/);
      if (castFileMatch && req.method === "GET") {
        const personaId = safeSegment(castFileMatch[1]);
        const relParts = castFileMatch[2].split("/").map(safeSegment);
        const target = path.join(CAST_ROOT, personaId, ...relParts);
        return serveFileWithRange(target, req);
      }

      // --- STEP 2: EPISODE STUDIO ---
      const epMatch = pathname.match(/^\/api\/episodes\/([^/]+)\/([^/]+)$/);
      if (epMatch && req.method === "GET") {
        const personaId = safeSegment(epMatch[1]);
        const slug = safeSegment(epMatch[2]);
        return json(await inspectEpisodeFiles(personaId, slug));
      }

      if (pathname === "/api/episodes/pitch" && req.method === "POST") {
        const body = (await req.json()) as {
          personaId?: string;
          topicHint?: string;
        };
        const personaId = safeSegment(body.personaId || "sample-creator");
        const bundle = await generateEpisodePitch({
          personaId,
          topicHint: body.topicHint,
        });
        return json({ ok: true, script: bundle });
      }

      if (pathname === "/api/episodes/produce-demo" && req.method === "POST") {
        const body = (await req.json()) as {
          personaId?: string;
          topicHint?: string;
          githubRepo?: string;
        };
        const personaId = safeSegment(body.personaId || "sample-creator");
        const job = startDemoProductionJob({
          personaId,
          topicHint: body.topicHint,
          githubRepo: body.githubRepo,
        });
        return json({ ok: true, job }, 202);
      }

      const uploadMatch = pathname.match(
        /^\/api\/episodes\/([^/]+)\/([^/]+)\/upload$/,
      );
      if (uploadMatch && req.method === "POST") {
        const personaId = safeSegment(uploadMatch[1]);
        const slug = safeSegment(uploadMatch[2]);
        const form = await req.formData();
        const kind = String(form.get("kind") || "clips");
        const targetSubdir = kind === "broll" ? "broll" : "clips";
        const destDir = path.join(
          CAST_ROOT,
          personaId,
          "episodes",
          slug,
          targetSubdir,
        );
        await fs.mkdir(destDir, { recursive: true });
        const saved: string[] = [];
        for (const [, val] of form.entries()) {
          if (val instanceof File) {
            const fname = safeSegment(val.name);
            const buf = Buffer.from(await val.arrayBuffer());
            await fs.writeFile(path.join(destDir, fname), buf);
            saved.push(fname);
          }
        }
        return json({ ok: true, saved, dir: targetSubdir });
      }

      const assembleMatch = pathname.match(
        /^\/api\/episodes\/([^/]+)\/([^/]+)\/assemble$/,
      );
      if (assembleMatch && req.method === "POST") {
        const personaId = safeSegment(assembleMatch[1]);
        const slug = safeSegment(assembleMatch[2]);
        const job = startAssembleUploadedJob({ personaId, episodeSlug: slug });
        return json({ ok: true, job }, 202);
      }

      if (pathname === "/api/jobs" && req.method === "GET") {
        return json({ jobs: listJobs() });
      }
      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch && req.method === "GET") {
        const job = getJob(jobMatch[1]);
        if (!job) return json({ error: "Job not found" }, 404);
        return json(job);
      }

      if (pathname === "/api/checkpoints" && req.method === "GET") {
        return json({ output: await listSpriteCheckpoints() });
      }
      if (pathname === "/api/checkpoints" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          comment?: string;
        };
        const created = await createSpriteCheckpoint(
          body.comment || "studio-manual",
        );
        return json({ ok: Boolean(created), checkpoint: created ?? null });
      }

      const mediaMatch = pathname.match(
        /^\/api\/media\/([^/]+)\/([^/]+)\/(.+)$/,
      );
      if (mediaMatch && req.method === "GET") {
        const personaId = safeSegment(mediaMatch[1]);
        const slug = safeSegment(mediaMatch[2]);
        const relParts = mediaMatch[3].split("/").map(safeSegment);
        const target = path.join(
          CAST_ROOT,
          personaId,
          "episodes",
          slug,
          ...relParts,
        );
        return serveFileWithRange(target, req);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  },
});

console.log(
  `deep-creator-sprite listening on http://${server.hostname}:${server.port}`,
);
