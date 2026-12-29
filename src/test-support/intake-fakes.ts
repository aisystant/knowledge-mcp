// In-memory intake journal and repository for tests of the intake path (WP-589 D18 stage 2).
// The journal mirrors the SQL of intake-journal-store.ts; the PostgreSQL test checks the real one.
import { sha256Hex } from "../layers/notes-format.js";
import { NOTE_LEASE_MS, NOTE_RETRY_WINDOW_MS, type NoteFileAccess, type NoteFinish, type NotePutResult } from "../layers/notes.js";
import type { IntakeJournal, IntakeOperationInput, IntakeOperationRow } from "../layers/intake-write.js";
import { inboxDestinationFromNoteInbox } from "../layers/intake-destinations.js";
import type { AcceptanceRequest, AcceptanceStore } from "../layers/memory-note-accept.js";

export const SOURCE = "example/strategy";
export const INBOX = "inbox/fleeting-notes.md";
export const WP_INBOX = "inbox/WP-589/INBOX.md";
export const WP_CARD = "inbox/WP-589/WP-589.md";

export const key = (kind: string, source: string, path: string) => `${kind}|${source}|${path}`;

export class MemoryJournal implements IntakeJournal {
  rows = new Map<string, IntakeOperationRow>();
  enabled = new Set<string>([key("inbox", SOURCE, INBOX), key("wp_inbox", SOURCE, WP_INBOX)]);
  /** The quick-notes consent (note_inbox); an inbox write also needs it enabled for its file. */
  noteInbox: { source: string; path: string; enabled: boolean } | null = { source: SOURCE, path: INBOX, enabled: true };
  constructor(readonly accountId: string) {}

  async getOperation(markerId: string) { const row = this.rows.get(markerId); return row ? { ...row } : null; }

  private insert(input: IntakeOperationInput, status: IntakeOperationRow["status"], lease: { token: string; until: Date } | null) {
    const row: IntakeOperationRow = {
      markerId: input.markerId, fingerprint: input.fingerprint, status, target: input.target, startedAt: input.now,
      leaseToken: lease?.token ?? null, leaseUntil: lease?.until ?? null, sentAt: null, blockHash: null, fileSha: null,
      url: null, failure: null, removedAfterWrite: false, destinationKind: input.kind, snapshotRevision: input.snapshotRevision,
      route: input.route, admission: input.admission,
    };
    this.rows.set(input.markerId, row);
    return row;
  }

  async requestConfirmation(input: IntakeOperationInput) {
    const existing = this.rows.get(input.markerId);
    if (existing) return { created: false, row: { ...existing } };
    // The SQL stores the constant 'confirm' here, whatever the caller passed.
    return { created: true, row: { ...this.insert({ ...input, admission: "confirm" }, "awaiting_confirmation", null) } };
  }

  async claim(input: IntakeOperationInput & { leaseToken: string; confirming: boolean }) {
    const until = new Date(input.now.getTime() + NOTE_LEASE_MS);
    const row = this.rows.get(input.markerId);
    if (!row) return { claimed: true, row: { ...this.insert(input, "processing", { token: input.leaseToken, until }) } };
    const takeOver = row.status === "processing" && !row.sentAt && (!row.leaseUntil || row.leaseUntil < input.now)
      && (row.admission === "direct_typed" || row.admission === "confirm");
    const promote = input.confirming && row.status === "awaiting_confirmation"
      && input.now.getTime() - row.startedAt.getTime() <= NOTE_RETRY_WINDOW_MS;
    if (row.fingerprint === input.fingerprint && (takeOver || promote)) {
      Object.assign(row, { status: "processing", leaseToken: input.leaseToken, leaseUntil: until, snapshotRevision: input.snapshotRevision });
      if (promote) Object.assign(row, { startedAt: input.now, admission: row.admission ?? "confirm" });
      return { claimed: true, row: { ...row } };
    }
    return { claimed: false, row: { ...row } };
  }

  async markSent(markerId: string, leaseToken: string, blockHash: string, now: Date) {
    const row = this.rows.get(markerId)!;
    if (row.leaseToken !== leaseToken || row.status !== "processing" || !(row.leaseUntil! > now)) return "lease_lost" as const;
    // As the Postgres store: a memory_note destination is listed without a path.
    const listedPath = row.destinationKind === "memory_note" ? "" : row.target.path;
    if (!this.enabled.has(key(row.destinationKind, row.target.source, listedPath))) return "consent_revoked" as const;
    if (row.destinationKind === "inbox") {
      const quick = this.noteInbox ? inboxDestinationFromNoteInbox(this.noteInbox) : null;
      if (!quick?.enabled || quick.source !== row.target.source || quick.path !== row.target.path) return "consent_revoked" as const;
    }
    Object.assign(row, { sentAt: now, blockHash });
    return "sent" as const;
  }

