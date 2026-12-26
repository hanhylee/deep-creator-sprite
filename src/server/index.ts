import fs from "node:fs/promises";
import path from "node:path";
import { getConnectorSummary } from "../connectors/gateway.ts";
import { checkBufferConnector, getGitHubUser } from "../connectors/services.ts";
import { handleMcpRequest } from "../mcp/server.ts";
import { runProc } from "../media/assembler.ts";
import {
  CAST_ROOT,
  fetchCityWeather,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
  regenerateProfileCard,
  saveCastProfile,
  type StructuredCastBible,
} from "../pipeline/cast.ts";
import {
  createSpriteCheckpoint,
  getJob,
  listJobs,
  saveEpisodeScript,
  startRenderEpisodeJob,
  syncCompletedEpisode,
  type EpisodeScriptBundle,
} from "../pipeline/studio.ts";
import {
  createRoutine,
  deleteRoutine,
  listRoutines,
  toggleRoutine,
} from "../agent/routines.ts";
import {
  createBrandSession,
  getSession,
  listSessions,
  runBrandSessionTurn,
} from "../agent/sessions.ts";
import {
  listActivity,
  runAutonomousHeartbeat,
  updateActivityStatus,
} from "../agent/heartbeat.ts";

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
      // Companion Media Theater & Cast Bible Viewer
      if (pathname === "/" || pathname === "/index.html") {
        return new Response(Bun.file(path.join(PUBLIC_DIR, "index.html")), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // Primary Interface: Zero-LLM Streamable HTTP MCP Server
      if (pathname === "/mcp") {
        return handleMcpRequest(req);
      }

      if (pathname === "/api/health" && req.method === "GET") {
        const connectors = await getConnectorSummary();
        const ghUser = await getGitHubUser().catch(() => null);
        const buffer = await checkBufferConnector().catch(() => ({
          connected: false,
          detail: "unavailable",
        }));
        return json({
          status: "ok",
          service: "deep-creator-sprite",
          zeroSecretsOnSprite: true,
          zeroLlmApiSpendOnSprite: true,
          mcpEndpoint: "/mcp",
          connectors,
          githubUser: ghUser?.login ?? null,
          buffer,
          timestamp: new Date().toISOString(),
        });
      }

      // --- BRAND COLLAB SESSIONS WITH CHLOE PARK (UGC CREATOR ENDPOINT) ---
      if (pathname === "/api/sessions" && req.method === "GET") {
        return json({ sessions: await listSessions() });
      }
      if (pathname === "/api/sessions" && req.method === "POST") {
        const body = (await req.json()) as {
          personaId?: string;
          brandName?: string;
          brandUrl?: string;
          goal?: string;
        };
        const session = await createBrandSession({
          personaId: body.personaId ? safeSegment(body.personaId) : "chloe-park",
          brand: {
            name: body.brandName || "Fly.io Sprites",
            url: body.brandUrl || "",
            goal: body.goal || "Authentic receipts-not-shill 9:16 UGC & X content",
          },
        });
        return json({ ok: true, session }, 201);
      }
      const sesMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sesMatch && req.method === "GET") {
        const session = await getSession(safeSegment(sesMatch[1]));
        if (!session) return json({ error: "Session not found" }, 404);
        return json({ session });
      }
      const sesMsgMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/message$/);
      if (sesMsgMatch && req.method === "POST") {
        const body = (await req.json()) as { message?: string };
        if (!body.message?.trim()) return json({ error: "message is required" }, 400);
        const ownerToken = process.env.OWNER_TOKEN;
        const provided = req.headers.get("x-owner-token") || "";
        const allowRender = !ownerToken || provided === ownerToken;
        const out = await runBrandSessionTurn({
          sessionId: safeSegment(sesMsgMatch[1]),
          userMessage: body.message.trim(),
          allowRender,
        });
        return json({ ok: true, ...out });
      }

      // --- AUTONOMOUS HEARTBEAT & APPROVAL ACTIVITY FEED ---
      if (pathname === "/api/activity" && req.method === "GET") {
        return json({ activity: await listActivity() });
      }
      if (pathname === "/api/heartbeat" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          personaId?: string;
          brandName?: string;
          topicQuery?: string;
        };
        const entry = await runAutonomousHeartbeat({
          personaId: body.personaId ? safeSegment(body.personaId) : "chloe-park",
          brandName: body.brandName,
          topicQuery: body.topicQuery,
        });
        return json({ ok: true, entry }, 201);
      }
      const actMatch = pathname.match(/^\/api\/activity\/([^/]+)$/);
      if (actMatch && req.method === "PATCH") {
        const body = (await req.json()) as { status?: "approved" | "rejected" };
        if (body.status !== "approved" && body.status !== "rejected") {
          return json({ error: "status must be approved or rejected" }, 400);
        }
        const updated = await updateActivityStatus(safeSegment(actMatch[1]), body.status);
        if (!updated) return json({ error: "Activity not found" }, 404);
        return json({ ok: true, entry: updated });
      }

      // Cast Bible endpoints
      if (pathname === "/api/cast" && req.method === "GET") {
        const ids = await listPersonas();
        const profiles = await Promise.all(ids.map((id) => loadCastProfile(id)));
        return json({ personas: profiles });
      }

      if (pathname === "/api/cast/save" && req.method === "POST") {
        const body = (await req.json()) as {
          profile?: Omit<StructuredCastBible, "createdAt">;
        };
        if (!body.profile) return json({ error: "profile is required" }, 400);
        const saved = await saveCastProfile(body.profile);
        return json({ ok: true, ...saved }, 201);
      }

      const castMatch = pathname.match(/^\/api\/cast\/([^/]+)$/);
      if (castMatch && req.method === "GET") {
        return json(await loadCastProfile(safeSegment(castMatch[1])));
      }

      const weatherMatch = pathname.match(/^\/api\/cast\/([^/]+)\/weather$/);
      if (weatherMatch && req.method === "GET") {
        const cast = await loadCastProfile(safeSegment(weatherMatch[1]));
        if (!cast.bible) {
          return json({ weather: null, recommendedOutfit: pickOutfitForWeather(cast, null) });
        }
        const weather = await fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null);
        return json({ weather, recommendedOutfit: pickOutfitForWeather(cast, weather) });
      }

      const avatarMatch = pathname.match(/^\/api\/cast\/([^/]+)\/avatar$/);
      if (avatarMatch && req.method === "POST") {
        const personaId = safeSegment(avatarMatch[1]);
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) return json({ error: "file is required" }, 400);
        const ext = file.name.toLowerCase().endsWith(".png") ? ".png" : ".jpg";
        await fs.writeFile(
          path.join(CAST_ROOT, personaId, `avatar-orig${ext}`),
          Buffer.from(await file.arrayBuffer()),
        );
        await regenerateProfileCard(personaId).catch(() => {});
        return json({ ok: true, avatar: `avatar-orig${ext}` });
      }

      const cardRefreshMatch = pathname.match(/^\/api\/cast\/([^/]+)\/render-card$/);
      if (cardRefreshMatch && req.method === "POST") {
        const cardPath = await regenerateProfileCard(safeSegment(cardRefreshMatch[1]));
        return json({ ok: true, profileCardPath: cardPath });
      }

      const castFileMatch = pathname.match(/^\/api\/cast\/([^/]+)\/file\/(.+)$/);
      if (castFileMatch && req.method === "GET") {
        const personaId = safeSegment(castFileMatch[1]);
        const relParts = castFileMatch[2].split("/").map(safeSegment);
        return serveFileWithRange(path.join(CAST_ROOT, personaId, ...relParts), req);
      }

      // Episodes & Media
      const epMatch = pathname.match(/^\/api\/episodes\/([^/]+)\/([^/]+)$/);
      if (epMatch && req.method === "GET") {
        return json(
          await inspectEpisodeFiles(safeSegment(epMatch[1]), safeSegment(epMatch[2])),
        );
      }

      if (pathname === "/api/episodes/script" && req.method === "POST") {
        const body = (await req.json()) as {
          personaId?: string;
          script?: Omit<EpisodeScriptBundle, "slug"> & { slug?: string };
        };
        if (!body.personaId || !body.script) {
          return json({ error: "personaId and script are required" }, 400);
        }
        const saved = await saveEpisodeScript(safeSegment(body.personaId), body.script);
        return json({ ok: true, ...saved }, 201);
      }

      const uploadMatch = pathname.match(/^\/api\/episodes\/([^/]+)\/([^/]+)\/upload$/);
      if (uploadMatch && req.method === "POST") {
        const personaId = safeSegment(uploadMatch[1]);
        const slug = safeSegment(uploadMatch[2]);
        const form = await req.formData();
        const kind = String(form.get("kind") || "clips");
        const targetSubdir = kind === "broll" ? "broll" : "clips";
        const destDir = path.join(CAST_ROOT, personaId, "episodes", slug, targetSubdir);
        await fs.mkdir(destDir, { recursive: true });
        const saved: string[] = [];
        for (const [, val] of form.entries()) {
          if (val instanceof File) {
            const fname = safeSegment(val.name);
            await fs.writeFile(path.join(destDir, fname), Buffer.from(await val.arrayBuffer()));
            saved.push(fname);
          }
        }
        return json({ ok: true, saved, dir: targetSubdir });
      }

      const renderMatch = pathname.match(/^\/api\/episodes\/([^/]+)\/([^/]+)\/render$/);
      if (renderMatch && req.method === "POST") {
        const personaId = safeSegment(renderMatch[1]);
        const slug = safeSegment(renderMatch[2]);
        const body = (await req.json().catch(() => ({}))) as {
          mode?: "scratch-tts" | "uploaded-clips";
        };
        const job = startRenderEpisodeJob({
          personaId,
          episodeSlug: slug,
          mode: body.mode === "uploaded-clips" ? "uploaded-clips" : "scratch-tts",
        });
        return json({ ok: true, job }, 202);
      }

      const syncMatch = pathname.match(/^\/api\/episodes\/([^/]+)\/([^/]+)\/sync$/);
      if (syncMatch && req.method === "POST") {
        const personaId = safeSegment(syncMatch[1]);
        const slug = safeSegment(syncMatch[2]);
        const body = (await req.json().catch(() => ({}))) as {
          qaVerdict?: string;
          qaSummary?: string;
          githubRepo?: string;
        };
        const out = await syncCompletedEpisode({
          personaId,
          episodeSlug: slug,
          qaVerdict: body.qaVerdict || "PASS",
          qaSummary: body.qaSummary,
          githubRepo: body.githubRepo,
        });
        return json({ ok: true, ...out });
      }

      // Jobs, Routines, Checkpoints
      if (pathname === "/api/jobs" && req.method === "GET") {
        return json({ jobs: listJobs() });
      }
      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch && req.method === "GET") {
        const job = getJob(jobMatch[1]);
        if (!job) return json({ error: "Job not found" }, 404);
        return json(job);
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
          name: body.name?.trim() || "Daily Weather + Research",
          schedule: body.schedule?.trim() || "0 15 * * *",
          prompt: body.prompt?.trim() || "Check live weather and local trends via Exa",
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
        return json({ ok: await deleteRoutine(safeSegment(rtnMatch[1])) });
      }

      if (pathname === "/api/checkpoints" && req.method === "GET") {
        return json({ output: await listSpriteCheckpoints() });
      }
      if (pathname === "/api/checkpoints" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { comment?: string };
        const created = await createSpriteCheckpoint(body.comment || "manual");
        return json({ ok: Boolean(created), checkpoint: created ?? null });
      }

      const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)\/([^/]+)\/(.+)$/);
      if (mediaMatch && req.method === "GET") {
        const personaId = safeSegment(mediaMatch[1]);
        const slug = safeSegment(mediaMatch[2]);
        const relParts = mediaMatch[3].split("/").map(safeSegment);
        return serveFileWithRange(
          path.join(CAST_ROOT, personaId, "episodes", slug, ...relParts),
          req,
        );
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
  `deep-creator-sprite (MCP + Companion Viewer) listening on http://${server.hostname}:${server.port}`,
);
