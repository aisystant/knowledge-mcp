// Reading the memory note test store directly (WP-589 F29, I-50): the review of one note's
// provenance and the startup section an external window would get. A temporary test-stand path:
// the notes of the test store are not in the search index, so an empty search proves nothing.
//
// Invariants:
// - Nothing returned names a file, a path, a source address or a body: the review gives versions
//   and codes, the startup section only the name and description that passed the identifier check.
// - A derived note is in the output only when the owner accepted this exact file version (its sha,
//   memory-note-accept.ts); otherwise it is counted as under review, which tells "excluded" from
//   "not found".
// - A note written before the provenance rule keeps the old order (format v2): it is output as a
//   plain note. A note written under the rule with an unreadable kind is treated as under review.

import { headerValues, isMemoryNoteId, noteIdOfFileName, rawHeaderLine, splitHeader, storedHorizon, storedStamp, storedStatus, stringField } from "./memory-note-intake.js";
import { checkMemorySource, InvalidMemorySource, isLegacyMemorySource, parseMemorySource, type MemorySource } from "./memory-provenance.js";
import { buildExternalMemorySection, unpublishableReasons, type MemoryWindowNote, type UnpublishableReason } from "./memory-window.js";

/** The limit of the whole startup core (DP.ARCH.015 §3.3); the real core also fits the persona card and its frame in it. */
export const STARTUP_SECTION_MAX_CHARS = 7000;

interface StoredNote {
  id: string;
  version: number;
  name: string;
  description: string;
  horizon: string;
  status: string;
  source: MemorySource;
}

/** A stored note v2 with a readable source line, or null. */
function readStoredNote(markdown: string): StoredNote | null {
  const parts = splitHeader(markdown);
  const values = parts ? headerValues(parts.header) : null;
  if (!parts || !values || values.schema_version !== 2) return null;
  const { id, version, name, description } = values;
  const horizon = storedHorizon(values.horizon);
  // As the computer's loader: a note without an explicit status is not an active one.
  const status = storedStatus(values.status);
  const sourceLine = rawHeaderLine(parts.header, "source");
  if (!isMemoryNoteId(id) || !Number.isSafeInteger(version) || (version as number) < 1 || typeof name !== "string" || typeof description !== "string" ||
      horizon === null || status === null || !sourceLine || !storedStamp(parts.header, values)) return null;
  try {
    return { id, version: version as number, name, description, horizon, status, source: parseMemorySource(sourceLine) };
  } catch (error) {
    if (error instanceof InvalidMemorySource) return null;
    throw error;
  }
}

export interface MemoryNoteReview {
  /** The note's own version number; the file sha is added by the caller that read the file. */
  version: number;
  /** Written before the provenance rule: such a version is read without warnings. */
  legacy: boolean;
  kind: "note" | "derived" | "unknown";
  /** Kept out of the startup section: a conclusion whose exact version is not accepted, or an unreadable kind. */
  under_review: boolean;
  /** Derived notes only: "present" says an address is stored, not that it was checked; "missing" also when an older write put its own operation in place of the evidence. */
  stored_evidence?: "present" | "missing";
  /** Full diagnosis of the stored source, also for a legacy note. */
  provenance_codes: string[];
}

function storedEvidence({ ref, operation }: MemorySource): "present" | "missing" {
  const isOwnOperation = operation === undefined && typeof ref === "string" && ref.startsWith("intake-operation:");
  return ref && !isOwnOperation ? "present" : "missing";
}

/** Provenance diagnosis of the stored version; null when the file is not this note in a readable v2 form. */
export function reviewStoredNote(markdown: string, noteId: string, accepted = false): MemoryNoteReview | null {
  const note = readStoredNote(markdown);
  if (!note || note.id !== noteId) return null;
  const { source } = note;
  const kind = source.kind === "note" || source.kind === "derived" ? source.kind : "unknown";
  return {
    version: note.version, legacy: isLegacyMemorySource(source), kind, under_review: !isPlainNote(source) && !(kind === "derived" && accepted),
    ...(kind === "derived" ? { stored_evidence: storedEvidence(source) } : {}), provenance_codes: checkMemorySource(source),
  };
}

