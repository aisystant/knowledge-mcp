// Acceptance scenarios from the DRR (WP-262 F4 stage 2, peer session 2026-12-07-03 rounds 2-4):
// every repeat path must end in exactly one note or in an honest "unknown" without a second write.
import { describe, expect, it } from "vitest";
import { buildNoteBlock, findNoteOperation, formatNoteLines, insertNoteBlock, noteCommitTag, noteMarkerId, sha256Hex } from "./notes-format.js";
import {
  NOTE_LEASE_MS, NOTE_RETRY_WINDOW_MS, undoNote, writeNote,
  type NoteDependencies, type NoteFileAccess, type NoteFinish, type NoteInbox, type NoteOperationRow, type NotePutResult, type NoteStore,
} from "./notes.js";

const USER = "ory-user-1";
const OP = "tg:1:555:42";
const TEXT = "Позвонить Ильшату про Neon. Детали потом";

class MemoryStore implements NoteStore {
  inbox: NoteInbox | null = { source: "DS-my-strategy", path: "inbox/fleeting-notes.md", enabled: true, updatedAt: new Date(0) };
  rows = new Map<string, NoteOperationRow>();
  failFinishOnce = false;

  async getInbox() { return this.inbox; }
  async setInbox(inbox: Omit<NoteInbox, "updatedAt">) { this.inbox = { ...inbox, updatedAt: new Date() }; return this.inbox; }
  async getOperation(markerId: string) { const row = this.rows.get(markerId); return row ? { ...row } : null; }

  async claim({ markerId, fingerprint, target, leaseToken, now }: Parameters<NoteStore["claim"]>[0]) {
    const leaseUntil = new Date(now.getTime() + NOTE_LEASE_MS);
    const row = this.rows.get(markerId);
    if (!row) {
      const created: NoteOperationRow = {
        markerId, fingerprint, status: "processing", target, startedAt: now, leaseToken, leaseUntil, sentAt: null,
        blockHash: null, fileSha: null, url: null, failure: null, removedAfterWrite: false,
      };
      this.rows.set(markerId, created);
      return { claimed: true, row: { ...created } };
    }
    if (row.status === "processing" && !row.sentAt && row.fingerprint === fingerprint
      && (!row.leaseUntil || row.leaseUntil < now)) {
      Object.assign(row, { leaseToken, leaseUntil });
      return { claimed: true, row: { ...row } };
    }
    return { claimed: false, row: { ...row } };
  }

  async markSent(markerId: string, leaseToken: string, blockHash: string, now: Date) {
    const row = this.rows.get(markerId)!;
    const held = row.leaseToken === leaseToken && row.status === "processing" && row.leaseUntil! > now;
    if (!held) return "lease_lost" as const;
    if (!this.inbox?.enabled) return "consent_revoked" as const;
    Object.assign(row, { sentAt: now, blockHash });
    return "sent" as const;
  }

  async clearSent(markerId: string, leaseToken: string) {
    const row = this.rows.get(markerId)!;
    if (row.leaseToken === leaseToken && row.status === "processing") row.sentAt = null;
  }

  async releaseLease(markerId: string, leaseToken: string) {
    const row = this.rows.get(markerId)!;
    if (row.leaseToken === leaseToken) Object.assign(row, { leaseToken: null, leaseUntil: null });
  }

  async finishHeld(markerId: string, leaseToken: string, outcome: NoteFinish) {
    if (this.failFinishOnce) { this.failFinishOnce = false; throw new Error("crash after commit"); }
    const row = this.rows.get(markerId)!;
    if (row.status !== "processing" || row.leaseToken !== leaseToken) return;
    this.apply(row, outcome);
  }

  async finishResolved(markerId: string, now: Date, outcome: NoteFinish) {
    const row = this.rows.get(markerId)!;
    if (row.status !== "processing" || !row.sentAt || (row.leaseUntil && row.leaseUntil > now)) return;
    this.apply(row, outcome);
  }

  private apply(row: NoteOperationRow, outcome: NoteFinish) {
    Object.assign(row, {
      status: outcome.status, blockHash: outcome.blockHash ?? row.blockHash, fileSha: outcome.fileSha ?? null,
      url: outcome.url ?? null, failure: outcome.failure ?? null, removedAfterWrite: outcome.removedAfterWrite === true,
      leaseToken: null, leaseUntil: null,
    });
  }

