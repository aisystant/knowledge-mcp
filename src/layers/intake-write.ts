// The one storing function for writes from file-less windows (WP-589 D18 stage 2, decision D19).
// Decision record: DS-my-strategy inbox/WP-589/Ф29/DRR-Д19-приём-записей.md
// Wiring design:   inbox/WP-589/Ф29/Д18-этап2-проект-подключения.md (pilot decisions 1-5, 13.12)
//
// Invariants, on top of the quick-notes ones (notes.ts), whose write, reading-resolution and
// undo loops are reused unchanged:
// - Only an AdmittedIntake that reviewIntake produced and the handler consumed once is stored;
//   it is spent on entry, so one admission never leads to two stores.
// - The owner is re-checked: the admitted owner, the signed-in identity and the journal's
//   account must be the same account. Nothing about who wrote comes from the arguments.
// - The "sent" mark is stamped in the same statement that re-checks that THIS destination is
//   still enabled (decision 2); the list revision is only recorded for audit.
// - Every write needs the person's confirmation in two steps (decision 1): the first call stores
//   a row awaiting confirmation (fingerprint only), the confirming call sends the same text and
//   destination again and must match it. The one exception (pilot 15.12, "hybrid", WP-630 I-36):
//   an inbox write from the assistant window whose program attested that the person typed the
//   whole text by hand (typedVerbatim, set only from the gateway's header) is written at once.
// - The admission chosen when the row is created (direct_typed | confirm, migration 038) never
//   changes: a later attested retry does not turn a confirm row into a direct write, and an
//   unsent row created before 038 (admission NULL) is never started again.
// - One text limit for every kind: 8000 characters (decision 4).
// - The fingerprint covers the destination (formula 2); a quick-note row of formula 1 is
//   still matched by formula 1, so its retry is not a conflict.
// - memory_note is stored only through the narrow test path (memory-note-intake.ts): the caller
//   passes a checked proposal only for the one allowed account, source, repository and branch;
//   without it the refusal kind_not_available stays. Undo of a memory note is not offered.
// - An inbox write is a quick-note block; a work product inbox write is a mailbox entry
//   (wp-inbox-format.ts) that scripts/wp-inbox.sh parses, found again by its «Доставка:» line.
// - The text is never stored in the journal and never logged.

import { DEFAULT_NOTE_TIME_ZONE, noteCommitTag, noteMarkerId, sha256Hex } from "./notes-format.js";
import {
  attemptNoteWrite, isKnownTimeZone, NOTE_BLOCK_REMOVER, NOTE_MAX_TEXT_CHARS, noteBlockFormat, noteFingerprintV1, resolveNoteByReading,
  storedNoteOutcome, undoNoteBlock, validateOperationId, withinNoteRetryWindow,
  type NoteContent, type NoteEntryFormat, type NoteEntryRemover, type NoteFileAccess, type NoteOperationLog, type NoteOperationRow,
  type NoteOutcome, type NoteResult, type NoteSourceLabel, type NoteTargetRef, type NoteWriteSteps,
} from "./notes.js";
import { WP_INBOX_REMOVER, otherWpInboxPath, wpCardPath, wpInboxFormat } from "./wp-inbox-format.js";
import { isVerifiedOwner, spendConsumedIntake, type AdmittedIntake, type DestinationKind, type VerifiedOwner } from "./intake-destinations.js";
import { INTAKE_SCREEN_RULES_VERSION } from "./intake-screen.js";
import {
  memoryNoteFormat, memoryNoteProvenanceNotice, newMemoryNoteProvenanceCodes, type MemoryNoteProposal, type MemoryNoteProvenanceNotice,
  type MemoryNoteWrite,
} from "./memory-note-intake.js";
import { storedProvenanceWarnings } from "./memory-note-read.js";

