import { createRemoteJWKSet, jwtVerify } from "jose";
import type { McpMode } from "./mode.js";

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getSigningKeys(url: string) {
  let keys = keySets.get(url);
  if (!keys) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) throw new Error("Invalid gateway JWKS URL");
    keys = createRemoteJWKSet(endpoint);
    keySets.set(url, keys);
  }
  return keys;
}

export interface GatewayIdentity {
  userId: string;
  writeHash?: string;
}

/** An MCP assertion never accepts an end-user access token or an assertion for another service. */
export async function verifyMcpGatewayAssertion(jwksUrl: string | undefined, token: string, mode: McpMode): Promise<GatewayIdentity | null> {
  if (!jwksUrl || !token) return null;
  const audience = mode === "private" ? "personal-knowledge-mcp" : "knowledge-mcp";
  try {
    const { payload } = await jwtVerify(token, getSigningKeys(jwksUrl), {
      issuer: "iwe-gateway",
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "iat", "exp", "jti"],
      maxTokenAge: "60s",
    });
    const subject = payload.sub;
    if (payload.aud !== audience || !(subject && subject === subject.trim())) return null;
    if (subject === "SYSTEM" || subject.startsWith("service:")) return null;
    if (payload.purpose === "registry") return { userId: subject };
    if (mode !== "private" || payload.purpose !== "secretary_write") return null;
    if (typeof payload.request_hash !== "string" || !/^[0-9a-f]{64}$/.test(payload.request_hash)) return null;
    return { userId: subject, writeHash: payload.request_hash };
  } catch {
    return null;
  }
}
