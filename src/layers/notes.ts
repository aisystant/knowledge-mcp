// Quick notes written by the platform instead of a window (WP-262 F4 stage 2).
// Decision record: DS-my-strategy inbox/WP-262/ARCHGATE-F4-stage2-notes-via-platform-2026-12-07.md
// Contract: inbox/WP-262/F3b-STAGE1-contracts-2026-10-03.md §10.1, §10.8.
//
// Invariants:
// - One logical note = one operation (caller id, unique per Ory account). A repeat with the
//   same id never writes a second block; a repeat with different text is a conflict.
// - Every GitHub write (note or undo) is authorized on the target it actually goes to: the
//   operation's pinned target, never whatever the inbox points at now.
// - Only the lease holder may send the GitHub write, and the "sent" mark is stored before
//   the network call, in the same statement that re-checks consent (inbox enabled).
// - Once a write was sent and its answer was lost, the outcome is unknown. It is resolved
//   only by reading (block in the pinned file, or a tagged commit since the start); the
//   service never sends a second write for it, at any age. A human sees "not sure, check".
// - Revoked consent stops new writes and retries; reading an outcome and undo still work.
// - Note text is never stored in the operation table and never logged.

import {
  buildNoteBlock, DEFAULT_NOTE_TIME_ZONE, findNoteOperation, formatNoteLines, hasAnyNoteMarker,
  insertNoteBlock, isSameNoteApartFromTime, newNotesFileContent, noteBlockHash, noteCommitTag, noteMarkerId, noteUndoCommitTag,
  removeNoteBlock, sha256Hex, type RemoveNoteResult,
} from "./notes-format.js";

export const NOTE_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const NOTE_LEASE_MS = 120 * 1000;
export const NOTE_MAX_TEXT_CHARS = 8000;
const NOTE_MAX_ATTEMPTS = 3;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;

export type NoteSourceLabel = "голос" | "Siri" | null;

export interface NoteInbox {
  source: string;
  path: string;
  enabled: boolean;
  updatedAt: Date;
}

export interface NoteTargetRef {
  source: string;
  path: string;
}

/** awaiting_confirmation (migration 037) is written only by intake writes outside the inbox, never by quick notes. */
export type NoteOperationStatus = "awaiting_confirmation" | "processing" | "done" | "failed" | "undone";

export interface NoteOperationRow {
  markerId: string;
  fingerprint: string;
  status: NoteOperationStatus;
  target: NoteTargetRef;
  startedAt: Date;
  leaseToken: string | null;
  leaseUntil: Date | null;
  sentAt: Date | null;
  blockHash: string | null;
  fileSha: string | null;
  url: string | null;
  failure: string | null;
  removedAfterWrite: boolean;
}

export interface NoteFinish {
  status: "done" | "failed";
  blockHash?: string | null;
  fileSha?: string | null;
  url?: string | null;
  failure?: string | null;
  removedAfterWrite?: boolean;
}

/** Persistence bound to one Ory account (row-level security applies in the Postgres store). */
export interface NoteStore {
  getInbox(): Promise<NoteInbox | null>;
  setInbox(inbox: Omit<NoteInbox, "updatedAt">): Promise<NoteInbox>;
  getOperation(markerId: string): Promise<NoteOperationRow | null>;
  /** Insert a new processing row, or take over one whose lease expired before anything was sent. */
  claim(row: { markerId: string; fingerprint: string; target: NoteTargetRef; leaseToken: string; now: Date }):
    Promise<{ claimed: boolean; row: NoteOperationRow }>;
  /** Atomic: lease still held AND inbox still enabled → stamp sent_at and the block hash. Lease is checked first. */
  markSent(markerId: string, leaseToken: string, blockHash: string, now: Date): Promise<"sent" | "consent_revoked" | "lease_lost">;
  /** The write was definitely not applied (GitHub rejected it): allow another attempt. */
  clearSent(markerId: string, leaseToken: string): Promise<void>;
  /** Drop the lease without an outcome: the next repeat may take over (or resolve by reading). */
  releaseLease(markerId: string, leaseToken: string): Promise<void>;
  /** Outcome by the current lease holder; no effect if the lease moved on. */
  finishHeld(markerId: string, leaseToken: string, outcome: NoteFinish): Promise<void>;
  /** Outcome proven by reading a sent operation whose lease has lapsed. */
  finishResolved(markerId: string, now: Date, outcome: NoteFinish): Promise<void>;
  markUndone(markerId: string): Promise<void>;
}

