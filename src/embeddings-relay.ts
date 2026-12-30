/**
 * WP-560 F23. OpenRouter answers 403 to requests from Russia, and the browser IWE runs on a
 * Russian address. A refused embeddings or reranking call is repeated once through the platform's
 * model proxy, which is hosted elsewhere. The relay secret opens only these two proxy routes; the
 * proxy sets the model itself and reads nothing but the texts from the body.
 */
export const EMBEDDINGS_ENDPOINT = "https://openrouter.ai/api/v1/embeddings";
const RERANK_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const RELAY_BASE = "https://iwe-llm-proxy-production.up.railway.app/v1";

type RelayedInit = RequestInit & { headers: Record<string, string> };

export interface EmbeddingsRelayEnv {
  /** Unset: the relay is off and a refusal reaches the caller as before. */
  EMBEDDINGS_RELAY_SECRET?: string;
}

export function fetchEmbeddings(init: RelayedInit, relaySecret?: string): Promise<Response> {
  return fetchWithRelay(EMBEDDINGS_ENDPOINT, "embeddings", init, relaySecret);
}

export function fetchReranking(init: RelayedInit, relaySecret?: string): Promise<Response> {
  return fetchWithRelay(RERANK_ENDPOINT, "rerank", init, relaySecret);
}

/** Returns the relay's answer only when it replaced a refusal. */
async function fetchWithRelay(endpoint: string, route: "embeddings" | "rerank", init: RelayedInit, relaySecret?: string): Promise<Response> {
  const direct = await fetch(endpoint, init);
  if (direct.status !== 403 || !relaySecret) return direct;

  let relayed: Response;
  try {
    relayed = await fetch(`${RELAY_BASE}/${route}`, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${relaySecret}` },
    });
  } catch (error) {
    logRelay(route, "unreachable");
    // The caller's deadline must stay a timeout, not turn into the earlier refusal.
    if (init.signal?.aborted) throw error;
    return direct;
  }
  logRelay(route, relayed.status);
  return relayed.ok ? relayed : direct;
}

function logRelay(route: string, outcome: number | "unreachable"): void {
  console.warn(JSON.stringify({ event: `${route}_relay`, outcome }));
}
