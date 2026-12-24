import { describe, expect, it } from "vitest";
import { parseFrontmatter, stripTrailingComment } from "./concept-indexer.js";

describe("stripTrailingComment", () => {
  it("drops a comment after whitespace", () => {
    expect(stripTrailingComment("DEP Extraction Method   # note")).toBe("DEP Extraction Method");
  });

  it("keeps a hash that is part of the value", () => {
    expect(stripTrailingComment("C#")).toBe("C#");
    expect(stripTrailingComment("issue#12")).toBe("issue#12");
  });

  it("keeps a hash inside a leading quoted string and drops the comment after it", () => {
    expect(stripTrailingComment('"Check # one" # note')).toBe('"Check # one"');
    expect(stripTrailingComment("'a # b'")).toBe("'a # b'");
  });
});

describe("parseFrontmatter", () => {
  it("reads values the way YAML does when a line carries a trailing comment", () => {
    const card = [
      "---",
      "id: DP.METHOD.053",
      "name_en: DEP Extraction Method   # английское имя не менялось",
      'summary: "Проверка # внутри кавычек" # заметка',
      "related:",
      "  uses: [DP.M.1, DP.M.2] # связи",
      "aliases:",
      "  - Первый # заметка",
      "---",
      "# Заголовок",
    ].join("\n");
    const { meta } = parseFrontmatter(card);
    expect(meta.name_en).toBe("DEP Extraction Method");
    expect(meta.summary).toBe("Проверка # внутри кавычек");
    expect(meta.related).toEqual({ uses: ["DP.M.1", "DP.M.2"] });
    expect(meta.aliases).toEqual(["Первый"]);
  });
});
