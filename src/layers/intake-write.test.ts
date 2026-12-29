// Acceptance scenarios for the one storing function (WP-589 D18 stage 2, design §2 "Приёмка"):
// only a consumed admission is stored, the owner is re-checked, a destination outside the inbox
// needs two steps, switching off THIS destination stops the send, a repeat never writes twice,
// an old quick-note row is still matched by its formula, and the journal never holds the text.
import { describe, expect, it, vi } from "vitest";
import {
  consumeAdmittedIntake, createDestinationSnapshot, reviewIntake, verifyOwner,
  type AdmittedIntake, type EnabledDestination, type VerifiedOwner,
} from "./intake-destinations.js";
import { noteMarkerId, sha256Hex } from "./notes-format.js";
import { NOTE_LEASE_MS, NOTE_RETRY_WINDOW_MS, noteFingerprintV1 } from "./notes.js";
import {
  INTAKE_FINGERPRINT_VERSION, intakeFingerprint, matchesOperation, readIntakeOperation, storeAdmittedIntake, undoIntake,
  type IntakeDependencies, type IntakeOperationRow, type IntakeRoute,
} from "./intake-write.js";
import { INBOX, key, MemoryJournal, MemoryRepo, SOURCE, WP_CARD, WP_INBOX } from "../test-support/intake-fakes.js";

vi.mock("../auth.js", () => ({
  verifyJwtLocally: vi.fn(async (_oryUrl: string, token: string) =>
    ({ "token-1": "account-1", "token-2": "account-2" } as Record<string, string>)[token] ?? null),
}));

const TEXT = "Позвонить про отчёт. Детали потом";

async function owner(token: string): Promise<VerifiedOwner> {
  const verified = await verifyOwner("https://ory.example.test", token);
  if (!verified) throw new Error("test token was not accepted");
  return verified;
}

const DEFAULT_ENTRIES: EnabledDestination[] = [
  { kind: "inbox", source: SOURCE, path: INBOX, enabled: true },
  { kind: "wp_inbox", source: SOURCE, path: WP_INBOX, enabled: true },
  { kind: "wp_inbox", source: SOURCE, path: "inbox/WP-034/INBOX.md", enabled: true },
  { kind: "memory_note", source: "example/memory", enabled: true },
];

