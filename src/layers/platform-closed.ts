// A file of an open repository that its owner closed to the platform (DP.ARCH.015 §3.4, WP-589 F31).
//
// The repository is the access boundary; inside an open one the owner closes a single file with one
// field in its header: `platform: closed` (§3.4 leaves the field name to the implementer). The indexer
// never takes such a file into the index and drops what an earlier version left there. Only the header
// counts: a file without a header (logs, tables, code) cannot carry the field, and the same words in the
// body close nothing.

const DELIMITER = /^---[ \t]*$/;
const CLOSED_LINE = /^platform[ \t]*:[ \t]*(["']?)closed\1[ \t]*(?:#.*)?$/i;

/** True when the file opens with a header that holds `platform: closed`. */
export function isClosedToPlatform(content: string): boolean {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!DELIMITER.test(lines[0] ?? "")) return false;
  const end = lines.findIndex((line, index) => index > 0 && DELIMITER.test(line));
  // No closing delimiter: not a header, so it closes nothing.
  return end > 0 && lines.slice(1, end).some(line => CLOSED_LINE.test(line));
}

/**
 * The platform read a file whose owner closed it: the content is not given out (DP.ARCH.015 §3.4,
 * answer to WP-589 И-44 point 4). Distinct from "not found" on purpose: the file exists, and an
 * assistant told "not found" may try to create it again.
 */
export class ClosedToPlatformError extends Error {
  readonly code = "closed_to_platform";
  constructor(readonly path: string) {
    super(`File ${path} is closed to the platform by its owner (platform: closed in its header)`);
    this.name = "ClosedToPlatformError";
  }
}

/** Throws ClosedToPlatformError when the version just read is closed to the platform. */
export function assertOpenToPlatform(path: string, content: string): void {
  if (isClosedToPlatform(content)) throw new ClosedToPlatformError(path);
}
