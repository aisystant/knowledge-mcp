// Work product mailbox format for intake writes to inbox/WP-<N>/INBOX.md (WP-589 D18 stage 2).
//
// The mailbox is read and written by the governance script scripts/wp-inbox.sh (DS-my-strategy /
// IWE root): header «## И-<N> · <YYYY-MM-DD> · из <from> · новое», then «Указатель:», «Выжимка:»
// and «Доставка:» lines, appended at the end of the file. An entry written here must be one that
// script parses (check-text, list, mark), so:
// - the text is folded into one «Выжимка:» line, exactly as the script's one_line() folds its
//   arguments: no newline inside the text can start a forged entry header;
// - the number is the largest existing И plus one, taken from the file content read right before
//   the write; the write is conditional on that content's sha, so two concurrent writers never
//   keep the same number (the loser re-reads and renumbers);
// - «Доставка:» carries a delivery id derived from the operation (never the caller's raw operation
//   id, which may carry a chat id); unknown-outcome reconciliation and undo find the entry by it.
//
// Pure functions only — no I/O, no clock, no logging (the text is personal data).

import { DEFAULT_NOTE_TIME_ZONE, noteBlockHash, noteCommitTag, noteUndoCommitTag, type RemoveNoteResult } from "./notes-format.js";
import { WP_INBOX_PATH, wpFolderNames } from "./wp-path.js";
import type { NoteEntryFormat, NoteEntryLocation, NoteEntryRemover } from "./notes.js";

export type WpInboxRoute = "window" | "bot" | "voice" | "siri";

const ENTRY_HEADER = /^## И-([0-9]+) · /;
// The script's status field is the last one; mark rewrites «новое» to «учтено».
const ENTRY_STATUS = / · (новое|учтено)$/;
const PROCESSED_LINE = /^Учтено:/;
const FROM: Readonly<Record<WpInboxRoute, string>> = { window: "окна", bot: "бота", voice: "голоса", siri: "Siri" };
/** An unknown route claims no specific window. */
const FROM_UNKNOWN = "окна";
export const WP_INBOX_POINTER = "полный текст — в выжимке (запись из окна через платформу)";

/** The work product number of a mailbox path, or null for any other path. */
export function wpInboxNumber(path: string): number | null {
  const match = WP_INBOX_PATH.exec(path);
  return match ? Number(match[1]) : null;
}

/** Delivery id of one operation: fits the script's rule [A-Za-z0-9._:-]{1,80}. */
export function wpInboxDeliveryId(markerId: string): string {
  return `iwe-intake:${markerId}`;
}

/**
 * wp-inbox.sh one_line(): CR, LF and TAB become spaces, runs of spaces collapse, edges trimmed, no
 * leading «## ». Rarer line breaks (VT, FF, NEL, U+2028, U+2029) are folded too, so no reader that
 * splits on them sees a second line.
 */
