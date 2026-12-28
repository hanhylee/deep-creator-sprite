import fs from "node:fs/promises";
import path from "node:path";
import { findConnector, gatewayFetch } from "../connectors/gateway.ts";

export type ExecutionMode = "local_pipeline" | "nosta_workflow";
export type ARollProvider = "still_tts" | "external_clips" | "custom_api_video";
export type BRollProvider =
  | "static_sections"
  | "scrolling_video"
  | "external_broll"
  | "none";
export type CaptionProvider = "deepgram_kinetic" | "none";
export type AudioMasterMode = "broadcast_loudnorm" | "passthrough";
export type QaGateMode = "vision_and_audio" | "audio_only" | "none";

export interface ProductionConfig {
  execution: {
    mode: ExecutionMode;
    nostaDefinition?: string;
    nostaWorkspace: string;
  };
  aRoll: {
    provider: ARollProvider;
    connectorHint?: string;
  };
  bRoll: {
    provider: BRollProvider;
    maxSections: number;
    durationSec: number;
  };
  captions: {
    provider: CaptionProvider;
    captionY: number;
  };
  audio: {
    master: AudioMasterMode;
    ambientDb: number | null;
    crossfadeSec: number;
  };
  qa: {
    gate: QaGateMode;
  };
  delivery: {
    nostaSync: boolean;
    boxExport: boolean;
  };
}

export interface PartialProductionConfig {
  execution?: Partial<ProductionConfig["execution"]>;
  aRoll?: Partial<ProductionConfig["aRoll"]>;
  bRoll?: Partial<ProductionConfig["bRoll"]>;
  captions?: Partial<ProductionConfig["captions"]>;
  audio?: Partial<ProductionConfig["audio"]>;
  qa?: Partial<ProductionConfig["qa"]>;
  delivery?: Partial<ProductionConfig["delivery"]>;
}

export const DEFAULT_PRODUCTION_CONFIG: ProductionConfig = {
  execution: {
    mode: "local_pipeline",
    nostaWorkspace: "creator-studio",
  },
  aRoll: {
    provider: "still_tts",
  },
  bRoll: {
    provider: "static_sections",
    maxSections: 3,
    durationSec: 3.6,
  },
  captions: {
    provider: "deepgram_kinetic",
    captionY: 1220,
  },
  audio: {
    master: "broadcast_loudnorm",
    ambientDb: -36.0,
    crossfadeSec: 0.08,
  },
  qa: {
    gate: "vision_and_audio",
  },
  delivery: {
    nostaSync: true,
    boxExport: true,
  },
};

const VALID_EXECUTION: ExecutionMode[] = ["local_pipeline", "nosta_workflow"];
const VALID_AROLL: ARollProvider[] = ["still_tts", "external_clips", "custom_api_video"];
const VALID_BROLL: BRollProvider[] = [
  "static_sections",
  "scrolling_video",
  "external_broll",
  "none",
];
const VALID_CAPTIONS: CaptionProvider[] = ["deepgram_kinetic", "none"];
const VALID_AUDIO: AudioMasterMode[] = ["broadcast_loudnorm", "passthrough"];
const VALID_QA: QaGateMode[] = ["vision_and_audio", "audio_only", "none"];

function pickEnum<T extends string>(val: unknown, allowed: readonly T[], fallback: T): T {
  return typeof val === "string" && (allowed as readonly string[]).includes(val)
    ? (val as T)
    : fallback;
}