export type NoteFileRead =
  | { state: "exists"; content: string; sha: string }
  | { state: "missing" }
  /** GitHub's sha of the file it did not send, when it named one. */
  | { state: "too_large"; sha?: string }
  /** The owner closed the file to the platform (`platform: closed`, DP.ARCH.015 §3.4): neither shown nor written. */
  | { state: "closed"; sha: string }
  | { state: "unavailable" };

export type NotePutResult =
  | { kind: "ok"; fileSha: string; url: string | null }
  | { kind: "conflict" }                      // GitHub rejected on the sha condition: nothing applied
  | { kind: "not_applied"; reason: "no_access" | "rate_limited" | "moved" }  // retryable, nothing applied
  | { kind: "rejected"; status: number }      // other definite refusal: nothing applied
  | { kind: "unknown" };                      // network error, timeout or 5xx: may or may not be applied

export type NoteCommitScan = { complete: true; messages: string[] } | { complete: false };

/** GitHub access bound to one resolved file (owner, repository, full path, token). */
export interface NoteFileAccess {
  /** The file on the default branch, or at `ref` (a commit sha) to read one snapshot of the repository. */
  read(ref?: string): Promise<NoteFileRead>;
  put(content: string, message: string, sha: string | undefined): Promise<NotePutResult>;
  commitMessagesSince(since: Date): Promise<NoteCommitScan>;
  /** Return the repository token lease (team sources hold a real lease). */
  release(): Promise<void>;
}

/**
 * The journal steps the write, reading-resolution and undo loops use. Shared by quick notes and
 * intake writes (WP-589 D18): both journals are the same table, only admission differs.
 * markSent's "consent_revoked" means "the destination is no longer enabled" for either.
 */
export type NoteOperationLog = Pick<NoteStore, "markSent" | "clearSent" | "releaseLease" | "finishHeld" | "finishResolved" | "markUndone">;

/** What the write, reading-resolution and undo loops need; NoteDependencies satisfies it. */
export interface NoteWriteSteps {
  store: NoteOperationLog;
  openFile(target: NoteTargetRef): Promise<NoteFileAccess | null>;
  now(): Date;
}

export interface NoteDependencies extends NoteWriteSteps {
  store: NoteStore;
  /** Resolve the pinned target to file access; null = no confirmed write access. */
  openFile(target: NoteTargetRef): Promise<NoteFileAccess | null>;
  /** Write-scope check on the exact target of a write; returns a deny payload or null. */
  authorize(target: NoteTargetRef): Promise<unknown | null>;
  now(): Date;
  newLeaseToken(): string;
}

export type NoteOutcome =
  | "done" | "in_progress" | "unknown" | "failed" | "undone"
  | "not_configured" | "consent_revoked" | "operation_conflict" | "retry_window_expired"
  | "not_found" | "edited" | "invalid_request" | "no_access" | "github_unavailable"
  | "inbox_too_large" | "scope_denied" | "closed_to_platform";

export interface NoteResult {
  success: boolean;
  outcome: NoteOutcome;
  operation_id: string;
  block_hash?: string;
  sha?: string;
  url?: string;
  idempotent_replay?: boolean;
  removed_after_write?: boolean;
  /** Only with outcome scope_denied: the guard's deny payload. */
  deny?: unknown;
  message: string;
}

/** Where one operation's entry is in its file, as far as the file shows. */
export type NoteEntryLocation =
  | { kind: "none" }
  /** Exactly one entry of this operation; its lines without the trailing blank line. */
  | { kind: "found"; entry: string[] }
  /** Traces of this operation that cannot be trusted (partial, edited or repeated identity). */
  | { kind: "damaged" };

