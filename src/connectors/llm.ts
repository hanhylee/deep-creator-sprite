import fs from "node:fs/promises";
import path from "node:path";
import { findConnector, gatewayFetch } from "./gateway.ts";
import { runProc } from "../media/assembler.ts";

export type EngineId = "openrouter" | "claude" | "codex" | "gemini";

export interface EngineSettings {
  engine: EngineId;
  openrouterModel: string;
}

export interface EngineStatus {
  id: EngineId;
  label: string;
  kind: "subscription-cli" | "sprite-connector";
  available: boolean;
  detail: string;
}

const DATA_ROOT = path.resolve(
  process.env.DATA_ROOT || path.join(process.cwd(), "data"),
);
const SETTINGS_FILE = path.join(DATA_ROOT, "settings.json");

const DEFAULT_SETTINGS: EngineSettings = {
  engine: (process.env.CREATOR_ENGINE as EngineId) || "openrouter",
  openrouterModel: process.env.CREATOR_LLM_MODEL || "openai/gpt-4.1-mini",
};

export async function getEngineSettings(): Promise<EngineSettings> {
  try {
    const raw = await fs.readFile(SETTINGS_FILE, "utf-8");
    const parsed = JSON.parse(raw) as Partial<EngineSettings>;
    return {
      engine: parsed.engine || DEFAULT_SETTINGS.engine,
      openrouterModel: parsed.openrouterModel || DEFAULT_SETTINGS.openrouterModel,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveEngineSettings(
  patch: Partial<EngineSettings>,
): Promise<EngineSettings> {
  const cur = await getEngineSettings();
  const next: EngineSettings = {
    engine: patch.engine ?? cur.engine,
    openrouterModel: patch.openrouterModel ?? cur.openrouterModel,
  };
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.writeFile(SETTINGS_FILE, JSON.stringify(next, null, 2) + "\n", "utf-8");
  return next;
}

async function whichBin(name: string): Promise<string | null> {
  const res = await runProc("which", [name]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

export async function detectEngines(): Promise<{
  active: EngineSettings;
  engines: EngineStatus[];
}> {
  const active = await getEngineSettings();
  const [claudeBin, codexBin, geminiBin, orConn, claudeConn, geminiConn] =
    await Promise.all([
      whichBin("claude"),
      whichBin("codex"),
      whichBin("gemini"),
      findConnector("openrouter").catch(() => null),
      findConnector("claude").catch(() => null),
      findConnector("gemini").catch(() => null),
    ]);

  const engines: EngineStatus[] = [
    {
      id: "claude",
      label: "Claude Code",
      kind: claudeConn ? "sprite-connector" : "subscription-cli",
      available: Boolean(claudeBin || claudeConn),
      detail: claudeConn
        ? `Claude Connector (${claudeConn.id})`
        : claudeBin
          ? `Preinstalled CLI (${claudeBin}) — sign in with 'claude login'`
          : "Not installed",
    },
    {
      id: "codex",
      label: "Codex",
      kind: "subscription-cli",
      available: Boolean(codexBin),
      detail: codexBin
        ? `Preinstalled CLI (${codexBin}) — sign in with 'codex login'`
        : "Not installed",
    },
    {
      id: "gemini",
      label: "Gemini CLI",
      kind: geminiConn ? "sprite-connector" : "subscription-cli",
      available: Boolean(geminiBin || geminiConn),
      detail: geminiConn
        ? `Gemini Connector (${geminiConn.id})`
        : geminiBin
          ? `Preinstalled CLI (${geminiBin}) — sign in with 'gemini'`
          : "Not installed",
    },
    {
      id: "openrouter",
      label: "OpenRouter Connector",
      kind: "sprite-connector",
      available: Boolean(orConn),
      detail: orConn
        ? `Zero-secret Gateway (${active.openrouterModel})`
        : "Connect OpenRouter in Fly Dashboard",
    },
  ];

  return { active, engines };
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface UnifiedChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
}

async function runCliEngine(
  engine: "claude" | "codex" | "gemini",
  messages: UnifiedChatMessage[],
): Promise<{ text: string; model: string }> {
  const prompt = messages
    .map(
      (m) =>
        `[${m.role.toUpperCase()}]\n${typeof m.content === "string" ? m.content : m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")}`,
    )
    .join("\n\n");

  const args =
    engine === "claude"
      ? ["-p", prompt, "--output-format", "text"]
      : engine === "codex"
        ? ["exec", prompt]
        : ["-p", prompt];

  const proc = await runProc(engine, args);
  if (proc.code !== 0 || !proc.stdout.trim()) {
    throw new Error(
      `${engine} CLI returned exit ${proc.code}: ${(proc.stderr || proc.stdout).slice(0, 260)}`,
    );
  }
  return { text: proc.stdout.trim(), model: `sprite-cli:${engine}` };
}

/**
 * Unified chat completion across Claude Code, Codex, Gemini CLI, and OpenRouter Connector.
 * - Text requests honor the selected engine (falling back cleanly to OpenRouter Connector if a CLI isn't signed in yet).
 * - Vision requests (image_url parts) route through OpenRouter Connector for reliable multimodal QA.
 */
export async function unifiedChat(params: {
  engineOverride?: EngineId;
  model?: string;
  messages: UnifiedChatMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormatJson?: boolean;
}): Promise<{ text: string; model: string; usage?: Record<string, unknown> }> {
  const settings = await getEngineSettings();
  const engine = params.engineOverride || settings.engine;
  const hasImages = params.messages.some((m) => Array.isArray(m.content));

  if (!hasImages && (engine === "claude" || engine === "codex" || engine === "gemini")) {
    try {
      return await runCliEngine(engine, params.messages);
    } catch (cliErr) {
      const orConn = await findConnector("openrouter").catch(() => null);
      if (!orConn) throw cliErr;
      // Graceful fallback to OpenRouter Connector if the selected CLI isn't signed in yet
    }
  }

  const model = params.model || settings.openrouterModel || "openai/gpt-4.1-mini";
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
    throw new Error(`OpenRouter connector error (${res.status}): ${await res.text()}`);
  }
  const json = (await res.json()) as {
    model?: string;
    usage?: Record<string, unknown>;
    choices?: Array<{ message?: { content?: string } }>;
  };
  return {
    text: json.choices?.[0]?.message?.content ?? "",
    model: json.model ?? model,
    usage: json.usage,
  };
}