async function setup(accountToken = "token-1") {
  const person = await owner(accountToken);
  const journal = new MemoryJournal(person.accountId);
  const repo = new MemoryRepo();
  let clock = new Date("2026-12-13T10:00:00Z");
  const deps: IntakeDependencies = {
    journal,
    openFile: async target => repo.access(target.path),
    authorize: async () => null,
    now: () => clock,
    newLeaseToken: () => crypto.randomUUID(),
  };
  const admit = (kind: string, path: string, text = TEXT, source = SOURCE): AdmittedIntake => {
    const snapshot = createDestinationSnapshot(person, "3", DEFAULT_ENTRIES);
    const review = reviewIntake({ kind, source, path, text }, snapshot, person);
    if (review.kind !== "admitted") throw new Error(`expected admission, got ${review.kind}`);
    return consumeAdmittedIntake(review.intake);
  };
  // Default: the assistant window attested a hand-typed text, the one case written without asking.
  const store = (
    intake: AdmittedIntake, operationId = "op-1",
    extra: { confirming?: boolean; route?: IntakeRoute | null; typedVerbatim?: boolean } = {},
  ) => {
    const route = extra.route === undefined ? "window" : extra.route;
    return storeAdmittedIntake(deps, {
      intake, owner: person, operationId, route, typedVerbatim: extra.typedVerbatim ?? route === "window", confirming: extra.confirming ?? false,
    });
  };
  return { person, journal, repo, deps, admit, store, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

const blocksIn = (content: string | undefined) => (content?.match(/<!-- iwe-note:v2:[0-9a-f]{32}:start -->/g) ?? []).length;
const entriesIn = (content: string | undefined) => content?.split("\n").filter(line => line.startsWith("## И-")) ?? [];

describe("storeAdmittedIntake: admission and owner", () => {
  it("asks to confirm a voice inbox write, writes it on confirm and keeps no text in the journal", async () => {
    const { journal, repo, admit, store } = await setup();
    expect(await store(admit("inbox", INBOX), "op-1", { route: "voice" })).toMatchObject({ outcome: "confirmation_required" });
    expect(repo.puts).toBe(0);
    const result = await store(admit("inbox", INBOX), "op-1", { route: "voice", confirming: true });
    expect(result).toMatchObject({ success: true, outcome: "done", destination: { kind: "inbox", source: SOURCE, path: INBOX } });
    expect(blocksIn(repo.files.get(INBOX))).toBe(1);
    expect(repo.files.get(INBOX)).toContain("· голос</sub>");
    const [row] = [...journal.rows.values()];
    expect(row).toMatchObject({ status: "done", destinationKind: "inbox", route: "voice", snapshotRevision: "3", admission: "confirm" });
    expect(JSON.stringify(row)).not.toContain("Позвонить");
  });

  it("refuses an admission that was not consumed, and the same consumed admission a second time", async () => {
    const { person, repo, admit, store } = await setup();
    const snapshot = createDestinationSnapshot(person, "3", DEFAULT_ENTRIES);
    const review = reviewIntake({ kind: "inbox", source: SOURCE, path: INBOX, text: TEXT }, snapshot, person);
    if (review.kind !== "admitted") throw new Error("expected admission");
    expect(await store(review.intake)).toMatchObject({ outcome: "not_admitted" });
    expect(await store({ ...review.intake })).toMatchObject({ outcome: "not_admitted" });

    const intake = admit("inbox", INBOX);
    expect(await store(intake)).toMatchObject({ outcome: "done" });
    expect(await store(intake, "op-2")).toMatchObject({ outcome: "not_admitted" });
    expect(repo.puts).toBe(1);
  });

  it("refuses another owner: the signed-in identity and the journal must be the admitted account", async () => {
    const { deps, admit } = await setup();
    const stranger = await owner("token-2");
    const asStranger = await storeAdmittedIntake(deps, {
      intake: admit("inbox", INBOX), owner: stranger, operationId: "op-1", route: "window", typedVerbatim: true, confirming: false,
    });
    expect(asStranger.outcome).toBe("owner_mismatch");

    const other = await setup("token-2");
    const pilot = await owner("token-1");
    const wrongJournal = await storeAdmittedIntake(other.deps, {
      intake: admit("inbox", INBOX), owner: pilot, operationId: "op-1", route: "window", typedVerbatim: true, confirming: false,
    });
    expect(wrongJournal.outcome).toBe("owner_mismatch");
    expect(other.journal.rows.size).toBe(0);
  });

  it("refuses memory_note until WP-73 answers, before touching the journal", async () => {
    const { journal, repo, admit, store } = await setup();
    const result = await store(admit("memory_note", "notes/monday-reports.md", TEXT, "example/memory"));
    expect(result).toMatchObject({ success: false, outcome: "kind_not_available" });
    expect(journal.rows.size).toBe(0);
    expect(repo.puts).toBe(0);
  });

  it("applies one 8000-character limit to every kind", async () => {
    const { journal, admit, store } = await setup();
    expect(await store(admit("inbox", INBOX, "а".repeat(8001)))).toMatchObject({ outcome: "invalid_request" });
    expect(await store(admit("wp_inbox", WP_INBOX, "а".repeat(8001)))).toMatchObject({ outcome: "invalid_request" });
    expect(journal.rows.size).toBe(0);
    expect(await store(admit("inbox", INBOX, "а".repeat(8000)))).toMatchObject({ outcome: "done" });
  });

  it("does not ask to confirm a write the scope check refuses", async () => {
    const { journal, deps, admit, store } = await setup();
    deps.authorize = async () => ({ code: -32001, message: "scope denied" });
    expect(await store(admit("wp_inbox", WP_INBOX))).toMatchObject({ outcome: "scope_denied" });
    expect(journal.rows.size).toBe(0);
  });
});

describe("storeAdmittedIntake: two-step confirmation outside the inbox", () => {
  it("stores only a fingerprint first, then writes on the confirming call with the same text", async () => {
    const { journal, repo, admit, store } = await setup();
    const first = await store(admit("wp_inbox", WP_INBOX));
    expect(first).toMatchObject({ success: false, outcome: "confirmation_required", destination: { kind: "wp_inbox", path: WP_INBOX } });
    const [waiting] = [...journal.rows.values()];
    expect(waiting).toMatchObject({ status: "awaiting_confirmation", sentAt: null, blockHash: null });
    expect(JSON.stringify(waiting)).not.toContain("Позвонить");
    expect(repo.puts).toBe(0);

    expect(await store(admit("wp_inbox", WP_INBOX))).toMatchObject({ outcome: "confirmation_required" });
    expect(await store(admit("wp_inbox", WP_INBOX, "другой текст"), "op-1", { confirming: true }))
      .toMatchObject({ outcome: "operation_conflict" });
    expect(repo.puts).toBe(0);

    expect(await store(admit("wp_inbox", WP_INBOX), "op-1", { confirming: true })).toMatchObject({ success: true, outcome: "done" });
    expect(blocksIn(repo.files.get(WP_INBOX))).toBe(0);
    expect(entriesIn(repo.files.get(WP_INBOX))).toEqual(["## И-1 · 2026-12-13 · из окна, платформа · новое"]);
    expect(await store(admit("wp_inbox", WP_INBOX), "op-1", { confirming: true }))
      .toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(repo.puts).toBe(1);
  });

  it("refuses a confirmation without the first step, and one after the 24-hour window", async () => {
    const { repo, admit, store, advance } = await setup();
    expect(await store(admit("wp_inbox", WP_INBOX), "op-1", { confirming: true })).toMatchObject({ outcome: "confirmation_missing" });
    expect(await store(admit("wp_inbox", WP_INBOX), "op-2")).toMatchObject({ outcome: "confirmation_required" });
    advance(NOTE_RETRY_WINDOW_MS + 1);
    expect(await store(admit("wp_inbox", WP_INBOX), "op-2", { confirming: true })).toMatchObject({ outcome: "retry_window_expired" });
    expect(repo.puts).toBe(0);
  });

  it("needs no confirmation for the inbox even when the caller sends confirm", async () => {
    const { admit, store } = await setup();
    expect(await store(admit("inbox", INBOX), "op-1", { confirming: true })).toMatchObject({ outcome: "done" });
  });
});

describe("storeAdmittedIntake: destination switched off during the write (decision 2)", () => {
  it("stops the send only when THIS destination was switched off", async () => {
    const { journal, repo, admit, store } = await setup();
    const intake = admit("inbox", INBOX);
    journal.enabled.delete(key("inbox", SOURCE, INBOX));
    expect(await store(intake)).toMatchObject({ success: false, outcome: "destination_off" });
    expect(repo.puts).toBe(0);
    expect([...journal.rows.values()][0]).toMatchObject({ status: "failed", sentAt: null });

    journal.enabled.add(key("inbox", SOURCE, INBOX));
    const other = admit("inbox", INBOX);
    journal.enabled.delete(key("wp_inbox", SOURCE, WP_INBOX)); // another destination changed: no effect
    expect(await store(other, "op-2")).toMatchObject({ outcome: "done" });
  });
});

describe("storeAdmittedIntake: repeats", () => {
  it("never writes twice for a repeat, and treats another destination under the same id as a conflict", async () => {
    const { repo, admit, store } = await setup();
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "done" });
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(await store(admit("wp_inbox", WP_INBOX))).toMatchObject({ outcome: "operation_conflict" });
    expect(repo.puts).toBe(1);
  });

  it("resolves a lost answer by reading, without a second write", async () => {
    const { repo, admit, store, advance } = await setup();
    repo.putModes.push("unknown_after_apply");
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "unknown" });
    advance(NOTE_LEASE_MS + 1);
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(repo.puts).toBe(1);
    expect(blocksIn(repo.files.get(INBOX))).toBe(1);
  });

  it("matches a quick-note row of formula 1 (no conflict) but never starts an unsent row without admission again", async () => {
    const { person, journal, repo, admit, store, deps } = await setup();
    const markerId = await noteMarkerId(person.accountId, "tg:1:2:3");
    const started = new Date(deps.now().getTime() - NOTE_LEASE_MS * 2);
    journal.rows.set(markerId, {
      markerId, fingerprint: await noteFingerprintV1(TEXT, null), status: "processing", target: { source: SOURCE, path: INBOX },
      startedAt: started, leaseToken: null, leaseUntil: null, sentAt: null, blockHash: null, fileSha: null, url: null,
      failure: null, removedAfterWrite: false, destinationKind: "inbox", snapshotRevision: null, route: null, admission: null,
    });
    // Even an attested retry from the window does not lift a row created before 038 to a direct write.
    expect(await store(admit("inbox", INBOX), "tg:1:2:3")).toMatchObject({ success: false, outcome: "legacy_unadmitted" });
    expect(repo.puts).toBe(0);
    expect(journal.rows.get(markerId)).toMatchObject({ status: "processing", admission: null, leaseToken: null });
  });
});

