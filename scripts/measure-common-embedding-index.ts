/**
 * WP-581 F40: measures the platform vector query with and without migration 039 on a database BRANCH.
 *
 * Read-only: every statement runs in a READ ONLY transaction. Uses EXPLAIN ANALYZE, so the times are
 * database-side and the plan names the index. Run it twice, right after a compute restart each time:
 *   1. before migration 039;  2. after it.
 * The cold pass asks the questions one after another right after the restart, like a visitor of Open
 * after a pause. Only its first question starts from an empty cache; later ones reuse its pages.
 * Exit code 1 = at least one question timed out in the cold pass.
 *
 * Usage: BENCH_DSN=<branch dsn> OPENROUTER_API_KEY=<key> npx tsx scripts/measure-common-embedding-index.ts <label>
 *   VECTOR_ITERATIVE_SCAN, VECTOR_MAX_SCAN_TUPLES, VECTOR_STATEMENT_TIMEOUT_MS: pass the Worker's values
 *   if they differ from relaxed_order and the defaults; the report prints the settings it used.
 *   BENCH_VECTORS=<file> reads/stores the question vectors, so the second run needs no API key.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { getEmbedding, PLATFORM_ALLOWED_SOURCES } from "../src/index.js";
import { resolveVectorScanConfig } from "../src/vector-scan.js";

const QUESTIONS = [
  "decision conflict two options",
  "torn between staying at my job or leaving",
  "I keep procrastinating on an important task",
  "something bothers me but I can not say what",
  "how to describe a system and its boundaries",
  "bounded context",
  "what is a system role",
  "work product",
  "systems thinking introduction",
];
const WARM_RUNS = 4;
const LIMIT = 20;
const EXACT_TIMEOUT_MS = 120_000;
const TOP = 5;

const dsn = process.env.BENCH_DSN;
if (!dsn) throw new Error("BENCH_DSN is not set (use a database branch, not production)");
const label = process.argv[2] ?? "run";

interface PlanNode {
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Shared Read Blocks"?: number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}
interface Run { ms: number | null; rows: number; read: number; removed: number; indexes: string[] }

// libpq does not expand a connection URI from PGDATABASE, and a URI argument would show the
// password in the process list, so the parts go through their own variables.
function connectionEnv(uri: string): Record<string, string> {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    // The original error carries the whole URI, password included, and Node would print it.
    throw new Error("BENCH_DSN is not a valid connection URI");
  }
  const parts: Record<string, string> = {
    PGHOST: url.searchParams.get("host") ?? url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get("sslmode") ?? "prefer",
  };
  const channelBinding = url.searchParams.get("channel_binding");
  if (channelBinding) parts.PGCHANNELBINDING = channelBinding;
  return parts;
}
const psqlEnv = { ...process.env, ...connectionEnv(dsn) };

function runSql(sql: string): { out: string; timedOut: boolean } {
  const result = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    encoding: "utf8",
    env: psqlEnv,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return { out: result.stdout.trim(), timedOut: false };
  if (/statement timeout/i.test(result.stderr)) return { out: "", timedOut: true };
  throw new Error(`psql failed: ${result.stderr.trim().slice(0, 500)}`);
}

const allowed = PLATFORM_ALLOWED_SOURCES.map((source) => `'${source.replace(/'/g, "''")}'`).join(",");

// The same filters and order as vectorSearch() in src/index.ts, without a source filter.
function platformQuery(vector: number[], columns: string, limit: number): string {
  const literal = `'[${vector.join(",")}]'::vector`;
  return `SELECT ${columns} FROM public.knowledge_chunk
    WHERE embedding IS NOT NULL AND account_id IS NULL AND source = ANY(ARRAY[${allowed}]::text[])
    ORDER BY embedding <=> ${literal} LIMIT ${limit}`;
}

function transaction(settings: string, body: string): string {
  return `BEGIN READ ONLY;\n${settings}\n${body};\nCOMMIT;`;
}

// relaxed_order is the production mode since 30.10.2026 (WP-596 F10).
const scan = resolveVectorScanConfig({ VECTOR_ITERATIVE_SCAN: "relaxed_order", ...process.env });
if (scan.mode === "off") throw new Error("VECTOR_ITERATIVE_SCAN must be strict_order or relaxed_order");
const SCAN_SETTINGS = [
  `SET LOCAL hnsw.iterative_scan = ${scan.mode};`,
  scan.maxScanTuples === undefined ? "" : `SET LOCAL hnsw.max_scan_tuples = ${scan.maxScanTuples};`,
  `SET LOCAL statement_timeout = ${scan.statementTimeoutMs};`,
].join(" ");
const EXACT_SETTINGS =
  `SET LOCAL enable_indexscan = off; SET LOCAL statement_timeout = ${EXACT_TIMEOUT_MS};`;

function flatten(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flatten)];
}

function measure(vector: number[]): Run {
  const { out, timedOut } = runSql(transaction(SCAN_SETTINGS,
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${platformQuery(vector, "legacy_id, source_uri, content", LIMIT)}`));
  if (timedOut) return { ms: null, rows: 0, read: 0, removed: 0, indexes: [] };
  const [plan] = JSON.parse(out) as { Plan: PlanNode; "Execution Time": number }[];
  const nodes = flatten(plan.Plan);
  return {
    ms: plan["Execution Time"],
    rows: plan.Plan["Actual Rows"] ?? 0,
    read: plan.Plan["Shared Read Blocks"] ?? 0,
    removed: nodes.reduce((sum, node) => sum + (node["Rows Removed by Filter"] ?? 0), 0),
    indexes: nodes.flatMap((node) => node["Index Name"] ?? []),
  };
}

function topRows(settings: string, vector: number[]): string[] | null {
  const { out, timedOut } = runSql(transaction(settings, platformQuery(vector, "ctid", LIMIT)));
  return timedOut ? null : out.split("\n").filter(Boolean).slice(0, TOP);
}

async function loadVectors(): Promise<number[][]> {
  const file = process.env.BENCH_VECTORS;
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as number[][];
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set and BENCH_VECTORS does not exist");
  const vectors = await Promise.all(QUESTIONS.map((question) => getEmbedding(key, question)));
  if (file) writeFileSync(file, JSON.stringify(vectors));
  return vectors;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const show = (ms: number | null) => (ms === null ? "TIMEOUT" : ms.toFixed(0));

const vectors = await loadVectors();
if (vectors.length !== QUESTIONS.length) throw new Error("BENCH_VECTORS does not match the question list");
// The vectors become part of the SQL text, so nothing but numbers may pass.
if (!vectors.every((vector) => Array.isArray(vector) && vector.every(Number.isFinite))) {
  throw new Error("BENCH_VECTORS must contain arrays of numbers only");
}

// Cold pass over every question BEFORE anything else touches the table or its indexes.
const cold = vectors.map(measure);

const facts = runSql(`BEGIN READ ONLY;
  SELECT 'platform rows: ' || count(*) FILTER (WHERE account_id IS NULL)
    || ', of them allowed: ' || count(*) FILTER (WHERE account_id IS NULL AND source = ANY(ARRAY[${allowed}]::text[]))
    || ', account rows: ' || count(*) FILTER (WHERE account_id IS NOT NULL)
  FROM public.knowledge_chunk WHERE embedding IS NOT NULL;
  SELECT indexrelname || ': ' || pg_size_pretty(pg_relation_size(indexrelid))
  FROM pg_stat_user_indexes WHERE relname = 'knowledge_chunk' AND indexrelname LIKE '%embedding%';
  COMMIT;`).out;

console.log(`# ${label}\nscan: ${scan.mode}, max_scan_tuples: ${scan.maxScanTuples ?? "default"}, `
  + `timeout: ${scan.statementTimeoutMs} ms\n${facts}\n`);
console.log("| question | cold ms | warm median ms | warm timeouts | rows | blocks read cold | filtered out | top-5 vs exact | index |");
console.log("|---|---|---|---|---|---|---|---|---|");
vectors.forEach((vector, i) => {
  const warm = Array.from({ length: WARM_RUNS }, () => measure(vector));
  const times = warm.flatMap((run) => run.ms ?? []);
  const last = warm.filter((run) => run.ms !== null).at(-1);
  const exact = topRows(EXACT_SETTINGS, vector);
  const found = topRows(SCAN_SETTINGS, vector);
  const recall = exact && found ? `${exact.filter((row) => found.includes(row)).length}/${exact.length}` : "n/a";
  console.log(`| ${QUESTIONS[i]} | ${show(cold[i].ms)} | ${times.length ? median(times).toFixed(0) : "TIMEOUT"} | `
    + `${warm.length - times.length} | ${last?.rows ?? "n/a"} | `
    + `${cold[i].read} | ${last?.removed ?? "n/a"} | ${recall} | ${last ? [...new Set(last.indexes)].join(", ") || "none" : "n/a"} |`);
});
const coldTimeouts = cold.filter((run) => run.ms === null).length;
console.log(`\ncold timeouts: ${coldTimeouts} of ${cold.length}`);
if (coldTimeouts > 0) process.exitCode = 1;
