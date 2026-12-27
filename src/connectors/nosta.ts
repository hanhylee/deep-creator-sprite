import fs from "node:fs/promises";
import path from "node:path";
import { findConnector, gatewayFetch } from "./gateway.ts";

export interface NostaStepReport {
  id: string;
  name: string;
  kind: "agent" | "command" | "approval" | "call";
  role?: "review" | "spec" | "build" | null;
  status: "queued" | "running" | "complete" | "errored" | "rejected";
  summary: string;
  durationMs?: number | null;
  verdict?: "PASS" | "FAIL" | null;
  actor?: string | null;
  output: string;
}

export interface NostaConnectorStatus {
  connected: boolean;
  via: "sprites-connector" | "none";
  connectorId?: string;
  publicBaseUrl: string;
  skillsLoaded: string[];
  detail: string;
}

export interface NostaSkillDoc {
  id: string;
  title: string;
  body: string;
}

const DEFAULT_NOSTA_PUBLIC_URL = (
  process.env.NOSTA_PUBLIC_URL || "https://app.nosta.dev"
).replace(/\/+$/, "");

const EXTENSION_SKILLS_DIR = path.resolve(
  process.cwd(),
  ".nosta",
  "extensions",
  "ugc-creator",
  "skills",
);

let cachedSkills: NostaSkillDoc[] | null = null;

/**
 * Loads the creator's Nosta extension skills from `.nosta/extensions/ugc-creator/skills/`.
 * Cached in memory after first read so turns stay fast.
 */
export async function loadCreatorNostaSkills(): Promise<NostaSkillDoc[]> {
  if (cachedSkills) return cachedSkills;
  const loaded: NostaSkillDoc[] = [];
  try {
    const entries = await fs.readdir(EXTENSION_SKILLS_DIR, { withFileTypes: true });
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const skillPath = path.join(EXTENSION_SKILLS_DIR, ent.name, "SKILL.md");
      try {
        const raw = await fs.readFile(skillPath, "utf-8");
        const stripped = raw.replace(/^---[\s\S]*?---\s*/, "").trim();
        const headingMatch = stripped.match(/^#\s+(.+)$/m);
        loaded.push({
          id: ent.name,
          title: headingMatch?.[1]?.trim() || ent.name,
          body: stripped,
        });
      } catch {}
    }
  } catch {}
  cachedSkills = loaded;
  return loaded;
}

export async function renderCreatorNostaSkillsPrompt(): Promise<string> {
  const skills = await loadCreatorNostaSkills();
  if (skills.length === 0) return "";
  return skills
    .map((s) => `### Skill: ${s.id}\n${s.body}`)
    .join("\n\n");
}

function unwrapToolkit<T = Record<string, unknown>>(raw: unknown): T {
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    (raw as { ok?: unknown }).ok === true &&
    "data" in raw
  ) {
    return (raw as { data: T }).data;
  }
  return raw as T;
}

export async function findNostaConnector() {
  return (
    (await findConnector("custom_api", "nosta").catch(() => null)) ||
    (await findConnector("custom_api", "app.nosta.dev").catch(() => null))
  );
}

export async function checkNostaConnector(): Promise<NostaConnectorStatus> {
  const skills = await loadCreatorNostaSkills();
  const conn = await findNostaConnector();
  if (!conn) {
    return {
      connected: false,
      via: "none",
      publicBaseUrl: DEFAULT_NOSTA_PUBLIC_URL,
      skillsLoaded: skills.map((s) => s.id),
      detail:
        "No Nosta Sprites Connector attached (standalone mode; attach custom_api connector 'nosta' -> https://app.nosta.dev to enable live Flows & Living Artifacts)",
    };
  }
  return {
    connected: true,
    via: "sprites-connector",
    connectorId: conn.id,
    publicBaseUrl: DEFAULT_NOSTA_PUBLIC_URL,
    skillsLoaded: skills.map((s) => s.id),
    detail: `Nosta workspace connector ready (${conn.id})`,
  };
}

/**
 * Generic Nosta Toolkit RPC helper routed strictly through the zero-secret Sprites Connector.
 */
