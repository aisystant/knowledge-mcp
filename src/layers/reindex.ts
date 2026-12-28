// Personal-corpus reindex pipeline for the private MCP mode (WP-410 срез-2b Деплой-2 группа Б).
// Faithful port from personal-knowledge-mcp/src/index.ts (queue producer/consumer + watchdog +
// their file-processing core): listMdFilesViaTrees, startReindexJob, getReindexJobStatus,
// handleQueue, handleWatchdog, chunkContent, readFromGitHub, contentHash, reindexFiles (renamed
// personalReindexFiles — private-only, same disambiguation as personalSearchDocuments/
// personalGetDocument/personalListSources in ./personal.ts, which already own the search-side
// half of this dual-mode split).
//
// Деплой-2 группа В (peer-session 2026-07-03-11): handleWatchdog is wired to scheduled() in
// ../index.ts (private mode) + [triggers] in wrangler.private.toml is live (*/15). startReindexJob
// is called from ../index.ts's connect_source handler (not from connectSource() in ./personal.ts —
// that would be a circular import, since this file already imports from personal.ts). See
// ADR-mcp-unification-q1, inbox/WP-410/WP-410.md, sessions/2026-07/2026-07-01-34-wp410-slice2b-deploy2-groupb.

import { getKnowledgeSchema, KNOWLEDGE_TABLES } from "../utils/db.js";
import { isClosedToPlatform } from "./platform-closed.js";
import { NOT_ON_SEARCH_LIST, searchableCondition, searchListTableFor, searchState } from "./search-list.js";
import { keptOutReason, screenForIndex } from "./index-screen.js";
import {
  resolveUserContext,
  personalDb,
  personalGetEmbedding,
  getInstallationToken,
  documentChunkPrefix,
  assertIndexablePath,
  buildDeleteDocumentQuery,
  buildIndexStatusSuccessQuery,
  buildDeleteIndexStatusQuery,
  buildIndexStatusErrorQuery,
  buildIndexStatusKeptOutQuery,
  type PersonalEnv,
  type UserContext,
} from "./personal.js";
import { activeTeamBinding, repositoryToken, teamRepositoryName } from "./team-github.js";
import { firstErrorText, notifyJobFinished, tagDependencyFailure, withoutDependencyTag, type ReindexNotifyEnv } from "./reindex-notify.js";
import { ReadFailure } from "../read-failure.js";
import {
  githubBranchApiUrl,
  githubContentsApiUrl,
  normalizeRepositoryPath,
  resolveSourcePath,
} from "../repository-path.js";

export interface ReindexEnv extends PersonalEnv, ReindexNotifyEnv {
  /** Cloudflare Queue binding for the "reindex" queue. Required to enqueue/consume batches. */
  REINDEX_QUEUE?: Queue<ReindexBatchMessage>;
}

export interface ReindexBatchMessage {
  job_id: string; // UUID from reindex_jobs table
  user_id: string; // Ory identity owning the source
  source: string; // source name, e.g. "DS-my-strategy"
  files: { path: string; action: "modified" | "removed" }[];
  /** Position within the job's batch sequence — the consumer's idempotent-claim key (WP-545 Ф13). */
  batch_index: number;
  /** 'full' (tree-listing rebuild) vs 'incremental' (webhook push delta) — gates whether job
   * completion is allowed to flip user_sources.index_state (WP-545 Ф13, full-only). */
  kind: "full" | "incremental";
  /** When this batch was first put off for GitHub's rate limit, epoch ms (WP-589 F31). */
  rate_limited_since?: number;
}

interface ReindexRequest {
  source: string;
  files: { path: string; action: "added" | "modified" | "removed" }[];
  user_id?: string;
  /**
   * Fencing token (WP-560 Ф3): the user_sources.index_generation this job was created for.
   * Missing generation or job identity is rejected before any index mutation.
   */
  generation?: number | null;
  /** Queue job identity prevents an old generation=1 job surviving purge/reconnect (ABA). */
  job_id?: string;
  /** true: stop at GitHub's rate limit and report it instead of marking the files failed (WP-589 F31). */
  defer_on_rate_limit?: boolean;
  /** true: the job is paused at the rate limit; record files that need a read as failed without asking GitHub. */
  github_rate_limited?: boolean;
}

interface ReindexFilesResult {
  processed: number;
  deleted: number;
  skipped: number;
  errors: string[];
  error_details: ReindexErrorDetail[];
  /** true = the source moved to a newer generation; nothing from this batch was published. */
  stale: boolean;
  /** Set when the batch stopped at GitHub's rate limit: the files from this one on were not touched. */
  rate_limited?: { wait_seconds: number };
  /** Set when GitHub showed no more requests left than the reserve: the reset time (epoch seconds) the job waits for. */
  reserve_until?: number;
}

/**
 * Lock the source before touching chunks/status, in the same order as rebind and purge.
 * A plain generation SELECT leaves a gap before the writes; FOR UPDATE holds the row until
 * commit and rechecks the generation after waiting for a concurrent rebind. No matching row
 * raises 1/0, rolling back a superseded job's whole publishing transaction.
 */
function generationFence(sql: ReturnType<typeof personalDb>, userSourcesTable: string, userId: string, source: string, generation: number) {
  return sql`
    SELECT 1 / (
      SELECT COUNT(*) FROM (
        SELECT index_generation FROM ${sql.unsafe(userSourcesTable)} AS user_source
        WHERE user_id = ${userId} AND source = ${source} AND index_generation = ${generation}
          AND ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))}
        FOR UPDATE OF user_source
      ) AS locked_source
    )::int AS fence
  `;
}

function isFenceViolation(err: unknown): boolean {
  return err instanceof Error && /division by zero/i.test(err.message);
}

/** Fenced: only flips the state of the generation this job belongs to. Legacy (null) = no-op. */
async function setSourceIndexState(
  sql: ReturnType<typeof personalDb>,
  userSourcesTable: string,
  reindexJobsTable: string,
  userId: string,
  source: string,
  generation: number | null,
  state: "ready" | "failed",
  jobId: string,
): Promise<void> {
  if (generation === null) return;
  await sql.transaction([
    sql`SELECT source FROM ${sql.unsafe(userSourcesTable)}
        WHERE user_id = ${userId} AND source = ${source} FOR UPDATE`,
    sql`
    UPDATE ${sql.unsafe(userSourcesTable)} AS user_source
    SET index_state = ${state}
    WHERE user_id = ${userId} AND source = ${source}
      AND ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))}
      AND index_state = 'reindexing' AND index_generation = ${generation}
      AND EXISTS (
        SELECT 1 FROM ${sql.unsafe(reindexJobsTable)}
        WHERE id = ${jobId}::uuid AND user_id = ${userId} AND source = ${source}
          AND generation = ${generation}
      )
    `,
  ]);
}

/**
 * Single writer of a job's terminal status (WP-545 Ф23). The status guard makes the transition
 * happen at most once: a job already cancelled/failed/succeeded is never overwritten, and the
 * caller learns whether it was the one that changed the row (the future notifier fires only then).
 * Under READ COMMITTED a concurrent second UPDATE waits for the first, re-checks the guard and
 * returns no rows.
 */
async function finishJob(
  sql: ReturnType<typeof personalDb>,
  jobsTable: string,
  jobId: string,
  status: "succeeded" | "failed",
  ctx: { env: ReindexNotifyEnv; errors?: string[] },
): Promise<boolean> {
  const rows = ctx.errors
    ? await sql`UPDATE ${sql.unsafe(jobsTable)}
        SET status = ${status}, finished_at = NOW(), errors = ${JSON.stringify(ctx.errors)}::jsonb
        WHERE id = ${jobId}::uuid AND status IN ('pending', 'running')
        RETURNING source, kind, errors, user_id`
    : await sql`UPDATE ${sql.unsafe(jobsTable)}
        SET status = ${status}, finished_at = NOW()
        WHERE id = ${jobId}::uuid AND status IN ('pending', 'running')
        RETURNING source, kind, errors, user_id`;
  if (rows.length === 0) return false;
  const row = rows[0] as { source: string; kind: string; errors: unknown; user_id: string };
  await notifyJobFinished(ctx.env, {
    status,
    kind: row.kind === "full" ? "full" : "incremental",
    source: row.source,
    userId: row.user_id,
    reason: firstErrorText(row.errors),
    // Distinct entries only: a source-level failure repeats once per batch (WP-607 cold review).
    errorCount: Array.isArray(row.errors) ? new Set(row.errors.map((e) => JSON.stringify(e))).size : undefined,
  });
  return true;
}

