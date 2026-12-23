// The external response and its omissions never contain filenames, source identifiers, or note bodies.
const WORD = "[\\p{L}\\p{N}_]";
const BOUNDARY = "(?<!" + WORD + ")";
const END = "(?!" + WORD + ")";
const HOST_PART = "[\\p{L}\\p{N}_.-]+";
const INTERNAL = {
  uuid: new RegExp(BOUNDARY + "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}" + END, "iu"),
  session_slug: new RegExp(BOUNDARY + "\\d{4}-\\d{2}-\\d{2}-\\d{2,}-[a-z0-9]", "u"),
  memory_id: new RegExp(BOUNDARY + "mem_[0-9A-Z]{26}" + END, "u"),
  host_file: new RegExp(BOUNDARY + HOST_PART + ":(?:" + HOST_PART + "/)*" + HOST_PART + "\\.md" + END, "u"),
  internal_path: new RegExp("(?:~/|/home/|/Users/|/root/|\\.iwe-runtime/|" + BOUNDARY + "notes/[^\\s)]+\\.md)", "u"),
  wp_number: /(?<![\p{L}\p{N}_-])(?:WP|РП)[- ]?№?\s?\d+/iu,
};

export function findMemoryIdentifiers(value: string) {
  return Object.entries(INTERNAL).filter(([, pattern]) => pattern.test(value)).map(([kind]) => kind).sort();
}

export type UnpublishableReason =
  | "internal_identifier_in_title" | "internal_identifier_in_description" | "internal_identifier_across_title_and_description";

/**
 * Why the external output drops a note by its name and description; empty when it passes. The output
 * checks the two joined, so an identifier split between them is caught there and named here too.
 */
export function unpublishableReasons(name: string, description: string): UnpublishableReason[] {
  if (findMemoryIdentifiers(name + " " + description).length === 0) return [];
  const reasons: UnpublishableReason[] = [];
  if (findMemoryIdentifiers(name).length > 0) reasons.push("internal_identifier_in_title");
  if (findMemoryIdentifiers(description).length > 0) reasons.push("internal_identifier_in_description");
  return reasons.length > 0 ? reasons : ["internal_identifier_across_title_and_description"];
}

export interface MemoryWindowNote {
  name: string;
  description: string;
  horizon: string;
  status: string;
  kind?: "note" | "derived";
  /** Set only after the owner or designated reviewer accepted this exact version. */
  versionAccepted?: boolean;
}

export function buildExternalMemorySection(notesByFilename: readonly MemoryWindowNote[], maxChars: number) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new Error("Invalid memory output budget");

  const safe = notesByFilename
    .filter(note => note.horizon === "hot" && note.status === "active" &&
      (note.kind !== "derived" || note.versionAccepted === true))
    .filter(note => unpublishableReasons(note.name, note.description).length === 0)
    .map(({ name, description }) => ({ name, description }));

  let used = 0;
  let count = 0;
  for (const note of safe) {
    // Includes the separator between name and description and a line break.
    const size = note.name.length + 3 + note.description.length + 1;
    if (used + size > maxChars) break;
    used += size;
    count += 1;
  }
  return { notes: safe.slice(0, count), omitted: safe.length - count };
}