  async markUndone(markerId: string) {
    const row = this.rows.get(markerId)!;
    if (row.status === "done" || row.status === "processing") row.status = "undone";
  }
}

type PutMode = "apply" | "apply_then_unknown" | "unknown_no_apply" | "conflict" | "reject" | "no_access";

class MemoryRepo {
  content: string | null = "---\ntype: inbox\n---\n\n# Fleeting Notes\n\n---\n\nстарая заметка";
  commits: Array<{ at: Date; message: string }> = [];
  putModes: PutMode[] = [];
  puts = 0;
  scanComplete = true;
  tooLarge = false;
  closed = false;

  constructor(private readonly clock: () => Date) {}

  async sha(): Promise<string> { return (await sha256Hex(this.content ?? "")).slice(0, 40); }

  access(): NoteFileAccess {
    return {
      read: async () => this.tooLarge ? { state: "too_large" } : this.closed ? { state: "closed", sha: await this.sha() }
        : this.content === null ? { state: "missing" } : { state: "exists", content: this.content, sha: await this.sha() },
      put: async (content, message, sha): Promise<NotePutResult> => {
        this.puts++;
        const mode = this.putModes.shift() ?? "apply";
        if (mode === "conflict") return { kind: "conflict" };
        if (mode === "reject") return { kind: "rejected", status: 422 };
        if (mode === "no_access") return { kind: "not_applied", reason: "no_access" };
        if (mode === "unknown_no_apply") return { kind: "unknown" };
        if ((this.content === null) !== (sha === undefined) || (sha !== undefined && sha !== await this.sha())) {
          return { kind: "conflict" };
        }
        this.content = content;
        this.commits.push({ at: this.clock(), message });
        return mode === "apply" ? { kind: "ok", fileSha: await this.sha(), url: "https://github.com/x" } : { kind: "unknown" };
      },
      commitMessagesSince: async since => this.scanComplete
        ? { complete: true, messages: this.commits.filter(c => c.at >= since).map(c => c.message) }
        : { complete: false },
      release: async () => {},
    };
  }

  blockCount(markerId: string): number {
    return (this.content ?? "").split("\n").filter(line => line.includes(`iwe-note:v2:${markerId}:start`)).length;
  }
}

function setup() {
  let now = new Date("2026-12-07T06:00:00Z");
  const store = new MemoryStore();
  const repo = new MemoryRepo(() => now);
  let leases = 0;
  const denyTargets = new Set<string>();
  const deps: NoteDependencies = {
    store,
    openFile: async () => repo.access(),
    authorize: async target => (denyTargets.has(`${target.source}/${target.path}`) ? { code: -32001, message: "scope denied" } : null),
    now: () => now,
    newLeaseToken: () => `lease-${++leases}`,
  };
  return { store, repo, deps, advance: (ms: number) => { now = new Date(now.getTime() + ms); }, denyTargets };
}

const write = (deps: NoteDependencies, text = TEXT, label: "голос" | "Siri" | null = null) =>
  writeNote(deps, { userId: USER, operationId: OP, text, sourceLabel: label });

