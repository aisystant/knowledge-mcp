import { afterEach, describe, expect, it, vi } from "vitest";
import { handleIntakeToolCall, intakeWriteEnabled, type IntakeToolContext } from "./intake-tool.js";
import { createDestinationSnapshot, verifyOwner, type EnabledDestination, type VerifiedOwner } from "./layers/intake-destinations.js";
import { INBOX, MemoryJournal, MemoryRepo, SOURCE, WP_INBOX } from "./test-support/intake-fakes.js";

vi.mock("./auth.js", () => ({
  verifyJwtLocally: vi.fn(async (_oryUrl: string, token: string) =>
    ({ "token-1": "account-1", "token-2": "account-2" } as Record<string, string>)[token] ?? null),
}));

const TEXT = "Обсудить план недели";
const ENTRIES: EnabledDestination[] = [
  { kind: "inbox", source: SOURCE, path: INBOX, enabled: true },
  { kind: "wp_inbox", source: SOURCE, path: WP_INBOX, enabled: true },
  { kind: "wp_inbox", source: SOURCE, path: "inbox/WP-1/INBOX.md", enabled: false },
];
// Assembled from pieces so no complete secret-shaped literal sits in the source file.
const SECRET_TEXT = ["ключ ", "gh", "p_", "Ab12".repeat(9)].join("");

function context(token = "token-1", principalAccountId = "account-1") {
  const journals = new Map<string, MemoryJournal>();
  const repo = new MemoryRepo();
  const opened: string[] = [];
  const tool: IntakeToolContext = {
    principalAccountId,
    verifyOwner: () => verifyOwner("https://ory.example.test", token),
    loadSnapshot: async (owner: VerifiedOwner) => createDestinationSnapshot(owner, "4", ENTRIES),
    openJournal: owner => {
      opened.push(owner.accountId);
      if (!journals.has(owner.accountId)) journals.set(owner.accountId, new MemoryJournal(owner.accountId));
      return journals.get(owner.accountId)!;
    },
    openFile: async target => repo.access(target.path),
    authorizeWrite: async () => null,
    gatewayRequestId: "gw-1",
    now: () => new Date("2026-12-13T10:00:00Z"),
    newLeaseToken: () => crypto.randomUUID(),
  };
  return { tool, repo, journal: () => journals.get(principalAccountId), opened };
}

const write = (over: Record<string, unknown> = {}) =>
  ({ action: "write", operation_id: "op-1", kind: "inbox", source: SOURCE, path: INBOX, text: TEXT, ...over });

afterEach(() => vi.restoreAllMocks());

describe("intakeWriteEnabled", () => {
  it("needs the flag exactly '1' and the account in the allow-list", () => {
    expect(intakeWriteEnabled({}, "account-1")).toBe(false);
    expect(intakeWriteEnabled({ INTAKE_WRITE_ENABLED: "1" }, "account-1")).toBe(false);
    expect(intakeWriteEnabled({ INTAKE_WRITE_ENABLED: "true", INTAKE_WRITE_ACCOUNTS: "account-1" }, "account-1")).toBe(false);
    expect(intakeWriteEnabled({ INTAKE_WRITE_ENABLED: "1", INTAKE_WRITE_ACCOUNTS: "account-2" }, "account-1")).toBe(false);
    expect(intakeWriteEnabled({ INTAKE_WRITE_ENABLED: "1", INTAKE_WRITE_ACCOUNTS: " account-2 , account-1 " }, "account-1")).toBe(true);
    expect(intakeWriteEnabled({ INTAKE_WRITE_ENABLED: "1", INTAKE_WRITE_ACCOUNTS: "," }, "")).toBe(false);
    expect(intakeWriteEnabled({ INTAKE_WRITE_ENABLED: "1", INTAKE_WRITE_ACCOUNTS: "account-1" }, null)).toBe(false);
  });
});