export async function callNostaToolkit<T = Record<string, unknown>>(
  toolkit: string,
  tool: string,
  opts: {
    method?: "GET" | "POST";
    body?: unknown;
    idempotencyKey?: string;
    timeoutMs?: number;
  } = {},
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const conn = await findNostaConnector();
  if (!conn) {
    return { ok: false, status: 0, error: "nosta_connector_not_attached" };
  }
  const method = opts.method ?? "POST";
  const headers: Record<string, string> = {
    "x-nosta-client": "creator-sprite/1.0",
  };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (opts.idempotencyKey) {
    headers["Idempotency-Key"] = opts.idempotencyKey;
  }
  try {
    const res = await gatewayFetch(
      "custom_api",
      `/api/toolkits/${toolkit}/${tool}`,
      {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
      },
      "nosta",
    );
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, error: text.slice(0, 300) };
    }
    const parsed = text ? JSON.parse(text) : {};
    return { ok: true, data: unwrapToolkit<T>(parsed) };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function formatNostaFlowName(
  brandName: string,
  title: string,
  version: number,
  maxLen = 80,
): string {
  const suffix = ` (v${version})`;
  const base = `${brandName.trim()} — ${title.trim()}`.replace(/\s+/g, " ").trim();
  const budget = Math.max(12, maxLen - suffix.length);
  if (base.length <= budget) return `${base}${suffix}`;
  return `${base.slice(0, budget - 1).trimEnd()}…${suffix}`;
}

export function buildNostaFlowCreateBody(params: {
  deliverableId: string;
  version: number;
  title: string;
  brandName: string;
  customerId: string;
  episodeSlug: string;
  briefSummary: string;
  mode?: "local" | "yaml";
  definitionName?: string;
  workspace?: string;
  extraValues?: Record<string, string>;
}): { safeId: string; body: Record<string, unknown> } {
  const safeId = `fl_ugc_${params.deliverableId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 14)}_v${params.version}`;
  const flowName = formatNostaFlowName(params.brandName, params.title, params.version, 80);
  const mode = params.mode === "yaml" && params.definitionName ? "yaml" : "local";
  const values: Record<string, string> = {
    customerId: params.customerId,
    deliverableId: params.deliverableId,
    version: String(params.version),
    episodeSlug: params.episodeSlug,
    brandName: params.brandName,
    title: params.title,
    ...(params.extraValues || {}),
  };

  if (mode === "yaml") {
    return {
      safeId,
      body: {
        mode: "yaml",
        definitionName: params.definitionName,
        workspace: params.workspace || "creator-studio",
        name: flowName,
        ticket: params.episodeSlug.slice(0, 80),
        values,
      },
    };
  }

  return {
    safeId,
    body: {
      mode: "local",
      id: safeId,
      name: flowName,
      workspace: params.workspace || "creator-studio",
      ticket: params.episodeSlug.slice(0, 80),
      endState: `Deliver verified 9:16 editorial cut v${params.version} passing -14.5 LUFS audio and multimodal Vision QA.`,
      spec: params.briefSummary.slice(0, 4000),
      values,
      tabs: [
        { id: "overview", label: "Overview", kind: "overview" },
        { id: "ship", label: "Deliverable", kind: "artifact", slot: "ship" },
      ],
      defaultTab: "overview",
    },
  };
}

export async function startNostaProductionFlow(params: {
  deliverableId: string;
  version: number;
  title: string;
  brandName: string;
  customerId: string;
  episodeSlug: string;
  briefSummary: string;
  mode?: "local" | "yaml";
  definitionName?: string;
  workspace?: string;
  extraValues?: Record<string, string>;
  onError?: (detail: string) => void;
}): Promise<{ flowId: string; flowUrl: string } | null> {
  const { safeId, body } = buildNostaFlowCreateBody(params);
  const res = await callNostaToolkit<{ flow?: { id?: string } }>(
    "flows",
    "create",
    {
      method: "POST",
      idempotencyKey: safeId,
      body,
    },
  );
  if (!res.ok) {
    if (res.error !== "nosta_connector_not_attached") {
      const detail = `flows/create failed (${res.status}): ${res.error}`;
      console.warn(`[nosta] ${detail}`);
      params.onError?.(detail);
    }
    return null;
  }
  const flowId = res.data?.flow?.id || safeId;
  return {
    flowId,
    flowUrl: `${DEFAULT_NOSTA_PUBLIC_URL}/flows/${encodeURIComponent(flowId)}`,
  };
}

export async function syncNostaProductionFlow(params: {
  flowId: string;
  status: "running" | "complete" | "errored";
  steps: NostaStepReport[];
  finishedAt?: number | null;
}): Promise<boolean> {
  if (!params.flowId) return false;
  const res = await callNostaToolkit("flows", "report", {
    method: "POST",
    body: {
      id: params.flowId,
      status: params.status,
      finishedAt: params.finishedAt ?? (params.status === "running" ? null : Date.now()),
      steps: params.steps,
    },
  });
  return res.ok;
}

