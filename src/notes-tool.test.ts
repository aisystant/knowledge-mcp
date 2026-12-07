import { describe, expect, it } from "vitest";
import { handleNoteToolCall, isNoteToolCall, type NoteToolContext } from "./notes-tool.js";
import type { NoteInbox, NoteStore } from "./layers/notes.js";
import type { NoteRepositoryAccess } from "./layers/notes-github.js";

function context(overrides: Partial<NoteToolContext> = {}) {
  let inbox: NoteInbox | null = null;
  const store = {
    getInbox: async () => inbox,
    setInbox: async (value: Omit<NoteInbox, "updatedAt">) => { inbox = { ...value, updatedAt: new Date() }; return inbox; },
    getOperation: async () => null,
  } as unknown as NoteStore;
  const authorized: Array<{ source: string; path: string }> = [];
  let released = 0;
  const access = {
    defaultBranch: async () => "main",
    release: async () => { released++; },
  } as unknown as NoteRepositoryAccess;
  const tool: NoteToolContext = {
    userId: "u1",
    ctx: { userId: "u1", sources: [{ source: "DS-my-strategy", githubOwner: "o", githubRepo: "DS-my-strategy", pathPrefix: "", sourceType: "ds" }], sourceNames: ["DS-my-strategy"] },
    store,
    openFile: async () => access,
    authorizeWrite: async target => { authorized.push(target); return null; },
    now: () => new Date(),
    newLeaseToken: () => "lease",
    ...overrides,
  };
  return { tool, authorized, released: () => released };
}

describe("isNoteToolCall", () => {
  it("routes only note modes of write and note_inbox", () => {
    expect(isNoteToolCall("write", { mode: "note" })).toBe(true);
    expect(isNoteToolCall("write", { mode: "note_undo" })).toBe(true);
    expect(isNoteToolCall("write", { mode: "append" })).toBe(false);
    expect(isNoteToolCall("write", {})).toBe(false);
    expect(isNoteToolCall("note_inbox", { action: "get" })).toBe(true);
  });
});

describe("handleNoteToolCall", () => {
  it("note mode refuses source, path and content: the service owns the target", async () => {
    const { tool } = context();
    const response = await handleNoteToolCall("write", { mode: "note", operation_id: "tg:1:2:3", text: "x", path: "secrets.md" }, tool);
    expect(response.kind).toBe("invalid");
  });

  it("note mode requires a valid operation id", async () => {
    const { tool } = context();
    expect((await handleNoteToolCall("write", { mode: "note", text: "x" }, tool)).kind).toBe("invalid");
    expect((await handleNoteToolCall("write", { mode: "note", operation_id: "a b", text: "x" }, tool)).kind).toBe("invalid");
  });

  it("set accepts only a connected source and a Markdown path, and authorizes when enabling", async () => {
    const { tool, authorized } = context();
    expect((await handleNoteToolCall("note_inbox", { action: "set", source: "other", path: "a.md", enabled: true }, tool)).kind).toBe("invalid");
    expect((await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "a.txt", enabled: true }, tool)).kind).toBe("invalid");
    expect((await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "../a.md", enabled: true }, tool)).kind).toBe("invalid");
    expect((await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/fleeting-notes.md" }, tool)).kind).toBe("invalid");
    const ok = await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/fleeting-notes.md", enabled: true }, tool);
    expect(ok).toEqual({ kind: "ok", payload: { outcome: "ok", configured: true, source: "DS-my-strategy", path: "inbox/fleeting-notes.md", enabled: true } });
    expect(authorized).toEqual([{ source: "DS-my-strategy", path: "inbox/fleeting-notes.md" }]);
  });

  it("a scope denial on enabling stops the setting from being saved", async () => {
    const { tool } = context({ authorizeWrite: async () => ({ code: -32001, message: "scope denied" }) });
    const response = await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/n.md", enabled: true }, tool);
    expect(response.kind).toBe("denied");
    expect(await handleNoteToolCall("note_inbox", { action: "get" }, tool)).toEqual({ kind: "ok", payload: { outcome: "ok", configured: false } });
  });

  it("status is ready only with an enabled inbox, write access and a matching branch", async () => {
    const { tool, released } = context();
    const notReady = await handleNoteToolCall("note_inbox", { action: "status" }, tool);
    expect(notReady).toMatchObject({ kind: "ok", payload: { ready: false } });
    await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/n.md", enabled: true }, tool);
    expect(await handleNoteToolCall("note_inbox", { action: "status", expected_branch: "main" }, tool))
      .toMatchObject({ kind: "ok", payload: { ready: true, default_branch: "main" } });
    expect(await handleNoteToolCall("note_inbox", { action: "status", expected_branch: "master" }, tool))
      .toMatchObject({ kind: "ok", payload: { ready: false, checks: { branch_matches: false } } });
    expect(released()).toBe(2);
  });

  it("status without write access is not ready", async () => {
    const { tool } = context({ openFile: async () => null });
    await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/n.md", enabled: true }, tool);
    expect(await handleNoteToolCall("note_inbox", { action: "status" }, tool))
      .toMatchObject({ kind: "ok", payload: { ready: false, checks: { write_access: false } } });
  });
});

describe("inbox changes and the write scope", () => {
  it("switching the current inbox off needs no write right; repointing it does", async () => {
    const calls: Array<{ source: string; path: string }> = [];
    let deny = false;
    const { tool } = context({ authorizeWrite: async target => { calls.push(target); return deny ? { code: -32001 } : null; } });
    await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/n.md", enabled: true }, tool);
    deny = true;
    const off = await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "inbox/n.md", enabled: false }, tool);
    expect(off).toMatchObject({ kind: "ok", payload: { enabled: false } });
    const repoint = await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path: "other.md", enabled: false }, tool);
    expect(repoint.kind).toBe("denied");
    expect(calls).toEqual([{ source: "DS-my-strategy", path: "inbox/n.md" }, { source: "DS-my-strategy", path: "other.md" }]);
  });
});

describe("gateway review fixes (07.12)", () => {
  it("an inbox in a dot directory is refused regardless of the scope guard mode", async () => {
    const { tool, authorized } = context();
    for (const path of [".github/copilot-instructions.md", "docs/.claude/rules.md"]) {
      expect((await handleNoteToolCall("note_inbox", { action: "set", source: "DS-my-strategy", path, enabled: true }, tool)).kind).toBe("invalid");
    }
    expect(authorized).toEqual([]);
  });

  it("note_undo refuses stray source/path/content like note does", async () => {
    const { tool } = context();
    expect((await handleNoteToolCall("write", { mode: "note_undo", operation_id: "tg:1:2:3", source: "owner/repo" }, tool)).kind).toBe("invalid");
  });
});
