import { describe, expect, it, vi } from "vitest";
import {
  createMemoryQueue, type MemoryOperation, type MemoryQueueStore, type MemorySubmission,
  type MemoryWrite, type ReviewedMemoryWrite,
} from "./memory-queue.js";

const write: MemoryWrite = {
  operationId: "operation-1",
  noteId: "mem_01M9FE5E8T5V7S4YBSFSJPHZV5",
  expectedVersion: null,
  markdown: "Учебная заметка",
};
const target = { source: "example/test-memory", branch: "main" };
const receipt: MemoryOperation = {
  operationId: write.operationId,
  status: "accepted",
  acceptedAt: "2026-12-12T12:00:00.000Z",
};

function testQueue() {
  const store = {
    admit: vi.fn<MemoryQueueStore["admit"]>(async () => ({ kind: "accepted", operation: receipt })),
    getOperation: vi.fn<MemoryQueueStore["getOperation"]>(async () => receipt),
  };
  const resolveTarget = vi.fn<() => Promise<typeof target | null>>(async () => target);
  const review = vi.fn<(input: Readonly<MemoryWrite>) => Promise<ReviewedMemoryWrite>>(
    async input => ({ kind: "allowed", markdown: input.markdown, provenanceCodes: [] }),
  );
  return { store, resolveTarget, review, queue: createMemoryQueue({ store, resolveTarget, review }) };
}

describe("shared memory queue entry points", () => {
  it("passes only reviewed Markdown to the store and keeps warnings private", async () => {
    const { queue, review, store } = testQueue();
    review.mockResolvedValue({
      kind: "allowed", markdown: "С прежним происхождением",
      provenanceCodes: ["PROV_WP_MISSING", "PROV_SESSION_MISSING", "PROV_WP_MISSING"],
    });
    const input = { ...write, expectedVersion: "a".repeat(40) };

    expect(await queue.admit(input)).toEqual({ kind: "accepted", operation: receipt });
    expect(review).toHaveBeenCalledWith(input, target);
    expect(store.admit).toHaveBeenCalledWith({
      ...input, target, markdown: "С прежним происхождением",
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      provenanceCodes: ["PROV_SESSION_MISSING", "PROV_WP_MISSING"],
    });
    expect(await queue.readOperation(write.operationId)).toEqual(receipt);
    expect(store.getOperation).toHaveBeenCalledWith(write.operationId);
  });

  it("uses the original request and target for replay identity", async () => {
    const { queue, review, store, resolveTarget } = testQueue();
    await queue.admit(write);
    review.mockResolvedValue({ kind: "allowed", markdown: "Иной результат проверяющего", provenanceCodes: [] });
    store.admit.mockResolvedValueOnce({ kind: "replayed", operation: receipt });
    expect(await queue.admit(write)).toEqual({ kind: "replayed", operation: receipt });
    store.admit.mockResolvedValueOnce({ kind: "conflict" });
    expect(await queue.admit({ ...write, markdown: "Другой текст" })).toEqual({ kind: "conflict" });
    resolveTarget.mockResolvedValueOnce({ ...target, branch: "another" });
    await queue.admit(write);

    const fingerprint = (submission: MemorySubmission) => submission.fingerprint;
    const fingerprints = store.admit.mock.calls.map(([submission]) => fingerprint(submission));
    expect(fingerprints[0]).toBe(fingerprints[1]);
    expect(new Set(fingerprints).size).toBe(3);
  });

  it("keeps a quarantined note and a failed review out of persistence", async () => {
    const { queue, review, store } = testQueue();
    review.mockResolvedValueOnce({ kind: "quarantine" });
    expect(await queue.admit(write)).toEqual({ kind: "quarantine" });
    review.mockRejectedValueOnce(new Error("review unavailable"));
    await expect(queue.admit(write)).rejects.toThrow("review unavailable");
    expect(store.admit).not.toHaveBeenCalled();
  });

  it("refuses to queue a note without a connected repository", async () => {
    const { queue, resolveTarget, review, store } = testQueue();
    resolveTarget.mockResolvedValue(null);
    expect(await queue.admit(write)).toEqual({ kind: "no_repository" });
    expect(review).not.toHaveBeenCalled();
    expect(store.admit).not.toHaveBeenCalled();
  });

  it("rejects malformed or oversized submissions before resolving a target", async () => {
    const { queue, resolveTarget, store } = testQueue();
    for (const patch of [
      { operationId: " " }, { noteId: "../a" }, { expectedVersion: "head" },
      { markdown: " " }, { markdown: "я".repeat(17_000) }, { markdown: "text\0text" },
    ]) {
      expect(await queue.admit({ ...write, ...patch })).toEqual({ kind: "invalid" });
    }
    expect(await queue.readOperation(" ")).toBeNull();
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(store.getOperation).not.toHaveBeenCalled();
  });

  it("fails closed if the reviewer returns unsafe or malformed output", async () => {
    const { queue, review, store } = testQueue();
    review.mockResolvedValue({ kind: "allowed", markdown: write.markdown, provenanceCodes: ["free-form text"] });
    await expect(queue.admit(write)).rejects.toThrow("Invalid output from memory write review");
    expect(store.admit).not.toHaveBeenCalled();
  });
});