describe("undoIntake and readIntakeOperation", () => {
  it("undoes a written block, has nothing to undo while awaiting confirmation, and reports states", async () => {
    const { person, deps, repo, admit, store } = await setup();
    await store(admit("wp_inbox", WP_INBOX), "op-wp");
    expect(await readIntakeOperation(deps, { owner: person, operationId: "op-wp" }))
      .toMatchObject({ outcome: "ok", state: "awaiting_confirmation", destination: { kind: "wp_inbox" } });
    expect(await undoIntake(deps, { owner: person, operationId: "op-wp" })).toMatchObject({ outcome: "not_found" });

    await store(admit("inbox", INBOX), "op-in");
    expect(await readIntakeOperation(deps, { owner: person, operationId: "op-in" })).toMatchObject({ state: "done" });
    expect(await undoIntake(deps, { owner: person, operationId: "op-in" })).toMatchObject({ success: true, outcome: "undone" });
    expect(blocksIn(repo.files.get(INBOX))).toBe(0);
    expect(await readIntakeOperation(deps, { owner: person, operationId: "op-in" })).toMatchObject({ state: "undone" });
    expect(await readIntakeOperation(deps, { owner: person, operationId: "missing" })).toMatchObject({ outcome: "not_found" });
  });

  it("refuses another person's identity", async () => {
    const { deps } = await setup();
    const stranger = await owner("token-2");
    expect(await undoIntake(deps, { owner: stranger, operationId: "op-1" })).toMatchObject({ outcome: "owner_mismatch" });
    expect(await readIntakeOperation(deps, { owner: stranger, operationId: "op-1" })).toMatchObject({ outcome: "owner_mismatch" });
  });
});

