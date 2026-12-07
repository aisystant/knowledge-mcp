import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildNoteBlock, extractNoteTitle, findNoteInsertPosition, findNoteOperation, formatNoteLines,
  insertNoteBlock, newNotesFileContent, noteBlockHash, noteMarker, noteMarkerId, removeNoteBlock,
} from "./notes-format.js";

// Golden values produced by running the bot's own functions (aisystant/aist_bot, origin/pilot,
// clients/github_api.py) on the same inputs, 07.12.2026 — see the PR description for the harness.
interface Golden {
  cases: Array<{ text: string; label: string | null; title: [string, string]; lines: string[]; hash: string }>;
  files: string[];
  positions: number[];
}
const golden = JSON.parse(readFileSync(new URL("../test-support/notes-bot-golden.json", import.meta.url), "utf8")) as Golden;
const AT = new Date("2026-12-07T05:04:00Z"); // 08:04 in Moscow
const MARKER = "a".repeat(32);

describe("note format parity with the Telegram bot", () => {
  it.each(golden.cases)("title, lines and block hash match the bot for %#", async c => {
    const { title, body } = extractNoteTitle(c.text);
    expect([title, body]).toEqual(c.title);
    const lines = formatNoteLines(c.text, AT, c.label);
    expect(lines).toEqual(c.lines);
    expect(await noteBlockHash(buildNoteBlock(MARKER, lines).slice(0, -1))).toBe(c.hash);
  });

  it.each(golden.files.map((file, i) => [file, golden.positions[i]] as const))(
    "insert position matches the bot for file %#", (file, position) => {
      expect(findNoteInsertPosition(file.split("\n"))).toBe(position);
    });
});

describe("note blocks in a file", () => {
  it("inserts under the heading and blockquote, before the first older note", () => {
    const file = "# Fleeting Notes\n\n> описание\n\n---\n\nстарая";
    const block = buildNoteBlock(MARKER, formatNoteLines("Новая мысль.", AT));
    const updated = insertNoteBlock(file, block).split("\n");
    expect(updated.slice(0, 4)).toEqual(["# Fleeting Notes", "", "> описание", ""]);
    expect(updated[4]).toBe(noteMarker(MARKER, "start"));
    expect(updated.at(-1)).toBe("старая");
  });

  it("creates the bot's inbox header for a missing file, dated in the given zone", () => {
    const block = buildNoteBlock(MARKER, formatNoteLines("x", AT));
    const content = newNotesFileContent(block, new Date("2026-12-07T22:30:00Z"), "Europe/Moscow");
    expect(content.startsWith("---\ntype: inbox\nstatus: active\nupdated: 2026-12-08\n---\n\n# Fleeting Notes\n\n")).toBe(true);
    expect(findNoteOperation(content.split("\n"), MARKER)).not.toBeNull();
  });

  it("refuses partial or duplicated markers instead of guessing", () => {
    const start = noteMarker(MARKER, "start");
    const end = noteMarker(MARKER, "end");
    expect(findNoteOperation([start, "x"], MARKER)).toBeNull();
    expect(findNoteOperation([start, start, end], MARKER)).toBeNull();
    expect(findNoteOperation([end, start], MARKER)).toBeNull();
    expect(findNoteOperation(["a", start, "x", end], MARKER)).toEqual({ start: 1, end: 4 });
  });

  it("removes an unchanged block with its blank line and refuses an edited one", async () => {
    const block = buildNoteBlock(MARKER, formatNoteLines("Удалить меня.", AT));
    const hash = await noteBlockHash(block.slice(0, -1));
    const file = insertNoteBlock("# Notes\n\nстарое", block);
    const removed = await removeNoteBlock(file, MARKER, hash);
    expect(removed).toEqual({ kind: "removed", content: "# Notes\n\nстарое" });
    const edited = file.replace("Удалить меня.", "Удалить меня!");
    expect((await removeNoteBlock(edited, MARKER, hash)).kind).toBe("edited");
    expect((await removeNoteBlock("# Notes", MARKER, hash)).kind).toBe("not_found");
  });

  it("derives a 32-hex marker id that hides the caller's operation id", async () => {
    const id = await noteMarkerId("user-1", "tg:1:123456789:42");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toContain("123456789");
    expect(await noteMarkerId("user-2", "tg:1:123456789:42")).not.toBe(id);
  });
});
