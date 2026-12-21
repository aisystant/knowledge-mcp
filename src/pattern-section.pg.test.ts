/**
 * WP-608 F35 (K1): get_document(pattern_id) against real PostgreSQL and the real FPF text.
 *
 * Skipped unless both are set:
 *   FPF_PATTERN_PG_URL  a LOOPBACK database; the test owns schema `fpf_pattern_test` in it
 *   FPF_PATTERN_DIR     a checkout of the FPF repository (FPF-Spec.md and every DPF file in all subfolders)
 * Run:
 *   npm i --no-save pg
 *   FPF_PATTERN_PG_URL=postgres://postgres@127.0.0.1:54331/fpftest FPF_PATTERN_DIR=~/IWE/FPF \
 *     npx vitest run src/fpf-pattern.pg.test.ts
 *
 * Mocks only the connection: the SQL in findPatternSections/listPatternIds runs as written.
 * Every pattern heading in every file is read through all its pages and compared with a
 * reference cut made here from the file itself.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import worker, { handleMcpRequest } from "./index.js";
import type { Env } from "./index.js";
import { PATTERN_PAGE_CHARS, endsInsideFence } from "./pattern-section.js";

const PG_URL = process.env.FPF_PATTERN_PG_URL;
const FPF_DIR = process.env.FPF_PATTERN_DIR;
const SCHEMA = "fpf_pattern_test";

const pg = vi.hoisted(() => {
  const holder: { pool: any } = { pool: null };
  class Raw {
    constructor(readonly text: string) {}
  }
  const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = "";
    const params: unknown[] = [];
    strings.forEach((part, i) => {
      text += part;
      if (i >= values.length) return;
      const value = values[i];
      if (value instanceof Raw) text += value.text;
      else text += "$" + params.push(value);
    });
    return holder.pool.query(text, params).then((r: any) => r.rows);
  };
  sql.unsafe = (text: string) => new Raw(text);
  return { holder, sql };
});

vi.mock("./rls.js", () => ({
  createRequestPool: vi.fn(() => ({ end: async () => undefined })),
  withUserContext: vi.fn(async (_dsn: string, _userId: unknown, fn: (sql: unknown) => Promise<unknown>) => fn(pg.sql)),
}));

vi.setConfig({ testTimeout: 60_000 });

const env = { KNOWLEDGE_DATABASE_URL: "postgres://unused/x", KNOWLEDGE_DB_SCHEMA: SCHEMA } as unknown as Env;
const PATTERN_HEADING = /^## ([A-Za-z][A-Za-z0-9_.:-]*) [-—–] /;

interface Reference { id: string; filename: string; section: string }

/** Pattern-shaped headings found inside code fences. The SQL start match does not see fences,
 * so such a line would be read as a pattern; the corpus must have none (checked below). */
const fencedPatternHeadings: string[] = [];

/** Every markdown file under the checkout, as relative paths (the indexer walks it the same way). */
function markdownFiles(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".md") && !name.split("/").includes(".git"))
    .sort();
}

/** The section the server must return: heading line through the newline before the next `## `
 * line that is outside a fenced code block (a line-by-line walk, independent of the SQL cut). */
function referenceSections(filename: string, content: string): Reference[] {
  const refs: Reference[] = [];
  const lines = content.split("\n");
  const starts: number[] = [];
  let inFence = "";
  lines.forEach((line, i) => {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence && !inFence) inFence = fence[1];
    else if (fence && fence[1][0] === inFence[0] && fence[1].length >= inFence.length && line.trim() === fence[1]) inFence = "";
    else if (!inFence && line.startsWith("## ")) starts.push(i);
    else if (inFence && PATTERN_HEADING.test(line)) fencedPatternHeadings.push(`${filename}:${i + 1}: ${line}`);
  });
  starts.forEach((start, k) => {
    const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
    const body = lines.slice(start, end).join("\n") + (end < lines.length ? "\n" : "");
    const match = body.match(PATTERN_HEADING);
    if (match) refs.push({ id: match[1], filename, section: body });
  });
  return refs;
}

async function call(args: Record<string, unknown>) {
  const response = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_document", arguments: args } }, env);
  const result = response.result as { content: { text: string }[]; isError?: boolean };
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
}

async function readAllPages(patternId: string, filename?: string) {
  const pages: any[] = [];
  let cursor: string | undefined;
  do {
    const { isError, body } = await call({ pattern_id: patternId, ...(filename ? { filename } : {}), ...(cursor ? { cursor } : {}) });
    expect(isError, JSON.stringify(body)).toBe(false);
    pages.push(body);
    cursor = body.next_cursor;
  } while (cursor);
  return pages;
}

async function insert(source: string, sourceUri: string, content: string, accountId: string | null = null) {
  const hash = createHash("sha256").update(content).digest("hex");
  await pg.holder.pool.query(
    `INSERT INTO ${SCHEMA}.knowledge_chunk (source, source_uri, account_id, hash, content_hash, content) VALUES ($1, $2, $3, $4, $4, $5)`,
    [source, sourceUri, accountId, hash, content],
  );
}

