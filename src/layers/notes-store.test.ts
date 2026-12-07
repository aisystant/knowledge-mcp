// The notes store must never touch its tables as the connecting user: every transaction sets
// app.user_id and switches to the narrow notes role before the first data statement
// (WP-262 F4 stage 2, security condition 1b — the service may connect as the DB owner).
import type { Pool } from "@neondatabase/serverless";
import { describe, expect, it } from "vitest";
import { createPgNoteStore, NOTES_DB_ROLE } from "./notes-store.js";

function recordingPool(rows: Array<Record<string, unknown>> = []) {
  const transactions: string[][] = [];
  let current: string[] = [];
  const client = {
    query: async (text: string) => {
      if (text === "BEGIN") current = [];
      current.push(text);
      if (text === "COMMIT" || text === "ROLLBACK") transactions.push(current);
      return { rows };
    },
    release: () => {},
  };
  return { pool: { connect: async () => client } as unknown as Pool, transactions };
}

const ENV = { DATABASE_URL: "postgres://synthetic-not-connected" };

describe("notes store database context", () => {
  it("switches to the notes role after setting the account and before any data statement", async () => {
    const { pool, transactions } = recordingPool();
    const store = createPgNoteStore(ENV, "ory-user-1", pool);
    await store.getInbox();
    await store.getOperation("a".repeat(32));

    expect(transactions).toHaveLength(2);
    for (const statements of transactions) {
      const roleSwitch = statements.findIndex(s => s.startsWith("SET LOCAL ROLE"));
      const accountSet = statements.findIndex(s => s.includes("set_config('app.user_id'"));
      const firstData = statements.findIndex(s => /\bknowledge\.|"knowledge"\./.test(s));
      expect(statements[roleSwitch]).toBe(`SET LOCAL ROLE "${NOTES_DB_ROLE}"`);
      expect(accountSet).toBeGreaterThan(0);
      expect(roleSwitch).toBeGreaterThan(accountSet);
      expect(firstData).toBeGreaterThan(roleSwitch);
      expect(statements.at(-1)).toBe("COMMIT");
    }
  });

  it("a failed role switch rolls the transaction back without touching the tables", async () => {
    const statements: string[] = [];
    const client = {
      query: async (text: string) => {
        statements.push(text);
        if (text.startsWith("SET LOCAL ROLE")) throw new Error(`permission denied to set role "${NOTES_DB_ROLE}"`);
        return { rows: [] };
      },
      release: () => {},
    };
    const store = createPgNoteStore(ENV, "ory-user-1", { connect: async () => client } as unknown as Pool);
    await expect(store.getInbox()).rejects.toThrow("permission denied to set role");
    expect(statements.some(s => /\bknowledge\.|"knowledge"\./.test(s))).toBe(false);
    expect(statements.at(-1)).toBe("ROLLBACK");
  });
});
