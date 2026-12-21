// A memory note written from a file-less window: the narrow test path of WP-589 F29 (I-48).
// Contract: PACK-digital-platform DP.ARCH.015 §3 «Доступ для пяти проб» (decision #296, 18.12)
// and the note format v2 (DS-my-strategy inbox/WP-616/Ф23/memory-note-format-v2.md).
//
// Invariants:
// - OFF unless INTAKE_MEMORY_NOTE_TEST names this exact account, source, repository and branch;
//   every other memory_note request keeps the refusal kind_not_available, before any token.
// - The window proposes the note; the platform builds the file name from the note's name and id
//   (`notes/<slug>--<id>.md`, the same slug rule as scripts/pd-memory/migrate_v1_to_v2.py), and
//   sets the fields it owns: version, created_at, updated_at, author, source, owner.
// - Provenance comes from the verified entry, never from the window: the channel and the intake
//   operation are the platform's; session and work product are unknown gaps (a window cannot prove
//   them, nor that the talk was outside any work product).
// - The window may say whether the note is plain or derived, with its observation and, for a derived
//   note, the address of the evidence it rests on. That address is the window's statement, shown to
//   the person with the text and NOT checked by the platform: it goes to source.ref, and the intake
//   operation to source.operation, so a reviewer can follow both. A plain note's ref is the operation.
// - Whatever else the window put into source is not stored, and its field names are reported back.
// - An edit names the version the person saw (the file's blob sha). Any other current version is
//   a conflict and the owner's file stays; the edit keeps id, created_at, author and the source
//   line of the previous version, and raises the version by one. A new conclusion proposed as an edit
//   of a note that is not derived is refused: it would inherit provenance that skips the review.
// - The name, description and status of a hot note that is not derived are the owner's: an edit
//   that changes them is refused, whatever kind the window states or omits.
// - A note from a window starts no higher than "warm"; "hot" needs the owner's own rule, and an
//   edit from a window keeps "hot". An edit of a header with fields this path does not write is refused.
// - Known limit of the test path: create checks only its own file name, so the same id under another
//   name (another slug) is not detected; the contents API has no lookup by id.

import { isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";
import { parseMemorySource, InvalidMemorySource, checkMemorySource, type MemorySource } from "./memory-provenance.js";
import type { NoteCreateCheck, NoteEntryFormat } from "./notes.js";

const NOTE_ID = /^mem_[0-9A-HJKMNP-TV-Z]{26}$/;
const BLOB_SHA = /^[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TYPES = new Set(["user", "feedback", "project", "reference", "lesson", "protocol"]);
const WINDOW_HORIZONS = new Set(["warm", "cold", "archive"]);
const HORIZONS = new Set(["hot", ...WINDOW_HORIZONS]);
const STATUSES = new Set(["active", "dormant", "superseded", "archived"]);
const SENSITIVITIES = new Set(["public", "internal"]);
const OBSERVATION_FIELDS = ["executor", "role", "method"] as const;
/** Source fields reported by name when they are not stored; any other key is reported as "other". */
const REPORTED_SOURCE_FIELDS: ReadonlySet<string> = new Set([
  "channel", "ref", "kind", "session", "wp", "observation", "context_gaps", "operation",
]);
/** Control characters (tab, CR, LF, NEL included) and line/paragraph separators: never inside a header value. */
const UNSAFE_IN_HEADER = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** Header keys the window may propose. */
const PROPOSED_KEYS = new Set([
  "schema_version", "id", "name", "description", "type", "horizon", "domains", "status",
  "valid_from", "valid_until", "superseded_by", "sensitivity", "refs", "source",
]);
/** Header keys the platform owns: accepted in a proposal (a copied note has them) and replaced. */
const PLATFORM_KEYS = new Set(["version", "created_at", "updated_at", "author", "owner"]);
const TRANSLIT: Readonly<Record<string, string>> = Object.fromEntries(
  [..."абвгдеёжзийклмнопрстуфхцчшщъыьэюя"].map((letter, i) => [letter, [
    "a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p",
    "r", "s", "t", "u", "f", "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "yu", "ya",
  ][i]]));

export const MEMORY_NOTE_COMMIT_PREFIX = "memory: note saved";

/** One allowed test destination: account, connected source, repository and its branch. */
export interface MemoryNoteTestTarget {
  accountId: string;
  source: string;
  repository: string;
  branch: string;
}

/**
 * INTAKE_MEMORY_NOTE_TEST: comma-separated `account|source|owner/repo|branch` entries.
 * A malformed entry is dropped (logged by kind only), so a typo never widens the path.
 */
export function parseMemoryNoteTestTargets(value: string | undefined): MemoryNoteTestTarget[] {
  const targets: MemoryNoteTestTarget[] = [];
  for (const raw of (value ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const parts = entry.split("|").map(part => part.trim());
    const [accountId, source, repository, branch] = parts;
    if (parts.length !== 4 || !accountId || !source || !/^[^/\s]+\/[^/\s]+$/.test(repository) || !branch) {
      console.error(JSON.stringify({ event: "memory_note_test_target_invalid" }));
      continue;
    }
    targets.push({ accountId, source, repository, branch });
  }
  return targets;
}

/** The test target for this account and source, or null: then memory_note stays refused. */
export function memoryNoteTestTarget(
  targets: readonly MemoryNoteTestTarget[], accountId: string, source: string,
): MemoryNoteTestTarget | null {
  return targets.find(target => target.accountId === accountId && target.source === source) ?? null;
}

/** The slug rule of scripts/pd-memory/migrate_v1_to_v2.py (slugify), kept identical. */
export function memoryNoteSlug(name: string): string {
  const lowered = name.normalize("NFKC").toLowerCase();
  const transliterated = [...lowered].map(letter => TRANSLIT[letter] ?? letter).join("");
  const slug = transliterated.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 64).replace(/^-+|-+$/g, "") || "note";
}

export function memoryNotePath(name: string, id: string): string {
  return `notes/${memoryNoteSlug(name)}--${id}.md`;
}

export function isMemoryNoteId(value: unknown): value is string {
  return typeof value === "string" && NOTE_ID.test(value);
}

/** The id a note's file name ends with (`<slug>--<id>.md`), or null: the one rule for finding, showing and counting a note. */
export function noteIdOfFileName(name: string): string | null {
  const id = name.endsWith(".md") ? name.slice(name.lastIndexOf("--") + 2, -".md".length) : null;
  return name.includes("--") && isMemoryNoteId(id) ? id : null;
}

/** The horizon of a stored note; null when it is outside the note format: a mistake in the file, never a silent "not hot". */
export function storedHorizon(value: unknown): string | null {
  return typeof value === "string" && HORIZONS.has(value) ? value : null;
}

/** The status of a stored note, "" when the field is absent; null when it is outside the note format. */
export function storedStatus(value: unknown): string | null {
  if (value === undefined) return "";
  return typeof value === "string" && STATUSES.has(value) ? value : null;
}

/** A UTC timestamp of the note format that names a real moment (not 2026-02-31). */
function isRealStamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_STAMP.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/**
 * The author the platform writes, `{ agent: …, host: … }` complete on its own line. An edit copies
 * that line as it is, so the line itself is parsed: an author spread over the next lines is refused.
 */
function isAuthorLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  const document = parseDocument(line, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) return false;
  const { agent, host } = document.toJS() as Record<string, unknown>;
  // One-line values only: an escaped line break or control character is not an agent's name.
  return stringField(agent) !== null && stringField(host) !== null;
}

/**
 * created_at and the author line every note v2 carries; null when either is missing or malformed.
 * Reading, showing and editing take the same notes: an edit keeps both, so it cannot work without them.
 */
export function storedStamp(header: string, values: Record<string, unknown>): { createdAt: string; authorLine: string } | null {
  const createdAt = values.created_at;
  const authorLine = rawHeaderLine(header, "author");
  return isRealStamp(createdAt) && authorLine !== null && isAuthorLine(authorLine) ? { createdAt, authorLine } : null;
}

export function isBlobSha(value: unknown): value is string {
  return typeof value === "string" && BLOB_SHA.test(value);
}

interface Observation {
  executor: string;
  role: string;
  method: string;
}

/** What the window proposed, checked; the fields the platform owns are not here. */
export interface MemoryNoteProposal {
  id: string;
  name: string;
  description: string;
  type: string;
  horizon: string;
  domains: string[];
  status: string;
  validFrom: string | null;
  validUntil: string | null;
  supersededBy: string | null;
  /** null: not given (a new note gets "internal", an edit keeps the previous value). */
  sensitivity: string | null;
  refs: { type: string; target: string }[];
  kind: "note" | "derived";
  observation: Observation | null;
  /** Derived notes only: the evidence address the window named; the platform has not checked it. */
  evidenceRef: string | null;
  /** Names of every field the window put into source, known names only. */
  proposedSourceFields: string[];
  body: string;
}

export type ProposalResult = { kind: "ok"; proposal: MemoryNoteProposal } | { kind: "invalid"; message: string };

function invalid(message: string): ProposalResult {
  return { kind: "invalid", message };
}

export function splitHeader(markdown: string): { header: string; body: string } | null {
  const text = markdown.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---\n", 3);
  if (end < 0) return null;
  return { header: text.slice(4, end + 1), body: text.slice(end + 5) };
}

export function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && !UNSAFE_IN_HEADER.test(value) ? value : null;
}

