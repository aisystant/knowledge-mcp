// Accepting one exact version of a conclusion in the memory note test store (WP-589 F29, probe 4).
// Contract: DP.ARCH.015 §3 and §7 p.11; migration 041.
//
// Invariants:
// - Only a conclusion (source.kind derived) is accepted, and only once its provenance is restored:
//   an unknown context or missing evidence refuses both steps. A plain note needs no acceptance.
// - Two steps, as for every intake write: the first returns the stored text to show the person and
//   records which version was shown, the second must name the same operation, note and file sha.
// - The acceptance belongs to the file sha. An edit makes another sha, so the edited note is under
//   review again (going back to the very same text restores it); nothing is written to the repository.
// - The first step is the one answer that carries the stored file, whole: the header too decides what
//   is accepted (horizon, context gaps), and nobody can accept what they have not seen. The file may have been edited past the intake screen, so
//   it is screened again before it leaves, and a text too long to show in full is refused.
// - A version whose name or description carries an internal identifier is accepted, but the output drops it;
//   every answer that shows or grants the acceptance says so (publishable: false and the reasons, WP-73 I-68),
//   so it is never reported as a plain success.
// - Known limit: the platform cannot tell the person's confirming call from the window agent's own,
//   so every answer that rests on an acceptance says person_confirmation: not_verified.

import { screenIntake, type IntakeFinding } from "./intake-screen.js";
import { INTAKE_MAX_TEXT_CHARS, type IntakeRoute } from "./intake-write.js";
import { reviewStoredNote, storedNoteUnpublishableReasons, type StoredFile } from "./memory-note-read.js";
import type { UnpublishableReason } from "./memory-window.js";
import { noteMarkerId } from "./notes-format.js";
import { NOTE_RETRY_WINDOW_MS } from "./notes.js";

/** The version a person was shown, recorded at the first step. */
export interface AcceptanceRequest {
  markerId: string;
  source: string;
  noteId: string;
  fileSha: string;
  noteVersion: number;
  requestedAt: Date;
}

/** The table of migration 041, bound to one signed-in account. */
export interface AcceptanceStore {
  /** File shas accepted in this source. */
  acceptedShas(source: string): Promise<ReadonlySet<string>>;
  getRequest(markerId: string): Promise<AcceptanceRequest | null>;
  /** Inserts the request; an existing row of the same marker is returned untouched. */
  request(input: AcceptanceRequest): Promise<AcceptanceRequest>;
  /** False when the row is already accepted or past the confirmation window. */
  accept(markerId: string, route: IntakeRoute | null, now: Date): Promise<boolean>;
}

export interface AcceptanceCall {
  accountId: string;
  operationId: string;
  source: string;
  noteId: string;
  /** The file sha of the version the person is looking at. */
  expectedVersion: string;
  confirming: boolean;
  route: IntakeRoute | null;
  now: Date;
}

const MESSAGES = {
  accepted: "Вывод принят: именно эта версия заметки. После любой правки его нужно принять заново.",
  already_accepted: "Эта версия вывода уже принята.",
  confirmation_required: "Нужно подтверждение человека: покажите ему note_text целиком, вместе с шапкой; если он согласен, повторите тот же вызов с action: 'confirm_accept'.",
  confirmation_missing: "Нечего подтверждать: сначала вызов action: 'accept' с этим operation_id.",
  operation_conflict: "Этот operation_id уже использован для другой заметки или версии.",
  retry_window_expired: "Срок подтверждения (24 часа) истёк — начните заново с новым operation_id.",
  version_conflict: "Заметка изменилась после того, как её показали человеку — принимать нечего. Вызовите review и начните с новой версии.",
  not_a_conclusion: "Принимают только выводы (source.kind derived); обычной заметке принятие не нужно.",
  provenance_incomplete: "Вывод нельзя принять, пока не восстановлены сведения о происхождении (provenance_codes) или нет адреса свидетельства. Правка из окна их не меняет: владелец исправляет строку source в файле заметки в хранилище.",
  unreadable: "Заметка не читается как заметка v2 с происхождением.",
  quarantine: "В заметке похоже на секрет или личные данные — не показываю её и не принимаю (номера строк и виды — в findings).",
  too_large: "Заметка слишком длинная, чтобы показать её человеку целиком, — не принимаю.",
} as const;