describe("fingerprints", () => {
  const target = { source: SOURCE, path: INBOX };

  it("formula 2 is versioned and covers the destination kind, source and path", async () => {
    const base = await intakeFingerprint("inbox", target, TEXT, null);
    expect(base).toBe(await sha256Hex(JSON.stringify([INTAKE_FINGERPRINT_VERSION, "inbox", SOURCE, INBOX, TEXT, ""])));
    expect(await intakeFingerprint("wp_inbox", target, TEXT, null)).not.toBe(base);
    expect(await intakeFingerprint("inbox", { ...target, source: "example/other" }, TEXT, null)).not.toBe(base);
    expect(await intakeFingerprint("inbox", { ...target, path: "inbox/other.md" }, TEXT, null)).not.toBe(base);
    expect(await intakeFingerprint("inbox", target, TEXT, "голос")).not.toBe(base);
    expect(base).not.toBe(await noteFingerprintV1(TEXT, null));
  });

  it("formula 1 matches only an inbox row inside the window or with a sent write to resolve", async () => {
    const now = new Date("2026-12-13T10:00:00Z");
    const v1 = await noteFingerprintV1(TEXT, null);
    const v2 = await intakeFingerprint("inbox", target, TEXT, null);
    const row = (over: Partial<IntakeOperationRow>): IntakeOperationRow => ({
      markerId: "a".repeat(32), fingerprint: v1, status: "processing", target, startedAt: new Date(now.getTime() - 1000),
      leaseToken: null, leaseUntil: null, sentAt: null, blockHash: null, fileSha: null, url: null, failure: null,
      removedAfterWrite: false, destinationKind: "inbox", snapshotRevision: null, route: null, admission: null, ...over,
    });
    const request = { kind: "inbox" as const, text: TEXT, sourceLabel: null };
    expect(await matchesOperation(row({}), v2, request, now)).toBe(true);
    expect(await matchesOperation(row({ fingerprint: v2 }), v2, request, now)).toBe(true);
    expect(await matchesOperation(row({}), v2, { ...request, text: "другое" }, now)).toBe(false);
    expect(await matchesOperation(row({}), v2, { ...request, kind: "wp_inbox" }, now)).toBe(false);
    expect(await matchesOperation(row({ destinationKind: "wp_inbox" }), v2, request, now)).toBe(false);
    const old = new Date(now.getTime() - NOTE_RETRY_WINDOW_MS - 1);
    expect(await matchesOperation(row({ startedAt: old }), v2, request, now)).toBe(false);
    expect(await matchesOperation(row({ startedAt: old, sentAt: old }), v2, request, now)).toBe(true);
  });
});

