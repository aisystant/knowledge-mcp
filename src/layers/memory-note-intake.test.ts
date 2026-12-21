// The memory note test path (WP-589 F29, I-48): switch parsing, the computer's slug rule, the
// proposal check and the note the platform builds. Write scenarios are in intake-tool.test.ts.
import { describe, expect, it, vi } from "vitest";
import {
  memoryNoteFormat, memoryNotePath, memoryNoteProvenanceNotice, newMemoryNoteProvenanceCodes, memoryNoteSlug, memoryNoteTestTarget, noteIdOfFileName, parseMemoryNoteProposal, parseMemoryNoteTestTargets,
  readPreviousNote, type MemoryNoteProposal,
} from "./memory-note-intake.js";
import { parseMemorySource } from "./memory-provenance.js";
import { previewStartupSection } from "./memory-note-read.js";
import { NOTE_ID, proposalText } from "../test-support/memory-note-fixtures.js";

function proposal(text = proposalText()): MemoryNoteProposal {
  const parsed = parseMemoryNoteProposal(text);
  if (parsed.kind !== "ok") throw new Error(parsed.message);
  return parsed.proposal;
}

describe("INTAKE_MEMORY_NOTE_TEST", () => {
  it("keeps only complete entries and matches account and source together", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const targets = parseMemoryNoteTestTargets(
      " acc-1|tester/PD-memory-test|tester/PD-memory-test|main , acc-2|src , acc-3|s|not-a-repo|main, acc-4|s|o/r|");
    expect(targets).toEqual([{ accountId: "acc-1", source: "tester/PD-memory-test", repository: "tester/PD-memory-test", branch: "main" }]);
    expect(memoryNoteTestTarget(targets, "acc-1", "tester/PD-memory-test")).toMatchObject({ branch: "main" });
    expect(memoryNoteTestTarget(targets, "acc-1", "tester/PD-memory")).toBeNull();
    expect(memoryNoteTestTarget(targets, "acc-2", "tester/PD-memory-test")).toBeNull();
    expect(parseMemoryNoteTestTargets(undefined)).toEqual([]);
  });
});

describe("memoryNoteSlug", () => {
  // Expected values produced by scripts/pd-memory/migrate_v1_to_v2.py slugify (iwe-local-config).
  it.each([
    ["Проверка записи из окна", "proverka-zapisi-iz-okna"],
    ["Щука съела ёжика: Ё!", "shchuka-sela-ezhika-e"],
    ["  ---  ", "note"],
    ["ＡＢＣ\u3000テスト 42", "abc-42"],
    ["Объявления о выпусках — полные названия без смысловых сокращений и у каждой новинки как пользоваться",
      "obyavleniya-o-vypuskakh-polnye-nazvaniya-bez-smyslovykh-sokrashc"],
  ])("%s → %s, as on the computer", (name, slug) => {
    expect(memoryNoteSlug(name)).toBe(slug);
  });

  it("builds the file name from the slug and the full id", () => {
    expect(memoryNotePath("Проверка записи из окна", NOTE_ID)).toBe(`notes/proverka-zapisi-iz-okna--${NOTE_ID}.md`);
  });
});

describe("noteIdOfFileName", () => {
  it.each([
    [`slug--${NOTE_ID}.md`, NOTE_ID], [`a--mem_A--${NOTE_ID}.md`, NOTE_ID], [`--${NOTE_ID}.md`, NOTE_ID],
    [`${NOTE_ID}.md`, null], [`a-${NOTE_ID}.md`, null], [`a--${NOTE_ID}.MD`, null], [`a--${NOTE_ID}`, null], [`a--${NOTE_ID}--b.md`, null],
    ["fixture.md", null], ["--.md", null], ["", null],
  ])("%s → %s", (name, id) => expect(noteIdOfFileName(name)).toBe(id));
});

