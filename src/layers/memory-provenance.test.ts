import { describe, expect, it, vi } from "vitest";
import { checkMemorySource, isLegacyMemorySource, parseMemorySource, InvalidMemorySource } from "./memory-provenance.js";
import { buildExternalMemorySection, findMemoryIdentifiers, unpublishableReasons } from "./memory-window.js";
import { createMemoryWriteReviewer } from "./memory-write-review.js";
import { createMemoryQueue, type MemoryQueueStore, type MemoryWrite } from "./memory-queue.js";

const session = "12345678-abcd-1234-abcd-123456789abc";
const known = '{ channel: "editor", ref: "fictional:sample.md", kind: "note", session: "' + session + '", wp: "WP-123" }';
const outside = '{ channel: "editor", ref: "fictional:sample.md", kind: "note", session: "' + session +
  '", context_gaps: { wp: { status: "not_applicable", why: "conversation outside a work item" } } }';
const legacy = '{ channel: "import", ref: "fictional:sample.md" }';
const derived = '{ channel: "editor", ref: "fictional:sample.md", kind: "derived", session: "' + session +
  '", observation: { executor: "writer", role: "editor", method: "inspection" },' +
  ' context_gaps: { wp: { status: "unknown", why: "old record" } } }';
const sha = "a".repeat(40);
const target = { source: "example/test-memory", branch: "main" };
const operation = {
  operationId: "trial-operation",
  status: "accepted" as const,
  acceptedAt: "2026-12-12T12:00:00.000Z",
};

function markdown(source: string, body = "Synthetic note") {
  return ["---", "name: Trial", "description: Trial description", "source: " + source, "---", body].join("\n");
}

function trial() {
  const write: MemoryWrite = {
    operationId: operation.operationId,
    noteId: "mem_01M9FE5E8T5V7S4YBSFSJPHZV5",
    expectedVersion: null,
    markdown: markdown(known),
  };
  const flow: string[] = [];
  const screen = vi.fn<(text: string) => Promise<"allowed" | "quarantine">>(async () => {
    flow.push("screened");
    return "allowed";
  });
  const verifySource = vi.fn(async () => true);
  const readPrevious = vi.fn(async () => ({ version: sha, markdown: markdown(legacy) }));
  const analyze = createMemoryWriteReviewer({ screen, verifySource, readPrevious });
  const admit = vi.fn<MemoryQueueStore["admit"]>(async () => {
    flow.push("admitted");
    return { kind: "accepted", operation };
  });
  const getAdmission = vi.fn<MemoryQueueStore["getAdmission"]>(async () => null);
  const queue = createMemoryQueue({
    store: { admit, getAdmission },
    resolveTarget: async () => target,
    review: analyze,
  });
  return { write, flow, screen, verifySource, readPrevious, admit, getAdmission, queue };
}

