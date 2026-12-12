import { describe, expect, it, vi } from "vitest";
import { handleMemoryToolCall, type MemoryToolAccess } from "./memory-tool.js";
import { createMemoryQueue, type MemoryQueueStore, type MemoryOperation } from "./layers/memory-queue.js";
import { createMemoryWriteReviewer } from "./layers/memory-write-review.js";

function fixture() {
  const operation = { operationId: "example", status: "accepted", acceptedAt: "2026-12-12T12:00:00Z" } as const;
  const draft = {
    operation_id: operation.operationId,
    note_id: "mem_01M9FE5E8T5V7S4YBSFSJPHZV5",
    expected_version: null,
    markdown: [
      "---", "name: Trial", "description: Trial",
      'source: { channel: "editor", ref: "fictional:sample.md", kind: "note", session: "12345678-abcd-1234-abcd-123456789abc", context_gaps: { wp: { status: "not_applicable", why: "outside a work item" } } }',
      "---", "Synthetic note",
    ].join("\n"),
  };
  const writes = new Map<string, { fingerprint: string; receipt: MemoryOperation }>();
  const admit = vi.fn<MemoryQueueStore["admit"]>(async submission => {
    const previous = writes.get(submission.operationId);
    if (previous) return previous.fingerprint === submission.fingerprint ?
      { kind: "replayed", operation: previous.receipt } : { kind: "conflict" };
    writes.set(submission.operationId, { fingerprint: submission.fingerprint, receipt: operation });
    return { kind: "accepted", operation };
  });
  const access: MemoryToolAccess = {
    queue: createMemoryQueue({
      store: {
        admit,
        async getAdmission(id) {
          const earlier = writes.get(id);
          return earlier ? { fingerprint: earlier.fingerprint, operation: earlier.receipt } : null;
        },
      },
      resolveTarget: async () => ({ source: "example/test-memory", branch: "main" }),
      review: createMemoryWriteReviewer({
        screen: async () => "allowed",
        verifySource: async () => true,
        readPrevious: async () => null,
      }),
    }),
    windowBudget: 7000,
    listWindowNotes: async () => [
      { name: "Allowed", description: "Clean description", horizon: "hot", status: "active", body: "secret example body" },
      { name: "Hidden title", description: "test-host:folder/inner/example.md", horizon: "hot", status: "active" },
    ],
  };
  return { access, draft, operation, admit };
}

describe("memory module entry points", () => {
  it("writes, replays and reads a receipt only in the authenticated scope", async () => {
    const alice = fixture();
    const bob = fixture();
    expect(await handleMemoryToolCall("memory_write", alice.draft, alice.access)).toEqual({
      kind: "accepted", operation: alice.operation,
    });
    expect(await handleMemoryToolCall("memory_write", { ...alice.draft, account_id: "bob" }, alice.access)).toEqual({
      kind: "replayed", operation: alice.operation,
    });
    expect(alice.admit.mock.calls[0][0].provenanceCodes).toEqual([]);
    const query = { operation_id: alice.operation.operationId, account_id: "alice" };
    expect(await handleMemoryToolCall("memory_read_operation", query, bob.access)).toEqual({ kind: "not_found" });
    expect(await handleMemoryToolCall("memory_read_operation", query, alice.access)).toEqual({
      kind: "ok", operation: alice.operation,
    });
    expect(await handleMemoryToolCall("memory_read_operation", { ...query, program_authorized: true }, null))
      .toEqual({ kind: "denied" });
  });

  it("admits a conclusion under review without releasing it in the external response", async () => {
    const { access, draft, admit, operation } = fixture();
    const source = '{ channel: "editor", ref: "fictional:sample.md", kind: "derived", ' +
      'session: "12345678-abcd-1234-abcd-123456789abc", context_gaps: { wp: { status: "unknown", why: "old record" } } }';
    const markdown = draft.markdown.replace(/^source:.*$/m, "source: " + source);
    expect(await handleMemoryToolCall("memory_write", { ...draft, markdown }, access))
      .toEqual({ kind: "accepted", operation });
    expect(admit.mock.calls[0][0].provenanceCodes).toContain("PROV_DERIVED_UNKNOWN_CONTEXT");
    access.listWindowNotes = async () => [{
      name: "Trial", description: "Trial description", horizon: "hot", status: "active",
      kind: "derived", versionAccepted: false,
    }];
    expect(await handleMemoryToolCall("memory_external", {}, access)).toEqual({ kind: "ok", notes: [], omitted: 0 });
  });

  it("uses the external projection for the actual adapter response", async () => {
    const { access } = fixture();
    expect(await handleMemoryToolCall("memory_external", {}, access)).toEqual({
      kind: "ok", notes: [{ name: "Allowed", description: "Clean description" }], omitted: 0,
    });
    expect(await handleMemoryToolCall("memory_external", { account_id: "somebody" }, null))
      .toEqual({ kind: "denied" });
  });
});
