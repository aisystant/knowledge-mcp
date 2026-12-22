/** WP-608 F35 (K1): get_document(pattern_id) request handling with a stubbed database. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleMcpRequest, TOOLS } from "./index.js";
import type { Env } from "./index.js";
import { encodePatternCursor } from "./pattern-section.js";
import { licenseFooter } from "./source-licenses.js";
import { withUserContext } from "./rls.js";

const queries: unknown[][] = [];
const queryTexts: string[] = [];
let queued: unknown[][] = [];

vi.mock("./rls.js", () => ({
  createRequestPool: vi.fn(() => ({ end: async () => undefined })),
  withUserContext: vi.fn(async (_dsn: string, _userId: unknown, fn: (sql: unknown) => Promise<unknown>) => {
    const sql: any = (_strings: TemplateStringsArray, ...values: unknown[]) => {
      queryTexts.push(_strings.join("?"));
      queries.push(values);
      return Promise.resolve(queued.shift() ?? []);
    };
    sql.unsafe = (value: string) => value;
    return fn(sql);
  }),
}));

const env = { KNOWLEDGE_DATABASE_URL: "postgres://example" } as Env;

async function getDocument(args: Record<string, unknown>) {
  const response = await handleMcpRequest({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_document", arguments: args } }, env);
  const result = response.result as { content: { text: string }[]; isError?: boolean; error_code?: string };
  let body: any = result.content[0].text;
  try { body = JSON.parse(body); } catch { /* plain document text */ }
  return { isError: result.isError === true, errorCode: result.error_code, body };
}

const section = (id: string, body: string) => `## ${id} - Title of ${id}\n${body}\n`;