/** Finds an operation's entry and tells whether it is this write; reading resolution needs only this. */
export interface NoteEntryMatcher {
  locate(lines: string[]): NoteEntryLocation;
  isSameEntry(entry: string[]): boolean;
}

/** Removes a recorded entry by its operation; undo needs no text. */
export interface NoteEntryRemover {
  remove(content: string, markerId: string, expectedHash: string): Promise<RemoveNoteResult>;
  undoMessage(markerId: string): string;
}

/**
 * How one operation's entry is written into its file. Quick notes use the marker block
 * (noteBlockFormat); intake writes to a work product inbox use the mailbox format
 * (wp-inbox-format.ts). The entry may depend on the file (a mailbox entry number), so it is
 * built again on every attempt from the content just read.
 */
export interface NoteEntryFormat extends NoteEntryMatcher {
  /** New file content with the entry added (null = the file is missing) and the entry as written. */
  insert(current: string | null): { content: string; entry: string[] };
  commitMessage: string;
  /** Optional: whether a missing file may be created (a mailbox only for an existing work product). */
  mayCreate?(): Promise<NoteCreateCheck>;
  /** Optional: whether an existing file without this entry may be rewritten (a memory note edit of one version). */
  mayReplace?(current: { content: string; sha: string }): Promise<NoteCreateCheck>;
}

export type NoteCreateCheck =
  | { kind: "ok" }
  | { kind: "unavailable" }
  /** Final: nothing was sent; failure goes to the journal, message to the person. */
  | { kind: "refused"; failure: string; message: string };

/** The quick-note block remover: blocks between v2 markers. */
export const NOTE_BLOCK_REMOVER: NoteEntryRemover = {
  remove: removeNoteBlock,
  undoMessage: markerId => `undo: note removed ${noteUndoCommitTag(markerId)}`,
};

/** Matcher of the quick-note block whose lines are known (between the markers, without the trailing blank). */
export function noteBlockMatcher(markerId: string, expected: string[]): NoteEntryMatcher {
  return {
    locate(lines) {
      const bounds = findNoteOperation(lines, markerId);
      if (bounds) return { kind: "found", entry: lines.slice(bounds.start, bounds.end) };
      return hasAnyNoteMarker(lines, markerId) ? { kind: "damaged" } : { kind: "none" };
    },
    isSameEntry: entry => isSameNoteApartFromTime(entry, expected),
  };
}

/** The quick-note block format; the block time is the operation's start, so every attempt builds the same block. */
export function noteBlockFormat(markerId: string, request: NoteContent, startedAt: Date, timeZone: string): NoteEntryFormat {
  const block = buildNoteBlock(markerId, formatNoteLines(request.text, startedAt, request.sourceLabel, timeZone));
  return {
    ...noteBlockMatcher(markerId, block.slice(0, -1)),
    insert: current => ({
      content: current === null ? newNotesFileContent(block, startedAt, timeZone) : insertNoteBlock(current, block),
      entry: block.slice(0, -1),
    }),
    commitMessage: `note: fleeting note saved ${noteCommitTag(markerId)}`,
  };
}

/** What a write puts into the block; the same for every attempt of one operation. */
export interface NoteContent {
  operationId: string;
  text: string;
  sourceLabel: NoteSourceLabel;
}

export interface WriteNoteRequest extends NoteContent {
  userId: string;
  timeZone?: string;
}