describe("storeAdmittedIntake: work product inbox entries in the mailbox format", () => {
  const MAILBOX = "# Входящие РП-589\n\n> Только дописывание. Статус записи меняет скрипт wp-inbox.sh (mark), не правка текста.\n\n" +
    "## И-3 · 2026-11-06 · из WP-581 · учтено\nУчтено: сессия\nУказатель: x\nВыжимка: старое\n\n" +
    "## И-7 · 2026-11-07 · из WP-611 · новое\nУказатель: y\nВыжимка: другое\n";

  async function confirmed(setupResult: Awaited<ReturnType<typeof setup>>, text = "Первая строка\nвторая строка", operationId = "op-wp") {
    const { admit, store } = setupResult;
    expect(await store(admit("wp_inbox", WP_INBOX, text), operationId, { route: "voice" })).toMatchObject({ outcome: "confirmation_required" });
    return store(admit("wp_inbox", WP_INBOX, text), operationId, { confirming: true, route: "voice" });
  }

  it("appends the next number after the largest existing one, folds the text, and carries the delivery id", async () => {
    const context = await setup();
    context.repo.files.set(WP_INBOX, MAILBOX);
    expect(await confirmed(context)).toMatchObject({ outcome: "done" });
    const markerId = await noteMarkerId(context.person.accountId, "op-wp");
    expect(context.repo.files.get(WP_INBOX)).toBe(MAILBOX +
      "\n## И-8 · 2026-12-13 · из голоса, платформа · новое\n" +
      "Указатель: полный текст — в выжимке (запись из окна через платформу)\n" +
      "Выжимка: Первая строка вторая строка\n" +
      `Доставка: iwe-intake:${markerId}\n`);
    expect(context.repo.commits.at(-1)).toContain(`[note-op:${markerId}]`);
  });

  it("starts a missing mailbox with the header the existing mailboxes use", async () => {
    const context = await setup();
    expect(await confirmed(context)).toMatchObject({ outcome: "done" });
    const content = context.repo.files.get(WP_INBOX) ?? "";
    expect(content.startsWith("# Входящие РП-589\n\n> Только дописывание.")).toBe(true);
    expect(entriesIn(content)).toEqual(["## И-1 · 2026-12-13 · из голоса, платформа · новое"]);
  });

  it("does not start a mailbox for a work product without a card; an existing mailbox needs no card check", async () => {
    const context = await setup();
    context.repo.files.delete(WP_CARD);
    expect(await confirmed(context)).toMatchObject({ success: false, outcome: "failed", message: expect.stringContaining("нет карточки") });
    expect(context.repo.files.has(WP_INBOX)).toBe(false);
    expect(context.repo.puts).toBe(0);
    expect([...context.journal.rows.values()][0]).toMatchObject({ status: "failed", sentAt: null });

    context.repo.files.set(WP_INBOX, MAILBOX);
    expect(await confirmed(context, "Другая запись", "op-wp-2")).toMatchObject({ outcome: "done" });
  });

  it("renumbers after a concurrent append: the write is conditional on the sha it read", async () => {
    const context = await setup();
    context.repo.files.set(WP_INBOX, MAILBOX);
    const base = context.repo.access(WP_INBOX);
    let raced = false;
    context.deps.openFile = async () => ({
      ...base,
      put: async (content, message, sha) => {
        if (!raced) {
          raced = true;
          // Another writer appended И-8 between our read and our write.
          context.repo.files.set(WP_INBOX, MAILBOX + "\n## И-8 · 2026-12-13 · из РП-1 · новое\nВыжимка: чужое\n");
          return { kind: "conflict" };
        }
        return base.put(content, message, sha);
      },
    });
    expect(await confirmed(context)).toMatchObject({ outcome: "done" });
    expect(entriesIn(context.repo.files.get(WP_INBOX))).toEqual([
      "## И-3 · 2026-11-06 · из WP-581 · учтено", "## И-7 · 2026-11-07 · из WP-611 · новое",
      "## И-8 · 2026-12-13 · из РП-1 · новое", "## И-9 · 2026-12-13 · из голоса, платформа · новое",
    ]);
  });

  it("resolves a lost answer by the delivery line, even after the entry was processed, and never writes twice", async () => {
    const context = await setup();
    context.repo.files.set(WP_INBOX, MAILBOX);
    context.repo.putModes.push("unknown_after_apply");
    expect(await confirmed(context)).toMatchObject({ outcome: "unknown" });
    // The owner processed the entry meanwhile (wp-inbox.sh mark).
    const marked = (context.repo.files.get(WP_INBOX) ?? "")
      .replace("из голоса, платформа · новое", "из голоса, платформа · учтено\nУчтено: актуализация");
    context.repo.files.set(WP_INBOX, marked);
    context.advance(NOTE_LEASE_MS + 1);
    expect(await context.store(context.admit("wp_inbox", WP_INBOX, "Первая строка\nвторая строка"), "op-wp", { confirming: true, route: "voice" }))
      .toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(context.repo.puts).toBe(1);
    // Processed: undo refuses to remove it.
    expect(await undoIntake(context.deps, { owner: context.person, operationId: "op-wp" })).toMatchObject({ outcome: "edited" });
    expect(context.repo.files.get(WP_INBOX)).toBe(marked);
  });

  it("undo removes exactly the unchanged entry, also when another entry was appended after it", async () => {
    const context = await setup();
    context.repo.files.set(WP_INBOX, MAILBOX);
    expect(await confirmed(context)).toMatchObject({ outcome: "done" });
    const later = "\n## И-9 · 2026-12-14 · из РП-2 · новое\nВыжимка: позже\n";
    context.repo.files.set(WP_INBOX, (context.repo.files.get(WP_INBOX) ?? "") + later);
    expect(await undoIntake(context.deps, { owner: context.person, operationId: "op-wp" })).toMatchObject({ outcome: "undone" });
    expect(context.repo.files.get(WP_INBOX)).toBe(MAILBOX + later);
    expect(context.repo.commits.at(-1)).toMatch(/^undo: work product inbox entry removed \[note-undo:[0-9a-f]{32}\]$/);
  });

  it("keeps the quick-note block format for the inbox kind", async () => {
    const { repo, admit, store } = await setup();
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "done" });
    expect(blocksIn(repo.files.get(INBOX))).toBe(1);
    expect(entriesIn(repo.files.get(INBOX))).toEqual([]);
  });
});