describe("memory provenance contract", () => {
  it("distinguishes confirmed, inapplicable, legacy and unknown context", () => {
    expect(checkMemorySource(parseMemorySource(known))).toEqual([]);
    expect(checkMemorySource(parseMemorySource(outside))).toEqual([]);
    expect(isLegacyMemorySource(parseMemorySource(legacy))).toBe(true);
    expect(checkMemorySource(parseMemorySource(legacy))).toEqual([
      "PROV_KIND_INVALID", "PROV_SESSION_MISSING", "PROV_WP_MISSING",
    ]);
    expect(checkMemorySource(parseMemorySource(derived))).toEqual(["PROV_DERIVED_UNKNOWN_CONTEXT"]);
  });

  it("rejects ambiguous inline maps", () => {
    for (const invalid of ["{ a: b, a: c }", "{ a: b, }", "{ a: b:c }", "{ a: b", '{ "a b": c }']) {
      expect(() => parseMemorySource(invalid)).toThrow(InvalidMemorySource);
    }
    expect(parseMemorySource('{ why: "text { : }, \\"quoted\\" \\\\ path" }').why).toBe('text { : }, "quoted" \\ path');
  });

  it("queues a new note outside a work item and preserves its inapplicability", async () => {
    const { write, flow, admit, queue } = trial();
    const text = markdown(outside);
    expect(await queue.admit({ ...write, markdown: text })).toEqual({ kind: "accepted", operation });
    expect(flow).toEqual(["screened", "admitted"]);
    expect(admit.mock.calls[0][0]).toMatchObject({ markdown: text, provenanceCodes: [] });
  });

  it("keeps the previous accepted source on edit and screens the resulting note", async () => {
    const { write, admit, screen, verifySource, queue } = trial();
    const text = markdown(known, "Changed body").replaceAll("\n", "\r\n");
    const result = await queue.admit({ ...write, markdown: text, expectedVersion: sha });
    const final = markdown(legacy, "Changed body").replaceAll("\n", "\r\n");
    expect(result.kind).toBe("accepted");
    expect(admit.mock.calls[0][0]).toMatchObject({ markdown: final, provenanceCodes: [] });
    expect(screen).toHaveBeenCalledWith(final);
    expect(verifySource).not.toHaveBeenCalled();
  });

  it("returns the old receipt after the accepted edit has advanced the Git version", async () => {
    const { write, admit, screen, readPrevious, getAdmission, queue } = trial();
    const edit = { ...write, expectedVersion: sha };
    expect(await queue.admit(edit)).toEqual({ kind: "accepted", operation });
    getAdmission.mockResolvedValue({ fingerprint: admit.mock.calls[0][0].fingerprint, operation });
    readPrevious.mockResolvedValue({ version: "b".repeat(40), markdown: markdown(legacy) });

    expect(await queue.admit(edit)).toEqual({ kind: "replayed", operation });
    expect(readPrevious).toHaveBeenCalledTimes(1);
    expect(screen).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it("rejects unverified and duplicate provenance, stale edits and quarantined text before the store", async () => {
    const { write, queue, admit, screen, verifySource } = trial();
    verifySource.mockResolvedValueOnce(false);
    expect(await queue.admit(write)).toEqual({ kind: "invalid" });
    const duplicate = markdown(known).replace("description: Trial description", "source: " + legacy);
    expect(await queue.admit({ ...write, markdown: duplicate })).toEqual({ kind: "invalid" });
    expect(await queue.admit({ ...write, expectedVersion: "b".repeat(40) })).toEqual({ kind: "conflict" });
    screen.mockResolvedValueOnce("quarantine");
    expect(await queue.admit(write)).toEqual({ kind: "quarantine" });
    expect(admit).not.toHaveBeenCalled();
  });

  it("keeps warnings internal and accepts the admissible submission", async () => {
    const { write, queue, admit } = trial();
    const submitted = await queue.admit({ ...write, markdown: markdown(derived) });
    expect(submitted).toEqual({ kind: "accepted", operation });
    expect(admit.mock.calls[0][0].provenanceCodes).toEqual(["PROV_DERIVED_UNKNOWN_CONTEXT"]);
  });
});

describe("external memory profile", () => {
  const note = { name: "Allowed", description: "Clean description", horizon: "hot", status: "active" };

  it("removes sensitive rows and excludes conclusions pending acceptance", () => {
    const safeConclusion = { ...note, name: "Accepted", kind: "derived", versionAccepted: true } as const;
    const blocks = [
      { ...note, path: "notes/private.md", body: "should never be visible" },
      { ...note, name: "Title that must not appear", description: "toy:folder/inner/private.md" },
      { ...note, name: "РП №16", description: "Do not show the description either" },
      { ...note, name: "Awaiting decision", kind: "derived" } as const,
      { ...note, name: "Not hot", horizon: "warm" },
      safeConclusion,
    ];
    expect(buildExternalMemorySection(blocks, 1000)).toEqual({
      notes: [
        { name: "Allowed", description: "Clean description" },
        { name: "Accepted", description: "Clean description" },
      ],
      omitted: 0,
    });
    expect(buildExternalMemorySection(blocks, 27)).toEqual({ notes: [], omitted: 2 });
  });

  it("finds nested addresses and leaves ordinary links and time alone", () => {
    expect(findMemoryIdentifiers("см. узел:каталог/глубже/запись.md")).toEqual(["host_file"]);
    expect(findMemoryIdentifiers("https://example.com/folder/example.md, time 10:30")).toEqual([]);
  });
});

describe("unpublishableReasons", () => {
  it("names the field that carries an internal identifier and agrees with the output filter", () => {
    expect(unpublishableReasons("Пример формы", "Наблюдение записано отдельно.")).toEqual([]);
    expect(unpublishableReasons("Вывод по РП-73", "Описание")).toEqual(["internal_identifier_in_title"]);
    expect(unpublishableReasons("Вывод", "см. mem_01M9GDD11C4H976P6ZR942YMD2")).toEqual(["internal_identifier_in_description"]);
    expect(unpublishableReasons("WP 5", "notes/a.md")).toEqual(["internal_identifier_in_title", "internal_identifier_in_description"]);
    // "РП" at the end of the name and a number at the start of the description: the joined check of the
    // output drops the note, so the reason must not be empty.
    expect(unpublishableReasons("Вывод про РП", "5 шагов")).toEqual(["internal_identifier_across_title_and_description"]);
    const note = (name: string, description: string) => ({ name, description, horizon: "hot", status: "active" });
    expect(buildExternalMemorySection([note("Вывод про РП", "5 шагов"), note("Пример", "Описание")], 7000).notes)
      .toEqual([{ name: "Пример", description: "Описание" }]);
  });
});
