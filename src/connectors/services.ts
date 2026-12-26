import fs from "node:fs/promises";
import path from "node:path";
import { findConnector, gatewayFetch } from "./gateway.ts";

export interface WordTimestamp {
  text: string;
  startMs: number;
  endMs: number;
  confidence?: number;
}

export interface ExaSearchResult {
  title: string;
  url: string;
  publishedDate?: string;
  text?: string;
  highlights?: string[];
}

export interface EpisodeMemoryRecord {
  id: string;
  personaId: string;
  slug: string;
  date: string;
  title: string;
  topic: string;
  framing: string;
  outfit: string;
  tone: string;
  summary: string;
  score?: number;
}

/**
 * Exa Connector — live local news, trends, & verified public-record research.
 */
export async function searchExa(
  query: string,
  numResults = 5,
): Promise<ExaSearchResult[]> {
  const res = await gatewayFetch("exa", "/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      numResults,
      type: "auto",
      contents: {
        text: { maxCharacters: 1200 },
        highlights: { numSentences: 3 },
      },
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    throw new Error(`Exa connector error (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { results?: ExaSearchResult[] };
  return data.results ?? [];
}

/**
 * OpenRouter Connector — LLM scripting, Cast Profile authoring, in-character replies, and Vision QA.
 * Also supports zero-API-cost subscription CLIs preinstalled on Fly Sprites (`claude`, `codex`, `gemini`)
 * when CREATOR_LLM_BACKEND=cli is set (for text prompts; vision calls still route through OpenRouter).
 */
export async function openRouterChat(params: {
  model?: string;
  messages: Array<{
    role: "system" | "user" | "assistant";
    content:
      | string
      | Array<
          | { type: "text"; text: string }
          | { type: "image_url"; image_url: { url: string } }
        >;
  }>;
  temperature?: number;
  maxTokens?: number;
  responseFormatJson?: boolean;
}): Promise<{ text: string; model: string; usage?: Record<string, unknown> }> {
  const hasImages = params.messages.some((m) => Array.isArray(m.content));
  if (process.env.CREATOR_LLM_BACKEND === "cli" && !hasImages) {
    const cliBin = process.env.CREATOR_CLI_BIN || "gemini";
    const promptText = params.messages
      .map((m) => `[${m.role.toUpperCase()}]\n${typeof m.content === "string" ? m.content : ""}`)
      .join("\n\n");
    const cliArgs =
      cliBin === "claude"
        ? ["-p", promptText]
        : cliBin === "codex"
          ? ["exec", promptText]
          : ["-p", promptText];
    const proc = Bun.spawn([cliBin, ...cliArgs], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code === 0 && out.trim()) {
      return { text: out.trim(), model: `sprite-cli:${cliBin}` };
    }
  }

  const model =
    params.model ||
    process.env.CREATOR_LLM_MODEL ||
    "openai/gpt-4.1-mini";

  const body: Record<string, unknown> = {
    model,
    messages: params.messages,
    temperature: params.temperature ?? 0.6,
    max_tokens: params.maxTokens ?? 2200,
  };
  if (params.responseFormatJson) {
    body.response_format = { type: "json_object" };
  }

  const res = await gatewayFetch("openrouter", "/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "HTTP-Referer": "https://fly.io/hackmas/",
      "X-Title": "deep-creator-sprite",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    throw new Error(
      `OpenRouter connector error (${res.status}): ${await res.text()}`,
    );
  }
  const json = (await res.json()) as {
    model?: string;
    usage?: Record<string, unknown>;
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content ?? "";
  return { text, model: json.model ?? model, usage: json.usage };
}

/**
 * Deepgram Connector (STT) — Linux-native word-level timestamps replacing macOS apple-transcribe.
 */
export async function transcribeWithDeepgram(
  audioPath: string,
  mimeType = "audio/wav",
): Promise<{ transcript: string; words: WordTimestamp[] }> {
  const bytes = await fs.readFile(audioPath);
  const res = await gatewayFetch(
    "deepgram",
    "/v1/listen?model=nova-3&smart_format=true&punctuate=true",
    {
      method: "POST",
      headers: { "Content-Type": mimeType },
      body: bytes,
      signal: AbortSignal.timeout(90_000),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Deepgram STT connector error (${res.status}): ${await res.text()}`,
    );
  }
  const data = (await res.json()) as {
    results?: {
      channels?: Array<{
        alternatives?: Array<{
          transcript?: string;
          words?: Array<{
            word: string;
            punctuated_word?: string;
            start: number;
            end: number;
            confidence?: number;
          }>;
        }>;
      }>;
    };
  };
  const alt = data.results?.channels?.[0]?.alternatives?.[0];
  const words: WordTimestamp[] = (alt?.words ?? []).map((w) => ({
    text: (w.punctuated_word || w.word || "").trim(),
    startMs: Math.round(w.start * 1000),
    endMs: Math.round(w.end * 1000),
    confidence: w.confidence,
  }));
  return {
    transcript: alt?.transcript ?? "",
    words: words.filter((w) => w.text.length > 0),
  };
}

