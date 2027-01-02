import { fetchEmbeddings, type EmbeddingsRelayEnv } from "../embeddings-relay.js";
import { ReadFailure, createReadTrace, embeddingsTraceHeaders, fetchReadResponse, isGitHubAccessRefusal, readEmbeddingsFailure, readHttpFailure, readJson, withReadDeadline, type GitHubAccessRefusalCode, type ReadTrace } from "../read-failure.js";
import { assertOpenToPlatform, isClosedToPlatform } from "./platform-closed.js";
import { normalizeSearchResultLimit } from "../search-limits.js";
import { activeTeamBinding, discoverTeamBinding, issueTeamToken, repositoryToken, type TeamBinding, teamMarkdownFiles, teamRepositoryName, teamReposEnabled } from "./team-github.js";
// Personal-corpus data layer for the private MCP mode (WP-410 срез-2b).
// Ported from personal-knowledge-mcp/src/index.ts, then hardened in this private-mode layer:
// resolveUserContext, GitHub App JWT signing, writeToGitHub, getInstallationToken.
//
// Talks to the personal Neon DB (env.DATABASE_URL) via plain neon() + explicit `WHERE user_id`
// (NOT the RLS/withUserContext machinery in ../rls.ts — that machinery is scoped to the
// knowledge DB's own RLS migrations, which do not exist for user_sources on the personal DB;
// see security-gate-b73-private-port.md §2, "не RLS — подтверждено 2026-06-11, relrowsecurity=f").

import { neon } from "@neondatabase/serverless";
import { isMap, isScalar, parseDocument } from "yaml";
import {
  POST_CONVENTION_PATH, PostScaffoldError, parsePostScaffold, parsePostConvention,
  buildPostScaffold, verifyExistingScaffold, type PostScaffoldFile, type PostConvention,
} from "../post-scaffold.js";
import { getKnowledgeSchema, KNOWLEDGE_TABLES } from "../utils/db.js";
import { listSourceStatements, searchableCondition, searchListTable, searchState } from "./search-list.js";
import { provisionBridgeScopes } from "../scope.js";
import { buildPathTree, extractTitle, utf8ByteLength, type PathEntry } from "../path-tree.js";
import {
  githubBlobUrl,
  githubCommitsApiUrl,
  githubContentsApiUrl,
  normalizeRepositoryPath,
  resolveSourcePath,
} from "../repository-path.js";

export {
  encodeGitHubContentsPath,
  githubBlobUrl,
  githubBranchApiUrl,
  githubCommitsApiUrl,
  githubContentsApiUrl,
  normalizeRepositoryPath,
  resolveSourcePath,
} from "../repository-path.js";

export interface PersonalEnv extends EmbeddingsRelayEnv {
  // Optional at the Env-interface level (only bound when MCP_MODE=private) — required at
  // call time; personalDb() throws a clear error rather than passing undefined to neon().
  DATABASE_URL?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_TEAM_REPOS_ENABLED?: boolean | string;
  GITHUB_INTEGRATION_URL?: string;
  GITHUB_BROKER_SHARED_SECRET?: string;
  KNOWLEDGE_DB_SCHEMA?: string;
  OPENROUTER_API_KEY?: string;
  /** Neon `indicators` DB. Required for provisionBridgeScopes (connect_source) — same DSN as PrivateGuard's authorize(). */
  INDICATORS_DATABASE_URL?: string;
  /** Watchdog stale-job threshold override, minutes. Default 30 (see reindex.ts). Деплой-2 группа В. */
  WATCHDOG_STALE_MINUTES?: string;
}

export interface UserSource {
  source: string;
  githubOwner: string;
  githubRepo: string;
  pathPrefix: string;
  sourceType: string;
}

export interface UserContext {
  userId: string | null;
  sources: UserSource[];
  sourceNames: string[];
}

const MANAGED_KNOWLEDGE_INDEX_OWNER = "tserentserenov";
const MANAGED_KNOWLEDGE_INDEX_REPO = "ds-knowledge-index-tseren";
const GIT_BLOB_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const POST_CHANNEL_FILENAME = /^(?:(?:\d{2}-\d{2})|\d{1,4})-\d{1,2}-(?:club|facebook|linkedin|telegram|tenchat|x|youtube|dzen|habr)-\d{4}-\d{2}-\d{2}\.md$/i;

export const POST_SCAFFOLD_REQUIRED_MESSAGE =
  "Создание публикации через personal_write заблокировано: сначала создайте канонический каркас через personal_new_post.";
export const POST_SCAFFOLD_NEXT_ACTION =
  "В браузере вызови personal_new_post с source, draft_id, artifact_type=post и scaffold={date,slug,title,channels}; " +
  "он создаст файлы со статусом draft и вернёт пути. Прочитай personal_get_document(source, filename, include_sha:true), " +
  "затем заполни через personal_write с expected_sha из чтения. " +
  "Для локального сценария вызови personal_new_post без scaffold и запусти scripts/new-post.py " +
  "--post-number <полученный номер> --draft-id <тот же UUID> с датой, slug и заголовком. ASCII/manual fallback и ручное создание запрещены.";
export const EXISTENCE_CHECK_UNAVAILABLE_MESSAGE =
  "Не удалось надёжно определить, существует ли целевой файл в GitHub; запись остановлена без PUT.";
export const EXISTENCE_CHECK_NEXT_ACTION =
  "Повтори personal_write после восстановления проверки GitHub. Для публикации не используй ручной или ASCII fallback.";

export type ManagedPostEvidence = "frontmatter_type_post" | "channel_filename";

// WP-7 F97.1: successful writes carry the async-indexing notice — the write is
// confirmed in the result, search indexing is not (it rides push → webhook → /reindex).
// F144: the note now says outright that no follow-up call is needed — a bare
// "not confirmed yet" read as an open question to a weak tool-calling model,
// which a LibreChat/DeepSeek session apparently kept re-asking (recursion-limit
// report), ported from the personal-knowledge-mcp tree before its 31.08 retirement.
export interface IndexingNotice { status: "async"; note: string }

export const INDEXING_ASYNC_NOTICE: IndexingNotice = {
  status: "async",
  note: "Запись подтверждена и завершена — дальнейших действий не требуется. Индексация для поиска идёт фоново отдельно и в этом ответе не отражена; не проверяй её сразу — только если пользователь явно спрашивает, нашёлся ли файл в поиске.",
};

export interface PersonalWriteResult {
  success: boolean;
  sha?: string;
  url?: string;
  indexing?: IndexingNotice;
  error?: string;
  reason?: "post_scaffold_required" | "existence_check_unavailable" | "version_mismatch" | "invalid_expected_sha"
    | "github_write_denied" | GitHubAccessRefusalCode
    | "sha_required" | "github_validation_error" | "fragment_not_found" | "fragment_ambiguous"
    | "closed_to_platform";
  next_action?: string;
  evidence?: ManagedPostEvidence;
  current_sha?: string | null;
  /** str_replace only: 1-indexed line numbers of every match, present on fragment_ambiguous. */
  matching_lines?: number[];
}

function frontmatterDeclaresPost(content: string): boolean {
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return false;

  const closingBoundary = lines.findIndex(
    (line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."),
  );
  if (closingBoundary === -1) return false;

  return lines
    .slice(1, closingBoundary)
    .some(line => /^type\s*:\s*(["']?)post\1\s*(?:#.*)?$/i.test(line.trim()));
}

/** Return explicit publication evidence, or null for ordinary/service Markdown. */
export function getManagedKnowledgeIndexPostEvidence(
  target: Pick<UserSource, "githubOwner" | "githubRepo">,
  path: string,
  content: string,
): ManagedPostEvidence | null {
  const isManagedRepo = target.githubOwner.toLowerCase() === MANAGED_KNOWLEDGE_INDEX_OWNER
    && target.githubRepo.toLowerCase() === MANAGED_KNOWLEDGE_INDEX_REPO;
  const normalizedPath = normalizeRepositoryPath(path);
  if (!isManagedRepo || !normalizedPath.startsWith("docs/")) return null;

  const filename = normalizedPath.split("/").at(-1) ?? "";
  if (frontmatterDeclaresPost(content)) return "frontmatter_type_post";
  return POST_CHANNEL_FILENAME.test(filename) ? "channel_filename" : null;
}

// Exported for reuse by ./reindex.ts (WP-410 Деплой-2 группа Б) — same personal Neon DB.
export function personalDb(env: PersonalEnv) {
  if (!env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for private-mode personal data access");
  }
  return neon(env.DATABASE_URL);
}

type PersonalSql = ReturnType<typeof personalDb>;

/** Literal chunk-key prefix — `%`/`_` in `path` stay literal (WP-7 Ф94, faithful
 * port of personal-knowledge-mcp/src/index.ts:documentChunkPrefix). */
export function documentChunkPrefix(path: string): string {
  return `${path}::`;
}

/** A canonical path can't be indexed if it contains "::" — reserved as the legacy
 * (protocol_version=1) chunk-key separator (WP-7 Ф94). */
export function assertIndexablePath(path: string): void {
  if (path.includes("::")) {
    throw new Error(`path contains reserved chunk separator "::": ${path}`);
  }
}

/** Un-awaited DELETE query (exact filename + literal chunk prefix), reusable
 * directly inside sql.transaction([...]) — same shape as
 * personal-knowledge-mcp/src/index.ts:buildDeleteDocumentQuery. */
export function buildDeleteDocumentQuery(
  sql: PersonalSql,
  documentsTable: string,
  source: string,
  userId: string,
  filename: string,
) {
  const chunkPrefix = documentChunkPrefix(filename);
  return sql`DELETE FROM ${sql.unsafe(documentsTable)} WHERE source = ${source} AND user_id = ${userId} AND (filename = ${filename} OR left(filename, char_length(${chunkPrefix})) = ${chunkPrefix})`;
}

/** Max stored length of `last_index_error` — same truncation discipline as the
 * error samples surfaced elsewhere (WP-7 Ф98 alert samples, retry-after cap). */
const MAX_STORED_ERROR_LENGTH = 500;

/** Un-awaited success upsert for `file_index_status` (WP-7 Ф97.2). Reusable
 * directly inside `sql.transaction([...])` alongside the chunk delete/insert —
 * this is what closes the chunks/status split-transaction race (peer-session
 * 2026-08-30-18, round 1): a mid-write crash rolls back both together.
 * `indexed_at`/`content_hash` always reflect the latest SUCCESSFUL index;
 * `last_index_error` is cleared on success.
 *
 * KNOWN GAP, deliberately not closed (peer-session 2026-08-30-22, round 2 —
 * Codex vs Kimi): this upsert has NO protection against two interleaved
 * writes for the same (user_id, source, filename) landing out of order — a
 * stale batch (older push, or a retry that started before a newer push
 * committed) can overwrite a newer successful result. `content_hash` alone
 * cannot fix this (a hash has no order); a `WHERE updated_at < NOW()` guard
 * was proposed and rejected — it is not a real compare-and-swap, since any
 * concurrently-committed row is "older than NOW()" too. A real fix needs an
 * ordered revision (a monotonic id assigned once per webhook delivery, not
 * per file) or a Git-ancestry check against `payload.after`; both are
 * out of scope for Ф97.2 and not yet a separate РП. */
export function buildIndexStatusSuccessQuery(
  sql: PersonalSql,
  statusTable: string,
  source: string,
  userId: string,
  filename: string,
  contentHash: string,
  /** Screen kinds found in the indexed file (email, phone, ...; migration 042), shown to the owner. */
  screenFindings: readonly string[] = [],
) {
  const findings = [...screenFindings];
  return sql`
    INSERT INTO ${sql.unsafe(statusTable)}
      (user_id, source, filename, status, indexed_at, last_index_error, content_hash, screen_findings, updated_at)
    VALUES (${userId}, ${source}, ${filename}, 'indexed', NOW(), NULL, ${contentHash}, ${findings}::text[], NOW())
    ON CONFLICT (user_id, source, filename) DO UPDATE SET
      status = 'indexed', indexed_at = NOW(), last_index_error = NULL,
      content_hash = ${contentHash}, screen_findings = ${findings}::text[], updated_at = NOW()
  `;
}

/** Un-awaited error upsert for `file_index_status` — deliberately does NOT touch
 * `indexed_at`/`content_hash`: a failed retry on a file that was previously
 * indexed successfully must keep reporting the last-good version as findable,
 * not silently revert it to "never indexed" (peer-session 2026-08-30-18,
 * Codex round 1). Runs in its own `sql.transaction([...])` (the chunk
 * transaction has already rolled back when an error branch runs) so the
 * reindex pipeline can put the generation fence in front of it (WP-560 Ф3). */
export function buildIndexStatusErrorQuery(
  sql: PersonalSql,
  statusTable: string,
  source: string,
  userId: string,
  filename: string,
  reason: string,
) {
  const truncated = reason.slice(0, MAX_STORED_ERROR_LENGTH);
  return sql`
    INSERT INTO ${sql.unsafe(statusTable)}
      (user_id, source, filename, status, last_index_error, updated_at)
    VALUES (${userId}, ${source}, ${filename}, 'error', ${truncated}, NOW())
    ON CONFLICT (user_id, source, filename) DO UPDATE SET
      status = 'error', last_index_error = ${truncated}, updated_at = NOW()
  `;
}

/** Un-awaited upsert marking a file kept out of the index by the secret screen (DP.ARCH.015 §3.4,
 * migration 042). A policy decision, not a failure: status 'kept_out', so nothing that reads
 * 'error' as "broken, try again" picks it up. `reason` and `secretKinds` carry kinds only, never
 * the matched text. Chunk deletion is the caller's (pair with `buildDeleteDocumentQuery`). */
export function buildIndexStatusKeptOutQuery(
  sql: PersonalSql,
  statusTable: string,
  source: string,
  userId: string,
  filename: string,
  reason: string,
  secretKinds: readonly string[],
) {
  const truncated = reason.slice(0, MAX_STORED_ERROR_LENGTH);
  const findings = [...secretKinds];
  return sql`
    INSERT INTO ${sql.unsafe(statusTable)}
      (user_id, source, filename, status, indexed_at, last_index_error, content_hash, screen_findings, updated_at)
    VALUES (${userId}, ${source}, ${filename}, 'kept_out', NULL, ${truncated}, NULL, ${findings}::text[], NOW())
    ON CONFLICT (user_id, source, filename) DO UPDATE SET
      status = 'kept_out', indexed_at = NULL, last_index_error = ${truncated}, content_hash = NULL,
      screen_findings = ${findings}::text[], updated_at = NOW()
  `;
}


/** Un-awaited DELETE for `file_index_status` — pair with `buildDeleteDocumentQuery`
 * inside the same `sql.transaction([...])` on a `removed` action, so a file's
 * status row never survives its own document rows (WP-7 Ф97.2, Codex round 1
 * finding: without this the status stayed 'indexed' forever after deletion). */
export function buildDeleteIndexStatusQuery(
  sql: PersonalSql,
  statusTable: string,
  source: string,
  userId: string,
  filename: string,
) {
  return sql`DELETE FROM ${sql.unsafe(statusTable)} WHERE user_id = ${userId} AND source = ${source} AND filename = ${filename}`;
}

/** Thrown when `filename` matches an indexed document in 2+ connected sources and
 * `source` wasn't given (WP-7 Ф94, same contract as personal-knowledge-mcp). */
export class AmbiguousSourceError extends Error {
  constructor(public readonly sources: string[]) {
    super(`filename exists in multiple sources: ${sources.join(", ")}`);
  }
}

export interface ResolveUserContextOptions {
  /**
   * Include sources whose index is being rebuilt (index_state <> 'ready'). Only callers that never
   * serve indexed documents may set this: the reindex pipeline itself and the live-GitHub
   * plan snapshot proof (WP-602 F18). Every read path stays fail-closed on a source that is
   * mid-purge-and-reindex, so neither stale nor partial documents are ever served (WP-560 Ф3).
   */
  includeReindexing?: boolean;
  /**
   * A newly connected team repository can accept its first direct GitHub write
   * while its initial, possibly empty index is still building. This never
   * enables indexed reads or a source rebound to another repository.
   */
  includeInitialTeamWrite?: boolean;
}

export async function resolveUserContext(
  env: PersonalEnv,
  userId: string | null,
  options: ResolveUserContextOptions = {},
): Promise<UserContext> {
  if (userId) {
    try {
      const sql = personalDb(env);
      const schema = getKnowledgeSchema(env);
      const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);
      const includeReindexing = options.includeReindexing === true;
      const includeInitialTeamWrite = options.includeInitialTeamWrite === true;
      const rows = await withReadDeadline("context", async () => sql`
        SELECT source, github_owner, github_repo, path_prefix, source_type
        FROM ${sql.unsafe(userSourcesTable)} AS user_source
        WHERE user_id = ${userId} AND ${sql.unsafe(searchableCondition("user_source", searchListTable(env)))}
          AND (index_state = 'ready' OR ${includeReindexing} = true
            OR (${includeInitialTeamWrite} = true AND index_state = 'reindexing' AND index_generation = 1
              AND github_user_binding_id = github_repository_id AND source LIKE '%/%'))
        ORDER BY source
      `, 5_000);
      if (rows.length > 0) {
        const candidates = rows.map(r => ({
          source: r.source as string,
          githubOwner: r.github_owner as string,
          githubRepo: r.github_repo as string,
          pathPrefix: (r.path_prefix as string) || "",
          sourceType: (r.source_type as string) || "ds",
        }));
        const allowed = await Promise.all(candidates.map(async candidate =>
          !candidate.source.includes("/") || !!await activeTeamBinding(env, userId, candidate.source)));
        const sources = candidates.filter((_, index) => allowed[index]);
        return {
          userId,
          sources,
          sourceNames: sources.map(s => s.source),
        };
      }
    } catch (err) {
      const failure = err instanceof ReadFailure ? err : new ReadFailure("source_context_unavailable", "context");
      console.error(JSON.stringify({ event: "source_context_failed", ...failure.toJSON() }));
      throw failure;
    }
  }

  // No sources found — return empty context (never leak other users' data)
  console.info(JSON.stringify({ event: "source_context_empty" }));
  return { userId, sources: [], sourceNames: [] };
}

// --- GitHub App auth (Installation Token via App JWT) ---

async function importGitHubAppPrivateKey(privateKeyPem: string): Promise<CryptoKey> {
  // Normalize literal "\n" (common `wrangler secret put | echo` pitfall) into real newlines.
  const normalized = privateKeyPem.replace(/\\n/g, "\n");
  const pkcs8Match = normalized.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  const pkcs1Match = normalized.match(/-----BEGIN RSA PRIVATE KEY-----([\s\S]*?)-----END RSA PRIVATE KEY-----/);

  let derBytes: Uint8Array;
  if (pkcs8Match) {
    const b64 = pkcs8Match[1].replace(/\s/g, "");
    derBytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } else if (pkcs1Match) {
    const b64 = pkcs1Match[1].replace(/\s/g, "");
    const pkcs1Der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    derBytes = wrapPkcs1InPkcs8(pkcs1Der);
  } else {
    throw new Error("GITHUB_APP_PRIVATE_KEY: PEM header is neither 'PRIVATE KEY' (PKCS#8) nor 'RSA PRIVATE KEY' (PKCS#1).");
  }

  // `as BufferSource`: TS's Uint8Array<ArrayBufferLike> (post-5.7 lib) includes a SharedArrayBuffer
  // branch that importKey's BufferSource overload rejects; derBytes is always a fresh, non-shared
  // buffer here (Uint8Array.from / manual byte array above), so the branch never applies at runtime.
  return crypto.subtle.importKey("pkcs8", derBytes as BufferSource, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

/**
 * Wrap a PKCS#1 RSAPrivateKey DER blob in a PKCS#8 SubjectPrivateKeyInfo envelope
 * with rsaEncryption (1.2.840.113549.1.1.1) algorithm identifier.
 */
function wrapPkcs1InPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const rsaOid = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
  const algId = [0x30, 0x0d, ...rsaOid, 0x05, 0x00];
  const version = [0x02, 0x01, 0x00];

  const encodeLen = (n: number): number[] => {
    if (n < 0x80) return [n];
    if (n < 0x100) return [0x81, n];
    return [0x82, (n >> 8) & 0xff, n & 0xff];
  };

  const octetHeader = [0x04, ...encodeLen(pkcs1Der.length)];
  const inner = [...version, ...algId, ...octetHeader, ...pkcs1Der];
  const outer = [0x30, ...encodeLen(inner.length), ...inner];
  return new Uint8Array(outer);
}

/**
 * Create a JWT signed with GitHub App private key.
 * Used to get Installation Access Tokens.
 */
async function createGitHubAppJWT(appId: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iat: now - 60, exp: now + 600, iss: appId };

  const enc = (obj: unknown) => btoa(JSON.stringify(obj)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const headerB64 = enc(header);
  const payloadB64 = enc(payload);
  const signingInput = `${headerB64}.${payloadB64}`;

  const key = await importGitHubAppPrivateKey(privateKeyPem);

  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

  return `${signingInput}.${sigB64}`;
}

/**
 * Get a repository-scoped Installation Access Token for the authenticated user.
 *
 * The durable mapping lives in knowledge.github_installations. Looking through
 * GitHub's paginated account-wide installation list made valid installations
 * disappear for accounts with many installations once the App passed ~30
 * installs (ported from personal-knowledge-mcp@39f6f89 — that repo is now
 * archived, this is the only surviving copy; the pagination bug reached
 * production here on 2026-08-31 because a WP-545 Ф5 cutover deploy overwrote
 * this worker with the pre-fix build).
 */
// Exported for reuse by ./reindex.ts (WP-410 Деплой-2 группа Б) — same GitHub App auth.
export async function getInstallationToken(
  env: PersonalEnv,
  userId: string | null,
  owner: string,
  repository: string,
  request: typeof fetch = fetch,
  // Callers that only read may ask for a read-only token (WP-602 F18: plan snapshot proof).
  contentsAccess: "read" | "write" = "write",
): Promise<string | null> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  if (!userId || !owner) return null;

  const sql = personalDb(env);
  const installationsTable = KNOWLEDGE_TABLES.github_installations(getKnowledgeSchema(env));
  // One person may connect several GitHub accounts, one row each. An installation only opens
  // repositories of its own account, so the row is chosen by the repository owner (WP-560):
  // the most recently updated one may belong to another account, where GitHub refuses the token.
  // Newest first keeps the choice deterministic if two rows ever carry one login.
  const rows = await sql`
    SELECT installation_id, github_user_id, github_username
    FROM ${sql.unsafe(installationsTable)}
    WHERE user_id = ${userId}
    ORDER BY updated_at DESC
  `;
  if (rows.length === 0) return null;

  const jwt = await createGitHubAppJWT(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const connected = rows.find(row => sameLogin(row.github_username, owner))
    ?? await findRenamedInstallation(rows, owner, jwt, request);
  if (!connected) throw new ReadFailure("github_account_mismatch", "github_token");
  const installationId = connected.installation_id as number;

  if (teamReposEnabled(env)) {
    const installation = await request(`https://api.github.com/app/installations/${installationId}`, {
      redirect: "manual",
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json",
        "User-Agent": "aisystant-knowledge" },
    });
    if (!installation.ok) return null;
    const body = await readJson(installation, "github_token") as {
      account?: { id?: number; login?: string; type?: string };
    } | null;
    const account = body?.account;
    if (Number(account?.id) !== Number(connected.github_user_id) || !sameLogin(account?.login, owner)) return null;
    // Organization repositories open only through the person's own GitHub sign-in (team access).
    if (account?.type === "Organization") throw new ReadFailure("github_organization_repository", "github_token");
    if (account?.type !== "User") return null;
  }

  // Token is narrowed to one repository even when the App was installed for all repos.
  const tokenResp = await requestInstallationToken(() => request(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "aisystant-knowledge",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repositories: [repository],
      permissions: { contents: contentsAccess, metadata: "read" },
    }),
  }));

  if (!tokenResp.ok) return null;

  const tokenData = await readJson(tokenResp, "github_token") as { token?: unknown } | null;
  if (!tokenData || typeof tokenData.token !== "string" || !tokenData.token) {
    throw new ReadFailure("dependency_invalid_response", "github_token");
  }
  return tokenData.token;
}

