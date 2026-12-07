// Quick-note block format (WP-262 F4 stage 2, DRR ARCHGATE-F4-stage2-notes-via-platform-2026-12-07).
//
// Byte-for-byte port of the Telegram bot's note writer (aisystant/aist_bot, branch pilot,
// clients/github_api.py: _extract_title, _format_note_lines, _find_insert_position,
// find_note_operation, note_block_hash, the 404 header and remove_note_block). Parity is
// deliberate: blocks written by the bot and by this service share the v2 markers, so an
// "Undo" button issued by either writer keeps finding its block after the switch.
//
// Pure functions only — no I/O, no clock, no logging (note text is personal data).

export const NOTE_MARKER_VERSION = "v2";

const MONTHS_RU = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

// Python's notion of whitespace (str.isspace / str.strip / str.split / re \s), not JavaScript's:
// JS trim() also strips U+FEFF and skips U+001C–001F and U+0085, which would shift the bot's
// title and insert position on such files.
const PY_WS_CLASS = "[\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const PY_WS_EDGES = new RegExp(`^${PY_WS_CLASS}+|${PY_WS_CLASS}+$`, "g");
const PY_WS_RUN = new RegExp(`${PY_WS_CLASS}+`);
const PY_SENTENCE_END = new RegExp(`[.!?](?:${PY_WS_CLASS}|$)`);

/** Python str.strip() with no argument. */
export function pyStrip(value: string): string {
  return value.replace(PY_WS_EDGES, "");
}

/** Default display zone: the bot writes Moscow time; callers may pass the person's IANA zone. */
export const DEFAULT_NOTE_TIME_ZONE = "Europe/Moscow";

export function noteMarker(markerId: string, edge: "start" | "end"): string {
  return `<!-- iwe-note:${NOTE_MARKER_VERSION}:${markerId}:${edge} -->`;
}

/** First sentence when it has at most `maxWords` words, otherwise the first five words + «…». */
export function extractNoteTitle(text: string, maxWords = 7): { title: string; body: string } {
  const clean = text.replace(/^[.!? ]+/, "");
  if (!clean) return { title: pyStrip(text) || "заметка", body: "" };

  const sentenceEnd = PY_SENTENCE_END.exec(clean);
  if (sentenceEnd) {
    const title = pyStrip(clean.slice(0, sentenceEnd.index + 1));
    if (splitWords(title).length <= maxWords) {
      return { title, body: pyStrip(clean.slice(sentenceEnd.index + sentenceEnd[0].length)) };
    }
  }

  const words = splitWords(clean);
  if (words.length <= 5) return { title: pyStrip(clean), body: "" };
  return { title: `${words.slice(0, 5).join(" ")}…`, body: pyStrip(clean) };
}

// Python str.split() with no argument: split on runs of whitespace, drop empties.
function splitWords(value: string): string[] {
  return value.split(PY_WS_RUN).filter(Boolean);
}

/** «7 дек, 14:05» in the given IANA zone; throws RangeError on an unknown zone. */
export function formatNoteDate(at: Date, timeZone: string = DEFAULT_NOTE_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";
  return `${Number(part("day"))} ${MONTHS_RU[Number(part("month")) - 1]}, ${part("hour")}:${part("minute")}`;
}

/** The note lines between the markers (bot: _format_note_lines). */
export function formatNoteLines(text: string, at: Date, sourceLabel?: string | null, timeZone?: string): string[] {
  const { title, body } = extractNoteTitle(text);
  let date = formatNoteDate(at, timeZone);
  if (sourceLabel) date = `${date} · ${sourceLabel}`;
  const lines = ["---", "", `**${title}**`, `<sub>${date}</sub>`];
  if (body) lines.push("", body);
  lines.push("");
  // The bot re-splits on "\n" so a multi-line body becomes separate lines.
  return lines.join("\n").split("\n");
}

/** Marker-wrapped block as written to the file; the final "" is the separating blank line. */
export function buildNoteBlock(markerId: string, noteLines: string[]): string[] {
  return [noteMarker(markerId, "start"), ...noteLines, noteMarker(markerId, "end"), ""];
}

const NOTE_TIME_PREFIX = /^<sub>\d{1,2} \S+, \d{2}:\d{2}/;

