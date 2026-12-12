import { sha256Hex } from "./notes-format.js";
import { validateOperationId } from "./notes.js";

const NOTE_ID = /^mem_[0-9A-Z]{26}$/;
const VERSION = /^[0-9a-f]{40}$/;
const PROVENANCE_CODE = /^PROV_[A-Z0-9_]{1,48}$/;
const MAX_NOTE_BYTES = 32 * 1024;

export interface MemoryWrite {
  operationId: string;
  noteId: string;
  /** Null creates a note. An edit carries the version observed by the caller. */
  expectedVersion: string | null;
  markdown: string;
}

export interface MemoryTarget {
  source: string;
  branch: string;
}

export type ReviewedMemoryWrite =
  | { kind: "quarantine" | "invalid" | "conflict" }
  | { kind: "allowed"; markdown: string; provenanceCodes: readonly string[] };

export interface MemorySubmission extends MemoryWrite {
  target: MemoryTarget;
  fingerprint: string;
  provenanceCodes: readonly string[];
}

export interface MemoryOperation {
  operationId: string;
  status: "accepted";
  acceptedAt: string;
}

export type MemoryAdmission =
  | { kind: "accepted" | "replayed"; operation: MemoryOperation }
  | { kind: "conflict" | "invalid" | "no_repository" | "quarantine" };

export interface StoredMemoryAdmission {
  fingerprint: string;
  operation: MemoryOperation;
}

export interface MemoryQueueStore {
  /** The checks and queue entry commit together. The store is bound to the authenticated account. */
  admit(submission: MemorySubmission): Promise<
    { kind: "accepted" | "replayed"; operation: MemoryOperation } | { kind: "conflict" }
  >;
  getAdmission(operationId: string): Promise<StoredMemoryAdmission | null>;
}

export interface MemoryQueueDependencies {
  store: MemoryQueueStore;
  /** Resolves the enabled repository and authorized branch for the authenticated account. */
  resolveTarget(): Promise<MemoryTarget | null>;
  /**
   * Checks sensitivity and provenance before persistence. For edits, the reviewer returns
   * the document with the previous provenance preserved. Failures must reject the promise.
   */
  review(write: Readonly<MemoryWrite>, target: Readonly<MemoryTarget>): Promise<ReviewedMemoryWrite>;
}

function validMarkdown(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_NOTE_BYTES &&
    value.trim().length > 0 && !value.includes("\0") &&
    new TextEncoder().encode(value).length <= MAX_NOTE_BYTES;
}

export function createMemoryQueue(deps: MemoryQueueDependencies) {
  return {
    async admit(write: MemoryWrite): Promise<MemoryAdmission> {
      if (!validateOperationId(write.operationId) || !NOTE_ID.test(write.noteId) ||
          (write.expectedVersion !== null && !VERSION.test(write.expectedVersion)) ||
          !validMarkdown(write.markdown)) {
        return { kind: "invalid" };
      }

      const target = await deps.resolveTarget();
      if (!target) return { kind: "no_repository" };

      // Hash the original inputs and pinned target. A replay whose reviewer observes changed
      // context must still identify the same operation. The first accepted result is authoritative.
      const fingerprint = await sha256Hex(JSON.stringify([
        target.source, target.branch, write.noteId, write.expectedVersion, write.markdown,
      ]));
      const findReplay = async () => {
        const accepted = await deps.store.getAdmission(write.operationId);
        if (!accepted) return null;
        if (accepted.fingerprint !== fingerprint) return { kind: "conflict" } as const;
        return { kind: "replayed", operation: accepted.operation } as const;
      };
      const replay = await findReplay();
      if (replay) return replay;

      let review: ReviewedMemoryWrite;
      try {
        review = await deps.review(write, target);
        if (review.kind === "allowed" &&
            (!validMarkdown(review.markdown) || !review.provenanceCodes.every(code => PROVENANCE_CODE.test(code)))) {
          throw new Error("Invalid output from memory write review");
        }
      } catch (error) {
        const concurrentReplay = await findReplay();
        if (concurrentReplay) return concurrentReplay;
        throw error;
      }
      // A concurrent request may have been accepted while this attempt was reviewing.
      if (review.kind !== "allowed") return await findReplay() ?? review;

      return deps.store.admit({
        ...write,
        target,
        fingerprint,
        markdown: review.markdown,
        provenanceCodes: [...new Set(review.provenanceCodes)].sort(),
      });
    },

    async readOperation(operationId: string): Promise<MemoryOperation | null> {
      if (!validateOperationId(operationId)) return null;
      return (await deps.store.getAdmission(operationId))?.operation ?? null;
    },
  };
}