/** Plain values of a parsed header; null when it is not one YAML map with unique keys. */
export function headerValues(header: string): Record<string, unknown> | null {
  const document: Document = parseDocument(header, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) return null;
  const values: Record<string, unknown> = Object.create(null);
  for (const pair of document.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") return null;
    const value = pair.value;
    values[pair.key.value] = isMap(value) || isSeq(value) || isScalar(value) ? value.toJSON() : value;
  }
  return values;
}

function observationOf(value: unknown): Observation | null | "invalid" {
  if (value === undefined) return null;
  if (typeof value !== "object" || value === null) return "invalid";
  const fields = value as Record<string, unknown>;
  const observation = Object.fromEntries(OBSERVATION_FIELDS.map(key => [key, stringField(fields[key])]));
  if (OBSERVATION_FIELDS.some(key => observation[key] === null) || Object.keys(fields).some(key => !(OBSERVATION_FIELDS as readonly string[]).includes(key))) {
    return "invalid";
  }
  return observation as unknown as Observation;
}

/** The window's proposal: a note v2 with header and body. Unknown header keys are refused. */
export function parseMemoryNoteProposal(markdown: string): ProposalResult {
  const parts = splitHeader(markdown);
  if (!parts) return invalid("Заметка памяти: нужна шапка между строками --- и тело.");
  const values = headerValues(parts.header);
  if (!values) return invalid("Заметка памяти: шапка не читается как YAML с уникальными ключами.");
  const unknown = Object.keys(values).filter(key => !PROPOSED_KEYS.has(key) && !PLATFORM_KEYS.has(key));
  if (unknown.length) return invalid(`Заметка памяти: неизвестные поля шапки (${unknown.length}); допустимы: ${[...PROPOSED_KEYS].join(", ")}.`);
  if (values.schema_version !== 2) return invalid("Заметка памяти: schema_version должна быть 2.");
  const id = values.id;
  if (typeof id !== "string" || !NOTE_ID.test(id)) return invalid("Заметка памяти: id — mem_ и 26 знаков ULID.");
  const name = stringField(values.name);
  const description = stringField(values.description);
  if (!name || !description) return invalid("Заметка памяти: нужны name и description, каждое одной строкой.");
  const type = values.type;
  if (typeof type !== "string" || !TYPES.has(type)) return invalid(`Заметка памяти: type — ${[...TYPES].join(", ")}.`);
  const horizon = values.horizon;
  if (horizon === "hot") return invalid("Заметка памяти из окна начинается не выше warm: горячую делает сам владелец.");
  if (typeof horizon !== "string" || !WINDOW_HORIZONS.has(horizon)) return invalid("Заметка памяти: horizon — warm, cold или archive.");
  const status = values.status ?? "active";
  if (typeof status !== "string" || !STATUSES.has(status)) return invalid(`Заметка памяти: status — ${[...STATUSES].join(", ")}.`);
  const domains = values.domains ?? [];
  if (!Array.isArray(domains) || !domains.every(tag => stringField(tag) !== null)) return invalid("Заметка памяти: domains — список строк.");
  for (const key of ["valid_from", "valid_until"] as const) {
    const value = values[key];
    if (value !== undefined && (typeof value !== "string" || !DATE.test(value))) return invalid(`Заметка памяти: ${key} — ГГГГ-ММ-ДД строкой.`);
  }
  const supersededBy = values.superseded_by;
  if (supersededBy !== undefined && (typeof supersededBy !== "string" || !NOTE_ID.test(supersededBy))) {
    return invalid("Заметка памяти: superseded_by — id другой заметки.");
  }
  const sensitivity = values.sensitivity ?? null;
  if (sensitivity !== null && (typeof sensitivity !== "string" || !SENSITIVITIES.has(sensitivity))) return invalid("Заметка памяти: sensitivity — public или internal.");
  const refs = values.refs ?? [];
  if (!Array.isArray(refs) || !refs.every(ref => typeof ref === "object" && ref !== null &&
      stringField((ref as Record<string, unknown>).type) && stringField((ref as Record<string, unknown>).target) &&
      Object.keys(ref).every(key => key === "type" || key === "target"))) {
    return invalid("Заметка памяти: refs — список { type, target }.");
  }
  let kind: "note" | "derived" = "note";
  let observation: Observation | null = null;
  let evidenceRef: string | null = null;
  let proposedSourceFields: string[] = [];
  if (values.source !== undefined) {
    const proposed = values.source;
    if (typeof proposed !== "object" || proposed === null || Array.isArray(proposed)) return invalid("Заметка памяти: source — словарь.");
    const fields = proposed as Record<string, unknown>;
    if (fields.kind !== undefined && fields.kind !== "note" && fields.kind !== "derived") return invalid("Заметка памяти: source.kind — note или derived.");
    kind = fields.kind === "derived" ? "derived" : "note";
    const parsed = observationOf(fields.observation);
    if (parsed === "invalid") return invalid("Заметка памяти: source.observation — executor, role, method строками.");
    observation = parsed;
    if (kind === "derived" && fields.ref !== undefined) {
      evidenceRef = stringField(fields.ref);
      if (evidenceRef === null) return invalid("Заметка памяти: source.ref у вывода — адрес исходного свидетельства одной строкой.");
    }
    proposedSourceFields = [...new Set(Object.keys(fields).map(key => (REPORTED_SOURCE_FIELDS.has(key) ? key : "other")))].sort();
  }
  const body = parts.body.replace(/^\n+/, "");
  if (body.trim().length === 0) return invalid("Заметка памяти: тело пустое.");
  return { kind: "ok", proposal: {
    id, name, description, type, horizon, status, domains: domains as string[],
    validFrom: (values.valid_from as string | undefined) ?? null, validUntil: (values.valid_until as string | undefined) ?? null,
    supersededBy: (supersededBy as string | undefined) ?? null, sensitivity: sensitivity as string | null, refs: refs as { type: string; target: string }[],
    kind, observation, evidenceRef, proposedSourceFields, body,
  } };
}