describe("writeNote", () => {
  it("writes one block under the inbox header", async () => {
    const { repo, deps } = setup();
    const result = await write(deps);
    const marker = await noteMarkerId(USER, OP);
    expect(result.outcome).toBe("done");
    expect(repo.blockCount(marker)).toBe(1);
    const lines = repo.content!.split("\n");
    expect(findNoteOperation(lines, marker)!.start).toBe(lines.indexOf("# Fleeting Notes") + 2);
    expect(repo.commits[0].message).toContain(noteCommitTag(marker));
  });

  it("creates the inbox file when it is missing", async () => {
    const { repo, deps } = setup();
    repo.content = null;
    expect((await write(deps)).outcome).toBe("done");
    expect(repo.content!.startsWith("---\ntype: inbox\n")).toBe(true);
  });

  it("a repeat after success never writes again", async () => {
    const { repo, deps } = setup();
    await write(deps);
    const repeat = await write(deps);
    expect(repeat).toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(repo.puts).toBe(1);
  });

  it("lost answer: the repeat confirms the note by reading, without a second write", async () => {
    const { repo, deps } = setup();
    repo.putModes = ["apply_then_unknown"];
    expect((await write(deps)).outcome).toBe("unknown");
    const repeat = await write(deps);
    expect(repeat.outcome).toBe("done");
    expect(repo.puts).toBe(1);
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(1);
  });

  it("crash between the commit and saving the outcome: the repeat ends with exactly one note", async () => {
    const { store, repo, deps, advance } = setup();
    store.failFinishOnce = true;
    await expect(write(deps)).rejects.toThrow("crash after commit");
    advance(NOTE_LEASE_MS + 1);
    expect((await write(deps)).outcome).toBe("done");
    expect(repo.puts).toBe(1);
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(1);
  });

  it("a repeat while the first attempt holds the lease answers in_progress", async () => {
    const { store, repo, deps } = setup();
    const marker = await noteMarkerId(USER, OP);
    await store.claim({ markerId: marker, fingerprint: (await sha256Hex(JSON.stringify([TEXT, ""]))), target: store.inbox!, leaseToken: "other", now: deps.now() });
    expect((await write(deps)).outcome).toBe("in_progress");
    expect(repo.puts).toBe(0);
  });

  it("the same operation id with another text is a conflict", async () => {
    const { repo, deps } = setup();
    await write(deps);
    expect((await write(deps, "другой текст")).outcome).toBe("operation_conflict");
    expect(repo.puts).toBe(1);
  });

  it("after the 24-hour window a sent but unconfirmed note stays unknown and is never resent", async () => {
    const { repo, deps, advance } = setup();
    repo.putModes = ["unknown_no_apply"];
    expect((await write(deps)).outcome).toBe("unknown");
    advance(NOTE_RETRY_WINDOW_MS + 1);
    expect((await write(deps)).outcome).toBe("unknown");
    expect(repo.puts).toBe(1);
  });

  it("after the 24-hour window a never-sent note is refused without writing", async () => {
    const { repo, deps, advance } = setup();
    repo.putModes = ["no_access"];
    expect((await write(deps)).outcome).toBe("no_access");
    advance(NOTE_RETRY_WINDOW_MS + 1);
    expect((await write(deps)).outcome).toBe("retry_window_expired");
    expect(repo.puts).toBe(1);
  });

  it("file returned exactly to its old content after the commit: confirmed by history, not rewritten", async () => {
    const { repo, deps } = setup();
    const original = repo.content;
    repo.putModes = ["apply_then_unknown"];
    await write(deps);
    repo.content = original; // someone cleaned the inbox back to the same bytes (A→B→A)
    const repeat = await write(deps);
    expect(repeat).toMatchObject({ outcome: "done", removed_after_write: true });
    expect(repo.puts).toBe(1);
    expect(repo.content).toBe(original);
  });

  it("newly created file deleted after the commit: confirmed by history, not recreated", async () => {
    const { repo, deps } = setup();
    repo.content = null;
    repo.putModes = ["apply_then_unknown"];
    await write(deps);
    repo.content = null;
    expect((await write(deps)).outcome).toBe("done");
    expect(repo.content).toBeNull();
  });

  it("first write still in flight after the lease expired: stays unknown, no second write", async () => {
    const { repo, deps, advance } = setup();
    repo.putModes = ["unknown_no_apply"];
    await write(deps);
    advance(NOTE_LEASE_MS + 1);
    expect((await write(deps)).outcome).toBe("unknown");
    expect(repo.puts).toBe(1);
  });

  it("force-push that dropped the commit leaves the outcome unknown, no second write", async () => {
    const { repo, deps } = setup();
    const original = repo.content;
    repo.putModes = ["apply_then_unknown"];
    await write(deps);
    repo.content = original;
    repo.commits = [];
    expect((await write(deps)).outcome).toBe("unknown");
    expect(repo.puts).toBe(1);
  });

  it("incomplete history keeps the outcome unknown", async () => {
    const { repo, deps } = setup();
    const original = repo.content;
    repo.putModes = ["apply_then_unknown"];
    await write(deps);
    repo.content = original;
    repo.scanComplete = false;
    expect((await write(deps)).outcome).toBe("unknown");
  });

  it("two simultaneous attempts send at most one write", async () => {
    const { repo, deps } = setup();
    const [a, b] = await Promise.all([write(deps), write(deps)]);
    expect(repo.puts).toBe(1);
    expect([a.outcome, b.outcome].sort()).toEqual(["done", "in_progress"]);
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(1);
  });

  it("a rejected sha condition re-reads and writes once", async () => {
    const { repo, deps } = setup();
    repo.putModes = ["conflict", "apply"];
    expect((await write(deps)).outcome).toBe("done");
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(1);
  });

  it("never stores the note text", async () => {
    const { store, deps } = setup();
    await write(deps);
    expect(JSON.stringify([...store.rows.values()])).not.toContain("Ильшат");
  });
});