beforeEach(() => {
  queries.length = 0;
  queryTexts.length = 0;
  queued = [];
  vi.mocked(withUserContext).mockClear();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("get_document(pattern_id) arguments", () => {
  it.each([
    [{ pattern_id: "A.%" }, "invalid_pattern_id"],
    [{ pattern_id: "A.1", format: "headings" }, "invalid_argument"],
    [{ pattern_id: "A.1", source: "not-a-platform-source" }, "pattern_id_source_unsupported"],
    [{ pattern_id: "A.1", include_sha: true }, "invalid_argument"],
    [{ pattern_id: "A.1", ref: "main" }, "invalid_argument"],
    [{ pattern_id: "A.1", cursor: "start" }, "invalid_cursor"],
    [{ pattern_id: "A.1", cursor: encodePatternCursor({ patternId: "A.2", filename: "FPF-Spec.md", revision: "r", offset: 5 }) }, "cursor_mismatch"],
    [{ pattern_id: "A.1", source: "FPF", cursor: encodePatternCursor({ patternId: "A.1", source: "PACK-ecosystem", filename: "shared.md", revision: "r", offset: 5 }) }, "cursor_mismatch"],
    [{ pattern_id: "A.1", cursor: encodePatternCursor({ patternId: "A.1", source: "not-a-platform-source", filename: "shared.md", revision: "r", offset: 5 }) }, "invalid_cursor"],
  ])("refuses %j with %s before touching the database", async (args, error) => {
    const { isError, errorCode, body } = await getDocument(args);
    expect(isError).toBe(true);
    expect(errorCode).toBe("validation");
    expect(body.error).toBe(error);
    expect(withUserContext).not.toHaveBeenCalled();
  });

  it("refuses a cursor without pattern_id and a read without filename", async () => {
    expect((await getDocument({ cursor: "x" })).body.error).toBe("invalid_argument");
    expect((await getDocument({})).body.error).toBe("invalid_argument");
    expect(withUserContext).not.toHaveBeenCalled();
  });
});

describe("get_document(pattern_id) answers", () => {
  it("returns a short pattern whole, with title, revision and no cursor", async () => {
    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev1", occurrences: 1, section: section("E.13", "body") }]];
    const { isError, body } = await getDocument({ pattern_id: " `E.13` " });
    expect(isError).toBe(false);
    expect(body).toEqual(expect.objectContaining({
      pattern_id: "E.13", title: "Title of E.13", source: "FPF", filename: "FPF-Spec.md", revision: "rev1",
      offset: 0, complete: true, content: section("E.13", "body"),
    }));
    expect(body.next_cursor).toBeUndefined();
    expect(body.github_url).toBe("https://github.com/ailev/FPF/blob/main/FPF-Spec.md");
  });

  it("reads an identified section from any platform source selected by the caller", async () => {
    queued = [[{ source: "PACK-ecosystem", filename: "ontology.md", revision: "rev1", occurrences: 1, section: section("U.System", "body") }]];
    const { isError, body } = await getDocument({ pattern_id: "U.System", source: "PACK-ecosystem" });
    expect(isError).toBe(false);
    expect(body).toEqual(expect.objectContaining({ pattern_id: "U.System", source: "PACK-ecosystem", filename: "ontology.md" }));
    expect(queries[0]).toContain("PACK-ecosystem");
  });

  it("pages a long pattern and accepts its own cursor only while the revision holds", async () => {
    const long = section("E.10", Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(3000)}`).join("\n\n"));
    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev1", occurrences: 1, section: long }]];
    const first = (await getDocument({ pattern_id: "E.10" })).body;
    expect(first.complete).toBe(false);
    expect(first.total_chars).toBe(long.length);

    const pages = [first];
    while (!pages.at(-1).complete) {
      queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev1", occurrences: 1, section: long }]];
      pages.push((await getDocument({ pattern_id: "E.10", cursor: pages.at(-1).next_cursor })).body);
    }
    expect(pages.length).toBe(3);
    expect(pages[1].offset).toBe(first.content.length);
    expect(pages.map((p) => p.content).join("")).toBe(long);
    // the follow-up page is narrowed to the cursor's file and skips the duplicate count
    expect(queries.at(-1)).toContain("FPF-Spec.md");
    expect(queries.at(-1)).toContain(false);

    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev2", occurrences: 1, section: long }]];
    const stale = await getDocument({ pattern_id: "E.10", cursor: first.next_cursor });
    expect(stale.body.error).toBe("revision_changed");
  });

  it("keeps the selected source when the next page supplies only the cursor", async () => {
    const long = section("U.System", Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(3000)}`).join("\n\n"));
    queued = [[{ source: "PACK-ecosystem", filename: "shared.md", revision: "rev1", occurrences: 1, section: long }]];
    const first = (await getDocument({ pattern_id: "U.System", source: "PACK-ecosystem" })).body;
    queued = [[{ source: "PACK-ecosystem", filename: "shared.md", revision: "rev1", occurrences: 1, section: long }]];
    const second = await getDocument({ pattern_id: "U.System", cursor: first.next_cursor });
    expect(second.isError).toBe(false);
    expect(second.body.source).toBe("PACK-ecosystem");
    expect(queries.at(-1)).toContain("PACK-ecosystem");
  });

  it("refuses a well-formed cursor whose offset is not a page boundary", async () => {
    const long = section("E.10", Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(3000)}`).join("\n\n"));
    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev1", occurrences: 1, section: long }]];
    const forged = encodePatternCursor({ patternId: "E.10", filename: "FPF-Spec.md", revision: "rev1", offset: 17 });
    expect((await getDocument({ pattern_id: "E.10", cursor: forged })).body.error).toBe("invalid_cursor");
  });

  it("continues a section the database cut inside a code fence", async () => {
    const cut = "## E.11.PFP - Profile\nintro\n```text\n";
    const rest = "## <Code>.Reference:<n> - <Title>\n```\nafter the example\n";
    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev1", occurrences: 1, section: cut }], [{ revision: "rev1", chunk: rest }]];
    const { body } = await getDocument({ pattern_id: "E.11.PFP" });
    expect(body.content).toBe(cut + rest);
    expect(body.total_chars).toBe((cut + rest).length);
    // the continuation starts after the code points already read, in the same file
    expect(queries[1]).toEqual(expect.arrayContaining([[...cut].length, "FPF-Spec.md", "## E.11.PFP - Profile"]));

    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "rev1", occurrences: 1, section: cut }], [{ revision: "rev2", chunk: rest }]];
    expect((await getDocument({ pattern_id: "E.11.PFP" })).body.error).toBe("revision_changed");
  });

  it("returns the text up to the end of the file when a fence never closes there", async () => {
    const cut = "## X.1 - Broken\n```\n";
    queued = [[{ source: "FPF", filename: "DPFs/X.md", revision: "r", occurrences: 1, section: cut }], [{ revision: "r", chunk: "## inside - fence\nlast line" }], [{ revision: "r", chunk: null }]];
    const { body } = await getDocument({ pattern_id: "X.1" });
    expect(body.content).toBe(`${cut}## inside - fence\nlast line`);
  });

  it("refuses to pass a partial pattern off as whole when the fence outlasts the step limit", async () => {
    const cut = "## X.1 - Endless\n```\n";
    queued = [[{ source: "FPF", filename: "DPFs/X.md", revision: "r", occurrences: 1, section: cut }], ...Array.from({ length: 64 }, (_, i) => [{ revision: "r", chunk: `## line ${i} - in fence\n` }])];
    const { isError, errorCode, body } = await getDocument({ pattern_id: "X.1" });
    expect(isError).toBe(true);
    expect(errorCode).toBe("upstream");
    expect(body.error).toBe("pattern_unreadable");
  });

  it("reports ambiguity across files and within one file", async () => {
    queued = [[
      { source: "FPF", filename: "DPFs/X.md", revision: "a", occurrences: 1, section: section("A.1", "dpf") },
      { source: "FPF", filename: "FPF-Spec.md", revision: "b", occurrences: 1, section: section("A.1", "spec") },
    ]];
    const across = (await getDocument({ pattern_id: "A.1" })).body;
    expect(across.error).toBe("pattern_ambiguous");
    expect(across.candidates.map((c: any) => c.filename)).toEqual(["DPFs/X.md", "FPF-Spec.md"]);

    queued = [[{ source: "FPF", filename: "FPF-Spec.md", revision: "b", occurrences: 2, section: section("A.1", "spec") }]];
    const within = (await getDocument({ pattern_id: "A.1" })).body;
    expect(within.error).toBe("pattern_ambiguous");
    expect(within.message).toContain("filename cannot choose");
  });

  it("reports ambiguity between sources and resolves it with source", async () => {
    queued = [[
      { source: "FPF", filename: "shared.md", revision: "a", occurrences: 1, section: section("A.1", "first") },
      { source: "PACK-ecosystem", filename: "shared.md", revision: "b", occurrences: 1, section: section("A.1", "second") },
    ]];
    const across = (await getDocument({ pattern_id: "A.1" })).body;
    expect(across.error).toBe("pattern_ambiguous");
    expect(across.candidates.map((c: any) => c.source)).toEqual(["FPF", "PACK-ecosystem"]);

    queued = [[{ source: "PACK-ecosystem", filename: "shared.md", revision: "b", occurrences: 1, section: section("A.1", "second") }]];
    const chosen = (await getDocument({ pattern_id: "A.1", source: "PACK-ecosystem" })).body;
    expect(chosen.content).toBe(section("A.1", "second"));
  });

  it("orders candidate sections by source and filename", async () => {
    queued = [[{ source: "FPF", filename: "a.md", revision: "r", occurrences: 1, section: section("A.1", "body") }]];
    await getDocument({ pattern_id: "A.1" });
    expect(queryTexts[0]).toContain("ORDER BY source, filename");
  });

  it("answers an unknown id with not_found and the nearest known ids", async () => {
    queued = [[], [{ id: "A.1" }, { id: "A.1.1" }, { id: "B.2" }]];
    const { isError, errorCode, body } = await getDocument({ pattern_id: "A.1.9" });
    expect(isError).toBe(true);
    expect(errorCode).toBe("not_found");
    expect(body.error).toBe("pattern_not_found");
    expect(body.nearest).toEqual(["A.1", "A.1.1"]);
  });

  it("says when an unknown id differs from a real one only by case", async () => {
    queued = [[], [{ id: "E.11.PUR" }, { id: "E.11" }]];
    const { body } = await getDocument({ pattern_id: "e.11.pur" });
    expect(body.message).toContain("case-sensitive: did you mean E.11.PUR?");
  });

  it("keeps the plain filename read whole and closes it with the source license", async () => {
    queued = [[{ filename: "FPF-Spec.md", content: "whole file", source: "FPF", source_type: "pack" }]];
    const { isError, body } = await getDocument({ filename: "FPF-Spec.md" });
    expect(isError).toBe(false);
    expect(body).toBe("whole file" + licenseFooter("FPF"));
  });
});

describe("get_document(pattern_id) tool contract", () => {
  const publicTool = TOOLS.find((t) => t.name === "get_document")!;

  it("offers pattern_id and cursor on the platform tool and no longer requires filename there", () => {
    const schema = publicTool.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["pattern_id", "cursor", "filename"]));
    expect(schema.required ?? []).not.toContain("filename");
  });

  it("keeps the personal tool without pattern_id and with filename required", async () => {
    const listed = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, env, undefined, "private");
    const privateTool = (listed.result as { tools: { name: string; inputSchema: unknown }[] }).tools.find((t) => t.name === "get_document")!;
    const schema = privateTool.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties).not.toHaveProperty("pattern_id");
    expect(schema.required).toEqual(["filename"]);
  });
});
