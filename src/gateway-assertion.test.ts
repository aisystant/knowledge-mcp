import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, test, vi } from "vitest";
import { verifyMcpGatewayAssertion } from "./gateway-assertion.js";
import worker, { hashQuery } from "./index.js";
import * as noteStore from "./layers/notes-store.js";
import type { NoteStore } from "./layers/notes.js";
import * as scopes from "./scope.js";
import * as personalLayer from "./layers/personal.js";

const subject = "6a5a025f-f770-40d1-ae47-c84c80f4cb00";

test("gateway assertion binds service, purpose and validity", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...await exportJWK(publicKey), kid: "contract-test" };
  const mint = (audience: string, purpose: string, seconds: number, request_hash?: string) => new SignJWT({ purpose, request_hash })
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
    expect(await verifyMcpGatewayAssertion(jwks, platform, "public")).toEqual({ userId: subject });
    expect(await verifyMcpGatewayAssertion(jwks, personal, "private")).toEqual({ userId: subject });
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
      expect(await denied.text()).toContain("gateway_action_denied");

      context.mockClear();
      const intake = await call(personal, "private", "intake");
      expect(await intake.text()).toContain("требует действующего входа Ory");
      expect(context).not.toHaveBeenCalled();

      const agent = "example-agent";
      const source = "synthetic";
      const path = "inbox/example.md";
      context.mockResolvedValue({
        userId: subject, sourceNames: [source],
        sources: [{ source, githubOwner: "o", githubRepo: source, pathPrefix: "", sourceType: "ds" }],
      });
      const setInbox = vi.fn();
      const claim = vi.fn();
      vi.spyOn(noteStore, "createPgNoteStore").mockReturnValue({
        getInbox: async () => ({ source, path, enabled: true, updatedAt: new Date() }),
        getOperation: async () => null, setInbox, claim,
      } as unknown as NoteStore);
      const commit = vi.spyOn(personalLayer, "writeToGitHub").mockResolvedValue({ success: true });
      const rpc = (name: string, args: Record<string, unknown>, id: string | null = agent) =>
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name, arguments: args, _meta: id === null ? {} : { agent_id: id } } });
      const send = async (raw: string, original = raw, indicators?: string) => {
        const proof = await mint("personal-knowledge-mcp", "secretary_write", now + 30, await hashQuery(original));
        const response = await worker.fetch(new Request("https://example.test/mcp", {
          method: "POST", headers: { "Content-Type": "application/json", "X-Gateway-Assertion": proof }, body: raw,
        }), {
          MCP_MODE: "private", GATEWAY_JWKS_URL: jwks, SCOPE_GUARD_MODE: "off",
          DATABASE_URL: "postgresql://test@localhost/test", INDICATORS_DATABASE_URL: indicators,
        } as Parameters<typeof worker.fetch>[1]);
        return { status: response.status, text: await response.text() };
      };
      const args = { source, path, content: "test" };
      const direct = rpc("write", args);
      expect((await send(rpc("write", args, "another"), direct)).status).toBe(401);
      expect((await send(rpc("write", args, null))).status).toBe(401);
      expect((await send(rpc("write", { ...args, _meta: { agent_id: "another" } }))).text).toContain("agent_mismatch");
      for (const raw of [
        direct, rpc("write", { mode: "note", text: "example", operation_id: "example-note" }),
        rpc("note_inbox", { action: "set", source, path, enabled: false }),
        rpc("note_inbox", { action: "set", source, path, enabled: true }),
        rpc("new_post", { source, draft_id: "draft", artifact_type: "post" }),
      ]) {
        expect((await send(raw)).text).toContain("indicators_db_unavailable");
      }
      expect(setInbox).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();

      const scope = vi.spyOn(scopes, "checkBridgeWriteScope").mockResolvedValue({ allow: true, reason: "ok" });
      const db = "postgresql://test@localhost/test";
      await send(direct, direct, db);
      expect(scope).toHaveBeenCalledWith(expect.objectContaining({ userId: subject, gateway: { agentId: agent }, source, path }));
      expect(commit).toHaveBeenCalledOnce();
      const created: string[] = [];
      const allocate = vi.spyOn(personalLayer, "createPersonalPost").mockImplementation(async (_env, _ctx, _request, options) => {
        await options?.authorizePaths?.(["docs/one.md", "docs/two.md"]);
        created.push("post");
        return { success: true, post_number: 1, draft_id: "draft", reused: false };
      });
      scope.mockImplementation(async ({ path }) => path === "docs/two.md"
        ? { allow: false, reason: "path_not_allowed", denyResponse: {
          code: -32001, message: "scope denied", data: { reason: "path_not_allowed", attempted_tool: "personal_write" },
        } } : { allow: true, reason: "ok" });
      const post = rpc("new_post", { source, draft_id: "draft", artifact_type: "post", scaffold: {} });
      await send(post, post, db);
      expect(scope).toHaveBeenLastCalledWith(expect.objectContaining({ gateway: { agentId: agent }, source, path: "docs/two.md" }));
      expect(created).toEqual([]);
      allocate.mockClear();
      context.mockResolvedValue({
        userId: subject, sourceNames: [source],
        sources: [{ source, githubOwner: "o", githubRepo: source, pathPrefix: "private/subdir", sourceType: "ds" }],
      });
      const reserve = rpc("new_post", { source, draft_id: "draft", artifact_type: "post" });
      expect((await send(reserve, reserve, db)).text).toContain("post_requires_repository_root");
      expect((await send(post, post, db)).text).toContain("post_requires_repository_root");
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  } finally {
    globalThis.fetch = oldFetch;
  }
});
