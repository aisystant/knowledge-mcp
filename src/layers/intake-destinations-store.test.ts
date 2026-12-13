import type { Pool } from "@neondatabase/serverless";
import { describe, expect, it, vi } from "vitest";
import { verifyOwner, type VerifiedOwner } from "./intake-destinations.js";
import { createPgDestinationStore, loadDestinationSnapshot, type DestinationStore } from "./intake-destinations-store.js";
import { NOTES_DB_ROLE } from "./notes-store.js";

vi.mock("../auth.js", () => ({
  verifyJwtLocally: vi.fn(async (_oryUrl: string, token: string) =>
    ({ "token-1": "account-1", "token-2": "account-2" } as Record<string, string>)[token] ?? null),
}));

async function owner(token: string): Promise<VerifiedOwner> {
  const verified = await verifyOwner("https://ory.example.test", token);
  if (!verified) throw new Error("test token was not accepted");
  return verified;
}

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

describe("destination store database context", () => {
  it("switches to the notes role after setting the account and before any data statement", async () => {
    const { pool, transactions } = recordingPool([{ revision: 3 }]);
    const store = createPgDestinationStore(ENV, await owner("token-1"), pool);
    await store.list();
    await store.set({ kind: "wp_inbox", source: "example/strategy", path: "inbox/WP-589/INBOX.md", enabled: true });

    expect(transactions).toHaveLength(2);
    for (const statements of transactions) {
      const accountSet = statements.findIndex(s => s.includes("set_config('app.user_id'"));
      const roleSwitch = statements.findIndex(s => s.startsWith("SET LOCAL ROLE"));
      const firstData = statements.findIndex(s => /\bknowledge\.|"knowledge"\./.test(s));
      expect(statements[roleSwitch]).toBe(`SET LOCAL ROLE "${NOTES_DB_ROLE}"`);
      expect(roleSwitch).toBeGreaterThan(accountSet);
      expect(firstData).toBeGreaterThan(roleSwitch);
    }
  });

  it("changes a destination and raises the revision in the same transaction", async () => {
    const { pool, transactions } = recordingPool([{ revision: 4 }]);
    const store = createPgDestinationStore(ENV, await owner("token-1"), pool);
    expect(await store.set({ kind: "memory_note", source: "example/memory", enabled: false })).toBe("4");
    const [statements] = transactions;
    const change = statements.findIndex(s => s.includes("\"intake_destinations\" (user_id"));
    const raise = statements.findIndex(s => s.includes("\"intake_destination_revisions\""));
    expect(change).toBeGreaterThan(-1);
    expect(raise).toBeGreaterThan(change);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("refuses a hand-built identity", () => {
    const { pool } = recordingPool();
    expect(() => createPgDestinationStore(ENV, { accountId: "account-1" }, pool)).toThrow(/verifyOwner/);
  });
});

describe("loadDestinationSnapshot", () => {
  const listOf = (accountId: string): DestinationStore => ({
    list: async () => ({
      accountId,
      revision: "7",
      entries: [
        { kind: "inbox", source: "example/strategy", path: "inbox/fleeting-notes.md", enabled: true },
        { kind: "memory_note", source: "example/memory", enabled: false },
      ],
    }),
    set: async () => "8",
  });

  it("builds the snapshot reviewIntake accepts from the person's list", async () => {
    const pilot = await owner("token-1");
    const snapshot = await loadDestinationSnapshot(listOf("account-1"), pilot);
    expect(snapshot).toEqual({
      ownerAccountId: "account-1",
      revision: "7",
      entries: [
        { kind: "inbox", source: "example/strategy", path: "inbox/fleeting-notes.md", enabled: true },
        { kind: "memory_note", source: "example/memory", enabled: false },
      ],
    });
  });

  it("refuses a list read for another account", async () => {
    await expect(loadDestinationSnapshot(listOf("account-2"), await owner("token-1"))).rejects.toThrow(/another account/);
  });
});
