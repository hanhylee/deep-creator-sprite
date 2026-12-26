import crypto from "node:crypto";

/**
 * Exact Integer Microdollar Raw Upstream Usage Metering.
 *
 * 1 USD = 1_000_000 micros (1 cent = 10_000 micros).
 * All costs recorded here are RAW upstream costs (1.0x).
 * Commercial billing gateways (e.g. Cloudflare Worker + D1) apply their configured
 * markup (e.g. 20000 bps = 2.0x) deterministically on top of these idempotent events.
 */

export const MICROS_PER_USD = 1_000_000;

export type MeterKind =
  | "llm_tokens"
  | "context_search"
  | "context_scrape"
  | "deepgram_tts"
  | "deepgram_stt"
  | "pinecone_op"
  | "sprite_render";

export interface RawUsageEvent {
  idempotencyKey: string;
  meterKind: MeterKind;
  resource: string;
  quantity: number;
  unit: string;
  rawTotalMicros: number;
  occurredAt: string;
}

export interface UsageSummary {
  rawTotalMicros: number;
  rawTotalUsd: number;
  events: RawUsageEvent[];
}

const RAW_UNIT_PRICES = {
  // OpenRouter openai/gpt-4.1-mini: $0.40/1M input, $1.60/1M output
  llmInputMicrosPerToken: 0.4,
  llmOutputMicrosPerToken: 1.6,
  // Context.dev search & scrape: $0.005 / request
  contextSearchMicrosPerCall: 5_000,
  contextScrapeMicrosPerCall: 5_000,
  // Deepgram Aura-2 TTS: $0.030 / 1,000 chars -> 30 micros / char
  deepgramTtsMicrosPerChar: 30,
  // Deepgram Nova-3 STT: $0.0043 / min -> ~72 micros / sec
  deepgramSttMicrosPerSec: 72,
  // Pinecone embed + query/upsert: ~$0.0002 / op
  pineconeMicrosPerOp: 200,
  // Fly Sprite Playwright + FFmpeg render compute: ~$0.0005 / sec
  spriteRenderMicrosPerSec: 500,
} as const;

export function priceLlmMicros(params: {
  promptTokens: number;
  completionTokens: number;
  providerCostUsd?: number;
}): number {
  if (
    typeof params.providerCostUsd === "number" &&
    Number.isFinite(params.providerCostUsd) &&
    params.providerCostUsd > 0
  ) {
    return Math.max(1, Math.ceil(params.providerCostUsd * MICROS_PER_USD));
  }
  const input = Math.max(0, params.promptTokens) * RAW_UNIT_PRICES.llmInputMicrosPerToken;
  const output = Math.max(0, params.completionTokens) * RAW_UNIT_PRICES.llmOutputMicrosPerToken;
  return Math.max(1, Math.ceil(input + output));
}

export class UsageCollector {
  private readonly events: RawUsageEvent[] = [];
  private seq = 0;

  constructor(private readonly scopePrefix: string) {}

  private nextKey(kind: MeterKind): string {
    this.seq += 1;
    const rand = crypto.randomBytes(3).toString("hex");
    return `${this.scopePrefix}:${kind}:${this.seq}:${rand}`;
  }

  recordLlm(params: {
    model: string;
    promptTokens: number;
    completionTokens: number;
    providerCostUsd?: number;
  }): RawUsageEvent {
    const totalTokens = Math.max(0, params.promptTokens) + Math.max(0, params.completionTokens);
    const rawTotalMicros = priceLlmMicros(params);
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("llm_tokens"),
      meterKind: "llm_tokens",
      resource: params.model,
      quantity: totalTokens,
      unit: "tokens",
      rawTotalMicros,
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  recordContextSearch(query: string): RawUsageEvent {
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("context_search"),
      meterKind: "context_search",
      resource: `context.dev/v1/search (${query.slice(0, 48)})`,
      quantity: 1,
      unit: "calls",
      rawTotalMicros: RAW_UNIT_PRICES.contextSearchMicrosPerCall,
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  recordContextScrape(url: string): RawUsageEvent {
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("context_scrape"),
      meterKind: "context_scrape",
      resource: `context.dev/v1/web/scrape (${url.slice(0, 64)})`,
      quantity: 1,
      unit: "calls",
      rawTotalMicros: RAW_UNIT_PRICES.contextScrapeMicrosPerCall,
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  recordDeepgramTts(voice: string, charCount: number): RawUsageEvent {
    const chars = Math.max(1, Math.round(charCount));
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("deepgram_tts"),
      meterKind: "deepgram_tts",
      resource: voice,
      quantity: chars,
      unit: "chars",
      rawTotalMicros: Math.max(1, chars * RAW_UNIT_PRICES.deepgramTtsMicrosPerChar),
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  recordDeepgramStt(durationSec: number): RawUsageEvent {
    const secs = Math.max(1, Math.ceil(durationSec));
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("deepgram_stt"),
      meterKind: "deepgram_stt",
      resource: "deepgram/nova-3",
      quantity: secs,
      unit: "seconds",
      rawTotalMicros: Math.max(1, secs * RAW_UNIT_PRICES.deepgramSttMicrosPerSec),
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  recordPinecone(op: "query" | "upsert"): RawUsageEvent {
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("pinecone_op"),
      meterKind: "pinecone_op",
      resource: `pinecone/${op}`,
      quantity: 1,
      unit: "ops",
      rawTotalMicros: RAW_UNIT_PRICES.pineconeMicrosPerOp,
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  recordSpriteRender(durationSec: number): RawUsageEvent {
    const secs = Math.max(1, Math.ceil(durationSec));
    const ev: RawUsageEvent = {
      idempotencyKey: this.nextKey("sprite_render"),
      meterKind: "sprite_render",
      resource: "fly-sprite/playwright-ffmpeg",
      quantity: secs,
      unit: "seconds",
      rawTotalMicros: Math.max(1, secs * RAW_UNIT_PRICES.spriteRenderMicrosPerSec),
      occurredAt: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }

  summary(): UsageSummary {
    const rawTotalMicros = this.events.reduce((acc, e) => acc + e.rawTotalMicros, 0);
    return {
      rawTotalMicros,
      rawTotalUsd: Number((rawTotalMicros / MICROS_PER_USD).toFixed(6)),
      events: [...this.events],
    };
  }
}
