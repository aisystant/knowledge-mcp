import { describe, it, expect } from "vitest";
import {
  normalizePatternId,
  patternHeadingRegex,
  patternSectionRegex,
  patternTitle,
  patternPage,
  encodePatternCursor,
  decodePatternCursor,
  nearestPatternIds,
  patternIdsInContent,
  endsInsideFence,
  isPageBoundary,
  NEXT_CHUNK_REGEX,
  PATTERN_PAGE_CHARS,
} from "./pattern-section.js";

describe("normalizePatternId", () => {
  it("keeps plain, nested, DPF and reference ids", () => {
    expect(normalizePatternId("A.1")).toBe("A.1");
    expect(normalizePatternId("E.11.PUR")).toBe("E.11.PUR");
    expect(normalizePatternId("OPS.10.2")).toBe("OPS.10.2");
    expect(normalizePatternId("FPF.Reference:12")).toBe("FPF.Reference:12");
  });

  it("strips whitespace, backticks and a copied trailing dash", () => {
    expect(normalizePatternId("  C.11.DBR ")).toBe("C.11.DBR");
    expect(normalizePatternId("`ADM.6`")).toBe("ADM.6");
    expect(normalizePatternId("A.2.9 —")).toBe("A.2.9");
    expect(normalizePatternId("E.13 -")).toBe("E.13");
  });

  it("rejects anything that is not an id shape", () => {
    expect(normalizePatternId("")).toBeNull();
    expect(normalizePatternId(42)).toBeNull();
    expect(normalizePatternId("A.1 - Holonic")).toBeNull();
    expect(normalizePatternId("A.%")).toBeNull();
    expect(normalizePatternId("A..1")).toBeNull();
    expect(normalizePatternId("x".repeat(65))).toBeNull();
  });
});

describe("pattern regexes", () => {
  const section = (text: string, id: string) => text.match(new RegExp(patternSectionRegex(id)))?.[1] ?? null;

  it("requires the separator right after the id, so A.1 never matches A.1.1 or A.10", () => {
    const text = "## A.1.1 - Child\nx\n## A.10 - Ten\ny\n## A.1 - Holon\nz\n";
    expect(section(text, "A.1")).toBe("## A.1 - Holon\nz\n");
    expect(section(text, "A.1.1")).toBe("## A.1.1 - Child\nx\n");
    expect(section(text, "A.10")).toBe("## A.10 - Ten\ny\n");
  });

  it("ends before the next level-2 heading but keeps level-3 headings and the last line", () => {
    const text = "intro\n## E.10 - Long\n### E.10:1 - Sub\nbody\n## Start here\nnot it";
    expect(section(text, "E.10")).toBe("## E.10 - Long\n### E.10:1 - Sub\nbody\n");
    expect(section("## X.1 - Last\nend without newline", "X.1")).toBe("## X.1 - Last\nend without newline");
  });

  it("covers the em dash and en dash heading variants", () => {
    expect(section("\n## A.2.9 \u2014 `U.SpeechAct`\nx", "A.2.9")).toBe("## A.2.9 \u2014 `U.SpeechAct`\nx");
    expect(new RegExp(patternHeadingRegex("A.2.9")).test("\n## A.2.9 \u2013 x")).toBe(true);
  });

  it("treats the dot in an id literally", () => {
    expect(section("## A01 - Not a dot\nx", "A.1")).toBeNull();
    expect(new RegExp(patternHeadingRegex("A.1")).test("## AX1 - x")).toBe(false);
  });
});

describe("patternTitle", () => {
  it("returns the heading text after the id and separator", () => {
    expect(patternTitle("## E.11.PUR - Purpose Lens\nbody", "E.11.PUR")).toBe("Purpose Lens");
    expect(patternTitle("## A.2.9 — `U.SpeechAct` — Work\nbody", "A.2.9")).toBe("`U.SpeechAct` — Work");
  });
});

describe("patternPage", () => {
  it("returns a short text whole with no next offset", () => {
    expect(patternPage("short", 0)).toEqual({ content: "short", offset: 0, nextOffset: null });
  });

  it("cuts at the last blank line inside the window", () => {
    const text = `${"a".repeat(30)}\n\n${"b".repeat(30)}\n\n${"c".repeat(30)}`;
    const page = patternPage(text, 0, 70);
    expect(page.content).toBe(`${"a".repeat(30)}\n\n${"b".repeat(30)}\n\n`);
    expect(page.nextOffset).toBe(64);
    expect(patternPage(text, 64, 70)).toEqual({ content: "c".repeat(30), offset: 64, nextOffset: null });
  });

  it("falls back to a line break for one paragraph longer than the window", () => {
    const text = `${"a".repeat(40)}\n${"b".repeat(40)}\n${"c".repeat(40)}`;
    const page = patternPage(text, 0, 90);
    expect(page.content).toBe(`${"a".repeat(40)}\n${"b".repeat(40)}\n`);
  });

  it("cuts a single overlong line at the window edge without splitting a surrogate pair", () => {
    const text = `${"a".repeat(9)}\u{1F600}${"b".repeat(20)}`;
    const page = patternPage(text, 0, 10);
    expect(page.content).toBe("a".repeat(9));
    expect(page.nextOffset).toBe(9);
  });

  it("reassembles the exact text from pages and every page fits the budget", () => {
    const paragraph = (n: number) => `${"word ".repeat(n)}\n\n`;
    const text = Array.from({ length: 300 }, (_, i) => paragraph(50 + (i % 400))).join("") + "x".repeat(PATTERN_PAGE_CHARS + 5);
    let offset: number | null = 0;
    let rebuilt = "";
    let pages = 0;
    while (offset !== null) {
      const page = patternPage(text, offset);
      expect(page.content.length).toBeLessThanOrEqual(PATTERN_PAGE_CHARS);
      expect(page.content.length).toBeGreaterThan(0);
      rebuilt += page.content;
      offset = page.nextOffset;
      pages++;
    }
    expect(rebuilt).toBe(text);
    expect(pages).toBeGreaterThan(2);
  });

  it("rejects an offset outside the text", () => {
    expect(() => patternPage("abc", 4)).toThrow(RangeError);
  });
});

