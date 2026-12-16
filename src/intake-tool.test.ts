import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_ROUTE_HEADER, GATEWAY_AUTH_HEADER, gatewayClientRoute, gatewayTypedVerbatim, TYPED_VERBATIM_HEADER, handleIntakeToolCall, INTAKE_TOOL, intakeWriteEnabled,
  type IntakeToolContext,
} from "./intake-tool.js";
import { createDestinationSnapshot, verifyOwner, type EnabledDestination, type VerifiedOwner } from "./layers/intake-destinations.js";
import { INBOX, MemoryJournal, MemoryRepo, SOURCE, WP_INBOX } from "./test-support/intake-fakes.js";

vi.mock("./auth.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./auth.js")>()),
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
  const list = { revision: 4, entries: [...ENTRIES] };
  const settings = {
    saved: [] as Array<{ account: string; entry: EnabledDestination }>,
    writable: true,
    checked: [] as Array<{ source: string; path: string }>,
    noteInbox: { source: SOURCE, path: INBOX, enabled: true } as { source: string; path: string; enabled: boolean } | null,
  };
  const tool: IntakeToolContext = {
    principalAccountId,
    verifyOwner: () => verifyOwner("https://ory.example.test", token),
    loadSnapshot: async (owner: VerifiedOwner) => createDestinationSnapshot(owner, String(list.revision), list.entries),
    setDestination: async (owner, entry) => {
      settings.saved.push({ account: owner.accountId, entry });
      const same = (other: EnabledDestination) => other.kind === entry.kind && other.source === entry.source && other.path === entry.path;
      list.entries = [...list.entries.filter(other => !same(other)), entry];
      return String(++list.revision);
    },
    checkWritable: async target => {
      settings.checked.push(target);
      return { ready: settings.writable, checks: { source_connected: true, write_access: settings.writable } };
    },
    readNoteInbox: async () => settings.noteInbox,
    openJournal: owner => {
      opened.push(owner.accountId);
      if (!journals.has(owner.accountId)) journals.set(owner.accountId, new MemoryJournal(owner.accountId));
      return journals.get(owner.accountId)!;
    },
    openFile: async target => repo.access(target.path),
    authorizeWrite: async () => null,
    gatewayRequestId: "gw-1",
    clientRoute: null,
    typedVerbatim: false,
    now: () => new Date("2026-12-13T10:00:00Z"),
    newLeaseToken: () => crypto.randomUUID(),
  };
  return { tool, repo, journal: () => journals.get(principalAccountId), opened, settings };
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

  it("asks to confirm a Siri inbox write, then writes it with the gateway's route and request id", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { tool, journal, repo } = context();
    tool.clientRoute = "siri";
    expect(await handleIntakeToolCall(write(), tool)).toMatchObject({ kind: "ok", payload: { outcome: "confirmation_required" } });
    expect(repo.puts).toBe(0);
    expect(await handleIntakeToolCall(write({ action: "confirm" }), tool)).toMatchObject({ kind: "ok", payload: { outcome: "done" } });
    expect(repo.puts).toBe(1);
    expect(repo.files.get(INBOX)).toContain("· Siri</sub>");
    expect([...journal()!.rows.values()][0]).toMatchObject({ route: "siri", snapshotRevision: "4", admission: "confirm" });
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

describe("handleIntakeToolCall: enable and disable destinations", () => {
  const OTHER_WP = "inbox/WP-1/INBOX.md";
  const change = (action: string, over: Record<string, unknown> = {}) =>
    ({ action, kind: "wp_inbox", source: SOURCE, path: OTHER_WP, ...over });

  it("enables a work product inbox after the scope and write checks, and the destination becomes writable", async () => {
    const { tool, settings, repo } = context();
    repo.files.set("inbox/WP-1/WP-1.md", "# Карточка\n");
    expect(await handleIntakeToolCall(change("enable"), tool)).toMatchObject({ kind: "ok", payload: {
      success: true, outcome: "ok", enabled: true, revision: "5", destination: { kind: "wp_inbox", source: SOURCE, path: OTHER_WP },
    } });
    expect(settings.checked).toEqual([{ source: SOURCE, path: OTHER_WP }]);
    expect(settings.saved).toEqual([{ account: "account-1", entry: { kind: "wp_inbox", source: SOURCE, path: OTHER_WP, enabled: true } }]);
    const listed = await handleIntakeToolCall({ action: "destinations" }, tool);
    expect((listed as { payload: { destinations: unknown[] } }).payload.destinations).toContainEqual({ kind: "wp_inbox", source: SOURCE, path: OTHER_WP });
    expect(await handleIntakeToolCall(write({ kind: "wp_inbox", path: OTHER_WP }), tool)).toMatchObject({ payload: { outcome: "confirmation_required" } });
    expect(repo.puts).toBe(0);
  });

  it("does not enable a destination the platform cannot write to, nor one the scope check refuses", async () => {
    const { tool, settings } = context();
    settings.writable = false;
    expect(await handleIntakeToolCall(change("enable"), tool)).toMatchObject({ kind: "ok", payload: {
      success: false, outcome: "not_ready", checks: { write_access: false },
    } });
    tool.authorizeWrite = async () => ({ code: -32001, message: "scope denied" });
    expect(await handleIntakeToolCall(change("enable"), tool)).toMatchObject({ kind: "denied" });
    expect(settings.saved).toEqual([]);
  });

  it("does not enable the inbox of a work product without a card", async () => {
    const { tool, settings } = context();
    expect(await handleIntakeToolCall(change("enable"), tool)).toMatchObject({ kind: "ok", payload: {
      success: false, outcome: "wp_card_missing", message: expect.stringContaining("нет карточки"),
    } });
    expect(settings.saved).toEqual([]);
  });

  it("says, when the inbox is switched off, that saving the quick-notes inbox again switches it back on", async () => {
    const { tool } = context();
    const off = await handleIntakeToolCall(change("disable", { kind: "inbox", path: INBOX }), tool);
    expect(off).toMatchObject({ kind: "ok", payload: { outcome: "ok", enabled: false, message: expect.stringContaining("note_inbox") } });
    const wpOff = await handleIntakeToolCall(change("disable", { path: WP_INBOX }), tool);
    expect((wpOff as { payload: { message: string } }).payload.message).not.toContain("note_inbox");
  });

  it("refuses to enable memory notes until WP-73 answers, without any check", async () => {
    const { tool, settings } = context();
    expect(await handleIntakeToolCall(change("enable", { kind: "memory_note", source: "example/memory", path: undefined }), tool))
      .toMatchObject({ kind: "ok", payload: { success: false, outcome: "kind_not_available" } });
    expect(settings.checked).toEqual([]);
    expect(settings.saved).toEqual([]);
  });

  it("enables the inbox only where the quick-notes inbox points, canonical form included", async () => {
    const { tool, settings } = context();
    settings.noteInbox = { source: SOURCE, path: "inbox/other.md", enabled: true };
    expect(await handleIntakeToolCall(change("enable", { kind: "inbox", path: INBOX }), tool))
      .toMatchObject({ payload: { outcome: "note_inbox_mismatch" } });
    settings.noteInbox = { source: SOURCE, path: INBOX, enabled: false };
    expect(await handleIntakeToolCall(change("enable", { kind: "inbox", path: INBOX }), tool))
      .toMatchObject({ payload: { outcome: "note_inbox_mismatch" } });
    expect(settings.saved).toEqual([]);
    settings.noteInbox = { source: SOURCE, path: `./${INBOX}`, enabled: true };
    expect(await handleIntakeToolCall(change("enable", { kind: "inbox", path: INBOX }), tool))
      .toMatchObject({ payload: { outcome: "ok", enabled: true } });
  });

  it("switches off without any write or scope check, and the destination stops admitting writes", async () => {
    const { tool, settings, repo } = context();
    settings.writable = false;
    tool.authorizeWrite = async () => ({ code: -32001, message: "scope denied" });
    expect(await handleIntakeToolCall(change("disable", { path: WP_INBOX }), tool))
      .toMatchObject({ kind: "ok", payload: { success: true, outcome: "ok", enabled: false } });
    expect(await handleIntakeToolCall(change("disable", { kind: "memory_note", source: "example/memory", path: undefined }), tool))
      .toMatchObject({ kind: "ok", payload: { outcome: "ok", enabled: false } });
    expect(settings.checked).toEqual([]);
    tool.authorizeWrite = async () => null;
    expect(await handleIntakeToolCall(write({ kind: "wp_inbox", path: WP_INBOX }), tool))
      .toMatchObject({ payload: { outcome: "not_admitted", reason: "not_enabled" } });
    expect(repo.puts).toBe(0);
  });

  it("refuses malformed settings and leaves the list unchanged", async () => {
    const { tool, settings, opened } = context();
    for (const args of [
      change("enable", { kind: undefined }), change("enable", { path: undefined }), change("disable", { source: 7 }),
      change("enable", { path: "inbox/WP-01/INBOX.md" }), change("enable", { kind: "inbox", path: ".github/notes.md" }),
      change("enable", { kind: "inbox", path: "./inbox/n.md" }), change("disable", { kind: "other" }),
    ]) {
      expect((await handleIntakeToolCall(args, tool)).kind).toBe("invalid");
    }
    expect(settings.saved).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("refuses another person's identity for settings too", async () => {
    const { tool, settings } = context("token-2", "account-1");
    expect((await handleIntakeToolCall(change("disable"), tool)).kind).toBe("denied");
    expect(settings.saved).toEqual([]);
  });
});

describe("the entry route comes only from the gateway", () => {
  const SECRET = ["gateway", "test", "credential"].join("-");
  const headers = (values: Record<string, string>) => new Headers(values);

  it("honours the route header only with the gateway's own credential", () => {
    const env = { LEARNER_TOOLS_GATEWAY_SECRET: SECRET };
    expect(gatewayClientRoute(env, headers({ [GATEWAY_AUTH_HEADER]: SECRET, [CLIENT_ROUTE_HEADER]: "voice" }))).toBe("voice");
    expect(gatewayClientRoute(env, headers({ [CLIENT_ROUTE_HEADER]: "siri" }))).toBeNull();
    expect(gatewayClientRoute(env, headers({ [GATEWAY_AUTH_HEADER]: `${SECRET}x`, [CLIENT_ROUTE_HEADER]: "siri" }))).toBeNull();
    expect(gatewayClientRoute({}, headers({ [GATEWAY_AUTH_HEADER]: SECRET, [CLIENT_ROUTE_HEADER]: "siri" }))).toBeNull();
    expect(gatewayClientRoute({ LEARNER_TOOLS_GATEWAY_SECRET: "" }, headers({ [GATEWAY_AUTH_HEADER]: "", [CLIENT_ROUTE_HEADER]: "siri" }))).toBeNull();
    expect(gatewayClientRoute(env, headers({ [GATEWAY_AUTH_HEADER]: SECRET, [CLIENT_ROUTE_HEADER]: "email" }))).toBeNull();
    expect(gatewayClientRoute(env, headers({ [GATEWAY_AUTH_HEADER]: SECRET }))).toBeNull();
  });

  it("has no route argument and refuses one, so a window cannot claim siri", async () => {
    expect(Object.keys(INTAKE_TOOL.inputSchema.properties)).not.toContain("route");
    const { tool, repo, journal } = context();
    for (const route of ["siri", "window", 7]) {
      expect(await handleIntakeToolCall(write({ route }), tool)).toMatchObject({ kind: "invalid", message: expect.stringContaining("шлюз") });
    }
    expect(repo.puts).toBe(0);
    expect(journal()).toBeUndefined();
  });

  it("stores no route when it is unknown and labels the entry generically", async () => {
    const { tool, repo, journal } = context();
    repo.files.set("inbox/WP-589/WP-589.md", "# Карточка\n");
    expect(await handleIntakeToolCall(write(), tool)).toMatchObject({ payload: { outcome: "confirmation_required" } });
    expect(await handleIntakeToolCall(write({ action: "confirm" }), tool)).toMatchObject({ payload: { outcome: "done" } });
    expect(repo.files.get(INBOX)).not.toMatch(/· (голос|Siri)<\/sub>/);
    expect(await handleIntakeToolCall(write({ operation_id: "op-wp", kind: "wp_inbox", path: WP_INBOX }), tool))
      .toMatchObject({ payload: { outcome: "confirmation_required" } });
    expect(await handleIntakeToolCall(write({ action: "confirm", operation_id: "op-wp", kind: "wp_inbox", path: WP_INBOX }), tool))
      .toMatchObject({ payload: { outcome: "done" } });
    expect(repo.files.get(WP_INBOX)).toContain("· из окна, платформа · новое");
    expect([...journal()!.rows.values()].map(row => row.route)).toEqual([null, null]);
  });
});

describe("the hand-typed attestation comes only from the gateway (pilot 15.12, hybrid)", () => {
  const SECRET = ["gateway", "test", "credential"].join("-");
  const env = { LEARNER_TOOLS_GATEWAY_SECRET: SECRET };
  const headers = (values: Record<string, string>) => new Headers(values);

  it("is true only for exactly '1' with the gateway's own credential", () => {
    expect(gatewayTypedVerbatim(env, headers({ [GATEWAY_AUTH_HEADER]: SECRET, [TYPED_VERBATIM_HEADER]: "1" }))).toBe(true);
    for (const value of ["true", "yes", "0", "11", ""]) {
      expect(gatewayTypedVerbatim(env, headers({ [GATEWAY_AUTH_HEADER]: SECRET, [TYPED_VERBATIM_HEADER]: value }))).toBe(false);
    }
    expect(gatewayTypedVerbatim(env, headers({ [TYPED_VERBATIM_HEADER]: "1" }))).toBe(false);
    expect(gatewayTypedVerbatim(env, headers({ [GATEWAY_AUTH_HEADER]: `${SECRET}x`, [TYPED_VERBATIM_HEADER]: "1" }))).toBe(false);
    expect(gatewayTypedVerbatim({}, headers({ [GATEWAY_AUTH_HEADER]: SECRET, [TYPED_VERBATIM_HEADER]: "1" }))).toBe(false);
    expect(gatewayTypedVerbatim(env, headers({ [GATEWAY_AUTH_HEADER]: SECRET }))).toBe(false);
  });

  it("has no attestation argument and refuses one in either spelling, so a model cannot claim it", async () => {
    expect(Object.keys(INTAKE_TOOL.inputSchema.properties)).not.toContain("typed_verbatim");
    expect(Object.keys(INTAKE_TOOL.inputSchema.properties)).not.toContain("typedVerbatim");
    const { tool, repo, journal } = context();
    tool.clientRoute = "window";
    for (const over of [{ typed_verbatim: true }, { typedVerbatim: true }, { typed_verbatim: "1" }]) {
      expect(await handleIntakeToolCall(write(over), tool)).toMatchObject({ kind: "invalid", message: expect.stringContaining("шлюз") });
    }
    expect(repo.puts).toBe(0);
    expect(journal()).toBeUndefined();
  });

  it("writes an attested window inbox text at once; the same text without the attestation asks first", async () => {
    const { tool, repo, journal } = context();
    tool.clientRoute = "window";
    expect(await handleIntakeToolCall(write({ operation_id: "op-plain" }), tool)).toMatchObject({ payload: { outcome: "confirmation_required" } });
    expect(repo.puts).toBe(0);
    tool.typedVerbatim = true;
    expect(await handleIntakeToolCall(write({ operation_id: "op-typed" }), tool)).toMatchObject({ payload: { outcome: "done" } });
    expect(repo.puts).toBe(1);
    const rows = [...journal()!.rows.values()];
    expect(rows.map(row => [row.route, row.admission, row.status])).toEqual([
      ["window", "confirm", "awaiting_confirmation"], ["window", "direct_typed", "done"],
    ]);
    expect(JSON.stringify(rows)).not.toContain(TEXT);
  });

  it("refuses an attested Siri or voice request before any journal row or write", async () => {
    for (const route of ["voice", "siri"] as const) {
      const { tool, repo, journal } = context();
      tool.clientRoute = route;
      tool.typedVerbatim = true;
      expect(await handleIntakeToolCall(write(), tool)).toMatchObject({ payload: { outcome: "invalid_request" } });
      expect(repo.puts).toBe(0);
      expect(journal()?.rows.size ?? 0).toBe(0);
    }
  });
});
