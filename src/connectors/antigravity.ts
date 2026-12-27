import fs from "node:fs/promises";
import path from "node:path";

export type BrainDriver = "antigravity" | "openrouter";

export const DEFAULT_ANTIGRAVITY_BIN =
  process.env.ANTIGRAVITY_BINARY_PATH || "/usr/local/lib/nosta-agy/antigravity";

export const DEFAULT_ANTIGRAVITY_HOME =
  process.env.ANTIGRAVITY_HOME || "/home/sprite/.gemini-creator";

export const ANTIGRAVITY_QUOTA_BANNER_MAX_CHARS = 500;
export const ANTIGRAVITY_QUOTA_BANNER_RE =
  /^(?:⚠️?|⚠|\[\s*warning\s*\]|error\s*:)?\s*(?:(?:individual|account|model|daily|weekly|monthly|free|subscription)?\s*(?:quota|usage[_ -]?limit|rate[_ -]?limit)\s+(?:reached|exceeded|exhausted)|you(?:'ve| have)\s+reached\s+your\s+[^\n.]*(?:quota|limit)|resource[_ -]?exhausted\b)/i;
export const ANTIGRAVITY_QUOTA_STOP_REASON_RE =
  /(?:quota|rate[_ -]?limit|resource[_ -]?exhausted|usage[_ -]?limit)/i;

const ALLOWED_ACP_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "TMPDIR",
  "NODE_ENV",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "GEMINI_CLI_HOME",
  "ANTIGRAVITY_HOME",
]);

/**
 * Minimal explicit env allowlist for the ACP subprocess so sensitive Sprite secrets
 * (OWNER_TOKEN, SESSION_SIGNING_SECRET, SPRITE_GATEWAY_SECRET, etc.) are never inherited.
 */
export function buildSanitizedAcpEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  opts?: { home?: string; tmpDir?: string; sslCertFile?: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ALLOWED_ACP_ENV_KEYS) {
    const val = baseEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (opts?.home) env.GEMINI_HOME = opts.home;
  if (opts?.tmpDir) env.TMPDIR = opts.tmpDir;
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  env.PYTHONUNBUFFERED = "1";
  env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  if (opts?.sslCertFile) env.SSL_CERT_FILE = opts.sslCertFile;
  return env;
}

function getDataRoot(): string {
  return path.resolve(process.env.DATA_ROOT || path.join(process.cwd(), "data"));
}

export async function getActiveBrainDriver(): Promise<BrainDriver> {
  const fromEnv = (process.env.CREATOR_BRAIN_DRIVER || "").trim().toLowerCase();
  if (fromEnv === "antigravity" || fromEnv === "openrouter") return fromEnv;

  try {
    const raw = (
      await fs.readFile(path.join(getDataRoot(), ".brain-driver"), "utf-8")
    )
      .trim()
      .toLowerCase();
    if (raw === "antigravity" || raw === "openrouter") return raw;
  } catch {}
  return "openrouter";
}

export async function setActiveBrainDriver(driver: BrainDriver): Promise<BrainDriver> {
  const root = getDataRoot();
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, ".brain-driver"), driver + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  return driver;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function getAntigravityStatus(): Promise<{
  binaryInstalled: boolean;
  authenticated: boolean;
  binaryPath: string;
  homeDir: string;
  model: string;
}> {
  const bin = DEFAULT_ANTIGRAVITY_BIN;
  const home = DEFAULT_ANTIGRAVITY_HOME;
  const [binaryInstalled, authenticated] = await Promise.all([
    fileExists(bin),
    fileExists(path.join(home, "antigravity-acp", "antigravity-oauth-token")),
  ]);
  return {
    binaryInstalled,
    authenticated,
    binaryPath: bin,
    homeDir: home,
    model: process.env.ANTIGRAVITY_MODEL || "gemini-4-neon",
  };
}

export function isAntigravityQuotaFailure(input: {
  response: string;
  usage?: unknown;
  stopReason?: unknown;
}): boolean {
  const stopReason =
    typeof input.stopReason === "string" ? input.stopReason.trim() : "";
  if (stopReason.length > 0 && ANTIGRAVITY_QUOTA_STOP_REASON_RE.test(stopReason)) {
    return true;
  }
  const trimmed = (input.response || "").trim();
  if (!trimmed || trimmed.length > ANTIGRAVITY_QUOTA_BANNER_MAX_CHARS) {
    return false;
  }
  const isErrorStop = stopReason.toLowerCase() === "error";
  if (input.usage != null && !isErrorStop) return false;
  return ANTIGRAVITY_QUOTA_BANNER_RE.test(trimmed);
}

