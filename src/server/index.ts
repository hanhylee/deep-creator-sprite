import fs from "node:fs/promises";
import path from "node:path";
import { getConnectorSummary } from "../connectors/gateway.ts";
import { checkBufferConnector, getGitHubUser } from "../connectors/services.ts";
import { runProc } from "../media/assembler.ts";
import { CAST_ROOT, listPersonas, loadCastProfile } from "../pipeline/cast.ts";
import {
  createSpriteCheckpoint,
  generateEpisodePitch,
  getJob,
  listJobs,
  startAssembleUploadedJob,
  startDemoProductionJob,
} from "../pipeline/studio.ts";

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
      // Static UI
      if (pathname === "/" || pathname === "/index.html") {
        return new Response(Bun.file(path.join(PUBLIC_DIR, "index.html")), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // Health + live zero-secret connectors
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
          connectors,
          githubUser: ghUser?.login ?? null,
          buffer,
          timestamp: new Date().toISOString(),
        });
      }

      // Cast Bible endpoints
      if (pathname === "/api/cast" && req.method === "GET") {
        const ids = await listPersonas();
        const profiles = await Promise.all(ids.map((id) => loadCastProfile(id)));
        return json({ personas: profiles });
      }

      const castMatch = pathname.match(/^\/api\/cast\/([^/]+)$/);
      if (castMatch && req.method === "GET") {
        const personaId = safeSegment(castMatch[1]);
        const profile = await loadCastProfile(personaId);
        return json(profile);
      }

      // Episode detail
      const epMatch = pathname.match(/^\/api\/episodes\/([^/]+)\/([^/]+)$/);
      if (epMatch && req.method === "GET") {
        const personaId = safeSegment(epMatch[1]);
        const slug = safeSegment(epMatch[2]);
        return json(await inspectEpisodeFiles(personaId, slug));
      }

      // Pitch only (Exa + Pinecone + OpenRouter -> SCRIPT.md + Google Flow prompts)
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

      // Full autonomous demo production job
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

      // Upload real Google Flow Ultra clips or B-roll into an episode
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

      // Trigger assembly on uploaded Google Flow clips
      const assembleMatch = pathname.match(
        /^\/api\/episodes\/([^/]+)\/([^/]+)\/assemble$/,
      );
      if (assembleMatch && req.method === "POST") {
        const personaId = safeSegment(assembleMatch[1]);
        const slug = safeSegment(assembleMatch[2]);
        const job = startAssembleUploadedJob({ personaId, episodeSlug: slug });
        return json({ ok: true, job }, 202);
      }

      // Production Jobs
      if (pathname === "/api/jobs" && req.method === "GET") {
        return json({ jobs: listJobs() });
      }
      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch && req.method === "GET") {
        const job = getJob(jobMatch[1]);
        if (!job) return json({ error: "Job not found" }, 404);
        return json(job);
      }

      // Sprite Checkpoints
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

      // Media streaming for final.mp4, cover-9x16.jpg, qa-beats.png, etc.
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