describe("storeAdmittedIntake: a zero-padded work product folder", () => {
  const PADDED_INBOX = "inbox/WP-034/INBOX.md";

  it("creates the mailbox next to the padded card", async () => {
    const { journal, repo, admit, store } = await setup();
    journal.enabled.add(key("wp_inbox", SOURCE, PADDED_INBOX));
    repo.files.set("inbox/WP-034/WP-034.md", "# Card\n");
    await store(admit("wp_inbox", PADDED_INBOX));
    expect(await store(admit("wp_inbox", PADDED_INBOX), "op-1", { confirming: true })).toMatchObject({ outcome: "done" });
    expect(entriesIn(repo.files.get(PADDED_INBOX))).toHaveLength(1);
  });

  it("creates no mailbox away from the card and names the right one", async () => {
    const { journal, repo, admit, store } = await setup();
    journal.enabled.add(key("wp_inbox", SOURCE, PADDED_INBOX));
    repo.files.set("inbox/WP-34/WP-34.md", "# Card\n");
    await store(admit("wp_inbox", PADDED_INBOX));
    expect(await store(admit("wp_inbox", PADDED_INBOX), "op-1", { confirming: true }))
      .toMatchObject({ success: false, message: expect.stringContaining("inbox/WP-34/INBOX.md") });
    expect(repo.puts).toBe(0);
  });

  it("creates no mailbox while the same number has a second, unpadded card", async () => {
    const { journal, repo, admit, store } = await setup();
    journal.enabled.add(key("wp_inbox", SOURCE, PADDED_INBOX));
    repo.files.set("inbox/WP-034/WP-034.md", "# Card\n");
    repo.files.set("inbox/WP-34/WP-34.md", "# Card\n");
    await store(admit("wp_inbox", PADDED_INBOX));
    expect(await store(admit("wp_inbox", PADDED_INBOX), "op-1", { confirming: true }))
      .toMatchObject({ success: false, message: expect.stringContaining("две карточки") });
    expect(repo.puts).toBe(0);
  });
});