function sameLogin(login: unknown, owner: string): boolean {
  return typeof login === "string" && login.toLowerCase() === owner.toLowerCase();
}

/**
 * The stored login is refreshed only by installation events, so it goes stale when a person renames
 * the GitHub account. Before calling the owner another account, ask GitHub for the current login of
 * each connection; the account id does not change on a rename.
 */
async function findRenamedInstallation(
  rows: Record<string, unknown>[], owner: string, jwt: string, request: typeof fetch,
): Promise<Record<string, unknown> | undefined> {
  for (const row of rows) {
    let response: Response;
    try {
      response = await request(`https://api.github.com/app/installations/${row.installation_id}`, {
        redirect: "manual",
        headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
      });
    } catch (error) {
      if (error instanceof ReadFailure && error.status === 404) continue; // the App was uninstalled there
      throw error;
    }
    if (response.status === 404) continue;
    if (!response.ok) throw readHttpFailure(response, "github_token");
    const body = await readJson(response, "github_token") as { account?: { id?: number; login?: string } } | null;
    if (Number(body?.account?.id) === Number(row.github_user_id) && sameLogin(body?.account?.login, owner)) return row;
  }
  return undefined;
}

/**
 * GitHub answers 422 when the installation does not cover the repository or lacks a requested
 * permission. `request` may be plain fetch or a wrapper that throws on a non-2xx status.
 */
async function requestInstallationToken(issue: () => Promise<Response>): Promise<Response> {
  const notGranted = () => new ReadFailure("github_repository_not_granted", "github_token", 422);
  let response: Response;
  try {
    response = await issue();
  } catch (error) {
    throw error instanceof ReadFailure && error.status === 422 ? notGranted() : error;
  }
  if (response.status === 422) throw notGranted();
  return response;
}

/** The refusals only the person can fix, as an ordinary failed result; any other error is rethrown. */
export function githubAccessRefusal(error: unknown): { success: false; reason: GitHubAccessRefusalCode; error: string } {
  if (error instanceof ReadFailure && isGitHubAccessRefusal(error.code)) {
    return { success: false, reason: error.code, error: error.message };
  }
  throw error;
}

export interface GitHubApiDependencies {
  getInstallationToken: typeof getInstallationToken;
  fetch: typeof globalThis.fetch;
}

type GitHubFileExistence =
  /** closed: null — the current content could not be checked, so the file must not be treated as open. */
  | { state: "exists"; sha: string; closed: boolean | null }
  | { state: "missing" }
  | { state: "unavailable" };

async function checkGitHubFileExistence(
  githubFetch: typeof globalThis.fetch,
  apiUrl: string,
  token: string,
): Promise<GitHubFileExistence> {
  let response: Response;
  try {
    response = await githubFetch(apiUrl, {
      redirect: "manual",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
    });
  } catch {
    return { state: "unavailable" };
  }

  if (response.status === 404) return { state: "missing" };
  if (!response.ok) return { state: "unavailable" };

  try {
    const existing = (await response.json()) as { sha?: unknown; content?: unknown; encoding?: unknown };
    if (typeof existing.sha !== "string" || !GIT_BLOB_SHA.test(existing.sha)) {
      return { state: "unavailable" };
    }
    const closed = await existingFileClosedToPlatform(githubFetch, apiUrl, token, existing.sha, existing);
    return { state: "exists", sha: existing.sha, closed };
  } catch {
    return { state: "unavailable" };
  }
}

/**
 * Whether the current version of an existing file is closed to the platform (WP-589 F31 slice 2,
 * part 1a): the Contents API answer already carries the content for files up to 1 MB; a larger
 * file is read from the blob of the same sha (as personalGetDocumentLive does). null whenever the
 * content cannot be checked (no content fields, unreadable blob): the caller then neither writes
 * nor deletes, an unchecked file is not treated as open (Codex review 24.12).
 */
async function existingFileClosedToPlatform(
  githubFetch: typeof globalThis.fetch,
  contentsUrl: string,
  token: string,
  sha: string,
  body: { content?: unknown; encoding?: unknown },
): Promise<boolean | null> {
  let encoded: string;
  if (body.encoding === "base64" && typeof body.content === "string") {
    encoded = body.content;
  } else if (body.encoding === "none" && body.content === "") {
    const blobUrl = `${contentsUrl.split("/contents/")[0]}/git/blobs/${sha}`;
    let blobResponse: Response;
    try {
      blobResponse = await githubFetch(blobUrl, {
        redirect: "manual",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
      });
    } catch {
      return null;
    }
    if (!blobResponse.ok) return null;
    let blob: { content?: unknown; encoding?: unknown };
    try {
      blob = (await blobResponse.json()) as { content?: unknown; encoding?: unknown };
    } catch {
      return null;
    }
    if (blob.encoding !== "base64" || typeof blob.content !== "string") return null;
    encoded = blob.content;
  } else {
    return null;
  }
  if (encoded === "") return false; // an empty file has no header
  let raw: string;
  try {
    raw = atob(encoded.replace(/\n/g, ""));
  } catch {
    return null;
  }
  try {
    return isClosedToPlatform(decodeURIComponent(escape(raw)));
  } catch {
    // Not UTF-8 text (an image, an archive): the header check needs only its ASCII lines.
    return isClosedToPlatform(raw);
  }
}

const CLOSED_TO_PLATFORM_WRITE_MESSAGE = "Файл закрыт владельцем для платформы (platform: closed в шапке): платформа его не меняет и не удаляет. Изменить файл или снять пометку владелец может прямо в GitHub.";

function closedToPlatformWrite(): PersonalWriteResult {
  return { success: false, reason: "closed_to_platform", error: CLOSED_TO_PLATFORM_WRITE_MESSAGE };
}

function postScaffoldRequired(evidence: ManagedPostEvidence): PersonalWriteResult {
  return {
    success: false,
    reason: "post_scaffold_required",
    evidence,
    error: POST_SCAFFOLD_REQUIRED_MESSAGE,
    next_action: POST_SCAFFOLD_NEXT_ACTION,
  };
}

function existenceCheckUnavailable(): PersonalWriteResult {
  return {
    success: false,
    reason: "existence_check_unavailable",
    error: EXISTENCE_CHECK_UNAVAILABLE_MESSAGE,
    next_action: EXISTENCE_CHECK_NEXT_ACTION,
  };
}

/**
 * Write a file to GitHub repo using Installation Token.
 */
export async function writeToGitHub(
  env: PersonalEnv,
  ctx: UserContext,
  source: string,
  path: string,
  content: string,
  message: string,
  dependencies: Partial<GitHubApiDependencies> = {},
  expectedSha?: string,
): Promise<PersonalWriteResult> {
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return { success: false, error: `Unknown source: ${source}` };

  let fullPath: string;
  try {
    fullPath = resolveSourcePath(userSource.pathPrefix, path).fullPath;
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Invalid repository path" };
  }

  const postEvidence = getManagedKnowledgeIndexPostEvidence(userSource, fullPath, content);

  const owner = userSource.githubOwner;
  const repo = userSource.githubRepo;
  const getToken = dependencies.getInstallationToken ?? getInstallationToken;
  const githubFetch = dependencies.fetch ?? globalThis.fetch;
  let writeDenied = false;
  const lease = await repositoryToken(env, ctx, source, "write", () => getToken(env, ctx.userId, owner, repo),
    () => { writeDenied = true; }).catch(githubAccessRefusal);
  if (lease && "success" in lease) return lease;
  if (!lease) return writeDenied
    ? { success: false, reason: "github_write_denied", error: `GitHub не подтвердил право записи в ${source}. Проверьте права на репозиторий; если чтение работает, переподключать GitHub не нужно.` }
    : { success: false, error: `Нет подтверждённого доступа к ${source}. Переподключите GitHub.` };
  const token = lease.token;
  try {

  const apiUrl = githubContentsApiUrl(owner, repo, fullPath);
  const existence = await checkGitHubFileExistence(githubFetch, apiUrl, token);
  // Fail closed on an inconclusive existence check only for a managed-post
  // candidate — there, ambiguity risks scaffolding a duplicate publication.
  // An ordinary file proceeds as if missing: the PUT below still round-trips
  // through GitHub's own sha requirement (422/409 -> version_mismatch), so a
  // transient existence-check failure costs nothing in safety and no longer
  // fails a write that would have succeeded. Pilot policy B (WP-7
  // F-WriteToGitHubParity, superseding the 03.09 policy A pin below).
  if (existence.state === "unavailable" && postEvidence) return existenceCheckUnavailable();
  if (existence.state === "missing" && postEvidence) return postScaffoldRequired(postEvidence);
  // Before any sha check: a closed file is not changed, and its current sha is not handed out
  // (sha_required would return it, and with it a blind replace).
  if (existence.state === "exists" && existence.closed === true) return closedToPlatformWrite();
  if (existence.state === "exists" && existence.closed === null) return existenceCheckUnavailable();
  const existingSha = existence.state === "exists" ? existence.sha : undefined;

  // Optimistic concurrency (WP-7 Ф96 — ported from personal-knowledge-mcp/
  // src/index.ts:writeToGitHub, same worker per Ф94's two-trees finding).
  // expectedSha comes from a prior personalGetDocument(includeSha: true)
  // call; checked here, before the PUT below, so a caller editing a version
  // someone else already replaced gets version_mismatch instead of silently
  // overwriting it.
  if (expectedSha !== undefined) {
    // A malformed value ("", truncated hex) is a caller bug, not a concurrent
    // edit — version_mismatch here would send the agent into a pointless
    // reread loop (peer-review finding, verify session 30.08).
    if (!GIT_BLOB_SHA.test(expectedSha)) {
      return { success: false, reason: "invalid_expected_sha", error: "expected_sha должен быть 40-символьным hex sha из get_document(include_sha: true); при создании нового файла параметр не передавай вовсе." };
    }
    // Case-insensitive: GitHub returns lowercase, the schema accepts
    // uppercase hex — a case-only difference is the same version, not a
    // concurrent edit (peer-review round 2, 30.08).
    if (existingSha?.toLowerCase() !== expectedSha.toLowerCase()) {
      return { success: false, reason: "version_mismatch", current_sha: existingSha ?? null, error: "Файл изменился с момента чтения — перечитай personal_get_document(includeSha: true) и повтори запись." };
    }
  } else if (existingSha) {
    // WP-7 Ф99: the rollout gate opened 30.08 was never closed by its own
    // measured criterion (0 version-mismatch conflicts in a 2-week window) —
    // it was closed by a live incident instead (external pilot, 26.09):
    // a missing expectedSha against an existing path used to PUT anyway and
    // warn only after the fact, so a concurrent edit made between the
    // caller's (skipped) read and this write was already gone by the time
    // the warning arrived. Rejecting here, before any PUT, is the only point
    // a write against an unknown current version can still be stopped — the
    // caller reads get_document(include_sha: true) and retries with that
    // sha, exactly like a version_mismatch retry. A deliberate full replace
    // stays possible the same way — no separate overwrite flag needed.
    console.warn(JSON.stringify({ phase: "write_sha_required", severity: "warning", repo, path: fullPath }));
    return { success: false, reason: "sha_required", current_sha: existingSha, error: "Файл уже существует — сначала прочитай personal_get_document(include_sha: true) и передай его sha в expected_sha. Осознанная полная замена содержимого возможна тем же способом: получить актуальный sha и передать его." };
  }

  // Create or update file
  const putResp = await githubFetch(apiUrl, {
    method: "PUT",
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge", "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      content: btoa(unescape(encodeURIComponent(content))),
      ...(existingSha ? { sha: existingSha } : {}),
    }),
  });

  if (!putResp.ok) {
    const err = await putResp.text();
    // 409 (or a 422 whose message names the sha) = a concurrent-edit race in
    // the GET→PUT gap; other 422s are unrelated validation failures and must
    // not masquerade as concurrent edits (peer-review finding, 30.08).
    if (putResp.status === 409 || (putResp.status === 422 && /sha/i.test(err))) {
      return { success: false, reason: "version_mismatch", current_sha: null, error: `Файл изменился во время записи (GitHub ${putResp.status}): ${err}` };
    }
    if (putResp.status === 422) {
      return { success: false, reason: "github_validation_error", error: `GitHub отклонил запись (422): ${err}` };
    }
    return { success: false, error: `GitHub API error ${putResp.status}: ${err}` };
  }

  const result = (await putResp.json()) as { content: { sha: string; html_url: string } };
  return { success: true, sha: result.content.sha, url: result.content.html_url, indexing: INDEXING_ASYNC_NOTICE };
  } finally {
    await lease.release();
  }
}

const APPEND_MAX_ATTEMPTS = 3;
const APPEND_OPERATION_TAG = (id: string) => `[op:${id}]`;

/** Joins old content and a new fragment with exactly one line break at the seam, regardless
 * of trailing/leading breaks on either side, and matches the file's own PREDOMINANT CRLF/LF
 * style rather than imposing one (WP-7 Ф204, round 8/9 cold review — a mismatched seam reads
 * as diff noise in the file's own editor, not just a cosmetic nit). A file that is empty, or
 * made of nothing but line breaks, gets the fragment as-is: there is no real content to seam
 * against (Codex cold review, round 12 — the earlier `.length === 0` check alone still left a
 * stray leading break for an all-newline old file, e.g. "\n\n" + "x" producing "\nx"). The EOL
 * choice counts both styles rather than treating one stray CRLF as the whole file's style.
 * The "nothing but line breaks" check matches `\r`/`\n` only, not `trim()` (Codex cold review,
 * round 13 — `trim()` also strips plain spaces/tabs, so a file containing exactly " " would
 * have been silently replaced by the fragment, losing that space). */
export function joinAppendedContent(oldContent: string, fragment: string): string {
  if (/^[\r\n]*$/.test(oldContent)) return fragment;
  const crlfCount = (oldContent.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (oldContent.match(/(?<!\r)\n/g) ?? []).length;
  const eol = crlfCount > lfOnlyCount ? "\r\n" : "\n";
  const trimmedOld = oldContent.replace(/(\r\n|\n)+$/, "");
  const trimmedFragment = fragment.replace(/^(\r\n|\n)+/, "");
  return trimmedOld + eol + trimmedFragment;
}

export interface PersonalAppendResult extends PersonalWriteResult {
  retried?: number;
  idempotent_replay?: boolean;
}

/**
 * Append a fragment to an existing file without the caller ever reading or resending the
 * rest of it (WP-7 Ф204 — the resident complaint this phase exists for: "cost of an edit
 * equals the size of the file"). The actual PUT still writes the whole resulting file in one
 * GitHub API call — Contents API has no partial write — this function only moves the
 * read-modify-write step from the calling agent onto the server.
 *
 * `onConflict: "retry"` treats append as safe to replay onto whatever the current content
 * turns out to be (appending can't destructively overwrite a concurrent edit the way a full
 * replace can — both edits survive, ordered by which PUT lands second) — up to
 * APPEND_MAX_ATTEMPTS GitHub round trips. `onConflict: "fail"` (default) behaves like an
 * ordinary write: a stale `expectedSha`, or a race discovered only when the PUT itself is
 * rejected, is reported as `version_mismatch` and nothing is retried.
 *
 * `operationId`, if given, makes retried append calls idempotent: before doing any work, the
 * file's recent commit history (same mechanism as the `history` tool) is checked for one
 * already carrying this id, so a client that retried after a dropped response does not
 * duplicate the fragment (Codex cold review, round 8, Critical — a plain retry loop here
 * would silently double-write on exactly the failure mode it exists to recover from).
 *
 * NOTE (round 9, correction to the original АрхГейт record): this repository has no
 * content-level secret scanner for personal writes — `writeToGitHub` never had one, and this
 * function does not add one. The ArchGate accepted for Ф204 assumed such a guard existed and
 * would cover the appended fragment; that assumption was wrong. append therefore leaves the
 * existing secret-leak exposure exactly where plain `write` already left it — unchanged, not
 * worsened, but also not mitigated. Flagged to the pilot, not silently corrected in the record.
 */
export async function appendToGitHub(
  env: PersonalEnv,
  ctx: UserContext,
  source: string,
  path: string,
  fragment: string,
  message: string,
  expectedSha: string,
  options: { onConflict?: "fail" | "retry"; operationId?: string; dependencies?: Partial<GitHubApiDependencies> } = {},
): Promise<PersonalAppendResult> {
  if (fragment.trim().length === 0) {
    return { success: false, error: "content пуст — append требует непустой фрагмент." };
  }
  if (!GIT_BLOB_SHA.test(expectedSha)) {
    return { success: false, reason: "invalid_expected_sha", error: "expected_sha должен быть 40-символьным hex sha из get_document(include_sha: true); append не создаёт новые файлы." };
  }
  // Defense in depth (Codex cold review, round 12): index.ts's handler already validates this
  // shape before calling in, but appendToGitHub is itself an exported function another caller
  // could reach directly without going through that handler.
  if (options.operationId !== undefined && (options.operationId.length === 0 || options.operationId.length > 128)) {
    return { success: false, error: "operation_id должен быть непустой строкой до 128 символов." };
  }

  if (options.operationId !== undefined) {
    const history = await personalGetDocumentHistory(env, ctx, source, path, 10);
    if (history.success) {
      const tag = APPEND_OPERATION_TAG(options.operationId);
      const replay = history.entries.find(entry => entry.message.includes(tag));
      // A prior commit already carries this operation_id: this is a retried call whose
      // earlier PUT succeeded but whose response the client never saw — hand back that
      // result instead of appending the same fragment a second time.
      if (replay) return { success: true, sha: replay.sha, idempotent_replay: true, indexing: INDEXING_ASYNC_NOTICE };
    }
    // A history-lookup failure is not fatal here: it would only ever suppress a legitimate
    // idempotent replay (annoying, not unsafe), while blocking the write entirely over a
    // transient API error would be a worse outcome for a feature meant to make retries safer.
  }

  const onConflict = options.onConflict ?? "fail";
  const taggedMessage = options.operationId ? `${message} ${APPEND_OPERATION_TAG(options.operationId)}` : message;
  const maxAttempts = onConflict === "retry" ? APPEND_MAX_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const live = await personalGetDocumentLive(env, ctx, path, source);
    if (!live) return { success: false, reason: "invalid_expected_sha", error: "Файл не найден — append работает только с уже существующим файлом (для нового используй mode: replace без expected_sha)." };

    if (live.sha.toLowerCase() !== expectedSha.toLowerCase() && attempt === 1 && onConflict === "fail") {
      return { success: false, reason: "version_mismatch", current_sha: live.sha, error: "Файл изменился с момента чтения — перечитай personal_get_document(include_sha: true) и повтори запись." };
    }

    const newContent = joinAppendedContent(live.content, fragment);
    const result = await writeToGitHub(env, ctx, source, path, newContent, taggedMessage, options.dependencies, live.sha);
    // The last attempt returns whatever it got, version_mismatch included — there is no more
    // retrying left to do, and the caller needs the real reason, not a generic internal error
    // (a bare `attempt === maxAttempts` check here, not `onConflict !== "retry"`, is what makes
    // this correct for BOTH modes: "fail" already has maxAttempts=1, so its one attempt always
    // is the last one; round-9 self-review caught the single-mode version of this as dead code
    // that would have masked the final version_mismatch after exhausting retries).
    if (result.success || result.reason !== "version_mismatch" || attempt === maxAttempts) {
      return { ...result, retried: attempt - 1 };
    }
    // version_mismatch on this attempt's own PUT, more attempts left: someone else wrote between
    // our GET and PUT. Loop — the next GET picks up whatever they left and appends onto it.
  }
  throw new Error("unreachable: the loop above always returns on attempt === maxAttempts");
}