/** Second line of defence after stringField: no character a reader could take for a line end. */
function quote(value: string): string {
  return '"' + value.replace(new RegExp(UNSAFE_IN_HEADER.source, "gu"), " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function inline(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    return "{ " + Object.entries(value).map(([key, item]) => `${key}: ${inline(item)}`).join(", ") + " }";
  }
  return quote(String(value));
}

/**
 * The source map of a note written through intake, in the field order of format_source (its known
 * keys first, then `operation`). A derived note without an evidence address has no ref: the
 * operation must not stand in for the missing evidence.
 */
export function intakeMemorySource(proposal: MemoryNoteProposal, channel: string, operation: string): MemorySource {
  const why = "окно без файлов не передаёт подтверждённый контекст";
  const derived = proposal.kind === "derived";
  const ref = derived ? proposal.evidenceRef : operation;
  return {
    channel, ...(ref === null ? {} : { ref }), kind: proposal.kind,
    ...(proposal.observation ? { observation: { ...proposal.observation } } : {}),
    context_gaps: { session: { status: "unknown", why }, wp: { status: "unknown", why } },
    ...(derived ? { operation } : {}),
  };
}

/** What the platform puts into the fields it owns. */
interface OwnedFields {
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Inline map text, kept verbatim from the previous version on an edit. */
  authorLine: string;
  sourceLine: string;
}