describe("parseMemoryNoteProposal", () => {
  it.each([
    ["no header", "просто текст", "шапка"],
    ["hot from a window", proposalText().replace("horizon: warm", "horizon: hot"), "не выше warm"],
    ["an unknown header key", proposalText({ header: "path: notes/x.md" }), "неизвестные поля"],
    ["a malformed id", proposalText().replace(NOTE_ID, "mem_123"), "ULID"],
    ["version 1 schema", proposalText().replace("schema_version: 2", "schema_version: 1"), "schema_version"],
    ["an empty body", proposalText({ body: "   " }), "тело пустое"],
    ["a derived note with a partial observation", proposalText({ header: 'source: { kind: derived, observation: { executor: "Кими" } }' }), "observation"],
  ])("refuses %s", (_case, text, message) => {
    const parsed = parseMemoryNoteProposal(text);
    expect(parsed.kind).toBe("invalid");
    expect(parsed.kind === "invalid" && parsed.message).toContain(message);
  });

  it.each([
    ["U+2028", "\u2028"], ["U+2029", "\u2029"], ["NEL U+0085", "\u0085"], ["BEL", "\u0007"], ["tab", "\t"],
  ])("refuses a %s inside a header value, so no reader sees an extra header line", (_case, separator) => {
    const escaped = JSON.stringify(`a${separator}horizon: hot${separator}b`);
    for (const field of ["name", "description"]) {
      const text = proposalText().replace(new RegExp(`^${field}: .*$`, "m"), `${field}: ${escaped}`);
      expect(parseMemoryNoteProposal(text).kind).toBe("invalid");
    }
    expect(parseMemoryNoteProposal(proposalText().replace("domains: [проба]", `domains: [${escaped}]`)).kind).toBe("invalid");
  });

  it("accepts the platform-owned fields of a copied note and ignores them", () => {
    const parsed = proposal(proposalText({ header: 'version: 9\ncreated_at: 2020-01-01T00:00:00Z\nauthor: { agent: "x", host: "y" }\nowner: platform' }));
    expect(parsed).toMatchObject({ id: NOTE_ID, horizon: "warm", kind: "note", observation: null });
    expect(parsed).not.toHaveProperty("version");
  });

  it("refuses an evidence address that is not one line of text", () => {
    for (const ref of ["5", '""', '"a\\nb"', "{ a: b }"]) {
      expect(parseMemoryNoteProposal(proposalText({ header: `source: { kind: derived, ref: ${ref} }` })).kind).toBe("invalid");
    }
  });

  it("takes from the window's source only the kind and the observation", () => {
    const parsed = proposal(proposalText({
      header: 'source: { channel: "claimed", session: "2026-12-18-12-x", kind: derived, observation: { executor: "Кими", role: "критик", method: "сверка" } }',
    }));
    expect(parsed).toMatchObject({ kind: "derived", observation: { executor: "Кими", role: "критик", method: "сверка" } });
  });
});