const MESSAGES: Record<NoteOutcome, string> = {
  done: "Записано.",
  in_progress: "Запись ещё идёт — повторите с тем же operation_id чуть позже.",
  unknown: "Не уверен, записалось ли: ответ GitHub потерялся. Проверьте ящик заметок; повторная запись не делалась.",
  failed: "Не записано.",
  undone: "Заметка отменена.",
  not_configured: "Ящик заметок не настроен: задайте его через note_inbox.",
  consent_revoked: "Запись заметок через платформу выключена человеком — заметка не записана.",
  operation_conflict: "Этот operation_id уже использован для другой заметки.",
  retry_window_expired: "Срок повтора (24 часа) истёк — запись не делалась.",
  not_found: "Заметка не найдена в ящике.",
  edited: "Заметка в ящике изменена после записи — отменять не стал.",
  invalid_request: "Неверный запрос.",
  no_access: "Нет подтверждённого доступа на запись в репозиторий ящика — запись не отправлялась.",
  github_unavailable: "GitHub недоступен — запись не отправлялась, можно повторить.",
  inbox_too_large: "Ящик заметок больше 1 МБ — запись не отправлялась; нужен новый файл ящика.",
  scope_denied: "Нет права записи в этот ящик.",
  closed_to_platform: "Файл ящика закрыт владельцем для платформы (platform: closed в шапке) — запись не отправлялась.",
};

function result(outcome: NoteOutcome, operationId: string, extra: Partial<NoteResult> = {}): NoteResult {
  const success = outcome === "done" || outcome === "undone";
  return { success, outcome, operation_id: operationId, message: MESSAGES[outcome], ...extra };
}

/** The result shape with its standard message; shared with intake writes. */
export const noteResult = result;

/**
 * Formula 1 (quick notes): covers what the person asked to write, not where it goes.
 * Intake writes use formula 2 (intake-write.ts), which adds the destination; a row of formula 1
 * inside the retry window is still matched by this one.
 */
export async function noteFingerprintV1(text: string, sourceLabel: NoteSourceLabel): Promise<string> {
  return sha256Hex(JSON.stringify([text, sourceLabel ?? ""]));
}

export function validateOperationId(operationId: unknown): operationId is string {
  return typeof operationId === "string" && OPERATION_ID_PATTERN.test(operationId);
}

export function withinNoteRetryWindow(row: NoteOperationRow, now: Date): boolean {
  return now.getTime() - row.startedAt.getTime() <= NOTE_RETRY_WINDOW_MS;
}

export function storedNoteOutcome(row: NoteOperationRow, operationId: string): NoteResult | null {
  const common = { block_hash: row.blockHash ?? undefined, sha: row.fileSha ?? undefined, url: row.url ?? undefined };
  if (row.status === "done") {
    return result("done", operationId, { ...common, idempotent_replay: true, removed_after_write: row.removedAfterWrite || undefined });
  }
  if (row.status === "undone") return result("undone", operationId, common);
  if (row.status === "failed") return { ...result("failed", operationId), message: `Не записано: ${row.failure ?? "ошибка"}.` };
  return null;
}

/** Open the pinned file, run `use`, always return the token lease; an open failure is "no access". */
async function withFile(
  deps: NoteWriteSteps, target: NoteTargetRef, use: (file: NoteFileAccess) => Promise<NoteResult>, onNoAccess: () => Promise<NoteResult>,
): Promise<NoteResult> {
  let file: NoteFileAccess | null;
  try {
    file = await deps.openFile(target);
  } catch (err) {
    console.error(JSON.stringify({ event: "note_open_file_failed", error: err instanceof Error ? err.name : "unknown" }));
    file = null;
  }
  if (!file) return onNoAccess();
  try {
    return await use(file);
  } finally {
    await file.release();
  }
}

export async function writeNote(deps: NoteDependencies, request: WriteNoteRequest): Promise<NoteResult> {
  const { operationId } = request;
  if (!validateOperationId(operationId)) return result("invalid_request", String(operationId));
  if (request.text.trim().length === 0 || request.text.length > NOTE_MAX_TEXT_CHARS) {
    return { ...result("invalid_request", operationId), message: `Текст заметки пуст или длиннее ${NOTE_MAX_TEXT_CHARS} знаков.` };
  }
  const timeZone = request.timeZone ?? DEFAULT_NOTE_TIME_ZONE;
  if (!isKnownTimeZone(timeZone)) return { ...result("invalid_request", operationId), message: `Неизвестный часовой пояс: ${timeZone}.` };

  const markerId = await noteMarkerId(request.userId, operationId);
  const fingerprint = await noteFingerprintV1(request.text, request.sourceLabel);
  const existing = await deps.store.getOperation(markerId);
  if (existing) return repeatOfExisting(deps, request, existing, markerId, fingerprint, timeZone);

  const inbox = await deps.store.getInbox();
  if (!inbox) return result("not_configured", operationId);
  if (!inbox.enabled) return result("consent_revoked", operationId);
  const target = { source: inbox.source, path: inbox.path };
  const denied = await deps.authorize(target);
  if (denied) return result("scope_denied", operationId, { deny: denied });

  const leaseToken = deps.newLeaseToken();
  const claim = await deps.store.claim({ markerId, fingerprint, target, leaseToken, now: deps.now() });
  if (!claim.claimed) return repeatOfExisting(deps, request, claim.row, markerId, fingerprint, timeZone);
  return attemptNoteWrite(deps, request, claim.row, leaseToken, timeZone);
}