function renderNote(proposal: MemoryNoteProposal, owned: OwnedFields, today: string): string {
  const lines = [
    "---", "schema_version: 2", `id: ${proposal.id}`, `name: ${quote(proposal.name)}`,
    `description: ${quote(proposal.description)}`, `type: ${proposal.type}`, `horizon: ${proposal.horizon}`,
    `domains: [${proposal.domains.map(quote).join(", ")}]`, `status: ${proposal.status}`,
    ...(proposal.supersededBy ? [`superseded_by: ${proposal.supersededBy}`] : []),
    `valid_from: ${proposal.validFrom ?? today}`,
    ...(proposal.validUntil ? [`valid_until: ${proposal.validUntil}`] : []),
    `version: ${owned.version}`, `created_at: ${owned.createdAt}`, `updated_at: ${owned.updatedAt}`,
    `author: ${owned.authorLine}`, `source: ${owned.sourceLine}`,
    `sensitivity: ${proposal.sensitivity ?? "internal"}`, `refs: [${proposal.refs.map(ref => inline({ type: ref.type, target: ref.target })).join(", ")}]`,
    "owner: user", "---", "",
  ];
  return lines.join("\n") + proposal.body.replace(/\s*$/, "") + "\n";
}

/** The previous version's fields an edit keeps; null when the file is not a readable note v2. */
interface PreviousNote {
  id: string;
  version: number;
  createdAt: string;
  authorLine: string;
  sourceLine: string;
  name: string;
  description: string;
  status: string;
  /** Owner-held values an edit from a window does not change on its own. */
  horizon: string;
  validFrom: string | null;
  sensitivity: string | null;
  derived: boolean;
  /** True when the header has keys the renderer would not write back (they would be lost). */
  hasUnknownKeys: boolean;
}

export function rawHeaderLine(header: string, key: string): string | null {
  const matches = [...header.matchAll(new RegExp(`^${key}:[ \\t]*(.*)$`, "gm"))];
  return matches.length === 1 ? matches[0][1].trim() : null;
}

export function readPreviousNote(markdown: string): PreviousNote | null {
  const parts = splitHeader(markdown);
  if (!parts) return null;
  const values = headerValues(parts.header);
  if (!values || values.schema_version !== 2 || !isMemoryNoteId(values.id)) return null;
  const version = values.version;
  const stamp = storedStamp(parts.header, values);
  const horizon = storedHorizon(values.horizon);
  const status = storedStatus(values.status);
  const sourceLine = rawHeaderLine(parts.header, "source");
  if (!Number.isSafeInteger(version) || (version as number) < 1 || !stamp ||
      !sourceLine || horizon === null || status === null || typeof values.name !== "string" || typeof values.description !== "string") return null;
  const { createdAt, authorLine } = stamp;
  let source: MemorySource;
  try {
    source = parseMemorySource(sourceLine);
  } catch (error) {
    if (error instanceof InvalidMemorySource) return null;
    throw error;
  }
  return {
    id: values.id, version: version as number, createdAt, authorLine, sourceLine, horizon,
    name: values.name, description: values.description, status,
    validFrom: typeof values.valid_from === "string" && DATE.test(values.valid_from) ? values.valid_from : null,
    sensitivity: typeof values.sensitivity === "string" && SENSITIVITIES.has(values.sensitivity) ? values.sensitivity : null,
    derived: source.kind === "derived",
    hasUnknownKeys: Object.keys(values).some(key => !PROPOSED_KEYS.has(key) && !PLATFORM_KEYS.has(key)),
  };
}