export const INTAKE_MAX_TEXT_CHARS = NOTE_MAX_TEXT_CHARS;
export const INTAKE_FINGERPRINT_VERSION = "intake-fingerprint-2";
export const INTAKE_ROUTES = ["window", "bot", "voice", "siri"] as const;
export type IntakeRoute = typeof INTAKE_ROUTES[number];
/** How a row was admitted when it was created (migration 038); NULL in rows from before it. */
export type IntakeAdmission = "direct_typed" | "confirm";

const REQUEST_ID = /^[A-Za-z0-9:._-]{1,128}$/;
/** Kinds stored for any admitted destination; memory_note only with a test-path proposal. */
const STORABLE_KINDS: ReadonlySet<DestinationKind> = new Set<DestinationKind>(["inbox", "wp_inbox"]);
const SOURCE_LABELS: Readonly<Record<IntakeRoute, NoteSourceLabel>> = { window: null, bot: null, voice: "голос", siri: "Siri" };

export interface IntakeOperationRow extends NoteOperationRow {
  destinationKind: DestinationKind;
  snapshotRevision: string | null;
  route: IntakeRoute | null;
  admission: IntakeAdmission | null;
}

/** A journal row as the store inserts it; for a repeat, kind and target are the pinned ones. */
export interface IntakeOperationInput {
  markerId: string;
  fingerprint: string;
  kind: DestinationKind;
  target: NoteTargetRef;
  snapshotRevision: string;
  /** null = not known: only the gateway may name the route (see intake-tool.ts). */
  route: IntakeRoute | null;
  /** Fixed at creation; the stores never update it on an existing row. */
  admission: IntakeAdmission;
  clientRequestId: string | null;
  gatewayRequestId: string | null;
  screenRulesVersion: string;
  now: Date;
}

/** The operation journal (note_operations after migration 037) bound to one signed-in account. */
export interface IntakeJournal extends NoteOperationLog {
  readonly accountId: string;
  getOperation(markerId: string): Promise<IntakeOperationRow | null>;
  /** Insert a row awaiting confirmation; an existing row is returned untouched. */
  requestConfirmation(row: IntakeOperationInput): Promise<{ created: boolean; row: IntakeOperationRow }>;
  /**
   * Insert a processing row, take over a processing row whose lease expired before anything was
   * sent, or (confirming only) promote a row awaiting confirmation inside the retry window.
   * The stored fingerprint must equal row.fingerprint. markSent's "consent_revoked" = destination switched off.
   */
  claim(row: IntakeOperationInput & { leaseToken: string; confirming: boolean }): Promise<{ claimed: boolean; row: IntakeOperationRow }>;
}

export interface IntakeDependencies {
  journal: IntakeJournal;
  openFile(target: NoteTargetRef): Promise<NoteFileAccess | null>;
  /** Write-scope check on the exact target of a write; returns a deny payload or null. */
  authorize(target: NoteTargetRef): Promise<unknown | null>;
  now(): Date;
  newLeaseToken(): string;
}

export interface StoreIntakeRequest {
  intake: AdmittedIntake;
  owner: VerifiedOwner;
  operationId: string;
  /** Set only from the gateway's own header; null when the request did not come through it. */
  route: IntakeRoute | null;
  /** The window's program attested a hand-typed text; set only from the gateway's own header. */
  typedVerbatim: boolean;
  /** True on the second step of a write that needs the person's confirmation. */
  confirming: boolean;
  clientRequestId?: string | null;
  gatewayRequestId?: string | null;
  timeZone?: string;
  /** memory_note only: the checked proposal of the narrow test path; absent = refused. */
  memoryNote?: { proposal: MemoryNoteProposal; expectedVersion: string | null };
}

export type IntakeOutcome =
  | Exclude<NoteOutcome, "consent_revoked" | "not_configured" | "inbox_too_large">
  | "destination_off" | "file_too_large" | "confirmation_required" | "confirmation_missing"
  | "kind_not_available" | "not_admitted" | "owner_mismatch" | "legacy_unadmitted";

export interface IntakeDestinationRef {
  kind: DestinationKind;
  source: string;
  path: string;
}