/** Warnings a write path reports for a stored note: none for a legacy one (as provenance.review); null when unreadable. */
export function storedProvenanceWarnings(markdown: string): string[] | null {
  const note = readStoredNote(markdown);
  if (!note) return null;
  return isLegacyMemorySource(note.source) ? [] : checkMemorySource(note.source);
}

function isPlainNote(source: MemorySource): boolean {
  return isLegacyMemorySource(source) || source.kind === "note";
}

export interface StartupPreview {
  notes: { name: string; description: string }[];
  /** Hot active notes that did not fit the budget. */
  omitted: number;
  /** Hot active notes dropped because their name or description carries an internal identifier. */
  identifiers_found: number;
  /** Notes whose version needs acceptance, of any horizon: none of them can be in the output. */
  under_review: number;
  /** Not a note v2 with a readable source and the id of its file name, or one fit for output whose name or description is not one line. */
  unreadable: number;
  /** Active conclusions whose exact version is accepted, of any horizon; those with an internal identifier or beyond the budget are only counted. */
  accepted_conclusions: { notes: { name: string; description: string }[]; omitted: number; identifiers_found: number };
}

export interface StoredFile {
  content: string;
  sha: string;
}

function hasIdentifiers({ name, description }: MemoryWindowNote): boolean {
  return unpublishableReasons(name, description).length > 0;
}

/** Why an accepted version of this stored note would still stay out of the output; empty when no internal identifier is found (no promise of output). */
export function storedNoteUnpublishableReasons(markdown: string): UnpublishableReason[] {
  const note = readStoredNote(markdown);
  return note ? unpublishableReasons(note.name, note.description) : [];
}

/** A file of the notes directory. */
export interface NoteFile extends StoredFile {
  name: string;
}

/** The note of a file whose name carries the same id; otherwise review, which looks by the name, would not find what is shown here. */
function readNamedNote({ name, content }: NoteFile): StoredNote | null {
  const note = readStoredNote(content);
  return note && noteIdOfFileName(name) === note.id ? note : null;
}

/** The startup section over the given files, which the caller passes in file name order. */
export function previewStartupSection(files: readonly NoteFile[], acceptedShas: ReadonlySet<string>): StartupPreview {
  const usable: MemoryWindowNote[] = [];
  let underReview = 0;
  let unreadable = 0;
  for (const file of files) {
    const note = readNamedNote(file);
    const accepted = note?.source.kind === "derived" && acceptedShas.has(file.sha);
    if (!note) unreadable += 1;
    else if (!isPlainNote(note.source) && !accepted) underReview += 1;
    else if (!stringField(note.name) || !stringField(note.description)) unreadable += 1;
    else {
      usable.push({
        name: note.name, description: note.description, horizon: note.horizon, status: note.status,
        ...(accepted ? { kind: "derived", versionAccepted: true } : { kind: "note" }),
      });
    }
  }
  const active = usable.filter(note => note.status === "active");
  const conclusions = active.filter(note => note.versionAccepted);
  return {
    ...buildExternalMemorySection(usable, STARTUP_SECTION_MAX_CHARS),
    identifiers_found: active.filter(note => note.horizon === "hot" && hasIdentifiers(note)).length,
    under_review: underReview, unreadable,
    accepted_conclusions: {
      // The same filter and budget as the startup section; this list is for every horizon, so all count as hot.
      ...buildExternalMemorySection(conclusions.map(note => ({ ...note, horizon: "hot" })), STARTUP_SECTION_MAX_CHARS),
      identifiers_found: conclusions.filter(hasIdentifiers).length,
    },
  };
}
