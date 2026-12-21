/**
 * Read one identified section from whole-file rows of any platform source.
 *
 * A section is the text under a level-2 heading `## <ID> - <title>` (some headings use an em or
 * en dash instead of the hyphen) up to the next level-2 heading. The id is matched exactly after
 * normalization: `A.1` never returns `A.1.1` or `A.10`, because the heading must continue with
 * a space and a dash right after the id.
 *
 * Long patterns are returned in pages cut at paragraph boundaries. The cursor binds the next page
 * to the pattern id, the file and the file revision (the content hash the indexer stored), so a
 * re-indexed file between pages is reported as `revision_changed` instead of silently mixing two
 * versions.
 */

export const PATTERN_PAGE_CHARS = 40_000;
export const NEAREST_PATTERN_LIMIT = 5;
const CURSOR_VERSION = 1;
const MAX_PATTERN_ID_LENGTH = 64;

/** Separators that follow the id in a pattern heading: hyphen, em dash, en dash. */
export const PATTERN_HEADING_SEPARATORS = [" - ", " — ", " – "] as const;

const PATTERN_ID_SHAPE = /^[A-Za-z][A-Za-z0-9_-]*(?:[.:][A-Za-z0-9_-]+)*$/;

/** Trim, drop wrapping backticks and a trailing dash a caller may copy from a heading.
 * Returns null when the result is not an id shape (so it can never inject SQL LIKE or regex
 * syntax: only letters, digits, `.`, `:`, `_`, `-` pass). */
export function normalizePatternId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let id = raw.trim();
  if (id.startsWith("`") && id.endsWith("`") && id.length > 1) id = id.slice(1, -1).trim();
  id = id.replace(/\s+[-—–]\s*$/, "").trim();
  if (!id || id.length > MAX_PATTERN_ID_LENGTH || !PATTERN_ID_SHAPE.test(id)) return null;
  return id;
}

function escapeIdForRegex(id: string): string {
  return id.replace(/\./g, "\\.");
}

/** POSIX-ARE (PostgreSQL) and JS regex for the heading line of `id`; only `.` needs escaping
 * because normalizePatternId admits no other metacharacter. */
export function patternHeadingRegex(id: string): string {
  return `(?:^|\n)## ${escapeIdForRegex(id)} [-\u2014\u2013] `;
}

/** Captures the whole section of `id` in one pass: the heading line, every following line that
 * does not start a new `## ` heading, and the newline before that next heading. */
export function patternSectionRegex(id: string): string {
  return `(?:^|\n)(## ${escapeIdForRegex(id)} [-\u2014\u2013] [^\n]*(?:\n(?!## )[^\n]*)*\n?)`;
}

/** The next `## `-delimited chunk at the very start of a text (used after a section that ended
 * inside a code fence): the `## ` line, every following non-heading line, the trailing newline. */
