// Work product mailbox format (WP-589 D18 stage 2): entries the governance script wp-inbox.sh parses.
//
// The parse check runs the real script when it is reachable: set WP_INBOX_SH to its path
// (IWE root: scripts/wp-inbox.sh); otherwise only the pure checks run.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { noteBlockHash } from "./notes-format.js";
import {
  appendWpInboxEntry, foldWpInboxText, isSameWpInboxEntry, locateWpInboxEntry, newWpInboxFileHeader, nextWpInboxNumber,
  removeWpInboxEntry, wpInboxDate, wpInboxDeliveryId, wpInboxEntryLines, wpInboxFormat, wpInboxNumber, type WpInboxEntryInput,
} from "./wp-inbox-format.js";

const MARKER = "0123456789abcdef0123456789abcdef";
const INPUT: WpInboxEntryInput = {
  markerId: MARKER, text: "Строка один\n## И-99 · 2026-01-01 · из подделки · новое\r\n\tтри   пробела",
  route: "window", startedAt: new Date("2026-12-13T22:30:00Z"), timeZone: "Europe/Moscow",
};
const WP_INBOX_SH = process.env.WP_INBOX_SH ?? "";

function checkText(text: string): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync("bash", [WP_INBOX_SH, "check-text"], { input: text, encoding: "utf8" });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("wp inbox format: pure parts", () => {
  it("reads the work product number only from the mailbox path", () => {
    expect(wpInboxNumber("inbox/WP-589/INBOX.md")).toBe(589);
    expect(wpInboxNumber("inbox/WP-034/INBOX.md")).toBe(34);
    expect(["0", "000", "01", "0589"].map(number => wpInboxNumber(`inbox/WP-${number}/INBOX.md`))).toEqual([null, null, null, null]);
    expect(wpInboxNumber("inbox/notes.md")).toBeNull();
  });

  it("folds the text like the script's one_line, so no line of it can become a header", () => {
    expect(foldWpInboxText(INPUT.text)).toBe("Строка один ## И-99 · 2026-01-01 · из подделки · новое три пробела");
    expect(foldWpInboxText("## заголовок")).toBe("# заголовок");
  });

  it("folds rare line breaks too: VT, FF, NEL, U+2028, U+2029", () => {
    expect(foldWpInboxText("а\vб\fв\u0085г\u2028д\u2029е")).toBe("а б в г д е");
    const [, , summary] = wpInboxEntryLines(1, { ...INPUT, text: "один\u2028## И-5 · подделка" });
    expect(summary).toBe("Выжимка: один ## И-5 · подделка");
  });

  it("an id quoted in another entry's text blocks neither reconciliation nor undo of the real entry", async () => {
    const entryA = wpInboxEntryLines(1, INPUT);
    const textB = `ссылка на ${wpInboxDeliveryId(MARKER)} и даже Доставка: ${wpInboxDeliveryId(MARKER)}`;
    const entryB = wpInboxEntryLines(2, { ...INPUT, markerId: "f".repeat(32), text: textB });
    const before = newWpInboxFileHeader(589);
    const content = appendWpInboxEntry(appendWpInboxEntry(before, entryA), entryB);
    expect(locateWpInboxEntry(content.split("\n"), MARKER)).toEqual({ kind: "found", entry: entryA });
    expect(await removeWpInboxEntry(content, MARKER, await noteBlockHash(entryA)))
      .toEqual({ kind: "removed", content: appendWpInboxEntry(before, entryB) });
  });

  it("dates the entry in the person's zone and builds the four lines", () => {
    expect(wpInboxDate(INPUT.startedAt, "Europe/Moscow")).toBe("2026-12-14");
    expect(wpInboxEntryLines(4, INPUT)).toEqual([
      "## И-4 · 2026-12-14 · из окна, платформа · новое",
      "Указатель: полный текст — в выжимке (запись из окна через платформу)",
      `Выжимка: ${foldWpInboxText(INPUT.text)}`,
      `Доставка: ${wpInboxDeliveryId(MARKER)}`,
    ]);
    expect(wpInboxDeliveryId(MARKER)).toMatch(/^[A-Za-z0-9._:-]{1,80}$/);
    // Unknown route: no specific window is claimed.
    expect(wpInboxEntryLines(4, { ...INPUT, route: null })[0]).toBe("## И-4 · 2026-12-14 · из окна, платформа · новое");
  });

  it("numbers after the largest entry, CRLF included", () => {
    expect(nextWpInboxNumber(["# Входящие РП-1", "## И-2 · x", "## И-10 · y\r", "## И-x · z"])).toBe(11);
    expect(nextWpInboxNumber(newWpInboxFileHeader(1).split("\n"))).toBe(1);
  });

  it("finds the entry by its delivery line and never guesses a repeated or edited one", () => {
    const entry = wpInboxEntryLines(2, INPUT);
    const content = appendWpInboxEntry(newWpInboxFileHeader(589), entry);
    expect(locateWpInboxEntry(content.split("\n"), MARKER)).toEqual({ kind: "found", entry });
    expect(locateWpInboxEntry(content.split("\n"), "f".repeat(32))).toEqual({ kind: "none" });
    expect(locateWpInboxEntry(appendWpInboxEntry(content, entry).split("\n"), MARKER)).toEqual({ kind: "damaged" });
    expect(locateWpInboxEntry(content.replace(`Доставка: ${wpInboxDeliveryId(MARKER)}`, `Доставка: ${wpInboxDeliveryId(MARKER)} (правка)`)
      .split("\n"), MARKER)).toEqual({ kind: "damaged" });
  });

  it("treats a processed entry as the same write, an entry with other text as not", () => {
    const entry = wpInboxEntryLines(2, INPUT);
    expect(isSameWpInboxEntry(entry, INPUT)).toBe(true);
    const processed = [entry[0].replace(/новое$/, "учтено"), "Учтено: сессия", ...entry.slice(1)];
    expect(isSameWpInboxEntry(processed, INPUT)).toBe(true);
    expect(isSameWpInboxEntry(entry, { ...INPUT, text: "другое" })).toBe(false);
  });

  it("removes the unchanged entry of a CRLF mailbox and restores the file", async () => {
    const before = newWpInboxFileHeader(5).replace(/\n/g, "\r\n");
    const entry = wpInboxEntryLines(1, INPUT);
    const after = appendWpInboxEntry(before, entry);
    expect(after.endsWith(`Доставка: ${wpInboxDeliveryId(MARKER)}\r\n`)).toBe(true);
    expect(await removeWpInboxEntry(after, MARKER, "0".repeat(12))).toEqual({ kind: "edited" });
    expect(await removeWpInboxEntry(after, MARKER, await noteBlockHash(entry))).toEqual({ kind: "removed", content: before });
  });

  it("builds a new mailbox with its header when the file is missing", () => {
    const { content, entry } = wpInboxFormat("inbox/WP-7/INBOX.md", INPUT).insert(null);
    expect(content).toBe(`${newWpInboxFileHeader(7)}\n${entry.join("\n")}\n`);
    expect(() => wpInboxFormat("inbox/notes.md", INPUT)).toThrow();
  });
});

describe.skipIf(!WP_INBOX_SH || !existsSync(WP_INBOX_SH))("wp inbox format: parsed by wp-inbox.sh check-text", () => {
  it("a new mailbox and an appended entry are parsed; the folded text forges no header", () => {
    const format = wpInboxFormat("inbox/WP-589/INBOX.md", INPUT);
    const created = format.insert(null).content;
    const appended = wpInboxFormat("inbox/WP-589/INBOX.md", { ...INPUT, markerId: "f".repeat(32), route: "siri" }).insert(created).content;
    const result = checkText(appended);
    // Exit 1 = «новое» entries found (0 none, 2 an unparseable header).
    expect(result).toMatchObject({ status: 1, stderr: "" });
    expect(result.stdout.trim().split("\n")).toEqual([
      "## И-1 · 2026-12-14 · из окна, платформа · новое",
      "## И-2 · 2026-12-14 · из Siri, платформа · новое",
    ]);
  });
});