export interface AntigravityAcpResult {
  ok: boolean;
  text: string;
  model: string;
  rateLimited?: boolean;
  error?: string;
  promptTokens?: number;
  completionTokens?: number;
}

/**
 * Runs a single isolated prompt turn against the local Antigravity CLI over ACP
 * (matching Nosta's sandbox driver: `fs: false`, `terminal: false`, `mcpServers: []`,
 * file-backed personal OAuth stored 0600 inside `homeDir/antigravity-acp`).
 */
export async function callAntigravityAcp(params: {
  prompt: string;
  model?: string;
  effort?: "low" | "medium" | "high";
  timeoutMs?: number;
}): Promise<AntigravityAcpResult> {
  const status = await getAntigravityStatus();
  if (!status.binaryInstalled || !status.authenticated) {
    return {
      ok: false,
      text: "",
      model: params.model || status.model,
      error: !status.binaryInstalled
        ? "antigravity_binary_missing"
        : "antigravity_not_authenticated",
    };
  }

  const home = status.homeDir;
  const acpDir = path.join(home, "antigravity-acp");
  const tmpDir = path.join(acpDir, "tmp");
  await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });

  const sslCertFile = (await fileExists("/etc/ssl/certs/ca-certificates.crt"))
    ? "/etc/ssl/certs/ca-certificates.crt"
    : undefined;
  const env = buildSanitizedAcpEnv(process.env, {
    home,
    tmpDir,
    sslCertFile,
  });

  const proc = Bun.spawn(
    [
      status.binaryPath,
      "acp",
      "--gemini-dir",
      home,
      "--app-data-dir",
      "antigravity-acp",
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    },
  );

  const timeoutMs = params.timeoutMs ?? 90_000;
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);

  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";

  const send = (m: Record<string, unknown>) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  };

  async function nextLine(): Promise<string | null> {
    while (true) {
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buf += dec.decode(value, { stream: true });
    }
  }

  async function rpc(id: number, method: string, rpcParams: Record<string, unknown>) {
    send({ id, method, params: rpcParams });
    const chunks: string[] = [];
    let usage: Record<string, unknown> | null = null;
    while (true) {
      const line = await nextLine();
      if (line === null) {
        return { msg: { error: { message: "eof" } } as Record<string, unknown>, text: chunks.join(""), usage };
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const msg = parsed as Record<string, unknown>;
      if (msg.method === "session/update") {
        const upd = (msg.params as Record<string, unknown> | undefined)?.update as
          | Record<string, unknown>
          | undefined;
        const content = upd?.content as Record<string, unknown> | undefined;
        if (upd?.sessionUpdate === "agent_message_chunk" && content?.text) {
          chunks.push(String(content.text));
        }
        if (upd?.usage && typeof upd.usage === "object") {
          usage = upd.usage as Record<string, unknown>;
        }
      } else if (msg.id !== undefined && typeof msg.method === "string") {
        // Deny any unexpected permission prompts since pure LLM reasoning needs no tools
        if (msg.method === "session/request_permission") {
          send({ id: msg.id, result: { outcome: { outcome: "cancelled" } } });
        } else {
          send({ id: msg.id, error: { code: -32601, message: "unsupported_client_method" } });
        }
      } else if (msg.id === id) {
        const resObj = msg.result as Record<string, unknown> | undefined;
        return {
          msg,
          text: chunks.join(""),
          usage: (resObj?.usage ?? resObj?.usageMetadata ?? usage) as Record<string, unknown> | null,
        };
      }
    }
  }

  const requestedModel = (params.model || status.model || "").trim();
  const requestedEffort = params.effort || "medium";

  try {
    const r1 = await rpc(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "deep-creator-sprite", title: "Deep Creator Sprite", version: "1.0.0" },
    });
    if (r1.msg.error) {
      return { ok: false, text: "", model: requestedModel, error: JSON.stringify(r1.msg.error) };
    }

    const rAuth = await rpc(2, "authenticate", { methodId: "oauth-personal" });
    if (rAuth.msg.error) {
      return { ok: false, text: "", model: requestedModel, error: JSON.stringify(rAuth.msg.error) };
    }

    const rNew = await rpc(3, "session/new", { cwd: tmpDir, mcpServers: [] });
    if (rNew.msg.error) {
      return { ok: false, text: "", model: requestedModel, error: JSON.stringify(rNew.msg.error) };
    }
    const newRes = rNew.msg.result as Record<string, unknown> | undefined;
    const sid = String(newRes?.sessionId || "");
    if (!sid) {
      return { ok: false, text: "", model: requestedModel, error: "missing_session_id" };
    }

    let cfgOpts = Array.isArray(newRes?.configOptions)
      ? (newRes.configOptions as Array<Record<string, unknown>>)
      : [];
    const modelOpt = cfgOpts.find((o) => o.id === "model" || o.category === "model");
    let activeModel = requestedModel || "antigravity";

    if (requestedModel && modelOpt) {
      const rModel = await rpc(4, "session/set_config_option", {
        sessionId: sid,
        configId: String(modelOpt.id),
        value: requestedModel,
      });
      const mRes = rModel.msg.result as Record<string, unknown> | undefined;
      if (Array.isArray(mRes?.configOptions)) {
        cfgOpts = mRes.configOptions as Array<Record<string, unknown>>;
      }
    }

    const effortOpt = cfgOpts.find((o) => o.id === "thought_level" || o.category === "thought_level");
    if (requestedEffort && effortOpt) {
      await rpc(5, "session/set_config_option", {
        sessionId: sid,
        configId: String(effortOpt.id),
        value: requestedEffort,
      }).catch(() => {});
    }

    const rPrompt = await rpc(6, "session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: params.prompt }],
    });
    if (rPrompt.msg.error) {
      return { ok: false, text: "", model: activeModel, error: JSON.stringify(rPrompt.msg.error) };
    }

    const promptRes = rPrompt.msg.result as Record<string, unknown> | undefined;
    const stopReason = typeof promptRes?.stopReason === "string" ? promptRes.stopReason : "";
    const text = rPrompt.text.trim();

    if (isAntigravityQuotaFailure({ response: text, usage: rPrompt.usage, stopReason })) {
      return {
        ok: false,
        text,
        model: activeModel,
        rateLimited: true,
        error: text || `antigravity_quota_${stopReason}`,
      };
    }

    const usageObj = rPrompt.usage ?? {};
    const promptTokens = Number(
      usageObj.inputTokens ?? usageObj.promptTokenCount ?? usageObj.prompt_tokens ?? Math.ceil(params.prompt.length / 4),
    );
    const completionTokens = Number(
      usageObj.outputTokens ?? usageObj.candidatesTokenCount ?? usageObj.completion_tokens ?? Math.ceil(text.length / 4),
    );

    return {
      ok: true,
      text,
      model: activeModel,
      promptTokens: Number.isFinite(promptTokens) ? promptTokens : undefined,
      completionTokens: Number.isFinite(completionTokens) ? completionTokens : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      text: "",
      model: requestedModel,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    try {
      proc.kill();
    } catch {}
  }
}

