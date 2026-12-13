import type { Pool } from "@neondatabase/serverless";
import { describe, expect, it, vi } from "vitest";
import { inboxDestinationFromNoteInbox, verifyOwner, type VerifiedOwner } from "./intake-destinations.js";
import {
  createPgDestinationStore, createSyncedNoteInboxSetter, loadDestinationSnapshot, withRevokeFallback, type DestinationStore,
} from "./intake-destinations-store.js";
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
  const params: unknown[][] = [];
  let current: string[] = [];
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      if (text === "BEGIN") current = [];
      current.push(text);
      params.push(values);
      if (text === "COMMIT" || text === "ROLLBACK") transactions.push(current);
      return { rows };
    },
    release: () => {},
  };
  return { pool: { connect: async () => client } as unknown as Pool, transactions, params };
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

  it("reads the list and its revision with one statement and maps the rows", async () => {
    const entries = [
      { kind: "inbox", source: "example/strategy", path: "inbox/fleeting-notes.md", enabled: true },
      { kind: "memory_note", source: "example/memory", path: "", enabled: false },
    ];
    const { pool, transactions } = recordingPool([{ revision: 7, entries }]);
    const store = createPgDestinationStore(ENV, await owner("token-1"), pool);
    expect(await store.list()).toEqual({
      accountId: "account-1",
      revision: "7",
      entries: [
        { kind: "inbox", source: "example/strategy", path: "inbox/fleeting-notes.md", enabled: true },
        { kind: "memory_note", source: "example/memory", enabled: false },
      ],
    });
    const dataStatements = transactions[0].filter(s => /"knowledge"\./.test(s));
    expect(dataStatements).toHaveLength(1);
  });

  it("reports revision 0 for a person who never changed the list", async () => {
    const { pool } = recordingPool([{ revision: null, entries: [] }]);
    const store = createPgDestinationStore(ENV, await owner("token-1"), pool);
    expect(await store.list()).toEqual({ accountId: "account-1", revision: "0", entries: [] });
  });

  it("stores a memory note destination with an empty path and refuses an entry the code refuses", async () => {
    const { pool, params } = recordingPool([{ revision: 2 }]);
    const store = createPgDestinationStore(ENV, await owner("token-1"), pool);
    await store.set({ kind: "memory_note", source: "example/memory", enabled: true });
    expect(params).toContainEqual(["account-1", "memory_note", "example/memory", "", true]);
    for (const path of ["inbox//notes.md", "inbox/notes/", "./inbox/notes.md"]) {
      await expect(store.set({ kind: "inbox", source: "example/strategy", path, enabled: true })).rejects.toThrow(/canonical/);
    }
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

  it("leaves out a stored row the code refuses and keeps the other destinations", async () => {
    const store: DestinationStore = {
      list: async () => ({
        accountId: "account-1",
        revision: "3",
        entries: [
          { kind: "inbox", source: "example/strategy", path: "inbox//notes.md", enabled: true },
          { kind: "wp_inbox", source: "example/strategy", path: "inbox/WP-589/INBOX.md", enabled: true },
        ],
      }),
      set: async () => "4",
    };
    const snapshot = await loadDestinationSnapshot(store, await owner("token-1"));
    expect(snapshot.entries).toEqual([
      { kind: "wp_inbox", source: "example/strategy", path: "inbox/WP-589/INBOX.md", enabled: true },
    ]);
  });

  it("refuses a list read for another account", async () => {
    await expect(loadDestinationSnapshot(listOf("account-2"), await owner("token-1"))).rejects.toThrow(/another account/);
  });
});

describe("inbox destination from the quick-notes consent", () => {
  it("keeps a canonical path, canonicalizes the forms migration 036 skipped, refuses what the rule refuses", () => {
    const at = (path: string, enabled = true) => inboxDestinationFromNoteInbox({ source: "example/strategy", path, enabled });
    expect(at("inbox/n.md")).toEqual({ kind: "inbox", source: "example/strategy", path: "inbox/n.md", enabled: true });
    expect(at("./inbox/notes.md", false)).toEqual({ kind: "inbox", source: "example/strategy", path: "inbox/notes.md", enabled: false });
    expect(at("inbox//x.md")?.path).toBe("inbox/x.md");
    expect(at("inbox/sub/../x.md")?.path).toBe("inbox/x.md");
    for (const refused of ["../x.md", "/abs.md", ".github/x.md", "inbox\\x.md", ""]) expect(at(refused)).toBeNull();
  });
});