export interface IntakeResult extends Partial<MemoryNoteProvenanceNotice> {
  success: boolean;
  outcome: IntakeOutcome;
  operation_id: string;
  destination?: IntakeDestinationRef;
  block_hash?: string;
  sha?: string;
  url?: string;
  idempotent_replay?: boolean;
  removed_after_write?: boolean;
  /** Only with outcome scope_denied: the guard's deny payload. */
  deny?: unknown;
  /** memory_note only: provenance warnings of the source the note carries (warning mode); absent when that version of an edited note could not be read. */
  provenance_codes?: string[];
  message: string;
}

const MESSAGES: Record<IntakeOutcome, string> = {
  done: "Записано.",
  in_progress: "Запись ещё идёт — повторите с тем же operation_id чуть позже.",
  unknown: "Не уверен, записалось ли: ответ GitHub потерялся. Проверьте файл места записи; повторная запись не делалась.",
  failed: "Не записано.",
  undone: "Запись отменена.",
  operation_conflict: "Этот operation_id уже использован для другой записи или другого места.",
  retry_window_expired: "Срок повтора и подтверждения (24 часа) истёк — запись не делалась.",
  not_found: "Запись не найдена.",
  edited: "Запись в файле изменена после записи — отменять не стал.",
  invalid_request: "Неверный запрос.",
  no_access: "Нет подтверждённого доступа на запись в репозиторий места — запись не отправлялась.",
  github_unavailable: "GitHub недоступен — запись не отправлялась, можно повторить.",
  scope_denied: "Нет права записи в это место.",
  destination_off: "Это место записи выключено человеком — запись не сделана.",
  file_too_large: "Файл места записи больше 1 МБ — запись не отправлялась.",
  confirmation_required: "Нужно подтверждение человека: покажите ему текст и место; если он согласен, повторите тот же вызов с action: 'confirm'.",
  confirmation_missing: "Нечего подтверждать: сначала вызов action: 'write' с этим operation_id.",
  kind_not_available: "Запись заметок памяти для этой учётки и места не включена: открыт только испытательный путь РП-589.",
  not_admitted: "Запись не допущена проверкой — сохранение не выполнялось.",
  owner_mismatch: "Запись допущена для другого входа — сохранение не выполнялось.",
  legacy_unadmitted: "Эта запись начата до смены правила подтверждения и не завершилась — не повторяю её. Начните запись заново с новым operation_id.",
  closed_to_platform: "Файл места записи закрыт владельцем для платформы (platform: closed в шапке) — запись не отправлялась.",
};

// closed_to_platform keeps its own name in intake results (IntakeOutcome includes it), so no mapping.
const FROM_NOTE: Partial<Record<NoteOutcome, IntakeOutcome>> = {
  consent_revoked: "destination_off",
  inbox_too_large: "file_too_large",
};

function intakeResult(outcome: IntakeOutcome, operationId: string, extra: Partial<IntakeResult> = {}): IntakeResult {
  const success = outcome === "done" || outcome === "undone";
  return { success, outcome, operation_id: operationId, message: MESSAGES[outcome], ...extra };
}

/** A result of the shared notes loops in intake terms; a failure keeps its specific reason. */
function fromNote(note: NoteResult, destination?: IntakeDestinationRef): IntakeResult {
  const outcome = FROM_NOTE[note.outcome] ?? (note.outcome as IntakeOutcome);
  const { success: _success, outcome: _outcome, message, ...rest } = note;
  return intakeResult(outcome, note.operation_id, {
    ...rest, destination, ...(outcome === "failed" ? { message } : {}),
  });
}

function destinationOf(row: IntakeOperationRow): IntakeDestinationRef {
  return { kind: row.destinationKind, source: row.target.source, path: row.target.path };
}

export type WpCardState = "exists" | "missing" | "duplicate" | "other_spelling" | "unavailable";