export const NEXT_CHUNK_REGEX = "^(## [^\n]*(?:\n(?!## )[^\n]*)*\n?)";

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** True when `text` ends inside an unclosed fenced code block (CommonMark: the closer uses the
 * opener's character, at least as many of them, and nothing but spaces or tabs after). The SQL cut stops
 * at every `## ` line, so a heading-like line inside a fence (E.11.PFP shows one) ends the cut
 * early; the caller then appends the next chunk until the fence closes. */
export function endsInsideFence(text: string): boolean {
  let open: { char: string; length: number } | null = null;
  for (const line of text.split("\n")) {
    const match = line.match(FENCE_OPEN);
    if (!match) continue;
    const marker = match[1];
    // CommonMark: a backtick opener's info string may not contain a backtick (``a`` is inline code)
    if (!open && marker[0] === "`" && line.slice(line.indexOf(marker) + marker.length).includes("`")) continue;
    if (!open) {
      open = { char: marker[0], length: marker.length };
    } else if (marker[0] === open.char && marker.length >= open.length && /^[ \t]*$/.test(line.slice(line.indexOf(marker) + marker.length))) {
      open = null;
    }
  }
  return open !== null;
}

/** Title of a pattern section: the first line after the id and its separator. */
export function patternTitle(section: string, id: string): string {
  const firstLine = section.split("\n", 1)[0] ?? "";
  for (const sep of PATTERN_HEADING_SEPARATORS) {
    const prefix = `## ${id}${sep}`;
    if (firstLine.startsWith(prefix)) return firstLine.slice(prefix.length).trim();
  }
  return firstLine.replace(/^##\s+/, "").trim();
}

export interface PatternPage {
  content: string;
  offset: number;
  nextOffset: number | null;
}

/** One page of `text` starting at `offset`, at most `pageChars` long. The page ends after the
 * last blank line inside the window; a single paragraph longer than the window ends after its
 * last line break; a single line longer than the window is cut at the window edge, never inside
 * a UTF-16 surrogate pair. Every page advances, so paging always terminates. */
export function patternPage(text: string, offset: number, pageChars = PATTERN_PAGE_CHARS): PatternPage {
  if (offset < 0 || offset > text.length) throw new RangeError("offset outside the pattern text");
  let end = offset + pageChars;
  if (end >= text.length) return { content: text.slice(offset), offset, nextOffset: null };

  const paragraphBreak = text.lastIndexOf("\n\n", end - 2);
  if (paragraphBreak > offset) {
    end = paragraphBreak + 2;
  } else {
    const lineBreak = text.lastIndexOf("\n", end - 1);
    if (lineBreak > offset) {
      end = lineBreak + 1;
    } else {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff && end - 1 > offset) end -= 1;
    }
  }
  return { content: text.slice(offset, end), offset, nextOffset: end };
}

/** True when `offset` is where one of the canonical pages of `text` starts. Cursors are plain
 * base64url JSON, not signed: an edited cursor may jump to another canonical page (the text is
 * public, so that is allowed), but it can never start mid-paragraph or mid-surrogate. */
export function isPageBoundary(text: string, offset: number, pageChars = PATTERN_PAGE_CHARS): boolean {
  let at: number | null = 0;
  while (at !== null && at < offset) at = patternPage(text, at, pageChars).nextOffset;
  return at === offset;
}

export interface PatternCursor {
  patternId: string;
  filename: string;
  revision: string;
  offset: number;
  source?: string;
}

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function encodePatternCursor(cursor: PatternCursor): string {
  return toBase64Url(JSON.stringify({ v: CURSOR_VERSION, p: cursor.patternId, f: cursor.filename, r: cursor.revision, o: cursor.offset, ...(cursor.source ? { s: cursor.source } : {}) }));
}

/** Null for anything that is not a cursor this module issued (wrong version, shape or types). */
export function decodePatternCursor(raw: unknown): PatternCursor | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { v, p, f, r, o, s } = parsed as Record<string, unknown>;
  if (v !== CURSOR_VERSION || typeof p !== "string" || typeof f !== "string" || typeof r !== "string") return null;
  if (typeof o !== "number" || !Number.isSafeInteger(o) || o <= 0) return null;
  if (normalizePatternId(p) !== p || !f || !r || (s !== undefined && (typeof s !== "string" || !s))) return null;
  return { patternId: p, filename: f, revision: r, offset: o, ...(typeof s === "string" ? { source: s } : {}) };
}

/** Up to `limit` known ids closest to an unknown one: a case-insensitive match first, then ids
 * sharing the longest leading run of dot/colon segments (the parent pattern first among them),
 * then by plain common prefix length. */
export function nearestPatternIds(id: string, known: readonly string[], limit = NEAREST_PATTERN_LIMIT): string[] {
  const lower = id.toLowerCase();
  const segments = lower.split(/[.:]/);
  const score = (candidate: string): [number, number, number, number] => {
    const c = candidate.toLowerCase();
    if (c === lower) return [3, 0, 0, 0];
    const cs = c.split(/[.:]/);
    let shared = 0;
    while (shared < segments.length && shared < cs.length && segments[shared] === cs[shared]) shared++;
    let prefix = 0;
    while (prefix < lower.length && prefix < c.length && lower[prefix] === c[prefix]) prefix++;
    const isAncestor = shared === cs.length ? 1 : 0;
    return [shared > 0 ? 1 : 0, shared, isAncestor, prefix];
  };
  return [...new Set(known)]
    .map((candidate) => ({ candidate, s: score(candidate) }))
    .filter(({ s }) => s[0] > 0 || s[3] > 0)
    .sort((a, b) => b.s[0] - a.s[0] || b.s[1] - a.s[1] || b.s[2] - a.s[2] || b.s[3] - a.s[3] || a.candidate.length - b.candidate.length || a.candidate.localeCompare(b.candidate))
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}

/** Every pattern id declared by a level-2 heading in `content` (used for not_found hints). */
/** Heading of any pattern, id in group 1. Shared by the SQL id listing and this JS twin. */
export const PATTERN_ID_HEADING_REGEX = "(?:^|\n)## ([A-Za-z][A-Za-z0-9_.:-]*) [-\u2014\u2013] ";

export function patternIdsInContent(content: string): string[] {
  const ids: string[] = [];
  for (const match of content.matchAll(new RegExp(PATTERN_ID_HEADING_REGEX, "g"))) {
    const id = match[1];
    if (normalizePatternId(id) === id) ids.push(id);
  }
  return ids;
}