export interface MemoryNoteWrite {
  proposal: MemoryNoteProposal;
  /** null: create, the file must be absent. A blob sha: edit of exactly that version. */
  expectedVersion: string | null;
  /** Channel and operation address of the source line, from the verified entry. */
  channel: string;
  operation: string;
  /** Agent name in the author field of a new note. */
  authorAgent: string;
}

/** Provenance warnings for the source a NEW note will carry (warning mode: they never block). */
export function newMemoryNoteProvenanceCodes(write: MemoryNoteWrite): string[] {
  return checkMemorySource(intakeMemorySource(write.proposal, write.channel, write.operation));
}

/** What the person should know about the proposed provenance before confirming; field names only. */
export interface MemoryNoteProvenanceNotice {
  /** New derived notes only: "declared" = named by the window, not checked by the platform. */
  evidence_ref?: "declared" | "missing";
  /** Source fields the window proposed and the platform does not store. */
  provenance_ignored: string[];
}

export function memoryNoteProvenanceNotice(write: Pick<MemoryNoteWrite, "proposal" | "expectedVersion">): MemoryNoteProvenanceNotice {
  const { kind, evidenceRef, proposedSourceFields } = write.proposal;
  // An edit keeps the previous version's source line, so nothing the window proposed is stored.
  if (write.expectedVersion !== null) return { provenance_ignored: proposedSourceFields };
  const stored = new Set(kind === "derived" ? ["kind", "observation", "ref"] : ["kind", "observation"]);
  return {
    ...(kind === "derived" ? { evidence_ref: evidenceRef === null ? "missing" : "declared" } : {}),
    provenance_ignored: proposedSourceFields.filter(field => !stored.has(field)),
  };
}

const CONFLICT_EXISTS = "Заметка с этим именем и id уже есть в репозитории — не перезаписываю. Для правки передайте expected_version.";
const CONFLICT_VERSION = "Заметка изменилась после того, как её показали человеку — правка не отправлена, версия владельца сохранена.";
const CONFLICT_MISSING = "Правка: заметки по этому пути нет — нечего править.";
const CONFLICT_OWNER_FIELDS = "Правка: в шапке заметки есть поля владельца, которые испытательный путь не сохраняет — не трогаю её.";
const CONFLICT_NEW_CONCLUSION = "Правка: вывод нельзя записать поверх заметки, которая выводом не была, — оформите его новой заметкой.";
const CONFLICT_HOT_SHOWN = "Правка: название, описание и состояние горячей заметки попадают в сводку при старте — их меняет сам владелец. Правка из окна должна повторять их дословно; если у заметки нет состояния или описание в несколько строк, сначала поправьте её в файле.";
const CONFLICT_LAST_VERSION = "Правка: у заметки наибольший допустимый номер версии — следующую записать нельзя, не трогаю её.";
const CONFLICT_UNREADABLE = "Правка: текущая версия заметки не читается как заметка v2 с происхождением — не трогаю её.";

/**
 * Whether an edit would change what a hot note shows at startup. A derived note stays behind the
 * review after any edit; every other hot note goes straight to the startup section, and the kind the
 * window proposes (or omits) is only its own word, so the stored note decides.
 */