/** The same note written at another moment: every line matches apart from the time on its date line. */
export function isSameNoteApartFromTime(stored: string[], expected: string[]): boolean {
  if (stored.length !== expected.length) return false;
  const dateLine = expected.findIndex(line => NOTE_TIME_PREFIX.test(line));
  const withoutTime = (line: string, i: number) => (i === dateLine ? line.replace(NOTE_TIME_PREFIX, "<sub>") : line);
  return stored.every((line, i) => withoutTime(line, i) === withoutTime(expected[i], i));
}

/** Short fingerprint of the block from start marker to end marker inclusive (bot: note_block_hash). */
export async function noteBlockHash(blockWithoutTrailingBlank: string[]): Promise<string> {
  return (await sha256Hex(blockWithoutTrailingBlank.join("\n"))).slice(0, 12);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Marker id written into the file and the commit message. Derived, not the caller's raw
 * operation id: a Telegram-derived id carries a chat id, which must not land in a file or
 * a commit message. 32 hex = the bot's own v2 id shape.
 */
export async function noteMarkerId(userId: string, operationId: string): Promise<string> {
  return (await sha256Hex(`${userId}\n${operationId}`)).slice(0, 32);
}

/** Insert position (bot: _find_insert_position): after frontmatter, heading and blockquote. */
export function findNoteInsertPosition(lines: string[]): number {
  let start = 0;
  if (lines.length > 0 && pyStrip(lines[0]) === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (pyStrip(lines[i]) === "---") { start = i + 1; break; }
    }
  }

  let headerPos: number | null = null;
  for (let i = start; i < lines.length; i++) {
    if (lines[i].startsWith("# ")) { headerPos = i; break; }
  }
  if (headerPos === null) return lines.length;

  let i = headerPos + 1;
  let foundBlockquote = false;
  while (i < lines.length) {
    const stripped = pyStrip(lines[i]);
    if (stripped.startsWith(">")) { foundBlockquote = true; i++; continue; }
    if (!stripped) { i++; continue; }
    if (foundBlockquote) return i;
    break;
  }
  return Math.min(lines.length, i);
}

export type NoteOperationBounds = { start: number; end: number } | null;

/** Unique start/end markers; edited, partial or ambiguous identities are never guessed. */
export function findNoteOperation(lines: string[], markerId: string): NoteOperationBounds {
  const startMarker = noteMarker(markerId, "start");
  const endMarker = noteMarker(markerId, "end");
  const starts = lines.flatMap((line, i) => (line === startMarker ? [i] : []));
  const ends = lines.flatMap((line, i) => (line === endMarker ? [i] : []));
  if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0]) return null;
  return { start: starts[0], end: ends[0] + 1 };
}

export function hasAnyNoteMarker(lines: string[], markerId: string): boolean {
  return lines.includes(noteMarker(markerId, "start")) || lines.includes(noteMarker(markerId, "end"));
}

/** Existing file: block inserted at the bot's position. */
export function insertNoteBlock(content: string, block: string[]): string {
  const lines = content.split("\n");
  lines.splice(findNoteInsertPosition(lines), 0, ...block);
  return lines.join("\n");
}

/** Missing file: the bot's inbox header followed by the block. */
export function newNotesFileContent(block: string[], at: Date, timeZone: string = DEFAULT_NOTE_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";
  const header = ["---", "type: inbox", "status: active", `updated: ${part("year")}-${part("month")}-${part("day")}`,
    "---", "", "# Fleeting Notes", ""].join("\n") + "\n";
  return header + block.join("\n");
}

export type RemoveNoteResult =
  | { kind: "removed"; content: string }
  | { kind: "not_found" }
  | { kind: "edited" };

/** Remove an unchanged block and its trailing blank line (bot: remove_note_block). */
export async function removeNoteBlock(content: string, markerId: string, expectedHash: string): Promise<RemoveNoteResult> {
  const lines = content.split("\n");
  const bounds = findNoteOperation(lines, markerId);
  if (!bounds) return { kind: "not_found" };
  if (await noteBlockHash(lines.slice(bounds.start, bounds.end)) !== expectedHash) return { kind: "edited" };
  let end = bounds.end;
  if (end < lines.length && lines[end] === "") end++;
  lines.splice(bounds.start, end - bounds.start);
  return { kind: "removed", content: lines.join("\n") };
}

/** Commit-message tag used to prove a write landed even after its block was removed. */
export function noteCommitTag(markerId: string): string {
  return `[note-op:${markerId}]`;
}

/** Undo commits carry a different tag, so they never count as proof that a write landed. */
export function noteUndoCommitTag(markerId: string): string {
  return `[note-undo:${markerId}]`;
}
