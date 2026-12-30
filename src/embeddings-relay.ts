/**
 * WP-560 F23. OpenRouter answers 403 to requests from Russia, and the browser IWE runs on a
 * Russian address. A refused embeddings call is repeated once through the platform's model proxy,
 * which is hosted elsewhere. The relay secret opens only this proxy route.
 */
export const EMBEDDINGS_ENDPOINT = "https://openrouter.ai/api/v1/embeddings";
const RELAY_ENDPOINT = "https://iwe-llm-proxy-production.up.railway.app/v1/embeddings";

export interface EmbeddingsRelayEnv {
  /** Unset: the relay is off and a refusal reaches the caller as before. */
  EMBEDDINGS_RELAY_SECRET?: string;
}

/** Sends the embeddings request; returns the relay's answer only when it replaced a refusal. */
export async function fetchEmbeddings(init: RequestInit & { headers: Record<string, string> }, relaySecret?: string): Promise<Response> {
  const direct = await fetch(EMBEDDINGS_ENDPOINT, init);
  if (direct.status !== 403 || !relaySecret) return direct;

  let relayed: Response;
  try {
    relayed = await fetch(RELAY_ENDPOINT, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${relaySecret}` },
    });
  } catch (error) {
    logRelay("unreachable");
    // The caller's deadline must stay a timeout, not turn into the earlier refusal.
    if (init.signal?.aborted) throw error;
    return direct;
  }
  logRelay(relayed.status);
  return relayed.ok ? relayed : direct;
}

function logRelay(outcome: number | "unreachable"): void {
  console.warn(JSON.stringify({ event: "embeddings_relay", outcome }));
}