describe("storeAdmittedIntake: the other card of the number cannot be read", () => {
  it("writes nothing, and the same operation succeeds once GitHub answers", async () => {
    const { journal, repo, admit, store, advance } = await setup();
    const mailbox = "inbox/WP-034/INBOX.md";
    journal.enabled.add(key("wp_inbox", SOURCE, mailbox));
    repo.files.set("inbox/WP-034/WP-034.md", "# Card\n");
    repo.unavailable.add("inbox/WP-34/WP-34.md");
    await store(admit("wp_inbox", mailbox));
    const waiting = await store(admit("wp_inbox", mailbox), "op-1", { confirming: true });
    expect(waiting.success).not.toBe(true);
    expect(waiting.message ?? "").not.toContain("две карточки");
    expect(repo.puts).toBe(0);
    repo.unavailable.clear();
    advance(10 * 60 * 1000);
    expect(await store(admit("wp_inbox", mailbox), "op-1", { confirming: true })).toMatchObject({ outcome: "done" });
  });
});

describe("storeAdmittedIntake: the quick-notes consent wins for the inbox", () => {
  it("switching quick notes off, or pointing them at another file, stops inbox writes; work product inboxes are not affected", async () => {
    const { journal, repo, admit, store } = await setup();
    journal.noteInbox = { source: SOURCE, path: INBOX, enabled: false };
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "destination_off" });
    journal.noteInbox = { source: SOURCE, path: "inbox/other.md", enabled: true };
    expect(await store(admit("inbox", INBOX), "op-2")).toMatchObject({ outcome: "destination_off" });
    journal.noteInbox = null;
    expect(await store(admit("inbox", INBOX), "op-3")).toMatchObject({ outcome: "destination_off" });
    expect(repo.puts).toBe(0);
    expect(await store(admit("wp_inbox", WP_INBOX), "op-wp")).toMatchObject({ outcome: "confirmation_required" });
    expect(await store(admit("wp_inbox", WP_INBOX), "op-wp", { confirming: true })).toMatchObject({ outcome: "done" });
  });

  it("matches a quick-notes path stored in a non-canonical form", async () => {
    const { journal, admit, store } = await setup();
    journal.noteInbox = { source: SOURCE, path: `./${INBOX.replace("/", "//")}`, enabled: true };
    expect(await store(admit("inbox", INBOX))).toMatchObject({ outcome: "done" });
  });
});

