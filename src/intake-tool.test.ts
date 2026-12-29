import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_ROUTE_HEADER, GATEWAY_AUTH_HEADER, gatewayClientRoute, gatewayTypedVerbatim, TYPED_VERBATIM_HEADER, handleIntakeToolCall, INTAKE_TOOL, intakeWriteEnabled,
  type IntakeToolContext,
} from "./intake-tool.js";
import { createDestinationSnapshot, verifyOwner, type EnabledDestination, type VerifiedOwner } from "./layers/intake-destinations.js";
import { blobSha, INBOX, key, MemoryAcceptances, MemoryJournal, MemoryRepo, SOURCE, WP_INBOX } from "./test-support/intake-fakes.js";
import type { MemoryNoteTestTarget } from "./layers/memory-note-intake.js";
import { NOTE_ID, proposalText, storedNoteText } from "./test-support/memory-note-fixtures.js";

/** The commit a fake listing was taken at; every read of that reading must ask for it. */
const LISTED_AT = "c".repeat(40);
/** A fake listing of names; the sha is a placeholder for names that are never read. */
const listed = (names: string[]) => ({ commit: LISTED_AT, entries: names.map(name => ({ name, link: false, sha: "e".repeat(40) })) });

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
  const acceptances = new MemoryAcceptances();
  const opened: string[] = [];
  const list = { revision: 4, entries: [...ENTRIES] };
  const settings = {
    saved: [] as Array<{ account: string; entry: EnabledDestination }>,
    writable: true,
    checked: [] as Array<{ source: string; path: string }>,
    expected: [] as Array<{ repository: string; branch: string } | undefined>,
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
    checkWritable: async (target, expected) => {
      settings.checked.push(target);
      settings.expected.push(expected);
      return { ready: settings.writable, checks: { source_connected: true, write_access: settings.writable } };
    },
    readNoteInbox: async () => settings.noteInbox,
    openJournal: owner => {
      opened.push(owner.accountId);
      if (!journals.has(owner.accountId)) journals.set(owner.accountId, new MemoryJournal(owner.accountId));
      return journals.get(owner.accountId)!;
    },
    openAcceptances: () => acceptances,
    openFile: async target => repo.access(target.path),
    // The repository's own listing: every file with the sha a read returns for it.
    listFileNames: async directory => ({
      commit: LISTED_AT,
      entries: await Promise.all([...repo.files.entries()].filter(([path]) => path.startsWith(`${directory.path}/`))
        .map(async ([path, content]) => ({ name: path.slice(directory.path.length + 1), link: false, sha: await blobSha(content) }))),
    }),
    authorizeWrite: async () => null,
    memoryNoteTargets: [] as MemoryNoteTestTarget[],
    gatewayRequestId: "gw-1",
    clientRoute: null,
    typedVerbatim: false,
    now: () => new Date("2026-12-13T10:00:00Z"),
    newLeaseToken: () => crypto.randomUUID(),
  };
  return { tool, repo, acceptances, journal: () => journals.get(principalAccountId), opened, settings };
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

  describe("work product folders with and without zero padding", () => {
    const PADDED = "inbox/WP-034/INBOX.md";
    const PLAIN = "inbox/WP-34/INBOX.md";
    const PADDED_CARD = "inbox/WP-034/WP-034.md";
    const PLAIN_CARD = "inbox/WP-34/WP-34.md";

    it("enables the inbox next to a padded card", async () => {
      const { tool, repo } = context();
      repo.files.set(PADDED_CARD, "# Card\n");
      expect(await handleIntakeToolCall(change("enable", { path: PADDED }), tool)).toMatchObject({ kind: "ok", payload: { outcome: "ok", enabled: true } });
    });

    it("names the right mailbox when the card is under the other spelling", async () => {
      const { tool, repo, settings } = context();
      repo.files.set(PADDED_CARD, "# Card\n");
      expect(await handleIntakeToolCall(change("enable", { path: PLAIN }), tool)).toMatchObject({ kind: "ok", payload: {
        success: false, outcome: "wp_card_other_spelling", message: expect.stringContaining(PADDED),
      } });
      expect(settings.saved).toEqual([]);
    });

    it.each([PADDED, PLAIN])("refuses %s while the number has two cards, naming both", async path => {
      const { tool, repo, settings } = context();
      repo.files.set(PADDED_CARD, "# Card\n");
      repo.files.set(PLAIN_CARD, "# Card\n");
      const refused = await handleIntakeToolCall(change("enable", { path }), tool);
      expect(refused).toMatchObject({ kind: "ok", payload: { success: false, outcome: "wp_card_duplicate" } });
      const { message } = (refused as { payload: { message: string } }).payload;
      expect(message).toContain(PADDED_CARD);
      expect(message).toContain(PLAIN_CARD);
      expect(settings.saved).toEqual([]);
    });

    it("does not enable while the other card cannot be read", async () => {
      const { tool, repo, settings } = context();
      repo.files.set(PADDED_CARD, "# Card\n");
      repo.unavailable.add(PLAIN_CARD);
      expect(await handleIntakeToolCall(change("enable", { path: PADDED }), tool)).toMatchObject({ kind: "ok", payload: {
        success: false, outcome: "not_ready", checks: { card_readable: false },
      } });
      expect(settings.saved).toEqual([]);
    });
  });

  it("says, when the inbox is switched off, that saving the quick-notes inbox again switches it back on", async () => {
    const { tool } = context();
    const off = await handleIntakeToolCall(change("disable", { kind: "inbox", path: INBOX }), tool);
    expect(off).toMatchObject({ kind: "ok", payload: { outcome: "ok", enabled: false, message: expect.stringContaining("note_inbox") } });
    const wpOff = await handleIntakeToolCall(change("disable", { path: WP_INBOX }), tool);
    expect((wpOff as { payload: { message: string } }).payload.message).not.toContain("note_inbox");
  });

  it("refuses to enable memory notes outside the test path, without any check", async () => {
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

describe("handleIntakeToolCall: memory_note test path (WP-589 F29, I-48)", () => {
  const MEMORY = "tester/PD-memory-test";
  const PATH = `notes/proverka-zapisi-iz-okna--${NOTE_ID}.md`;
  const TARGET: MemoryNoteTestTarget = { accountId: "account-1", source: MEMORY, repository: MEMORY, branch: "main" };
  const memory = (over: Record<string, unknown> = {}) =>
    ({ action: "write", operation_id: "mem-op-1", kind: "memory_note", source: MEMORY, text: proposalText(), ...over });
  const change = (action: string, over: Record<string, unknown> = {}) => ({ action, ...over });

  async function enabled(targets: MemoryNoteTestTarget[] = [TARGET]) {
    const setup = context();
    setup.tool.memoryNoteTargets = targets;
    const openJournal = setup.tool.openJournal;
    setup.tool.openJournal = owner => {
      const journal = openJournal(owner) as MemoryJournal;
      journal.enabled.add(key("memory_note", MEMORY, ""));
      return journal;
    };
    const on = await handleIntakeToolCall(change("enable", { kind: "memory_note", source: MEMORY, path: undefined }), setup.tool);
    return { ...setup, on };
  }

  it("stays refused for an account or source not in INTAKE_MEMORY_NOTE_TEST, before the journal", async () => {
    const { tool, repo, opened, settings } = context();
    expect(await handleIntakeToolCall(memory(), tool)).toMatchObject({ kind: "ok", payload: { outcome: "kind_not_available" } });
    tool.memoryNoteTargets = [{ ...TARGET, accountId: "account-2" }];
    expect(await handleIntakeToolCall(memory(), tool)).toMatchObject({ payload: { outcome: "kind_not_available" } });
    tool.memoryNoteTargets = [{ ...TARGET, source: "tester/PD-memory" }];
    expect(await handleIntakeToolCall(change("enable", { kind: "memory_note", source: MEMORY, path: undefined }), tool))
      .toMatchObject({ payload: { outcome: "kind_not_available" } });
    expect(opened).toEqual([]);
    expect(settings.checked).toEqual([]);
    expect(repo.puts).toBe(0);
  });

  it("enables the test destination only after checking that exact repository and branch", async () => {
    const { on, settings } = await enabled();
    expect(on).toMatchObject({ kind: "ok", payload: { success: true, enabled: true } });
    expect(settings.checked).toEqual([{ source: MEMORY, path: "notes" }]);
    expect(settings.expected).toEqual([{ repository: MEMORY, branch: "main", path: "notes" }]);
  });

  it("asks for confirmation, writes one note v2 at the path the platform built, and never twice", async () => {
    const { tool, repo, journal } = await enabled();
    expect(await handleIntakeToolCall(memory(), tool)).toMatchObject({
      payload: { outcome: "confirmation_required", destination: { kind: "memory_note", source: MEMORY, path: PATH }, provenance_codes: [] },
    });
    expect(repo.puts).toBe(0);
    const done = await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    expect(done).toMatchObject({ payload: { success: true, outcome: "done", destination: { path: PATH } } });
    const note = repo.files.get(PATH) ?? "";
    expect(note).toContain(`id: ${NOTE_ID}\n`);
    expect(note).toContain("version: 1\n");
    expect(note).toMatch(/source: \{ channel: "platform-intake:unknown", ref: "intake-operation:[0-9a-f]{32}", kind: "note"/);
    expect(repo.commits).toEqual([expect.stringMatching(/^memory: note saved /)]);
    expect(await handleIntakeToolCall(memory({ action: "confirm" }), tool)).toMatchObject({ payload: { outcome: "done", idempotent_replay: true } });
    expect(repo.puts).toBe(1);
    expect(JSON.stringify([...journal()!.rows.values()])).not.toContain("Выдуманный");
  });

  it("resolves a lost answer on an edit by reading the edited note, not as removed", async () => {
    const { tool, repo } = await enabled();
    await handleIntakeToolCall(memory(), tool);
    await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    const shown = (await repo.access(PATH).read() as { sha: string }).sha;
    const edit = memory({ operation_id: "mem-op-5", text: proposalText({ body: "Правка с потерянным ответом." }), expected_version: shown });
    const editing = { ...tool, now: () => new Date("2026-12-13T11:00:00Z") };
    await handleIntakeToolCall(edit, editing);
    repo.putModes = ["unknown_after_apply"];
    expect(await handleIntakeToolCall({ ...edit, action: "confirm" }, editing)).toMatchObject({ payload: { outcome: "unknown" } });
    const later = { ...tool, now: () => new Date("2026-12-13T11:05:00Z") };
    const resolved = await handleIntakeToolCall({ ...edit, action: "confirm" }, later);
    expect(resolved).toMatchObject({ payload: { outcome: "done", idempotent_replay: true } });
    expect((resolved as { payload: { removed_after_write?: boolean } }).payload.removed_after_write).toBeUndefined();
    expect(repo.puts).toBe(2);
  });

  it("resolves a lost GitHub answer by reading the note, never by a second write", async () => {
    const { tool, repo } = await enabled();
    repo.putModes = ["unknown_after_apply"];
    await handleIntakeToolCall(memory(), tool);
    expect(await handleIntakeToolCall(memory({ action: "confirm" }), tool)).toMatchObject({ payload: { outcome: "unknown" } });
    const later = { ...tool, now: () => new Date("2026-12-13T10:05:00Z") };
    expect(await handleIntakeToolCall(memory({ action: "confirm" }), later)).toMatchObject({ payload: { outcome: "done", idempotent_replay: true } });
    expect(repo.puts).toBe(1);
  });

  it("checks the exact repository, branch and notes path on write and on confirm, not only on enable", async () => {
    const { tool, settings } = await enabled();
    settings.expected.length = 0;
    await handleIntakeToolCall(memory(), tool);
    await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    expect(settings.expected).toEqual([
      { repository: MEMORY, branch: "main", path: "notes" }, { repository: MEMORY, branch: "main", path: "notes" },
    ]);
  });

  it("refuses a write to a source outside the list even for the listed account", async () => {
    const { tool, repo } = await enabled();
    expect(await handleIntakeToolCall(memory({ source: "tester/PD-memory" }), tool)).toMatchObject({ payload: { outcome: "kind_not_available" } });
    expect(repo.puts).toBe(0);
  });

  it("writes the route of the first call into the note's provenance, not the confirming call's", async () => {
    const { tool, repo } = await enabled();
    tool.clientRoute = "bot";
    await handleIntakeToolCall(memory(), tool);
    tool.clientRoute = "window";
    await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    expect(repo.files.get(PATH)).toContain('channel: "platform-intake:bot"');
    expect(repo.files.get(PATH)).toContain('author: { agent: "bot-window", host: "platform" }');
  });

  it("refuses a path from the window and a confirm with another text", async () => {
    const { tool, repo } = await enabled();
    expect(await handleIntakeToolCall(memory({ path: "notes/other.md" }), tool)).toMatchObject({ kind: "invalid" });
    await handleIntakeToolCall(memory(), tool);
    const other = proposalText({ body: "Другой выдуманный факт." });
    expect(await handleIntakeToolCall(memory({ action: "confirm", text: other }), tool)).toMatchObject({ payload: { outcome: "operation_conflict" } });
    expect(repo.puts).toBe(0);
  });

  it("does not overwrite an existing note on create, and edits only the version shown to the person", async () => {
    const { tool, repo } = await enabled();
    repo.files.set(PATH, "---\nschema_version: 2\nid: " + NOTE_ID + "\n---\nправка владельца\n");
    await handleIntakeToolCall(memory(), tool);
    expect(await handleIntakeToolCall(memory({ action: "confirm" }), tool)).toMatchObject({ payload: { outcome: "failed", message: expect.stringContaining("уже есть") } });
    expect(repo.files.get(PATH)).toContain("правка владельца");

    repo.files.delete(PATH);
    await handleIntakeToolCall(memory({ operation_id: "mem-op-2" }), tool);
    await handleIntakeToolCall(memory({ operation_id: "mem-op-2", action: "confirm" }), tool);
    const created = repo.files.get(PATH)!;
    const shown = (await repo.access(PATH).read() as { sha: string }).sha;
    const edited = proposalText({ body: "Уточнённый выдуманный факт." });

    const stale = memory({ operation_id: "mem-op-3", text: edited, expected_version: "0".repeat(40) });
    await handleIntakeToolCall(stale, tool);
    expect(await handleIntakeToolCall({ ...stale, action: "confirm" }, tool)).toMatchObject({ payload: { outcome: "failed", message: expect.stringContaining("версия владельца") } });
    expect(repo.files.get(PATH)).toBe(created);

    const edit = memory({ operation_id: "mem-op-4", text: edited, expected_version: shown });
    await handleIntakeToolCall(edit, tool);
    // The confirmation binds the version shown at the first step.
    expect(await handleIntakeToolCall({ ...edit, action: "confirm", expected_version: "1".repeat(40) }, tool))
      .toMatchObject({ payload: { outcome: "operation_conflict" } });
    expect(await handleIntakeToolCall({ ...edit, action: "confirm" }, tool)).toMatchObject({ payload: { outcome: "done" } });
    const after = repo.files.get(PATH)!;
    expect(after).toContain("version: 2\n");
    const sourceLine = (text: string) => text.split("\n").find(line => line.startsWith("source: "));
    expect(sourceLine(after)).toBe(sourceLine(created));
    expect(after.endsWith("Уточнённый выдуманный факт.\n")).toBe(true);
  });

  const DERIVED = 'source: { kind: derived, ref: "mac:observation.md", session: "s", observation: { executor: "Кими", role: "критик", method: "сверка" } }';
  const LEGACY = '{ channel: "import", ref: "tsekh-1:РП-73.md" }';

  it("tells the person before the confirmation what provenance is declared and what is not stored", async () => {
    const { tool, repo } = await enabled();
    const derived = memory({ text: proposalText({ header: DERIVED }) });
    expect(await handleIntakeToolCall(derived, tool)).toMatchObject({ payload: {
      outcome: "confirmation_required", evidence_ref: "declared", provenance_ignored: ["session"], provenance_codes: ["PROV_DERIVED_UNKNOWN_CONTEXT"],
    } });
    await handleIntakeToolCall({ ...derived, action: "confirm" }, tool);
    expect(repo.files.get(PATH)).toMatch(/ref: "mac:observation\.md".*operation: "intake-operation:[0-9a-f]{32}" \}/);
  });

  it("reviews the stored version after an edit and withholds the derived note from the startup preview", async () => {
    const { tool, repo } = await enabled();
    const derived = memory({ text: proposalText({ header: DERIVED }) });
    await handleIntakeToolCall(derived, tool);
    await handleIntakeToolCall({ ...derived, action: "confirm" }, tool);
    const sha = (await repo.access(PATH).read() as { sha: string }).sha;
    const edit = memory({ operation_id: "mem-op-2", expected_version: sha, text: proposalText({ body: "Правка." }) });
    await handleIntakeToolCall(edit, tool);
    expect(await handleIntakeToolCall({ ...edit, action: "confirm" }, tool)).toMatchObject({
      payload: { outcome: "done", provenance_codes: ["PROV_DERIVED_UNKNOWN_CONTEXT"], provenance_ignored: [] },
    });
    const controlId = "mem_01M9GDD11C4H976P6ZR942YMD3";
    repo.files.set(`notes/control--${controlId}.md`, storedNoteText({ source: LEGACY, name: "Контроль" }).replace(NOTE_ID, controlId));
    const edited = (await repo.access(PATH).read() as { sha: string }).sha;
    expect(await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, tool)).toEqual({ kind: "ok", payload: {
      success: true, outcome: "ok", note_id: NOTE_ID, sha: edited, version: 2, legacy: false, kind: "derived", under_review: true,
      stored_evidence: "present", provenance_codes: ["PROV_DERIVED_UNKNOWN_CONTEXT"],
    } });
    expect(await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, tool)).toEqual({ kind: "ok", payload: {
      success: true, outcome: "ok", reading: "direct_test_stand", notes_read: 2, notes: [{ name: "Контроль", description: "Выдуманное описание" }],
      omitted: 0, identifiers_found: 0, under_review: 1, unreadable: 0, accepted_conclusions: { notes: [], omitted: 0, identifiers_found: 0 },
      person_confirmation: "not_verified",
    } });
  });

  it("never replaces a hot note's shown text through an edit without a kind, end to end", async () => {
    const { tool, repo } = await enabled();
    await handleIntakeToolCall(memory(), tool);
    await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    const hot = repo.files.get(PATH)!.replace("horizon: warm", "horizon: hot");
    repo.files.set(PATH, hot);
    const sha = (await repo.access(PATH).read() as { sha: string }).sha;
    const text = proposalText().replace(/^description: .*$/m, 'description: "Вывод под видом заметки"');
    const edit = memory({ operation_id: "mem-op-2", expected_version: sha, text });
    await handleIntakeToolCall(edit, tool);
    expect(await handleIntakeToolCall({ ...edit, action: "confirm" }, tool)).toMatchObject({ payload: { outcome: "failed" } });
    expect(repo.files.get(PATH)).toBe(hot);
    const preview = await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, tool);
    expect(JSON.stringify(preview)).toContain("Вымышленная заметка для пробы");
    expect(JSON.stringify(preview)).not.toContain("Вывод под видом заметки");
  });

  it("gives an edit's codes only for the version the answer is about", async () => {
    const { tool, repo } = await enabled();
    const derived = memory({ text: proposalText({ header: DERIVED }) });
    await handleIntakeToolCall(derived, tool);
    await handleIntakeToolCall({ ...derived, action: "confirm" }, tool);
    const sha = (await repo.access(PATH).read() as { sha: string }).sha;
    const edit = memory({ operation_id: "mem-op-2", expected_version: sha, text: proposalText({ body: "Правка." }) });
    const changeByOwner = () => repo.files.set(PATH, `${repo.files.get(PATH)}Строка владельца.\n`);
    const shown = repo.files.get(PATH)!;

    changeByOwner();
    const stale = await handleIntakeToolCall(edit, tool);
    expect(stale).toMatchObject({ payload: { outcome: "confirmation_required" } });
    expect((stale as { payload: object }).payload).not.toHaveProperty("provenance_codes");

    repo.files.set(PATH, shown);
    expect(await handleIntakeToolCall(edit, tool)).toMatchObject({ payload: { provenance_codes: ["PROV_DERIVED_UNKNOWN_CONTEXT"] } });
    await handleIntakeToolCall({ ...edit, action: "confirm" }, tool);
    changeByOwner();
    const replay = await handleIntakeToolCall({ ...edit, action: "confirm" }, tool);
    expect(replay).toMatchObject({ payload: { outcome: "done", idempotent_replay: true } });
    expect((replay as { payload: object }).payload).not.toHaveProperty("provenance_codes");
  });

  it("opens nothing for the codes of a refused edit, and keeps the receipt of a written one when reading them fails", async () => {
    const { tool, repo } = await enabled();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await handleIntakeToolCall(memory(), tool);
    await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    const sha = (await repo.access(PATH).read() as { sha: string }).sha;
    const edit = memory({ operation_id: "mem-op-2", expected_version: sha, text: proposalText({ body: "Правка." }) });

    const openFile = vi.fn(tool.openFile);
    const denied = await handleIntakeToolCall(edit, { ...tool, openFile, authorizeWrite: async () => ({ code: -32003 }) });
    expect(denied).toMatchObject({ kind: "denied" });
    expect(openFile).not.toHaveBeenCalled();

    await handleIntakeToolCall(edit, tool);
    const failing: typeof tool.openFile = async target => {
      if (repo.puts > 1) throw new TypeError("network");
      return tool.openFile(target);
    };
    const written = await handleIntakeToolCall({ ...edit, action: "confirm" }, { ...tool, openFile: failing });
    expect(written).toMatchObject({ payload: { success: true, outcome: "done" } });
    expect((written as { payload: object }).payload).not.toHaveProperty("provenance_codes");
    expect(repo.puts).toBe(2);
  });

  it("names no file, address or body of an unreadable note in the answer or the log", async () => {
    const { tool, repo } = await enabled();
    const logs = [vi.spyOn(console, "info"), vi.spyOn(console, "error")].map(spy => spy.mockImplementation(() => {}));
    repo.files.set(`notes/РП-73--${NOTE_ID}.md`, storedNoteText({ source: '{ channel: "c", ref: "mac:secret.md"' }) + "секретное тело");
    const answers = [
      await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, tool),
      await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, tool),
    ];
    expect(answers).toMatchObject([{ payload: { outcome: "unreadable" } }, { payload: { outcome: "ok", notes: [], unreadable: 1 } }]);
    expect(JSON.stringify([answers, logs.map(log => log.mock.calls)])).not.toMatch(/РП-73|секретное|secret\.md/);
  });

  it("reads nothing outside the test destination, without the scope or with another repository", async () => {
    const { tool, settings } = await enabled();
    const list = vi.spyOn(tool, "listFileNames");
    const calls = [{ action: "review", source: MEMORY, note_id: NOTE_ID }, { action: "startup_preview", source: MEMORY }];
    for (const call of calls) {
      expect(await handleIntakeToolCall({ ...call, source: "tester/PD-memory" }, tool)).toMatchObject({ payload: { outcome: "kind_not_available" } });
      expect(await handleIntakeToolCall(call, { ...tool, authorizeWrite: async () => ({ code: -32003 }) })).toMatchObject({ kind: "denied" });
      settings.writable = false;
      expect(await handleIntakeToolCall(call, tool)).toMatchObject({ payload: { outcome: "no_access" } });
      settings.writable = true;
    }
    expect(list).not.toHaveBeenCalled();
    expect(await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: "../x" }, tool)).toMatchObject({ kind: "invalid" });
  });

  it("reads every file of a review or a preview at the commit the list was taken at", async () => {
    const { tool, repo } = await enabled();
    repo.files.set(PATH, "x");
    const refs: Array<string | undefined> = [];
    const openFile: IntakeToolContext["openFile"] = async target => {
      const file = repo.access(target.path);
      return { ...file, read: async ref => { refs.push(ref); return file.read(ref); } };
    };
    await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, { ...tool, openFile });
    await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, { ...tool, openFile });
    expect(refs.length).toBeGreaterThanOrEqual(2);
    expect(refs.every(ref => ref === LISTED_AT)).toBe(true);
  });

  it("lists the notes on the branch the target check accepted", async () => {
    const { tool } = await enabled();
    const list = vi.spyOn(tool, "listFileNames");
    await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, tool);
    await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, tool);
    expect(list.mock.calls.map(call => call[1])).toEqual([TARGET.branch, TARGET.branch]);
  });

  it("refuses a review and a preview when a note file is a link, naming it by note id and never by file name", async () => {
    const { tool, repo } = await enabled();
    repo.files.set(PATH, storedNoteText({ source: '{ channel: "c", ref: "r" }' }));
    const withLink = { ...tool, listFileNames: async () => ({ commit: LISTED_AT, entries: [
      { name: `РП-73-ссылка--${NOTE_ID}.md`, link: true, sha: "f".repeat(40) },
      { name: "без-id.md", link: true, sha: "f".repeat(40) },
    ] }) };
    const answers = [
      await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, withLink),
      await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, withLink),
    ];
    for (const answer of answers) expect(answer).toMatchObject({ payload: { success: false, outcome: "link_in_notes", links: 2, note_ids: [NOTE_ID] } });
    expect(JSON.stringify(answers)).not.toMatch(/РП-73|ссылка--|без-id/);
  });

  it("refuses a file whose read at the listed commit is not the blob the listing recorded", async () => {
    const { tool, repo } = await enabled();
    repo.files.set(PATH, storedNoteText({ source: '{ channel: "c", ref: "r" }' }));
    const name = PATH.slice("notes/".length);
    const stale = { ...tool, listFileNames: async () => ({ commit: LISTED_AT, entries: [{ name, link: false, sha: "0".repeat(40) }] }) };
    expect(await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, stale)).toMatchObject({ payload: { outcome: "note_read_failed" } });
    expect(await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, stale)).toMatchObject({ payload: { outcome: "note_read_failed" } });
  });

  it("refuses a partial preview: an unlisted, oversized or unread store is not shown as an empty one", async () => {
    const { tool, repo } = await enabled();
    const preview = (over: Partial<IntakeToolContext> = {}) => handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, { ...tool, ...over });
    expect(await preview({ listFileNames: async () => null })).toMatchObject({ payload: { outcome: "github_unavailable" } });
    // The folder was listed: a listed file that does not read is named apart from an unreadable folder.
    expect(await preview({ listFileNames: async () => listed(["gone.md"]) })).toMatchObject({ payload: { outcome: "note_read_failed" } });
    const answering = (read: unknown) => ({ read: async () => read, release: async () => {} }) as unknown as Awaited<ReturnType<IntakeToolContext["openFile"]>>;
    repo.files.set(PATH, "x");
    // GitHub's "too large" counts only for the blob the tree listed; about another blob it is a failed read.
    const tooLarge = answering({ state: "too_large", sha: await blobSha("x") });
    expect(await preview({ openFile: async () => tooLarge })).toMatchObject({ payload: { outcome: "file_too_large" } });
    const review = { action: "review", source: MEMORY, note_id: NOTE_ID };
    expect(await handleIntakeToolCall(review, { ...tool, openFile: async () => tooLarge })).toMatchObject({ payload: { outcome: "file_too_large" } });
    // A large file and a failed read in one snapshot: the failed read is named, not hidden behind the size.
    repo.files.set(`notes/zz--mem_01M9GDD11C4H976P6ZR942YMD3.md`, "y");
    const mixed: IntakeToolContext["openFile"] = async target => (target.path === PATH ? tooLarge : answering({ state: "missing" }));
    expect(await preview({ openFile: mixed })).toMatchObject({ payload: { outcome: "note_read_failed" } });
    repo.files.delete(`notes/zz--mem_01M9GDD11C4H976P6ZR942YMD3.md`);
    for (const failed of [answering({ state: "too_large", sha: "0".repeat(40) }), answering({ state: "too_large" }), answering({ state: "missing" })]) {
      expect(await preview({ openFile: async () => failed })).toMatchObject({ payload: { outcome: "note_read_failed" } });
      // A file the tree of this commit lists cannot be "not found": a failed read is not a missing note.
      expect(await handleIntakeToolCall(review, { ...tool, openFile: async () => failed })).toMatchObject({ payload: { outcome: "note_read_failed" } });
    }
    repo.files.set(`notes/copy--${NOTE_ID}.md`, "x");
    expect(await handleIntakeToolCall(review, tool)).toMatchObject({ payload: { outcome: "ambiguous" } });
    expect(await preview()).toMatchObject({ payload: { outcome: "ambiguous" } });
    // An id-like piece earlier in the name does not hide the duplicate.
    const names = [`a--mem_A--${NOTE_ID}.md`, `b--${NOTE_ID}.md`];
    expect(await preview({ listFileNames: async () => listed(names) })).toMatchObject({ payload: { outcome: "ambiguous" } });
    expect(await handleIntakeToolCall(review, { ...tool, listFileNames: async () => listed(names) })).toMatchObject({ payload: { outcome: "ambiguous" } });
    expect(await handleIntakeToolCall({ ...review, note_id: "mem_01M9GDD11C4H976P6ZR942YMD3" }, tool)).toMatchObject({ payload: { outcome: "not_found" } });
    for (let i = 0; i < 21; i++) repo.files.set(`notes/${i}.md`, "x");
    expect(await preview()).toMatchObject({ payload: { outcome: "too_many_notes" } });
  });

  it("leaves a note closed to the platform out: review refuses it, the startup preview silently skips it (WP-589 F31 slice 2, part 1b)", async () => {
    const { tool, repo } = await enabled();
    repo.files.set(PATH, "x");
    const closed = { read: async () => ({ state: "closed", sha: await blobSha("x") }), release: async () => {} } as unknown as
      Awaited<ReturnType<IntakeToolContext["openFile"]>>;
    const viaClosed = { ...tool, openFile: async () => closed };
    expect(await handleIntakeToolCall({ action: "review", source: MEMORY, note_id: NOTE_ID }, viaClosed))
      .toMatchObject({ payload: { success: false, outcome: "closed_to_platform" } });
    const preview = await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, viaClosed) as { payload: Record<string, unknown> };
    expect(preview.payload).toMatchObject({ success: true, notes_read: 1, notes: [], unreadable: 0, under_review: 0 });
    expect(preview.payload).not.toHaveProperty("closed_to_platform");
    // A closed note next to a too large one: the size is named, the closed one is not a failed read.
    repo.files.set(`notes/zz--mem_01M9GDD11C4H976P6ZR942YMD3.md`, "y");
    const tooLarge = { read: async () => ({ state: "too_large", sha: await blobSha("y") }), release: async () => {} } as unknown as
      Awaited<ReturnType<IntakeToolContext["openFile"]>>;
    const mixed: IntakeToolContext["openFile"] = async target => (target.path === PATH ? closed : tooLarge);
    expect(await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, { ...tool, openFile: mixed }))
      .toMatchObject({ payload: { outcome: "file_too_large" } });
    repo.files.delete(`notes/zz--mem_01M9GDD11C4H976P6ZR942YMD3.md`);
    // A "closed" answer about another blob than the listing recorded is a failed read, like "too large".
    const stale = { read: async () => ({ state: "closed", sha: "0".repeat(40) }), release: async () => {} } as unknown as
      Awaited<ReturnType<IntakeToolContext["openFile"]>>;
    expect(await handleIntakeToolCall({ action: "startup_preview", source: MEMORY }, { ...tool, openFile: async () => stale }))
      .toMatchObject({ payload: { outcome: "note_read_failed" } });
  });

  it("re-checks the repository on every call, quarantines secrets, refuses hot and offers no undo", async () => {
    const { tool, repo, settings } = await enabled();
    settings.writable = false;
    expect(await handleIntakeToolCall(memory(), tool)).toMatchObject({ payload: { outcome: "no_access" } });
    settings.writable = true;
    expect(await handleIntakeToolCall(memory({ text: proposalText({ body: SECRET_TEXT }) }), tool)).toMatchObject({ payload: { outcome: "quarantine" } });
    expect(await handleIntakeToolCall(memory({ text: proposalText().replace("horizon: warm", "horizon: hot") }), tool)).toMatchObject({ kind: "invalid" });
    await handleIntakeToolCall(memory(), tool);
    await handleIntakeToolCall(memory({ action: "confirm" }), tool);
    expect(await handleIntakeToolCall({ action: "undo", operation_id: "mem-op-1" }, tool))
      .toMatchObject({ payload: { outcome: "invalid_request", message: expect.stringContaining("Отмены у заметки памяти нет") } });
    expect(repo.files.has(PATH)).toBe(true);
  });

  describe("accepting a conclusion", () => {
    const OBSERVATION = 'observation: { executor: "a", role: "b", method: "c" }';
    const GAP = '{ status: "not_applicable", why: "вне РП" }';
    const RESTORED = `{ channel: "c", ref: "mac:observation", kind: "derived", session: "2026-12-11-20-x", ${OBSERVATION}, context_gaps: { wp: ${GAP} } }`;
    const UNKNOWN = RESTORED.replace("not_applicable", "unknown");
    const accept = (sha: string, over: Record<string, unknown> = {}) =>
      ({ action: "accept", operation_id: "acc-1", source: MEMORY, note_id: NOTE_ID, expected_version: sha, ...over });

    async function stored(source = RESTORED, text: Partial<Parameters<typeof storedNoteText>[0]> = {}) {
      const setup = await enabled();
      const put = async (content: string) => {
        setup.repo.files.set(PATH, content);
        return (await setup.repo.access(PATH).read() as { sha: string }).sha;
      };
      const call = (args: Record<string, unknown>) => handleIntakeToolCall(args, setup.tool);
      return { ...setup, put, call, sha: await put(storedNoteText({ source, ...text })) };
    }

    it("shows the text first, accepts on the second step and outputs the conclusion until the next edit", async () => {
      const { call, put, sha, tool, repo, acceptances } = await stored();
      expect(await call({ action: "startup_preview", source: MEMORY })).toMatchObject({ payload: { notes: [], under_review: 1 } });
      expect(await call(accept(sha))).toEqual({ kind: "ok", payload: {
        success: false, outcome: "confirmation_required", operation_id: "acc-1", note_id: NOTE_ID, version: 1, sha, provenance_codes: [], stored_evidence: "present",
        note_text: repo.files.get(PATH),
        message: expect.stringContaining("confirm_accept"),
      } });
      expect(await call({ action: "review", source: MEMORY, note_id: NOTE_ID })).toMatchObject({ payload: { under_review: true } });

      tool.clientRoute = "window";
      const confirmed = await call(accept(sha, { action: "confirm_accept" }));
      expect(confirmed).toMatchObject({ payload: { success: true, outcome: "accepted", sha, person_confirmation: "not_verified" } });
      expect((confirmed as { payload: object }).payload).not.toHaveProperty("publishable");
      expect([...acceptances.rows.values()]).toMatchObject([{ fileSha: sha, noteVersion: 1, route: "window" }]);
      expect(await call({ action: "review", source: MEMORY, note_id: NOTE_ID })).toMatchObject({ payload: { kind: "derived", under_review: false } });
      const shown = { name: "Выдуманная заметка", description: "Выдуманное описание" };
      expect(await call({ action: "startup_preview", source: MEMORY })).toMatchObject({
        payload: { notes: [shown], under_review: 0, accepted_conclusions: { notes: [shown], identifiers_found: 0 } },
      });
      expect(await call(accept(sha, { action: "confirm_accept" }))).toMatchObject({ payload: { success: true, outcome: "already_accepted" } });
      expect(repo.puts).toBe(0);

      await put(storedNoteText({ source: RESTORED, version: 2, description: "Правка" }));
      expect(await call({ action: "startup_preview", source: MEMORY })).toMatchObject({
        payload: { notes: [], under_review: 1, accepted_conclusions: { notes: [] } },
      });
    });

    it("accepts a conclusion with an internal number in its name, but says on every step that the output will not show it", async () => {
      const { call, sha, put } = await stored(RESTORED, { name: "Вывод по РП-73" });
      const warned = { publishable: false, unpublishable_reasons: ["internal_identifier_in_title"], message: expect.stringContaining("не попадёт") };
      expect(await call(accept(sha))).toMatchObject({ payload: { outcome: "confirmation_required", ...warned } });
      expect(await call(accept(sha, { action: "confirm_accept" }))).toMatchObject({ payload: { success: true, outcome: "accepted", ...warned } });
      expect(await call(accept(sha, { action: "confirm_accept" }))).toMatchObject({ payload: { success: true, outcome: "already_accepted", ...warned } });
      // Accepted and counted, never output: the warning told the truth.
      expect(await call({ action: "startup_preview", source: MEMORY })).toMatchObject({
        payload: { under_review: 0, accepted_conclusions: { notes: [], identifiers_found: 1 } },
      });

      const both = await put(storedNoteText({ source: RESTORED, version: 2, name: "Вывод по РП-73", description: "См. WP-12" }));
      expect(await call(accept(both, { operation_id: "acc-2" }))).toMatchObject({
        payload: { publishable: false, unpublishable_reasons: ["internal_identifier_in_title", "internal_identifier_in_description"] },
      });
      // A refusal is about something else, so it carries no publication check.
      const refused = await call(accept(sha, { operation_id: "acc-3" }));
      expect(refused).toMatchObject({ payload: { outcome: "version_conflict" } });
      const refusal = (refused as { payload: { message: string } }).payload;
      expect(refusal).not.toHaveProperty("publishable");
      expect(refusal).not.toHaveProperty("unpublishable_reasons");
      expect(refusal.message).not.toContain("не попадёт");
    });

    it("accepts only what was shown: no first step, another version, another note or a late confirmation", async () => {
      const { call, put, sha, tool, acceptances } = await stored();
      const confirm = (over: Record<string, unknown> = {}) => call(accept(sha, { action: "confirm_accept", ...over }));
      expect(await confirm()).toMatchObject({ payload: { outcome: "confirmation_missing" } });
      await call(accept(sha));
      tool.now = () => new Date("2026-12-14T10:00:01Z");
      expect(await confirm()).toMatchObject({ payload: { outcome: "retry_window_expired" } });
      tool.now = () => new Date("2026-12-13T11:00:00Z");
      const edited = await put(storedNoteText({ source: RESTORED, version: 2 }));
      expect(await confirm()).toMatchObject({ payload: { outcome: "version_conflict" } });
      expect(await confirm({ expected_version: edited })).toMatchObject({ payload: { outcome: "operation_conflict" } });
      expect([...acceptances.rows.values()].filter(row => row.acceptedAt)).toEqual([]);
    });

    it.each([
      ["an unknown context", UNKNOWN, {}, "provenance_incomplete"],
      ["no evidence address", RESTORED.replace('ref: "mac:observation", ', ""), {}, "provenance_incomplete"],
      ["the note's own operation in place of the evidence", RESTORED.replace("mac:observation", "intake-operation:abc"), {}, "provenance_incomplete"],
      ["a plain note", RESTORED.replace("derived", "note"), {}, "not_a_conclusion"],
      ["a note from before the rule", LEGACY, {}, "not_a_conclusion"],
      ["a secret added past the intake screen", RESTORED, { description: SECRET_TEXT }, "quarantine"],
      ["a text too long to show in full", RESTORED, { description: "д".repeat(8000) }, "too_large"],
    ])("refuses %s on both steps and shows no text", async (_case, source, text, outcome) => {
      const { call, sha, acceptances } = await stored(source, text);
      for (const action of ["accept", "confirm_accept"]) {
        const answer = await call(accept(sha, { action }));
        expect(answer).toMatchObject({ payload: { success: false, outcome } });
        expect((answer as { payload: object }).payload).not.toHaveProperty("note_text");
      }
      expect(acceptances.rows.size).toBe(0);
    });

    it("accepts a conclusion whose observation is described at the evidence address, with the reminder shown", async () => {
      const { call, sha } = await stored(RESTORED.replace(`${OBSERVATION}, `, ""));
      expect(await call(accept(sha))).toMatchObject({
        payload: { outcome: "confirmation_required", provenance_codes: ["PROV_DERIVED_OBSERVATION_BY_REF"] },
      });
    });

    it("keeps a conclusion written from a window under review until the owner restores its context in the store", async () => {
      const { call, tool, repo, put } = await stored();
      repo.files.delete(PATH);
      const derived = memory({ text: proposalText({ header: DERIVED }) });
      await handleIntakeToolCall(derived, tool);
      await handleIntakeToolCall({ ...derived, action: "confirm" }, tool);
      const written = repo.files.get(PATH)!;
      expect(await call(accept(await put(written)))).toMatchObject({
        payload: { outcome: "provenance_incomplete", provenance_codes: ["PROV_DERIVED_UNKNOWN_CONTEXT"], stored_evidence: "present" },
      });
      const sha = await put(written.replaceAll('status: "unknown"', 'status: "not_applicable"'));
      expect(await call(accept(sha))).toMatchObject({ payload: { outcome: "confirmation_required" } });
      expect(await call(accept(sha, { action: "confirm_accept" }))).toMatchObject({ payload: { outcome: "accepted" } });
    });

    it("needs the shown version and the same gate as the other actions on stored notes", async () => {
      const { call, sha, tool, acceptances } = await stored();
      expect(await call(accept(sha, { expected_version: undefined }))).toMatchObject({ kind: "invalid" });
      expect(await call(accept(sha, { operation_id: undefined }))).toMatchObject({ kind: "invalid" });
      expect(await call(accept(sha, { source: "tester/PD-memory" }))).toMatchObject({ payload: { outcome: "kind_not_available" } });
      expect(await handleIntakeToolCall(accept(sha), { ...tool, authorizeWrite: async () => ({ code: -32003 }) })).toMatchObject({ kind: "denied" });
      expect(acceptances.rows.size).toBe(0);
    });
  });
});