function generationColumn(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

const MAX_FILE_SIZE = 100_000; // 100KB — skip large files
const CHUNK_SIZE = 8_000; // ~8K chars per chunk (fits embedding context)
const REINDEX_BATCH_SIZE = 10; // files per queue message, each consumer invocation ≤30s CPU; team token retries add up to 3s of wall-clock wait per refused file
const REINDEX_COOLDOWN_SECONDS = 60;

// --- File content processing (faithful port of personal-knowledge-mcp/src/index.ts:2246-2332) ---

/**
 * Split content into chunks, preserving every source byte:
 * chunks.join("") === content always holds (WP-7 Ф94 — faithful port of
 * personal-knowledge-mcp/src/index.ts:chunkContent).
 */
export function chunkContent(content: string): string[] {
  if (content.length <= CHUNK_SIZE) return [content];

  const chunks: string[] = [];
  // Zero-width split — sections already cover content exactly. A "## " at
  // content's very start produces a leading "" element (JS split behavior);
  // drop it — it's empty, so this can't affect byte-fidelity, but keeping it
  // would waste an embedding call and shift every ordinal by one.
  const sections = content.split(/(?=^## )/m).filter(s => s.length > 0);

  for (const section of sections) {
    if (section.length <= CHUNK_SIZE) {
      chunks.push(section);
      continue;
    }
    const parts = section.split(/(?=\n\n+)/);
    let current = "";
    for (const part of parts) {
      if (current && current.length + part.length > CHUNK_SIZE) {
        chunks.push(...hardSplit(current));
        current = part;
      } else {
        current += part;
      }
    }
    if (current) chunks.push(...hardSplit(current));
  }

  return chunks;
}

/** Force-split a single piece under CHUNK_SIZE — covers a lone paragraph longer than CHUNK_SIZE. */
function hardSplit(piece: string): string[] {
  if (piece.length <= CHUNK_SIZE) return [piece];
  const out: string[] = [];
  for (let i = 0; i < piece.length; i += CHUNK_SIZE) out.push(piece.slice(i, i + CHUNK_SIZE));
  return out;
}

/** Run async tasks with bounded concurrency — avoids an embedding-API burst per document. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Why a file could not be read (WP-607): the source is not in the user's context, no GitHub
 * token could be obtained, or GitHub answered with a non-2xx status. Before this the three
 * cases collapsed into one indistinguishable null and the HTTP status was thrown away.
 */
export type GitHubReadFailure = "source_not_connected" | "github_access_unavailable" | `github_http_${number}`;

/** Longest delay Cloudflare Queues accepts for a message (12 hours). */
const QUEUE_MAX_DELAY_SECONDS = 43_200;
/** GitHub asks to wait at least a minute after a secondary limit that names no time. */
const GITHUB_DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60;

/** A wait a queue message can carry: at least a second, at most the longest delay. */
const clampWaitSeconds = (seconds: number): number => Math.min(QUEUE_MAX_DELAY_SECONDS, Math.max(1, Math.ceil(seconds)));

/**
 * Requests left to the installation at which a rebuild steps aside until the reset (WP-589 F31).
 * The installation's hourly limit is shared with the owner's own reads and writes through the
 * platform: on 25.12.2026 a rebuild spent it to zero and the owner's guide could not be read or
 * written for an hour. Best effort: each batch already in flight still reads its remaining files
 * (up to 9), and the reindex consumer sets no max_concurrency, so the overshoot is up to ten reads
 * per concurrent delivery; other sources of the installation each step aside after one batch.
 */
export const GITHUB_RATE_LIMIT_RESERVE = 500;

/**
 * The reset time (epoch seconds) when a successful answer shows no more requests left than the
 * reserve, else null. Absolute, not a duration: the job's pause is written only after the rest of
 * the batch is indexed, and a duration added to that later time would overshoot the reset.
 */
export function githubReserveResetAt(headers: Headers | undefined, nowMs: number = Date.now()): number | null {
  const remaining = headers?.get("x-ratelimit-remaining")?.trim() ?? "";
  const reset = Number(headers?.get("x-ratelimit-reset"));
  if (!/^\d+$/.test(remaining) || Number(remaining) > GITHUB_RATE_LIMIT_RESERVE) return null;
  if (!Number.isFinite(reset) || reset <= 0) return null;
  return Math.floor(nowMs / 1000) + clampWaitSeconds(reset - nowMs / 1000);
}

/**
 * Seconds to wait when a GitHub answer is a rate limit refusal, null for any other answer
 * (WP-589 F31). A full rebuild reads one file per request, and an installation gets about
 * 5000 requests an hour: on 24.12.2026 a rebuild of a 7568-file repository failed 1579 files
 * on 403 and never finished. A 403 without these signals is a real permission refusal.
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */
export function githubRateLimitWaitSeconds(resp: { status: number; headers?: Headers }, nowMs: number = Date.now()): number | null {
  if (resp.status !== 403 && resp.status !== 429) return null;
  const header = (name: string): string | null => resp.headers?.get(name) ?? null;
  const retryAfterText = header("retry-after")?.trim() ?? "";
  const retryAfter = /^\d+$/.test(retryAfterText) ? Number(retryAfterText) : null;
  const reset = Number(header("x-ratelimit-reset"));
  const untilReset = header("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0 ? reset - nowMs / 1000 : null;
  // Both may come together; waiting for the shorter one would hit the limit again at once.
  if (retryAfter !== null || untilReset !== null) return clampWaitSeconds(Math.max(retryAfter ?? 0, untilReset ?? 0));
  const limited = resp.status === 429 || header("x-ratelimit-remaining") === "0";
  return limited ? GITHUB_DEFAULT_RATE_LIMIT_WAIT_SECONDS : null;
}

/** Same check, plus a secondary limit GitHub reports only in the body of a 403. */
async function rateLimitWait(resp: Response): Promise<number | null> {
  const fromHeaders = githubRateLimitWaitSeconds(resp);
  if (fromHeaders !== null || resp.status !== 403 || typeof resp.clone !== "function") return fromHeaders;
  const body = await resp.clone().text().catch(() => "");
  return /rate limit/i.test(body) ? GITHUB_DEFAULT_RATE_LIMIT_WAIT_SECONDS : null;
}

/** A fetch that remembers the longest rate limit wait among the answers it passed through. */
function watchRateLimit(): { fetch: typeof fetch; waitSeconds: () => number | null } {
  let wait: number | null = null;
  const watched: typeof fetch = async (input, init) => {
    const resp = await fetch(input, init);
    if (!resp.ok) {
      const seconds = await rateLimitWait(resp);
      if (seconds !== null) wait = Math.max(wait ?? 0, seconds);
    }
    return resp;
  };
  return { fetch: watched, waitSeconds: () => wait };
}

/** Pause before re-reading a file GitHub reported missing: a replica can lag right after a push. */
export const MISSING_RECHECK_DELAY_MS = 1000;

/**
 * Pauses before asking the broker again for a team-repository read token. The broker mints a
 * fresh token per file and occasionally refuses one for a user who still has access (WP-5 Ф64,
 * 09.11.2026: 22 refusals in ~1200 reads over three jobs, never the same file twice), and a full
 * job with any failed file leaves the whole source invisible. Two retries turn a ~1.8% per-file
 * refusal into ~0.0006%. A revoked user is refused on every attempt, so revocation still holds;
 * a binding already deactivated locally is not retried at all.
 */
export const TEAM_TOKEN_RETRY_DELAYS_MS: readonly number[] = [1000, 2000];

/**
 * Neon's HTTP driver reports any non-400 HTTP failure as `Server error (HTTP status N): …`.
 * On 09.11.2026 three file writes of one full job died on HTTP 520 at the database edge
 * (WP-5 Ф64). The per-file write deletes the file's rows and inserts the new set in one
 * transaction, so repeating it after an unknown outcome converges to the same rows.
 */
const TRANSIENT_DB_HTTP_ERROR = /^Server error \(HTTP status (?:429|5\d\d)\)/;
export const DB_WRITE_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

/** Repeat an idempotent write after a transient database-edge failure; anything else is rethrown. */
export async function withTransientDbRetry<T>(write: () => Promise<T>): Promise<T> {
  for (const delay of DB_WRITE_RETRY_DELAYS_MS) {
    try {
      return await write();
    } catch (err) {
      if (!(err instanceof Error) || !TRANSIENT_DB_HTTP_ERROR.test(err.message)) throw err;
      console.warn(JSON.stringify({ phase: "db_write_retry", delay_ms: delay }));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return write();
}

/**
 * Source visibility after a full rebuild (WP-5 Ф64, pilot's decision 09.11.2026). Files that
 * failed keep their own 'error' status and the job stays 'failed' for the operator, but a few
 * failed files no longer hide every file that was indexed. A job that indexed nothing still
 * marks the source failed. Visibility grants no access: every read and search re-checks the
 * active repository binding. `indexedCount` includes skipped files on purpose: an unchanged
 * file is skipped by hash and is already searchable; the cost is that a source whose only
 * success is an oversized/missing skip shows as ready with no searchable chunks.
 */
export function sourceStateAfterFullJob(errorCount: number, indexedCount: number): "ready" | "failed" {
  return errorCount === 0 || indexedCount > 0 ? "ready" : "failed";
}

type ReadLease = NonNullable<Awaited<ReturnType<typeof repositoryToken>>>;

/**
 * A personal source's installation token, issued once per batch (WP-589 F31). Issuing one costs
 * GitHub requests of its own, and issuing it per file lost 8 of 54 183 reads of a full rebuild on
 * 25.12.2026 to refusals that carried no rate limit signal. The token lives an hour; a batch is
 * processed within one queue delivery. A refused issue is not kept, so the next file asks again.
 * Team sources keep a fresh broker lease per file: the broker re-checks the user's access each time.
 */
interface BatchTokens { personal?: ReadLease }

export async function readLease(
  env: ReindexEnv, ctx: UserContext, source: string, owner: string, repo: string, request: typeof fetch = fetch,
): Promise<ReadLease | null> {
  const attempt = () => repositoryToken(env, ctx, source, "read", () => getInstallationToken(env, ctx.userId, owner, repo, request));
  // Personal sources use the App installation token, which has no per-read broker step to retry.
  if (!teamRepositoryName(source)) return attempt();
  for (const delay of TEAM_TOKEN_RETRY_DELAYS_MS) {
    try {
      const lease = await attempt();
      if (lease) return lease;
    } catch (err) {
      console.warn(JSON.stringify({ phase: "team_token_issue_error", error: err instanceof Error ? err.name : "unknown" }));
    }
    if (!ctx.userId || !await activeTeamBinding(env, ctx.userId, source)) return null;
    console.log(JSON.stringify({ phase: "team_token_retry", delay_ms: delay }));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return attempt();
}

/**
 * Read file content from GitHub via App Installation Token (GET, distinct from writeToGitHub's PUT).
 * `missing` (WP-607): the file is not at HEAD on a second read, and the repository itself is
 * reachable with this token and is the same repository (id) — so a push named the file and a
 * later push removed or renamed it before this job ran. A bare 404 does not prove that: GitHub
 * also answers 404 for a repository the token cannot see. With a non-empty path prefix the
 * webhook's repo-root paths would not resolve at all, so 404 stays a failure there.
 */
async function readFromGitHub(
  env: ReindexEnv,
  ctx: UserContext,
  source: string,
  path: string,
  tokens: BatchTokens,
): Promise<{ content: string; reserveUntil: number | null } | { missing: true } | { failure: GitHubReadFailure } | { rateLimited: number }> {
  const userSource = ctx.sources.find((s) => s.source === source);
  if (!userSource) return { failure: "source_not_connected" };

  const owner = userSource.githubOwner;
  const repo = userSource.githubRepo;

  // Resolve both configured prefix and request path before auth or network I/O. A malformed
  // source configuration must never reach the installation-token or Contents endpoints.
  const fullPath = resolveSourcePath(userSource.pathPrefix, path).fullPath;

  // Token issue and reads both go through the watcher: a refused token can be a rate limit too.
  const github = watchRateLimit();
  const personal = !teamRepositoryName(source);
  let lease = personal ? tokens.personal : undefined;
  if (!lease) {
    const issued = await readLease(env, ctx, source, owner, repo, github.fetch);
    if (!issued) {
      const wait = github.waitSeconds();
      return wait !== null ? { rateLimited: wait } : { failure: "github_access_unavailable" };
    }
    lease = issued;
    if (personal) tokens.personal = issued;
  }
  const token = lease.token;
  try {

  const readContents = () => github.fetch(githubContentsApiUrl(owner, repo, fullPath), {
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "aisystant-knowledge",
    },
  });

  let resp = await readContents();
  if (resp.status === 404 && !userSource.pathPrefix) {
    await new Promise((resolve) => setTimeout(resolve, MISSING_RECHECK_DELAY_MS));
    resp = await readContents();
    if (resp.status === 404) {
      const repoResp = await github.fetch(`https://api.github.com/repos/${owner}/${repo}`, {
        redirect: "manual",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
      });
      if (repoResp.ok) {
        const repoJson = (await repoResp.json()) as { id?: number };
        if (lease.repositoryId === undefined || repoJson.id === lease.repositoryId) return { missing: true };
      }
    }
  }

  if (!resp.ok) {
    const wait = github.waitSeconds();
    return wait !== null ? { rateLimited: wait } : { failure: `github_http_${resp.status}` };
  }
  return { content: await resp.text(), reserveUntil: githubReserveResetAt(resp.headers) };
  } finally {
    // The batch's personal token is kept for the next file; its release is a no-op anyway.
    if (lease !== tokens.personal) await lease.release();
  }
}

/** Content hash for dedup — truncated to 16 chars, matches documents.hash VARCHAR(16). */
export async function contentHash(content: string): Promise<string> {
  const data = new TextEncoder().encode(content);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/**
 * Reindex specific files: read from GitHub, chunk, embed, upsert/delete in the personal Neon DB.
 * Private-only — renamed from the source's `reindexFiles` to avoid colliding with the public
 * knowledge-mcp `reindexFiles` in ../index.ts (different DB, different signature, untouched by
 * this file — same disambiguation as personalSearchDocuments/personalGetDocument).
 */
// WP-7 Ф98: error_details mirrors errors[] one-to-one in a structured form the
// webhook can aggregate per file; legacy errors[] is kept verbatim for existing
// consumers. path "*" marks a source-level failure that is not tied to one file.
export interface ReindexErrorDetail { path: string; action: string; reason: string }

export async function personalReindexFiles(
  env: ReindexEnv,
  req: ReindexRequest
): Promise<ReindexFilesResult> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const statusTable = KNOWLEDGE_TABLES.file_index_status(schema);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);
  const reindexJobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);
  const result: ReindexFilesResult = { processed: 0, deleted: 0, skipped: 0, errors: [], error_details: [], stale: false };
  const generation = req.generation ?? null;

  if (!req.user_id) {
    result.errors.push("Missing user_id: personal reindex requires authenticated user context");
    result.error_details.push({ path: "*", action: "n/a", reason: "missing user_id: authenticated user context required" });
    return result;
  }
  if (generation === null || !req.job_id) {
    const reason = "Missing job identity or generation: start a new reindex";
    result.stale = true;
    result.errors.push(reason);
    result.error_details.push({ path: "*", action: "n/a", reason });
    return result;
  }

  // The indexer must see the source it is rebuilding (index_state='reindexing'); readers don't.
  const ctx = await resolveUserContext(env, req.user_id, { includeReindexing: true });

  if (!ctx.userId) {
    result.errors.push(`Invalid user context for user_id=${req.user_id}`);
    result.error_details.push({ path: "*", action: "n/a", reason: `invalid user context for user_id=${req.user_id}` });
    return result;
  }

  if (!ctx.sourceNames.includes(req.source)) {
    result.errors.push(`Unknown source: ${req.source}. User sources: ${ctx.sourceNames.join(", ")}`);
    result.error_details.push({ path: "*", action: "n/a", reason: `unknown source: ${req.source}` });
    return result;
  }

  // Cheap early exit; the transaction-level fence below is the actual guarantee.
  const genRows = await sql`
    SELECT index_generation FROM ${sql.unsafe(userSourcesTable)}
    WHERE user_id = ${ctx.userId} AND source = ${req.source}
    LIMIT 1
  `;
  if (generationColumn(genRows[0]?.index_generation) !== generation) {
    result.stale = true;
    return result;
  }
  const userId = ctx.userId;
  type PersonalQuery = ReturnType<typeof sql>;
  // Takes a factory so the fence is built (and, in tests, observed) strictly before the
  // statements it guards — mirroring its position as the first statement of the batch.
  const fenced = (build: () => PersonalQuery[]): PersonalQuery[] => {
    const fence = generationFence(sql, userSourcesTable, userId, req.source, generation);
    // A separate statement starts a fresh READ COMMITTED snapshot AFTER acquiring the
    // source lock. A pre-wait snapshot could still see a job removed by purge/reconnect.
    const jobFence = sql`
      SELECT 1 / (
        SELECT COUNT(*) FROM ${sql.unsafe(reindexJobsTable)}
        WHERE id = ${req.job_id}::uuid AND user_id = ${userId} AND source = ${req.source}
          AND generation = ${generation} AND status = 'running'
      )::int AS job_fence
    `;
    return [fence, jobFence, ...build()];
  };

  let githubRateLimited = req.github_rate_limited === true;
  const recordRateLimited = async (path: string, action: string): Promise<void> => {
    const reason = "cannot read from GitHub: github_rate_limited";
    result.errors.push(`Cannot read ${path} from GitHub (github_rate_limited)`);
    result.error_details.push({ path, action, reason });
    await sql.transaction(fenced(() => [buildIndexStatusErrorQuery(sql, statusTable, req.source, userId, path, reason)]));
  };

  const tokens: BatchTokens = {};
  for (const file of req.files) {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeRepositoryPath(file.path);
    } catch (err) {
      result.errors.push(`${file.path}: ${err instanceof Error ? err.message : "invalid path"}`);
      result.error_details.push({ path: file.path, action: file.action, reason: err instanceof Error ? err.message : "invalid path" });
      continue;
    }

    if (!normalizedPath.endsWith(".md")) {
      result.skipped++;
      continue;
    }

    try {
      if (file.action === "removed") {
        // Delete document rows and status row together — a status left behind
        // after its document is gone would report 'indexed' on a file that no
        // longer exists (WP-7 Ф97.2, Codex round 1 finding).
        await sql.transaction(fenced(() => [
          buildDeleteDocumentQuery(sql, documentsTable, req.source, userId, normalizedPath),
          buildDeleteIndexStatusQuery(sql, statusTable, req.source, userId, normalizedPath),
        ]));
        result.deleted++;
        continue;
      }

      assertIndexablePath(normalizedPath);

      // Asking GitHub again while limited can get the App banned: once a batch may no longer wait,
      // its remaining reads are recorded as failed without a request.
      if (githubRateLimited) {
        await recordRateLimited(normalizedPath, file.action);
        continue;
      }

      // A genuinely empty (0-byte) file reads as { content: "" }, not as a failure
      // (WP-7 Ф97.2 cold review) — it must not be marked 'error' in file_index_status.
      // The failure code keeps the cause visible to the operator notice (WP-607).
      const read = await readFromGitHub(env, ctx, req.source, normalizedPath, tokens);
      if ("rateLimited" in read) {
        if (req.defer_on_rate_limit) {
          // Stop the batch: every later read would be refused too. Files from this one on keep
          // their previous index and status; the consumer puts the batch off until the reset.
          result.rate_limited = { wait_seconds: read.rateLimited };
          return result;
        }
        githubRateLimited = true;
        await recordRateLimited(normalizedPath, file.action);
        continue;
      }
      if ("missing" in read) {
        // Gone from HEAD after the push that named it. Rows are left as they are: the push that
        // removed the file carries action=removed and deletes them, and deleting here could wipe
        // the rows a concurrent job just wrote for a re-added file (WP-607 cold review).
        console.log(JSON.stringify({ phase: "file_missing_at_head", job_id: req.job_id, source: req.source }));
        result.skipped++;
        continue;
      }
      if ("failure" in read) {
        const reason = `cannot read from GitHub: ${read.failure}`;
        result.errors.push(`Cannot read ${normalizedPath} from GitHub (${read.failure})`);
        result.error_details.push({ path: normalizedPath, action: file.action, reason });
        await sql.transaction(fenced(() => [buildIndexStatusErrorQuery(sql, statusTable, req.source, userId, normalizedPath, reason)]));
        continue;
      }
      const content = read.content;
      if (read.reserveUntil !== null) result.reserve_until = Math.max(result.reserve_until ?? 0, read.reserveUntil);

      // Closed by its owner (DP.ARCH.015 §3.4): checked before the size check and the hash skip, so a file closed after it
      // was indexed loses its chunks and its status row on the next run, as if it had been removed.
      if (isClosedToPlatform(content)) {
        await sql.transaction(fenced(() => [
          buildDeleteDocumentQuery(sql, documentsTable, req.source, userId, normalizedPath),
          buildDeleteIndexStatusQuery(sql, statusTable, req.source, userId, normalizedPath),
        ]));
        result.skipped++;
        continue;
      }

      if (content.length > MAX_FILE_SIZE) {
        result.skipped++;
        // Unlike the hash-match skip below, this file will never become
        // searchable as-is — the user needs to see that, not just silence
        // (WP-7 Ф97.2: this is the gap the phase exists to close).
        await sql.transaction(fenced(() => [buildIndexStatusErrorQuery(sql, statusTable, req.source, userId, normalizedPath, `file exceeds max size (${MAX_FILE_SIZE} bytes), skipped from indexing`)]));
        continue;
      }

      // Screened at every run, before the hash skip below, so a file indexed before this check (or
      // before a secret was added to it) leaves the index on the next rebuild (DP.ARCH.015 §3.4).
      const screen = screenForIndex(content);
      if (screen.secrets.length > 0) {
        await sql.transaction(fenced(() => [
          buildDeleteDocumentQuery(sql, documentsTable, req.source, userId, normalizedPath),
          buildIndexStatusKeptOutQuery(sql, statusTable, req.source, userId, normalizedPath, keptOutReason(screen.secrets), screen.secrets),
        ]));
        result.skipped++;
        continue;
      }

      // A blank file has nothing to embed (the embeddings service rejects an empty input and the whole
      // job used to fail). Drop any previously indexed chunks and record the file as indexed-empty.
      if (content.trim() === "") {
        const emptyHash = await contentHash(content);
        await sql.transaction(fenced(() => [
          buildDeleteDocumentQuery(sql, documentsTable, req.source, userId, normalizedPath),
          buildIndexStatusSuccessQuery(sql, statusTable, req.source, userId, normalizedPath, emptyHash),
        ]));
        result.skipped++;
        continue;
      }

      // Check hash — skip only if unchanged AND already on v2. A hash match on
      // a still-legacy row must NOT skip — it would never get backfilled to v2
      // otherwise, since a reindex re-run is the only backfill path and most
      // content doesn't change between runs (WP-7 Ф94).
      const hash = await contentHash(content);
      const chunkPrefix = documentChunkPrefix(normalizedPath);
      const existing = await sql`
        SELECT hash, protocol_version FROM ${sql.unsafe(documentsTable)}
        WHERE (filename = ${normalizedPath} OR left(filename, char_length(${chunkPrefix})) = ${chunkPrefix})
          AND source = ${req.source} AND user_id = ${userId}
        LIMIT 1
      `;
      if (existing.length > 0 && existing[0].hash === hash && existing[0].protocol_version === 2) {
        result.skipped++;
        // Already indexed at this exact content version — confirm it in
        // status too, or a retry after a partial batch failure would leave
        // this file's status permanently unset even though it IS searchable
        // (WP-7 Ф97.2, round 1 consensus point 3).
        await sql.transaction(fenced(() => [
          buildIndexStatusSuccessQuery(sql, statusTable, req.source, userId, normalizedPath, hash, screen.notices),
        ]));
        continue;
      }

      const chunks = chunkContent(content);
      const sourceType = ctx.sources.find((s) => s.source === req.source)?.sourceType || "ds";
      const embeddings = await mapWithConcurrency(chunks, 4, c => personalGetEmbedding(env.OPENROUTER_API_KEY ?? "", c.slice(0, 8000)));

      // Delete old chunks (both protocol versions), insert the new v2 set, and
      // upsert the success status as ONE transaction — a mid-write crash can
      // never leave a partial document visible to readers (WP-7 Ф94), and can
      // never leave new chunks committed without a matching status update
      // (WP-7 Ф97.2, this is what closes the split-transaction race).
      await withTransientDbRetry(() => sql.transaction(fenced(() => [
        buildDeleteDocumentQuery(sql, documentsTable, req.source, userId, normalizedPath),
        ...chunks.map((c, i) => sql`
          INSERT INTO ${sql.unsafe(documentsTable)}
            (filename, content, source, source_type, hash, embedding, search_vector, user_id, chunk_ordinal, protocol_version)
          VALUES (
            ${normalizedPath}, ${c}, ${req.source}, ${sourceType}, ${hash},
            ${`[${embeddings[i].join(",")}]`}::vector, to_tsvector('simple', ${c}), ${userId}, ${i + 1}, 2
          )
        `),
        buildIndexStatusSuccessQuery(sql, statusTable, req.source, userId, normalizedPath, hash, screen.notices),
      ])));

      result.processed++;
    } catch (err) {
      if (isFenceViolation(err)) {
        // Superseded mid-batch: the failed transaction published nothing; stop touching this source.
        result.stale = true;
        break;
      }
      const reason = err instanceof Error ? err.message : "unknown error";
      // The tag keeps the dependency stage and code for the operator notice (WP-568 Ф10, 14.11).
      result.errors.push(`${file.path}: ${err instanceof ReadFailure ? tagDependencyFailure(reason, err) : reason}`);
      result.error_details.push({ path: file.path, action: file.action, reason });
      await sql.transaction(fenced(() => [buildIndexStatusErrorQuery(sql, statusTable, req.source, userId, normalizedPath, reason)])).catch((statusErr: unknown) => {
        if (isFenceViolation(statusErr)) result.stale = true;
      });
      if (result.stale) break;
    }
  }

  return result;
}

// --- GitHub Trees listing (faithful port of personal-knowledge-mcp/src/index.ts:2429-2493) ---

interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
  url?: string;
}

type ReadTree = (sha: string, recursive: boolean) => Promise<{ tree: GitHubTreeEntry[]; truncated: boolean }>;

/** Tree requests one listing may make when a repository is too large for one answer. */
export const MAX_TREE_REQUESTS = 500;
const TREE_LISTING_CONCURRENCY = 6;

/**
 * Every entry of a repository tree, with paths from the repository root. GitHub cuts a recursive
 * answer off at 100 000 entries or 7 MB (`truncated: true`); then that tree is read one level
 * down and each subtree is listed the same way (WP-589 F31: MC-sessions, about 30 000 notes,
 * could not be rebuilt at all). The walk goes level by level, so at most
 * TREE_LISTING_CONCURRENCY requests run at once over the whole listing, and the first failure
 * stops every branch. A single directory too large for one answer fails the listing, as does
 * running out of the request budget: a partial list would publish a partial index.
 */
export async function listTreeEntries(
  readTree: ReadTree, rootSha: string, budget: { requestsLeft: number },
): Promise<GitHubTreeEntry[]> {
  const entries: GitHubTreeEntry[] = [];
  let stopped = false;
  const read = (sha: string, recursive: boolean) => {
    if (stopped) throw new Error("Cannot enumerate repository: listing stopped after an earlier failure");
    if (budget.requestsLeft <= 0) {
      throw new Error(`Cannot enumerate repository: GitHub tree needs more than ${MAX_TREE_REQUESTS} requests to list completely`);
    }
    budget.requestsLeft--;
    return readTree(sha, recursive);
  };
  const withPrefix = (tree: GitHubTreeEntry[], prefix: string) => tree.map(entry => ({ ...entry, path: prefix + entry.path }));

  let frontier = [{ sha: rootSha, prefix: "" }];
  while (frontier.length > 0) {
    const next: { sha: string; prefix: string }[] = [];
    await mapWithConcurrency(frontier, TREE_LISTING_CONCURRENCY, async ({ sha, prefix }) => {
      try {
        const whole = await read(sha, true);
        if (!whole.truncated) {
          entries.push(...withPrefix(whole.tree, prefix));
          return;
        }
        const level = await read(sha, false);
        if (level.truncated) {
          throw new Error(`Cannot enumerate repository: GitHub directory "${prefix || "/"}" is too large to list completely`);
        }
        entries.push(...withPrefix(level.tree, prefix));
        for (const entry of level.tree) {
          if (entry.type === "tree") next.push({ sha: entry.sha, prefix: `${prefix}${entry.path}/` });
        }
      } catch (err) {
        stopped = true;
        throw err;
      }
    });
    frontier = next;
  }
  return entries;
}

/** Restrict a recursive Git tree to the configured directory segment, then relativize it. */
export function relativeMarkdownPathsFromTree(
  tree: GitHubTreeEntry[],
  pathPrefix: string,
): string[] {
  const normalizedPrefix = pathPrefix ? normalizeRepositoryPath(pathPrefix) : "";
  const prefixBoundary = normalizedPrefix ? `${normalizedPrefix}/` : "";

  return tree
    .filter(entry => entry.type === "blob" && entry.path.endsWith(".md"))
    .filter(entry => !prefixBoundary || entry.path.startsWith(prefixBoundary))
    .map(entry => prefixBoundary ? entry.path.slice(prefixBoundary.length) : entry.path)
    .filter(path => path.length > 0);
}

/** A failed enumeration request; a rate limit refusal says when a new rebuild can start. */
async function enumerationFailure(request: string, resp: Response): Promise<Error> {
  const wait = await rateLimitWait(resp);
  if (wait !== null) {
    const retryAt = new Date(Date.now() + wait * 1000).toISOString();
    return new Error(`Cannot enumerate repository: GitHub rate limit reached, start the rebuild again after ${retryAt}`);
  }
  return new Error(`Cannot enumerate repository: GitHub ${request} request failed (${resp.status})`);
}

/**
 * List all .md files in a source repo via GitHub Trees API (recursive, single call).
 * Returns paths relative to pathPrefix (same shape as webhook ReindexFile).
 */
async function listMdFilesViaTrees(env: ReindexEnv, ctx: UserContext, source: string): Promise<string[]> {
  const userSource = ctx.sources.find((s) => s.source === source);
  if (!userSource) throw new Error("Cannot enumerate repository: source is unavailable");

  // Validate the configured source boundary before token acquisition or GitHub metadata calls.
  // Keep the canonical prefix for the later tree-boundary filter.
  let normalizedPrefix: string;
  try {
    normalizedPrefix = userSource.pathPrefix
      ? normalizeRepositoryPath(userSource.pathPrefix)
      : "";
  } catch {
    throw new Error("Cannot enumerate repository: invalid source path prefix");
  }

  const lease = await repositoryToken(env, ctx, source, "read", () => getInstallationToken(env, ctx.userId, userSource.githubOwner, userSource.githubRepo));
  if (!lease) throw new Error("Cannot enumerate repository: GitHub user access unavailable");
  const token = lease.token;
  try {

  const repoResp = await fetch(`https://api.github.com/repos/${userSource.githubOwner}/${userSource.githubRepo}`, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
  });
  if (!repoResp.ok) throw await enumerationFailure("metadata", repoResp);
  const repoJson = (await repoResp.json()) as { default_branch?: string | null; id?: number; empty?: boolean; size?: number };
  if (lease.repositoryId !== undefined && repoJson.id !== lease.repositoryId) {
    throw new Error("Cannot enumerate repository: identity changed");
  }
  const branch = repoJson.default_branch;
  if (lease.repositoryId !== undefined && !branch && (repoJson.size === 0 || repoJson.empty === true)) return [];
  if (typeof branch !== "string" || !branch) throw new Error("Cannot enumerate repository: missing default branch");

  const branchResp = await fetch(githubBranchApiUrl(userSource.githubOwner, userSource.githubRepo, branch), {
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
  });
  if (!branchResp.ok) {
    // GitHub reports default_branch="main" for a newly created repository even
    // before its first commit. Confirm that no branches exist before treating a
    // missing default branch as an empty repository.
    if (branchResp.status === 404 && (repoJson.size === 0 || repoJson.empty === true)) {
      const branchesResp = await fetch(
        `https://api.github.com/repos/${userSource.githubOwner}/${userSource.githubRepo}/branches?per_page=1`,
        { redirect: "manual", headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" } },
      );
      if (branchesResp.ok) {
        const branches = await branchesResp.json();
        if (Array.isArray(branches) && branches.length === 0) return [];
      }
    }
    throw await enumerationFailure("branch", branchResp);
  }
  const branchJson = (await branchResp.json()) as { commit?: { sha?: string } };
  const commitSha = branchJson.commit?.sha;
  if (typeof commitSha !== "string" || !commitSha) throw new Error("Cannot enumerate repository: missing branch commit");

  const readTree: ReadTree = async (sha, recursive) => {
    const treeResp = await fetch(`https://api.github.com/repos/${userSource.githubOwner}/${userSource.githubRepo}/git/trees/${encodeURIComponent(sha)}${recursive ? "?recursive=1" : ""}`, {
      redirect: "manual",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
    });
    if (!treeResp.ok) throw await enumerationFailure("tree", treeResp);
    const treeJson = (await treeResp.json()) as { tree?: GitHubTreeEntry[]; truncated?: boolean };
    if (!Array.isArray(treeJson.tree)) throw new Error("Cannot enumerate repository: missing or invalid GitHub tree");
    return { tree: treeJson.tree, truncated: treeJson.truncated === true };
  };
  const entries = await listTreeEntries(readTree, commitSha, { requestsLeft: MAX_TREE_REQUESTS });
  return relativeMarkdownPathsFromTree(entries, normalizedPrefix);
  } finally {
    await lease.release();
  }
}

// --- Reindex jobs: producer + status (faithful port of index.ts:2495-2660) ---

export interface ReindexSourceResult {
  job_id: string;
  status: "running" | "cooldown" | "failed" | "skipped";
  message: string;
  source: string;
}

/**
 * Shared tail of both reindex paths: update the job row to 'running', chunk `files` into
 * ReindexBatchMessages of REINDEX_BATCH_SIZE, sendBatch to REINDEX_QUEUE. `kind` gates whether
 * a zero-file completion is allowed to flip user_sources.index_state — only 'full' may (WP-545
 * Ф13, peer-session 2026-09-18-12-wp545-f13-reindex-impl, consensus with Kimi+Codex): an
 * 'incremental' job finishing (including trivially, with zero files) must never mark a source
 * 'ready' while an unrelated full rebuild could still be in flight.
 */
async function enqueueReindexBatches(
  env: ReindexEnv,
  sql: ReturnType<typeof personalDb>,
  reindexJobsTable: string,
  userSourcesTable: string,
  params: {
    jobId: string;
    userId: string;
    source: string;
    files: { path: string; action: "modified" | "removed" }[];
    kind: "full" | "incremental";
    generation: number | null;
  },
): Promise<ReindexSourceResult> {
  const { jobId, userId, source, files, kind, generation } = params;
  const expectedBatches = Math.ceil(files.length / REINDEX_BATCH_SIZE);

  // Incident 29.10: callers hit their 20s deadline although the work after the 202 is cheap. Per-stage
  // timings (WP-545 Ф20) show whether the time goes to the database update or to the queue send.
  const { ms: updateRunningMs } = await timedStage("update_running", { job_id: jobId, source }, () => sql`UPDATE ${sql.unsafe(reindexJobsTable)}
    SET status = 'running', total = ${files.length}, expected_batches = ${expectedBatches},
        last_heartbeat_at = NOW()
    WHERE id = ${jobId}::uuid`);

  if (files.length === 0) {
    await finishJob(sql, reindexJobsTable, jobId, "succeeded", { env });
    if (kind === "full") {
      await setSourceIndexState(sql, userSourcesTable, reindexJobsTable, userId, source, generation, "ready", jobId);
    }
    return { job_id: jobId, status: "running", message: `No files to reindex for ${source}.`, source };
  }

  const batches: ReindexBatchMessage[] = [];
  for (let i = 0, batchIndex = 0; i < files.length; i += REINDEX_BATCH_SIZE, batchIndex++) {
    batches.push({
      job_id: jobId,
      user_id: userId,
      source,
      kind,
      batch_index: batchIndex,
      files: files.slice(i, i + REINDEX_BATCH_SIZE),
    });
  }

  // CF Queues sendBatch limit is ~256KB total payload — send in chunks of 20 to stay within it.
  const SEND_CHUNK_SIZE = 20;
  const sendStartedAt = Date.now();
  try {
    for (let i = 0; i < batches.length; i += SEND_CHUNK_SIZE) {
      const chunk = batches.slice(i, i + SEND_CHUNK_SIZE);
      await env.REINDEX_QUEUE!.sendBatch(chunk.map((b) => ({ body: b })));
    }
  } catch (err) {
    console.error(JSON.stringify({
      phase: "enqueue_error", job_id: jobId, source, kind, batches: batches.length,
      update_running_ms: updateRunningMs, send_batch_ms: Date.now() - sendStartedAt,
      error: err instanceof Error ? err.message : String(err),
    }));
    throw err;
  }

  console.log(JSON.stringify({
    phase: "enqueue", job_id: jobId, source, kind, total_files: files.length, batches: batches.length,
    update_running_ms: updateRunningMs, send_batch_ms: Date.now() - sendStartedAt,
  }));

  return {
    job_id: jobId,
    status: "running",
    message: `Reindex started for ${source}: ${files.length} file(s) in ${batches.length} batch(es). Poll reindex_status with job_id.`,
    source,
  };
}

/**
 * Start an async reindex job: list files via GitHub Trees, split into batches of
 * REINDEX_BATCH_SIZE, enqueue via env.REINDEX_QUEUE.sendBatch, return job_id immediately.
 * handleQueue (below) processes each batch ≤30s.
 *
 * Cooldown: refuse new job if a job for the same (user, source) started within last 60s.
 *
 * No caller yet in this codebase — connectSource (../layers/personal.ts) still hardcodes
 * reindex_triggered:false; wiring the trigger is Деплой-2 группа В.
 */
export interface StartReindexJobOptions {
  /**
   * A 'pending' job pre-created by connectSource's rebind transaction (WP-560 Ф3). Cooldown is
   * skipped: the old index is already purged, so this reindex must run regardless of recency.
   */
  jobId?: string;
}

function notOnSearchList(jobId: string, source: string): ReindexSourceResult {
  return {
    job_id: jobId,
    status: "skipped",
    message: `${source} is connected but not on the person's search list (${NOT_ON_SEARCH_LIST}); connect_source puts it there`,
    source,
  };
}

export async function startReindexJob(
  env: ReindexEnv,
  userId: string,
  source: string,
  options: StartReindexJobOptions = {},
): Promise<ReindexSourceResult> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const reindexJobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);

  // A pre-created job (rebind) that never gets started leaves its source fail-closed with a
  // 'pending' job nobody owns. Any DB failure before the job is running must therefore land in
  // a diagnosable state: job 'failed' + source 'failed' (fenced on the job's own generation).
  const failPreCreatedJob = async (reason: string): Promise<void> => {
    if (!options.jobId) return;
    await sql.transaction([
      sql`SELECT source FROM ${sql.unsafe(userSourcesTable)}
          WHERE user_id = ${userId} AND source = ${source} FOR UPDATE`,
      sql`
        UPDATE ${sql.unsafe(reindexJobsTable)}
        SET status = 'failed', finished_at = NOW(), errors = ${JSON.stringify([reason])}::jsonb
        WHERE id = ${options.jobId}::uuid AND user_id = ${userId} AND source = ${source} AND status = 'pending'
      `,
      sql`
      UPDATE ${sql.unsafe(userSourcesTable)} u
      SET index_state = 'failed'
      FROM ${sql.unsafe(reindexJobsTable)} j
      WHERE j.id = ${options.jobId}::uuid AND j.user_id = u.user_id AND j.source = u.source
        AND u.index_state = 'reindexing' AND u.index_generation = j.generation
      `,
    ]).catch((cleanupErr: unknown) => {
      console.error(JSON.stringify({ phase: "pre_created_job_fail_cleanup_failed", job_id: options.jobId, source, error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) }));
    });
  };

  let rows: Record<string, unknown>[];
  try {
    if (!options.jobId) {
      const recent = await sql`
        SELECT id, status, started_at FROM ${sql.unsafe(reindexJobsTable)}
        WHERE user_id = ${userId} AND source = ${source}
          AND started_at > NOW() - (${REINDEX_COOLDOWN_SECONDS} * INTERVAL '1 second')
        ORDER BY started_at DESC LIMIT 1
      `;
      if (recent.length > 0) {
        const row = recent[0];
        return {
          job_id: row.id as string,
          status: "cooldown",
          message: row.status === "running"
            ? `Reindex already running for ${source} (job ${row.id}). Poll with reindex_status.`
            : `Reindex for ${source} was started within last ${REINDEX_COOLDOWN_SECONDS}s (job ${row.id}). Retry later.`,
          source,
        };
      }
    }

    if (!env.REINDEX_QUEUE) {
      await failPreCreatedJob("REINDEX_QUEUE binding missing");
      return { job_id: options.jobId ?? "", status: "failed", message: "REINDEX_QUEUE binding missing — reindex is unavailable in this deployment", source };
    }

    // Every job carries the source's current generation so the consumer can fence its writes.
    rows = options.jobId
      ? await sql`
          SELECT id, generation, status FROM ${sql.unsafe(reindexJobsTable)}
          WHERE id = ${options.jobId}::uuid AND user_id = ${userId} AND source = ${source}
          LIMIT 1
        `
      : (await sql.transaction([
          // An active source whose index is 'failed' (disconnected and cleaned, then reactivated
          // outside connect_source, e.g. by the GitHub app) would be rebuilt but never become
          // 'ready': only 'reindexing' may turn 'ready'. Start it as a recovery: new generation.
          // Both statements require the source to be on the person's search list, so a source the
          // GitHub service created without an explicit act gets no job and no state change.
          sql`
            UPDATE ${sql.unsafe(userSourcesTable)} AS user_source
            SET index_state = 'reindexing', index_generation = index_generation + 1
            WHERE user_id = ${userId} AND source = ${source} AND index_state = 'failed'
              AND ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))}
          `,
          sql`
            INSERT INTO ${sql.unsafe(reindexJobsTable)} (user_id, source, status, generation)
            SELECT ${userId}, ${source}, 'pending', index_generation
            FROM ${sql.unsafe(userSourcesTable)} AS user_source
            WHERE user_id = ${userId} AND source = ${source}
              AND ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))}
            FOR UPDATE OF user_source
            RETURNING id, generation, status
          `,
        ]))[1];
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown error";
    await failPreCreatedJob(msg);
    return { job_id: options.jobId ?? "", status: "failed", message: `Failed to start reindex: ${msg}`, source };
  }
  if (rows.length === 0) {
    if (!options.jobId && await searchState(sql, userSourcesTable, userId, source) === NOT_ON_SEARCH_LIST) {
      return notOnSearchList("", source);
    }
    return {
      job_id: options.jobId ?? "",
      status: "failed",
      message: options.jobId ? `Job ${options.jobId} not found for ${source}` : `Unknown source: ${source}`,
      source,
    };
  }
  if (options.jobId && rows[0].status !== "pending") {
    // Already started (double call) or already finished — idempotent, not a failure.
    return {
      job_id: options.jobId,
      status: "cooldown",
      message: `Job ${options.jobId} is already ${String(rows[0].status)} for ${source}. Poll with reindex_status.`,
      source,
    };
  }
  const jobId = rows[0].id as string;
  const generation = generationColumn(rows[0].generation);

  // A pre-created job (rebind) is created together with the listing; a legacy listing may still
  // have expired since. Cancel it before any GitHub call: a missing consent is not a failure.
  if (options.jobId && await searchState(sql, userSourcesTable, userId, source) === NOT_ON_SEARCH_LIST) {
    await sql`
      UPDATE ${sql.unsafe(reindexJobsTable)}
      SET status = 'cancelled', finished_at = NOW(), errors = ${JSON.stringify([NOT_ON_SEARCH_LIST])}::jsonb
      WHERE id = ${jobId}::uuid AND status = 'pending'
    `;
    return notOnSearchList(jobId, source);
  }

  try {
    const ctx = await resolveUserContext(env, userId, { includeReindexing: true });
    if (!ctx.sourceNames.includes(source)) {
      await finishJob(sql, reindexJobsTable, jobId, "failed", { env, errors: [`Unknown source: ${source}`] });
      await setSourceIndexState(sql, userSourcesTable, reindexJobsTable, userId, source, generation, "failed", jobId);
      return { job_id: jobId, status: "failed", message: `Unknown source: ${source}`, source };
    }

    const paths = await listMdFilesViaTrees(env, ctx, source);

    return await enqueueReindexBatches(env, sql, reindexJobsTable, userSourcesTable, {
      jobId,
      userId,
      source,
      files: paths.map((p) => ({ path: p, action: "modified" as const })),
      kind: "full",
      generation,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown error";
    await finishJob(sql, reindexJobsTable, jobId, "failed", { env, errors: [err instanceof ReadFailure ? tagDependencyFailure(msg, err) : msg] });
    // Fail-closed stays visible as 'failed', never silently 'ready' (WP-560 Ф3).
    await setSourceIndexState(sql, userSourcesTable, reindexJobsTable, userId, source, generation, "failed", jobId);
    return { job_id: jobId, status: "failed", message: `Failed to start reindex: ${msg}`, source };
  }
}

export interface StartIncrementalReindexJobResult {
  status: "queued" | "skipped" | "failed";
  reason?: string;
  job_id?: string;
  message: string;
  rejected_paths?: string[];
}

/** Runs one database stage and reports its duration; a stage that fails still leaves a timed log
 * line (a slow-then-rejected query is exactly the case a success-only log would hide) and rethrows. */
async function timedStage<T>(
  stage: string,
  context: Record<string, unknown>,
  run: () => PromiseLike<T>,
): Promise<{ value: T; ms: number }> {
  const startedAt = Date.now();
  try {
    const value = await run();
    return { value, ms: Date.now() - startedAt };
  } catch (err) {
    console.error(JSON.stringify({
      phase: "reindex_stage_error", stage, ...context,
      elapsed_ms: Date.now() - startedAt, error: err instanceof Error ? err.message : String(err),
    }));
    throw err;
  }
}

/**
 * Webhook-push counterpart to startReindexJob: enqueue exactly the files a single push
 * changed (already known — no GitHub Trees listing), skip the 60s cooldown (a push is a
 * discrete event, not a recency-guarded manual trigger), and never touch user_sources.index_state
 * (kind='incremental', see enqueueReindexBatches). WP-545 Ф13, peer-session
 * 2026-09-18-12-wp545-f13-reindex-impl (design consensus + Kimi/Codex implementation review).
 *
 * Active-source gating is the INSERT...SELECT...WHERE below (atomic with job creation — no
 * TOCTOU window between "is this source connected and enabled" and "create the job row", same
 * pattern startReindexJob already uses). The probe SELECT above it is informational only, for a
 * precise skip `reason` — if the source's state changes in the gap between the two queries, the
 * atomic INSERT's outcome is authoritative and the reason falls back to "state_changed_during_check".
 */
export async function startIncrementalReindexJob(
  env: ReindexEnv,
  userId: string,
  source: string,
  files: { path: string; action: "added" | "modified" | "removed" }[],
): Promise<StartIncrementalReindexJobResult> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const reindexJobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);

  if (source.includes("/")) {
    // Checked before the team lease: an unlisted team source is missing from the context, which
    // the lease would otherwise report as lost GitHub access.
    if (await searchState(sql, userSourcesTable, userId, source) === NOT_ON_SEARCH_LIST) {
      return { status: "skipped", reason: NOT_ON_SEARCH_LIST, message: `Not indexing ${source}: ${NOT_ON_SEARCH_LIST}` };
    }
    const context = await resolveUserContext(env, userId);
    const lease = await repositoryToken(env, context, source, "read", async () => null);
    if (!lease) return { status: "skipped", reason: "github_permission_removed",
      message: "GitHub access to this team repository is no longer available" };
    await lease.release();
  }

  const indexable: { path: string; action: "modified" | "removed" }[] = [];
  const rejected: string[] = [];
  for (const f of files) {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeRepositoryPath(f.path);
    } catch {
      rejected.push(f.path);
      continue;
    }
    if (!normalizedPath.endsWith(".md")) continue; // matches personalReindexFiles' own silent non-.md skip
    try {
      assertIndexablePath(normalizedPath);
    } catch {
      rejected.push(f.path);
      continue;
    }
    indexable.push({ path: normalizedPath, action: f.action === "added" ? "modified" : f.action });
  }

  if (indexable.length === 0) {
    return {
      status: "skipped",
      reason: "no_indexable_files",
      message: `No indexable files for ${source}`,
      rejected_paths: rejected.length > 0 ? rejected : undefined,
    };
  }

  const { value: probe, ms: probeMs } = await timedStage("probe", { source }, () => sql`
    SELECT active, auto_reindex_enabled,
      ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))} AS searchable
    FROM ${sql.unsafe(userSourcesTable)} AS user_source
    WHERE user_id = ${userId} AND source = ${source}
    LIMIT 1
  `);

  let rows: Record<string, unknown>[];
  let insertMs: number;
  try {
    ({ value: rows, ms: insertMs } = await timedStage("insert", { source }, () => sql`
      INSERT INTO ${sql.unsafe(reindexJobsTable)} (user_id, source, status, generation, kind)
      SELECT ${userId}, ${source}, 'pending', index_generation, 'incremental'
      FROM ${sql.unsafe(userSourcesTable)} AS user_source
      WHERE user_id = ${userId} AND source = ${source}
        AND auto_reindex_enabled = true
        AND ${sql.unsafe(searchableCondition("user_source", searchListTableFor(userSourcesTable)))}
      FOR UPDATE OF user_source
      RETURNING id, generation
    `));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown error";
    return { status: "failed", message: `Failed to create incremental reindex job: ${msg}` };
  }

  if (rows.length === 0) {
    let reason = "source_not_active_for_user";
    if (probe.length > 0) {
      const row = probe[0];
      if (row.active === true && row.auto_reindex_enabled === false) reason = "auto_reindex_disabled";
      else if (row.active === false) reason = "source_not_active_for_user";
      else if (row.searchable !== true) reason = NOT_ON_SEARCH_LIST;
      else reason = "state_changed_during_check";
    }
    return { status: "skipped", reason, message: `Not indexing ${source}: ${reason}` };
  }

  const jobId = rows[0].id as string;
  const generation = generationColumn(rows[0].generation);
  console.log(JSON.stringify({
    phase: "incremental_job_created", job_id: jobId, source, files: indexable.length,
    probe_ms: probeMs, insert_ms: insertMs,
  }));

  try {
    const result = await enqueueReindexBatches(env, sql, reindexJobsTable, userSourcesTable, {
      jobId,
      userId,
      source,
      files: indexable,
      kind: "incremental",
      generation,
    });
    return { status: "queued", job_id: jobId, message: result.message };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown error";
    await finishJob(sql, reindexJobsTable, jobId, "failed", { env, errors: [msg] });
    return { status: "failed", job_id: jobId, message: `Failed to enqueue incremental reindex: ${msg}` };
  }
}