describe("synced note inbox setter", () => {
  function statementsOf(transactions: string[][]) {
    const [statements] = transactions;
    return {
      statements,
      saveNotes: statements.findIndex(s => s.includes('"note_inbox" (user_id')),
      switchOthersOff: statements.findIndex(s => s.includes('"intake_destinations" SET enabled = FALSE')),
      upsert: statements.findIndex(s => s.includes('"intake_destinations" (user_id')),
      raise: statements.findIndex(s => s.includes('"intake_destination_revisions"')),
    };
  }

  it("saves note_inbox exactly as given and mirrors it, canonical, in the same transaction", async () => {
    const { pool, transactions, params } = recordingPool([
      { source: "example/strategy", path: "./inbox/notes.md", enabled: true, updated_at: new Date() },
    ]);
    const saved = await createSyncedNoteInboxSetter(ENV, "account-1", pool)({ source: "example/strategy", path: "./inbox/notes.md", enabled: true });
    expect(saved).toMatchObject({ source: "example/strategy", path: "./inbox/notes.md", enabled: true });
    const { statements, saveNotes, switchOthersOff, upsert, raise } = statementsOf(transactions);
    expect(transactions).toHaveLength(1);
    expect(statements.findIndex(s => s.startsWith("SET LOCAL ROLE"))).toBeLessThan(saveNotes);
    expect(saveNotes).toBeLessThan(switchOthersOff);
    expect(switchOthersOff).toBeLessThan(upsert);
    expect(upsert).toBeLessThan(raise);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(params.some(values => values.includes("./inbox/notes.md"))).toBe(true);
    expect(params.some(values => values.includes("inbox/notes.md"))).toBe(true);
  });

  it("switches every inbox destination off when the quick-notes path does not fit the rule", async () => {
    const { pool, transactions } = recordingPool([
      { source: "example/strategy", path: ".notes/inbox.md", enabled: true, updated_at: new Date() },
    ]);
    await createSyncedNoteInboxSetter(ENV, "account-1", pool)({ source: "example/strategy", path: ".notes/inbox.md", enabled: true });
    const { statements, switchOthersOff, upsert, raise } = statementsOf(transactions);
    expect(upsert).toBe(-1);
    expect(statements[switchOthersOff]).not.toContain("NOT (source");
    expect(raise).toBeGreaterThan(switchOthersOff);
  });
});

describe("switching quick notes off always works", () => {
  const saved = (enabled: boolean) => ({ source: "example/strategy", path: "inbox/n.md", enabled, updatedAt: new Date() });

  it("saves a revocation through the ordinary path when the alignment fails, and fails loudly when enabling", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const plain = vi.fn(async (inbox: { source: string; path: string; enabled: boolean }) => saved(inbox.enabled));
    const setInbox = withRevokeFallback(async () => { throw new Error('relation "knowledge.intake_destinations" does not exist'); }, plain);

    expect(await setInbox({ source: "example/strategy", path: "inbox/n.md", enabled: false })).toMatchObject({ enabled: false });
    expect(plain).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("inbox/n.md");
    await expect(setInbox({ source: "example/strategy", path: "inbox/n.md", enabled: true })).rejects.toThrow("does not exist");
    expect(plain).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("uses only the aligned save when it works", async () => {
    const plain = vi.fn(async () => saved(false));
    const setInbox = withRevokeFallback(async inbox => saved(inbox.enabled), plain);
    expect(await setInbox({ source: "example/strategy", path: "inbox/n.md", enabled: false })).toMatchObject({ enabled: false });
    expect(plain).not.toHaveBeenCalled();
  });
});