describe("a block already written under the same marker by the window itself", () => {
  const writtenEarlier = async (repo: { content: string | null }, text: string) => {
    const marker = await noteMarkerId(USER, OP);
    const earlier = new Date("2026-12-07T05:58:00Z");
    repo.content = insertNoteBlock(repo.content!, buildNoteBlock(marker, formatNoteLines(text, earlier, null)));
    return marker;
  };

  it("counts as written when only the time differs, and undo removes it", async () => {
    const { repo, deps } = setup();
    const before = repo.content;
    const marker = await writtenEarlier(repo, TEXT);
    expect(await write(deps)).toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(repo.puts).toBe(0);
    expect(repo.blockCount(marker)).toBe(1);
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("undone");
    expect(repo.content).toBe(before);
  });

  it("settles a lost answer the same way, so undo works", async () => {
    const { repo, deps, advance } = setup();
    const before = repo.content;
    const lost = repo.access();
    deps.openFile = async () => ({ ...lost, put: async () => ({ kind: "unknown" as const }) });
    expect((await write(deps)).outcome).toBe("unknown");
    deps.openFile = async () => repo.access();
    const marker = await writtenEarlier(repo, TEXT);
    advance(10 * 60 * 1000);
    expect(await write(deps)).toMatchObject({ outcome: "done", idempotent_replay: true });
    expect(repo.blockCount(marker)).toBe(1);
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("undone");
    expect(repo.content).toBe(before);
  });

  it("is still a refusal when the source label differs", async () => {
    const { repo, deps } = setup();
    await writtenEarlier(repo, TEXT);
    expect((await write(deps, TEXT, "Siri")).outcome).toBe("failed");
    expect(repo.puts).toBe(0);
  });

  it("is still a refusal when the text differs", async () => {
    const { repo, deps } = setup();
    await writtenEarlier(repo, "Другая заметка");
    expect((await write(deps)).outcome).toBe("failed");
    expect(repo.puts).toBe(0);
  });
});

describe("consent", () => {
  it("no inbox and a disabled inbox refuse a new note without writing", async () => {
    const { store, repo, deps } = setup();
    store.inbox = null;
    expect((await write(deps)).outcome).toBe("not_configured");
    store.inbox = { source: "DS-my-strategy", path: "inbox/fleeting-notes.md", enabled: false, updatedAt: new Date() };
    expect((await write(deps)).outcome).toBe("consent_revoked");
    expect(repo.puts).toBe(0);
  });

  it("revocation between the claim and the write stops the write", async () => {
    const { store, repo, deps } = setup();
    const access = repo.access();
    deps.openFile = async () => {
      store.inbox!.enabled = false; // the person switched it off while we were preparing
      return access;
    };
    expect((await write(deps)).outcome).toBe("consent_revoked");
    expect(repo.puts).toBe(0);
  });

  it("undo still works after revocation", async () => {
    const { store, repo, deps } = setup();
    await write(deps);
    store.inbox!.enabled = false;
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("undone");
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(0);
  });
});