/**
 * Whether the work product card (inbox/WP-<N>/WP-<N>.md) is in the same source as its mailbox:
 * the platform, like wp-inbox.sh add, never starts a mailbox for a work product without a card.
 * The card may be under the other spelling of the number (WP-34, WP-034): instead of this one
 * ("other_spelling") or as well ("duplicate": the path does not tell which mailbox is current).
 */
export async function wpCardState(openFile: OpenFile, source: string, mailboxPath: string): Promise<WpCardState> {
  const own = await fileState(openFile, { source, path: wpCardPath(mailboxPath) });
  const otherMailbox = otherWpInboxPath(mailboxPath);
  if (own === "unavailable" || !otherMailbox) return own;
  const other = await fileState(openFile, { source, path: wpCardPath(otherMailbox) });
  if (other === "missing") return own;
  if (other === "unavailable") return "unavailable";
  return own === "exists" ? "duplicate" : "other_spelling";
}

/** What to tell the person when the card exists under the other spelling of the number. */
export function wpCardSpellingMessage(state: "duplicate" | "other_spelling", mailboxPath: string): string {
  const otherMailbox = otherWpInboxPath(mailboxPath) ?? mailboxPath;
  return state === "duplicate"
    ? `у этого РП две карточки: ${wpCardPath(mailboxPath)} и ${wpCardPath(otherMailbox)}. Какая действует, решает человек; лишнюю нужно убрать.`
    : `карточка этого РП лежит в ${wpCardPath(otherMailbox)}, его ящик — ${otherMailbox}. Включите этот ящик и пишите в него (новой операцией).`;
}

type OpenFile = (target: NoteTargetRef) => Promise<NoteFileAccess | null>;

async function fileState(openFile: OpenFile, target: NoteTargetRef): Promise<"exists" | "missing" | "unavailable"> {
  let file: NoteFileAccess | null;
  try {
    file = await openFile(target);
  } catch (err) {
    console.error(JSON.stringify({ event: "intake_card_open_failed", error: err instanceof Error ? err.name : "unknown" }));
    return "unavailable";
  }
  if (!file) return "unavailable";
  try {
    const read = await file.read();
    if (read.state === "missing") return "missing";
    return read.state === "unavailable" ? "unavailable" : "exists";
  } finally {
    await file.release();
  }
}

export const WP_CARD_MISSING_MESSAGE = "Не записано: у этого РП нет карточки (inbox/WP-N/WP-N.md) — ящик входящих не создаётся для закрытого или незаведённого РП.";

/** How this operation's entry is written: by the row's pinned kind, route and start time. */
function entryFormat(call: IntakeCall, row: IntakeOperationRow): NoteEntryFormat {
  if (row.destinationKind === "memory_note") {
    if (!call.memoryNote) throw new Error("memory_note operation without its proposal");
    // Provenance from the route pinned at the first step, never a later call's (as for wp_inbox).
    return memoryNoteFormat(memoryNoteWriteOf(call.memoryNote, row.route, row.markerId), row.startedAt, noteCommitTag(row.markerId));
  }
  if (row.destinationKind === "wp_inbox") {
    return wpInboxFormat(row.target.path, {
      markerId: row.markerId, text: call.content.text, route: row.route, // the route pinned at the first step, never a later call's
      startedAt: row.startedAt, timeZone: call.timeZone,
    }, async () => {
      const card = await wpCardState(call.deps.openFile, row.target.source, row.target.path);
      if (card === "exists") return { kind: "ok" };
      if (card === "unavailable") return { kind: "unavailable" };
      if (card === "missing") return { kind: "refused", failure: "у РП нет карточки", message: WP_CARD_MISSING_MESSAGE };
      return {
        kind: "refused", failure: card === "duplicate" ? "у РП две карточки" : "карточка РП в другой папке",
        message: `Не записано: ${wpCardSpellingMessage(card, row.target.path)}`,
      };
    });
  }
  return noteBlockFormat(row.markerId, call.content, row.startedAt, call.timeZone);
}

