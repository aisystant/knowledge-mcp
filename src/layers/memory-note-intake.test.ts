// The memory note test path (WP-589 F29, I-48): switch parsing, the computer's slug rule, the
// proposal check and the note the platform builds. Write scenarios are in intake-tool.test.ts.
import { describe, expect, it, vi } from "vitest";
import {
  memoryNoteFormat, memoryNotePath, memoryNoteSlug, memoryNoteTestTarget, parseMemoryNoteProposal, parseMemoryNoteTestTargets,
  readPreviousNote, type MemoryNoteProposal,
} from "./memory-note-intake.js";
import { parseMemorySource } from "./memory-provenance.js";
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
    channel: "platform-intake:window", ref: "intake-operation:abc", authorAgent: "window-window",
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