describe("pattern cursor", () => {
  const cursor = { patternId: "E.10", filename: "FPF-Spec.md", revision: "abc123", offset: 39_000 };

  it("round-trips", () => {
    expect(decodePatternCursor(encodePatternCursor(cursor))).toEqual(cursor);
  });

  it("round-trips the source when one is present", () => {
    const sourced = { ...cursor, source: "source-a" };
    expect(decodePatternCursor(encodePatternCursor(sourced))).toEqual(sourced);
  });

  it("round-trips a non-ASCII filename", () => {
    const named = { ...cursor, filename: "DPFs/Метод.md" };
    expect(decodePatternCursor(encodePatternCursor(named))).toEqual(named);
  });

  it("rejects foreign or malformed cursors (an edited offset is checked by isPageBoundary)", () => {
    expect(decodePatternCursor("start")).toBeNull();
    expect(decodePatternCursor("")).toBeNull();
    expect(decodePatternCursor(encodePatternCursor({ ...cursor, offset: 0 }))).toBeNull();
    expect(decodePatternCursor(encodePatternCursor({ ...cursor, offset: 2 ** 53 }))).toBeNull();
    expect(decodePatternCursor(encodePatternCursor({ ...cursor, patternId: "A.%" }))).toBeNull();
    const wrongVersion = btoa(JSON.stringify({ v: 2, p: "A.1", f: "x", r: "y", o: 5 }));
    expect(decodePatternCursor(wrongVersion)).toBeNull();
  });
});

describe("nearestPatternIds", () => {
  const known = ["A.1", "A.1.1", "A.10", "A.2", "E.11", "E.11.PUR", "E.13", "C.11.DBR"];

  it("puts a case-insensitive match first", () => {
    expect(nearestPatternIds("e.11.pur", known)[0]).toBe("E.11.PUR");
  });

  it("prefers ids sharing more leading segments", () => {
    expect(nearestPatternIds("A.1.7", known).slice(0, 2)).toEqual(["A.1", "A.1.1"]);
    expect(new Set(nearestPatternIds("E.11.XYZ", known).slice(0, 2))).toEqual(new Set(["E.11", "E.11.PUR"]));
  });

  it("returns at most the limit and nothing for an unrelated id", () => {
    expect(nearestPatternIds("A.9", known, 3)).toHaveLength(3);
    expect(nearestPatternIds("ZZZ", known)).toEqual([]);
  });
});

describe("patternIdsInContent", () => {
  it("lists heading ids with every separator and skips non-pattern headings", () => {
    const content = "## A.1 - One\n## Start here\n## A.2.9 — Two\n### A.3 - sub\n## FPF.Reference:End\n## OPS.10.2 – Three";
    expect(patternIdsInContent(content)).toEqual(["A.1", "A.2.9", "OPS.10.2"]);
  });
});

describe("endsInsideFence", () => {
  it("tracks backtick and tilde fences with CommonMark closers", () => {
    expect(endsInsideFence("a\n```text\n## X - y\n")).toBe(true);
    expect(endsInsideFence("a\n```text\n## X - y\n```\nb\n")).toBe(false);
    expect(endsInsideFence("~~~\n```\n")).toBe(true); // a backtick line does not close a tilde fence
    expect(endsInsideFence("````\n```\n")).toBe(true); // a shorter closer does not close
    expect(endsInsideFence("```js\n```js\n")).toBe(true); // a closer carries no info string
    expect(endsInsideFence("    ```\n")).toBe(false); // four spaces: indented code, not a fence
    expect(endsInsideFence("```\nx\n``` \t\n")).toBe(false); // trailing spaces and tabs still close
    expect(endsInsideFence("```js`inline`\n## A - b\n")).toBe(false); // backtick in info string: not a fence
  });
});

describe("NEXT_CHUNK_REGEX", () => {
  it("takes one heading chunk and stops before the next level-2 heading", () => {
    const rest = "## <Code>.Reference:<n> - <Title>\n```\nafter\n## Next - pattern\nx";
    expect(rest.match(new RegExp(NEXT_CHUNK_REGEX))?.[1]).toBe("## <Code>.Reference:<n> - <Title>\n```\nafter\n");
  });
});

describe("isPageBoundary", () => {
  const text = `${"a".repeat(30)}\n\n${"b".repeat(30)}\n\n${"c".repeat(30)}`;
  it("accepts only offsets where a canonical page starts", () => {
    expect(isPageBoundary(text, 0, 70)).toBe(true);
    expect(isPageBoundary(text, 64, 70)).toBe(true);
    expect(isPageBoundary(text, 10, 70)).toBe(false);
    expect(isPageBoundary(text, 65, 70)).toBe(false);
  });
});