async function repeatOfExisting(
  deps: NoteDependencies, request: WriteNoteRequest, row: NoteOperationRow,
  markerId: string, fingerprint: string, timeZone: string,
): Promise<NoteResult> {
  const { operationId } = request;
  if (row.fingerprint !== fingerprint) return result("operation_conflict", operationId);
  const stored = storedNoteOutcome(row, operationId);
  if (stored) return stored;
  const now = deps.now();

  if (row.sentAt) {
    // A write was sent and its outcome was never recorded: resolve by reading only, at any age.
    if (row.leaseUntil && row.leaseUntil > now) return result("in_progress", operationId);
    const block = buildNoteBlock(row.markerId, formatNoteLines(request.text, row.startedAt, request.sourceLabel, timeZone));
    return resolveNoteByReading(deps, row, operationId, noteBlockMatcher(row.markerId, block.slice(0, -1)));
  }
  if (!withinNoteRetryWindow(row, now)) return result("retry_window_expired", operationId);
  if (row.leaseUntil && row.leaseUntil > now) return result("in_progress", operationId);

  // Lease expired before anything was sent: nothing can land, a new attempt is safe.
  const inbox = await deps.store.getInbox();
  if (!inbox?.enabled) return result("consent_revoked", operationId);
  const denied = await deps.authorize(row.target);
  if (denied) return result("scope_denied", operationId, { deny: denied });
  const leaseToken = deps.newLeaseToken();
  const claim = await deps.store.claim({ markerId, fingerprint, target: row.target, leaseToken, now });
  if (!claim.claimed) return result("in_progress", operationId);
  return attemptNoteWrite(deps, request, claim.row, leaseToken, timeZone);
}

/**
 * One write under a held lease: build the entry, mark "sent" (re-checking the destination), put, record.
 * The entry format defaults to the quick-note block.
 */
export function attemptNoteWrite(
  deps: NoteWriteSteps, request: NoteContent, row: NoteOperationRow, leaseToken: string, timeZone: string,
  format: NoteEntryFormat = noteBlockFormat(row.markerId, request, row.startedAt, timeZone),
): Promise<NoteResult> {
  return withFile(deps, row.target,
    file => writeAttempts(deps, request.operationId, row, leaseToken, format, file),
    async () => {
      await deps.store.releaseLease(row.markerId, leaseToken);
      return result("no_access", request.operationId);
    });
}