function changesHotShown(proposal: MemoryNoteProposal, previous: PreviousNote): boolean {
  return previous.horizon === "hot" && !previous.derived &&
    (proposal.name !== previous.name || proposal.description !== previous.description || proposal.status !== previous.status);
}

/**
 * The entry format of a memory note: the whole file is the entry. The note is identified in the
 * file by its id and an updated_at equal to the operation's start, so a lost answer is resolved by
 * reading the file and, failing that, by the tagged commit.
 */
export function memoryNoteFormat(write: MemoryNoteWrite, startedAt: Date, commitTag: string): NoteEntryFormat {
  const stamp = startedAt.toISOString();
  const today = stamp.slice(0, 10);
  const build = (current: string | null): string => {
    if (write.expectedVersion === null || current === null) {
      return renderNote(write.proposal, {
        version: 1, createdAt: stamp, updatedAt: stamp,
        authorLine: inline({ agent: write.authorAgent, host: "platform" }),
        sourceLine: inline(intakeMemorySource(write.proposal, write.channel, write.operation)),
      }, today);
    }
    const previous = readPreviousNote(current);
    if (!previous) throw new Error("memory note edit without a readable previous version");
    if (previous.version >= Number.MAX_SAFE_INTEGER) throw new Error("memory note edit past the largest safe version");
    // A window never sets "hot", but it does not take it away either; omitted fields stay as the owner left them.
    const proposal: MemoryNoteProposal = {
      ...write.proposal,
      horizon: previous.horizon === "hot" ? "hot" : write.proposal.horizon,
      validFrom: write.proposal.validFrom ?? previous.validFrom,
      sensitivity: write.proposal.sensitivity ?? previous.sensitivity,
    };
    return renderNote(proposal, {
      version: previous.version + 1, createdAt: previous.createdAt, updatedAt: stamp,
      authorLine: previous.authorLine, sourceLine: previous.sourceLine,
    }, today);
  };
  // This operation's note: our id and start time, and our name, description and body. Anything
  // else in the file (another version, even one started in the same millisecond) is not ours.
  const isOurs = (lines: string[]): boolean => {
    const parts = splitHeader(lines.join("\n"));
    const header = parts ? headerValues(parts.header) : null;
    return parts !== null && header !== null && header.id === write.proposal.id && header.updated_at === stamp &&
      header.name === write.proposal.name && header.description === write.proposal.description &&
      parts.body.trimEnd() === write.proposal.body.trimEnd();
  };
  const refused = (message: string): NoteCreateCheck => ({ kind: "refused", failure: "конфликт версии заметки памяти", message });
  return {
    locate: lines => (isOurs(lines) ? { kind: "found", entry: lines } : { kind: "none" }),
    isSameEntry: isOurs,
    insert: current => {
      const content = build(current);
      return { content, entry: content.split("\n") };
    },
    commitMessage: `${MEMORY_NOTE_COMMIT_PREFIX} ${commitTag}`,
    mayCreate: async () => (write.expectedVersion === null ? { kind: "ok" } : refused(CONFLICT_MISSING)),
    mayReplace: async current => {
      if (write.expectedVersion === null) return refused(CONFLICT_EXISTS);
      if (current.sha !== write.expectedVersion) return refused(CONFLICT_VERSION);
      const previous = readPreviousNote(current.content);
      if (!previous || previous.id !== write.proposal.id) return refused(CONFLICT_UNREADABLE);
      if (previous.hasUnknownKeys) return refused(CONFLICT_OWNER_FIELDS);
      // The next version would be past the safe integers, and no reader would read it back.
      if (previous.version >= Number.MAX_SAFE_INTEGER) return refused(CONFLICT_LAST_VERSION);
      if (write.proposal.kind === "derived" && !previous.derived) return refused(CONFLICT_NEW_CONCLUSION);
      if (changesHotShown(write.proposal, previous)) return refused(CONFLICT_HOT_SHOWN);
      return { kind: "ok" };
    },
  };
}
