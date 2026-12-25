import { describe, expect, it } from "vitest";
import { extractPackFile, graphStatusFromCard, parseFrontmatter, stripTrailingComment } from "./concept-indexer.js";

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

describe("graphStatusFromCard", () => {
  it.each([
    ["moved", "deprecated"],
    ["deprecated", "deprecated"],
    ["Deprecated ", "deprecated"],
    ["superseded", "superseded"],
    ["active", "active"],
    ["draft", "active"],
    ["deprecated-interpretation", "active"],
    ["draft | active | deprecated", "active"],
    [undefined, "active"],
    [42, "active"],
  ])("maps card status %j to %s", (raw, expected) => {
    expect(graphStatusFromCard(raw)).toBe(expected);
  });
});

describe("extractPackFile status", () => {
  const card = (status: string) => ["---", "id: DP.RUNBOOK.001", 'name: "Runbook"', `status: ${status}`, "---", "", "# Runbook", "", "Text."].join("\n");

  it("gives the concept of a moved card the deprecated status and leaves its document node active", () => {
    const { concepts } = extractPackFile("PACK-digital-platform", "pack/a.md", card("moved   # перенесено"));
    const concept = concepts.find((c) => c.node_type === "concept")!;
    const artifact = concepts.find((c) => c.node_type === "artifact")!;
    expect(concept.status).toBe("deprecated");
    expect(artifact.status ?? "active").toBe("active");
  });

  it("keeps a draft card active", () => {
    const { concepts } = extractPackFile("PACK-digital-platform", "pack/a.md", card("draft"));
    expect(concepts.find((c) => c.node_type === "concept")!.status).toBe("active");
  });
});