describe("an inbox file closed to the platform (WP-589 F31 slice 2, part 1b)", () => {
  it("does not write a note into it, and does not treat it as missing", async () => {
    const { repo, deps } = setup();
    repo.closed = true;
    const before = repo.content;
    const result = await write(deps);
    expect(result).toMatchObject({ success: false, outcome: "closed_to_platform" });
    expect(repo.puts).toBe(0);
    expect(repo.content).toBe(before);
  });

  it("does not undo a note in a file closed after the write", async () => {
    const { repo, deps } = setup();
    await write(deps);
    repo.closed = true;
    const result = await undoNote(deps, { userId: USER, operationId: OP });
    expect(result.outcome).toBe("closed_to_platform");
    expect(repo.puts).toBe(1); // the original write only
  });
});

describe("undoNote", () => {
  it("removes the note, is idempotent, and a later repeat does not restore it", async () => {
    const { repo, deps } = setup();
    const before = repo.content;
    await write(deps);
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("undone");
    expect(repo.content).toBe(before);
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("undone");
    expect((await write(deps)).outcome).toBe("undone");
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(0);
  });

  it("is not limited by the 24-hour window", async () => {
    const { deps, advance } = setup();
    await write(deps);
    advance(NOTE_RETRY_WINDOW_MS * 3);
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("undone");
  });

  it("refuses a note the person edited after it was written", async () => {
    const { repo, deps } = setup();
    await write(deps);
    repo.content = repo.content!.replace("Детали потом", "Детали завтра");
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("edited");
  });

  it("an undo commit never counts as proof that a write landed", async () => {
    const { repo, deps } = setup();
    await write(deps);
    await undoNote(deps, { userId: USER, operationId: OP });
    const marker = await noteMarkerId(USER, OP);
    expect(repo.commits.filter(c => c.message.includes(noteCommitTag(marker)))).toHaveLength(1);
  });
});

describe("review fixes (independent review 07.12)", () => {
  it("a repeat is authorized on the pinned target, not on the current inbox", async () => {
    const { store, repo, deps, advance, denyTargets } = setup();
    repo.putModes = ["no_access"]; // nothing sent; the operation stays pinned to DS-my-strategy
    expect((await write(deps)).outcome).toBe("no_access");
    store.inbox = { source: "Other", path: "notes.md", enabled: true, updatedAt: new Date() };
    denyTargets.add("DS-my-strategy/inbox/fleeting-notes.md");
    advance(NOTE_LEASE_MS + 1);
    const repeat = await write(deps);
    expect(repeat.outcome).toBe("scope_denied");
    expect(repo.puts).toBe(1);
  });

  it("undo is authorized on the note's target", async () => {
    const { repo, deps, denyTargets } = setup();
    await write(deps);
    denyTargets.add("DS-my-strategy/inbox/fleeting-notes.md");
    expect((await undoNote(deps, { userId: USER, operationId: OP })).outcome).toBe("scope_denied");
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(1);
  });

  it("a lost write answer older than 24 hours is still resolved by reading, not reported as never written", async () => {
    const { repo, deps, advance } = setup();
    repo.putModes = ["apply_then_unknown"];
    await write(deps);
    advance(NOTE_RETRY_WINDOW_MS * 2);
    expect((await write(deps)).outcome).toBe("done");
    expect(repo.puts).toBe(1);
  });

  it("lost access before anything landed lets a later repeat write once", async () => {
    const { repo, deps, advance } = setup();
    repo.putModes = ["no_access", "apply"];
    expect((await write(deps)).outcome).toBe("no_access");
    advance(1000);
    expect((await write(deps)).outcome).toBe("done");
    expect(repo.blockCount(await noteMarkerId(USER, OP))).toBe(1);
  });

  it("an inbox over 1 MB is reported as such and nothing is written", async () => {
    const { repo, deps } = setup();
    repo.tooLarge = true;
    expect((await write(deps)).outcome).toBe("inbox_too_large");
    expect(repo.puts).toBe(0);
  });

  it("an openFile failure releases the lease, so the next repeat is not stuck in progress", async () => {
    const { repo, deps } = setup();
    const access = repo.access();
    let failOnce = true;
    deps.openFile = async () => {
      if (failOnce) { failOnce = false; throw new Error("token service down"); }
      return access;
    };
    expect((await write(deps)).outcome).toBe("no_access");
    expect((await write(deps)).outcome).toBe("done");
  });
});