export interface ReindexStatusResult {
  job_id: string;
  source: string;
  status: string;
  kind: string;
  processed: number;
  skipped: number;
  deleted: number;
  total: number | null;
  errors: string[];
  started_at: string;
  finished_at: string | null;
  /** What the secret and sensitivity screen shows for the source now, after every run so far — not a
   * snapshot of this job (DP.ARCH.015 §3.4, migration 042). */
  source_screening: ReindexScreening;
  /** Set while a running job waits for GitHub's rate limit to reset: no batch reads before this time. */
  paused_until: string | null;
}

/** Shown to the owner: files kept out for a suspected secret, and files indexed with other findings. */
export interface ReindexScreening {
  /** Files with a suspected secret, kept out of the index; kinds only, never the matched text. */
  kept_out: Array<{ path: string; kinds: string[] }>;
  kept_out_total: number;
  /** Indexed files per finding kind (email, phone, high-entropy-string). */
  notices: Record<string, number>;
}

const KEPT_OUT_LIST_LIMIT = 50;

async function sourceScreening(sql: ReturnType<typeof personalDb>, statusTable: string, userId: string, source: string): Promise<ReindexScreening> {
  const [keptOut, keptOutTotal, notices] = await Promise.all([
    sql`
      SELECT filename, screen_findings FROM ${sql.unsafe(statusTable)}
      WHERE user_id = ${userId} AND source = ${source} AND status = 'kept_out'
      ORDER BY filename LIMIT ${KEPT_OUT_LIST_LIMIT}
    `,
    sql`
      SELECT COUNT(*)::int AS n FROM ${sql.unsafe(statusTable)}
      WHERE user_id = ${userId} AND source = ${source} AND status = 'kept_out'
    `,
    sql`
      SELECT kind, COUNT(*)::int AS n FROM ${sql.unsafe(statusTable)}, unnest(screen_findings) AS kind
      WHERE user_id = ${userId} AND source = ${source} AND status = 'indexed' AND kind NOT LIKE 'secret:%'
      GROUP BY kind ORDER BY kind
    `,
  ]);
  return {
    kept_out: keptOut.map((row: Record<string, unknown>) => ({ path: row.filename as string, kinds: (row.screen_findings as string[]).map(k => k.replace(/^secret:/, "")) })),
    kept_out_total: Number(keptOutTotal[0]?.n ?? 0),
    notices: Object.fromEntries(notices.map((row: Record<string, unknown>) => [row.kind as string, Number(row.n)])),
  };
}