function entryRemover(row: IntakeOperationRow): NoteEntryRemover {
  return row.destinationKind === "wp_inbox" ? WP_INBOX_REMOVER : NOTE_BLOCK_REMOVER;
}

/** Formula 2: what is written AND where it goes, under a version tag inside the hashed value. */
export async function intakeFingerprint(
  kind: DestinationKind, target: NoteTargetRef, text: string, sourceLabel: NoteSourceLabel,
  expectedVersion?: string | null,
): Promise<string> {
  // An edit of a memory note also binds the version the person saw; other kinds hash as before.
  const fields = [INTAKE_FINGERPRINT_VERSION, kind, target.source, target.path, text, sourceLabel ?? ""];
  return sha256Hex(JSON.stringify(expectedVersion === undefined ? fields : [...fields, expectedVersion]));
}

/**
 * Formula 2 match, or formula 1 for an inbox row written by quick notes: inside the retry window,
 * or with a sent write whose outcome is still to be resolved by reading.
 */
export async function matchesOperation(
  row: IntakeOperationRow, fingerprint: string,
  request: { kind: DestinationKind; text: string; sourceLabel: NoteSourceLabel }, now: Date,
): Promise<boolean> {
  if (row.fingerprint === fingerprint) return true;
  if (row.destinationKind !== "inbox" || request.kind !== "inbox") return false;
  if (!withinNoteRetryWindow(row, now) && !row.sentAt) return false;
  return row.fingerprint === await noteFingerprintV1(request.text, request.sourceLabel);
}

export function isIntakeRoute(value: unknown): value is IntakeRoute {
  return typeof value === "string" && (INTAKE_ROUTES as readonly string[]).includes(value);
}

export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID.test(value);
}

function validationError(request: StoreIntakeRequest): string | null {
  if (request.route !== null && !isIntakeRoute(request.route)) return "route: window, bot, voice, siri или неизвестен.";
  if (request.typedVerbatim && (request.route === "voice" || request.route === "siri")) {
    return "Признак ручного набора несовместим с голосом и Siri.";
  }
  for (const id of [request.clientRequestId, request.gatewayRequestId]) {
    if (id !== undefined && id !== null && !isRequestId(id)) return "Номер запроса: 1–128 знаков из букв, цифр и : . _ -";
  }
  const text = request.intake.text;
  if (text.trim().length === 0 || text.length > INTAKE_MAX_TEXT_CHARS) return `Текст пуст или длиннее ${INTAKE_MAX_TEXT_CHARS} знаков.`;
  if (request.timeZone !== undefined && !isKnownTimeZone(request.timeZone)) return `Неизвестный часовой пояс: ${request.timeZone}.`;
  return null;
}

/** Everything one call needs after its admission was checked; built once per call. */
interface IntakeCall {
  deps: IntakeDependencies;
  steps: NoteWriteSteps;
  operationId: string;
  confirming: boolean;
  content: NoteContent;
  timeZone: string;
  input: IntakeOperationInput;
  /** memory_note only: the checked proposal the note's file is built from. */
  memoryNote: StoreIntakeRequest["memoryNote"] | null;
}

/** The memory note an operation writes: provenance from the verified entry and the operation, never from the window. */
function memoryNoteWriteOf(
  memoryNote: NonNullable<StoreIntakeRequest["memoryNote"]>, route: IntakeRoute | null, markerId: string,
): MemoryNoteWrite {
  const via = route ?? "unknown";
  return { ...memoryNote, channel: `platform-intake:${via}`, operation: `intake-operation:${markerId}`, authorAgent: `${via}-window` };
}