  async clearSent(markerId: string, leaseToken: string) {
    const row = this.rows.get(markerId)!;
    if (row.leaseToken === leaseToken && row.status === "processing") row.sentAt = null;
  }

  async releaseLease(markerId: string, leaseToken: string) {
    const row = this.rows.get(markerId)!;
    if (row.leaseToken === leaseToken) Object.assign(row, { leaseToken: null, leaseUntil: null });
  }

  async finishHeld(markerId: string, leaseToken: string, outcome: NoteFinish) {
    const row = this.rows.get(markerId)!;
    if (row.status === "processing" && row.leaseToken === leaseToken) this.apply(row, outcome);
  }

  async finishResolved(markerId: string, now: Date, outcome: NoteFinish) {
    const row = this.rows.get(markerId)!;
    if (row.status === "processing" && row.sentAt && !(row.leaseUntil && row.leaseUntil > now)) this.apply(row, outcome);
  }

  private apply(row: IntakeOperationRow, outcome: NoteFinish) {
    Object.assign(row, {
      status: outcome.status, blockHash: outcome.blockHash ?? row.blockHash, fileSha: outcome.fileSha ?? null,
      url: outcome.url ?? null, failure: outcome.failure ?? null, removedAfterWrite: outcome.removedAfterWrite === true,
      leaseToken: null, leaseUntil: null,
    });
  }

  async markUndone(markerId: string) {
    const row = this.rows.get(markerId)!;
    if (row.status === "done" || row.status === "processing") row.status = "undone";
  }
}

/** The version a read and a write of the same content agree on, as GitHub does. */
export async function blobSha(content: string): Promise<string> {
  return (await sha256Hex(content)).slice(0, 40);
}

/** Files of one repository; put modes script GitHub's answers. */
export class MemoryRepo {
  files = new Map<string, string>([
    [INBOX, "---\ntype: inbox\n---\n\n# Fleeting Notes\n\n---\n\nстарая заметка"],
    [WP_CARD, "---\nwp: WP-589\n---\n# Карточка\n"],
  ]);
  commits: string[] = [];
  putModes: Array<"apply" | "unknown_after_apply"> = [];
  puts = 0;
  /** Paths GitHub does not answer for. */
  unavailable = new Set<string>();

  access(path: string): NoteFileAccess {
    return {
      read: async () => {
        if (this.unavailable.has(path)) return { state: "unavailable" };
        const content = this.files.get(path);
        return content === undefined ? { state: "missing" } : { state: "exists", content, sha: await blobSha(content) };
      },
      put: async (content, message): Promise<NotePutResult> => {
        this.puts++;
        this.files.set(path, content);
        this.commits.push(message);
        return this.putModes.shift() === "unknown_after_apply" ? { kind: "unknown" } : { kind: "ok", fileSha: await blobSha(content), url: null };
      },
      commitMessagesSince: async () => ({ complete: true, messages: [...this.commits] }),
      release: async () => {},
    };
  }
}

/** The acceptance table of migration 041 for one account. */
export class MemoryAcceptances implements AcceptanceStore {
  rows = new Map<string, AcceptanceRequest & { acceptedAt: Date | null; route: string | null }>();

  async acceptedShas(source: string) {
    return new Set([...this.rows.values()].filter(row => row.source === source && row.acceptedAt).map(row => row.fileSha));
  }

  async getRequest(markerId: string) {
    return this.rows.get(markerId) ?? null;
  }

  async request(input: AcceptanceRequest) {
    if (!this.rows.has(input.markerId)) this.rows.set(input.markerId, { ...input, acceptedAt: null, route: null });
    return this.rows.get(input.markerId)!;
  }

  async accept(markerId: string, route: string | null, now: Date) {
    const row = this.rows.get(markerId);
    if (!row || row.acceptedAt || now.getTime() - row.requestedAt.getTime() > NOTE_RETRY_WINDOW_MS) return false;
    Object.assign(row, { acceptedAt: now < row.requestedAt ? row.requestedAt : now, route });
    return true;
  }
}
