import type { Pool } from "@neondatabase/serverless";
import { withUserContext } from "../rls.js";
import type { MemoryOperation, MemoryQueueStore } from "./memory-queue.js";

const ROLE = "knowledge_memory_queue";

type Receipt = { accepted_at: string | Date };
type Admission =
  | ({ outcome: "accepted" | "replayed" } & Receipt)
  | { outcome: "conflict"; accepted_at: null };

function toOperation(operationId: string, row: Receipt): MemoryOperation {
  return { operationId, status: "accepted", acceptedAt: new Date(row.accepted_at).toISOString() };
}

/** The account comes from trusted request context. The caller owns the request-scoped pool. */
export function createPgMemoryQueueStore(connectionString: string, accountId: string, pool: Pool): MemoryQueueStore {
  if (!accountId) throw new Error("The memory queue requires an account");

  const run = <T>(fn: Parameters<typeof withUserContext<T>>[2]) =>
    withUserContext(connectionString, accountId, async sql => {
      await sql`SET LOCAL ROLE ${sql(ROLE)}`;
      return fn(sql);
    }, pool);

  return {
    async admit({ operationId, fingerprint, provenanceCodes, target, noteId, expectedVersion, markdown }) {
      return run(async sql => {
        const [row] = await sql<Admission>`
          SELECT outcome, accepted_at FROM knowledge.admit_memory_write(
            ${operationId}, ${fingerprint}, ${provenanceCodes}::text[], ${target.source},
            ${target.branch}, ${noteId}, ${expectedVersion}, ${markdown}
          )`;
        if (!row) throw new Error("Memory admission returned no receipt");
        if (row.outcome === "conflict") return { kind: "conflict" };
        return { kind: row.outcome, operation: toOperation(operationId, row) };
      });
    },

    async getOperation(operationId) {
      return run(async sql => {
        const [row] = await sql<Receipt>`
          SELECT accepted_at FROM knowledge.memory_queue
          WHERE user_id = ${accountId} AND operation_id = ${operationId}`;
        return row ? toOperation(operationId, row) : null;
      });
    },
  };
}