describe("storeAdmittedIntake: the pilot's hybrid rule (15.12) and a fixed admission", () => {
  it("writes without asking only an inbox text the window attested; every other combination asks first", async () => {
    const cases: Array<{ route: IntakeRoute | null; typedVerbatim: boolean; kind: "inbox" | "wp_inbox"; direct: boolean }> = [
      { route: "window", typedVerbatim: true, kind: "inbox", direct: true },
      { route: "window", typedVerbatim: false, kind: "inbox", direct: false },
      { route: "bot", typedVerbatim: true, kind: "inbox", direct: false },
      { route: null, typedVerbatim: true, kind: "inbox", direct: false },
      { route: "window", typedVerbatim: true, kind: "wp_inbox", direct: false },
    ];
    for (const c of cases) {
      const { journal, repo, admit, store } = await setup();
      const path = c.kind === "inbox" ? INBOX : WP_INBOX;
      const result = await store(admit(c.kind, path), "op-1", { route: c.route, typedVerbatim: c.typedVerbatim });
      expect(result.outcome, JSON.stringify(c)).toBe(c.direct ? "done" : "confirmation_required");
      expect(repo.puts, JSON.stringify(c)).toBe(c.direct ? 1 : 0);
      expect(journal.rows.get(await noteMarkerId(journal.accountId, "op-1"))?.admission).toBe(c.direct ? "direct_typed" : "confirm");
    }
  });

  it("refuses an attested voice or Siri request before the scope check and the journal", async () => {
    for (const route of ["voice", "siri"] as const) {
      const { journal, repo, admit, deps } = await setup();
      const authorize = vi.fn(async () => null);
      deps.authorize = authorize;
      const person = await owner("token-1");
      const result = await storeAdmittedIntake(deps, {
        intake: admit("inbox", INBOX), owner: person, operationId: "op-1", route, typedVerbatim: true, confirming: false,
      });
      expect(result.outcome).toBe("invalid_request");
      expect(authorize).not.toHaveBeenCalled();
      expect(journal.rows.size).toBe(0);
      expect(repo.puts).toBe(0);
    }
  });

  it("a later attested retry never turns a row awaiting confirmation into a direct write", async () => {
    const { journal, repo, admit, store } = await setup();
    expect(await store(admit("inbox", INBOX), "op-1", { typedVerbatim: false })).toMatchObject({ outcome: "confirmation_required" });
    expect(await store(admit("inbox", INBOX), "op-1", { typedVerbatim: true })).toMatchObject({ outcome: "confirmation_required" });
    expect(repo.puts).toBe(0);
    const [row] = [...journal.rows.values()];
    expect(row).toMatchObject({ status: "awaiting_confirmation", admission: "confirm" });
  });

  it("a confirm with no row is refused unless the write is the attested direct case, which writes once", async () => {
    const { repo, admit, store } = await setup();
    expect(await store(admit("inbox", INBOX), "op-x", { typedVerbatim: false, confirming: true })).toMatchObject({ outcome: "confirmation_missing" });
    expect(repo.puts).toBe(0);
    expect(await store(admit("inbox", INBOX), "op-y", { typedVerbatim: true, confirming: true })).toMatchObject({ outcome: "done" });
    expect(repo.puts).toBe(1);
  });

  it("resumes an unsent row after its lease only with a known admission; unknown or missing admission is refused", async () => {
    for (const admission of ["direct_typed", "confirm", null, "other"] as const) {
      const { person, journal, repo, admit, store, deps } = await setup();
      const markerId = await noteMarkerId(person.accountId, "op-r");
      const text = TEXT;
      journal.rows.set(markerId, {
        markerId, fingerprint: await intakeFingerprint("inbox", { source: SOURCE, path: INBOX }, text, null), status: "processing",
        target: { source: SOURCE, path: INBOX }, startedAt: new Date(deps.now().getTime() - NOTE_LEASE_MS * 2),
        leaseToken: null, leaseUntil: null, sentAt: null, blockHash: null, fileSha: null, url: null, failure: null,
        removedAfterWrite: false, destinationKind: "inbox", snapshotRevision: "3", route: "window",
        admission: admission as IntakeOperationRow["admission"],
      });
      const result = await store(admit("inbox", INBOX, text), "op-r");
      const known = admission === "direct_typed" || admission === "confirm";
      expect(result.outcome, String(admission)).toBe(known ? "done" : "legacy_unadmitted");
      expect(repo.puts, String(admission)).toBe(known ? 1 : 0);
      expect(journal.rows.get(markerId)?.admission).toBe(admission);
    }
  });

  it("a row from before 038 awaiting confirmation is still confirmed in two steps and then becomes 'confirm'", async () => {
    const { person, journal, repo, admit, store, deps } = await setup();
    const markerId = await noteMarkerId(person.accountId, "op-old");
    journal.rows.set(markerId, {
      markerId, fingerprint: await intakeFingerprint("wp_inbox", { source: SOURCE, path: WP_INBOX }, TEXT, null),
      status: "awaiting_confirmation", target: { source: SOURCE, path: WP_INBOX }, startedAt: deps.now(),
      leaseToken: null, leaseUntil: null, sentAt: null, blockHash: null, fileSha: null, url: null, failure: null,
      removedAfterWrite: false, destinationKind: "wp_inbox", snapshotRevision: "3", route: "window", admission: null,
    });
    repo.files.set(WP_CARD, "---\nwp: WP-589\n---\n# Карточка\n");
    expect(await store(admit("wp_inbox", WP_INBOX), "op-old", { confirming: true })).toMatchObject({ outcome: "done" });
    expect(repo.puts).toBe(1);
    expect(journal.rows.get(markerId)?.admission).toBe("confirm");
  });
});