function pickBoundedNumber(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

/**
 * Composes multiple partial production configuration layers cleanly from lowest to highest
 * priority while validating every enum and numeric bound.
 */
export function mergeProductionConfig(
  ...layers: Array<PartialProductionConfig | null | undefined>
): ProductionConfig {
  const out: ProductionConfig = {
    execution: { ...DEFAULT_PRODUCTION_CONFIG.execution },
    aRoll: { ...DEFAULT_PRODUCTION_CONFIG.aRoll },
    bRoll: { ...DEFAULT_PRODUCTION_CONFIG.bRoll },
    captions: { ...DEFAULT_PRODUCTION_CONFIG.captions },
    audio: { ...DEFAULT_PRODUCTION_CONFIG.audio },
    qa: { ...DEFAULT_PRODUCTION_CONFIG.qa },
    delivery: { ...DEFAULT_PRODUCTION_CONFIG.delivery },
  };

  for (const layer of layers) {
    if (!layer || typeof layer !== "object") continue;
    if (layer.execution) {
      out.execution.mode = pickEnum(layer.execution.mode, VALID_EXECUTION, out.execution.mode);
      if (typeof layer.execution.nostaDefinition === "string") {
        const clean = layer.execution.nostaDefinition.trim();
        out.execution.nostaDefinition = clean || undefined;
      }
      if (typeof layer.execution.nostaWorkspace === "string" && layer.execution.nostaWorkspace.trim()) {
        out.execution.nostaWorkspace = layer.execution.nostaWorkspace.trim().slice(0, 64);
      }
    }
    if (layer.aRoll) {
      out.aRoll.provider = pickEnum(layer.aRoll.provider, VALID_AROLL, out.aRoll.provider);
      if (typeof layer.aRoll.connectorHint === "string") {
        const clean = layer.aRoll.connectorHint.trim();
        out.aRoll.connectorHint = clean || undefined;
      }
    }
    if (layer.bRoll) {
      out.bRoll.provider = pickEnum(layer.bRoll.provider, VALID_BROLL, out.bRoll.provider);
      out.bRoll.maxSections = Math.round(
        pickBoundedNumber(layer.bRoll.maxSections, 1, 5, out.bRoll.maxSections),
      );
      out.bRoll.durationSec = pickBoundedNumber(
        layer.bRoll.durationSec,
        1.5,
        12,
        out.bRoll.durationSec,
      );
    }
    if (layer.captions) {
      out.captions.provider = pickEnum(
        layer.captions.provider,
        VALID_CAPTIONS,
        out.captions.provider,
      );
      out.captions.captionY = Math.round(
        pickBoundedNumber(layer.captions.captionY, 800, 1600, out.captions.captionY),
      );
    }
    if (layer.audio) {
      out.audio.master = pickEnum(layer.audio.master, VALID_AUDIO, out.audio.master);
      if (layer.audio.ambientDb === null) {
        out.audio.ambientDb = null;
      } else if (typeof layer.audio.ambientDb === "number" && Number.isFinite(layer.audio.ambientDb)) {
        out.audio.ambientDb = pickBoundedNumber(layer.audio.ambientDb, -60, -12, -36);
      }
      out.audio.crossfadeSec = pickBoundedNumber(
        layer.audio.crossfadeSec,
        0,
        0.3,
        out.audio.crossfadeSec,
      );
    }
    if (layer.qa) {
      out.qa.gate = pickEnum(layer.qa.gate, VALID_QA, out.qa.gate);
    }
    if (layer.delivery) {
      if (typeof layer.delivery.nostaSync === "boolean") {
        out.delivery.nostaSync = layer.delivery.nostaSync;
      }
      if (typeof layer.delivery.boxExport === "boolean") {
        out.delivery.boxExport = layer.delivery.boxExport;
      }
    }
  }

  return out;
}

export async function loadCastProductionConfig(
  castDir: string,
): Promise<PartialProductionConfig | null> {
  try {
    const raw = await fs.readFile(path.join(castDir, "production.json"), "utf-8");
    const parsed = JSON.parse(raw) as PartialProductionConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function parseEnvProductionConfig(
  envValue = process.env.CREATOR_PRODUCTION_CONFIG_JSON,
): PartialProductionConfig | null {
  if (!envValue || !envValue.trim()) return null;
  try {
    const parsed = JSON.parse(envValue) as PartialProductionConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the effective ProductionConfig by composing:
 *   DEFAULT_PRODUCTION_CONFIG -> cast/<persona>/production.json -> CREATOR_PRODUCTION_CONFIG_JSON -> per-deliverable override
 */
export async function resolveProductionConfig(params: {
  castDir?: string;
  override?: PartialProductionConfig | null;
  envJson?: string;
}): Promise<ProductionConfig> {
  const castLayer = params.castDir ? await loadCastProductionConfig(params.castDir) : null;
  const envLayer = parseEnvProductionConfig(params.envJson);
  return mergeProductionConfig(castLayer, envLayer, params.override);
}

/**
 * Optional zero-secret Fly Sprites `custom_api` video generation connector adapter.
 * When a user attaches a compatible video connector (e.g., named `video`, `veo`, or `fal`),
 * posts the anchored frame + spoken beat + aspect ratio and writes the resulting MP4 clip.
 * Returns `null` cleanly when no matching connector is attached so callers can degrade gracefully.
 */
export async function invokeCustomVideoConnector(params: {
  connectorHint?: string;
  referenceImagePath: string;
  spokenLine: string;
  durationSec: number;
  outMp4Path: string;
  aspectRatio?: "9:16" | "16:9";
}): Promise<string | null> {
  const hint = params.connectorHint?.trim() || "video";
  const conn = await findConnector("custom_api", hint).catch(() => null);
  if (!conn) return null;

  const imgBytes = await fs.readFile(params.referenceImagePath);
  const res = await gatewayFetch(
    "custom_api",
    "/v1/generate-clip",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        imageBase64: imgBytes.toString("base64"),
        spokenLine: params.spokenLine,
        durationSec: params.durationSec,
        aspectRatio: params.aspectRatio || "9:16",
      }),
      signal: AbortSignal.timeout(120_000),
    },
    hint,
  );
  if (!res.ok) {
    throw new Error(
      `Video connector "${hint}" failed (${res.status}): ${(await res.text()).slice(0, 220)}`,
    );
  }
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("video/")) {
    const buf = new Uint8Array(await res.arrayBuffer());
    await fs.writeFile(params.outMp4Path, buf);
    return params.outMp4Path;
  }
  const json = (await res.json().catch(() => ({}))) as { videoBase64?: string };
  if (json.videoBase64) {
    await fs.writeFile(params.outMp4Path, Buffer.from(json.videoBase64, "base64"));
    return params.outMp4Path;
  }
  throw new Error(`Video connector "${hint}" returned unexpected response type (${ct || "unknown"})`);
}