/** The single storing entry for an admitted intake: inbox, wp_inbox and the memory_note test path. */
export async function storeAdmittedIntake(deps: IntakeDependencies, request: StoreIntakeRequest): Promise<IntakeResult> {
  const result = await storeIntake(deps, request);
  if (result.destination?.kind !== "memory_note" || !request.memoryNote) return result;
  const codes = request.memoryNote.expectedVersion === null
    ? newMemoryNoteProvenanceCodes(memoryNoteWriteOf(request.memoryNote, request.route, await noteMarkerId(request.owner.accountId, String(request.operationId))))
    : await editedNoteCodes(deps, result.destination, editedVersion(result, request.memoryNote.expectedVersion));
  // Only known codes reach the log: no text, ids or paths.
  if (codes?.length) console.info(JSON.stringify({ event: "intake_memory_provenance", outcome: result.outcome, codes }));
  return { ...result, ...(codes ? { provenance_codes: codes } : {}), ...memoryNoteProvenanceNotice(request.memoryNote) };
}

/** The file version an edit's answer is about; null when there is none (a refusal, an unknown outcome): nothing is opened or told about the note. */
function editedVersion(result: IntakeResult, shownVersion: string): string | null {
  if (result.outcome === "confirmation_required") return shownVersion;
  return result.outcome === "done" ? result.sha ?? null : null;
}

/**
 * An edit keeps the stored source line, so its warnings are those of the note in the repository,
 * read only from that exact version: the owner may have changed the file in between.
 * Never throws: the write may already have landed, and a warning must not cost its receipt.
 */
async function editedNoteCodes(deps: IntakeDependencies, target: NoteTargetRef, version: string | null): Promise<string[] | null> {
  if (version === null) return null;
  try {
    const file = await deps.openFile({ source: target.source, path: target.path });
    if (!file) return null;
    try {
      const read = await file.read();
      return read.state === "exists" && read.sha === version ? storedProvenanceWarnings(read.content) : null;
    } finally {
      await file.release();
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "intake_memory_codes_failed", error: err instanceof Error ? err.name : "unknown" }));
    return null;
  }
}

async function storeIntake(deps: IntakeDependencies, request: StoreIntakeRequest): Promise<IntakeResult> {
  const { intake, owner, operationId } = request;
  // Spent first, whatever happens next: an admission is never reused, not even after a refusal.
  if (!spendConsumedIntake(intake)) return intakeResult("not_admitted", String(operationId));
  if (!isVerifiedOwner(owner) || intake.ownerAccountId !== owner.accountId || deps.journal.accountId !== owner.accountId) {
    return intakeResult("owner_mismatch", String(operationId));
  }
  const destination: IntakeDestinationRef = { kind: intake.kind, source: intake.source, path: intake.path };
  const memoryRequested = intake.kind === "memory_note" && request.memoryNote !== undefined;
  if (!STORABLE_KINDS.has(intake.kind) && !memoryRequested) return intakeResult("kind_not_available", String(operationId), { destination });
  if (!validateOperationId(operationId)) return intakeResult("invalid_request", String(operationId));
  const invalid = validationError(request);
  if (invalid) return { ...intakeResult("invalid_request", operationId), message: invalid };

  const target = { source: intake.source, path: intake.path };
  const sourceLabel = request.route ? SOURCE_LABELS[request.route] : null;
  const now = deps.now();
  const markerId = await noteMarkerId(owner.accountId, operationId);
  const memoryNote = memoryRequested ? request.memoryNote ?? null : null;
  const call: IntakeCall = {
    deps,
    steps: { store: deps.journal, openFile: deps.openFile, now: deps.now },
    operationId,
    confirming: request.confirming,
    content: { operationId, text: intake.text, sourceLabel },
    timeZone: request.timeZone ?? DEFAULT_NOTE_TIME_ZONE,
    memoryNote,
    input: {
      markerId,
      fingerprint: await intakeFingerprint(intake.kind, target, intake.text, sourceLabel,
        memoryNote ? memoryNote.expectedVersion : undefined),
      kind: intake.kind,
      target,
      snapshotRevision: intake.snapshotRevision,
      route: request.route,
      admission: directTyped(intake.kind, request) ? "direct_typed" : "confirm",
      clientRequestId: request.clientRequestId ?? null,
      gatewayRequestId: request.gatewayRequestId ?? null,
      screenRulesVersion: INTAKE_SCREEN_RULES_VERSION,
      now,
    },
  };

  const existing = await deps.journal.getOperation(call.input.markerId);
  if (existing) return continueExisting(call, existing);
  const direct = call.input.admission === "direct_typed";
  if (!direct && request.confirming) return intakeResult("confirmation_missing", operationId, { destination });

  // Scope first: never ask a person to confirm a write the platform would refuse anyway.
  const denied = await deps.authorize(target);
  if (denied) return intakeResult("scope_denied", operationId, { deny: denied, destination });

  if (!direct) {
    const requested = await deps.journal.requestConfirmation(call.input);
    if (!requested.created) return continueExisting(call, requested.row);
    return intakeResult("confirmation_required", operationId, { destination });
  }
  const leaseToken = deps.newLeaseToken();
  const claim = await deps.journal.claim({ ...call.input, leaseToken, confirming: false });
  if (!claim.claimed) return continueExisting(call, claim.row);
  return fromNote(await attemptNoteWrite(call.steps, call.content, claim.row, leaseToken, call.timeZone, entryFormat(call, claim.row)), destination);
}