describe.skipIf(!PG_URL || !FPF_DIR)("get_document(pattern_id) on real PostgreSQL with the real FPF text", () => {
  const references: Reference[] = [];

  beforeAll(async () => {
    const host = new URL(PG_URL!).hostname;
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) throw new Error(`refusing non-loopback host ${host}`);
    const pgModule = "pg"; // dev-time install (npm i --no-save pg), not a dependency
    const { Pool } = await import(pgModule);
    pg.holder.pool = new Pool({ connectionString: PG_URL, max: 4 });
    await pg.holder.pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};
      CREATE TABLE ${SCHEMA}.knowledge_chunk (source text, source_uri text, account_id uuid, hash text, content_hash text, content text);`);
    for (const filename of markdownFiles(FPF_DIR!)) {
      const content = readFileSync(join(FPF_DIR!, filename), "utf8");
      await insert("FPF", filename, content);
      references.push(...referenceSections(filename, content));
    }
    // Rows that must never answer a pattern read: a chunk row, a personal row, another source.
    await insert("FPF", "FPF-Spec.md::ZZ.2 - chunk", "## ZZ.2 - Chunk row\ntext\n");
    await insert("FPF", "personal.md", "## ZZ.3 - Personal row\ntext\n", "00000000-0000-0000-0000-000000000001");
    await insert("SPF", "SPF.md", "## ZZ.1 - Other source\ntext\n");
    await worker.fetch(new Request("http://localhost/", { method: "OPTIONS" }), env);
  });

  afterAll(async () => {
    await pg.holder.pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pg.holder.pool?.end();
  });

  it("returns every pattern exactly, page by page, within the page budget", async () => {
    expect(references.length).toBeGreaterThan(1500);
    expect(new Set(references.map((r) => r.id)).size).toBe(references.length);
    for (const ref of references) {
      // filename keeps the sweep to one file scan per page; the lookups without filename are below
      const pages = await readAllPages(ref.id, ref.filename);
      expect(pages.map((p) => p.content).join(""), ref.id).toBe(ref.section);
      for (const page of pages) {
        expect(page.content.length).toBeLessThanOrEqual(PATTERN_PAGE_CHARS);
        expect(page.filename).toBe(ref.filename);
        expect(page.total_chars).toBe(ref.section.length);
        expect(page.revision).toBe(pages[0].revision);
      }
      expect(pages.at(-1).complete).toBe(true);
      expect(pages.slice(0, -1).every((p) => p.complete === false)).toBe(true);
    }
  }, 1_200_000);

  it("pages the longest pattern (E.10) and the em-dash heading A.2.9", async () => {
    const long = await readAllPages("E.10");
    expect(long.length).toBeGreaterThan(5);
    expect(long[0].title.length).toBeGreaterThan(0);
    const dash = await readAllPages("A.2.9");
    expect(dash[0].content.startsWith("## A.2.9 — ")).toBe(true);
  });

  it("finds no pattern-shaped heading inside a code fence (the start match would misread one)", () => {
    expect(fencedPatternHeadings).toEqual([]);
  });

  it("keeps E.11.PFP whole past the heading-like line in its fenced example", async () => {
    const ref = references.find((r) => r.id === "E.11.PFP")!;
    expect(ref.section).toContain("```text\n## <FrameworkCode>.Reference:<n> - <Title>");
    expect(endsInsideFence(ref.section)).toBe(false);
    const pages = await readAllPages("E.11.PFP");
    expect(pages.map((p) => p.content).join("")).toBe(ref.section);
  });

  it("never confuses A.1 with A.1.1 or A.10", async () => {
    for (const id of ["A.1", "A.1.1", "A.10"]) {
      const [first] = await readAllPages(id);
      expect(first.pattern_id).toBe(id);
      expect(first.content.split("\n", 1)[0]).toMatch(new RegExp(`^## ${id.replace(/\./g, "\\.")} [-—–] `));
    }
  });

  it("does not answer from chunk rows, personal rows or other sources", async () => {
    for (const id of ["ZZ.1", "ZZ.2", "ZZ.3"]) {
      const { isError, body } = await call({ pattern_id: id });
      expect(isError).toBe(true);
      expect(body.error).toBe("pattern_not_found");
    }
  });

  it("suggests real nearby ids for an unknown one", async () => {
    const { isError, body } = await call({ pattern_id: "A.1.99" });
    expect(isError).toBe(true);
    expect(body.error).toBe("pattern_not_found");
    expect(body.nearest).toContain("A.1");
    expect(body.nearest.every((id: string) => references.some((r) => r.id === id))).toBe(true);
  });

  it("reports an ambiguous id and resolves it with filename", async () => {
    await insert("FPF", "DPFs/zz-duplicate.md", "## A.1 - Duplicate heading\ntext\n");
    try {
      const { body } = await call({ pattern_id: "A.1" });
      expect(body.error).toBe("pattern_ambiguous");
      expect(body.candidates.map((c: any) => c.filename)).toEqual(["DPFs/zz-duplicate.md", "FPF-Spec.md"]);
      const [chosen] = await readAllPages("A.1", "FPF-Spec.md");
      expect(chosen.filename).toBe("FPF-Spec.md");
    } finally {
      await pg.holder.pool.query(`DELETE FROM ${SCHEMA}.knowledge_chunk WHERE source_uri = 'DPFs/zz-duplicate.md'`);
    }
  });

  it("refuses the next page after the file is re-indexed", async () => {
    const { body: first } = await call({ pattern_id: "E.10" });
    expect(first.next_cursor).toBeTruthy();
    const [{ hash: original }] = (await pg.holder.pool.query(`SELECT hash FROM ${SCHEMA}.knowledge_chunk WHERE source_uri = $1`, [first.filename])).rows;
    await pg.holder.pool.query(`UPDATE ${SCHEMA}.knowledge_chunk SET hash = 'reindexed' WHERE source_uri = $1`, [first.filename]);
    try {
      const { isError, body } = await call({ pattern_id: "E.10", cursor: first.next_cursor });
      expect(isError).toBe(true);
      expect(body.error).toBe("revision_changed");
    } finally {
      await pg.holder.pool.query(`UPDATE ${SCHEMA}.knowledge_chunk SET hash = $2 WHERE source_uri = $1`, [first.filename, original]);
    }
  });
});
