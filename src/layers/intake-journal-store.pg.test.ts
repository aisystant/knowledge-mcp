/**
 * The intake journal store against a REAL PostgreSQL (WP-589 D18 stage 2, migrations 034 + 036 + 037 + 038).
 * The SQL (promotion of a confirmation row, the "sent" mark that re-checks only this destination and,
 * for the inbox, the quick-notes consent; the note_inbox sync; row level security under the notes
 * role) is invisible to the in-memory fakes of intake-write.test.ts.
 *
 * Skipped unless INTAKE_PG_URL is set. It must point at a LOOPBACK database with migrations 034, 036,
 * 037 and 038 applied in schema knowledge; rows of random fictional accounts are left behind (the notes
 * role has no DELETE right), so use a throwaway database:
 *   initdb -D <dir> -U postgres -A trust && pg_ctl -D <dir> -o "-p 55440" start
 *   psql -p 55440 -U postgres -c 'CREATE DATABASE probe' && psql ... -d probe -c 'CREATE SCHEMA knowledge'
 *   psql ... -d probe -f migrations/034-note-inbox-operations.sql (then 036, 037, 038)
 *   npm i --no-save pg
 *   INTAKE_PG_URL=postgres://postgres@127.0.0.1:55440/probe npx vitest run src/layers/intake-journal-store.pg.test.ts
 * INTAKE_PG_NOTES_ONLY_URL (optional): another loopback database with ONLY migration 034 applied, for the
 * case "the switch is on but 036 is not applied yet": switching quick notes off must still be saved.
 */
import type { Pool } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { consumeAdmittedIntake, reviewIntake, verifyOwner, type VerifiedOwner } from "./intake-destinations.js";
import {
  createPgDestinationStore, createSyncedNoteInboxSetter, loadDestinationSnapshot, withRevokeFallback,
} from "./intake-destinations-store.js";
import { createPgNoteStore } from "./notes-store.js";
import { createPgIntakeJournal } from "./intake-journal-store.js";
import { storeAdmittedIntake, type IntakeOperationInput } from "./intake-write.js";
import type { NoteFileAccess } from "./notes.js";

const PG_URL = process.env.INTAKE_PG_URL;
const NOTES_ONLY_URL = process.env.INTAKE_PG_NOTES_ONLY_URL;

async function loopbackPool(connectionString: string): Promise<Pool & { end(): Promise<void> }> {
  const url = new URL(connectionString);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("test databases must be loopback");
  // Optional dependency, installed with --no-save only for this probe.
  const pg = await import("pg" as string);
  return new pg.default.Pool({ connectionString, max: 2 });
}

describe.skipIf(!NOTES_ONLY_URL)("note inbox sync without migration 036", () => {
  it("saves switching quick notes off through the ordinary path; enabling fails loudly", async () => {
    const pool = await loopbackPool(NOTES_ONLY_URL ?? "");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = { DATABASE_URL: NOTES_ONLY_URL ?? "" };
      const account = `test-account-${crypto.randomUUID()}`;
      const notes = createPgNoteStore(env, account, pool);
      const setInbox = withRevokeFallback(createSyncedNoteInboxSetter(env, account, pool), notes.setInbox);
      await notes.setInbox({ source: SOURCE, path: INBOX, enabled: true });

      await expect(setInbox({ source: SOURCE, path: INBOX, enabled: true })).rejects.toThrow(/intake_destinations/);
      expect(await setInbox({ source: SOURCE, path: INBOX, enabled: false })).toMatchObject({ enabled: false });
      expect(await notes.getInbox()).toMatchObject({ source: SOURCE, path: INBOX, enabled: false });
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });
});
const accounts = vi.hoisted(() => new Map<string, string>());

vi.mock("../auth.js", () => ({
  verifyJwtLocally: vi.fn(async (_oryUrl: string, token: string) => accounts.get(token) ?? null),
}));

const SOURCE = "example/strategy";
const INBOX = "inbox/fleeting-notes.md";
const WP_INBOX = "inbox/WP-589/INBOX.md";

