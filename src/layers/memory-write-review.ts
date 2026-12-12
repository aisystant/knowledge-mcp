import { isMap, isScalar, parseDocument } from "yaml";
import type { MemoryQueueDependencies, MemoryTarget } from "./memory-queue.js";
import { checkMemorySource, InvalidMemorySource, isLegacyMemorySource, parseMemorySource, type MemorySource } from "./memory-provenance.js";

interface HeaderSource {
  headerStart: number;
  line?: { start: number; end: number; text: string; value: MemorySource };
}

function readHeaderSource(markdown: string): HeaderSource {
  const separators = /^---\r?$/gm;
  const opening = separators.exec(markdown);
  const closing = separators.exec(markdown);
  if (!opening || opening.index !== 0 || !closing) throw new InvalidMemorySource("Expected a complete note header");

  const headerStart = opening[0].length + 1;
  const rawHeader = markdown.slice(headerStart, closing.index);
  const header = parseDocument(rawHeader, { uniqueKeys: true });
  if (header.errors.length || header.warnings.length || !isMap(header.contents)) {
    throw new InvalidMemorySource("Invalid note header");
  }
  const member = header.contents.items.find(pair => isScalar(pair.key) && pair.key.value === "source");
  const matches = [...rawHeader.matchAll(/^source:[ \t]*(.*)$/gm)];
  if (!member && !matches.length) return { headerStart };
  if (!member || matches.length !== 1) throw new InvalidMemorySource("Expected a single inline source line");

  const [match] = matches;
  const start = headerStart + match.index;
  return { headerStart, line: { start, end: start + match[0].length, text: match[0], value: parseMemorySource(match[1]) } };
}

function replaceSource(markdown: string, header: HeaderSource, replacement: string | undefined): string {
  if (header.line) {
    if (replacement !== undefined) {
      return markdown.slice(0, header.line.start) + replacement + markdown.slice(header.line.end);
    }
    const nextLine = markdown.indexOf("\n", header.line.end);
    return markdown.slice(0, header.line.start) + markdown.slice(nextLine + 1);
  }
  if (replacement === undefined) return markdown;
  const newline = markdown.startsWith("---\r\n") ? "\r\n" : "\n";
  return markdown.slice(0, header.headerStart) + replacement + newline + markdown.slice(header.headerStart);
}

export interface MemoryWriteReviewDependencies {
  /** Checks the actual text that would enter the queue. */
  screen(markdown: string): Promise<"allowed" | "quarantine">;
  /** Verifies new provenance against context established by the trusted transport. */
  verifySource(source: Readonly<MemorySource>): Promise<boolean>;
  /** Reads the previous accepted version using the authorized, pinned repository. */
  readPrevious(target: Readonly<MemoryTarget>, noteId: string): Promise<{ version: string; markdown: string } | null>;
}

export function createMemoryWriteReviewer(deps: MemoryWriteReviewDependencies): MemoryQueueDependencies["review"] {
  return async (write, target) => {
    const previous = write.expectedVersion === null ? null : await deps.readPrevious(target, write.noteId);
    if (write.expectedVersion !== null && previous?.version !== write.expectedVersion) return { kind: "conflict" };

    let markdown: string;
    let source: MemorySource | undefined;
    try {
      const current = readHeaderSource(write.markdown);
      const original = previous ? readHeaderSource(previous.markdown) : current;
      if (!previous && !original.line) return { kind: "invalid" };
      source = original.line?.value;
      markdown = previous ? replaceSource(write.markdown, current, original.line?.text) : write.markdown;
    } catch (error) {
      if (error instanceof InvalidMemorySource) return { kind: "invalid" };
      throw error;
    }

    if (!previous && source && !await deps.verifySource(source)) return { kind: "invalid" };
    if (await deps.screen(markdown) === "quarantine") return { kind: "quarantine" };
    const provenanceCodes = source && (!previous || !isLegacyMemorySource(source)) ? checkMemorySource(source) : [];
    return { kind: "allowed", markdown, provenanceCodes };
  };
}