/** 1-indexed line number of a character offset, for fragment_ambiguous's error — the caller
 * needs to find each occurrence by eye, not by re-deriving offsets. */
function lineNumberAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (content.charCodeAt(i) === 10 /* \n */) line++;
  return line;
}

/** Every start offset where `needle` occurs in `haystack`, INCLUDING overlapping matches, in
 * order (Codex cold review, round 15 — Critical). Advancing `from` past the whole match
 * (`at + needle.length`) undercounts a self-overlapping needle: "aba" occurs at both offset 0
 * and offset 2 of "ababa", but a non-overlapping scan only ever finds the first and reports a
 * false "exactly one occurrence" — the one case str_replace's uniqueness guarantee exists to
 * catch. Advancing by 1 instead costs nothing here: `oldString` is bounded by one file's size,
 * not run in a hot loop. */
function findAllOccurrences(haystack: string, needle: string): number[] {
  const offsets: number[] = [];
  let from = 0;
  while (true) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    offsets.push(at);
    from = at + 1;
  }
  return offsets;
}

export interface PersonalStrReplaceResult extends PersonalWriteResult {
  retried?: number;
  idempotent_replay?: boolean;
  dry_run?: boolean;
}

/**
 * Replace one exact occurrence of `oldString` with `newString` without the caller ever
 * resending the rest of the file (WP-7 Ф204, step 3 — the riskiest of the three: unlike
 * append, a replace can silently land on the wrong text if the match isn't unique).
 *
 * Exact substring match only in this first version — no fuzzy or whitespace-normalized
 * matching (deferred, same reasoning as dropping the redundant `cursor:'end'` selector in
 * step 1: a known, documented simplification, not an oversight). `oldString` must occur in
 * the current file EXACTLY ONCE: zero occurrences is `fragment_not_found`, two or more is
 * `fragment_ambiguous` with every match's line number — never a guess at which one was meant.
 *
 * `onConflict:'retry'` is deliberately STRICTER than append's: a replace's precondition —
 * "oldString still occurs exactly once" — is re-checked on every attempt against the content
 * actually just read, and retrying stops the moment it stops holding (someone else's edit
 * touched the matched region, or duplicated/removed it) rather than ploughing ahead the way
 * append safely can. A race that leaves the precondition intact (an edit elsewhere in the
 * file) is the only case a retry actually resolves.
 *
 * `dryRun` runs every check and returns what WOULD happen (the matched line, under
 * `matching_lines`) without writing — never retries, since there is nothing to retry.
 */
export async function strReplaceInGitHub(
  env: PersonalEnv,
  ctx: UserContext,
  source: string,
  path: string,
  oldString: string,
  newString: string,
  message: string,
  expectedSha: string,
  options: { onConflict?: "fail" | "retry"; operationId?: string; dryRun?: boolean; dependencies?: Partial<GitHubApiDependencies> } = {},
): Promise<PersonalStrReplaceResult> {
  if (oldString.length === 0) {
    return { success: false, error: "old_string не может быть пустым." };
  }
  if (oldString === newString) {
    return { success: false, error: "old_string и new_string совпадают — нечего заменять." };
  }
  if (!GIT_BLOB_SHA.test(expectedSha)) {
    return { success: false, reason: "invalid_expected_sha", error: "expected_sha должен быть 40-символьным hex sha из get_document(include_sha: true); str_replace не создаёт новые файлы." };
  }
  if (options.operationId !== undefined && (options.operationId.length === 0 || options.operationId.length > 128)) {
    return { success: false, error: "operation_id должен быть непустой строкой до 128 символов." };
  }

  if (options.operationId !== undefined && !options.dryRun) {
    const history = await personalGetDocumentHistory(env, ctx, source, path, 10);
    if (history.success) {
      const tag = APPEND_OPERATION_TAG(options.operationId);
      const replay = history.entries.find(entry => entry.message.includes(tag));
      if (replay) return { success: true, sha: replay.sha, idempotent_replay: true, indexing: INDEXING_ASYNC_NOTICE };
    }
    // Same best-effort reasoning as appendToGitHub: a lookup failure only risks a missed
    // replay, not an unsafe write, so it must not block the write itself.
  }

  const onConflict = options.onConflict ?? "fail";
  const taggedMessage = options.operationId ? `${message} ${APPEND_OPERATION_TAG(options.operationId)}` : message;
  const maxAttempts = onConflict === "retry" && !options.dryRun ? APPEND_MAX_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const live = await personalGetDocumentLive(env, ctx, path, source);
    if (!live) return { success: false, reason: "invalid_expected_sha", error: "Файл не найден — str_replace работает только с уже существующим файлом." };

    if (live.sha.toLowerCase() !== expectedSha.toLowerCase() && attempt === 1 && onConflict === "fail") {
      return { success: false, reason: "version_mismatch", current_sha: live.sha, error: "Файл изменился с момента чтения — перечитай personal_get_document(include_sha: true) и повтори запись." };
    }

    const matches = findAllOccurrences(live.content, oldString);
    if (matches.length === 0) {
      return { success: false, reason: "fragment_not_found", error: "old_string не найден в текущем содержимом файла — перечитай файл, текст мог измениться." };
    }
    if (matches.length > 1) {
      return { success: false, reason: "fragment_ambiguous", matching_lines: matches.map(offset => lineNumberAt(live.content, offset)), error: `old_string встречается ${matches.length} раз(а) — добавь контекст, чтобы указать ровно одно вхождение.` };
    }

    const matchStart = matches[0];
    const matchLine = lineNumberAt(live.content, matchStart);
    if (options.dryRun) {
      return { success: true, dry_run: true, matching_lines: [matchLine], sha: live.sha };
    }

    const newContent = live.content.slice(0, matchStart) + newString + live.content.slice(matchStart + oldString.length);
    const result = await writeToGitHub(env, ctx, source, path, newContent, taggedMessage, options.dependencies, live.sha);
    if (result.success || result.reason !== "version_mismatch" || attempt === maxAttempts) {
      return { ...result, retried: attempt - 1 };
    }
    // The precondition (exactly one match) is re-verified at the top of the next iteration
    // against whatever the next GET actually returns — a race that broke it fails there with
    // fragment_not_found/fragment_ambiguous, not a blind reapplication of this attempt's edit.
  }
  throw new Error("unreachable: the loop above always returns on attempt === maxAttempts");
}

// --- Post-number allocator (WP-560 Ф12) ---
// All reads belong to one immutable Git commit. A new commit has that exact parent;
// advancing the branch with force:false rejects a competing sibling commit, even if
// the competing writer changed a post without touching the allocator log.

export const ALLOCATOR_LOG_PATH = "docs/_allocator-log.jsonl";
export const ALLOCATOR_ALLOWED_ARTIFACT_TYPES = ["post"] as const;
export type AllocatorArtifactType = (typeof ALLOCATOR_ALLOWED_ARTIFACT_TYPES)[number];

const ALLOCATOR_DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOCATOR_MAX_RETRIES = 5;
const ALLOCATOR_BLOB_BATCH_SIZE = 40;
const ALLOCATOR_MAX_BYTES = 8 * 1024 * 1024;
const ALLOCATOR_MAX_BLOB_BYTES = 1024 * 1024;
const ALLOCATOR_MAX_REQUESTS = 40;
// The gateway gives tools/call 30s; leave room for routing and response serialization.
const ALLOCATOR_DEADLINE_MS = 25_000;
const CLUB_POST_PATH = /^docs\/.*-1-club-[^/]+\.md$/;
const LEGACY_CLUB_NUMBER = /^(\d+)-1-club-/;

type AllocatorFailureReason = "invalid_draft_id" | "invalid_artifact_type" | "unknown_source"
  | "no_installation" | "allocator_conflict_exhausted" | "github_error"
  | "invalid_allocator_state" | "post_number_ownership_conflict" | "allocator_budget_exceeded"
  | "invalid_scaffold" | "invalid_post_convention" | "scaffold_conflict" | "path_authorization_required"
  | "unsupported_team_operation";

export interface AllocatorLogEntry {
  draft_id: string;
  artifact_type: AllocatorArtifactType;
  post_number: number;
  timestamp: string;
}

export interface AllocatePostNumberResult {
  success: boolean;
  post_number?: number;
  draft_id?: string;
  reused?: boolean;
  error?: string;
  reason?: AllocatorFailureReason;
  scaffold?: { status: "created" | "existing"; paths: string[]; commit_sha: string };
  indexing?: typeof INDEXING_ASYNC_NOTICE;
  next_action?: string;
}

const SCAFFOLD_NEXT_ACTION = "Для каждого пути вызови personal_get_document с явными source, filename и include_sha:true; затем заполни существующий файл через personal_write с expected_sha из этого чтения. Каркас имеет статус draft; публикация готового текста выполняется отдельно.";
const SCAFFOLD_INDEXING_NOTICE: IndexingNotice = {
  status: "async", note: "Индексация для поиска выполняется отдельно. Для заполнения каркаса читай файлы напрямую с include_sha:true; ждать поискового индекса не нужно.",
};

class AllocatorStateError extends Error {}
class AllocatorBudgetError extends Error {}

function allocatorRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AllocatorStateError("Invalid allocator/GitHub object.");
  }
  return value as Record<string, unknown>;
}

function allocatorSha(value: unknown): string {
  if (typeof value !== "string" || !GIT_BLOB_SHA.test(value)) {
    throw new AllocatorStateError("Invalid Git object SHA.");
  }
  return value;
}

function isPostNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseAllocatorLog(raw: string): AllocatorLogEntry[] {
  const draftIds = new Set<string>();
  const numbers = new Set<number>();
  return raw.split("\n").filter(line => line.trim()).map((line, index) => {
    let value: Record<string, unknown>;
    try {
      value = allocatorRecord(JSON.parse(line));
    } catch {
      throw new AllocatorStateError(`Invalid allocator log JSON at entry ${index + 1}.`);
    }
    // JSON.parse establishes JSON syntax; YAML's JSON schema also rejects duplicate
    // (including escaped-equivalent) keys instead of keeping only their last value.
    const document = parseDocument(line, { uniqueKeys: true, schema: "json" });
    const keys = Object.keys(value);
    const expectedKeys = ["draft_id", "artifact_type", "post_number", "timestamp"];
    if (document.errors.length || keys.length !== expectedKeys.length
      || keys.some(key => !expectedKeys.includes(key))) {
      throw new AllocatorStateError(`Invalid/duplicate allocator log keys at entry ${index + 1}.`);
    }
    const { draft_id: draftId, post_number: postNumber, artifact_type: type, timestamp } = value;
    if (typeof draftId !== "string" || !ALLOCATOR_DRAFT_ID.test(draftId)
      || type !== "post" || !isPostNumber(postNumber)
      || typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)
      || !Number.isFinite(Date.parse(timestamp))) {
      throw new AllocatorStateError(`Invalid allocator log fields at entry ${index + 1}.`);
    }
    if (draftIds.has(draftId.toLowerCase()) || numbers.has(postNumber)) {
      throw new AllocatorStateError("Duplicate draft_id or post_number in allocator log.");
    }
    draftIds.add(draftId.toLowerCase());
    numbers.add(postNumber);
    return value as unknown as AllocatorLogEntry;
  });
}

interface HistoricalPost {
  path: string;
  postNumber: number;
  draftId?: string;
}

// Parse YAML without evaluating aliases/merge keys. Only scalar ownership fields
// participate in numbering; prose and unrelated frontmatter never claim a number.
function historicalPost(content: string, path: string): HistoricalPost | null {
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let header = "";
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
    if (end < 0) throw new AllocatorStateError(`Unclosed post frontmatter: ${path}`);
    header = lines.slice(1, end).join("\n");
  }
  const document = parseDocument(header, { uniqueKeys: true });
  if (document.errors.length || (document.contents !== null && !isMap(document.contents))) {
    throw new AllocatorStateError(`Invalid post frontmatter: ${path}`);
  }
  if (isMap(document.contents) && document.contents.items.some(pair =>
    !isScalar(pair.key) || typeof pair.key.value !== "string" || pair.key.value === "<<")) {
    throw new AllocatorStateError(`Ambiguous post frontmatter keys: ${path}`);
  }
  const scalar = (name: string): string | undefined => {
    const node = document.get(name, true);
    if (node === undefined) return undefined;
    if (name === "post_number" && isScalar(node) && node.value === null
      && (node.tag === undefined || node.tag === "tag:yaml.org,2002:null")) return undefined;
    const allowedTags = name === "draft_id" ? ["tag:yaml.org,2002:str"]
      : ["tag:yaml.org,2002:str", "tag:yaml.org,2002:int"];
    if (!isScalar(node) || !["PLAIN", "QUOTE_SINGLE", "QUOTE_DOUBLE"].includes(node.type ?? "")
      || (node.tag !== undefined && !allowedTags.includes(node.tag))
      || (typeof node.value !== "string" && typeof node.value !== "number")
      || (name === "draft_id" && typeof node.value !== "string")) {
      throw new AllocatorStateError(`Invalid ${name} scalar: ${path}`);
    }
    return typeof node.value === "number" ? node.source : node.value;
  };
  const numberText = scalar("post_number");
  const draftId = scalar("draft_id");
  if (numberText !== undefined && !/^\d+$/.test(numberText)) {
    throw new AllocatorStateError(`Invalid post_number: ${path}`);
  }
  if (draftId !== undefined && !ALLOCATOR_DRAFT_ID.test(draftId)) {
    throw new AllocatorStateError(`Invalid draft_id: ${path}`);
  }
  const legacy = path.split("/").at(-1)?.match(LEGACY_CLUB_NUMBER);
  const claimedNumber = numberText ?? legacy?.[1];
  if (claimedNumber === undefined) {
    if (draftId !== undefined) throw new AllocatorStateError(`Draft ownership has no global post number: ${path}`);
    return null;
  }
  const postNumber = Number(claimedNumber);
  if (!isPostNumber(postNumber)) throw new AllocatorStateError(`Invalid post number: ${path}`);
  return { path, postNumber, ...(draftId ? { draftId: draftId.toLowerCase() } : {}) };
}

class AllocatorGitClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly blobs = new Map<string, string>();
  private requests = 0;
  private blobBytes = 0;

  constructor(private readonly githubFetch: typeof globalThis.fetch, private readonly owner: string,
    private readonly repo: string, token: string, private readonly signal: AbortSignal,
    private readonly deadline: number) {
    this.baseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    this.headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
      "User-Agent": "aisystant-knowledge", "Content-Type": "application/json" };
  }

  private async fetch(url: string, method: string, body?: unknown): Promise<Response> {
    // The abort callback can wait behind synchronous YAML parsing; monotonic time
    // also prevents a write from starting after the deadline in that same turn.
    if (this.signal.aborted || performance.now() >= this.deadline || this.requests >= ALLOCATOR_MAX_REQUESTS) {
      throw new AllocatorBudgetError("Allocator deadline or request budget exhausted; no further Git writes allowed.");
    }
    this.requests++;
    // Workers fetch rejects an AllocatorGitClient receiver; invoke it as a function.
    const githubFetch = this.githubFetch;
    return githubFetch(url, { method, headers: this.headers, signal: this.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  request(path: string, method = "GET", body?: unknown): Promise<Response> {
    return this.fetch(`${this.baseUrl}${path}`, method, body);
  }

  async object(path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const response = await this.request(path, method, body);
    if (!response.ok) throw new Error(`GitHub ${method} ${path} failed (${response.status}).`);
    return allocatorRecord(await response.json());
  }

  // GraphQL batches immutable blob IDs, not mutable paths. Validate every alias before
  // accepting a batch: GraphQL can return partial data together with HTTP 200/errors.
  async readBlobs(shas: string[]): Promise<Map<string, string>> {
    const missing = [...new Set(shas)].filter(sha => !this.blobs.has(sha));
    for (let offset = 0; offset < missing.length; offset += ALLOCATOR_BLOB_BATCH_SIZE) {
      const batch = missing.slice(offset, offset + ALLOCATOR_BLOB_BATCH_SIZE);
      const selections = batch.map((sha, index) =>
        `b${index}: object(oid: "${allocatorSha(sha)}") { ... on Blob { oid byteSize isBinary isTruncated text } }`).join("\n");
      const response = await this.fetch("https://api.github.com/graphql", "POST", {
        query: `query AllocatorBlobs($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${selections} } }`,
        variables: { owner: this.owner, repo: this.repo },
      });
      if (!response.ok) throw new Error(`GitHub blob batch failed (${response.status}).`);
      const result = allocatorRecord(await response.json());
      if (result.errors !== undefined) throw new AllocatorStateError("GitHub returned incomplete GraphQL blob data.");
      const repository = allocatorRecord(allocatorRecord(result.data).repository);
      for (const [index, sha] of batch.entries()) {
        const blob = allocatorRecord(repository[`b${index}`]);
        if (blob.oid !== sha || blob.isBinary !== false || blob.isTruncated !== false
          || typeof blob.text !== "string" || typeof blob.byteSize !== "number"
          || blob.byteSize !== utf8ByteLength(blob.text)) {
          throw new AllocatorStateError("Incomplete or mismatched Git blob.");
        }
        this.blobBytes += blob.byteSize;
        if (blob.byteSize > ALLOCATOR_MAX_BLOB_BYTES || this.blobBytes > ALLOCATOR_MAX_BYTES) {
          throw new AllocatorBudgetError("Allocator historical content exceeds the bounded read budget.");
        }
        this.blobs.set(sha, blob.text);
      }
    }
    return this.blobs;
  }
}

interface AllocatorSnapshot {
  head: string;
  tree: string;
  entries: AllocatorLogEntry[];
  log: string;
  posts: HistoricalPost[];
  files: Record<string, unknown>[];
  contents: Map<string, string>;
}

async function readSnapshotFiles(git: AllocatorGitClient, files: Record<string, unknown>[]): Promise<Map<string, string>> {
  let totalBytes = 0;
  for (const file of files) {
    if (file.type !== "blob" || !["100644", "100755"].includes(String(file.mode))
      || typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0) {
      throw new AllocatorStateError("Allocator inputs must be complete regular Git files.");
    }
    totalBytes += file.size;
    if (file.size > ALLOCATOR_MAX_BLOB_BYTES || totalBytes > ALLOCATOR_MAX_BYTES) {
      throw new AllocatorBudgetError("Allocator historical content exceeds the bounded read budget.");
    }
  }
  const blobs = await git.readBlobs(files.map(file => allocatorSha(file.sha)));
  return new Map(files.map(file => [file.path as string, blobs.get(file.sha as string)!]));
}

async function readAllocatorSnapshot(git: AllocatorGitClient, branch: string, extraPaths: string[]): Promise<AllocatorSnapshot> {
  const ref = await git.object(`/git/ref/heads/${encodeURIComponent(branch)}`);
  const head = allocatorSha(allocatorRecord(ref.object).sha);
  const commit = await git.object(`/git/commits/${head}`);
  if (commit.sha !== head) throw new AllocatorStateError("Git commit does not match the requested snapshot.");
  const tree = allocatorSha(allocatorRecord(commit.tree).sha);
  const listing = await git.object(`/git/trees/${tree}?recursive=1`);
  if (listing.sha !== tree || listing.truncated !== false || !Array.isArray(listing.tree)) {
    throw new AllocatorStateError("Incomplete Git tree; allocator cannot establish the historical maximum.");
  }
  const treeEntries = listing.tree.map(allocatorRecord);
  if (treeEntries.some(file => typeof file.path !== "string")) {
    throw new AllocatorStateError("Incomplete Git tree entry path.");
  }
  const files = treeEntries.filter(file =>
    file.path === ALLOCATOR_LOG_PATH || CLUB_POST_PATH.test(file.path as string) || extraPaths.includes(file.path as string));
  if (new Set(files.map(file => file.path)).size !== files.length) {
    throw new AllocatorStateError("Duplicate Git tree paths.");
  }
  const contents = await readSnapshotFiles(git, files);
  let log = "";
  const posts: HistoricalPost[] = [];
  for (const file of files) {
    const content = contents.get(file.path as string)!;
    if (file.path === ALLOCATOR_LOG_PATH) log = content;
    else if (CLUB_POST_PATH.test(file.path as string)) {
      const post = historicalPost(content, file.path as string);
      if (post) posts.push(post);
    }
  }
  return { head, tree, entries: parseAllocatorLog(log), log, posts, files: treeEntries, contents };
}

// A removed club file must not make a partial multi-channel draft look like a
// reservation that has never been materialized. The complete tree identifies
// orphan folders cheaply; only their remaining Markdown blobs need inspection.
async function assertNoOrphanScaffold(
  git: AllocatorGitClient, snapshot: AllocatorSnapshot, convention: PostConvention, draftId: string, number: number,
): Promise<void> {
  const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
  const clubFolders = new Set(snapshot.files.filter(file => CLUB_POST_PATH.test(file.path as string))
    .map(file => folderOf(file.path as string)));
  const orphanFolders = new Set(snapshot.files.filter(file => {
    const path = file.path as string;
    const folderName = folderOf(path).split("/").at(-1)!;
    const conventionalFolder = ["new_post", "legacy_post", "legacy_alt_post"].some(name =>
      new RegExp(convention.patterns[name as keyof PostConvention["patterns"]]).test(folderName));
    return path.startsWith("docs/") && path.endsWith(".md") && !clubFolders.has(folderOf(path))
      && (conventionalFolder || POST_CHANNEL_FILENAME.test(path.split("/").at(-1)!));
  }).map(file => folderOf(file.path as string)));
  const orphanFiles = snapshot.files.filter(file => orphanFolders.has(folderOf(file.path as string))
    && (file.path as string).endsWith(".md"));
  const contents = await readSnapshotFiles(git, orphanFiles);
  for (const [path, content] of contents) {
    const owner = historicalPost(content, path);
    if (owner?.draftId === draftId || owner?.postNumber === number) {
      throw new PostScaffoldError("scaffold_conflict", "An incomplete publication without its club file already owns this draft or number.");
    }
  }
}

interface PostCommit {
  postNumber: number;
  draftId: string;
  entry?: AllocatorLogEntry;
  files: PostScaffoldFile[];
}

async function commitPostReservation(
  git: AllocatorGitClient, branch: string, snapshot: AllocatorSnapshot, plan: PostCommit,
): Promise<{ status: "committed"; sha: string } | { status: "conflict" }> {
  const files = [...plan.files];
  if (plan.entry) {
    const content = snapshot.log + (snapshot.log && !snapshot.log.endsWith("\n") ? "\n" : "")
      + JSON.stringify(plan.entry) + "\n";
    files.unshift({ path: ALLOCATOR_LOG_PATH, content });
  }
  const tree = await git.object("/git/trees", "POST", {
    base_tree: snapshot.tree,
    tree: files.map(file => ({ ...file, mode: "100644", type: "blob" })),
  });
  const commit = await git.object("/git/commits", "POST", {
    message: `${plan.files.length ? "feat(post): scaffold" : "chore(allocator): allocate"} post #${plan.postNumber} (draft ${plan.draftId})`,
    tree: allocatorSha(tree.sha), parents: [snapshot.head],
  });
  // A sibling commit cannot fast-forward the current ref: both allocators and legacy
  // post writers invalidate this snapshot. Unreferenced tree/commit objects are harmless.
  const sha = allocatorSha(commit.sha);
  const response = await git.request(`/git/refs/heads/${encodeURIComponent(branch)}`, "PATCH", { sha, force: false });
  if (response.ok) return { status: "committed", sha };
  if (response.status === 409) return { status: "conflict" };
  if (response.status === 422 && /not a fast[ -]forward|not fast[ -]forward/i.test(await response.text())) {
    return { status: "conflict" };
  }
  throw new Error(`GitHub branch update failed (${response.status}).`);
}

function withinAllocatorDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new AllocatorBudgetError("Allocator operation deadline exhausted."));
    signal.addEventListener("abort", aborted, { once: true });
    operation.then(value => {
      signal.removeEventListener("abort", aborted);
      resolve(value);
    }, error => {
      signal.removeEventListener("abort", aborted);
      reject(error);
    });
    if (signal.aborted) aborted();
  });
}