async function writeAttempts(
  deps: NoteWriteSteps, operationId: string, row: NoteOperationRow, leaseToken: string, format: NoteEntryFormat,
  file: NoteFileAccess,
): Promise<NoteResult> {
  const giveBack = async (outcome: NoteOutcome) => {
    await deps.store.releaseLease(row.markerId, leaseToken);
    return result(outcome, operationId);
  };

  for (let attempt = 1; attempt <= NOTE_MAX_ATTEMPTS; attempt++) {
    const current = await file.read();
    if (current.state === "unavailable") return giveBack("github_unavailable");
    if (current.state === "too_large") return giveBack("inbox_too_large");
    // Not "missing": a closed file exists, and writing here would recreate or overwrite it.
    if (current.state === "closed") return giveBack("closed_to_platform");

    if (current.state === "exists") {
      const found = format.locate(current.content.split("\n"));
      // A window's own writer may have put this note under the same marker a moment earlier
      // (WP-262 F4: a redelivered message after switching writers). Keep the hash of the block
      // that is really in the file, so undo finds it.
      if (found.kind === "found" && format.isSameEntry(found.entry)) {
        const storedHash = await noteBlockHash(found.entry);
        await deps.store.finishHeld(row.markerId, leaseToken, { status: "done", blockHash: storedHash, fileSha: current.sha });
        return result("done", operationId, { block_hash: storedHash, sha: current.sha, idempotent_replay: true });
      }
      if (found.kind !== "none") {
        await deps.store.finishHeld(row.markerId, leaseToken, { status: "failed", failure: "в файле есть изменённый или неполный блок этой заметки" });
        return { ...result("failed", operationId), message: "Не записано: в ящике есть изменённый блок этой заметки." };
      }
    }
    const check = current.state === "missing" ? await format.mayCreate?.()
      : current.state === "exists" ? await format.mayReplace?.(current) : undefined;
    if (check?.kind === "unavailable") return giveBack("github_unavailable");
    if (check?.kind === "refused") {
      await deps.store.finishHeld(row.markerId, leaseToken, { status: "failed", failure: check.failure });
      return { ...result("failed", operationId), message: check.message };
    }
    // Built from the content just read: a format may number its entry after the ones already there.
    const { content, entry } = format.insert(current.state === "exists" ? current.content : null);
    const blockHash = await noteBlockHash(entry);
    const message = format.commitMessage;

    const admission = await deps.store.markSent(row.markerId, leaseToken, blockHash, deps.now());
    if (admission === "lease_lost") return result("in_progress", operationId);
    if (admission === "consent_revoked") {
      await deps.store.finishHeld(row.markerId, leaseToken, { status: "failed", failure: "запись выключена человеком до отправки" });
      return result("consent_revoked", operationId);
    }

    const put = await file.put(content, message, current.state === "exists" ? current.sha : undefined);
    switch (put.kind) {
      case "ok":
        await deps.store.finishHeld(row.markerId, leaseToken, { status: "done", blockHash, fileSha: put.fileSha, url: put.url });
        return result("done", operationId, { block_hash: blockHash, sha: put.fileSha, url: put.url ?? undefined });
      case "unknown":
        // Keep sent_at: from now on only reading may resolve this operation.
        await deps.store.releaseLease(row.markerId, leaseToken);
        return result("unknown", operationId, { block_hash: blockHash });
      case "not_applied":
        // Nothing landed and the cause may pass (token, rate limit, moved repository).
        await deps.store.clearSent(row.markerId, leaseToken);
        return giveBack(put.reason === "rate_limited" ? "github_unavailable" : "no_access");
      case "rejected":
        await deps.store.finishHeld(row.markerId, leaseToken, { status: "failed", failure: `GitHub отклонил запись (${put.status})` });
        return { ...result("failed", operationId), message: `Не записано: GitHub отклонил запись (${put.status}).` };
      case "conflict":
        // The file changed between our read and write; nothing applied — read again.
        await deps.store.clearSent(row.markerId, leaseToken);
    }
  }
  return { ...(await giveBack("github_unavailable")), message: "Ящик меняется одновременно с записью — запись не отправлена, можно повторить." };
}

/** A sent write whose answer was lost: resolve by reading only, never by writing again. */
export function resolveNoteByReading(
  deps: NoteWriteSteps, row: NoteOperationRow, operationId: string, expected: NoteEntryMatcher,
): Promise<NoteResult> {
  const unknown = async () => result("unknown", operationId, { block_hash: row.blockHash ?? undefined });
  return withFile(deps, row.target, file => resolveUnknownByReading(deps, row, operationId, expected, file), unknown);
}

