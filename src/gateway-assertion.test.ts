import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, test } from "vitest";
const equal = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);
import { verifyMcpGatewayAssertion } from "./gateway-assertion.js";

const subject = "6a5a025f-f770-40d1-ae47-c84c80f4cb00";

test("gateway assertion binds service, purpose and validity", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...await exportJWK(publicKey), kid: "contract-test" };
  const mint = (audience: string, purpose: string, seconds: number) => new SignJWT({ purpose })
    .setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
    .setIssuer("iwe-gateway").setAudience(audience).setSubject(subject)
    .setJti("synthetic-test-id").setIssuedAt().setExpirationTime(seconds)
    .sign(privateKey);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ keys: [publicJwk] });
  try {
    const jwks = "https://example.test/keys";
    const now = Math.floor(Date.now() / 1000);
    equal(await verifyMcpGatewayAssertion(jwks, await mint("knowledge-mcp", "registry", now + 30)), subject);
    equal(await verifyMcpGatewayAssertion(jwks, await mint("another-service", "registry", now + 30)), null);
    equal(await verifyMcpGatewayAssertion(jwks, await mint("knowledge-mcp", "byok", now + 30)), null);
    equal(await verifyMcpGatewayAssertion(jwks, await mint("knowledge-mcp", "registry", now - 1)), null);
    equal(await verifyMcpGatewayAssertion(undefined, await mint("knowledge-mcp", "registry", now + 30)), null);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