export async function getReindexJobStatus(env: ReindexEnv, userId: string, jobId: string): Promise<ReindexStatusResult | null> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const reindexJobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);
  const rows = await sql`
    SELECT id, source, status, kind, processed, skipped, deleted, total, errors, started_at, finished_at,
      CASE WHEN status = 'running' AND last_heartbeat_at > NOW() THEN last_heartbeat_at END AS paused_until
    FROM ${sql.unsafe(reindexJobsTable)}
    WHERE id = ${jobId}::uuid AND user_id = ${userId}
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  const r = rows[0];
  const sourceScreeningNow = await sourceScreening(sql, KNOWLEDGE_TABLES.file_index_status(schema), userId, r.source as string);
  return {
    job_id: r.id as string,
    source: r.source as string,
    status: r.status as string,
    kind: r.kind as string,
    processed: r.processed as number,
    skipped: r.skipped as number,
    deleted: r.deleted as number,
    total: (r.total as number | null) ?? null,
    // The dependency tag is for the operator notice, not for the user reading the status.
    errors: ((r.errors as unknown[]) || []).map((e) => (typeof e === "string" ? withoutDependencyTag(e) : e)) as string[],
    started_at: (r.started_at as Date).toISOString(),
    finished_at: r.finished_at ? (r.finished_at as Date).toISOString() : null,
    source_screening: sourceScreeningNow,
    paused_until: r.paused_until ? (r.paused_until as Date).toISOString() : null,
  };
}

// --- Queue consumer (faithful port of index.ts:2917-3019) ---

/** Batches put off together wake spread over this many seconds, not all in the same second. */
const RATE_LIMIT_WAKE_SPREAD_SECONDS = 300;
/** A batch that has waited this long since its first pause records its files as failed instead. */
export const MAX_RATE_LIMIT_PAUSE_MS = 24 * 60 * 60 * 1000;

/**
 * Put a batch off until GitHub's rate limit resets (WP-589 F31). A new delayed message, not
 * msg.retry(): retries stop at max_retries=3 and go to the dead-letter queue, while a large
 * repository needs a pause for every hour of reading (30 000 files = about 6 hours).
 *
 * pauseJob: this batch was refused, so the whole job pauses until the reset. The pause is
 * last_heartbeat_at moved to the reset time: the watchdog and findLiveReindexJob (personal.ts)
 * treat a job as alive while that time is recent, and the other batches of the job wait for
 * it without asking GitHub (asking again while limited can get the App banned). It is written
 * before the message is sent, so a failure after it leaves the original message to be retried
 * instead of two delayed copies.
 */
async function deferBatchUntilRateLimitReset(
  env: ReindexEnv,
  sql: ReturnType<typeof personalDb>,
  reindexJobsTable: string,
  msg: Message<ReindexBatchMessage>,
  waitSeconds: number,
  options: { pauseJob: boolean },
): Promise<void> {
  if (!env.REINDEX_QUEUE) throw new Error("REINDEX_QUEUE binding missing: cannot put off a rate-limited batch");
  if (options.pauseJob) {
    await sql`
      UPDATE ${sql.unsafe(reindexJobsTable)}
      SET last_heartbeat_at = GREATEST(last_heartbeat_at, NOW() + (${waitSeconds} * INTERVAL '1 second'))
      WHERE id = ${msg.body.job_id}::uuid AND status = 'running'
    `;
  }
  const delaySeconds = Math.min(QUEUE_MAX_DELAY_SECONDS, waitSeconds + Math.floor(Math.random() * RATE_LIMIT_WAKE_SPREAD_SECONDS));
  const rateLimitedSince = msg.body.rate_limited_since ?? Date.now();
  await env.REINDEX_QUEUE.send({ ...msg.body, rate_limited_since: rateLimitedSince }, { delaySeconds });
  console.log(JSON.stringify({
    phase: "consume_deferred_rate_limit",
    job_id: msg.body.job_id, source: msg.body.source, batch_index: msg.body.batch_index,
    delay_seconds: delaySeconds, paused_job: options.pauseJob, waiting_ms: Date.now() - rateLimitedSince,
  }));
  msg.ack();
}

/**
 * Consumer for queue "reindex". Each message = one batch of up to REINDEX_BATCH_SIZE files.
 * Must finish per-message work within Cloudflare's 30s wall-clock limit (plus retries).
 *
 * Idempotency: personalReindexFiles() reads document hash before writing — re-delivery of the
 * same batch produces zero embeddings and zero INSERTs (skipped++). Ack/retry is per-message
 * (msg.ack() / msg.retry()), so a poison file cannot block the whole job.
 *
 * GitHub rate limit (WP-589 F31): a batch that hits it is sent again as a new message delayed
 * until the reset and is not counted; all its files are read again then. Files written before
 * the refusal come back unchanged and count as skipped, not processed. The batch_index claim
 * below keeps a duplicate delivery from counting twice.
 *
 * Completion: all batches finished → 'succeeded' only when the accumulated errors are empty,
 * otherwise 'failed'. Per-file failures are acknowledged, not retried indefinitely; successful
 * files and previously indexed versions remain intact. handleWatchdog (below)
 * marks stale 'running' jobs failed after NOW() - last_heartbeat_at > 60min — not wired to a
 * cron trigger yet (Деплой-2 группа В).
 */
export async function handleQueue(batch: MessageBatch<ReindexBatchMessage>, env: ReindexEnv): Promise<void> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);

  for (const msg of batch.messages) {
    const { job_id, user_id, source, files, batch_index } = msg.body;
    const startedAt = Date.now();

    try {
      const jobRows = await sql`
        SELECT status, generation, kind, completed_batch_indexes,
          CEIL(EXTRACT(EPOCH FROM (last_heartbeat_at - NOW()))) AS pause_left_seconds
        FROM ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))} WHERE id = ${job_id}::uuid LIMIT 1
      `;
      if (jobRows.length === 0) {
        console.warn(JSON.stringify({ phase: "consume_skip", reason: "job_not_found", job_id }));
        msg.ack();
        continue;
      }
      const jobStatus = jobRows[0].status as string;
      if (jobStatus !== "running") {
        console.warn(JSON.stringify({ phase: "consume_skip", reason: "job_not_running", job_id, status: jobStatus }));
        msg.ack();
        continue;
      }

      // Cheap early exit for the common redelivery case — catches most duplicates before
      // spending an embedding call on them. Not the correctness guarantee (that's the
      // conditional UPDATE below); a duplicate that races past this check still can't
      // double-count, it just does the processing work twice (WP-545 Ф13 — process-before-claim
      // was chosen over claim-before-process specifically to avoid a crash-between-claim-and-
      // process silent-loss window, consensus with Kimi+Codex).
      const alreadyDone = (jobRows[0].completed_batch_indexes as number[] | null)?.includes(batch_index);
      if (alreadyDone) {
        console.warn(JSON.stringify({ phase: "consume_dup", reason: "already_completed_fast_path", job_id, batch_index }));
        msg.ack();
        continue;
      }

      const generation = generationColumn(jobRows[0].generation);
      if (generation === null) {
        // Pre-migration jobs cannot establish which repository identity they belong to.
        // Never publish them unfenced; a new explicit reindex creates a current-generation job.
        await sql`
          UPDATE ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))}
          SET status = 'cancelled', finished_at = NOW(),
              errors = COALESCE(errors, '[]'::jsonb) || '["missing_generation: start a new reindex"]'::jsonb
          WHERE id = ${job_id}::uuid AND status = 'running'
        `;
        console.warn(JSON.stringify({ phase: "consume_skip", reason: "missing_generation", job_id }));
        msg.ack();
        continue;
      }
      const jobKind = (jobRows[0].kind as string) === "full" ? "full" : "incremental";
      const mayWait = msg.body.rate_limited_since === undefined || Date.now() - msg.body.rate_limited_since < MAX_RATE_LIMIT_PAUSE_MS;
      // Another batch of this job already hit the limit: wait for its reset without asking GitHub.
      const pauseLeft = Number(jobRows[0].pause_left_seconds);
      if (mayWait && pauseLeft > 0) {
        await deferBatchUntilRateLimitReset(env, sql, KNOWLEDGE_TABLES.reindex_jobs(schema), msg, pauseLeft, { pauseJob: false });
        continue;
      }
      const result = await personalReindexFiles(env, {
        source, files, user_id, generation, job_id, defer_on_rate_limit: mayWait, github_rate_limited: pauseLeft > 0,
      });

      if (result.stale) {
        // Superseded by a newer generation (rebind): drop the batch, never retry it, and
        // retire the job so it can't be mistaken for the live one.
        await sql`
          UPDATE ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))}
            SET status = 'cancelled', finished_at = NOW(),
                errors = COALESCE(errors, '[]'::jsonb) || '["superseded_generation"]'::jsonb
            WHERE id = ${job_id}::uuid AND status = 'running'
        `;
        console.warn(JSON.stringify({ phase: "consume_skip", reason: "superseded_generation", job_id, source, generation }));
        msg.ack();
        continue;
      }

      if (result.rate_limited) {
        await deferBatchUntilRateLimitReset(env, sql, KNOWLEDGE_TABLES.reindex_jobs(schema), msg, result.rate_limited.wait_seconds, { pauseJob: true });
        continue;
      }

      const errorsJson = JSON.stringify(result.errors);
      // Atomic claim: only a delivery that wins this WHERE gets to count itself. A concurrent
      // duplicate that raced past the fast-path check above still lands here — RETURNING no
      // rows tells it a sibling delivery already claimed batch_index, so it acks without
      // double-counting (WP-545 Ф13).
      // GREATEST keeps a later wake time set by a sibling batch put off at the rate limit. A batch that
      // saw the installation drop below the reserve counts itself and pauses the job until the reset.
      const updated = await sql`
        UPDATE ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))}
          SET processed = processed + ${result.processed},
              skipped = skipped + ${result.skipped},
              deleted = deleted + ${result.deleted},
              completed_batches = completed_batches + 1,
              completed_batch_indexes = array_append(completed_batch_indexes, ${batch_index}),
              last_heartbeat_at = GREATEST(last_heartbeat_at, NOW(), to_timestamp(${result.reserve_until ?? 0}::double precision)),
              errors = COALESCE(errors, '[]'::jsonb) || ${errorsJson}::jsonb
          WHERE id = ${job_id}::uuid AND NOT (${batch_index} = ANY(completed_batch_indexes))
          RETURNING completed_batches, expected_batches, errors, processed, skipped
      `;

      if (updated.length === 0) {
        console.warn(JSON.stringify({ phase: "consume_dup", reason: "already_completed_race", job_id, batch_index }));
        msg.ack();
        continue;
      }

      const { completed_batches, expected_batches, errors, processed, skipped } = updated[0] as {
        completed_batches: number;
        expected_batches: number | null;
        errors: string[] | null;
        processed: number;
        skipped: number;
      };
      if (expected_batches !== null && completed_batches >= expected_batches) {
        // Use errors accumulated by the atomic UPDATE, not just this batch's result: the
        // final batch can succeed after an earlier one failed. Keep the existing status enum.
        const completionStatus = errors?.length ? "failed" : "succeeded";
        await finishJob(sql, KNOWLEDGE_TABLES.reindex_jobs(schema), job_id, completionStatus, { env });
        // Only a full-tree rebuild may declare the source's index 'ready' — an incremental
        // (webhook push) job completing must never flip index_state, or a fast push-triggered
        // job could mark 'ready' while an unrelated full rebuild is still mid-flight (WP-545 Ф13).
        if (jobKind === "full") {
          await setSourceIndexState(sql, userSourcesTable, KNOWLEDGE_TABLES.reindex_jobs(schema), user_id, source, generation,
            sourceStateAfterFullJob(errors?.length ?? 0, Number(processed) + Number(skipped)), job_id);
        }
      }

      console.log(JSON.stringify({
        phase: "consume_ok",
        job_id, source, kind: jobKind,
        files: files.length,
        processed: result.processed,
        skipped: result.skipped,
        deleted: result.deleted,
        errors: result.errors.length,
        elapsed_ms: Date.now() - startedAt,
        attempt: msg.attempts,
      }));

      msg.ack();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "unknown error";
      console.error(JSON.stringify({
        phase: "consume_err",
        job_id, source,
        files: files.length,
        error: errMsg,
        elapsed_ms: Date.now() - startedAt,
        attempt: msg.attempts,
      }));
      // Let Queues retry (max_retries from wrangler.private.toml). After that → DLQ (reindex-dlq).
      msg.retry();
    }
  }
}

// --- Watchdog (faithful port of index.ts:3332-3389, threshold retuned for Деплой-2 группа В) ---

// Cron fires every 15 min (wrangler.private.toml [triggers]) — a 60-min stale threshold (carried
// over from the old once-an-hour monolith cron) would let a stuck job sit unfixed for up to ~74
// min. Two watchdog cycles + margin = 30 min. Override via WATCHDOG_STALE_MINUTES for tuning
// without a redeploy of the threshold logic itself.
const DEFAULT_WATCHDOG_STALE_MINUTES = 30;

/**
 * Mark stale 'running' jobs failed (last_heartbeat_at older than WATCHDOG_STALE_MINUTES).
 * Causes of getting stuck: whole batch landed in DLQ, worker died between ack and UPDATE,
 * expected_batches never matched. Without the watchdog such jobs stay 'running' forever.
 *
 * Wired to scheduled() in ../index.ts (private mode) via wrangler.private.toml [triggers]
 * (Деплой-2 группа В).
 */
export async function handleWatchdog(env: ReindexEnv): Promise<void> {
  if (!env.DATABASE_URL) {
    console.warn(JSON.stringify({ phase: "watchdog_skip", reason: "no_database_url" }));
    return;
  }
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const staleMinutes = Number(env.WATCHDOG_STALE_MINUTES) || DEFAULT_WATCHDOG_STALE_MINUTES;
  const started = Date.now();
  try {
    const stale = await sql`
      UPDATE ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))}
      SET status = 'failed',
          finished_at = NOW(),
          errors = COALESCE(errors, '[]'::jsonb) || '[{"reason":"watchdog_stale_heartbeat"}]'::jsonb
      WHERE status = 'running'
        AND last_heartbeat_at IS NOT NULL
        AND NOW() - last_heartbeat_at > (${staleMinutes} * INTERVAL '1 minute')
      RETURNING id, user_id, source, kind, completed_batches, expected_batches, generation
    `;
    const abandoned = await sql`
      UPDATE ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))}
      SET status = 'failed',
          finished_at = NOW(),
          errors = COALESCE(errors, '[]'::jsonb) || '[{"reason":"watchdog_pending_never_started"}]'::jsonb
      WHERE status = 'pending'
        AND NOW() - started_at > (${staleMinutes} * INTERVAL '1 minute')
      RETURNING id, user_id, source, kind, generation
    `;
    // A stale/abandoned incremental (webhook) job never touches index_state — same rule as
    // the queue consumer's completion path (WP-545 Ф13): only a full-tree rebuild's failure
    // may mark the source 'failed', or a stuck push-triggered job would wrongly fail a source
    // whose full index is actually fine.
    // One notice per row this UPDATE just moved to 'failed' (the RETURNING rows are the winners).
    // Complete batches without a recorded final status is a write problem, not a hung worker.
    const watchdogReason = (r: Record<string, unknown>, never_started: boolean): string => {
      if (never_started) return "задача так и не стартовала";
      const done = Number(r.completed_batches);
      const expected = Number(r.expected_batches);
      return expected > 0 && done >= expected
        ? "все пакеты обработаны, но итог не записан"
        : "задача зависла, пакеты перестали обрабатываться";
    };
    for (const [rows, neverStarted] of [[stale, false], [abandoned, true]] as const) {
      for (const r of rows) {
        await notifyJobFinished(env, {
          status: "failed",
          kind: (r.kind as string) === "full" ? "full" : "incremental",
          source: r.source as string,
          userId: r.user_id as string,
          reason: watchdogReason(r, neverStarted),
        });
      }
    }
    for (const r of [...stale, ...abandoned]) {
      if ((r.kind as string) !== "full") continue;
      await setSourceIndexState(sql, KNOWLEDGE_TABLES.user_sources(schema), KNOWLEDGE_TABLES.reindex_jobs(schema), r.user_id as string, r.source as string, generationColumn(r.generation), "failed", r.id as string);
    }
    console.log(JSON.stringify({
      phase: "watchdog_ok",
      stale_count: stale.length,
      abandoned_pending_count: abandoned.length,
      stale_jobs: stale.map((r) => ({ id: r.id, user_id_prefix: (r.user_id as string).slice(0, 8), source: r.source, completed: r.completed_batches, expected: r.expected_batches })),
      elapsed_ms: Date.now() - started,
    }));
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "unknown error";
    console.error(JSON.stringify({ phase: "watchdog_err", error: errMsg, elapsed_ms: Date.now() - started }));
  }
}