/**
 * Deepgram Connector (TTS) — Aura-2 voice synthesis for rapid scratch-track / demo episodes.
 */
export async function synthesizeSpeechDeepgram(
  text: string,
  outWavPath: string,
  voiceModel = "aura-2-thalia-en",
): Promise<string> {
  const res = await gatewayFetch(
    "deepgram",
    `/v1/speak?model=${encodeURIComponent(voiceModel)}&encoding=linear16&sample_rate=48000&container=wav`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(45_000),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Deepgram TTS connector error (${res.status}): ${await res.text()}`,
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.mkdir(path.dirname(outWavPath), { recursive: true });
  await fs.writeFile(outWavPath, buf);
  return outWavPath;
}

/**
 * Pinecone Connector — Semantic episode continuity memory (anti-repeat + callback recall).
 * Uses Pinecone's hosted inference + serverless index via the Sprites gateway.
 */
const DEFAULT_PINECONE_INDEX =
  process.env.PINECONE_INDEX_NAME || "creator-memory";
const EMBED_DIM = 1024;

export async function embedTextPinecone(
  texts: string[],
  inputType: "passage" | "query" = "passage",
): Promise<number[][]> {
  const res = await gatewayFetch("pinecone", "/embed", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Pinecone-API-Version": "2025-04",
    },
    body: JSON.stringify({
      model: "llama-text-embed-v2",
      parameters: { input_type: inputType, truncate: "END" },
      inputs: texts.map((t) => ({ text: t })),
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    throw new Error(
      `Pinecone embed error (${res.status}): ${await res.text()}`,
    );
  }
  const data = (await res.json()) as {
    data?: Array<{ values?: number[] }>;
  };
  return (data.data ?? []).map((row) => row.values ?? []);
}

export async function listPineconeIndexes(): Promise<
  Array<{ name: string; host?: string; status?: { ready?: boolean } }>
> {
  const res = await gatewayFetch("pinecone", "/indexes", {
    headers: { "X-Pinecone-API-Version": "2025-04" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(
      `Pinecone list indexes error (${res.status}): ${await res.text()}`,
    );
  }
  const data = (await res.json()) as {
    indexes?: Array<{ name: string; host?: string; status?: { ready?: boolean } }>;
  };
  return data.indexes ?? [];
}

export async function ensurePineconeIndex(
  indexName = DEFAULT_PINECONE_INDEX,
): Promise<{ name: string; host?: string; created: boolean }> {
  const indexes = await listPineconeIndexes();
  const existing = indexes.find((i) => i.name === indexName);
  if (existing) {
    return { name: existing.name, host: existing.host, created: false };
  }
  const res = await gatewayFetch("pinecone", "/indexes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Pinecone-API-Version": "2025-04",
    },
    body: JSON.stringify({
      name: indexName,
      dimension: EMBED_DIM,
      metric: "cosine",
      spec: {
        serverless: { cloud: "aws", region: "us-east-1" },
      },
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    throw new Error(
      `Pinecone create index error (${res.status}): ${await res.text()}`,
    );
  }
  const created = (await res.json()) as { name?: string; host?: string };
  return { name: created.name ?? indexName, host: created.host, created: true };
}

export async function upsertEpisodeMemory(
  record: EpisodeMemoryRecord,
  indexName = DEFAULT_PINECONE_INDEX,
): Promise<{ syncedToPinecone: boolean; detail: string }> {
  const conn = await findConnector("pinecone");
  if (!conn) {
    return { syncedToPinecone: false, detail: "Pinecone connector not attached" };
  }
  try {
    await ensurePineconeIndex(indexName);
    const [vector] = await embedTextPinecone(
      [
        `${record.title}. Topic: ${record.topic}. Framing: ${record.framing}. Outfit: ${record.outfit}. Tone: ${record.tone}. ${record.summary}`,
      ],
      "passage",
    );
    if (!vector || vector.length === 0) {
      return { syncedToPinecone: false, detail: "Empty embedding returned" };
    }
    const res = await gatewayFetch(
      "pinecone",
      `/indexes/${encodeURIComponent(indexName)}/vectors/upsert`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pinecone-API-Version": "2025-04",
        },
        body: JSON.stringify({
          namespace: record.personaId,
          vectors: [
            {
              id: record.id,
              values: vector,
              metadata: {
                personaId: record.personaId,
                slug: record.slug,
                date: record.date,
                title: record.title,
                topic: record.topic,
                framing: record.framing,
                outfit: record.outfit,
                tone: record.tone,
                summary: record.summary.slice(0, 600),
              },
            },
          ],
        }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) {
      return {
        syncedToPinecone: false,
        detail: `Pinecone upsert HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      };
    }
    return { syncedToPinecone: true, detail: `Upserted ${record.id} into ${indexName}` };
  } catch (err) {
    return {
      syncedToPinecone: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function queryEpisodeMemory(
  personaId: string,
  queryText: string,
  topK = 5,
  indexName = DEFAULT_PINECONE_INDEX,
): Promise<{ source: "pinecone" | "local"; matches: EpisodeMemoryRecord[] }> {
  const conn = await findConnector("pinecone");
  if (!conn) return { source: "local", matches: [] };
  try {
    const [vector] = await embedTextPinecone([queryText], "query");
    if (!vector?.length) return { source: "local", matches: [] };
    const res = await gatewayFetch(
      "pinecone",
      `/indexes/${encodeURIComponent(indexName)}/query`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pinecone-API-Version": "2025-04",
        },
        body: JSON.stringify({
          namespace: personaId,
          vector,
          topK,
          includeMetadata: true,
        }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) return { source: "local", matches: [] };
    const data = (await res.json()) as {
      matches?: Array<{
        id: string;
        score?: number;
        metadata?: Record<string, string>;
      }>;
    };
    const matches: EpisodeMemoryRecord[] = (data.matches ?? []).map((m) => ({
      id: m.id,
      personaId: m.metadata?.personaId ?? personaId,
      slug: m.metadata?.slug ?? m.id,
      date: m.metadata?.date ?? "",
      title: m.metadata?.title ?? "",
      topic: m.metadata?.topic ?? "",
      framing: m.metadata?.framing ?? "",
      outfit: m.metadata?.outfit ?? "",
      tone: m.metadata?.tone ?? "",
      summary: m.metadata?.summary ?? "",
      score: m.score,
    }));
    return { source: "pinecone", matches };
  } catch {
    return { source: "local", matches: [] };
  }
}

/**
 * GitHub Connector — inspect authenticated user and sync episode manifests/logs.
 */
export async function getGitHubUser(): Promise<{
  login: string;
  name?: string;
  html_url?: string;
} | null> {
  const conn = await findConnector("github");
  if (!conn) return null;
  const res = await gatewayFetch("github", "/user", {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) return null;
  return (await res.json()) as { login: string; name?: string; html_url?: string };
}

export async function commitEpisodeLogToGitHub(params: {
  owner: string;
  repo: string;
  filePath: string;
  content: string;
  message: string;
  branch?: string;
}): Promise<{ ok: boolean; htmlUrl?: string; detail: string }> {
  const conn = await findConnector("github");
  if (!conn) return { ok: false, detail: "GitHub connector not attached" };

  const branch = params.branch || "main";
  const apiPath = `/repos/${params.owner}/${params.repo}/contents/${params.filePath}`;
  let existingSha: string | undefined;

  const getRes = await gatewayFetch(
    "github",
    `${apiPath}?ref=${encodeURIComponent(branch)}`,
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (getRes.ok) {
    const existing = (await getRes.json()) as { sha?: string };
    existingSha = existing.sha;
  }

  const putRes = await gatewayFetch("github", apiPath, {
    method: "PUT",
    headers: {
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: params.message,
      content: Buffer.from(params.content, "utf-8").toString("base64"),
      branch,
      ...(existingSha ? { sha: existingSha } : {}),
    }),
  });
  if (!putRes.ok) {
    return {
      ok: false,
      detail: `GitHub PUT failed (${putRes.status}): ${(await putRes.text()).slice(0, 200)}`,
    };
  }
  const putJson = (await putRes.json()) as {
    content?: { html_url?: string };
  };
  return {
    ok: true,
    htmlUrl: putJson.content?.html_url,
    detail: `Committed ${params.filePath} to ${params.owner}/${params.repo}@${branch}`,
  };
}

/**
 * Box Connector (optional, auto-enabled if connected) — uploads finished episode bundle to Box.
 */
export async function uploadEpisodeToBox(
  episodeSlug: string,
  filePaths: string[],
): Promise<{ ok: boolean; uploaded: string[]; detail: string }> {
  const conn = await findConnector("box");
  if (!conn) {
    return {
      ok: false,
      uploaded: [],
      detail: "Box connector not attached (connect Box OAuth in Fly Dashboard to enable automatic export)",
    };
  }
  const uploaded: string[] = [];
  const folderRes = await gatewayFetch("box", "/2.0/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `deep-creator-${episodeSlug}`,
      parent: { id: "0" },
    }),
  });
  let folderId = "0";
  if (folderRes.ok) {
    const f = (await folderRes.json()) as { id?: string };
    folderId = f.id ?? "0";
  } else if (folderRes.status === 409) {
    const conflict = (await folderRes.json()) as {
      context_info?: { conflicts?: Array<{ id?: string }> };
    };
    folderId = conflict.context_info?.conflicts?.[0]?.id ?? "0";
  }

  for (const fp of filePaths) {
    const name = path.basename(fp);
    const bytes = await fs.readFile(fp);
    const form = new FormData();
    form.append(
      "attributes",
      JSON.stringify({ name, parent: { id: folderId } }),
    );
    form.append("file", new Blob([bytes]), name);
    const up = await gatewayFetch("box", "/api/2.0/files/content", {
      method: "POST",
      body: form,
    });
    if (up.ok || up.status === 409) {
      uploaded.push(name);
    }
  }
  return {
    ok: uploaded.length > 0,
    uploaded,
    detail: `Uploaded ${uploaded.length}/${filePaths.length} files to Box folder ${folderId}`,
  };
}

/**
 * Buffer Custom Connector (optional) — checks Buffer custom_api connectivity.
 */
export async function checkBufferConnector(): Promise<{
  connected: boolean;
  detail: string;
}> {
  const conn = await findConnector("custom_api", "buffer");
  if (!conn) return { connected: false, detail: "Buffer custom_api connector not attached" };
  return {
    connected: true,
    detail: `Buffer custom connector ready (${conn.id})`,
  };
}