async function resolveUnknownByReading(
  deps: NoteWriteSteps, row: NoteOperationRow, operationId: string, expected: NoteEntryMatcher, file: NoteFileAccess,
): Promise<NoteResult> {
  const unknown = result("unknown", operationId, { block_hash: row.blockHash ?? undefined });
  const current = await file.read();
  if (current.state === "exists" && row.blockHash) {
    const found = expected.locate(current.content.split("\n"));
    if (found.kind === "found" && expected.isSameEntry(found.entry)) {
      const storedHash = await noteBlockHash(found.entry);
      await deps.store.finishResolved(row.markerId, deps.now(), { status: "done", blockHash: storedHash, fileSha: current.sha });
      return result("done", operationId, { block_hash: storedHash, sha: current.sha, idempotent_replay: true });
    }
    if (found.kind !== "none") return unknown;
  }
  // A closed file is not read, like a too large one: whether the entry landed cannot be shown.
  if (current.state === "unavailable" || current.state === "too_large" || current.state === "closed") return unknown;

  const scan = await file.commitMessagesSince(row.startedAt);
  if (scan.complete && scan.messages.some(message => message.includes(noteCommitTag(row.markerId)))) {
    // Written, later removed by someone: confirmed, and never written again.
    await deps.store.finishResolved(row.markerId, deps.now(), { status: "done", blockHash: row.blockHash, removedAfterWrite: true });
    return result("done", operationId, { block_hash: row.blockHash ?? undefined, removed_after_write: true, idempotent_replay: true });
  }
  return unknown;
}

export interface UndoNoteRequest {
  userId: string;
  operationId: string;
}

/** Undo is not limited by the retry window and does not require consent (DRR, «Согласие»). */
export async function undoNote(deps: NoteDependencies, request: UndoNoteRequest): Promise<NoteResult> {
  const { operationId } = request;
  if (!validateOperationId(operationId)) return result("invalid_request", String(operationId));
  const markerId = await noteMarkerId(request.userId, operationId);
  const row = await deps.store.getOperation(markerId);
  if (!row) return result("not_found", operationId);
  if (row.status === "undone") return result("undone", operationId, { idempotent_replay: true });
  const blockHash = row.blockHash;
  if (!blockHash) return result("not_found", operationId);
  const denied = await deps.authorize(row.target);
  if (denied) return result("scope_denied", operationId, { deny: denied });

  return undoNoteBlock(deps, row, blockHash, operationId);
}

/** Remove the unchanged entry of a recorded write from its pinned file; the caller authorized the target. */
export function undoNoteBlock(
  deps: NoteWriteSteps, row: NoteOperationRow, blockHash: string, operationId: string,
  remover: NoteEntryRemover = NOTE_BLOCK_REMOVER,
): Promise<NoteResult> {
  return withFile(deps, row.target, file => undoAttempts(deps, row, blockHash, operationId, remover, file),
    async () => result("no_access", operationId));
}

async function undoAttempts(
  deps: NoteWriteSteps, row: NoteOperationRow, blockHash: string, operationId: string, remover: NoteEntryRemover,
  file: NoteFileAccess,
): Promise<NoteResult> {
  for (let attempt = 1; attempt <= NOTE_MAX_ATTEMPTS; attempt++) {
    const current = await file.read();
    if (current.state === "unavailable") return result("github_unavailable", operationId);
    if (current.state === "too_large") return result("inbox_too_large", operationId);
    if (current.state === "closed") return result("closed_to_platform", operationId);
    if (current.state === "missing") return result("not_found", operationId);
    const removal = await remover.remove(current.content, row.markerId, blockHash);
    if (removal.kind === "not_found") return result("not_found", operationId);
    if (removal.kind === "edited") return result("edited", operationId);
    const put = await file.put(removal.content, remover.undoMessage(row.markerId), current.sha);
    if (put.kind === "ok") {
      await deps.store.markUndone(row.markerId);
      return result("undone", operationId, { sha: put.fileSha });
    }
    if (put.kind === "unknown") return result("unknown", operationId);
    if (put.kind === "not_applied") return result(put.reason === "rate_limited" ? "github_unavailable" : "no_access", operationId);
    if (put.kind === "rejected") return result("failed", operationId);
  }
  return result("github_unavailable", operationId);
}

export function isKnownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}