/** The pilot's hybrid rule (15.12): the only write that skips the person's confirmation. */
function directTyped(kind: DestinationKind, request: StoreIntakeRequest): boolean {
  return kind === "inbox" && request.route === "window" && request.typedVerbatim === true;
}

/** A repeat (or the confirming call) of an operation the journal already has; kind and target stay pinned. */
async function continueExisting(call: IntakeCall, row: IntakeOperationRow): Promise<IntakeResult> {
  const { deps, operationId } = call;
  const destination = destinationOf(row);
  const now = deps.now();
  if (!await matchesOperation(row, call.input.fingerprint, { kind: call.input.kind, ...call.content }, now)) {
    return intakeResult("operation_conflict", operationId);
  }
  const stored = storedNoteOutcome(row, operationId);
  if (stored) return fromNote(stored, destination);

  if (row.status === "awaiting_confirmation") {
    if (!withinNoteRetryWindow(row, now)) return intakeResult("retry_window_expired", operationId, { destination });
    if (!call.confirming) return intakeResult("confirmation_required", operationId, { destination });
    return claimAndWrite(call, row, destination, true);
  }

  if (row.sentAt) {
    // A write was sent and its outcome was never recorded: resolve by reading only, at any age.
    if (row.leaseUntil && row.leaseUntil > now) return intakeResult("in_progress", operationId, { destination });
    return fromNote(await resolveNoteByReading(call.steps, row, operationId, entryFormat(call, row)), destination);
  }
  if (!withinNoteRetryWindow(row, now)) return intakeResult("retry_window_expired", operationId, { destination });
  if (row.leaseUntil && row.leaseUntil > now) return intakeResult("in_progress", operationId, { destination });
  // A new physical write only for a row whose admission is known: direct_typed, or confirm, which
  // reached "processing" only through the confirming claim. A row from before 038 has none.
  if (row.admission !== "direct_typed" && row.admission !== "confirm") {
    return intakeResult("legacy_unadmitted", operationId, { destination });
  }
  // Lease expired before anything was sent: nothing can land, a new attempt is safe.
  return claimAndWrite(call, row, destination, false);
}

async function claimAndWrite(
  call: IntakeCall, row: IntakeOperationRow, destination: IntakeDestinationRef, confirming: boolean,
): Promise<IntakeResult> {
  const { deps, operationId } = call;
  const denied = await deps.authorize(row.target);
  if (denied) return intakeResult("scope_denied", operationId, { deny: denied, destination });
  const leaseToken = deps.newLeaseToken();
  const claim = await deps.journal.claim({
    ...call.input, fingerprint: row.fingerprint, kind: row.destinationKind, target: row.target, admission: row.admission ?? "confirm",
    now: deps.now(), leaseToken, confirming,
  });
  if (!claim.claimed) return intakeResult("in_progress", operationId, { destination });
  return fromNote(await attemptNoteWrite(call.steps, call.content, claim.row, leaseToken, call.timeZone, entryFormat(call, claim.row)), destination);
}