describe("memoryNoteFormat", () => {
  const startedAt = new Date("2026-12-18T19:30:00.000Z");
  const write = (over: { expectedVersion?: string | null; text?: string } = {}) => ({
    proposal: proposal(over.text), expectedVersion: over.expectedVersion ?? null,
    channel: "platform-intake:window", operation: "intake-operation:abc", authorAgent: "window-window",
  });

  it("creates version 1 with the platform's provenance, never the window's", () => {
    const format = memoryNoteFormat(write({ text: proposalText({ header: 'source: { channel: "claimed", session: "2026-12-18-12-x" }' }) }), startedAt, "[tag]");
    const { content } = format.insert(null);
    expect(content).toContain(`id: ${NOTE_ID}\n`);
    expect(content).toContain("version: 1\ncreated_at: 2026-12-18T19:30:00.000Z\nupdated_at: 2026-12-18T19:30:00.000Z\n");
    expect(content).toContain('author: { agent: "window-window", host: "platform" }\n');
    // As scripts/pd-memory writes it: the body right after the closing line, no blank line.
    expect(content).toContain("owner: user\n---\nВыдуманный факт для испытания записи.\n");
    const previous = readPreviousNote(content);
    expect(previous).toMatchObject({ id: NOTE_ID, version: 1 });
    const source = parseMemorySource(previous!.sourceLine);
    expect(source).toMatchObject({ channel: "platform-intake:window", ref: "intake-operation:abc", kind: "note" });
    expect(source).not.toHaveProperty("session");
    expect(source.context_gaps).toMatchObject({ session: { status: "unknown" }, wp: { status: "unknown" } });
    expect(format.commitMessage).toBe("memory: note saved [tag]");
    // The note it wrote is recognised as its own entry; a note of another start is not.
    expect(format.locate(content.split("\n"))).toEqual({ kind: "found", entry: content.split("\n") });
    expect(format.isSameEntry(content.split("\n"))).toBe(true);
    const later = memoryNoteFormat(write(), new Date("2026-12-18T19:31:00.000Z"), "[tag]");
    expect(later.locate(content.split("\n"))).toEqual({ kind: "none" });
  });

  const EVIDENCE = "tsekh-1:lessons_advisory_lock_single_replica.md";
  const DERIVED = `source: { channel: "editor", ref: "${EVIDENCE}", kind: derived, observation: { executor: "claude-code", role: "Аудитор", method: "сверка журнала" }, ` +
    'session: "2026-12-11-20-wp589-provenance-v2", secret_key: "x", context_gaps: { wp: { status: "not_applicable", why: "вне РП" } } }';

  it("keeps the evidence of a derived note in ref and the intake operation next to it", () => {
    const derived = write({ text: proposalText({ header: DERIVED }) });
    const { content } = memoryNoteFormat(derived, startedAt, "[t]").insert(null);
    const source = parseMemorySource(readPreviousNote(content)!.sourceLine);
    expect(Object.keys(source)).toEqual(["channel", "ref", "kind", "observation", "context_gaps", "operation"]);
    expect(source).toMatchObject({ channel: "platform-intake:window", ref: EVIDENCE, kind: "derived", operation: "intake-operation:abc" });
    // The window cannot prove a session or that the talk was outside any work product.
    expect(source.context_gaps).toMatchObject({ session: { status: "unknown" }, wp: { status: "unknown" } });
    expect(newMemoryNoteProvenanceCodes(derived)).toEqual(["PROV_DERIVED_UNKNOWN_CONTEXT"]);
    expect(memoryNoteProvenanceNotice(derived)).toEqual({
      evidence_ref: "declared", provenance_ignored: ["channel", "context_gaps", "other", "session"],
    });
  });

  it("does not let the operation stand in for missing evidence", () => {
    const derived = write({ text: proposalText({ header: "source: { kind: derived }" }) });
    const source = parseMemorySource(readPreviousNote(memoryNoteFormat(derived, startedAt, "[t]").insert(null).content)!.sourceLine);
    expect(source).not.toHaveProperty("ref");
    expect(source.operation).toBe("intake-operation:abc");
    expect(newMemoryNoteProvenanceCodes(derived)).toEqual(["PROV_REF_MISSING", "PROV_DERIVED_NO_OBSERVATION", "PROV_DERIVED_UNKNOWN_CONTEXT"]);
    expect(memoryNoteProvenanceNotice(derived)).toEqual({ evidence_ref: "missing", provenance_ignored: [] });
  });

  it("reports the ref of a plain note as not stored and keeps the operation as its ref", () => {
    const plain = write({ text: proposalText({ header: `source: { kind: note, ref: "${EVIDENCE}" }` }) });
    const { content } = memoryNoteFormat(plain, startedAt, "[t]").insert(null);
    expect(content).toContain('ref: "intake-operation:abc"');
    expect(content).not.toContain(EVIDENCE);
    expect(memoryNoteProvenanceNotice(plain)).toEqual({ provenance_ignored: ["ref"] });
  });

  it("refuses a conclusion proposed as an edit of a note that is not derived, and keeps editing derived ones", async () => {
    const sha = "b".repeat(40);
    const plain = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content;
    const legacy = plain.replace(/^source: .*$/m, 'source: { channel: "import", ref: "mac:a.md" }');
    const derived = memoryNoteFormat(write({ text: proposalText({ header: DERIVED }) }), startedAt, "[t]").insert(null).content;
    const edit = memoryNoteFormat(write({ expectedVersion: sha, text: proposalText({ header: DERIVED }) }), new Date("2026-12-19T08:00:00Z"), "[t]");
    for (const content of [plain, legacy]) {
      expect(await edit.mayReplace!({ content, sha })).toMatchObject({ kind: "refused", message: expect.stringContaining("новой заметкой") });
    }
    expect(await edit.mayReplace!({ content: derived, sha })).toEqual({ kind: "ok" });
  });

  it.each([
    ["omits the kind", undefined], ["claims a plain note", "source: { kind: note }"],
  ])("refuses an edit that changes what a hot note shows at startup when the window %s", async (_case, header) => {
    const sha = "b".repeat(40);
    const warm = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content;
    const hot = warm.replace("horizon: warm", "horizon: hot");
    const legacyHot = hot.replace(/^source: .*$/m, 'source: { channel: "import", ref: "mac:a.md" }');
    const text = proposalText({ header, body: "Правка тела." });
    const check = (content: string, proposed: string) =>
      memoryNoteFormat(write({ expectedVersion: sha, text: proposed }), new Date("2026-12-19T08:00:00Z"), "[t]").mayReplace!({ content, sha });
    const changes = [
      text.replace(/^description: .*$/m, 'description: "Вывод под видом заметки"'),
      // The same slug, so the same file: only the text comparison sees the difference.
      text.replace(/^name: .*$/m, 'name: "Проверка записи: из окна!"'),
      text.replace("status: active", "status: archived"),
    ];
    for (const changed of changes) {
      expect(changed).not.toBe(text);
      for (const content of [hot, legacyHot]) {
        expect(await check(content, changed)).toMatchObject({ kind: "refused", message: expect.stringContaining("меняет сам владелец") });
      }
      expect(await check(warm, changed)).toEqual({ kind: "ok" });
    }
    expect(await check(hot, text)).toEqual({ kind: "ok" });
  });

  it("stores no evidence a window proposes on an edit and says so", () => {
    const created = memoryNoteFormat(write({ text: proposalText({ header: DERIVED }) }), startedAt, "[t]").insert(null).content;
    const edit = write({ expectedVersion: "b".repeat(40), text: proposalText({ header: 'source: { kind: note, ref: "mac:other.md" }' }) });
    const { content } = memoryNoteFormat(edit, new Date("2026-12-19T08:00:00.000Z"), "[t]").insert(created);
    expect(readPreviousNote(content)!.sourceLine).toBe(readPreviousNote(created)!.sourceLine);
    expect(memoryNoteProvenanceNotice(edit)).toEqual({ provenance_ignored: ["kind", "ref"] });
  });

  it("refuses to create over an existing file and to edit another version", async () => {
    const created = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content;
    const create = memoryNoteFormat(write(), new Date("2026-12-19T08:00:00Z"), "[t]");
    expect(await create.mayReplace!({ content: created, sha: "a".repeat(40) })).toMatchObject({ kind: "refused" });
    const edit = memoryNoteFormat(write({ expectedVersion: "b".repeat(40) }), new Date("2026-12-19T08:00:00Z"), "[t]");
    expect(await edit.mayReplace!({ content: created, sha: "a".repeat(40) })).toMatchObject({ kind: "refused", message: expect.stringContaining("версия владельца") });
    expect(await edit.mayCreate!()).toMatchObject({ kind: "refused" });
    expect(await edit.mayReplace!({ content: created, sha: "b".repeat(40) })).toEqual({ kind: "ok" });
  });

  it("keeps the owner's hot horizon, sensitivity and valid_from on an edit, and refuses unknown owner fields", async () => {
    const owner = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content
      .replace("horizon: warm", "horizon: hot").replace("sensitivity: internal", "sensitivity: public")
      .replace("valid_from: 2026-12-18", "valid_from: 2026-01-05");
    const edit = memoryNoteFormat(write({ expectedVersion: "b".repeat(40) }), new Date("2026-12-19T08:00:00.000Z"), "[t]");
    const content = edit.insert(owner).content;
    expect(content).toContain("horizon: hot\n");
    expect(content).toContain("sensitivity: public\n");
    expect(content).toContain("valid_from: 2026-01-05\n");
    const custom = owner.replace("owner: user", "owner: user\nreview_note: \"оставить\"");
    expect(await edit.mayReplace!({ content: custom, sha: "b".repeat(40) })).toMatchObject({ kind: "refused", message: expect.stringContaining("поля владельца") });
  });

  it.each([
    ["horizon", /^horizon: .*$/m, "horizon: Hot"], ["status", /^status: .*$/m, "status: actve"], ["id", /^id: .*$/m, 'id: "mem_123"'],
    ["author", /^author: .*\n/m, ""], ["created_at", /^created_at: .*\n/m, ""],
    ["null author", /^author: .*$/m, "author: null"], ["author on the next lines", /^author: .*$/m, "author: # owner\n  agent: owner-window\n  host: platform"],
    ["impossible created_at", /^created_at: .*$/m, "created_at: 2026-02-31T07:00:00.000Z"],
    ["author in braces over two lines", /^author: .*$/m, "author: { agent: owner-window,\n  host: platform }"],
    ["author whose braces open the next line", /^author: .*$/m, "author: {\n  agent: owner-window, host: platform }"],
  ])("does not edit a note whose %s is outside the format, and the startup section does not show it either", (_field, line, broken) => {
    const created = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content.replace("horizon: warm", "horizon: hot");
    const shown = (content: string) => previewStartupSection([{ name: memoryNotePath("x", NOTE_ID).slice("notes/".length), content, sha: "a".repeat(40) }], new Set());
    expect(readPreviousNote(created)).not.toBeNull();
    expect(shown(created)).toMatchObject({ notes: [expect.anything()], unreadable: 0 });
    const damaged = created.replace(line, broken);
    expect(damaged).not.toBe(created);
    expect(readPreviousNote(damaged)).toBeNull();
    expect(shown(damaged)).toMatchObject({ notes: [], unreadable: 1 });
  });

  it("refuses an edit of a note at the largest safe version before writing, and takes the version below it", async () => {
    const created = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content;
    const edit = memoryNoteFormat(write({ expectedVersion: "b".repeat(40) }), new Date("2026-12-19T08:00:00.000Z"), "[t]");
    const at = (version: number) => created.replace(/^version: .*$/m, `version: ${version}`);
    expect(await edit.mayReplace!({ content: at(Number.MAX_SAFE_INTEGER), sha: "b".repeat(40) }))
      .toMatchObject({ kind: "refused", message: expect.stringContaining("наибольший допустимый номер") });
    expect(await edit.mayReplace!({ content: at(Number.MAX_SAFE_INTEGER - 1), sha: "b".repeat(40) })).toEqual({ kind: "ok" });
    expect(readPreviousNote(edit.insert(at(Number.MAX_SAFE_INTEGER - 1)).content)).toMatchObject({ version: Number.MAX_SAFE_INTEGER });
    expect(() => edit.insert(at(Number.MAX_SAFE_INTEGER))).toThrow("largest safe version");
  });

  it("does not take a previous version whose created_at is not a timestamp", () => {
    const created = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content;
    expect(readPreviousNote(created.replace(/^created_at: .*$/m, 'created_at: "x\\nhorizon: hot"'))).toBeNull();
    expect(readPreviousNote(created.replace(/^created_at: .*$/m, "created_at: 2026-01-01 # c: d"))).toBeNull();
  });

  it("keeps id, created_at, author and the source line on an edit and raises the version", () => {
    const created = memoryNoteFormat(write(), startedAt, "[t]").insert(null).content;
    const editedText = proposalText({ body: "Уточнённый выдуманный факт." }).replace("horizon: warm", "horizon: cold");
    const edit = memoryNoteFormat(
      { ...write({ expectedVersion: "b".repeat(40), text: editedText }), channel: "platform-intake:bot", authorAgent: "bot-window" },
      new Date("2026-12-19T08:00:00.000Z"), "[t]");
    const content = edit.insert(created).content;
    const before = readPreviousNote(created)!;
    const after = readPreviousNote(content)!;
    expect(after).toMatchObject({
      id: before.id, createdAt: before.createdAt, authorLine: before.authorLine, sourceLine: before.sourceLine, version: 2, horizon: "cold",
    });
    expect(content).toContain("updated_at: 2026-12-19T08:00:00.000Z\n");
    expect(content).toContain("horizon: cold\n");
    expect(content.endsWith("Уточнённый выдуманный факт.\n")).toBe(true);
  });
});