describe.skipIf(!PG_URL)("intake journal store on PostgreSQL", () => {
  let pool: Pool & { end(): Promise<void> };
  const env = { DATABASE_URL: PG_URL ?? "" };

  beforeAll(async () => {
    const url = new URL(PG_URL ?? "");
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("INTAKE_PG_URL must be a loopback database");
    // Optional dependency, installed with --no-save only for this probe.
    const pg = await import("pg" as string);
    pool = new pg.default.Pool({ connectionString: PG_URL, max: 2 });
  });

  afterAll(async () => { await pool?.end(); });

  async function person(): Promise<VerifiedOwner> {
    const token = `token-${crypto.randomUUID()}`;
    accounts.set(token, `test-account-${crypto.randomUUID()}`);
    const verified = await verifyOwner("https://ory.example.test", token);
    if (!verified) throw new Error("fictional token refused");
    return verified;
  }

  function input(over: Partial<IntakeOperationInput> = {}): IntakeOperationInput {
    return {
      markerId: crypto.randomUUID().replace(/-/g, ""), fingerprint: "a".repeat(64), kind: "wp_inbox",
      target: { source: SOURCE, path: WP_INBOX }, snapshotRevision: "2", route: "window", admission: "confirm", clientRequestId: "client-1",
      gatewayRequestId: "gw-1", screenRulesVersion: "2026-12-13.6", now: new Date(), ...over,
    };
  }

  async function inboxRow(owner: VerifiedOwner) {
    const journal = createPgIntakeJournal(env, owner, pool);
    const row = input({ kind: "inbox", target: { source: SOURCE, path: INBOX } });
    expect((await journal.claim({ ...row, leaseToken: "lease-1", confirming: false })).claimed).toBe(true);
    return { journal, row };
  }

  it("an inbox send also needs the quick-notes consent for the same file (note_inbox wins)", async () => {
    const owner = await person();
    await createPgDestinationStore(env, owner, pool).set({ kind: "inbox", source: SOURCE, path: INBOX, enabled: true });
    const notes = createPgNoteStore(env, owner.accountId, pool);
    const { journal, row } = await inboxRow(owner);
    const mark = () => journal.markSent(row.markerId, "lease-1", "c".repeat(12), new Date());

    expect(await mark()).toBe("consent_revoked"); // no note_inbox at all
    await notes.setInbox({ source: SOURCE, path: INBOX, enabled: false });
    expect(await mark()).toBe("consent_revoked");
    await notes.setInbox({ source: SOURCE, path: "inbox/other.md", enabled: true });
    expect(await mark()).toBe("consent_revoked");
    await notes.setInbox({ source: SOURCE, path: `./${INBOX}`, enabled: true }); // non-canonical form of the same file
    expect(await mark()).toBe("sent");
  });

  it("saving note_inbox through the sync keeps the inbox destination equal, in canonical form", async () => {
    const owner = await person();
    const destinations = createPgDestinationStore(env, owner, pool);
    const setInbox = createSyncedNoteInboxSetter(env, owner.accountId, pool);
    const inboxes = async () => (await destinations.list()).entries.filter(entry => entry.kind === "inbox");

    // A path migration 036 skipped is stored canonical; note_inbox keeps exactly what was given.
    expect(await setInbox({ source: SOURCE, path: "./inbox//notes.md", enabled: true })).toMatchObject({ path: "./inbox//notes.md" });
    expect(await createPgNoteStore(env, owner.accountId, pool).getInbox()).toMatchObject({ path: "./inbox//notes.md", enabled: true });
    expect(await inboxes()).toEqual([{ kind: "inbox", source: SOURCE, path: "inbox/notes.md", enabled: true }]);
    expect((await destinations.list()).revision).toBe("1");

    // Pointing quick notes elsewhere switches the old inbox destination off.
    await setInbox({ source: SOURCE, path: INBOX, enabled: true });
    expect(await inboxes()).toEqual([
      { kind: "inbox", source: SOURCE, path: INBOX, enabled: true },
      { kind: "inbox", source: SOURCE, path: "inbox/notes.md", enabled: false },
    ]);
    // Switching quick notes off switches the inbox destination off; a work product inbox stays.
    await destinations.set({ kind: "wp_inbox", source: SOURCE, path: WP_INBOX, enabled: true });
    await setInbox({ source: SOURCE, path: INBOX, enabled: false });
    expect((await destinations.list()).entries.filter(entry => entry.enabled)).toEqual([
      { kind: "wp_inbox", source: SOURCE, path: WP_INBOX, enabled: true },
    ]);
    // A path the destination rule refuses leaves no inbox enabled.
    await setInbox({ source: SOURCE, path: INBOX, enabled: true });
    await setInbox({ source: SOURCE, path: ".hidden/notes.md", enabled: true });
    expect((await inboxes()).some(entry => entry.enabled)).toBe(false);
    expect((await destinations.list()).revision).toBe("6");
  });

  it("promotes a confirmation row only when confirming, and the sent mark re-checks only this destination", async () => {
    const owner = await person();
    const destinations = createPgDestinationStore(env, owner, pool);
    await destinations.set({ kind: "inbox", source: SOURCE, path: INBOX, enabled: true });
    await destinations.set({ kind: "wp_inbox", source: SOURCE, path: WP_INBOX, enabled: true });
    const journal = createPgIntakeJournal(env, owner, pool);

    const row = input();
    const requested = await journal.requestConfirmation(row);
    expect(requested).toMatchObject({ created: true, row: { status: "awaiting_confirmation", destinationKind: "wp_inbox", route: "window", snapshotRevision: "2" } });
    expect((await journal.requestConfirmation(row)).created).toBe(false);

    expect((await journal.claim({ ...row, leaseToken: "lease-1", confirming: false })).claimed).toBe(false);
    expect((await journal.claim({ ...row, fingerprint: "b".repeat(64), leaseToken: "lease-1", confirming: true })).claimed).toBe(false);
    const promoted = await journal.claim({ ...row, snapshotRevision: "5", leaseToken: "lease-1", confirming: true, now: new Date() });
    expect(promoted).toMatchObject({ claimed: true, row: { status: "processing", leaseToken: "lease-1", snapshotRevision: "5" } });

    // Another destination switched off: the send goes ahead.
    await destinations.set({ kind: "inbox", source: SOURCE, path: INBOX, enabled: false });
    expect(await journal.markSent(row.markerId, "lease-1", "c".repeat(12), new Date())).toBe("sent");
    await journal.clearSent(row.markerId, "lease-1");
    // This destination switched off: the send stops.
    await destinations.set({ kind: "wp_inbox", source: SOURCE, path: WP_INBOX, enabled: false });
    expect(await journal.markSent(row.markerId, "lease-1", "c".repeat(12), new Date())).toBe("consent_revoked");
    expect(await journal.markSent(row.markerId, "other-lease", "c".repeat(12), new Date())).toBe("lease_lost");
  });

  it("never changes a row's admission: a takeover or promotion keeps it, a pre-038 row becomes 'confirm' only by confirming", async () => {
    const owner = await person();
    const journal = createPgIntakeJournal(env, owner, pool);
    const past = new Date(Date.now() - 60 * 60 * 1000);

    // A confirm row promoted, its lease run out unsent, then taken over by a call carrying direct_typed: still confirm.
    const confirmRow = input();
    await journal.requestConfirmation({ ...confirmRow, admission: "direct_typed" });
    expect((await journal.getOperation(confirmRow.markerId))?.admission).toBe("confirm");
    expect((await journal.claim({ ...confirmRow, admission: "direct_typed", leaseToken: "l-1", confirming: true, now: past })).claimed).toBe(true);
    const takenOver = await journal.claim({ ...confirmRow, admission: "direct_typed", leaseToken: "l-2", confirming: false });
    expect(takenOver).toMatchObject({ claimed: true, row: { admission: "confirm", leaseToken: "l-2" } });

    const client = await (pool as unknown as { connect(): Promise<{ query(t: string, p: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; release(): void }> }).connect();
    try {
      await client.query("SELECT set_config('app.user_id', $1, false)", [owner.accountId]);
      // Rows as written before 038: admission NULL.
      const legacyAwaiting = input();
      const legacyUnsent = input({ kind: "inbox", target: { source: SOURCE, path: INBOX } });
      await client.query(
        `INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, destination_kind)
         VALUES ($1, $2, $3, 'awaiting_confirmation', $4, $5, NOW(), 'wp_inbox'), ($1, $6, $3, 'processing', $4, $7, $8, 'inbox')`,
        [owner.accountId, legacyAwaiting.markerId, legacyAwaiting.fingerprint, SOURCE, WP_INBOX, legacyUnsent.markerId, INBOX, past]);
      const promoted = await journal.claim({ ...legacyAwaiting, admission: "direct_typed", leaseToken: "l-3", confirming: true });
      expect(promoted).toMatchObject({ claimed: true, row: { status: "processing", admission: "confirm" } });
      // An unsent pre-038 row is never taken over, whatever the caller claims.
      const refused = await journal.claim({ ...legacyUnsent, kind: "inbox", target: { source: SOURCE, path: INBOX }, admission: "direct_typed", leaseToken: "l-4", confirming: false });
      expect(refused).toMatchObject({ claimed: false, row: { admission: null, leaseToken: null } });
      // The column refuses any other value.
      await expect(client.query("UPDATE knowledge.note_operations SET admission = 'other' WHERE marker_id = $1", [legacyUnsent.markerId]))
        .rejects.toThrow(/admission_check/);
    } finally {
      await client.query("SELECT set_config('app.user_id', '', false)", []);
      client.release();
    }
  });

  it("keeps each person's journal invisible to the others", async () => {
    const a = await person();
    const b = await person();
    const row = input();
    await createPgIntakeJournal(env, a, pool).requestConfirmation(row);
    expect(await createPgIntakeJournal(env, b, pool).getOperation(row.markerId)).toBeNull();
    expect(await createPgIntakeJournal(env, a, pool).getOperation(row.markerId)).not.toBeNull();
  });

  it("stores an admitted inbox intake end to end and records the audit columns", async () => {
    const owner = await person();
    const destinations = createPgDestinationStore(env, owner, pool);
    await createSyncedNoteInboxSetter(env, owner.accountId, pool)({ source: SOURCE, path: INBOX, enabled: true });
    const snapshot = await loadDestinationSnapshot(destinations, owner);
    const review = reviewIntake({ kind: "inbox", source: SOURCE, path: INBOX, text: "Купить бумагу" }, snapshot, owner);
    if (review.kind !== "admitted") throw new Error("expected admission");
    let content = "# Fleeting Notes\n";
    const file: NoteFileAccess = {
      read: async () => ({ state: "exists", content, sha: "1".repeat(40) }),
      put: async next => { content = next; return { kind: "ok", fileSha: "2".repeat(40), url: null }; },
      commitMessagesSince: async () => ({ complete: true, messages: [] }),
      release: async () => {},
    };
    const journal = createPgIntakeJournal(env, owner, pool);
    const result = await storeAdmittedIntake(
      { journal, openFile: async () => file, authorize: async () => null, now: () => new Date(), newLeaseToken: () => crypto.randomUUID() },
      { intake: consumeAdmittedIntake(review.intake), owner, operationId: "pg-op-1", route: "window", typedVerbatim: true, confirming: false, gatewayRequestId: "gw-42" },
    );
    expect(result).toMatchObject({ outcome: "done" });
    expect(content).toContain("Купить бумагу");
    const client = await (pool as unknown as { connect(): Promise<{ query(t: string, p: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; release(): void }> }).connect();
    try {
      // As the table owner, outside row level security, to see the stored columns exactly.
      await client.query("SELECT set_config('app.user_id', $1, false)", [owner.accountId]);
      const { rows } = await client.query(
        "SELECT status, destination_kind, route, admission, gateway_request_id, screen_rules_version, snapshot_revision FROM knowledge.note_operations WHERE user_id = $1",
        [owner.accountId]);
      expect(rows).toEqual([{ status: "done", destination_kind: "inbox", route: "window", admission: "direct_typed", gateway_request_id: "gw-42", screen_rules_version: expect.any(String), snapshot_revision: "1" }]);
    } finally {
      await client.query("SELECT set_config('app.user_id', '', false)", []);
      client.release();
    }
  });
});