export interface NewPostRequest {
  source: string;
  draftId: string;
  artifactType: string;
  scaffold?: unknown;
}

export interface NewPostDependencies extends Partial<GitHubApiDependencies> {
  /** Every generated path is checked with the existing personal_write scope before Git mutations. */
  authorizePaths?: (paths: string[]) => Promise<void>;
}

/** Reserve-only API remains compatible with existing local callers. */
export function allocatePostNumber(
  env: PersonalEnv, ctx: UserContext, source: string, draftId: string, artifactType: string,
  dependencies: Partial<GitHubApiDependencies> = {},
): Promise<AllocatePostNumberResult> {
  return createPersonalPost(env, ctx, { source, draftId, artifactType }, dependencies);
}

/** Optional scaffold materialization and reservation share one atomic Git ref update. */
export async function createPersonalPost(
  env: PersonalEnv, ctx: UserContext, request: NewPostRequest, dependencies: NewPostDependencies = {},
): Promise<AllocatePostNumberResult> {
  const { source, draftId, artifactType } = request;
  if (typeof draftId !== "string" || !ALLOCATOR_DRAFT_ID.test(draftId)) {
    return { success: false, reason: "invalid_draft_id", error: "draft_id должен быть UUID (v4/v7)." };
  }
  if (artifactType !== "post") {
    return { success: false, reason: "invalid_artifact_type", error: "artifact_type должен быть post." };
  }
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return { success: false, reason: "unknown_source", error: `Unknown source: ${source}` };
  if (source.includes("/")) {
    return { success: false, reason: "unsupported_team_operation", error: "Создание публикаций через общий репозиторий пока недоступно." };
  }
  const canonicalDraftId = draftId.toLowerCase();
  const deadline = performance.now() + ALLOCATOR_DEADLINE_MS;
  const signal = AbortSignal.timeout(ALLOCATOR_DEADLINE_MS);
  try {
    const scaffold = request.scaffold === undefined ? undefined : parsePostScaffold(request.scaffold);
    if (scaffold && !dependencies.authorizePaths) {
      return { success: false, reason: "path_authorization_required", error: "Scaffold creation requires authorization of every generated path." };
    }
    if (scaffold && (userSource.githubOwner.toLowerCase() !== MANAGED_KNOWLEDGE_INDEX_OWNER
      || userSource.githubRepo.toLowerCase() !== MANAGED_KNOWLEDGE_INDEX_REPO || userSource.pathPrefix)) {
      throw new PostScaffoldError("invalid_scaffold", "Scaffold is only supported for the managed Knowledge Index root source.");
    }
    // Existing authentication has no cancellation parameter. Deadline failure stops
    // this allocation; a late auth result cannot start repository reads or writes.
    const token = await withinAllocatorDeadline(
      (dependencies.getInstallationToken ?? getInstallationToken)(env, ctx.userId, userSource.githubOwner, userSource.githubRepo), signal,
    );
    if (!token) return { success: false, reason: "no_installation", error: "No GitHub App installation found for this repository." };
    const git = new AllocatorGitClient(dependencies.fetch ?? globalThis.fetch, userSource.githubOwner, userSource.githubRepo, token, signal, deadline);
    const repository = await git.object("");
    if (typeof repository.default_branch !== "string" || !repository.default_branch) {
      throw new AllocatorStateError("Repository default branch is unavailable.");
    }
    for (let attempt = 0; attempt < ALLOCATOR_MAX_RETRIES; attempt++) {
      const snapshot = await readAllocatorSnapshot(git, repository.default_branch, scaffold ? [POST_CONVENTION_PATH] : []);
      const existing = snapshot.entries.find(entry => entry.draft_id.toLowerCase() === canonicalDraftId);
      const draftPosts = snapshot.posts.filter(post => post.draftId === canonicalDraftId);
      if (draftPosts.some(post => post.postNumber !== existing?.post_number)) {
        return { success: false, reason: "post_number_ownership_conflict",
          error: "Публикация с этим draft_id уже существует, но её номер не совпадает с общим резервом." };
      }
      if (existing) {
        const owners = snapshot.posts.filter(post => post.postNumber === existing.post_number);
        if (owners.some(post => post.draftId !== canonicalDraftId) || owners.length > 1) {
          return { success: false, reason: "post_number_ownership_conflict",
            error: "Зарезервированный номер уже занят публикацией с неподтверждённым владельцем draft_id." };
        }
        if (!scaffold) return { success: true, post_number: existing.post_number, draft_id: canonicalDraftId, reused: true };
      }
      const reservedMax = snapshot.entries.reduce((max, entry) => Math.max(max, entry.post_number), 0);
      const highest = snapshot.posts.reduce((max, post) => Math.max(max, post.postNumber), reservedMax);
      const postNumber = existing?.post_number ?? highest + 1;
      if (!isPostNumber(postNumber)) throw new AllocatorStateError("Post number exceeds the safe integer range.");
      let files: PostScaffoldFile[] = [];
      if (scaffold) {
        const configText = snapshot.contents.get(POST_CONVENTION_PATH);
        if (configText === undefined) throw new PostScaffoldError("invalid_post_convention", "Publication convention is absent from this repository snapshot.");
        const convention = parsePostConvention(configText);
        await assertNoOrphanScaffold(git, snapshot, convention, canonicalDraftId, postNumber);
        if (draftPosts.length) {
          const clubPath = draftPosts[0].path;
          const folder = clubPath.slice(0, clubPath.lastIndexOf("/")) + "/";
          const existingFiles = snapshot.files.filter(file => typeof file.path === "string" && file.path.startsWith(folder) && file.path.endsWith(".md"));
          const contents = await readSnapshotFiles(git, existingFiles);
          const paths = verifyExistingScaffold(scaffold, convention, clubPath, contents, postNumber, canonicalDraftId);
          await withinAllocatorDeadline(dependencies.authorizePaths!(paths), signal);
          return { success: true, post_number: postNumber, draft_id: canonicalDraftId, reused: true,
            scaffold: { status: "existing", paths, commit_sha: snapshot.head }, indexing: SCAFFOLD_INDEXING_NOTICE, next_action: SCAFFOLD_NEXT_ACTION };
        }
        files = buildPostScaffold(scaffold, convention, snapshot.files.map(file => file.path as string), postNumber, canonicalDraftId).files;
        // Version 1 must remain discoverable by the existing allocator and write
        // gate even if a repository edit changes the shared naming template.
        if (files.filter(file => CLUB_POST_PATH.test(file.path)).length !== 1
          || files.some(file => !POST_CHANNEL_FILENAME.test(file.path.split("/").at(-1)!))) {
          throw new PostScaffoldError("invalid_post_convention", "Generated channel names are incompatible with the version 1 publication protocol.");
        }
        await withinAllocatorDeadline(dependencies.authorizePaths!([...(existing ? [] : [ALLOCATOR_LOG_PATH]), ...files.map(file => file.path)]), signal);
      }
      const entry: AllocatorLogEntry | undefined = existing ? undefined : { draft_id: canonicalDraftId, artifact_type: "post",
        post_number: postNumber, timestamp: new Date().toISOString() };
      const result = await commitPostReservation(git, repository.default_branch, snapshot, {
        postNumber, draftId: canonicalDraftId, entry, files,
      });
      if (result.status === "committed") {
        return { success: true, post_number: postNumber, draft_id: canonicalDraftId, reused: !!existing,
          ...(scaffold ? { scaffold: { status: "created", paths: files.map(file => file.path), commit_sha: result.sha }, indexing: SCAFFOLD_INDEXING_NOTICE, next_action: SCAFFOLD_NEXT_ACTION } : {}) };
      }
    }
    return { success: false, reason: "allocator_conflict_exhausted",
      error: `Не удалось выделить номер за ${ALLOCATOR_MAX_RETRIES} попыток: ветка меняется одновременно с резервированием.` };
  } catch (error) {
    const reason = error instanceof PostScaffoldError ? error.reason
      : error instanceof AllocatorStateError ? "invalid_allocator_state"
      : error instanceof AllocatorBudgetError || signal.aborted ? "allocator_budget_exceeded" : "github_error";
    console.error(JSON.stringify({ phase: "allocator_failed", severity: "error", reason, repo: userSource.githubRepo }));
    return { success: false, reason, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Delete a file from GitHub repo using Installation Token, and drop its index rows.
 * Faithful port of personal-knowledge-mcp/src/index.ts:749-~800 (deleteFromGitHub).
 */
export async function deleteFromGitHub(
  env: PersonalEnv,
  ctx: UserContext,
  source: string,
  path: string,
  message: string,
  expectedSha: string,
  dependencies: Partial<GitHubApiDependencies> = {},
): Promise<{ success: boolean; error?: string; warning?: string; reason?: string }> {
  if (!/^[0-9a-fA-F]{40}$/.test(expectedSha)) {
    return { success: false, reason: "invalid_expected_sha", error: "Перед удалением прочитай файл через personal_get_document с include_sha=true и передай его sha в expected_sha." };
  }
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return { success: false, error: `Unknown source: ${source}` };
  if (!ctx.userId) return { success: false, error: "Invalid user context: missing userId" };

  let normalizedPath: string;
  let fullPath: string;
  try {
    const resolvedPath = resolveSourcePath(userSource.pathPrefix, path);
    normalizedPath = resolvedPath.relativePath;
    fullPath = resolvedPath.fullPath;
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Invalid repository path" };
  }

  const owner = userSource.githubOwner;
  const repo = userSource.githubRepo;
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);
  let snapshot: { id: number; generation: number };
  try {
    const rows = await sql`
      SELECT id, index_generation FROM ${sql.unsafe(userSourcesTable)}
      WHERE user_id = ${ctx.userId} AND source = ${source}
        AND github_owner = ${owner} AND github_repo = ${repo}
        AND path_prefix = ${userSource.pathPrefix} AND active = true
      LIMIT 1
    `;
    const id = Number(rows[0]?.id);
    const generation = Number(rows[0]?.index_generation);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(generation) || generation <= 0) {
      return { success: false, error: "Источник изменился или недоступен. Обновите подключённые источники перед удалением файла." };
    }
    snapshot = { id, generation };
  } catch {
    console.warn(JSON.stringify({ event: "personal_delete_snapshot_unavailable" }));
    return { success: false, error: "Не удалось подтвердить подключённый источник. Файл в GitHub не удалён; повторите позже." };
  }

  const getToken = dependencies.getInstallationToken ?? getInstallationToken;
  const githubFetch = dependencies.fetch ?? globalThis.fetch;
  let writeDenied = false;
  const lease = await repositoryToken(env, ctx, source, "write", () => getToken(env, ctx.userId, owner, repo),
    () => { writeDenied = true; }).catch(githubAccessRefusal);
  if (lease && "success" in lease) return lease;
  if (!lease) return writeDenied
    ? { success: false, reason: "github_write_denied", error: `GitHub не подтвердил право записи в ${source}. Проверьте права на репозиторий; если чтение работает, переподключать GitHub не нужно.` }
    : { success: false, error: `Нет подтверждённого доступа к ${source}. Переподключите GitHub.` };
  const token = lease.token;
  try {

  const apiUrl = githubContentsApiUrl(owner, repo, fullPath);

  const getResp = await githubFetch(apiUrl, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
  });
  if (!getResp.ok) {
    return { success: false, error: `File not found: ${path} in ${source}` };
  }
  const existing = (await getResp.json()) as { sha?: unknown; content?: unknown; encoding?: unknown };
  if (typeof existing.sha !== "string" || !GIT_BLOB_SHA.test(existing.sha)) {
    return { success: false, error: "GitHub вернул неполный ответ о файле. Файл в GitHub не удалён; повторите позже." };
  }
  const closed = await existingFileClosedToPlatform(githubFetch, apiUrl, token, existing.sha, existing);
  if (closed !== false) {
    // A closed file is not deleted; one whose content could not be checked is not deleted blind either.
    return closed === true
      ? { success: false, reason: "closed_to_platform", error: CLOSED_TO_PLATFORM_WRITE_MESSAGE }
      : { success: false, error: "Не удалось проверить содержимое текущей версии файла (закрыт ли он для платформы). Файл в GitHub не удалён; повторите позже." };
  }
  if (existing.sha.toLowerCase() !== expectedSha.toLowerCase()) {
    return { success: false, reason: "version_mismatch", error: "Файл изменился после чтения. Прочитай актуальную версию и подтверди удаление заново." };
  }

  const delResp = await githubFetch(apiUrl, {
    method: "DELETE",
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge", "Content-Type": "application/json" },
    body: JSON.stringify({ message, sha: existing.sha }),
  });

  if (!delResp.ok) {
    const err = await delResp.text();
    return { success: false, error: `GitHub API error ${delResp.status}: ${err}` };
  }

  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const statusTable = KNOWLEDGE_TABLES.file_index_status(schema);
  try {
    // Match the source-row lock used by rebind/purge/indexing. The row id also fences
    // purge + reconnect, where a new source can restart at the same generation.
    await sql.transaction([
      sql`
        SELECT 1 / (
          SELECT COUNT(*) FROM (
            SELECT id FROM ${sql.unsafe(userSourcesTable)}
            WHERE user_id = ${ctx.userId} AND source = ${source}
              AND id = ${snapshot.id} AND index_generation = ${snapshot.generation}
              AND github_owner = ${owner} AND github_repo = ${repo}
              AND path_prefix = ${userSource.pathPrefix} AND active = true
            FOR UPDATE
          ) AS current_source
        )::int AS fence
      `,
      buildDeleteDocumentQuery(sql, documentsTable, source, ctx.userId, normalizedPath),
      buildDeleteIndexStatusQuery(sql, statusTable, source, ctx.userId, normalizedPath),
    ]);
  } catch {
    console.warn(JSON.stringify({ event: "personal_delete_index_cleanup_deferred" }));
    return { success: true, warning: "Файл удалён из GitHub, но очистка поискового индекса отложена: источник изменился или индекс временно недоступен." };
  }

  return { success: true };
  } finally {
    await lease.release();
  }
}

// --- Personal search / read (WP-410 срез-2b, dual-mode private branch) ---
// Faithful port of personal-knowledge-mcp/src/index.ts:176-585 (resolveGithubUrl, getEmbedding,
// detectQueryType, keywordSearch, vectorSearch, searchDocuments, memorySearch, getDocument,
// listSources) — reads env.DATABASE_URL (personal Neon DB), NOT env.KNOWLEDGE_DATABASE_URL
// (public corpus, untouched by this file). No behavior change from the source.

const EMBEDDING_MODEL = "openai/text-embedding-3-small";
const VECTOR_CONFIDENCE_THRESHOLD = 0.6;
const OPENAI_MAX_ATTEMPTS = 4;
const OPENAI_BASE_DELAY_MS = 500;
const OPENAI_MAX_DELAY_MS = 10_000;
const PERSONAL_SEARCH_BUDGET_MS = 20_000;
// A large account read from storage for the first time can take longer than the whole budget. The cap
// leaves several seconds for the keyword search unless the steps before the vector query were slow.
const PERSONAL_VECTOR_QUERY_MS = 12_000;

function remainingSearchBudget(deadlineAt: number, stage: "database" | "embeddings"): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new ReadFailure("dependency_timeout", stage);
  return remaining;
}

export type PersonalSearchResult = {
  filename: string;
  content: string;
  source: string;
  source_type: string;
  score: number;
  github_url: string | null;
};
export type PersonalMemorySearchResult = PersonalSearchResult & { updated_at: string; age_days: number };

/** Indexed team bytes are released only after a fresh user-scoped GitHub read. */
async function currentIndexedResults<T extends PersonalSearchResult>(
  env: PersonalEnv, ctx: UserContext, results: T[],
): Promise<T[]> {
  const verified = new Map<string, Promise<boolean>>();
  const checked = await Promise.all(results.map(async result => {
    if (!result.source.includes("/")) return result;
    const filename = result.filename.split("::")[0];
    const key = `${result.source}\0${filename}`;
    if (!verified.has(key)) verified.set(key, (async () => {
      try {
        const sql = personalDb(env);
        const table = KNOWLEDGE_TABLES.documents(getKnowledgeSchema(env));
        const rows = await sql`
          SELECT content FROM ${sql.unsafe(table)}
          WHERE user_id = ${ctx.userId} AND source = ${result.source}
            AND filename = ${filename} AND protocol_version = 2
          ORDER BY chunk_ordinal
        `;
        if (!rows.length) return false;
        const indexed = rows.map(row => String(row.content)).join("");
        const live = await personalGetDocumentLive(env, ctx, filename, result.source);
        return !!live && indexed === live.content;
      } catch {
        return false;
      }
    })());
    return result.content.length > 0 && await verified.get(key) ? result : null;
  }));
  return checked.filter(result => result !== null) as T[];
}