describe("handleIntakeToolCall", () => {
  it("refuses an identity that is not the signed-in account", async () => {
    const { tool, opened } = context("token-2", "account-1");
    expect((await handleIntakeToolCall(write(), tool)).kind).toBe("denied");
    expect((await handleIntakeToolCall(write(), context("forged").tool)).kind).toBe("denied");
    expect(opened).toEqual([]);
  });

  it("checks arguments before anything else", async () => {
    const { tool } = context();
    for (const args of [
      { action: "send" }, write({ operation_id: "a b" }), write({ text: undefined }), write({ route: "email" }),
      write({ client_request_id: "free text" }), write({ text: "а".repeat(8001) }),
    ]) {
      expect((await handleIntakeToolCall(args, tool)).kind).toBe("invalid");
    }
  });

  it("lists only enabled destinations", async () => {
    const { tool } = context();
    expect(await handleIntakeToolCall({ action: "destinations" }, tool)).toEqual({ kind: "ok", payload: {
      outcome: "ok", revision: "4", destinations: [
        { kind: "inbox", source: SOURCE, path: INBOX }, { kind: "wp_inbox", source: SOURCE, path: WP_INBOX },
      ],
    } });
  });

  it("quarantines a secret before the journal is even opened, and logs no text", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { tool, opened, repo } = context();
    const response = await handleIntakeToolCall(write({ text: SECRET_TEXT }), tool);
    expect(response).toMatchObject({ kind: "ok", payload: { outcome: "quarantine", findings: [{ kind: "secret:github-token", line: 1 }] } });
    expect(JSON.stringify(response)).not.toContain("Ab12");
    expect(opened).toEqual([]);
    expect(repo.puts).toBe(0);
    expect(info.mock.calls.flat().join(" ")).not.toContain("Ab12");
  });

  it("refuses a destination the person did not enable", async () => {
    const { tool, opened } = context();
    expect(await handleIntakeToolCall(write({ kind: "wp_inbox", path: "inbox/WP-1/INBOX.md" }), tool))
      .toMatchObject({ kind: "ok", payload: { outcome: "not_admitted", reason: "not_enabled" } });
    expect(opened).toEqual([]);
  });

  it("writes to the inbox at once and records the route and gateway request id", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { tool, journal, repo } = context();
    expect(await handleIntakeToolCall(write({ route: "siri" }), tool)).toMatchObject({ kind: "ok", payload: { outcome: "done" } });
    expect(repo.puts).toBe(1);
    expect([...journal()!.rows.values()][0]).toMatchObject({ route: "siri", snapshotRevision: "4" });
    expect(info.mock.calls.flat().join(" ")).not.toContain(TEXT);
    expect(await handleIntakeToolCall({ action: "status", operation_id: "op-1" }, tool))
      .toMatchObject({ kind: "ok", payload: { outcome: "ok", state: "done" } });
    expect(await handleIntakeToolCall({ action: "undo", operation_id: "op-1" }, tool))
      .toMatchObject({ kind: "ok", payload: { outcome: "undone" } });
  });

  it("asks for confirmation outside the inbox and writes only on confirm with the same text", async () => {
    const { tool, repo } = context();
    const wp = { kind: "wp_inbox", path: WP_INBOX };
    expect(await handleIntakeToolCall(write(wp), tool)).toMatchObject({ kind: "ok", payload: { outcome: "confirmation_required" } });
    expect(repo.puts).toBe(0);
    expect(await handleIntakeToolCall(write({ ...wp, action: "confirm", text: "другой" }), tool))
      .toMatchObject({ kind: "ok", payload: { outcome: "operation_conflict" } });
    expect(await handleIntakeToolCall(write({ ...wp, action: "confirm" }), tool))
      .toMatchObject({ kind: "ok", payload: { outcome: "done" } });
    expect(repo.puts).toBe(1);
  });

  it("returns a scope denial as an auth error", async () => {
    const { tool } = context();
    tool.authorizeWrite = async () => ({ code: -32001, message: "scope denied" });
    expect(await handleIntakeToolCall(write(), tool)).toEqual({ kind: "denied", denyResponse: { code: -32001, message: "scope denied" } });
  });
});
