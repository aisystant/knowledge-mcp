// Direct reading of the memory note test store (WP-589 F29, I-50).
import { describe, expect, it } from "vitest";
import { previewStartupSection as preview, reviewStoredNote } from "./memory-note-read.js";
import { NOTE_ID, storedNoteText } from "../test-support/memory-note-fixtures.js";

/** Fictional files named by the fictional id, whose sha is their position, so a test can accept one of them. */
const shaOf = (index: number) => String(index).padStart(40, "0");
const previewStartupSection = (files: string[], accepted: number[] = []) =>
  preview(files.map((content, index) => ({ name: `note--${NOTE_ID}.md`, content, sha: shaOf(index) })), new Set(accepted.map(shaOf)));
const NO_CONCLUSIONS = { notes: [], omitted: 0, identifiers_found: 0 };

const LEGACY = '{ channel: "import", ref: "tsekh-1:lessons_x.md" }';
const PLAIN = '{ channel: "platform-intake:window", ref: "intake-operation:abc", kind: "note" }';

describe("reviewStoredNote", () => {
  it("gives a note written before the rule its full diagnosis and marks it legacy", () => {
    expect(reviewStoredNote(storedNoteText({ source: LEGACY, version: 2 }), NOTE_ID)).toEqual({
      version: 2, legacy: true, kind: "unknown", under_review: false, provenance_codes: ["PROV_KIND_INVALID", "PROV_SESSION_MISSING", "PROV_WP_MISSING"],
    });
  });

  it("diagnoses the stored derived note, operation key included", () => {
    const gap = '{ status: "unknown", why: "x" }';
    const source = `{ channel: "c", ref: "r", kind: "derived", observation: { executor: "a", role: "b", method: "c" }, ` +
      `context_gaps: { session: ${gap}, wp: ${gap} }, operation: "intake-operation:abc" }`;
    expect(reviewStoredNote(storedNoteText({ source }), NOTE_ID)).toEqual({
      version: 1, legacy: false, kind: "derived", under_review: true, stored_evidence: "present", provenance_codes: ["PROV_DERIVED_UNKNOWN_CONTEXT"],
    });
  });

  it("says that an older write named its own operation instead of the evidence", () => {
    const source = '{ channel: "c", ref: "intake-operation:abc", kind: "derived" }';
    expect(reviewStoredNote(storedNoteText({ source }), NOTE_ID)).toMatchObject({ stored_evidence: "missing" });
  });

  it("reviews a derived note with a multi-line description, which counts as under review", () => {
    const text = storedNoteText({ source: '{ channel: "c", ref: "r", kind: "derived" }', description: "строка\nвторая" });
    expect(reviewStoredNote(text, NOTE_ID)).toMatchObject({ kind: "derived", under_review: true });
    expect(previewStartupSection([text])).toMatchObject({ under_review: 1, unreadable: 0 });
  });

  it.each([
    ["another note's id", storedNoteText({ source: PLAIN }).replace(NOTE_ID, "mem_01M9GDD11C4H976P6ZR942YMD3")],
    ["an unreadable source", storedNoteText({ source: "channel: import" })],
    ["a version number of zero", storedNoteText({ source: PLAIN, version: 0 })],
    ["a negative version number", storedNoteText({ source: PLAIN, version: -1 })],
    ["a version 1 header", storedNoteText({ source: PLAIN }).replace("schema_version: 2", "schema_version: 1")],
  ])("does not review %s", (_case, text) => expect(reviewStoredNote(text, NOTE_ID)).toBeNull());
});