function personalGithubUrl(ctx: UserContext, source: string, filename: string): string | null {
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return null;
  const cleanFilename = filename.split("::")[0];
  try {
    const fullPath = resolveSourcePath(userSource.pathPrefix, cleanFilename).fullPath;
    return githubBlobUrl(userSource.githubOwner, userSource.githubRepo, fullPath);
  } catch {
    return null;
  }
}

// Exported for reuse by ./reindex.ts (WP-410 Деплой-2 группа Б) — same embedding call.
export async function personalGetEmbedding(apiKey: string, text: string, deadlineAt: number = Date.now() + 8_000, traceId?: string, relaySecret?: string): Promise<number[]> {
  const embeddingDeadlineAt = Math.min(deadlineAt, Date.now() + 8_000);
  const timeoutMs = remainingSearchBudget(embeddingDeadlineAt, "embeddings");
  return withReadDeadline("embeddings", async signal => {
    for (let attempt = 1; attempt <= OPENAI_MAX_ATTEMPTS; attempt++) {
      remainingSearchBudget(embeddingDeadlineAt, "embeddings");
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await fetchEmbeddings({
          method: "POST", signal,
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...embeddingsTraceHeaders(traceId) },
          body: JSON.stringify({ input: [text], model: EMBEDDING_MODEL, dimensions: 1024 }),
        }, relaySecret);
      } catch {
        throw new ReadFailure(signal.aborted ? "dependency_timeout" : "dependency_unavailable", "embeddings");
      }
      if (response.ok) {
        const data = await readJson(response, "embeddings") as { data?: { embedding?: unknown }[] };
        const embedding = data?.data?.[0]?.embedding;
        if (!Array.isArray(embedding) || embedding.length !== 1024 || !embedding.every(n => typeof n === "number" && Number.isFinite(n))) {
          throw new ReadFailure("dependency_invalid_response", "embeddings");
        }
        return embedding as number[];
      }
      const error = await readEmbeddingsFailure(response, traceId, [apiKey, text]);
      if (response.status < 500 && response.status !== 429 || attempt === OPENAI_MAX_ATTEMPTS) throw error;
      const delay = Math.max(error.retryAfterSeconds === undefined ? 0 : error.retryAfterSeconds * 1000,
        Math.min(OPENAI_BASE_DELAY_MS * Math.pow(2, attempt - 1), OPENAI_MAX_DELAY_MS));
      // Do not schedule an out-of-budget retry; the caller can honor Retry-After later.
      if (delay >= remainingSearchBudget(embeddingDeadlineAt, "embeddings")) throw error;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener("abort", aborted); resolve(); }, delay);
        const aborted = () => { clearTimeout(timer); reject(new ReadFailure("dependency_timeout", "embeddings")); };
        signal.addEventListener("abort", aborted, { once: true });
      });
    }
    throw new ReadFailure("dependency_unavailable", "embeddings");
  }, timeoutMs);
}

type PersonalQueryType = "keyword" | "vector";

export function detectPersonalQueryType(query: string): PersonalQueryType {
  if (/[A-Z]{2,}\.\w+\.\d+/.test(query)) return "keyword";
  if (query.length < 30 && /\.[A-Z]/.test(query)) return "keyword";
  return "vector";
}

async function personalKeywordSearch(
  env: PersonalEnv,
  ctx: UserContext,
  query: string,
  source: string | undefined,
  limit: number,
  deadlineAt: number,
): Promise<PersonalSearchResult[]> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const src = source ?? null;
  const pattern = `%${query}%`;
  const ftsQuery = query.replace(/-/g, " ");
  const sourceNames = ctx.sourceNames;

  const entityMatch = query.match(/[A-Z]{2,}\.\w+\.\d+/);
  const entityPattern = entityMatch ? `%${entityMatch[0]}%` : null;
  const sectionRest = entityMatch ? query.replace(entityMatch[0], "").replace(/[§#]/g, "").trim() : null;
  const sectionPattern = sectionRest ? `%${sectionRest}%` : null;

  const rows = await withReadDeadline("database", async () => sql`
    SELECT filename, content, source, source_type,
           CASE
             WHEN filename ILIKE ${pattern} THEN 1.0
             WHEN ${entityPattern}::text IS NOT NULL
                  AND filename ILIKE ${entityPattern}
                  AND ${sectionPattern}::text IS NOT NULL
                  AND content ILIKE ${sectionPattern} THEN 0.98
             WHEN filename ILIKE ${entityPattern} AND ${entityPattern}::text IS NOT NULL THEN 0.95
             WHEN content ILIKE ${pattern} THEN 0.90
             WHEN search_vector @@ plainto_tsquery('simple', ${ftsQuery}) THEN 0.8
             ELSE 0.5
           END AS score
    FROM ${sql.unsafe(documentsTable)}
    WHERE (content ILIKE ${pattern}
           OR filename ILIKE ${pattern}
           OR search_vector @@ plainto_tsquery('simple', ${ftsQuery})
           OR (${entityPattern}::text IS NOT NULL AND filename ILIKE ${entityPattern}))
      AND user_id = ${ctx.userId}
      AND source = ANY(${sourceNames})
      AND (${src}::text IS NULL OR source = ${src})
    ORDER BY score DESC,
             CASE WHEN filename ILIKE ${pattern} THEN 0 ELSE 1 END,
             length(content) DESC
    LIMIT ${limit}
  `, remainingSearchBudget(deadlineAt, "database"));

  return rows.map((r) => ({
    filename: r.filename as string,
    content: r.content as string,
    source: (r.source as string) || "",
    source_type: (r.source_type as string) || "",
    score: r.score as number,
    github_url: personalGithubUrl(ctx, (r.source as string) || "", r.filename as string),
  }));
}

// Personal vector queries order by `(embedding <=> q) + 0`, which keeps the planner off the shared
// ivfflat index: it visits 1 of 100 lists over everybody's rows and applies user_id afterwards.
// For a person with about 10 000 rows it found 1 of the 10 nearest in 21 s; the exact order over
// the person's own rows took 2.5 s (2027-01-02). The cost grows with the account: 9 s for 49 000
// rows and up to 34 s for 172 000 rows when they are not cached, about 2 s when they are.
async function personalVectorSearch(
  env: PersonalEnv,
  ctx: UserContext,
  query: string,
  source: string | undefined,
  limit: number,
  deadlineAt: number,
  trace: ReadTrace,
): Promise<PersonalSearchResult[]> {
  const embedding = await trace.run("embedding", () => personalGetEmbedding(env.OPENROUTER_API_KEY ?? "", query, deadlineAt, trace.id, env.EMBEDDINGS_RELAY_SECRET));
  const vec = `[${embedding.join(",")}]`;
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const src = source ?? null;
  const sourceNames = ctx.sourceNames;

  const rows = await trace.run("db_query", () => withReadDeadline("database", async () => sql`
    SELECT filename, content, source, source_type,
           1 - (embedding <=> ${vec}::vector) AS score
    FROM ${sql.unsafe(documentsTable)}
    WHERE user_id = ${ctx.userId}
      AND source = ANY(${sourceNames})
      AND (${src}::text IS NULL OR source = ${src})
    ORDER BY (embedding <=> ${vec}::vector) + 0
    LIMIT ${limit}
  `, Math.min(remainingSearchBudget(deadlineAt, "database"), PERSONAL_VECTOR_QUERY_MS)));

  return rows.map((r) => ({
    filename: r.filename as string,
    content: r.content as string,
    source: (r.source as string) || "",
    source_type: (r.source_type as string) || "",
    score: r.score as number,
    github_url: personalGithubUrl(ctx, (r.source as string) || "", r.filename as string),
  }));
}

/** Private-mode `search`: personal corpus only (env.DATABASE_URL), scoped to ctx.sourceNames. */
export async function personalSearchDocuments(
  env: PersonalEnv,
  ctx: UserContext,
  query: string,
  source: string | undefined,
  limit: number = 5
): Promise<PersonalSearchResult[] & { degradation?: ReturnType<ReadFailure["toJSON"]> }> {
  limit = normalizeSearchResultLimit(limit);
  const deadlineAt = Date.now() + PERSONAL_SEARCH_BUDGET_MS;
  const trace = createReadTrace("personal_search");
  const keyword = () => trace.run("keyword", () => personalKeywordSearch(env, ctx, query, source, limit, deadlineAt));
  return trace.run("search", async () => {
    const queryType = detectPersonalQueryType(query);

    if (queryType === "keyword") {
      const kwResults = await keyword();
      if (kwResults.length > 0) return currentIndexedResults(env, ctx, kwResults);
    }

    let vectorResults: PersonalSearchResult[];
    try {
      vectorResults = await trace.run("vector", () => personalVectorSearch(env, ctx, query, source, limit, deadlineAt, trace));
    } catch (error) {
      const canFallBack = error instanceof ReadFailure
        && (error.stage === "embeddings" || (error.stage === "database" && error.code === "dependency_timeout"));
      if (!canFallBack) throw error;
      console.warn(JSON.stringify({ event: "personal_search_keyword_fallback", trace_id: trace.id, ...error.toJSON() }));
      const fallback = await keyword();
      return Object.assign(await currentIndexedResults(env, ctx, fallback), { degradation: error.toJSON() });
    }

    if (vectorResults.length > 0 && vectorResults[0].score < VECTOR_CONFIDENCE_THRESHOLD) {
      const kwFallback = await keyword();
      if (kwFallback.length > 0) {
        const seen = new Map<string, PersonalSearchResult>();
        for (const r of [...kwFallback, ...vectorResults]) {
          const existing = seen.get(r.filename);
          if (!existing || r.score > existing.score) seen.set(r.filename, r);
        }
        return currentIndexedResults(env, ctx, [...seen.values()].sort((a, b) => b.score - a.score).slice(0, limit));
      }
    }

    return currentIndexedResults(env, ctx, vectorResults);
  });
}

/** Private-mode `memory_search`: recency-weighted personal search. No public equivalent. */
export async function personalMemorySearch(
  env: PersonalEnv,
  ctx: UserContext,
  query: string,
  recencyDays: number | undefined,
  limit: number = 5
): Promise<PersonalMemorySearchResult[]> {
  limit = normalizeSearchResultLimit(limit);
  const deadlineAt = Date.now() + PERSONAL_SEARCH_BUDGET_MS;
  const trace = createReadTrace("memory_search");
  return trace.run("search", async () => {
    const embedding = await trace.run("embedding", () => personalGetEmbedding(env.OPENROUTER_API_KEY ?? "", query, deadlineAt, trace.id, env.EMBEDDINGS_RELAY_SECRET));
    const vec = `[${embedding.join(",")}]`;
    const sql = personalDb(env);
    const schema = getKnowledgeSchema(env);
    const documentsTable = KNOWLEDGE_TABLES.documents(schema);
    const sourceNames = ctx.sourceNames;
    const cutoff = recencyDays ? new Date(Date.now() - recencyDays * 24 * 60 * 60 * 1000).toISOString() : null;

    const rows = await trace.run("vector", () => withReadDeadline("database", async () => sql`
      SELECT filename, content, source, source_type, updated_at,
             1 - (embedding <=> ${vec}::vector) AS base_score
      FROM ${sql.unsafe(documentsTable)}
      WHERE user_id = ${ctx.userId}
        AND source = ANY(${sourceNames})
        AND (${cutoff}::timestamptz IS NULL OR updated_at >= ${cutoff}::timestamptz)
      ORDER BY (embedding <=> ${vec}::vector) + 0
      LIMIT ${limit * 3}
    `, remainingSearchBudget(deadlineAt, "database")));

    const now = Date.now();
    const results = rows
      .map((r) => {
        const ageDays = (now - new Date(r.updated_at as string).getTime()) / (1000 * 60 * 60 * 24);
        const decayFactor = ageDays <= 14 ? 1.0 : ageDays <= 30 ? 0.7 : 0.4;
        return {
          filename: r.filename as string,
          content: r.content as string,
          source: (r.source as string) || "",
          source_type: (r.source_type as string) || "",
          score: (r.base_score as number) * decayFactor,
          github_url: personalGithubUrl(ctx, (r.source as string) || "", r.filename as string),
          updated_at: r.updated_at as string,
          age_days: Math.round(ageDays),
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return currentIndexedResults(env, ctx, results);
  });
}

/** Read one scoped snapshot: all v2 chunks, or the first legacy fragment while backfill is pending. */
export async function personalGetDocument(
  env: PersonalEnv,
  ctx: UserContext,
  filename: string,
  source?: string
): Promise<{ filename: string; content: string; source: string; source_type: string; github_url: string | null } | null> {
  const separatorIndex = filename.indexOf("::");
  const requestedBaseName = separatorIndex === -1 ? filename : filename.slice(0, separatorIndex);
  let baseName: string;
  try {
    baseName = normalizeRepositoryPath(requestedBaseName);
  } catch {
    return null;
  }
  const normalizedFilename = separatorIndex === -1 ? baseName : `${baseName}${filename.slice(separatorIndex)}`;

  if (source?.includes("/")) {
    return personalGetDocumentLive(env, ctx, baseName, source);
  }
  if (!source && ctx.sourceNames.length === 1 && ctx.sourceNames[0].includes("/")) {
    return personalGetDocumentLive(env, ctx, baseName, ctx.sourceNames[0]);
  }
  const hasTeamSource = ctx.sourceNames.some(name => name.includes("/"));
  // Team repositories are read live and cannot be searched in the index, so a bare filename is
  // ambiguous only when there is nothing in the index to resolve it against. With the person's own
  // indexed sources present the index is tried first (below); the old early throw made every
  // filename-only read fail for anyone who had connected a single team repository.
  if (!source && hasTeamSource && !ctx.sourceNames.some(name => !name.includes("/"))) {
    throw new AmbiguousSourceError(ctx.sourceNames);
  }

  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const src = source ?? null;
  const sourceNames = ctx.sourceNames.filter(name => !name.includes("/"));
  const chunkPrefix = documentChunkPrefix(baseName);

  const rows = await withReadDeadline("database", async () => sql`
    WITH candidates AS (
      SELECT filename, content, source, source_type, protocol_version, chunk_ordinal,
        ROW_NUMBER() OVER (
          PARTITION BY source
          ORDER BY
            CASE WHEN protocol_version = 2 AND filename = ${baseName} THEN 0 ELSE 1 END,
            CASE WHEN protocol_version = 2 AND filename = ${baseName} THEN chunk_ordinal END,
            CASE WHEN filename = ${normalizedFilename} THEN 0 ELSE 1 END,
            filename
        ) AS representation_rank
      FROM ${sql.unsafe(documentsTable)}
      WHERE (filename = ${baseName} OR left(filename, char_length(${chunkPrefix})) = ${chunkPrefix})
        AND user_id = ${ctx.userId}
        AND source = ANY(${sourceNames})
        AND (${src}::text IS NULL OR source = ${src})
    )
    SELECT filename, content, source, source_type, protocol_version, chunk_ordinal
    FROM candidates
    WHERE (protocol_version = 2 AND filename = ${baseName}) OR representation_rank = 1
    ORDER BY source, representation_rank
  `, 5_000);
  // Only v2 base rows are reconstructed; null/old protocols retain their first fragment.
  // Keep one legacy row per source so ambiguity is detected without transferring every fragment.
  // Both ambiguity and representation selection use this single database snapshot.
  if (src === null) {
    const sources = [...new Set(rows.map(row => row.source as string))];
    if (sources.length > 1) throw new AmbiguousSourceError(sources);
  }
  const v2Rows = rows.filter(row => row.protocol_version === 2 && row.filename === baseName);

  if (v2Rows.length > 0) {
    const r0 = v2Rows[0];
    const content = v2Rows.map(r => r.content as string).join("");
    // The indexer drops a closed file; this guards the window before the next reindex.
    assertOpenToPlatform(baseName, content);
    return {
      filename: r0.filename as string,
      content,
      source: (r0.source as string) || "",
      source_type: (r0.source_type as string) || "",
      github_url: personalGithubUrl(ctx, (r0.source as string) || "", r0.filename as string),
    };
  }

  // Not in the index and a team repository exists: the file may live there, so naming the source is
  // still required; without a team source it is simply not found.
  if (!rows.length && src === null && hasTeamSource) throw new AmbiguousSourceError(ctx.sourceNames);
  if (!rows.length) return null;
  const r = rows[0];
  assertOpenToPlatform(baseName, r.content as string);
  return {
    filename: r.filename as string,
    content: r.content as string,
    source: (r.source as string) || "",
    source_type: (r.source_type as string) || "",
    github_url: personalGithubUrl(ctx, (r.source as string) || "", r.filename as string),
  };
}

/** Canonicalize a repository-relative path for the live-read: reject escape
 * attempts and encode each segment for URL use. Minimal local port of
 * personal-knowledge-mcp's normalizeRepositoryPath/encodeGitHubContentsPath —
 * the plain string concatenation the first version used let `../`, `#` and
 * `?` reach the Contents API URL raw (peer-review finding, verify session
 * 30.08). Throws on an invalid path. */
export function canonicalContentsPath(pathPrefix: string, filename: string): string {
  if (!filename || filename.includes("\0") || filename.includes("\\") || filename.startsWith("/")) {
    throw new Error(`invalid repository path: ${filename}`);
  }
  const segments: string[] = [];
  for (const seg of filename.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segments.length === 0) throw new Error(`invalid repository path: ${filename}`);
      segments.pop();
      continue;
    }
    segments.push(seg);
  }
  if (segments.length === 0) throw new Error(`invalid repository path: ${filename}`);
  // The prefix comes from the user_sources DB row, but gets the same
  // treatment: a "..", backslash or NUL there would step outside the
  // source's logical root just as surely as one in the filename
  // (peer-review round 2, 30.08 — defense in depth, no dot-segment
  // resolution for config values: any ".." is an error outright).
  const prefixSegments: string[] = [];
  if (pathPrefix) {
    if (pathPrefix.includes("\0") || pathPrefix.includes("\\")) {
      throw new Error(`invalid path prefix: ${pathPrefix}`);
    }
    for (const seg of pathPrefix.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") throw new Error(`invalid path prefix: ${pathPrefix}`);
      prefixSegments.push(seg);
    }
  }
  return [...prefixSegments, ...segments].map(encodeURIComponent).join("/");
}

/** Read a document straight from GitHub instead of the (async, occasionally
 * stale) Neon index — used only when the caller declared intent to write
 * (get_document{ includeSha: true }). content and sha come from the SAME
 * Contents API response so a caller who round-trips this sha back into
 * write is always comparing against the version of content they actually
 * saw (WP-7 Ф96 — ported from personal-knowledge-mcp/src/index.ts:
 * getDocumentLive, same worker per Ф94's two-trees finding). */
export async function personalGetDocumentLive(
  env: PersonalEnv,
  ctx: UserContext,
  filename: string,
  source: string,
  ref?: string,
): Promise<{ filename: string; content: string; source: string; source_type: string; github_url: string | null; sha: string } | null> {
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return null;

  let encodedPath: string;
  try {
    encodedPath = canonicalContentsPath(userSource.pathPrefix, filename);
  } catch {
    return null;
  }

  const owner = userSource.githubOwner;
  const repo = userSource.githubRepo;
  let document: Awaited<ReturnType<typeof personalGetDocumentLive>> = null;
  try {
    document = await withReadDeadline("github_content", async signal => {
      const lease = await repositoryToken(env, ctx, source, "read", () => getInstallationToken(env, ctx.userId, owner, repo,
        (input, init) => fetchReadResponse(input, init ?? {}, "github_token", signal)));
      if (!lease) throw new ReadFailure("github_not_connected", "github_token");
      const token = lease.token;
      try {
      const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}${ref !== undefined ? `?ref=${encodeURIComponent(ref)}` : ""}`;
      const response = await fetchReadResponse(apiUrl, {
        redirect: "manual",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
      }, "github_content", signal);
      const body = await readJson(response, "github_content") as { sha?: unknown; content?: unknown; encoding?: unknown };
      if (!body || typeof body.sha !== "string" || !GIT_BLOB_SHA.test(body.sha)) {
        throw new ReadFailure("dependency_invalid_response", "github_content");
      }
      let encoded: string;
      if (body.encoding === "base64" && typeof body.content === "string") {
        encoded = body.content;
      } else if (body.encoding === "none" && body.content === "") {
        // WP-560 Ф22: the Contents API leaves files of 1-100 MB empty; the blob of the same sha
        // carries them, so content and sha still describe one version.
        const blobResponse = await fetchReadResponse(`https://api.github.com/repos/${owner}/${repo}/git/blobs/${body.sha}`, {
          redirect: "manual",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
        }, "github_content", signal);
        const blob = await readJson(blobResponse, "github_content") as { content?: unknown; encoding?: unknown };
        if (!blob || typeof blob.content !== "string" || blob.encoding !== "base64") {
          throw new ReadFailure("dependency_invalid_response", "github_content");
        }
        encoded = blob.content;
      } else {
        throw new ReadFailure("dependency_invalid_response", "github_content");
      }
      let content: string;
      try {
        content = decodeURIComponent(escape(atob(encoded.replace(/\n/g, ""))));
      } catch {
        throw new ReadFailure("dependency_invalid_response", "github_content");
      }
      return { filename, content, source, source_type: userSource.sourceType,
        github_url: personalGithubUrl(ctx, source, filename), sha: body.sha };
      } finally {
        await lease.release();
      }
    });
  } catch (error) {
    // GitHub also hides inaccessible private resources behind 404. Do not assert absence.
    if (error instanceof ReadFailure && error.stage === "github_content" && error.status === 404) return null;
    throw error;
  }
  // Outside withReadDeadline, which would turn any other error into "service unavailable". The flag
  // is read from the version just fetched, a prior one (ref) included: an owner who closed a file
  // closes the versions that carry the flag (answer to WP-589 И-44 point 4).
  if (document) assertOpenToPlatform(filename, document.content);
  return document;
}