export interface IntakeOperationRequest {
  owner: VerifiedOwner;
  operationId: string;
}

async function ownedOperation(
  journal: IntakeJournal, request: IntakeOperationRequest,
): Promise<{ refused: IntakeResult } | { row: IntakeOperationRow | null }> {
  const { owner, operationId } = request;
  if (!isVerifiedOwner(owner) || journal.accountId !== owner.accountId) return { refused: intakeResult("owner_mismatch", String(operationId)) };
  if (!validateOperationId(operationId)) return { refused: intakeResult("invalid_request", String(operationId)) };
  return { row: await journal.getOperation(await noteMarkerId(owner.accountId, operationId)) };
}

/** Undo is not limited by the retry window and does not require the destination to stay enabled. */
export async function undoIntake(deps: IntakeDependencies, request: IntakeOperationRequest): Promise<IntakeResult> {
  const found = await ownedOperation(deps.journal, request);
  if ("refused" in found) return found.refused;
  const { operationId } = request;
  const row = found.row;
  if (!row) return intakeResult("not_found", operationId);
  const destination = destinationOf(row);
  if (row.destinationKind === "memory_note") {
    return { ...intakeResult("invalid_request", operationId, { destination }),
      message: "Отмены у заметки памяти нет: владелец правит или удаляет заметку в своём репозитории." };
  }
  if (row.status === "undone") return intakeResult("undone", operationId, { idempotent_replay: true, destination });
  if (row.status === "awaiting_confirmation") {
    return { ...intakeResult("not_found", operationId, { destination }), message: "Запись не подтверждена и не делалась — отменять нечего." };
  }
  if (!row.blockHash) return intakeResult("not_found", operationId, { destination });
  const denied = await deps.authorize(row.target);
  if (denied) return intakeResult("scope_denied", operationId, { deny: denied, destination });
  const steps: NoteWriteSteps = { store: deps.journal, openFile: deps.openFile, now: deps.now };
  return fromNote(await undoNoteBlock(steps, row, row.blockHash, operationId, entryRemover(row)), destination);
}

export type IntakeOperationState = "awaiting_confirmation" | "in_progress" | "unknown" | "done" | "failed" | "undone";

export interface IntakeOperationStatus {
  outcome: "ok" | "not_found" | "owner_mismatch" | "invalid_request";
  operation_id: string;
  state?: IntakeOperationState;
  destination?: IntakeDestinationRef;
  started_at?: string;
  block_hash?: string;
  url?: string;
  removed_after_write?: boolean;
}

function stateOf(row: IntakeOperationRow, now: Date): IntakeOperationState {
  if (row.status !== "processing") return row.status;
  const leaseActive = row.leaseUntil !== null && row.leaseUntil > now;
  return row.sentAt && !leaseActive ? "unknown" : "in_progress";
}

/** Read-only: what happened to one operation; never the text, which the journal does not have. */
export async function readIntakeOperation(
  deps: Pick<IntakeDependencies, "journal" | "now">, request: IntakeOperationRequest,
): Promise<IntakeOperationStatus> {
  const found = await ownedOperation(deps.journal, request);
  if ("refused" in found) return { outcome: found.refused.outcome as IntakeOperationStatus["outcome"], operation_id: found.refused.operation_id };
  const row = found.row;
  if (!row) return { outcome: "not_found", operation_id: request.operationId };
  return {
    outcome: "ok",
    operation_id: request.operationId,
    state: stateOf(row, deps.now()),
    destination: destinationOf(row),
    started_at: row.startedAt.toISOString(),
    block_hash: row.blockHash ?? undefined,
    url: row.url ?? undefined,
    removed_after_write: row.removedAfterWrite || undefined,
  };
}