export interface ParsedAcpToolTurn {
  reply: string;
  toolCalls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

/**
 * Parses a JSON envelope returned by an ACP turn when tool declarations were supplied.
 * Accepts `{ "reply": "...", "tool_calls": [ { "name": "...", "arguments": {...} } ] }`
 * or falls back cleanly to treating plain text as a direct conversational reply.
 */
export function parseAcpToolEnvelope(raw: string): ParsedAcpToolTurn {
  const trimmed = (raw || "").trim();
  const s = trimmed.indexOf("{");
  const e = trimmed.lastIndexOf("}");
  if (s !== -1 && e > s) {
    try {
      const parsed = JSON.parse(trimmed.slice(s, e + 1)) as {
        reply?: unknown;
        tool_calls?: Array<{ name?: unknown; arguments?: unknown }>;
      };
      const calls = Array.isArray(parsed.tool_calls)
        ? parsed.tool_calls
            .filter((tc) => typeof tc?.name === "string" && tc.name.trim().length > 0)
            .map((tc, idx) => ({
              id: `acp_tc_${idx + 1}_${Date.now().toString(36)}`,
              type: "function" as const,
              function: {
                name: String(tc.name).trim(),
                arguments:
                  typeof tc.arguments === "string"
                    ? tc.arguments
                    : JSON.stringify(tc.arguments ?? {}),
              },
            }))
        : [];
      if (calls.length > 0 || typeof parsed.reply === "string") {
        return {
          reply: typeof parsed.reply === "string" ? parsed.reply.trim() : "",
          toolCalls: calls,
        };
      }
    } catch {}
  }
  return { reply: trimmed, toolCalls: [] };
}