/**
 * WP-560 Ф22: names of the entries in one directory of a connected source, read live from GitHub
 * (the index keeps files that were moved away, e.g. day plans archived by day-close). null when
 * the directory does not exist; read failures are thrown like personalGetDocumentLive's.
 */
export async function personalListDirectoryLive(
  env: PersonalEnv,
  ctx: UserContext,
  directory: string,
  source: string,
): Promise<Array<{ name: string; type: string }> | null> {
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return null;
  let encodedPath: string;
  try {
    encodedPath = canonicalContentsPath(userSource.pathPrefix, directory);
  } catch {
    return null;
  }
  try {
    return await withReadDeadline("github_content", async signal => {
      const lease = await repositoryToken(env, ctx, source, "read", () => getInstallationToken(env, ctx.userId, userSource.githubOwner, userSource.githubRepo,
        (input, init) => fetchReadResponse(input, init ?? {}, "github_token", signal)));
      if (!lease) throw new ReadFailure("github_not_connected", "github_token");
      try {
        const response = await fetchReadResponse(`https://api.github.com/repos/${userSource.githubOwner}/${userSource.githubRepo}/contents/${encodedPath}`, {
          redirect: "manual",
          headers: { Authorization: `Bearer ${lease.token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
        }, "github_content", signal);
        const body = await readJson(response, "github_content");
        // A file path answers with an object, a directory with an array: a file is "no such directory".
        if (!Array.isArray(body)) return null;
        return body.flatMap(entry => entry && typeof entry.name === "string" && typeof entry.type === "string"
          ? [{ name: entry.name as string, type: entry.type as string }] : []);
      } finally {
        await lease.release();
      }
    });
  } catch (error) {
    if (error instanceof ReadFailure && error.stage === "github_content" && error.status === 404) return null;
    throw error;
  }
}

/** include_sha=true handler: live-first read with the index only as a source
 * hint — an index miss must NOT fail the call, bypassing a stale index is
 * what include_sha is FOR (peer-review finding, verify session 30.08;
 * mirror of personal-knowledge-mcp's getDocumentWithSha). */
export async function personalGetDocumentWithSha(
  env: PersonalEnv,
  ctx: UserContext,
  filename: string,
  source?: string,
  ref?: string,
): Promise<
  | { kind: "document"; filename: string; content: string; source: string; source_type: string; github_url: string | null; sha: string }
  | { kind: "source_required"; sources: string[] }
  | null
> {
  const normalized = filename.includes("::") ? filename.split("::")[0] : filename;

  let resolvedSource = source;
  if (!resolvedSource && ctx.sourceNames.length === 1) {
    // A single connected source is already unambiguous — resolving it before
    // the index keeps the live read working even when the index query itself
    // fails (peer-review round 2, 30.08).
    resolvedSource = ctx.sourceNames[0];
  }
  if (!resolvedSource) {
    // Index as a hint only; AmbiguousSourceError propagates as in the plain path.
    const indexed = await personalGetDocument(env, ctx, normalized);
    if (indexed) {
      resolvedSource = indexed.source;
    } else {
      return { kind: "source_required", sources: ctx.sourceNames };
    }
  }

  const live = await personalGetDocumentLive(env, ctx, normalized, resolvedSource, ref);
  return live ? { kind: "document", ...live } : null;
}

/** History for a file's path, most recent first (WP-7 Ф176 — recovery path
 * after an accidental overwrite: find a prior sha here, then read it back
 * via get_document(ref: sha)). GitHub's commits-by-path endpoint, not our own
 * bookkeeping — no history to lose or migrate. */
export async function personalGetDocumentHistory(
  env: PersonalEnv,
  ctx: UserContext,
  source: string,
  path: string,
  limit: number = 10,
): Promise<
  | { success: true; entries: { sha: string; message: string; date: string | null; author: string | null }[] }
  | { success: false; error: string; reason?: string }
> {
  const userSource = ctx.sources.find(s => s.source === source);
  if (!userSource) return { success: false, error: `Unknown source: ${source}` };

  let fullPath: string;
  try {
    fullPath = resolveSourcePath(userSource.pathPrefix, path).fullPath;
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Invalid repository path" };
  }

  const owner = userSource.githubOwner;
  const repo = userSource.githubRepo;
  const lease = await repositoryToken(env, ctx, source, "read", () => getInstallationToken(env, ctx.userId, owner, repo))
    .catch(githubAccessRefusal);
  if (lease && "success" in lease) return lease;
  if (!lease) return { success: false, error: `Нет подтверждённого доступа к ${source}. Переподключите GitHub.` };
  const token = lease.token;
  try {

  // Same shape as normalizeSearchResultLimit (../index.ts) — `|| 10` here would
  // treat an explicit 0 (truncates to falsy 0) as "absent" and silently return
  // the default instead of the documented floor of 1 (cold-review finding).
  const cappedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 30) : 10;
  const apiUrl = githubCommitsApiUrl(owner, repo, fullPath, cappedLimit);

  let response: Response;
  try {
    response = await fetch(apiUrl, {
      redirect: "manual",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
    });
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "GitHub request failed" };
  }
  if (!response.ok) {
    const err = await response.text();
    return { success: false, error: `GitHub API error ${response.status}: ${err}` };
  }

  const commits = (await response.json()) as Array<{ sha: string; commit: { message: string; author?: { date?: string; name?: string } } }>;
  return {
    success: true,
    entries: commits.map(c => ({
      sha: c.sha,
      message: c.commit.message.split("\n")[0],
      date: c.commit.author?.date ?? null,
      author: c.commit.author?.name ?? null,
    })),
  };
  } finally {
    await lease.release();
  }
}

/** Private-mode `list_sources`: count the same distinct files as `list_documents`, not chunks. */
export async function personalListSources(
  env: PersonalEnv,
  ctx: UserContext
): Promise<{ source: string; source_type: string; doc_count: number; search_state?: "not_on_search_list" }[]> {
  const sql = personalDb(env);
  const sourceNames = ctx.sourceNames.filter(name => !name.includes("/"));
  const docsTable = KNOWLEDGE_TABLES.documents(getKnowledgeSchema(env));
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(getKnowledgeSchema(env));

  const rows = await withReadDeadline("database", async () => sql`
    SELECT source, source_type, COUNT(DISTINCT filename)::int AS doc_count
    FROM ${sql.unsafe(docsTable)}
    WHERE user_id = ${ctx.userId}
      AND source = ANY(${sourceNames})
      AND filename NOT LIKE '%::%'
    GROUP BY source, source_type
    ORDER BY source_type, source
  `, 5_000);

  const personal = rows.map((r) => ({
    source: (r.source as string) || "",
    source_type: (r.source_type as string) || "",
    doc_count: r.doc_count as number,
  }));
  const team = await Promise.all(ctx.sources.filter(s => s.source.includes("/")).map(async s => ({
    source: s.source, source_type: s.sourceType,
    doc_count: (await teamMarkdownFiles(env, ctx, s.source)).length,
  })));
  // Connected but not on the person's search list (WP-589 F31): shown by name only, so the person
  // and their agent see why search is empty. No document, path or excerpt is read for them.
  const unlisted = ctx.userId ? await withReadDeadline("database", async () => sql`
    SELECT source, source_type FROM ${sql.unsafe(userSourcesTable)} AS user_source
    WHERE user_id = ${ctx.userId} AND active = true AND source_type IS DISTINCT FROM 'platform'
      AND NOT ${sql.unsafe(searchableCondition("user_source", searchListTable(env)))}
    ORDER BY source
  `, 5_000) : [];
  const waiting = unlisted.map(r => ({
    source: (r.source as string) || "", source_type: (r.source_type as string) || "",
    doc_count: 0, search_state: "not_on_search_list" as const,
  }));
  return [...personal, ...team, ...waiting];
}

/** Private-mode `list_documents`: personal corpus only. WP-7 Ф117 — before this, list_documents
 * had no private branch (unlike search/get_document/list_sources) and fell through to the
 * platform-only handler in ../index.ts, which queries the platform DB and can never return a
 * user's personal documents. Same NOT LIKE '::' exclusion as the platform implementation
 * (chunk-suffixed legacy rows are chunks of a document, not distinct documents). */
export async function personalListDocuments(
  env: PersonalEnv,
  ctx: UserContext,
  source?: string,
  sourceType?: string,
  limit: number = 100
): Promise<{ filename: string; source: string; source_type: string; github_url: string | null; size_bytes: number }[]> {
  const sql = personalDb(env);
  const sourceNames = ctx.sourceNames.filter(name => !name.includes("/"));
  const docsTable = KNOWLEDGE_TABLES.documents(getKnowledgeSchema(env));
  const src = source ?? null;
  const stype = sourceType ?? null;

  // WP-7 Ф122: GROUP BY + SUM(octet_length), not DISTINCT — a v2 document is stored as one
  // row per chunk_ordinal, all sharing the same filename (see personalGetDocument); a plain
  // per-row length would report only one chunk's size instead of the whole file's.
  const rows = await withReadDeadline("database", async () => sql`
    SELECT filename, source, source_type, SUM(octet_length(content))::bigint AS size_bytes
    FROM ${sql.unsafe(docsTable)}
    WHERE user_id = ${ctx.userId}
      AND source = ANY(${sourceNames})
      AND filename NOT LIKE '%::%'
      AND (${src}::text IS NULL OR source = ${src})
      AND (${stype}::text IS NULL OR source_type = ${stype})
    GROUP BY filename, source, source_type
    ORDER BY source, filename
    LIMIT ${limit}
  `, 5_000);

  const personal = rows.map((r) => {
    const docSource = (r.source as string) || "";
    const docFilename = r.filename as string;
    return {
      filename: docFilename,
      source: docSource,
      source_type: (r.source_type as string) || "",
      github_url: personalGithubUrl(ctx, docSource, docFilename),
      size_bytes: Number(r.size_bytes ?? 0),
    };
  });
  const teamSources = ctx.sources.filter(s => s.source.includes("/")
    && (!source || s.source === source) && (!sourceType || s.sourceType === sourceType));
  const team = (await Promise.all(teamSources.map(async teamSource =>
    (await teamMarkdownFiles(env, ctx, teamSource.source)).map(file => ({
      filename: file.path, source: teamSource.source, source_type: teamSource.sourceType,
      github_url: personalGithubUrl(ctx, teamSource.source, file.path), size_bytes: file.size,
    }))))).flat();
  return [...personal, ...team].sort((a, b) => a.source.localeCompare(b.source)
    || a.filename.localeCompare(b.filename)).slice(0, limit);
}

/** Private-mode `list_path`: personal corpus only. Same tree-building contract as the platform
 * implementation (../index.ts listPath) — see personalListDocuments for why a private branch
 * was missing (WP-7 Ф117). */
export async function personalListPath(
  env: PersonalEnv,
  ctx: UserContext,
  source?: string,
  pathPrefix?: string,
  depth: number = 1
): Promise<PathEntry[]> {
  const sql = personalDb(env);
  const sourceNames = ctx.sourceNames.filter(name => !name.includes("/"));
  const docsTable = KNOWLEDGE_TABLES.documents(getKnowledgeSchema(env));
  const src = source ?? null;
  const prefix = pathPrefix ?? "";
  // LIKE-спецсимволы экранируются — тот же приём, что в платформенном listPath
  // (../index.ts), иначе path_prefix вроде "01_intro" молча матчил бы лишние строки.
  const likePrefix = prefix.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const limit = 2000; // тот же лимит, что у платформенного listPath

  // WP-7 Ф122 (cold review of the original Ф117 diff, same session): a v2 document is one row
  // per chunk_ordinal sharing the same filename — the pre-Ф122 query returned every chunk as
  // its own row, so buildPathTree emitted one duplicate "file" entry per chunk instead of one
  // per document. string_agg in chunk_ordinal order reassembles the full content (same pattern
  // personalGetDocument already uses via v2Rows.map(...).join("")), fixing the duplicate-listing
  // bug and letting extractTitle/size see the whole document, not one chunk.
  const rows = await withReadDeadline("database", async () => sql`
    SELECT filename, source,
      string_agg(content, '' ORDER BY chunk_ordinal) AS full_content
    FROM ${sql.unsafe(docsTable)}
    WHERE user_id = ${ctx.userId}
      AND source = ANY(${sourceNames})
      AND filename NOT LIKE '%::%'
      AND (${src}::text IS NULL OR source = ${src})
      AND (${prefix}::text = '' OR filename LIKE ${likePrefix} ESCAPE '\')
    GROUP BY filename, source
    ORDER BY source, filename
    LIMIT ${limit}
  `, 5_000);

  const docs = rows.map((r) => {
    const content = (r.full_content as string) || "";
    return {
      source: (r.source as string) || "",
      path: r.filename as string,
      title: extractTitle(content),
      size_bytes: utf8ByteLength(content),
    };
  });

  const teamSources = ctx.sources.filter(s => s.source.includes("/") && (!source || s.source === source));
  const teamDocs = (await Promise.all(teamSources.map(async teamSource =>
    (await teamMarkdownFiles(env, ctx, teamSource.source))
      .filter(file => file.path.startsWith(prefix))
      .map(file => ({ source: teamSource.source, path: file.path, title: null, size_bytes: file.size }))))).flat();
  return buildPathTree([...docs, ...teamDocs].slice(0, limit), prefix, depth);
}

// --- connect_source (WP-410 срез-2b) ---
// Faithful port of personal-knowledge-mcp/src/index.ts:2704-~2793 (connectSource). The reindex
// trigger (Step 3 of the original) is wired by the caller (../index.ts), not here — startReindexJob
// lives in ./reindex.js, which itself imports from this module, so calling it from here would be
// a circular import. connectSource() only reports scope-provisioning outcome; ../index.ts calls
// startReindexJob() right after when scope_provisioning === "ok" and fills in reindex_triggered.
// provisionBridgeScopes (Step 2 of the original) is done in-process here — the reason connect_source
// is in Деплой-1 at all (WP-410 explicit requirement).
export interface ConnectSourceResult {
  source: string;
  /**
   * "rebound": the source name now points at a different physical GitHub repository than the
   * one its documents were indexed from (or at an unverified legacy binding that already had
   * documents). The old index is purged and a reindex job is created in the same transaction;
   * the caller (../index.ts) must start that job. Until it finishes the source is fail-closed.
   */
  status: "newly_connected" | "reactivated" | "newly_listed" | "already_connected" | "rebound" | "connected_without_index" | "error";
  scope_provisioning: "ok" | "failed" | "skipped";
  reindex_triggered: boolean;
  /** Set by the caller alongside reindex_triggered; poll with personal_reindex_status.
   * For status "rebound" it is pre-created here (same transaction as the purge). */
  reindex_job_id?: string;
  rebind_reason?: "fingerprint_mismatch" | "legacy_unverified_with_documents" | "stuck_index_recovery";
  index_generation?: number;
  message?: string;
  error?: string;
}

/** WP-560 Ф18: the gateway sets skipIndex on a free (no subscription) team connection. */
export interface ConnectSourceOptions {
  skipIndex?: boolean;
  /** WP-604: connect without an index, and only a source this person has never had a record of. */
  onlyIfAbsent?: boolean;
}

export interface ConnectSourceDependencies {
  getInstallationToken?: typeof getInstallationToken;
  fetch?: typeof globalThis.fetch;
}

async function provisionTeamSourceScope(env: PersonalEnv, userId: string, source: string, keepRevoked: boolean): Promise<ConnectSourceResult["scope_provisioning"]> {
  if (!env.INDICATORS_DATABASE_URL) return "skipped";
  try {
    // Team sources are already 'owner/repo' (connectSource routes here only when
    // source.includes("/")) — pass it through as the server-scope fullRepo too.
    await provisionBridgeScopes(neon(env.INDICATORS_DATABASE_URL), userId, source, source, { keepRevoked });
    return "ok";
  } catch {
    return "failed";
  }
}

async function connectTeamSource(env: PersonalEnv, userId: string, source: string, { skipIndex = false, onlyIfAbsent = false }: ConnectSourceOptions): Promise<ConnectSourceResult> {
  const name = teamRepositoryName(source);
  if (!name || !teamReposEnabled(env)) {
    return { source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: "Командный репозиторий недоступен." };
  }
  const binding = await discoverTeamBinding(env, userId, source);
  if (!binding) {
    return { source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: "Репозиторий отсутствует среди доступных вам установок GitHub App. Проверьте, что владелец включил его в приложение, а у вас есть к нему доступ в GitHub. Если вы ещё не входили через GitHub, выполните github_connect." };
  }
  // The first write stores a connection only for a person who may write: a refused write leaves no trace.
  const lease = await issueTeamToken(env, userId, binding, onlyIfAbsent ? "write" : "read");
  if (!lease) {
    return { source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: "GitHub не подтвердил ваше право читать этот репозиторий." };
  }
  const stillNamed = lease.repository.toLowerCase() === source.toLowerCase();
  const released = await lease.release();
  if (!stillNamed || !released) {
    return { source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: stillNamed ? "Не удалось завершить проверку токена GitHub. Повторите позже."
        : "Репозиторий переименован. Повторите github_connect и выберите его новое имя." };
  }

  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const userSources = KNOWLEDGE_TABLES.user_sources(schema);
  const documents = KNOWLEDGE_TABLES.documents(schema);
  const fileStatus = KNOWLEDGE_TABLES.file_index_status(schema);
  const jobs = KNOWLEDGE_TABLES.reindex_jobs(schema);
  const scopeProvisioning = await provisionTeamSourceScope(env, userId, source, onlyIfAbsent);
  // connect_team_source is the person's explicit act: every branch below puts the repository on
  // their search list in the transaction that connects it, or on its own when it is already
  // connected and nothing else changes (WP-589 F31).
  const listing: TeamListing = {
    statements: () => listSourceStatements(sql, searchListTable(env), userId, source, String(binding.repositoryId)),
    alone: async () => {
      await sql.transaction([sql`SELECT set_config('app.user_id', ${userId}, true)`,
        ...listSourceStatements(sql, searchListTable(env), userId, source, String(binding.repositoryId))]);
    },
  };
  const opening = await sql.transaction([
    sql`SELECT set_config('app.user_id', ${userId}, true)`,
    sql`SELECT github_repository_id, github_user_binding_id, active, index_state,
          EXISTS (SELECT 1 FROM knowledge.github_team_reindex_subscriptions s
                  WHERE s.user_id = ${userId} AND s.source = ${source} AND s.active = true) AS indexed
        FROM ${sql.unsafe(userSources)} WHERE user_id = ${userId} AND source = ${source}`,
  ]);
  const connected = opening[1] as Record<string, unknown>[];
  const existing = connected[0];
  if (onlyIfAbsent) return connectAbsentTeamSource(sql, userId, source, binding, existing, scopeProvisioning, userSources, listing);
  if (skipIndex) return connectTeamSourceWithoutIndex(sql, userId, source, binding, existing, scopeProvisioning, { userSources, documents, fileStatus, jobs }, listing);
  // A source connected for free has no index (indexed=false): a paid reconnect falls through
  // to the full path below and starts indexing instead of answering "already connected".
  if (existing && existing.active === true && existing.index_state === "ready" && existing.indexed === true
    && Number(existing.github_repository_id) === binding.repositoryId
    && Number(existing.github_user_binding_id) === binding.repositoryId) {
    await listing.alone();
    return { source, status: "already_connected", scope_provisioning: scopeProvisioning,
      reindex_triggered: false, message: scopeProvisioning === "failed"
        ? "Репозиторий подключён для чтения; право записи через IWE пока не настроено."
        : "Репозиторий уже подключён." };
  }
  if (existing && existing.active === true && existing.index_state === "reindexing"
    && Number(existing.github_repository_id) === binding.repositoryId) {
    const live = await sql`
      SELECT id FROM ${sql.unsafe(jobs)} WHERE user_id = ${userId} AND source = ${source}
        AND status IN ('pending', 'running') ORDER BY started_at DESC LIMIT 1
    `;
    if (live.length) {
      await listing.alone();
      return { source, status: "already_connected", scope_provisioning: scopeProvisioning,
      reindex_triggered: false, reindex_job_id: String(live[0].id),
      message: "Индекс репозитория уже строится." };
    }
  }
  let jobId: string;
  try {
    const results = await sql.transaction([
      sql`SELECT set_config('app.user_id', ${userId}, true)`,
      sql`
        INSERT INTO ${sql.unsafe(userSources)}
          (user_id, source, github_owner, github_repo, source_type, active,
           github_repository_id, github_user_binding_id, index_state)
        VALUES (${userId}, ${source}, ${binding.owner}, ${binding.repository},
                ${inferSourceType(binding.repository)}, true, ${binding.repositoryId},
                ${binding.repositoryId}, 'reindexing')
        ON CONFLICT (user_id, source) DO UPDATE SET
          github_owner = EXCLUDED.github_owner, github_repo = EXCLUDED.github_repo,
          github_repository_id = EXCLUDED.github_repository_id,
          github_user_binding_id = EXCLUDED.github_user_binding_id,
          active = true, index_state = 'reindexing',
          index_generation = ${sql.unsafe(userSources)}.index_generation + 1
        RETURNING index_generation
      `,
      sql`DELETE FROM ${sql.unsafe(documents)} WHERE user_id = ${userId} AND source = ${source}`,
      sql`DELETE FROM ${sql.unsafe(fileStatus)} WHERE user_id = ${userId} AND source = ${source}`,
      sql`UPDATE ${sql.unsafe(jobs)} SET status = 'cancelled'
          WHERE user_id = ${userId} AND source = ${source} AND status IN ('pending', 'running')`,
      sql`
        INSERT INTO knowledge.github_team_reindex_subscriptions
          (user_id, repository_id, installation_id, source, active)
        VALUES (${userId}, ${binding.repositoryId}, ${binding.installationId}, ${source}, true)
        ON CONFLICT (user_id, repository_id) DO UPDATE SET
          installation_id = EXCLUDED.installation_id, source = EXCLUDED.source, active = true
      `,
      ...listing.statements(),
      sql`
        INSERT INTO ${sql.unsafe(jobs)} (user_id, source, status, generation)
        SELECT ${userId}, ${source}, 'pending', index_generation
        FROM ${sql.unsafe(userSources)} WHERE user_id = ${userId} AND source = ${source}
        RETURNING id
      `,
    ]);
    jobId = String(results[results.length - 1][0]?.id ?? "");
    if (!jobId) throw new Error("No reindex job returned");
  } catch {
    return { source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: "Не удалось безопасно подготовить индекс. Подключение не завершено." };
  }

  return {
    source, status: "rebound", scope_provisioning: scopeProvisioning,
    reindex_triggered: false, reindex_job_id: jobId,
    message: scopeProvisioning === "failed"
      ? "Репозиторий подключён для чтения, но право записи через IWE не настроено. Повторите подключение после восстановления службы прав."
      : "Репозиторий подключён. Поиск станет доступен после завершения индексации.",
  };
}

/**
 * WP-560 Ф18: connect a team source for reading and writing without building a search index.
 * Search is a subscription feature, so a free connection creates no reindex job and no
 * push-webhook reindex subscription (both cost embeddings). Reads and writes of a team source
 * go live to GitHub and do not need the index; the source only has to be active and 'ready'
 * to appear in the caller's context. Leftover documents of an earlier binding are removed.
 */
/** Search list statements of one team connect: inside a branch's transaction, or alone. */
interface TeamListing {
  statements: () => ReturnType<typeof listSourceStatements>;
  alone: () => Promise<void>;
}

async function connectTeamSourceWithoutIndex(
  sql: ReturnType<typeof personalDb>,
  userId: string,
  source: string,
  binding: TeamBinding,
  existing: Record<string, unknown> | undefined,
  scopeProvisioning: ConnectSourceResult["scope_provisioning"],
  tables: { userSources: string; documents: string; fileStatus: string; jobs: string },
  listing: TeamListing,
): Promise<ConnectSourceResult> {
  const sameRepository = existing?.active === true && Number(existing.github_repository_id) === binding.repositoryId;
  if (sameRepository && existing?.index_state === "ready") {
    await listing.alone();
    return { source, status: "already_connected", scope_provisioning: scopeProvisioning, reindex_triggered: false,
      message: "Репозиторий уже подключён." };
  }
  if (sameRepository && existing?.index_state === "reindexing") {
    // Only a live job keeps the source hidden while it indexes; without one (a lapsed
    // subscriber's reindex died) the free path resets it to 'ready' below instead of
    // leaving it stuck — a non-subscriber cannot call personal_reindex.
    const live = await sql`
      SELECT id FROM ${sql.unsafe(tables.jobs)} WHERE user_id = ${userId} AND source = ${source}
        AND status IN ('pending', 'running') LIMIT 1
    `;
    if (live.length) {
      await listing.alone();
      return { source, status: "already_connected", scope_provisioning: scopeProvisioning, reindex_triggered: false,
        message: "Индекс репозитория уже строится." };
    }
  }
  try {
    await sql.transaction([
      sql`SELECT set_config('app.user_id', ${userId}, true)`,
      sql`
        INSERT INTO ${sql.unsafe(tables.userSources)}
          (user_id, source, github_owner, github_repo, source_type, active,
           github_repository_id, github_user_binding_id, index_state)
        VALUES (${userId}, ${source}, ${binding.owner}, ${binding.repository},
                ${inferSourceType(binding.repository)}, true, ${binding.repositoryId},
                ${binding.repositoryId}, 'ready')
        ON CONFLICT (user_id, source) DO UPDATE SET
          github_owner = EXCLUDED.github_owner, github_repo = EXCLUDED.github_repo,
          github_repository_id = EXCLUDED.github_repository_id,
          github_user_binding_id = EXCLUDED.github_user_binding_id,
          active = true, index_state = 'ready',
          index_generation = ${sql.unsafe(tables.userSources)}.index_generation + 1
      `,
      sql`DELETE FROM ${sql.unsafe(tables.documents)} WHERE user_id = ${userId} AND source = ${source}`,
      sql`DELETE FROM ${sql.unsafe(tables.fileStatus)} WHERE user_id = ${userId} AND source = ${source}`,
      sql`UPDATE ${sql.unsafe(tables.jobs)} SET status = 'cancelled'
          WHERE user_id = ${userId} AND source = ${source} AND status IN ('pending', 'running')`,
      sql`UPDATE knowledge.github_team_reindex_subscriptions SET active = false
          WHERE user_id = ${userId} AND source = ${source}`,
      ...listing.statements(),
    ]);
  } catch (err) {
    console.error(JSON.stringify({ phase: "connect_team_source_without_index_failed", user_id_prefix: userId.slice(0, 8),
      error: err instanceof Error ? err.name : "unknown" }));
    return { source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: "Не удалось подключить репозиторий. Повторите позже." };
  }
  return {
    source, status: "connected_without_index", scope_provisioning: scopeProvisioning, reindex_triggered: false,
    message: scopeProvisioning === "failed"
      ? "Репозиторий подключён для чтения; право записи через IWE пока не настроено. Поиск по смыслу по нему доступен с подпиской."
      : "Репозиторий подключён для чтения и записи. Поиск по смыслу по нему доступен с подпиской: после её оформления повторите подключение, и индекс построится.",
  };
}

/**
 * GitHub's immutable numeric repository id for owner/repo, as a decimal string. Never a JS
 * number on the comparison path: the column is BIGINT and the driver returns it as a string.
 * null = identity could not be verified (no App token, network error, non-2xx, no id) —
 * callers treat that as fail-closed. A refusal only the person can fix is thrown with its reason.
 */
async function fetchGitHubRepositoryId(
  env: PersonalEnv,
  userId: string,
  owner: string,
  repo: string,
  dependencies: ConnectSourceDependencies,
): Promise<string | null> {
  const getToken = dependencies.getInstallationToken ?? getInstallationToken;
  const githubFetch = dependencies.fetch ?? globalThis.fetch;
  let token: string | null;
  try {
    token = await getToken(env, userId, owner, repo);
  } catch (err) {
    if (err instanceof ReadFailure && isGitHubAccessRefusal(err.code)) throw err;
    console.error(JSON.stringify({ phase: "repository_identity_token_failed", user_id_prefix: userId.slice(0, 8), repo, error: err instanceof Error ? err.message : String(err) }));
    return null;
  }
  if (!token) return null;
  let response: Response;
  try {
    response = await githubFetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      redirect: "manual",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "aisystant-knowledge" },
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const body = (await response.json()) as { id?: unknown };
  if (typeof body.id === "number" && Number.isSafeInteger(body.id) && body.id > 0) return String(body.id);
  if (typeof body.id === "string" && /^[1-9]\d*$/.test(body.id)) return body.id;
  return null;
}

/**
 * First write to a repository nobody connected by hand (WP-604). Never touches an existing row, so
 * a parallel explicit connect keeps its index job and a source the person disconnected stays so.
 */
async function connectAbsentTeamSource(
  sql: ReturnType<typeof personalDb>,
  userId: string,
  source: string,
  binding: TeamBinding,
  existing: Record<string, unknown> | undefined,
  scopeProvisioning: ConnectSourceResult["scope_provisioning"],
  userSources: string,
  listing: TeamListing,
): Promise<ConnectSourceResult> {
  if (existing) {
    return { source, status: "error", scope_provisioning: scopeProvisioning, reindex_triggered: false,
      error: "У репозитория уже есть запись о подключении." };
  }
  await sql.transaction([
    sql`SELECT set_config('app.user_id', ${userId}, true)`,
    sql`
      INSERT INTO ${sql.unsafe(userSources)}
        (user_id, source, github_owner, github_repo, source_type, active,
         github_repository_id, github_user_binding_id, index_state)
      VALUES (${userId}, ${source}, ${binding.owner}, ${binding.repository},
              ${inferSourceType(binding.repository)}, true, ${binding.repositoryId},
              ${binding.repositoryId}, 'ready')
      ON CONFLICT (user_id, source) DO NOTHING
    `,
    ...listing.statements(),
  ]);
  return { source, status: "connected_without_index", scope_provisioning: scopeProvisioning, reindex_triggered: false };
}

/**
 * A team repository named explicitly as "owner/repo" needs no manual connect (WP-604).
 *
 * Reading stores nothing: the source is added to this request's context only, and the live read
 * then asks GitHub for the person's right as always. Writing needs a write scope, so the first
 * write stores a connection without a search index (indexing stays an explicit choice).
 * A source with any earlier record, under this or an older name, is left to that record: one the
 * person disconnected is not brought back. The search list row counts too, because it survives a
 * purge while the user_sources row does not. The returned source carries GitHub's own spelling.
 *
 * The person's own repository may already be connected under its short name. The full name then
 * means the same source: a write goes through that connection instead of storing a second one, and
 * a read goes live to GitHub under the full name. The GitHub App also stores active short-name rows
 * the person never connected (absent from the search list), and a forked platform template is stored
 * inactive from the start; those block neither reads nor writes. Any other inactive row counts as
 * disconnected. A template row the person did disconnect has its index marked 'failed'.
 */
export async function withNamedTeamSource(
  env: PersonalEnv, ctx: UserContext, source: unknown, access: "read" | "write",
): Promise<{ ctx: UserContext; source: string } | null> {
  if (typeof source !== "string" || !ctx.userId || !teamReposEnabled(env) || !teamRepositoryName(source)
    || ctx.sourceNames.includes(source)) return null;
  const userId = ctx.userId;
  const binding = await discoverTeamBinding(env, userId, source);
  if (!binding) return null;
  const name = `${binding.owner}/${binding.repository}`;
  if (ctx.sourceNames.includes(name)) return { ctx, source: name };
  const sources = [...ctx.sources, { source: name, githubOwner: binding.owner, githubRepo: binding.repository,
    pathPrefix: "", sourceType: inferSourceType(binding.repository) }];
  const live = { ctx: { ...ctx, sources, sourceNames: sources.map(item => item.source) }, source: name };
  const shortNamed = ctx.sources.find(item => !item.source.includes("/") && !item.pathPrefix
    && `${item.githubOwner}/${item.githubRepo}`.toLowerCase() === name.toLowerCase());
  if (shortNamed) return access === "write" ? { ctx, source: shortNamed.source } : live;
  const sql = personalDb(env);
  const [, recorded] = await sql.transaction([
    sql`SELECT set_config('app.user_id', ${userId}, true)`,
    sql`SELECT source, (active = false AND (source_type IS DISTINCT FROM 'platform' OR index_state = 'failed')) AS disconnected
        FROM ${sql.unsafe(KNOWLEDGE_TABLES.user_sources(getKnowledgeSchema(env)))}
        WHERE user_id = ${userId}
          AND (LOWER(source) = ${name.toLowerCase()} OR github_repository_id = ${binding.repositoryId}
            OR LOWER(github_owner || '/' || github_repo) = ${name.toLowerCase()})
        UNION ALL
        SELECT source, NULL::boolean AS disconnected FROM ${sql.unsafe(searchListTable(env))}
        WHERE user_id = ${userId}
          AND (LOWER(source) = ${name.toLowerCase()} OR github_repository_id = ${binding.repositoryId})`,
  ]) as { source: string; disconnected: boolean | null }[][];
  const connections = recorded.filter(row => row.disconnected !== null);
  const onSearchList = recorded.length > connections.length;
  const openShortNameOnly = connections.length > 0
    && connections.every(row => !row.disconnected && !row.source.includes("/"));
  if (openShortNameOnly && access === "read") return live;
  if (openShortNameOnly ? onSearchList : recorded.length > 0) return null;
  if (access === "write") {
    const connected = await connectSource(env, userId, name, {}, { onlyIfAbsent: true });
    if (connected.status === "error") return null;
    return { ctx: await resolveUserContext(env, userId, { includeInitialTeamWrite: true }), source: name };
  }
  return live;
}

/** Mirrors DEFAULT_WATCHDOG_STALE_MINUTES in ./reindex.ts: a job silent longer than this is
 * dead as far as the watchdog is concerned, so a reconnect may take over its source. */
const LIVE_REINDEX_JOB_WINDOW_MINUTES = 30;

/** Id of a reindex job that is still alive for (user, source): running with a recent
 * heartbeat, or pending and created recently (pending→running happens within one request). */
async function findLiveReindexJob(
  sql: PersonalSql, reindexJobsTable: string, userId: string, source: string, generation: number,
): Promise<string | null> {
  // kind='full' only (WP-545 Ф13): this check exists to detect "a full rebuild is already in
  // flight" (e.g. to avoid double-triggering connectSource's rebind rebuild); an incremental
  // webhook-push job running concurrently is unrelated and must not be mistaken for one.
  const rows = await sql`
    SELECT id FROM ${sql.unsafe(reindexJobsTable)}
    WHERE user_id = ${userId} AND source = ${source} AND kind = 'full'
      AND (generation IS NULL OR generation = ${generation})
      AND (
        (status = 'running' AND last_heartbeat_at > NOW() - (${LIVE_REINDEX_JOB_WINDOW_MINUTES} * INTERVAL '1 minute'))
        OR (status = 'pending' AND started_at > NOW() - (${LIVE_REINDEX_JOB_WINDOW_MINUTES} * INTERVAL '1 minute'))
      )
    ORDER BY started_at DESC LIMIT 1
  `;
  return rows.length > 0 ? String(rows[0].id) : null;
}

function bigintColumnAsString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export async function connectSource(
  env: PersonalEnv,
  userId: string,
  source: string,
  dependencies: ConnectSourceDependencies = {},
  options: ConnectSourceOptions = {},
): Promise<ConnectSourceResult> {
  // skipIndex applies to team sources only; a personal source ignores it (Kimi, peer session 2026-11-13-19).
  if (source.includes("/")) return connectTeamSource(env, userId, source, options);
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const githubInstallationsTable = KNOWLEDGE_TABLES.github_installations(schema);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const statusTable = KNOWLEDGE_TABLES.file_index_status(schema);
  const reindexJobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);

  const installRows = await sql`
    SELECT github_username, repos FROM ${sql.unsafe(githubInstallationsTable)}
    WHERE user_id = ${userId}
    LIMIT 1
  `;
  if (installRows.length === 0) {
    return {
      source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: "GitHub App не подключён. Сначала выполни github_connect и установи App.",
    };
  }
  // Rows written before github-integration-service's sql.json() fix (cf8c3cf) store repos
  // as a jsonb *string* scalar instead of an array (postgres.js quirk with
  // JSON.stringify(x)::jsonb) — a bare cast let a lookup miss crash on repos.join() instead
  // of erroring cleanly (ported bug — same as personal-knowledge-mcp/src/index.ts
  // connectSource, see comment above this function). Recover the legacy shape.
  const rawRepos = installRows[0].repos;
  let repos: string[];
  if (Array.isArray(rawRepos)) {
    repos = rawRepos as string[];
  } else if (typeof rawRepos === "string") {
    try {
      const parsed = JSON.parse(rawRepos);
      repos = Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      repos = [];
    }
  } else {
    repos = [];
  }
  const githubUsername = installRows[0].github_username as string;
  if (!repos.includes(source)) {
    const available = repos.length > 0 ? repos.join(", ") : "нет ни одного";
    return {
      source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: `Репо '${source}' не входит в твою GitHub App installation. Доступные: ${available}.`,
    };
  }

  // The name check above is only a UX pre-check. The binding that decides whether existing
  // documents may keep being served is GitHub's immutable repository id, read through the
  // installation token (WP-560 Ф3 — a source name re-pointed at another repository used to
  // keep serving the previous repository's documents).
  const repositoryId = await fetchGitHubRepositoryId(env, userId, githubUsername, source, dependencies)
    .catch(githubAccessRefusal);
  if (typeof repositoryId !== "string") {
    return {
      source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
      error: repositoryId?.error
        ?? `Не удалось подтвердить идентичность репозитория '${source}' через GitHub App — подключение отклонено.`,
    };
  }

  const readCurrentRow = async () => {
    const rows = await sql`
      SELECT id, index_generation, active, github_repository_id, index_state FROM ${sql.unsafe(userSourcesTable)}
      WHERE user_id = ${userId} AND source = ${source}
      LIMIT 1
    `;
    return rows[0];
  };
  let current = await readCurrentRow();
  // connect_source is the person's explicit act: every branch below puts the repository on the
  // search list in the same transaction as the activation (WP-589 F31, DP.ARCH.015 §3.4).
  const listing = () => listSourceStatements(sql, searchListTable(env), userId, source, repositoryId);

  let resultStatus: ConnectSourceResult["status"] | undefined;
  let rebindReason: ConnectSourceResult["rebind_reason"];
  let rebindJobId: string | undefined;
  let reconnectAfterDisconnect = false;
  let indexGeneration: number | undefined;

  if (!current) {
    // DO NOTHING, not DO UPDATE: two racing first connects must not let the loser overwrite
    // the winner's identity without the purge/generation path below. Losing the race just
    // means "there is a row now" — fall through to the existing-row reconciliation.
    const [inserted] = await sql.transaction([
      sql`
        INSERT INTO ${sql.unsafe(userSourcesTable)}
          (user_id, source, github_owner, github_repo, source_type, active, github_repository_id)
        VALUES (${userId}, ${source}, ${githubUsername}, ${source}, ${inferSourceType(source)}, true, ${repositoryId}::bigint)
        ON CONFLICT (user_id, source) DO NOTHING
        RETURNING user_id
      `,
      ...listing(),
    ]) as [Record<string, unknown>[], ...unknown[]];
    if (inserted.length > 0) {
      resultStatus = "newly_connected";
    } else {
      current = await readCurrentRow();
    }
  }

  if (resultStatus === undefined) {
    if (!current) {
      return {
        source, status: "error", scope_provisioning: "skipped", reindex_triggered: false,
        error: `Источник '${source}' не удалось ни создать, ни прочитать — повтори connect_source.`,
      };
    }
    const wasActive = current.active as boolean;
    reconnectAfterDisconnect = !wasActive;
    const storedRepositoryId = bigintColumnAsString(current.github_repository_id);
    const indexState = (current.index_state as string | undefined) ?? "ready";
    let liveJobId: string | undefined;

    if (storedRepositoryId === null) {
      // Legacy row without a verified binding: safe to bind only while it has no documents.
      // With documents present the binding is unproven, so treat it exactly like a mismatch.
      const docRows = await sql`
        SELECT COUNT(*)::int AS cnt FROM ${sql.unsafe(documentsTable)}
        WHERE user_id = ${userId} AND source = ${source}
      `;
      if (((docRows[0]?.cnt as number) ?? 0) > 0) rebindReason = "legacy_unverified_with_documents";
    } else if (storedRepositoryId !== repositoryId) {
      rebindReason = "fingerprint_mismatch";
    }
    if (!rebindReason && indexState !== "ready") {
      // Same repository, but the index is not ready. If a job is genuinely alive (recent
      // heartbeat / just created) this is a reconnect DURING a reindex — bumping the
      // generation would fence that job out and restart from zero on every retry. Only when
      // nothing is alive (job lost between the purge transaction and its start, worker crash,
      // watchdog-failed) is a reconnect the recovery path: new generation + fresh job, no
      // purge — the documents that exist belong to this very repository.
      const liveJob = await findLiveReindexJob(sql, reindexJobsTable, userId, source, Number(current.index_generation));
      if (liveJob) {
        liveJobId = liveJob;
      } else {
        rebindReason = "stuck_index_recovery";
      }
    }

    if (rebindReason) {
      // One transaction: lock/bind the identity, bump the generation, then purge (atomically in the
      // DB, never read-modify-write), and create the reindex job carrying that generation.
      // A crash between any two of these can't leave a purged source without a job, and the
      // consumer fences every document write on the generation (see reindex.ts).
      // Recovery keeps the documents only under a verified binding; a legacy row is cleaned up anyway.
      const purge = () => rebindReason === "stuck_index_recovery" && storedRepositoryId !== null ? [] : [
        sql`DELETE FROM ${sql.unsafe(documentsTable)} WHERE user_id = ${userId} AND source = ${source}`,
        sql`DELETE FROM ${sql.unsafe(statusTable)} WHERE user_id = ${userId} AND source = ${source}`,
      ];
      const results = await sql.transaction([
        sql`
          WITH rebound AS (
            UPDATE ${sql.unsafe(userSourcesTable)}
            SET github_repository_id = ${repositoryId}::bigint,
                github_owner = ${githubUsername}, github_repo = ${source},
                active = true, index_state = 'reindexing',
                index_generation = index_generation + 1
            WHERE user_id = ${userId} AND source = ${source}
              AND id = ${current.id} AND index_generation = ${current.index_generation}
            RETURNING index_generation
          )
          SELECT 1 / COUNT(*)::int AS source_fence FROM rebound
        `,
        ...purge(),
        ...listing(),
        sql`
          INSERT INTO ${sql.unsafe(reindexJobsTable)} (user_id, source, status, generation)
          SELECT ${userId}, ${source}, 'pending', index_generation
          FROM ${sql.unsafe(userSourcesTable)}
          WHERE user_id = ${userId} AND source = ${source}
          RETURNING id, generation
        `,
      ]);
      const jobRow = (results[results.length - 1] as Array<{ id: string; generation: unknown }>)[0];
      rebindJobId = jobRow?.id;
      indexGeneration = jobRow?.generation === undefined || jobRow?.generation === null ? undefined : Number(jobRow.generation);
      resultStatus = "rebound";
    } else {
      // Fingerprint matches (or first verified binding of an empty legacy row): plain
      // reconnect/reactivation, identity recorded where it was still NULL. A source that was
      // active but not on the search list (created by the GitHub app) has never been indexed:
      // "newly_listed" tells the caller to build its index now (WP-589 F31).
      const wasSearchable = await searchState(sql, userSourcesTable, userId, source) === "searchable";
      await sql.transaction([
        sql`
          UPDATE ${sql.unsafe(userSourcesTable)}
          SET active = true,
              github_repository_id = COALESCE(github_repository_id, ${repositoryId}::bigint)
          WHERE user_id = ${userId} AND source = ${source}
        `,
        ...listing(),
      ]);
      resultStatus = wasActive === false ? "reactivated"
        : !wasSearchable && !liveJobId ? "newly_listed" : "already_connected";
      if (liveJobId) rebindJobId = liveJobId;
    }
  }

  // WP-410: provision bridge write-scopes in-process — unconditional on every connect so a
  // revoked/lost scope row self-heals on re-connect (idempotent upsert).
  let scopeProvisioning: "ok" | "failed" | "skipped" = "skipped";
  if (env.INDICATORS_DATABASE_URL) {
    try {
      // WP-7 (2026-10-28): `source` is the short repo name for personal sources (the owner
      // lives separately in githubUsername) — pass the full 'owner/repo' explicitly so the
      // run_strategist/run_extractor server-scope grant matches what enforce_scope checks.
      await provisionBridgeScopes(
        neon(env.INDICATORS_DATABASE_URL), userId, source, `${githubUsername}/${source}`,
      );
      scopeProvisioning = "ok";
    } catch (err) {
      scopeProvisioning = "failed";
      console.error(JSON.stringify({
        phase: "bridge_scopes_provision_failed",
        severity: "error",
        user_id_prefix: userId.slice(0, 8),
        source,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  const reconnected = resultStatus === "rebound" && rebindReason === "stuck_index_recovery" && reconnectAfterDisconnect;
  if (resultStatus === "rebound") {
    (reconnected ? console.log : console.warn)(JSON.stringify({
      phase: reconnected ? "connect_source_reconnected" : "connect_source_rebound",
      user_id_prefix: userId.slice(0, 8),
      source,
      reason: rebindReason,
      job_id: rebindJobId,
      generation: indexGeneration,
    }));
  }

  return {
    source,
    status: resultStatus,
    scope_provisioning: scopeProvisioning,
    // Caller (../index.ts) overwrites reindex_triggered + message with the real outcome
    // (calls startReindexJob right after this returns; for "rebound" it starts the
    // pre-created job unconditionally, since the old index is already gone).
    reindex_triggered: false,
    reindex_job_id: rebindJobId,
    rebind_reason: rebindReason,
    index_generation: indexGeneration,
    message: scopeProvisioning === "failed"
      ? "репо подключён для чтения, но запись пока не разрешена — повтори connect_source"
      : rebindJobId && resultStatus !== "rebound"
        ? `индекс источника сейчас перестраивается (job ${rebindJobId}) — дождись завершения (personal_reindex_status), до этого источник недоступен для чтения.`
      : resultStatus === "rebound"
        ? (reconnected
          ? "источник был отключён — индекс строится заново, до завершения переиндексации источник недоступен для чтения."
          : rebindReason === "stuck_index_recovery"
          ? "индекс источника не был завершён ранее — запущена повторная переиндексация, до её завершения источник недоступен для чтения."
          : "имя источника указывает на другой GitHub-репозиторий — старый индекс удалён, до завершения переиндексации источник недоступен для чтения.")
        : "репо подключено, права на запись выданы.",
  };
}

// Mirror knowledge-mcp/migrations/008-unique-per-user.sql:resolveSourceType.
function inferSourceType(source: string): "pack" | "guides" | "ds" {
  if (source.startsWith("PACK-") || source === "SPF" || source === "FPF" || source === "ZP") return "pack";
  if (source.startsWith("docs-") || source.endsWith("-docs")) return "guides";
  return "ds";
}

// --- WP-410 Деплой-2 группа А: admin tools ported from personal-knowledge-mcp/src/index.ts ---

export interface DisconnectResult {
  source: string;
  status: "disconnected" | "already_disconnected";
  /** Always 0 now: no source keeps its index past a disconnect. Kept for existing clients. */
  documents_kept: number;
  /** Document rows (chunks with their vectors) this call deleted; a repeat call on an inactive source cleans what is left. */
  documents_deleted: number;
  error?: string;
}

/**
 * Disconnect a source and delete its index: documents with their vectors, file statuses and live jobs.
 *
 * The chunks of a personal repository are the person's data (DP.ARCH.015 §3.4 and §8, WP-589 F31), so
 * they go with the connection, as team sources already did. One transaction also marks the index
 * 'failed' and bumps its generation: a running job is fenced out of writing after the delete, and a
 * reconnect rebuilds the index instead of trusting an empty one. The row itself stays (purge_source
 * removes it), so a reconnect keeps the verified repository binding.
 */
export async function disconnectSource(
  env: PersonalEnv,
  userId: string,
  source: string
): Promise<DisconnectResult> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  if (source.includes("/") && teamReposEnabled(env)) {
    const statusTable = KNOWLEDGE_TABLES.file_index_status(schema);
    const jobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);
    const statements = await sql.transaction([
      sql`SELECT active FROM ${sql.unsafe(userSourcesTable)} WHERE user_id = ${userId} AND source = ${source} FOR UPDATE`,
      sql`SELECT COUNT(*)::int AS cnt FROM ${sql.unsafe(documentsTable)} WHERE user_id = ${userId} AND source = ${source}`,
      // Every row is fenced, with or without a GitHub binding: the index below is deleted either way, so
      // an unbound row would answer "disconnected" while remaining active and 'ready' in user_sources (WP-589 F31).
      sql`UPDATE ${sql.unsafe(userSourcesTable)} SET active = false, index_state = 'failed',
            index_generation = index_generation + 1
          WHERE user_id = ${userId} AND source = ${source}`,
      sql`DELETE FROM ${sql.unsafe(documentsTable)} WHERE user_id = ${userId} AND source = ${source}`,
      sql`DELETE FROM ${sql.unsafe(statusTable)} WHERE user_id = ${userId} AND source = ${source}`,
      sql`UPDATE ${sql.unsafe(jobsTable)} SET status = 'cancelled' WHERE user_id = ${userId}
            AND source = ${source} AND status IN ('pending', 'running')`,
      sql`UPDATE knowledge.github_team_reindex_subscriptions SET active = false
          WHERE user_id = ${userId} AND source = ${source}`,
    ]);
    const wasActive = statements[0][0]?.active === true;
    return { source, status: wasActive ? "disconnected" : "already_disconnected",
      documents_kept: 0, documents_deleted: (statements[1][0]?.cnt as number | undefined) ?? 0 };
  }

  const statusTable = KNOWLEDGE_TABLES.file_index_status(schema);
  const jobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);
  const [locked, , deleted, statusesDeleted, jobsCancelled] = await sql.transaction([
    sql`SELECT active FROM ${sql.unsafe(userSourcesTable)} WHERE user_id = ${userId} AND source = ${source} FOR UPDATE`,
    sql`UPDATE ${sql.unsafe(userSourcesTable)} SET active = false, index_state = 'failed',
          index_generation = index_generation + 1
        WHERE user_id = ${userId} AND source = ${source}`,
    sql`WITH gone AS (
          DELETE FROM ${sql.unsafe(documentsTable)} WHERE user_id = ${userId} AND source = ${source} RETURNING 1
        ) SELECT COUNT(*)::int AS cnt FROM gone`,
    sql`WITH gone AS (
          DELETE FROM ${sql.unsafe(statusTable)} WHERE user_id = ${userId} AND source = ${source} RETURNING 1
        ) SELECT COUNT(*)::int AS cnt FROM gone`,
    sql`WITH cancelled AS (
          UPDATE ${sql.unsafe(jobsTable)} SET status = 'cancelled' WHERE user_id = ${userId}
            AND source = ${source} AND status IN ('pending', 'running') RETURNING 1
        ) SELECT COUNT(*)::int AS cnt FROM cancelled`,
  ]) as [Array<{ active: boolean }>, unknown, Array<{ cnt: number }>, Array<{ cnt: number }>, Array<{ cnt: number }>];
  const documentsDeleted = deleted[0]?.cnt ?? 0;
  const cleanedAnything = documentsDeleted + (statusesDeleted[0]?.cnt ?? 0) + (jobsCancelled[0]?.cnt ?? 0) > 0;
  if (locked.length === 0) {
    // No source row. Leftovers under the name (chunks, file statuses or live jobs of a partial purge)
    // were just cleaned up: a success, answered like the team branch, not an error (WP-589 F31). Only
    // when there was nothing at all is it "not connected" (index.ts maps .error to not_found).
    // documents_kept is 0 in both cases: no index is kept after a disconnect.
    return cleanedAnything
      ? { source, status: "already_disconnected", documents_kept: 0, documents_deleted: documentsDeleted }
      : { source, status: "already_disconnected", documents_kept: 0, documents_deleted: 0,
        error: `Source '${source}' не подключён. Проверь list_sources.` };
  }
  return { source, status: locked[0].active === true ? "disconnected" : "already_disconnected",
    documents_kept: 0, documents_deleted: documentsDeleted };
}

/** Index tables purgeSource deletes from and then re-counts to prove the deletion (WP-554). */
export const PURGE_VERIFIED_TABLES = ["documents", "file_index_status", "reindex_jobs", "user_sources"] as const;
const TEAM_SUBSCRIPTIONS_TABLE = "github_team_reindex_subscriptions";

export interface PurgeResult {
  source: string;
  // "partial": the delete ran but the follow-up count still found rows (or could not run) — never
  // reported as purged.
  status: "purged" | "partial" | "not_found";
  documents_deleted: number;
  jobs_deleted: number;
  /** Tables re-counted after the delete; present whenever the delete ran. */
  verified_tables?: readonly string[];
  /** Rows still found per table after the delete; -1 = the count could not be taken. Only for "partial". */
  remaining?: Record<string, number>;
  error?: string;
}

/**
 * Every source name the user owns, active or not, plus names under which index rows are still
 * stored for the user without a source row (what a partial purge leaves behind). Source-scoped
 * admin operations on the user's own data (purge) must be authorized against this list: a source
 * the user disconnected, or one the GitHub App lost access to, is inactive but still holds their
 * data, and the active-only list from resolveUserContext made it impossible to delete
 * (WP-554, 2026-12-15). Every branch is bound to user_id.
 */
export async function listOwnedSourceNames(env: PersonalEnv, userId: string): Promise<string[]> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const rows = await sql`
    SELECT source FROM ${sql.unsafe(KNOWLEDGE_TABLES.user_sources(schema))} WHERE user_id = ${userId}
    UNION SELECT source FROM ${sql.unsafe(KNOWLEDGE_TABLES.documents(schema))} WHERE user_id = ${userId}
    UNION SELECT source FROM ${sql.unsafe(KNOWLEDGE_TABLES.file_index_status(schema))} WHERE user_id = ${userId}
    UNION SELECT source FROM ${sql.unsafe(KNOWLEDGE_TABLES.reindex_jobs(schema))} WHERE user_id = ${userId}
    ORDER BY source
  `;
  return rows.map(row => row.source as string);
}

/**
 * GDPR hard delete of the INDEX data of one source: documents (each row carries its embedding),
 * file_index_status, reindex_jobs and the user_sources row (plus the team subscription row for a
 * team source). Then re-counts those tables and reports "purged" only when nothing is left;
 * otherwise "partial" with the per-table remainder (DP.SC.210: "deleted" is claimed only after a
 * check). It does NOT touch other per-source records (notes inbox, intake destinations, agent
 * scopes): that is tracked in WP-554 (Ф9). Irreversible — the dispatcher requires confirm=true.
 * When the source row is already gone but index rows remain under its name (a partial purge),
 * they are deleted too, so a retry always converges. Port of personal-knowledge-mcp purgeSource.
 */
export async function purgeSource(
  env: PersonalEnv,
  userId: string,
  source: string
): Promise<PurgeResult> {
  const sql = personalDb(env);
  const schema = getKnowledgeSchema(env);
  const userSourcesTable = KNOWLEDGE_TABLES.user_sources(schema);
  const documentsTable = KNOWLEDGE_TABLES.documents(schema);
  const statusTable = KNOWLEDGE_TABLES.file_index_status(schema);
  const reindexJobsTable = KNOWLEDGE_TABLES.reindex_jobs(schema);

  const sourceRows = await sql`
    SELECT id, source FROM ${sql.unsafe(userSourcesTable)}
    WHERE user_id = ${userId} AND source = ${source}
    LIMIT 1
  `;
  const hasSourceRow = sourceRows.length > 0;
  if (!hasSourceRow) {
    // No source row: either the source never existed, or an earlier purge deleted the row and left
    // index rows behind (a late index write, a failed re-count). In the second case they must still
    // be deletable, otherwise the leftovers could never be removed through this tool.
    const orphans = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM ${sql.unsafe(documentsTable)} WHERE user_id = ${userId} AND source = ${source})
        + (SELECT COUNT(*)::int FROM ${sql.unsafe(statusTable)} WHERE user_id = ${userId} AND source = ${source})
        + (SELECT COUNT(*)::int FROM ${sql.unsafe(reindexJobsTable)} WHERE user_id = ${userId} AND source = ${source})
        AS n
    `;
    if (!(Number(orphans[0]?.n ?? 0) > 0)) {
      return { source, status: "not_found", documents_deleted: 0, jobs_deleted: 0,
        error: `Source '${source}' не найден. Проверь list_sources.` };
    }
  }

  // Same lock order as the indexer/rebind: source, documents, status, jobs.
  // Holding the source row until commit prevents an old queue job from repopulating a purge.
  const sourceFence = hasSourceRow
    ? [sql`
      SELECT 1 / (
        SELECT COUNT(*) FROM (
          SELECT id FROM ${sql.unsafe(userSourcesTable)}
          WHERE user_id = ${userId} AND source = ${source} AND id = ${sourceRows[0].id}
          FOR UPDATE
        ) AS current_source
      )::int AS source_fence
    `]
    : [];
  const teamCleanup = source.includes("/") && teamReposEnabled(env);
  const results = await sql.transaction([
    ...sourceFence,
    sql`
      WITH deleted AS (
        DELETE FROM ${sql.unsafe(documentsTable)}
        WHERE user_id = ${userId} AND source = ${source}
        RETURNING id
      )
      SELECT COUNT(*)::int AS cnt FROM deleted
    `,
    sql`DELETE FROM ${sql.unsafe(statusTable)} WHERE user_id = ${userId} AND source = ${source}`,
    sql`
      WITH deleted AS (
        DELETE FROM ${sql.unsafe(reindexJobsTable)}
        WHERE user_id = ${userId} AND source = ${source}
        RETURNING id
      )
      SELECT COUNT(*)::int AS cnt FROM deleted
    `,
    // A team source connected before the search list existed has no row there. Leave one, so that
    // naming the repository later does not bring back what the person removed (WP-604). An inactive
    // source is not searchable, and an explicit connect turns the row into 'listed'.
    ...(teamCleanup
      ? [sql`SELECT set_config('app.user_id', ${userId}, true)`,
        sql`INSERT INTO ${sql.unsafe(searchListTable(env))} (user_id, github_repository_id, source, state)
            SELECT user_id, github_repository_id, source, 'legacy_pending' FROM ${sql.unsafe(userSourcesTable)}
            WHERE user_id = ${userId} AND source = ${source}
            ON CONFLICT DO NOTHING`]
      : []),
    sql`DELETE FROM ${sql.unsafe(userSourcesTable)} WHERE user_id = ${userId} AND source = ${source}`,
    ...(teamCleanup
      ? [sql`DELETE FROM knowledge.github_team_reindex_subscriptions
               WHERE user_id = ${userId} AND source = ${source}`]
      : []),
  ]);
  // Results sit after the optional fence statement: [fence?, documents, status, jobs, ...].
  const docResult = results[sourceFence.length];
  const jobResult = results[sourceFence.length + 2];

  // Re-count after the commit. A count that throws or returns no row leaves every table "not proven
  // empty" (-1), so the answer is "partial", never a silent "purged".
  const verifiedTables: string[] = [...PURGE_VERIFIED_TABLES];
  let counts: Record<string, unknown> | undefined;
  let teamCount: unknown;
  try {
    counts = (await sql`
      SELECT
        (SELECT COUNT(*)::int FROM ${sql.unsafe(documentsTable)}
          WHERE user_id = ${userId} AND source = ${source}) AS documents,
        (SELECT COUNT(*)::int FROM ${sql.unsafe(statusTable)}
          WHERE user_id = ${userId} AND source = ${source}) AS file_index_status,
        (SELECT COUNT(*)::int FROM ${sql.unsafe(reindexJobsTable)}
          WHERE user_id = ${userId} AND source = ${source}) AS reindex_jobs,
        (SELECT COUNT(*)::int FROM ${sql.unsafe(userSourcesTable)}
          WHERE user_id = ${userId} AND source = ${source}) AS user_sources
    `)[0];
    if (teamCleanup) {
      teamCount = (await sql`
        SELECT COUNT(*)::int AS n FROM knowledge.github_team_reindex_subscriptions
        WHERE user_id = ${userId} AND source = ${source}
      `)[0]?.n;
    }
  } catch (err) {
    console.error(JSON.stringify({
      event: "purge_recount_failed", severity: "error", user_id_prefix: userId.slice(0, 8), source,
      error: err instanceof Error ? err.message : String(err),
    }));
  }
  if (teamCleanup) verifiedTables.push(TEAM_SUBSCRIPTIONS_TABLE);
  const remaining: Record<string, number> = {};
  for (const table of verifiedTables) {
    const raw = table === TEAM_SUBSCRIPTIONS_TABLE ? teamCount : counts?.[table];
    const count = Number(raw ?? NaN);
    if (!(count === 0)) remaining[table] = Number.isFinite(count) ? count : -1;
  }
  const result = {
    source,
    documents_deleted: (docResult?.[0]?.cnt as number) ?? 0,
    jobs_deleted: (jobResult?.[0]?.cnt as number) ?? 0,
    verified_tables: verifiedTables,
  };
  if (Object.keys(remaining).length === 0) return { ...result, status: "purged" };
  const unknown = Object.values(remaining).some(count => count < 0);
  return {
    ...result,
    status: "partial",
    remaining,
    error: unknown
      ? "Удаление выполнено, но проверить результат не удалось. Вызови list_sources, затем повтори purge_source: он дочистит остаток."
      : `Удалено не полностью: после удаления осталось ${JSON.stringify(remaining)}. Если источник не подключали заново, повтори purge_source: он дочистит остаток.`,
  };
}
