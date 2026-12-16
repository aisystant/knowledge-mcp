import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, test, vi } from "vitest";
import { verifyMcpGatewayAssertion } from "./gateway-assertion.js";
import worker from "./index.js";
import * as personalLayer from "./layers/personal.js";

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
    const platform = await mint("knowledge-mcp", "registry", now + 30);
    const personal = await mint("personal-knowledge-mcp", "registry", now + 30);
    expect(await verifyMcpGatewayAssertion(jwks, platform, "public")).toBe(subject);
    expect(await verifyMcpGatewayAssertion(jwks, personal, "private")).toBe(subject);
    expect(await verifyMcpGatewayAssertion(jwks, platform, "private")).toBeNull();
    expect(await verifyMcpGatewayAssertion(jwks, personal, "public")).toBeNull();
    expect(await verifyMcpGatewayAssertion(jwks, await mint("knowledge-mcp", "byok", now + 30), "public")).toBeNull();
    expect(await verifyMcpGatewayAssertion(jwks, await mint("knowledge-mcp", "registry", now - 1), "public")).toBeNull();
    expect(await verifyMcpGatewayAssertion(undefined, platform, "public")).toBeNull();

    expect(await verifyMcpGatewayAssertion(jwks, await mint("another-service", "registry", now + 30), "private")).toBeNull();

    const call = (assertion: string, mode: "public" | "private", name?: string, extra?: Record<string, string>) => worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Assertion": assertion,
          "X-User-Id": "synthetic-other-account",
          ...extra,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: name ? "tools/call" : "initialize",
          params: name ? { name, arguments: { content_field: "invalid" } } : {},
        }),
      }),
      { GATEWAY_JWKS_URL: jwks, MCP_MODE: mode } as Parameters<typeof worker.fetch>[1],
    );
    expect((await call(platform, "public")).status).toBe(200);
    expect((await call(personal, "private")).status).toBe(200);
    expect((await call(platform, "private")).status).toBe(401);
    expect((await call(personal, "public")).status).toBe(401);
    expect((await call(personal, "private", undefined, { Authorization: "Bearer synthetic-ory" })).status).toBe(401);

    const context = vi.spyOn(personalLayer, "resolveUserContext").mockResolvedValue({ userId: subject, sources: [], sourceNames: [] });
    try {
      const read = await call(personal, "private", "get_document");
      expect(await read.text()).toContain("invalid_arguments");
      expect(context).toHaveBeenLastCalledWith(expect.anything(), subject);

      const denied = await call(personal, "private", "write");
      expect(await denied.text()).toContain("indicators_db_unavailable");
      expect(context).toHaveBeenLastCalledWith(expect.anything(), subject, { includeInitialTeamWrite: true });

      context.mockClear();
      const intake = await call(personal, "private", "intake");
      expect(await intake.text()).toContain("требует действующего входа Ory");
      expect(context).not.toHaveBeenCalled();
    } finally {
      context.mockRestore();
    }
  } finally {
    globalThis.fetch = oldFetch;
  }
});