/** Added to the message of an answer about a version the output will not show. */
const UNPUBLISHABLE_WARNING = "Внимание: в названии или описании вывода внутренний идентификатор, например номер РП, адрес файла, id заметки или сессии (unpublishable_reasons), поэтому в выдачу принятых выводов он не попадёт, хотя будет принят. Чтобы он показывался, владельцу нужно убрать идентификатор из названия и описания и принять новую версию.";

/** Outcomes that show the version to accept or report it accepted: they carry the publication check. */
const SHOWS_PUBLICATION: ReadonlySet<string> = new Set(["confirmation_required", "accepted", "already_accepted"]);

/** Only the gateway could prove that a person confirmed; until it does, no answer may suggest so. */
export const PERSON_CONFIRMATION = "not_verified";

export type AcceptanceOutcome = keyof typeof MESSAGES;

export interface AcceptanceResult {
  success: boolean;
  outcome: AcceptanceOutcome;
  operation_id: string;
  note_id: string;
  version?: number;
  sha?: string;
  /** First step only: the whole stored file, for the person to read. */
  note_text?: string;
  /**
   * Set to false (never true) with confirmation_required, accepted and already_accepted when an internal
   * identifier keeps this version out of the output. Its absence is no promise: status, single-line name and
   * description and the size limit of the output are not checked here.
   */
  publishable?: false;
  unpublishable_reasons?: UnpublishableReason[];
  /** Only with an accepted version. */
  person_confirmation?: typeof PERSON_CONFIRMATION;
  provenance_codes?: string[];
  stored_evidence?: "present" | "missing";
  findings?: readonly IntakeFinding[];
  message: string;
}

/** A reminder to look at the evidence, not a gap: the observation is described at the evidence address. */
const REMINDER_CODE = "PROV_DERIVED_OBSERVATION_BY_REF";

export async function acceptConclusion(
  store: AcceptanceStore, call: AcceptanceCall, file: StoredFile,
): Promise<AcceptanceResult> {
  const unpublishable = storedNoteUnpublishableReasons(file.content);
  const answer = (outcome: AcceptanceOutcome, extra: Partial<AcceptanceResult> = {}): AcceptanceResult => {
    const publication: Pick<AcceptanceResult, "publishable" | "unpublishable_reasons"> =
      SHOWS_PUBLICATION.has(outcome) && unpublishable.length > 0 ? { publishable: false, unpublishable_reasons: unpublishable } : {};
    const granted = outcome === "accepted" || outcome === "already_accepted";
    return {
      success: granted, outcome, operation_id: call.operationId, note_id: call.noteId,
      ...extra, ...publication, ...(granted ? { person_confirmation: PERSON_CONFIRMATION } : {}),
      message: publication.publishable === false ? `${MESSAGES[outcome]} ${UNPUBLISHABLE_WARNING}` : MESSAGES[outcome],
    };
  };

  if (file.sha !== call.expectedVersion) return answer("version_conflict");
  const review = reviewStoredNote(file.content, call.noteId);
  if (!review) return answer("unreadable");
  if (review.kind !== "derived") return answer("not_a_conclusion");
  const shown = { version: review.version, sha: file.sha, provenance_codes: review.provenance_codes, stored_evidence: review.stored_evidence };
  if (review.stored_evidence !== "present" || review.provenance_codes.some(code => code !== REMINDER_CODE)) {
    return answer("provenance_incomplete", shown);
  }
  if (file.content.length > INTAKE_MAX_TEXT_CHARS) return answer("too_large");
  const screen = screenIntake(file.content);
  if (screen.verdict === "too_large") return answer("too_large");
  if (screen.verdict === "quarantine") return answer("quarantine", { findings: screen.findings });
  if ((await store.acceptedShas(call.source)).has(file.sha)) return answer("already_accepted", shown);

  const markerId = await noteMarkerId(call.accountId, call.operationId);
  const row = call.confirming ? await store.getRequest(markerId) : await store.request({
    markerId, source: call.source, noteId: call.noteId, fileSha: file.sha, noteVersion: review.version, requestedAt: call.now,
  });
  if (!row) return answer("confirmation_missing");
  if (row.source !== call.source || row.noteId !== call.noteId || row.fileSha !== file.sha) return answer("operation_conflict");
  if (call.now.getTime() - row.requestedAt.getTime() > NOTE_RETRY_WINDOW_MS) return answer("retry_window_expired");
  if (!call.confirming) return answer("confirmation_required", { ...shown, note_text: file.content });
  // The row matched and was inside the window, so losing the update means a parallel call accepted it.
  return answer(await store.accept(markerId, call.route, call.now) ? "accepted" : "already_accepted", shown);
}
