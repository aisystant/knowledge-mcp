import type { createMemoryQueue } from "./layers/memory-queue.js";
import { buildExternalMemorySection, type MemoryWindowNote } from "./layers/memory-window.js";

export interface MemoryToolAccess {
  /** Already bound to the verified user and program by the caller of this adapter. */
  queue: ReturnType<typeof createMemoryQueue>;
  /** Trusted selection, ordered by filename and scoped to the same user's memory. */
  listWindowNotes(): Promise<readonly MemoryWindowNote[]>;
  /** Remaining budget allocated by the context assembler after reserving its other fields. */
  windowBudget: number;
}

/** Entry points for the memory-module test environment. They do not authenticate transport by themselves. */
export async function handleMemoryToolCall(
  tool: "memory_write" | "memory_read_operation" | "memory_external",
  args: Record<string, unknown>,
  access: MemoryToolAccess | null,
) {
  if (!access) return { kind: "denied" as const };
  switch (tool) {
    case "memory_write": {
      const { operation_id, note_id, expected_version, markdown } = args;
      if (typeof operation_id !== "string" || typeof note_id !== "string" ||
          (expected_version !== null && typeof expected_version !== "string") || typeof markdown !== "string") {
        return { kind: "invalid" as const };
      }
      return access.queue.admit({ operationId: operation_id, noteId: note_id, expectedVersion: expected_version, markdown });
    }
    case "memory_read_operation": {
      if (typeof args.operation_id !== "string") return { kind: "invalid" as const };
      const operation = await access.queue.readOperation(args.operation_id);
      return operation ? { kind: "ok" as const, operation } : { kind: "not_found" as const };
    }
    case "memory_external": {
      const notes = await access.listWindowNotes();
      return { kind: "ok" as const, ...buildExternalMemorySection(notes, access.windowBudget) };
    }
  }
}
