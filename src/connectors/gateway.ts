/**
 * Zero-secret Fly.io Sprites 2 Connector Gateway client.
 *
 * All external credentials live exclusively in Fly.io's organization control plane.
 * This Sprite discovers authorized connectors dynamically from:
 *   GET http://sprite.internal/v1/gateway/list
 * and calls each service through its gateway_base_url without ever holding a token.
 */

export interface SpriteConnector {
  id: string;
  provider: string;
  name?: string | null;
  display_name?: string | null;
  upstream_host?: string | null;
  gateway_base_url: string;
  scopes?: string[] | null;
  usage_snippet?: string | null;
}

export interface RestrictedConnector {
  id?: string;
  provider: string;
  name?: string | null;
  access_reason?: string | null;
  manage_url?: string | null;
}

export interface AvailableConnector {
  provider: string;
  name?: string | null;
  setup_url?: string | null;
}

export interface GatewayListResponse {
  connections: SpriteConnector[];
  restricted: RestrictedConnector[];
  available: AvailableConnector[];
}

export const GATEWAY_ORIGIN =
  process.env.SPRITE_GATEWAY_ORIGIN?.replace(/\/$/, "") ||
  "http://sprite.internal";

export function getGatewayOrigin(): string {
  return (
    process.env.SPRITE_GATEWAY_ORIGIN?.replace(/\/$/, "") ||
    "http://sprite.internal"
  );
}

let cachedList: { origin: string; fetchedAt: number; data: GatewayListResponse } | null = null;
const CACHE_TTL_MS = 15_000;

export async function discoverConnectors(
  forceRefresh = false,
): Promise<GatewayListResponse> {
  const origin = getGatewayOrigin();
  if (
    !forceRefresh &&
    cachedList &&
    cachedList.origin === origin &&
    Date.now() - cachedList.fetchedAt < CACHE_TTL_MS
  ) {
    return cachedList.data;
  }

  const res = await fetch(`${origin}/v1/gateway/list`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(
      `Sprites gateway discovery failed (${res.status}): ${await res.text()}`,
    );
  }
  const raw = (await res.json()) as Partial<GatewayListResponse>;
  const data: GatewayListResponse = {
    connections: raw.connections ?? [],
    restricted: raw.restricted ?? [],
    available: raw.available ?? [],
  };
  cachedList = { origin, fetchedAt: Date.now(), data };
  return data;
}

export async function findConnector(
  provider: string,
  customNameHint?: string,
): Promise<SpriteConnector | null> {
  const { connections } = await discoverConnectors();
  const matches = connections.filter((c) => c.provider === provider);
  if (matches.length === 0) return null;
  if (!customNameHint) return matches[0];
  const lowered = customNameHint.toLowerCase();
  return (
    matches.find((c) =>
      `${c.name ?? ""} ${c.display_name ?? ""} ${c.upstream_host ?? ""} ${c.usage_snippet ?? ""}`
        .toLowerCase()
        .includes(lowered),
    ) ?? null
  );
}

export async function requireConnector(
  provider: string,
  customNameHint?: string,
): Promise<SpriteConnector> {
  const conn = await findConnector(provider, customNameHint);
  if (!conn) {
    throw new Error(
      `Sprites connector "${provider}" is not connected to this Sprite. Enable it in Fly.io Dashboard → Sprites → Connectors.`,
    );
  }
  return conn;
}

export async function gatewayFetch(
  provider: string,
  path: string,
  init: RequestInit = {},
  customNameHint?: string,
): Promise<Response> {
  const conn = await requireConnector(provider, customNameHint);
  const base = conn.gateway_base_url.replace(/\/$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${base}${cleanPath}`;
  return fetch(url, init);
}

export async function getConnectorSummary(): Promise<{
  connected: Array<{
    provider: string;
    id: string;
    name: string;
    gatewayBaseUrl: string;
    scopes: string[];
  }>;
  restricted: RestrictedConnector[];
  optionalTargets: Array<{ provider: string; connected: boolean }>;
}> {
  try {
    const list = await discoverConnectors(true);
    const connectedProviders = new Set(list.connections.map((c) => c.provider));
    return {
      connected: list.connections.map((c) => ({
        provider: c.provider,
        id: c.id,
        name: c.name || c.display_name || c.provider,
        gatewayBaseUrl: c.gateway_base_url,
        scopes: c.scopes ?? [],
      })),
      restricted: list.restricted,
      optionalTargets: [
        "deepgram",
        "pinecone",
        "openrouter",
        "github",
        "box",
        "custom_api",
      ].map((provider) => ({
        provider,
        connected: connectedProviders.has(provider),
      })),
    };
  } catch {
    return {
      connected: [],
      restricted: [],
      optionalTargets: [
        "deepgram",
        "pinecone",
        "openrouter",
        "github",
        "box",
        "custom_api",
      ].map((provider) => ({ provider, connected: false })),
    };
  }
}