export function foldWpInboxText(text: string): string {
  return text.replace(/[\r\n\t\v\f\u0085\u2028\u2029]/g, " ").replace(/ {2,}/g, " ").replace(/^ +| +$/g, "").replace(/^## /, "# ");
}

/** YYYY-MM-DD of the moment in the given IANA zone. */
export function wpInboxDate(at: Date, timeZone: string = DEFAULT_NOTE_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export interface WpInboxEntryInput {
  markerId: string;
  text: string;
  route: WpInboxRoute | null;
  startedAt: Date;
  timeZone: string;
}

/** The entry lines as appended (no leading or trailing blank line). */
export function wpInboxEntryLines(number: number, input: WpInboxEntryInput): string[] {
  return [
    `## И-${number} · ${wpInboxDate(input.startedAt, input.timeZone)} · из ${input.route ? FROM[input.route] : FROM_UNKNOWN}, платформа · новое`,
    `Указатель: ${WP_INBOX_POINTER}`,
    `Выжимка: ${foldWpInboxText(input.text)}`,
    `Доставка: ${wpInboxDeliveryId(input.markerId)}`,
  ];
}

const stripCr = (line: string) => line.replace(/\r$/, "");

/** Largest existing entry number plus one (1 for a mailbox without entries). */
export function nextWpInboxNumber(lines: string[]): number {
  let max = 0;
  for (const line of lines) {
    const match = ENTRY_HEADER.exec(stripCr(line));
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

/** The work product card next to a mailbox, spelled as its folder (wp-inbox.sh add requires it). */
export function wpCardPath(mailboxPath: string): string {
  const match = WP_INBOX_PATH.exec(mailboxPath);
  if (!match) throw new Error("Not a work product inbox path");
  return `inbox/WP-${match[1]}/WP-${match[1]}.md`;
}

/** The mailbox of the same work product under the other spelling of its number (WP-34 for WP-034), or null. */
export function otherWpInboxPath(mailboxPath: string): string | null {
  const match = WP_INBOX_PATH.exec(mailboxPath);
  if (!match) throw new Error("Not a work product inbox path");
  const other = wpFolderNames(Number(match[1])).find(name => name !== `WP-${match[1]}`);
  return other ? `inbox/${other}/INBOX.md` : null;
}

/** The header a new mailbox starts with: the same text wp-inbox.sh add writes. */
export function newWpInboxFileHeader(wpNumber: number): string {
  return `# Входящие РП-${wpNumber}\n\n> Только дописывание. Статус записи меняет скрипт wp-inbox.sh (mark), не правка текста.\n`;
}

/** Appends the entry the way wp-inbox.sh does: a blank line, the entry, a final newline; CRLF files stay CRLF. */
export function appendWpInboxEntry(content: string, entry: string[]): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const base = content === "" || content.endsWith("\n") ? content : content + eol;
  return `${base}${eol}${entry.join(eol)}${eol}`;
}

interface EntryBounds { start: number; end: number }

/**
 * The entry carrying this operation's delivery line: from its header to the next header (trailing
 * blank lines excluded). A delivery line that is missing, repeated, edited or above every header
 * is never guessed.
 */
function findEntry(lines: string[], markerId: string): EntryBounds | "none" | "damaged" {
  const id = wpInboxDeliveryId(markerId);
  const want = `Доставка: ${id}`;
  const clean = lines.map(stripCr);
  const exact = clean.flatMap((line, i) => (line === want ? [i] : []));
  // Only delivery lines count: the id quoted inside another entry's text must not block this one.
  const traces = clean.filter(line => line.startsWith("Доставка: ") && line.includes(id)).length;
  if (exact.length === 0) return traces > 0 ? "damaged" : "none";
  if (exact.length > 1 || traces > 1) return "damaged";
  let start = -1;
  for (let i = exact[0] - 1; i >= 0; i--) {
    if (ENTRY_HEADER.test(clean[i])) { start = i; break; }
  }
  if (start < 0) return "damaged";
  let end = clean.length;
  for (let i = exact[0] + 1; i < clean.length; i++) {
    if (ENTRY_HEADER.test(clean[i])) { end = i; break; }
  }
  while (end > exact[0] + 1 && clean[end - 1] === "") end--;
  return { start, end };
}

export function locateWpInboxEntry(lines: string[], markerId: string): NoteEntryLocation {
  const bounds = findEntry(lines, markerId);
  if (bounds === "none" || bounds === "damaged") return { kind: bounds };
  return { kind: "found", entry: lines.slice(bounds.start, bounds.end).map(stripCr) };
}

/**
 * The same write: equal lines under its own number, apart from what processing the entry with
 * wp-inbox.sh mark changes (status «учтено» and the «Учтено:» line). A processed entry still
 * proves the write landed; undo refuses it anyway, because its hash no longer matches.
 */
export function isSameWpInboxEntry(entry: string[], input: WpInboxEntryInput): boolean {
  const number = ENTRY_HEADER.exec(entry[0] ?? "");
  if (!number) return false;
  const withoutProcessing = (lines: string[]) =>
    lines.filter(line => !PROCESSED_LINE.test(line)).map((line, i) => (i === 0 ? line.replace(ENTRY_STATUS, "") : line));
  const expected = withoutProcessing(wpInboxEntryLines(Number(number[1]), input));
  const stored = withoutProcessing(entry);
  return stored.length === expected.length && stored.every((line, i) => line === expected[i]);
}

/** True once wp-inbox.sh mark processed the entry (status «учтено» or an «Учтено:» line). */
function isProcessed(entry: string[]): boolean {
  return / · учтено$/.test(entry[0] ?? "") || entry.some(line => PROCESSED_LINE.test(line));
}

/**
 * Removes the unchanged entry and the blank line before it. An entry the owner already processed
 * is never removed (its content went into the card), even when the stored hash is of that form.
 */
export async function removeWpInboxEntry(content: string, markerId: string, expectedHash: string): Promise<RemoveNoteResult> {
  const lines = content.split("\n");
  const bounds = findEntry(lines, markerId);
  if (bounds === "none" || bounds === "damaged") return { kind: "not_found" };
  const entry = lines.slice(bounds.start, bounds.end).map(stripCr);
  if (isProcessed(entry) || await noteBlockHash(entry) !== expectedHash) return { kind: "edited" };
  const start = bounds.start > 0 && stripCr(lines[bounds.start - 1]) === "" ? bounds.start - 1 : bounds.start;
  lines.splice(start, bounds.end - start);
  return { kind: "removed", content: lines.join("\n") };
}

export const WP_INBOX_REMOVER: NoteEntryRemover = {
  remove: removeWpInboxEntry,
  undoMessage: markerId => `undo: work product inbox entry removed ${noteUndoCommitTag(markerId)}`,
};

/** The mailbox entry format for one operation; the number is taken from the file at every attempt. */
export function wpInboxFormat(
  path: string, input: WpInboxEntryInput, mayCreate?: NoteEntryFormat["mayCreate"],
): NoteEntryFormat {
  const wpNumber = wpInboxNumber(path);
  if (wpNumber === null) throw new Error("Not a work product inbox path");
  return {
    mayCreate,
    locate: lines => locateWpInboxEntry(lines, input.markerId),
    isSameEntry: entry => isSameWpInboxEntry(entry, input),
    insert(current) {
      const base = current ?? newWpInboxFileHeader(wpNumber);
      const entry = wpInboxEntryLines(nextWpInboxNumber(base.split("\n")), input);
      return { content: appendWpInboxEntry(base, entry), entry };
    },
    // The same tag as quick notes: a removed entry is still proven written by its commit.
    commitMessage: `inbox: work product inbox entry saved ${noteCommitTag(input.markerId)}`,
  };
}