describe("previewStartupSection", () => {
  it.each([
    ["an empty id", `id: ${NOTE_ID}`, 'id: ""'], ["a malformed id", NOTE_ID, "mem_123"], ["no id", `id: ${NOTE_ID}\n`, ""],
    ["an unknown horizon", "horizon: hot", "horizon: Hot"], ["an unknown status", "status: active", "status: actve"],
    ["a null status", "status: active", "status: null"], ["an empty status", "status: active", 'status: ""'],
    ["no author", /^author: .*\n/m, ""], ["no created_at", /^created_at: .*\n/m, ""], ["a created_at that is not a timestamp", /^created_at: .*$/m, "created_at: вчера"],
    ["an impossible created_at", /^created_at: .*$/m, "created_at: 2026-02-31T07:00:00.000Z"], ["a null author", /^author: .*$/m, "author: null"],
    ["an author on the next lines", /^author: .*$/m, "author: # owner\n  agent: test-window\n  host: platform"],
    ["an author without a host", /^author: .*$/m, 'author: { agent: "test-window" }'],
    ["an author in braces over two lines", /^author: .*$/m, "author: { agent: test-window,\n  host: platform }"],
    ["an author whose braces open the next line", /^author: .*$/m, "author: {\n  agent: test-window, host: platform }"],
    ["an author whose agent holds a line break", /^author: .*$/m, 'author: { agent: "test\\nwindow", host: platform }'],
    ["an author whose host holds a control character", /^author: .*$/m, 'author: { agent: test-window, host: "plat\\u0007form" }'],
  ])("counts a hot note with %s as unreadable instead of showing or silently skipping it", (_case, valid, broken) => {
    const text = storedNoteText({ source: PLAIN });
    expect(text).toMatch(valid);
    expect(previewStartupSection([text])).toMatchObject({ notes: [expect.anything()], unreadable: 0 });
    expect(previewStartupSection([text.replace(valid, broken)])).toMatchObject({ notes: [], unreadable: 1 });
  });

  it.each([["no id", "fixture.md"], ["another id", "note--mem_01M9GDD11C4H976P6ZR942YMD3.md"], ["no separator", `${NOTE_ID}.md`]])(
    "counts a hot note as unreadable when its file name carries %s", (_case, name) => {
      expect(preview([{ name, content: storedNoteText({ source: PLAIN }), sha: shaOf(0) }], new Set())).toMatchObject({ notes: [], unreadable: 1 });
    });

  it("outputs plain and legacy hot notes as name and description only", () => {
    const result = previewStartupSection([
      storedNoteText({ source: PLAIN, name: "Обычная", description: "Контроль" }),
      storedNoteText({ source: LEGACY, name: "Старая", description: "До правила" }),
      storedNoteText({ source: PLAIN, name: "Тёплая", horizon: "warm" }),
      storedNoteText({ source: PLAIN, name: "Снятая", status: "archived" }),
      storedNoteText({ source: PLAIN, name: "Без статуса" }).replace("status: active\n", ""),
    ]);
    expect(result).toEqual({
      notes: [{ name: "Обычная", description: "Контроль" }, { name: "Старая", description: "До правила" }],
      omitted: 0, identifiers_found: 0, under_review: 0, unreadable: 0, accepted_conclusions: NO_CONCLUSIONS,
    });
  });

  it.each([
    ["derived with gaps", '{ channel: "c", ref: "r", kind: "derived", context_gaps: { wp: { status: "unknown", why: "x" } } }'],
    ["derived without any context", '{ channel: "c", ref: "r", kind: "derived" }'],
    ["an unknown kind", '{ channel: "c", ref: "r", kind: "Derived" }'],
    ["a new-rule note without a kind", '{ channel: "c", ref: "r", session: "2026-12-11-20-x" }'],
    ["derived claiming acceptance", '{ channel: "c", ref: "r", kind: "derived", versionAccepted: "true" }'],
  ])("withholds and counts %s", (_case, source) => {
    expect(previewStartupSection([storedNoteText({ source })])).toEqual({ notes: [], omitted: 0, identifiers_found: 0, under_review: 1, unreadable: 0, accepted_conclusions: NO_CONCLUSIONS });
  });

  it("drops a whole note whose name or description carries an internal identifier", () => {
    const result = previewStartupSection([
      storedNoteText({ source: PLAIN, name: "Решение РП-73" }),
      storedNoteText({ source: PLAIN, name: "Адрес", description: "См. toy-host:folder/inner/example.md" }),
      storedNoteText({ source: PLAIN, description: "строка\nвторая" }),
    ]);
    expect(result).toEqual({ notes: [], omitted: 0, identifiers_found: 2, under_review: 0, unreadable: 1, accepted_conclusions: NO_CONCLUSIONS });
  });

  it("counts what did not fit the budget without naming it", () => {
    const long = "д".repeat(4000);
    const result = previewStartupSection(["Первая", "Вторая"].map(name => storedNoteText({ source: PLAIN, name, description: long })));
    expect(result.notes.map(note => note.name)).toEqual(["Первая"]);
    expect(result.omitted).toBe(1);
  });

  it("outputs a conclusion only when this exact version is accepted, the hot one also in the startup section", () => {
    const derived = (name: string, horizon: string, status = "active") =>
      storedNoteText({ source: '{ channel: "c", ref: "r", kind: "derived" }', name, horizon, status });
    const files = [derived("Горячий", "hot"), derived("Тёплый", "warm"), derived("Снятый", "warm", "archived"), derived("Вывод РП-73", "hot"), derived("Ждёт", "hot")];
    expect(previewStartupSection(files, [0, 1, 2, 3])).toEqual({
      notes: [{ name: "Горячий", description: "Выдуманное описание" }], omitted: 0, identifiers_found: 1, under_review: 1, unreadable: 0,
      accepted_conclusions: { omitted: 0, identifiers_found: 1, notes: ["Горячий", "Тёплый"].map(name => ({ name, description: "Выдуманное описание" })) },
    });
  });

  it("keeps the list of accepted conclusions within the budget", () => {
    const long = ["Первый", "Второй"].map(name => storedNoteText({
      source: '{ channel: "c", ref: "r", kind: "derived" }', name, horizon: "warm", description: "д".repeat(4000),
    }));
    const { accepted_conclusions: listed } = previewStartupSection(long, [0, 1]);
    expect(listed.notes.map(note => note.name)).toEqual(["Первый"]);
    expect(listed.omitted).toBe(1);
  });

  it("never treats an unreadable kind as accepted", () => {
    const unknown = storedNoteText({ source: '{ channel: "c", ref: "r", kind: "Derived" }' });
    expect(previewStartupSection([unknown], [0])).toMatchObject({ notes: [], under_review: 1, accepted_conclusions: NO_CONCLUSIONS });
    expect(reviewStoredNote(unknown, NOTE_ID, true)).toMatchObject({ kind: "unknown", under_review: true });
  });
});