async function uploadNostaMediaFile(params: {
  ticket: string;
  name: string;
  title: string;
  flowId: string;
  filePath: string;
  contentType: string;
}): Promise<string | null> {
  const conn = await findNostaConnector();
  if (!conn) return null;
  try {
    const bytes = await fs.readFile(params.filePath);
    const qs = new URLSearchParams({
      title: params.title,
      flowId: params.flowId,
      slot: "ship",
    });
    const res = await gatewayFetch(
      "custom_api",
      `/api/media/${encodeURIComponent(params.ticket)}/${encodeURIComponent(params.name)}?${qs}`,
      {
        method: "PUT",
        headers: {
          "content-type": params.contentType,
          "x-nosta-client": "creator-sprite/1.0",
        },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(45_000),
      },
      "nosta",
    );
    if (!res.ok) return null;
    const raw = (await res.json().catch(() => ({}))) as {
      url?: string;
      data?: { url?: string };
    };
    const rel = raw.url || raw.data?.url || `/api/media/${encodeURIComponent(params.ticket)}/${encodeURIComponent(params.name)}`;
    return rel.startsWith("http") ? rel : `${DEFAULT_NOSTA_PUBLIC_URL}${rel}`;
  } catch {
    return null;
  }
}

function escapeHtml(input: string): string {
  return String(input || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildDeliverableArtifactHtml(params: {
  creatorName: string;
  brandName: string;
  title: string;
  version: number;
  episodeSlug: string;
  durationSec: number;
  lufs: number | null;
  truePeak: number | null;
  silenceCount: number;
  qaVerdict: string;
  qaSummary: string;
  outfit: string;
  brollUrl: string;
  transcript: string;
  videoUrl?: string | null;
  coverUrl?: string | null;
  qaBeatsUrl?: string | null;
}): string {
  const mediaGrid = [
    params.videoUrl
      ? `<section class="card"><h2>Master 9:16 Cut</h2><video controls playsinline preload="metadata" ${params.coverUrl ? `poster="${escapeHtml(params.coverUrl)}"` : ""} src="${escapeHtml(params.videoUrl)}" class="cut-video"></video></section>`
      : "",
    params.qaBeatsUrl
      ? `<section class="card"><h2>6-Panel Vision QA Sheet</h2><img src="${escapeHtml(params.qaBeatsUrl)}" alt="6-panel Vision QA contact sheet" class="qa-img"/></section>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(params.brandName)} — ${escapeHtml(params.title)} (v${params.version})</title>
<link rel="stylesheet" href="_nosta/kit.css"/>
<style>
  body { margin:0; padding:24px; background:var(--ground); color:var(--ink); font-family:var(--font); line-height:1.5; }
  .wrap { max-width:980px; margin:0 auto; display:grid; gap:18px; }
  .head { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:20px 22px; display:flex; flex-wrap:wrap; justify-content:space-between; gap:12px; align-items:center; }
  .kicker { font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); font-weight:600; }
  h1 { margin:4px 0 0; font-size:20px; letter-spacing:-.02em; }
  .badge { display:inline-flex; align-items:center; padding:5px 10px; border-radius:999px; font-size:12px; font-weight:600; background:var(--surface); color:var(--good); border:1px solid var(--good); }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; }
  .kpi { background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }
  .kpi .lbl { font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }
  .kpi .val { font-size:20px; font-weight:700; margin-top:4px; font-variant-numeric:tabular-nums; font-family:var(--font-mono); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); gap:16px; }
  .card { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:18px 20px; }
  .card h2 { margin:0 0 10px; font-size:15px; letter-spacing:-.01em; }
  .meta { font-size:13px; color:var(--muted); margin:0 0 8px; }
  .transcript { font-size:14px; white-space:pre-wrap; margin:0; color:var(--ink); }
  .cut-video { width:100%; max-width:340px; border-radius:12px; background:var(--ink); }
  .qa-img { width:100%; border-radius:10px; border:1px solid var(--border); }
</style>
</head>
<body>
  <main class="wrap">
    <header class="head">
      <div>
        <div class="kicker">${escapeHtml(params.creatorName)} · ${escapeHtml(params.brandName)} · Cut v${params.version}</div>
        <h1>${escapeHtml(params.title)}</h1>
      </div>
      <span class="badge">${escapeHtml(params.qaVerdict)}</span>
    </header>
    <section class="kpis">
      <div class="kpi"><div class="lbl">Duration</div><div class="val">${params.durationSec.toFixed(1)}s</div></div>
      <div class="kpi"><div class="lbl">Loudness</div><div class="val">${params.lufs !== null ? `${params.lufs.toFixed(2)} LUFS` : "n/a"}</div></div>
      <div class="kpi"><div class="lbl">True Peak</div><div class="val">${params.truePeak !== null ? `${params.truePeak.toFixed(2)} dBTP` : "n/a"}</div></div>
      <div class="kpi"><div class="lbl">Dead Silences</div><div class="val">${params.silenceCount}</div></div>
    </section>
    ${mediaGrid ? `<div class="grid">${mediaGrid}</div>` : ""}
    <section class="card">
      <h2>Evidence &amp; QA Summary</h2>
      <p class="meta"><strong>Vision QA:</strong> ${escapeHtml(params.qaSummary)}</p>
      <p class="meta"><strong>Wardrobe:</strong> ${escapeHtml(params.outfit)}</p>
      ${params.brollUrl ? `<p class="meta"><strong>Live Receipt URL:</strong> ${escapeHtml(params.brollUrl)}</p>` : ""}
    </section>
    <section class="card">
      <h2>Verified Spoken Transcript</h2>
      <p class="transcript">${escapeHtml(params.transcript)}</p>
    </section>
  </main>
</body>
</html>`;
}

export async function publishNostaDeliverableArtifact(params: {
  flowId: string;
  creatorName: string;
  brandName: string;
  title: string;
  version: number;
  episodeSlug: string;
  epDir: string;
  durationSec: number;
  lufs: number | null;
  truePeak: number | null;
  silenceCount: number;
  qaVerdict: string;
  qaSummary: string;
  outfit: string;
  brollUrl: string;
  transcript: string;
  onError?: (detail: string) => void;
}): Promise<{ artifactUrl: string } | null> {
  const conn = await findNostaConnector();
  if (!conn) return null;

  const ticket = params.episodeSlug.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80);
  const [videoUrl, coverUrl, qaBeatsUrl] = await Promise.all([
    uploadNostaMediaFile({
      ticket,
      name: `cut-v${params.version}.mp4`,
      title: `${params.title} v${params.version} (9:16 MP4)`,
      flowId: params.flowId,
      filePath: path.join(params.epDir, "final.mp4"),
      contentType: "video/mp4",
    }),
    uploadNostaMediaFile({
      ticket,
      name: `cover-v${params.version}.jpg`,
      title: `${params.title} v${params.version} Cover`,
      flowId: params.flowId,
      filePath: path.join(params.epDir, "cover-9x16.jpg"),
      contentType: "image/jpeg",
    }),
    uploadNostaMediaFile({
      ticket,
      name: `qa-beats-v${params.version}.png`,
      title: `${params.title} v${params.version} Vision QA Sheet`,
      flowId: params.flowId,
      filePath: path.join(params.epDir, "qa", "qa-beats.png"),
      contentType: "image/png",
    }),
  ]);

  const html = buildDeliverableArtifactHtml({
    ...params,
    videoUrl,
    coverUrl,
    qaBeatsUrl,
  });

  const pub = await callNostaToolkit<{
    artifact?: { id?: string };
    artifactUrl?: string;
    url?: string;
  }>("artifacts", "publish", {
    method: "POST",
    body: {
      typeKey: "flow_page",
      ticket,
      name: `deliverable-v${params.version}`,
      title: formatNostaFlowName(params.brandName, params.title, params.version, 80),
      stepId: "vision_qa",
      slot: "ship",
      flowId: params.flowId,
      html,
    },
  });
  if (!pub.ok) {
    const detail = `artifacts/publish failed (${pub.status}): ${pub.error}`;
    console.warn(`[nosta] ${detail}`);
    params.onError?.(detail);
    return null;
  }
  const artId = pub.data?.artifact?.id;
  const artifactUrl =
    pub.data?.artifactUrl ||
    pub.data?.url ||
    (artId ? `${DEFAULT_NOSTA_PUBLIC_URL}/artifacts/item/${encodeURIComponent(artId)}` : `${DEFAULT_NOSTA_PUBLIC_URL}/flows/${encodeURIComponent(params.flowId)}`);
  return { artifactUrl };
}
