import { EMBEDDINGS_ENDPOINT, fetchEmbeddings, fetchReranking, type EmbeddingsRelayEnv } from "./embeddings-relay.js";
import { ReadFailure, isGitHubAccessRefusal, withReadDeadline, readJson, createReadTrace, type ReadTrace } from "./read-failure.js";
import { ClosedToPlatformError } from "./layers/platform-closed.js";
import { licenseFieldsOf, licenseFooter, type LicenseFields } from "./source-licenses.js";
import { SAFE_REQUEST_ID_RE, SAFE_CF_RAY_RE, safeHeaderValue, containsSensitiveFragment } from "./provider-ids.js";
import { normalizeSearchResultLimit, SEARCH_RESULT_LIMIT_MAX } from "./search-limits.js";
import {
  CONCEPT_NOT_FOUND,
  NAME_EN_BLANK_CHARS,
  NAME_EN_PUBLISHABLE_STATUS,
  type NameEnFields,
  attachNameEnFields,
  nameEnAsOf,
  nameEnFields,
  nameEnPublishableShare,
} from "./name-en-publishable.js";
import {
  CONCEPT_LIST_TOOL,
  SERVICE_ONLY_TOOL_NAMES,
  buildConceptListPage,
  parseAfterId,
  parseLimit,
  type ConceptListSqlRow,
} from "./concept-list.js";
import { NEXT_CHUNK_REGEX, PATTERN_ID_HEADING_REGEX, normalizePatternId, patternHeadingRegex, patternSectionRegex, patternTitle, patternPage, endsInsideFence, isPageBoundary, encodePatternCursor, decodePatternCursor, nearestPatternIds } from "./pattern-section.js";
import { buildPrivateDocumentResponse, buildPrivateSearchResponse, enforcePrivateReadBudget, privateReadError, privateReadIdError, validateDocumentPageRequest, type ContentField } from "./personal-response-bounds.js";
export { normalizeSearchResultLimit } from "./search-limits.js";
/**
 * Knowledge MCP Server v4.1 — L2 Platform — Hybrid Search + Parent Retrieval + LLM Reranking + Feedback Loop
 *
 * Unified MCP server for Pack, guides, and DS knowledge.
 * Embeddings: OpenRouter → openai/text-embedding-3-small, 1024d
 * Storage: Neon PostgreSQL with pgvector + pg_trgm + tsvector
 *
 * Search routing (DP.D.024):
 * - Entity codes (DP.AGENT.001) → keyword path (pg_trgm ILIKE, ~5ms)
 * - Natural language → vector path (cosine similarity, ~300ms)
 * - Keyword miss → fallback to vector
 * - Vector low confidence (score < 0.6) → fallback to keyword + merge
 */

import { neon, type NeonQueryFunction, type Pool } from "@neondatabase/serverless";
import { withUserContext, createRequestPool } from "./rls.js";
import { checkTarget as checkNoteTarget, handleNoteToolCall, isNoteToolCall } from "./notes-tool.js";
import { createPgNoteStore } from "./layers/notes-store.js";
import { createNoteFileAccessFactory } from "./layers/notes-github.js";
import { gatewayClientRoute, gatewayTypedVerbatim, handleIntakeToolCall, INTAKE_TOOL, INTAKE_TOOL_NAME, intakeWriteEnabled } from "./intake-tool.js";
import { verifyOwner } from "./layers/intake-destinations.js";
import {
  createPgDestinationStore, createSyncedNoteInboxSetter, loadDestinationSnapshot, withRevokeFallback,
} from "./layers/intake-destinations-store.js";
import { createPgIntakeJournal } from "./layers/intake-journal-store.js";
import { createPgAcceptanceStore } from "./layers/memory-note-accept-store.js";
import { isRequestId } from "./layers/intake-write.js";
import { parseMemoryNoteTestTargets } from "./layers/memory-note-intake.js";
import {
  resolveVectorScanConfig, retryScanConfig, applyVectorScanSettings, isStatementTimeout, VectorScanTimeoutError,
  type VectorScanConfig, type VectorScanEnv,
} from "./vector-scan.js";
import { beginObservation, enqueueObservation, recordObservationFeedback, expireObservations,
  type ObservationEnv, type ObservationRuntime } from "./retrieval-observations.js";
import {
  getKnowledgeSchema,
  getConceptGraphSchema,
  getHealthSchema,
  KNOWLEDGE_TABLES,
  CONCEPT_GRAPH_TABLES,
  HEALTH_TABLES,
} from "./utils/db.js";
import { reindexConceptsForFiles } from "./concept-indexer.js";
import { resolveMode, type McpMode } from "./mode.js";
import { isToolAllowedInMode, JwtScopeGuard, ScopeDeniedError, PRIVATE_TOOL_NAMES, DUAL_MODE_TOOL_NAMES } from "./layers/private.js";
import {
  defaultPlanSnapshotDependencies,
  personalPlanSnapshot,
  personalWeekResultProof,
  PLAN_SNAPSHOT_TOOL,
  PLAN_SNAPSHOT_TOOL_NAME,
  WEEK_RESULT_PROOF_TOOL,
  WEEK_RESULT_PROOF_TOOL_NAME,
} from "./layers/plan-snapshot.js";
import { provisionBridgeScopes } from "./scope.js";
import { verifyJwtLocally, secretsEqual, extractBearerToken } from "./auth.js";
import { fetchGitHubApi } from "./github-api.js";
import { planPrune, PRUNE_MAX_RATIO } from "./full-ingest-prune.js";
import {
  resolveUserContext,
  writeToGitHub,
  deleteFromGitHub,
  createPersonalPost,
  personalSearchDocuments,
  personalGetDocument,
  personalGetDocumentWithSha,
  personalGetDocumentHistory,
  appendToGitHub,
  strReplaceInGitHub,
  AmbiguousSourceError,
  personalListSources,
  personalListDocuments,
  personalListPath,
  personalMemorySearch,
  connectSource,
  withNamedTeamSource,
  disconnectSource,
  purgeSource,
  listOwnedSourceNames,
  personalDb,
  personalGetDocumentLive,
  personalListDirectoryLive,
  type UserContext,
} from "./layers/personal.js";
import {
  REGISTRY_PATH,
  WP_LIST_STATUS_FILTERS,
  DAY_PLAN_DIRECTORIES,
  prepareDayPlan,
  cardPhase,
  chooseDayPlan,
  chooseWeekDocument,
  WEEK_DOCUMENTS,
  WEEK_DOCUMENT_KINDS,
  type WeekDocumentKind,
  fitText,
  normalizePhase,
  normalizeWpNumber,
  parseRegistry,
  selectRegistryRows,
  summarizeCard,
  wpCardPaths,
  type WpListStatusFilter,
} from "./layers/work-products.js";
import { handleQueue, handleWatchdog, startReindexJob, startIncrementalReindexJob, getReindexJobStatus, type ReindexBatchMessage } from "./layers/reindex.js";
import { buildIngressEvent, PARSE_FAILED } from "./ingress-observation.js";

// --- Types ---

export interface Env extends ObservationEnv, VectorScanEnv, EmbeddingsRelayEnv {
  /** Cloudflare runtime version id/tag; exposed on /health for deploy provenance checks. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  /** Neon `knowledge` БД connection string (knowledge_chunk + concept_graph). Required. */
  KNOWLEDGE_DATABASE_URL: string;
  /** Neon `health` БД (DB #8) для observability writes (graph_usage_events). Required. */
  HEALTH_DATABASE_URL: string;
  OPENROUTER_API_KEY: string;
  ORY_URL?: string; // e.g. https://auth.system-school.ru/hydra — optional, JWT verification disabled if absent
  REINDEX_SECRET?: string; // Shared secret for /reindex endpoint (set via wrangler secret)
  // WP-7 Ф95: secret github-integration-service sends on every push for the personal
  // (private-mode / shared-worker) deploy; the public worker keeps REINDEX_SECRET.
  PERSONAL_REINDEX_SECRET?: string;
  // WP-268 Phase 3: Schema parameterization for database migrations
  KNOWLEDGE_DB_SCHEMA?: string; // Default: "knowledge"
  CONCEPT_GRAPH_DB_SCHEMA?: string; // Default: "concept_graph"
  HEALTH_DB_SCHEMA?: string; // Default: "health"
  // WP-410 Q1: operating mode. unset/"public" → public corpus only; "private" → Ory JWT + personal
  // corpus (slice 2). Unknown non-empty value → HTTP 500 fail-closed. See src/mode.ts, ADR-IWE-018.
  MCP_MODE?: string;
  // WP-410 срез-2b: private-mode data layer, carried over from personal-knowledge-mcp with the
  // same binding names it already runs under on the personal-knowledge-mcp worker (inherit-secrets
  // cut-over — see ADR-mcp-unification-q1, security-gate-b73-private-port.md §6).
  /** Personal Neon DB (user_sources, per-user content). Required when MCP_MODE=private. */
  DATABASE_URL?: string;
  /** Neon `indicators` DB (agent_scopes_mvp / agent_scope_violations) for the bridge scope guard. */
  INDICATORS_DATABASE_URL?: string;
  /** "off" (default) | "shadow" (compute+log, never block) | "enforce" (block on deny). */
  SCOPE_GUARD_MODE?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Disabled by default until the team-repository acceptance gate is complete. */
  GITHUB_TEAM_REPOS_ENABLED?: string;
  /** WP-589 D19: the "intake" tool is served only when this is "1" AND the account is in INTAKE_WRITE_ACCOUNTS. */
  INTAKE_WRITE_ENABLED?: string;
  /** WP-589 D19: comma-separated sign-in account ids allowed to use the "intake" tool while it is tested. */
  INTAKE_WRITE_ACCOUNTS?: string;
  /** WP-589 F29: comma-separated `account|source|owner/repo|branch`, the only memory_note test destinations. */
  INTAKE_MEMORY_NOTE_TEST?: string;
  GITHUB_INTEGRATION_URL?: string;
  GITHUB_BROKER_SHARED_SECRET?: string;
  /** WP-532 Ф9 follow-up (2026-10-01): optional token for api.github.com reads of the platform
   *  sources (tree listing, blobs). Read access to public repositories is enough. Without it the
   *  worker shares the anonymous 60/h quota of its egress address and the heartbeats starve. */
  GITHUB_TOKEN?: string;
  // WP-545 Ф5: service-to-service secret for /reindex-full and /provision-bridge-scopes,
  // carried over from personal-knowledge-mcp (inherit-secrets cut-over — already live on
  // the worker, these two routes just never read it in the unified tree until now).
  INTERNAL_SERVICE_SECRET?: string;
  // WP-7 Ф190: credentials of platform callers (gateway, n8n) that may call the learner tools
  // without a user token, as comma-separated "name:secret" pairs so each can be revoked alone.
  LEARNER_TOOLS_SERVICE_SECRETS?: string;
  // WP-560 F19: the gateway's own credential, the same variable name and value as on the gateway
  // worker. A request that presents it is a platform service named "gateway". Kept out of the list
  // above because that list is write-only in Cloudflare and cannot be appended to without its old value.
  LEARNER_TOOLS_GATEWAY_SECRET?: string;
  // "enforce": the learner tools refuse callers that present neither a verified JWT nor a
  // service credential. Anything else (unset, "off"): observe only.
  LEARNER_TOOLS_SERVICE_AUTH?: string;
  // WP-410 срез-2b Деплой-2 группа Б: reindex queue producer/consumer binding, same queue name
  // ("reindex") the personal-knowledge-mcp worker already runs under (inherit-secrets cut-over).
  REINDEX_QUEUE?: Queue<ReindexBatchMessage>;
  // WP-532 Ф9: separate queue for batched full-ingest of oversized platform documents
  // (e.g. FPF-Spec.md). Not REINDEX_QUEUE — that one is fenced on user_id/index_generation
  // for personal sources; this path has no user, only a source+document_path pair, and
  // its own single-writer guarantee lives in full_ingest_runs (migration 024), not a
  // per-user fence. Optional: code degrades to logging-and-skipping oversized files when
  // unbound, same pattern as REINDEX_QUEUE above — provisioning the actual Cloudflare
  // Queue and wiring [[queues]] in wrangler.toml is a deploy-time step, not done by this
  // change (see PR description).
  FULL_INGEST_QUEUE?: Queue<FullIngestBatchMessage>;
  /** WP-532 Ф9 kill switch: "true" stops NEW batched full-ingest runs (see fullIngestDisabled). */
  FULL_INGEST_DISABLED?: string;
  /** Watchdog stale-job threshold override, minutes. Default 30 (see reindex.ts). Деплой-2 группа В. */
  WATCHDOG_STALE_MINUTES?: string;
}

function activeDsn(env: Env): string {
  if (!env.KNOWLEDGE_DATABASE_URL) {
    throw new Error("KNOWLEDGE_DATABASE_URL is required (legacy DATABASE_URL fallback removed in WP-268 Phase 2 cleanup)");
  }
  return env.KNOWLEDGE_DATABASE_URL;
}

interface McpRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface McpResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** WP-596 Ф4: one of four buckets an isError:true tool result can carry, telling the caller
 * whether retrying, authenticating, fixing its arguments, or giving up is the right next move. */
type ToolErrorCode = "not_found" | "validation" | "auth" | "upstream";

/** Build an isError:true tool result with a structured error_code — the shape dozens of
 * hand-written `{ isError: true }` literals in this dispatcher collapsed into. `content` is
 * JSON.stringify'd when it is not already a string, matching how call sites built either
 * plain text or a JSON payload before this helper existed. */
function toolError(id: string | number, content: string | object, errorCode: ToolErrorCode): McpResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }],
      isError: true,
      error_code: errorCode,
    },
  };
}

// --- WP-560 Ф22: work product reads (wp_list, wp_card, day_plan); WP-262 Ф4: week_plan ---

const GITHUB_CONTENTS_LIST_LIMIT = 1000;

interface LiveFile { source: string; path: string; content: string }

/** Governance repositories usually carry "strategy" in their name; probe those before the rest. */
const GOVERNANCE_NAME_HINT = /strateg|governance/i;

/**
 * First of `paths` that exists in a connected source. With an explicit source only that source is
 * read; otherwise sources are probed in two rounds (likely governance names first). Two sources
 * with the file in the same round is ambiguous: the caller must name the source. Any read failure
 * stops the search, so an outage is never reported as "no such file" or answered from another repo.
 */
async function findLiveFile(env: Env, ctx: UserContext, paths: string[], source?: string): Promise<LiveFile | { ambiguous: string[] } | null> {
  const readFirstPath = async (candidate: string): Promise<LiveFile | null> => {
    for (const path of paths) {
      const file = await personalGetDocumentLive(env, ctx, path, candidate);
      if (file) return { source: candidate, path, content: file.content };
    }
    return null;
  };
  const rounds = source
    ? [[source]]
    : [ctx.sourceNames.filter(name => GOVERNANCE_NAME_HINT.test(name)), ctx.sourceNames.filter(name => !GOVERNANCE_NAME_HINT.test(name))];
  for (const round of rounds) {
    const settled = await Promise.allSettled(round.map(readFirstPath));
    const hits = settled.flatMap(outcome => outcome.status === "fulfilled" && outcome.value ? [outcome.value] : []);
    const failure = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    // A source that could not be read may hold the file too: a single hit next to a failure, or a
    // hit only in a later round, could be someone else's registry — report the outage instead.
    if (failure) throw failure.reason;
    if (hits.length > 1) return { ambiguous: hits.map(hit => hit.source) };
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/**
 * Files of the found card's layout (folder or flat) that exist under either spelling of the number:
 * WP-034 and WP-34 are one work product, and the path does not tell which of two cards is current.
 * Paths before the found one were already read as missing.
 */
async function cardSpellings(env: Env, ctx: UserContext, wp: number, found: LiveFile): Promise<string[]> {
  const depth = found.path.split("/").length;
  const paths = wpCardPaths(wp);
  const others = paths.slice(paths.indexOf(found.path) + 1).filter(path => path.split("/").length === depth);
  const existing = await Promise.all(others.map(path => personalGetDocumentLive(env, ctx, path, found.source)));
  return [found.path, ...others.filter((_, index) => existing[index] !== null)];
}

/**
 * The source whose docs/ holds the WP registry — the same marker select_governance_repository
 * checks. Listing docs/ is cheap; reading the 160 KB registry only to find the repository is not.
 */
async function findGovernanceSource(env: Env, ctx: UserContext): Promise<string | { ambiguous: string[] } | null> {
  const registryName = REGISTRY_PATH.split("/").pop();
  const rounds = [ctx.sourceNames.filter(name => GOVERNANCE_NAME_HINT.test(name)), ctx.sourceNames.filter(name => !GOVERNANCE_NAME_HINT.test(name))];
  for (const round of rounds) {
    const settled = await Promise.allSettled(round.map(async source =>
      (await personalListDirectoryLive(env, ctx, "docs", source))?.some(entry => entry.name === registryName) ? source : null));
    const failure = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failure) throw failure.reason;
    const hits = settled.flatMap(outcome => outcome.status === "fulfilled" && outcome.value ? [outcome.value] : []);
    if (hits.length > 1) return { ambiguous: hits };
    if (hits.length === 1) return hits[0];
  }
  return null;
}

async function handleWorkProductRead(
  env: Env, ctx: UserContext, id: string | number, toolName: "wp_list" | "wp_card" | "day_plan" | "week_plan", args: Record<string, unknown>,
): Promise<McpResponse> {
  const startedAt = Date.now();
  const source = typeof args.source === "string" && args.source.trim() ? args.source.trim() : undefined;
  if (source && !ctx.sourceNames.includes(source)) {
    return toolError(id, `Error: source must be one of: ${ctx.sourceNames.join(", ")}`, "validation");
  }
  const log = (outcome: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event: "wp_read", tool: toolName, outcome, explicit_source: source !== undefined, ms: Date.now() - startedAt, ...extra }));
  const reply = (payload: unknown): McpResponse =>
    ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  const unresolved = (found: { ambiguous: string[] } | null, what: string): McpResponse => {
    if (found) {
      log("ambiguous", { candidates: found.ambiguous.length });
      return toolError(id, { error: "source_ambiguous", message: `${what} есть в нескольких источниках — повтори с source.`, sources: found.ambiguous }, "validation");
    }
    log("not_found");
    return toolError(id, { error: "not_found", message: `${what} не найден в подключённых источниках.`, sources: ctx.sourceNames }, "not_found");
  };

  if (toolName === "day_plan") {
    if (args.date !== undefined && args.date !== null && typeof args.date !== "string") return toolError(id, "Error: date must be YYYY-MM-DD", "validation");
    const date = typeof args.date === "string" && args.date.trim() ? args.date.trim() : undefined;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return toolError(id, "Error: date must be YYYY-MM-DD", "validation");
    const governance = source ?? await findGovernanceSource(env, ctx);
    if (typeof governance !== "string") return unresolved(governance, "Репозиторий управления (docs/WP-REGISTRY.md)");
    const [current, archive] = await Promise.all([
      personalListDirectoryLive(env, ctx, DAY_PLAN_DIRECTORIES.current, governance),
      personalListDirectoryLive(env, ctx, DAY_PLAN_DIRECTORIES.archive, governance),
    ]);
    // The Contents API lists at most 1000 entries and drops the rest silently — the newest plans
    // sort last, so a full listing could hide today's plan behind an old one.
    if ((archive?.length ?? 0) >= GITHUB_CONTENTS_LIST_LIMIT || (current?.length ?? 0) >= GITHUB_CONTENTS_LIST_LIMIT) {
      log("listing_limit");
      return toolError(id, { error: "listing_too_large", message: "Папка планов дня содержит 1000 файлов или больше; список неполный. Читай план через personal_get_document(filename=\"current/DayPlan ГГГГ-ММ-ДД.md\")." }, "upstream");
    }
    const names = (entries: Array<{ name: string; type: string }> | null) => (entries ?? []).filter(entry => entry.type === "file").map(entry => entry.name);
    const choice = chooseDayPlan(names(current), names(archive), date);
    const today = new Date().toISOString().slice(0, 10);
    if (!choice) {
      log("not_found", { date: date ?? null });
      return toolError(id, { error: "not_found", message: date ? `Плана дня на ${date} нет.` : "Планов дня в репозитории нет.", today_utc: today }, "not_found");
    }
    const file = await personalGetDocumentLive(env, ctx, choice.path, governance);
    if (!file) {
      log("not_found", { date: choice.date });
      return toolError(id, { error: "not_found", message: `План ${choice.path} исчез между чтением списка и файла; повтори запрос.` }, "not_found");
    }
    const plan = prepareDayPlan(file.content);
    // Day boundary is the person's, not UTC: near midnight today_utc may still be yesterday for them.
    const envelope = { source: governance, file: choice.path, ...choice, today_utc: today, is_today_utc: choice.date === today, headings: plan.headings };
    const fitted = fitText(plan.text, envelope);
    log("ok", { date: choice.date, day_closed: choice.day_closed, truncated: fitted.truncated });
    return reply({ ...envelope, ...fitted,
      ...(fitted.truncated ? { next_action: `personal_get_document(source="${governance}", filename="${choice.path}", include_sha:true, section="<one of headings>") for the rest` } : {}) });
  }

  if (toolName === "week_plan") {
    const kind = (args.kind ?? "plan") as WeekDocumentKind;
    if (!WEEK_DOCUMENT_KINDS.includes(kind)) return toolError(id, `Error: kind must be one of: ${WEEK_DOCUMENT_KINDS.join(", ")}`, "validation");
    const governance = source ?? await findGovernanceSource(env, ctx);
    if (typeof governance !== "string") return unresolved(governance, "Репозиторий управления (docs/WP-REGISTRY.md)");
    const directories = WEEK_DOCUMENTS[kind];
    const [current, archive] = await Promise.all([
      personalListDirectoryLive(env, ctx, directories.current, governance),
      personalListDirectoryLive(env, ctx, directories.archive, governance),
    ]);
    const overflowing = [[directories.current, current], [directories.archive, archive]]
      .find(([, entries]) => ((entries as unknown[] | null)?.length ?? 0) >= GITHUB_CONTENTS_LIST_LIMIT);
    if (overflowing) {
      log("listing_limit", { kind });
      return toolError(id, { error: "listing_too_large", message: `Папка ${overflowing[0]} содержит 1000 файлов или больше; список неполный. Читай документ недели через personal_get_document.` }, "upstream");
    }
    const names = (entries: Array<{ name: string; type: string }> | null) => (entries ?? []).filter(entry => entry.type === "file").map(entry => entry.name);
    const choice = chooseWeekDocument(kind, names(current), names(archive));
    if (!choice) {
      log("not_found", { kind });
      return toolError(id, { error: "not_found", message: kind === "plan" ? "Планов недели в репозитории нет." : "Итогов недели в репозитории нет." }, "not_found");
    }
    const file = await personalGetDocumentLive(env, ctx, choice.path, governance);
    if (!file) {
      log("not_found", { kind, week: choice.week });
      return toolError(id, { error: "not_found", message: `Документ ${choice.path} исчез между чтением списка и файла; повтори запрос.` }, "not_found");
    }
    const document = prepareDayPlan(file.content);
    const envelope = { source: governance, kind, file: choice.path, week: choice.week, week_start: choice.week_start, archived: choice.archived, headings: document.headings };
    const fitted = fitText(document.text, envelope);
    log("ok", { kind, week: choice.week, archived: choice.archived, truncated: fitted.truncated });
    return reply({ ...envelope, ...fitted,
      ...(fitted.truncated ? { next_action: `personal_get_document(source="${governance}", filename="${choice.path}", include_sha:true, section="<one of headings>") for the rest` } : {}) });
  }

  if (toolName === "wp_list") {
    const status = (args.status ?? "active") as WpListStatusFilter;
    if (!WP_LIST_STATUS_FILTERS.includes(status)) {
      return toolError(id, `Error: status must be one of: ${WP_LIST_STATUS_FILTERS.join(", ")}`, "validation");
    }
    const found = await findLiveFile(env, ctx, [REGISTRY_PATH], source);
    if (!found || "ambiguous" in found) return unresolved(found, `Реестр РП (${REGISTRY_PATH})`);
    const registry = parseRegistry(found.content);
    if (!registry) {
      // "validation", here and for wp_card_conflict: the files need a person's edit; a retry or a new sign-in will not help.
      log("schema_unrecognized");
      return toolError(id, { error: "registry_schema_unrecognized", message: `Файл ${found.path} есть, но таблица РП в нём не распознана: нужны колонки «#», «Название» (Name, Title) и «Ст» (Статус, St, Status). Это не значит, что РП нет.`, source: found.source, file: found.path,
        next_action: `personal_get_document(source="${found.source}", filename="${found.path}", include_sha:true)` }, "validation");
    }
    const result = selectRegistryRows(registry, {
      status,
      priority: typeof args.priority === "string" ? args.priority : undefined,
      limit: typeof args.limit === "number" ? args.limit : undefined,
    });
    log("ok", { rows: result.returned, truncated: result.truncated });
    return reply({ source: found.source, file: found.path, ...result });
  }

  const wp = normalizeWpNumber(args.wp);
  if (wp === null) return toolError(id, "Error: wp must be a WP number like 560, WP-560 or РП-560", "validation");
  const phase = args.phase === undefined || args.phase === "" ? null : normalizePhase(args.phase);
  if (args.phase !== undefined && args.phase !== "" && phase === null) {
    return toolError(id, "Error: phase must look like Ф22, Phase 1 or 22", "validation");
  }
  const found = await findLiveFile(env, ctx, wpCardPaths(wp), source);
  if (!found || "ambiguous" in found) return unresolved(found, `Карточка РП-${wp}`);
  const cards = await cardSpellings(env, ctx, wp, found);
  if (cards.length > 1) {
    log("card_conflict", { wp });
    return toolError(id, { error: "wp_card_conflict", message: `У РП-${wp} две карточки: ${cards.join(" и ")}. Какая действует, решает человек; лишнюю нужно убрать.`, source: found.source, files: cards,
      next_action: cards.map(file => `personal_get_document(source="${found.source}", filename="${file}")`).join("; ") }, "validation");
  }
  if (phase) {
    const section = cardPhase(found.content, phase);
    if (!section) {
      log("phase_not_found", { wp, phase });
      return toolError(id, { error: "phase_not_found", message: `В карточке РП-${wp} нет раздела ${phase}; вызови wp_card без phase, чтобы увидеть открытые фазы.` }, "not_found");
    }
    log("ok", { wp, phase, truncated: section.truncated });
    return reply({ source: found.source, file: found.path, wp, ...section,
      ...(section.truncated ? { next_action: `personal_get_document(source="${found.source}", filename="${found.path}", section="${section.heading}", include_sha:true), then next_cursor until complete` } : {}) });
  }
  const overview = summarizeCard(found.content);
  log("ok", { wp, sections: overview.sections.length, phases_unknown: overview.phases_unknown });
  return reply({ source: found.source, file: found.path, wp, ...overview });
}

// --- Reindex types ---

interface ReindexFile {
  path: string;
  action: "added" | "modified" | "removed";
}

interface ReindexRequest {
  source: string;
  files: ReindexFile[];
  /** Required for the personal branch (WP-545 Ф13); unused by the platform branch. */
  user_id?: string;
}

// --- Config ---

const EMBEDDING_MODEL = "openai/text-embedding-3-small";
const EMBEDDING_TIMEOUT_MS = 8000;
const VECTOR_CONFIDENCE_THRESHOLD = 0.6;
const CHUNK_CHAR_LIMIT = 10_000;

// WP-268 Phase 3: Schema parameterization — table name references
// Initialized by initTables(env) — see below.
let knowledgeChunkTable: string;
let retrievalFeedbackTable: string;
let conceptsTable: string;
let conceptEdgesTable: string;
let misconceptionsTable: string;
let masteryTable: string;
let graphEventsTable: string;

// WP-560 Ф11 incident (2026-09-04): these were only ever assigned inside
// fetch(), so any code reachable from scheduled() (rebuildSkillsIndex ->
// reindexFiles(), and — pre-existing, same bug — runHeartbeat ->
// syncFullIngestSource -> reindexFiles()) read them as undefined and built a
// query against literal table "undefined". Confirmed live: the first real
// cron tick after Ф11 shipped failed on every one of 51 files with
// `relation "undefined" does not exist`. scheduled() never calls fetch(), so
// a cron-triggered isolate never ran this assignment at all. Factored out so
// both entry points call the same init before touching any of these tables.
function initTables(env: Env): void {
  const knowledgeSchema = getKnowledgeSchema(env);
  const conceptGraphSchema = getConceptGraphSchema(env);
  const healthSchema = getHealthSchema(env);
  knowledgeChunkTable = KNOWLEDGE_TABLES.knowledge_chunk(knowledgeSchema);
  retrievalFeedbackTable = KNOWLEDGE_TABLES.retrieval_feedback(knowledgeSchema);
  conceptsTable = CONCEPT_GRAPH_TABLES.concepts(conceptGraphSchema);
  conceptEdgesTable = CONCEPT_GRAPH_TABLES.concept_edges(conceptGraphSchema);
  misconceptionsTable = CONCEPT_GRAPH_TABLES.concept_misconceptions(conceptGraphSchema);
  masteryTable = CONCEPT_GRAPH_TABLES.learner_concept_mastery(conceptGraphSchema);
  graphEventsTable = HEALTH_TABLES.graph_usage_events(healthSchema);
}
const LARGE_FILE_THRESHOLD = CHUNK_CHAR_LIMIT;
// WP-532 (2026-09-02): was 100_000 (~100KB) — introduced in the same commit as
// chunkLargeFile()/LARGE_FILE_THRESHOLD below (7f8e5963c, "Matches ingest.ts
// chunkLargeFile() logic for consistency"). That rejected files above 100_000
// before they could ever reach the large-file chunking branch — ingest.ts
// (the bulk loader) has no such cap. Raised to a value comfortably above
// every source file seen in production today (largest known: ~801K) while
// keeping a bound on synchronous work in a single Worker request — see
// checkFileSizeAdmission().
const MAX_FILE_CHARS = 1_000_000;

/**
 * Platform-pool allow-list (WP-608, owner decision 2026-12-14). Replaces the
 * WP-604 Ф14 deny-list of 2026-10-19.
 *
 * Every row in knowledge_chunk with account_id IS NULL used to be returned by
 * every platform-pool read path (search, get_document, list_sources,
 * list_documents, list_path, the resolveDocument alias lookup, the concept
 * graph) unless its source was on a deny-list; account_id IS NULL only
 * distinguishes "platform pool" from "personal". A newly indexed source was
 * therefore readable by anyone, including guests of open.aisystant.com, the
 * moment it was indexed.
 *
 * Now only the sources below are readable from the platform pool, for every
 * caller alike (guest, subscriber, service): the owner decided that the other
 * indexed sources are not needed by anyone. Opening a source is a product
 * decision of the owner, made by adding it here. Personal sources
 * (account_id = the caller) are not affected.
 *
 * Still a code constant, not a real per-source ACL: WP-604 Ф6/Ф8' replace it
 * with per-source access records. Concept-graph rows with no source_repo stay
 * visible, as before.
 *
 * PACK-MIM removed on 2026-12-20 (WP-581, owner decision): Open and the method library serve
 * English texts from the aisystant organization only, and this pack gets no English edition.
 */
export const PLATFORM_ALLOWED_SOURCES = [
  "FPF",
  "PACK-ecosystem",
  "PACK-personal",
  "PACK-digital-platform",
  "docs-courses",
  "FMT-exocortex-template",
  "exocortex-template-docs",
] as const;

/**
 * True when `source` may be read from the platform pool (account_id IS NULL).
 * Closed by default: a source not on the list, an empty name or a missing one
 * is hidden, so a newly indexed source stays unreadable until it is added here.
 */
export function isPlatformAllowedSource(source: string | null | undefined): boolean {
  return source != null && (PLATFORM_ALLOWED_SOURCES as readonly string[]).includes(source);
}

// Plain mutable array for `= ANY($1::text[])` query params — the SQL client
// takes `unknown[]`, and every call site below needs this shape once.
const PLATFORM_ALLOWED_SOURCES_PARAM: string[] = [...PLATFORM_ALLOWED_SOURCES];

/**
 * Reads the optional `exclude_sources` argument of the search tool: names a caller does not want in
 * the answer. It can only narrow the allow-list, never widen it. A null counts as omitted, as for the
 * other optional arguments. Returns null when the value is malformed.
 */
export function parseExcludedSources(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) && value.every((name) => typeof name === "string") ? value : null;
}

/**
 * Add the license of a platform source to one answer entry (search hit, document,
 * source, pattern section). Entries of other sources are returned unchanged.
 */
export function withPlatformLicense<T extends { source: string }>(entry: T): T | (T & LicenseFields) {
  return isPlatformAllowedSource(entry.source) ? { ...entry, ...licenseFieldsOf(entry.source) } : entry;
}

/**
 * Pure size-admission check for reindexFiles(), split out so the policy is
 * unit-testable without the DB/GitHub/embedding side effects of the caller.
 * Returns a human-readable reason when the file is rejected, null when it's
 * within bounds.
 */
export function checkFileSizeAdmission(contentLength: number): string | null {
  if (contentLength > MAX_FILE_CHARS) {
    return `file exceeds max size (${MAX_FILE_CHARS} chars), skipped from indexing`;
  }
  return null;
}
const RERANK_MODEL = "openai/gpt-4o-mini";
const RERANK_CANDIDATES = 20; // Fetch top-N for reranking, return top-K
const RERANK_TIMEOUT_MS = 5000;
const RERANK_VECTOR_WEIGHT = 0.3;
const RERANK_LLM_WEIGHT = 0.7;

// GitHub URL mapping: source name → base URL + path prefix.
// Enables clickable source links in search results.
// Platform-owned repositories only (packs, templates, docs). A repository a person connects goes
// through src/layers/reindex.ts, where the secret screen of DP.ARCH.015 §3.4 runs (WP-589 F31);
// reindexFiles below has no such screen, so never add a person's repository to this list.
const SOURCE_GITHUB_BASE: Record<string, { base: string; pathPrefix: string }> = {
  "PACK-digital-platform": { base: "https://github.com/MimEcoSys/PACK-digital-platform/blob/main", pathPrefix: "pack/" },
  // English edition, generated from MimEcoSys/PACK-personal (WP-581, owner decision 2026-12-20).
  "PACK-personal": { base: "https://github.com/aisystant/PACK-personal/blob/main", pathPrefix: "pack/" },
  "PACK-MIM": { base: "https://github.com/MimEcoSys/PACK-MIM/blob/main", pathPrefix: "pack/" },
  "SPF": { base: "https://github.com/TserenTserenov/SPF/blob/main", pathPrefix: "" },
  "FPF": { base: "https://github.com/ailev/FPF/blob/main", pathPrefix: "" },
  "DS-ecosystem-development": { base: "https://github.com/aisystant/DS-ecosystem-development/blob/main", pathPrefix: "" },
  "aist-bot-docs": { base: "https://github.com/aisystant/aist_bot/blob/new-architecture", pathPrefix: "docs/" },
  "docs-courses": { base: "https://github.com/MimEcoSys/docs/blob/main", pathPrefix: "" },
  "exocortex-template-docs": { base: "https://github.com/iwesys/IWE/blob/main", pathPrefix: "docs/" },
  "DS-principles-curriculum": { base: "https://github.com/MimEcoSys/DS-principles-curriculum/blob/main", pathPrefix: "" },
  "FMT-exocortex-template": { base: "https://github.com/iwesys/IWE/blob/main", pathPrefix: "" },
  "FMT-s2r": { base: "https://github.com/TserenTserenov/FMT-s2r/blob/main", pathPrefix: "" },
  "DS-autonomous-agents": { base: "https://github.com/TserenTserenov/DS-autonomous-agents/blob/main", pathPrefix: "" },
  // English edition, generated from MimEcoSys/PACK-ecosystem (WP-581, owner decision 2026-12-20).
  "PACK-ecosystem": { base: "https://github.com/aisystant/PACK-ecosystem/blob/main", pathPrefix: "pack/" },
  // WP-532 (2026-09-02): PACK-rhetoric is public — safe to add via the unauthenticated
  // readFromGitHubPublic() fetch this map feeds. PACK-systems-art, PACK-agent-rules,
  // PACK-verification and PACK-autonomous-agents (WP-545, 2026-09-10: the latter two
  // heartbeated as 404 on every single run since at least 2026-09-05 — confirmed private
  // via `GET /repos/TserenTserenov/<name>` also returning 404 unauthenticated) are also
  // in scripts/sources.json (the bulk-ingest registry) but are PRIVATE repos; adding them
  // here would not work — readFromGitHubPublic() has no auth and would get 404s from
  // raw.githubusercontent.com. They need an installation-token path like
  // resolveUserContext/getInstallationToken in layers/personal.ts before they can join
  // this live-reindex registry. Left out intentionally, not an oversight.
  "PACK-rhetoric": { base: "https://github.com/TserenTserenov/PACK-rhetoric/blob/main", pathPrefix: "pack/" },
};

// Temporary exception (WP-581): the concept graph of these packs is still built from the Russian
// original while their texts and links come from the English edition. The graph carries the
// Russian/English name pairs the translation glossary is exported from, and the English edition
// has no Russian names. Remove an entry once the glossary takes those pairs from elsewhere.
const CONCEPT_GRAPH_GITHUB_BASE: Record<string, string> = {
  "PACK-ecosystem": "https://github.com/MimEcoSys/PACK-ecosystem/blob/main",
  "PACK-personal": "https://github.com/MimEcoSys/PACK-personal/blob/main",
};

/** Where the concept graph of a source is read from: the Russian original when the texts are English. */
export function conceptGraphBase(source: string): string | undefined {
  return CONCEPT_GRAPH_GITHUB_BASE[source] ?? SOURCE_GITHUB_BASE[source]?.base;
}

// L2 platform sources — always indexed with user_id=NULL, visible to all.
// Everything else in SOURCE_GITHUB_BASE is L4 (personal) and must have user_sources entry.
export const L2_PLATFORM_SOURCES: ReadonlySet<string> = new Set([
  "FPF", "SPF",
  "PACK-digital-platform", "PACK-MIM", "PACK-personal", "PACK-ecosystem", "PACK-rhetoric",
  "docs-courses", "aist-bot-docs", "exocortex-template-docs",
  "FMT-exocortex-template", "FMT-s2r",
]);

export function resolveGithubUrl(source: string, filename: string): string | null {
  const config = SOURCE_GITHUB_BASE[source];
  if (!config) return null;
  // Strip chunk section suffix (e.g., "FPF-Spec.md::B.1.3 - ..." → "FPF-Spec.md")
  const cleanFilename = filename.split("::")[0];
  return `${config.base}/${config.pathPrefix}${cleanFilename}`;
}

// --- Helpers ---

// WP-7 F183: from a provider error body only a machine code reaches the log
// (word chars, dots, hyphens). The free-text message is never logged, even
// truncated: a provider can fill it with reflected data (cold review, Codex).
// The body length is logged instead, to show the response shape.
// The same discipline applies to every value the provider controls:
// requestId/cfRay are kept only when they look like an identifier (else null),
// statusText comes from a local table keyed by the numeric status.
const SAFE_ERROR_CODE_RE = /^[\w.\-]{1,100}$/;
const STATUS_TEXT_BY_CODE: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  409: "Conflict",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

function extractEmbeddingErrorCode(errText: string): string | null {
  try {
    const parsed = JSON.parse(errText) as { error?: { code?: unknown } };
    const code = parsed.error?.code;
    // A numeric code goes through the same charset filter as a string one:
    // String(1e100) is "1e+100", and "+" is outside the allowed set.
    const asText = typeof code === "number" ? String(code) : code;
    return typeof asText === "string" && SAFE_ERROR_CODE_RE.test(asText) ? asText : null;
  } catch {
    return null;
  }
}

function classifyEmbeddingHttpStatus(status: number): EmbeddingFailureReason {
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500) return "http_5xx";
  return "http_other";
}

class EmbeddingHttpError extends Error {
  constructor(readonly status: number, readonly requestId: string | null, message: string) {
    super(message);
    this.name = "EmbeddingHttpError";
  }
}

async function fetchEmbeddingOnce(apiKey: string, text: string, attempt: number, relaySecret?: string): Promise<number[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EMBEDDING_TIMEOUT_MS);
  try {
    const response = await fetchEmbeddings({
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        input: [text],
        model: EMBEDDING_MODEL,
        dimensions: 1024,
      }),
      signal: controller.signal,
    }, relaySecret);

    if (!response.ok) {
      // Read the body defensively: the log and status/requestId must materialise
      // even when response.text() rejects.
      const errText = await response.text().catch(() => "");
      // WP-7 F183: before this log an embedding failure had no diagnostic field at
      // all, so a production 403 could not be traced. requestId comes only from
      // OpenRouter headers; cf-ray is a separate field (a Cloudflare ray is not a
      // request id in the OpenRouter dashboard). Neither the embedding input nor
      // the apiKey is logged, and the raw provider body reaches neither the log
      // nor the error text.
      const rawRequestId =
        safeHeaderValue(response.headers?.get?.("x-openrouter-request-id"), SAFE_REQUEST_ID_RE) ??
        safeHeaderValue(response.headers?.get?.("x-request-id"), SAFE_REQUEST_ID_RE);
      const rawCfRay = safeHeaderValue(response.headers?.get?.("cf-ray"), SAFE_CF_RAY_RE);
      const rawErrorCode = extractEmbeddingErrorCode(errText);
      const requestId = rawRequestId && !containsSensitiveFragment(rawRequestId, apiKey, text) ? rawRequestId : null;
      const cfRay = rawCfRay && !containsSensitiveFragment(rawCfRay, apiKey, text) ? rawCfRay : null;
      const errorCode = rawErrorCode && !containsSensitiveFragment(rawErrorCode, apiKey, text) ? rawErrorCode : null;
      console.error(JSON.stringify({
        event: "embedding_http_error",
        provider: "openrouter",
        model: EMBEDDING_MODEL,
        status: response.status,
        statusText: STATUS_TEXT_BY_CODE[response.status] ?? null,
        errorCategory: classifyEmbeddingHttpStatus(response.status),
        attempt,
        requestId,
        cfRay,
        url: EMBEDDINGS_ENDPOINT,
        errorCode,
        errorBodyLength: errText.length,
      }));
      throw new EmbeddingHttpError(response.status, requestId, `OpenRouter embeddings error: ${response.status}`);
    }

    const data = (await response.json()) as { data: { embedding: number[] }[] };
    return data.data[0].embedding;
  } finally {
    clearTimeout(timeout);
  }
}

type EmbeddingFailureReason = "timeout" | "http_4xx" | "http_5xx" | "http_other" | "request_error";

class EmbeddingUnavailableError extends Error {
  constructor(
    readonly reason: EmbeddingFailureReason,
    cause: unknown,
    readonly status: number | null = null,
    readonly requestId: string | null = null,
  ) {
    super(`Embedding service unavailable after retry (${reason})`, { cause });
    this.name = "EmbeddingUnavailableError";
  }
}

function classifyEmbeddingFailure(error: unknown): EmbeddingFailureReason {
  if (error instanceof DOMException && error.name === "AbortError") return "timeout";

  if (error instanceof EmbeddingHttpError) {
    return classifyEmbeddingHttpStatus(error.status);
  }

  const message = error instanceof Error ? error.message : "";
  const statusMatch = message.match(/^OpenRouter embeddings error: (\d{3})\b/);
  if (statusMatch) {
    if (statusMatch[1].startsWith("4")) return "http_4xx";
    if (statusMatch[1].startsWith("5")) return "http_5xx";
    return "http_other";
  }

  return "request_error";
}

// One retry: OpenRouter embeddings occasionally hangs past EMBEDDING_TIMEOUT_MS (issue #231).
export async function getEmbedding(apiKey: string, text: string, relaySecret?: string): Promise<number[]> {
  try {
    return await fetchEmbeddingOnce(apiKey, text, 1, relaySecret);
  } catch {
    try {
      return await fetchEmbeddingOnce(apiKey, text, 2, relaySecret);
    } catch (error) {
      const status = error instanceof EmbeddingHttpError ? error.status : null;
      const requestId = error instanceof EmbeddingHttpError ? error.requestId : null;
      throw new EmbeddingUnavailableError(classifyEmbeddingFailure(error), error, status, requestId);
    }
  }
}

function db(env: Env) {
  return neon(activeDsn(env));
}

// WP-545 Ф5: shared auth for /reindex-full and /provision-bridge-scopes — either
// service secret (INTERNAL_SERVICE_SECRET or PERSONAL_REINDEX_SECRET, explicit
// user_id required in the body) or an Ory JWT (user-initiated, user_id from the
// token itself). Returns "bad_request" when a service secret matched but the
// caller omitted user_id — distinct from null (no valid credential at all) so
// the route can answer 400 instead of 401.
async function resolveServiceOrUserAuth(
  env: Env,
  token: string,
  bodyUserId: string | undefined,
): Promise<string | null | "bad_request"> {
  const isServiceSecret = [env.INTERNAL_SERVICE_SECRET, env.PERSONAL_REINDEX_SECRET]
    .filter((s): s is string => !!s)
    .some((s) => secretsEqual(token, s));
  if (isServiceSecret) {
    return bodyUserId && typeof bodyUserId === "string" ? bodyUserId : "bad_request";
  }
  if (env.ORY_URL) {
    return await verifyJwtLocally(env.ORY_URL, token);
  }
  return null;
}

// WP-545 Ф5: request.json() throws on malformed/absent bodies — surface that as a
// controlled 400 instead of an unhandled exception, for the two routes below.
async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

/**
 * Connection для health-домена (DB #8): graph_usage_events, internal_metrics.
 */
function healthDb(env: Env) {
  if (!env.HEALTH_DATABASE_URL) {
    throw new Error("HEALTH_DATABASE_URL is required (legacy fallback to platform.health removed in WP-268 Phase 2 cleanup)");
  }
  return neon(env.HEALTH_DATABASE_URL);
}

// --- Query type detection (DP.D.024) ---

type QueryType = "keyword" | "vector";

export function detectQueryType(query: string): QueryType {
  // Entity codes: DP.AGENT.001, MIM.M.003, SOTA.002, SPF.SPEC.001, etc.
  if (/[A-Z]{2,}\.\w+\.\d+/.test(query)) return "keyword";
  // Short queries with dots — likely structured identifiers
  if (query.length < 30 && /\.[A-Z]/.test(query)) return "keyword";
  // Default: semantic vector search
  return "vector";
}

// --- Tool implementations ---

export type SearchResult = {
  id: number;
  filename: string;
  content: string;
  source: string;
  source_type: string;
  score: number;
  github_url: string | null;
  parent_content?: string;
  parent_filename?: string;
  /** Internal full-index version; omitted from the client excerpt. */
  indexed_content_hash?: string;
};

const SEARCH_RESPONSE_EXCERPT_CHARACTERS = 2_000;
const SEARCH_RESPONSE_TRUNCATION_MARKER = "\n\n...[truncated; use get_document for the full document]";
export const SEARCH_TOOL_RESPONSE_BUDGET_BYTES = 32_000;

function searchResponseExcerpt(
  value: string | undefined,
  characterCap: number = SEARCH_RESPONSE_EXCERPT_CHARACTERS,
): string | undefined {
  if (value === undefined) return value;
  const boundedCap = Math.min(Math.max(Math.trunc(characterCap), 0), SEARCH_RESPONSE_EXCERPT_CHARACTERS);
  if (value.length <= boundedCap) return value;
  let end = boundedCap;
  if (
    end > 0
    && value.charCodeAt(end - 1) >= 0xd800
    && value.charCodeAt(end - 1) <= 0xdbff
    && value.charCodeAt(end) >= 0xdc00
    && value.charCodeAt(end) <= 0xdfff
  ) {
    end -= 1;
  }
  return value.slice(0, end) + SEARCH_RESPONSE_TRUNCATION_MARKER;
}

/** Keep search useful for discovery without serializing repeated multi-megabyte parents. */
export function compactSearchResultsForResponse(
  results: SearchResult[],
  characterCap: number = SEARCH_RESPONSE_EXCERPT_CHARACTERS,
): SearchResult[] {
  return results.map(({ indexed_content_hash: _indexedHash, ...result }) => ({
    ...result,
    content: searchResponseExcerpt(result.content, characterCap) ?? "",
    ...(result.parent_content === undefined
      ? {}
      : { parent_content: searchResponseExcerpt(result.parent_content, characterCap) }),
  }));
}

/** Fit the complete JSON-RPC response, not only individual fields, by UTF-8 bytes. */
/** Keyword hits below this score hold only some of the query words (migration 040). */
const FULL_KEYWORD_MATCH_SCORE = 0.8;

/** `degradation` says why the semantic half of the search did not run. */
export type PlatformSearchResults = SearchResult[] & { degradation?: ReadFailure["code"] };

const SEARCH_DEGRADED_WARNING =
  "Semantic search did not run; only keyword results are returned. The list may miss relevant material: say so, and retry once with two or three key words if it does not answer the question.";

export function buildSearchToolResponse(
  id: string | number,
  results: PlatformSearchResults,
  budgetBytes: number = SEARCH_TOOL_RESPONSE_BUDGET_BYTES,
  observationId?: string,
): McpResponse {
  // A separate block keeps content[0] a plain JSON array for clients that parse only that block;
  // the gateway reads any extra block as "search degraded".
  const notice = results.degradation
    ? [{ type: "text" as const, text: JSON.stringify({ type: "search_degraded", reason: results.degradation, warning: SEARCH_DEGRADED_WARNING }) }]
    : [];
  const boundedResults = results.slice(0, SEARCH_RESULT_LIMIT_MAX);
  const responseBytes = (response: McpResponse): number => (
    new TextEncoder().encode(JSON.stringify(response)).length
  );
  const render = (resultCount: number, characterCap: number): McpResponse => ({
    jsonrpc: "2.0",
    id,
    result: {
      ...(observationId ? { _meta: { "retrieval/observation_id": observationId, "retrieval/persistence": "scheduled" } } : {}),
      content: [{
        type: "text",
        text: JSON.stringify(
          compactSearchResultsForResponse(boundedResults.slice(0, resultCount), characterCap)
            .map(withPlatformLicense)
            .map(hit => observationId ? { ...hit, observation_id: observationId } : hit),
          null,
          2,
        ),
      }, ...notice],
    },
  });

  for (let resultCount = boundedResults.length; resultCount >= 0; resultCount -= 1) {
    let low = 0;
    let high = SEARCH_RESPONSE_EXCERPT_CHARACTERS;
    let best: McpResponse | null = null;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = render(resultCount, middle);
      if (responseBytes(candidate) <= budgetBytes) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best) return best;
  }

  return render(0, 0);
}

export type ResolvedDocument = {
  filename: string;
  source: string;
  source_type: string;
  title: string;
  score: number;
  github_url: string | null;
};

export type DocumentResolutionStatus = "resolved" | "ambiguous" | "not_found";

const DOCUMENT_RESOLUTION_MIN_SCORE = 0.65;
const DOCUMENT_RESOLUTION_MIN_MARGIN = 0.05;
const DOCUMENT_LOOKUP_QUERY_MAX_CHARACTERS = 1_000;
const DOCUMENT_LOOKUP_TITLE_MAX_CHARACTERS = 500;

type DocumentReferenceAlias = {
  source: string;
  filename: string;
  canonicalTitle: string;
  titles: readonly string[];
};

/**
 * Observed compatibility aliases are curated, never inferred from mutable
 * frontmatter order. This pair comes from the 2026-08-27 support case; the
 * current path/H1 were verified in the docs repository, while the R-code
 * itself is absent from repository metadata.
 *
 * WP-401 Ф7 (2026-09-05): docs-courses upstream moved aisystant/docs →
 * MimEcoSys/docs (org relocation). The lesson was renumbered/moved under
 * the new tree, so both filename and canonicalTitle (the file's real H1,
 * checked by the safety guard below) had to move with it — the old path no
 * longer resolves under the new source.
 */
const DOCUMENT_REFERENCE_ALIASES: Readonly<Record<string, DocumentReferenceAlias>> = {
  "R1.1:7": {
    source: "docs-courses",
    filename: "professional/firefighting/02-identifying-describing-and-grounding-systems-effectively/09-systems-epistemes-and-descriptions.md",
    canonicalTitle: "R1.1:7 - О системах, эпистемах и описаниях",
    titles: ["О системах, эпистемах и описаниях"],
  },
};

function normalizeDocumentLookupText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDocumentReference(query: string): { code: string; title: string } | null {
  const normalized = normalizeDocumentLookupText(query);
  const match = normalized.match(/^(\p{L}\d+(?:\.\d+)*(?::\d+)?)\s*[—–-]\s*(.+)$/u);
  if (!match) return null;
  return { code: match[1].toUpperCase(), title: normalizeDocumentLookupText(match[2]) };
}

function looksLikeCourseReference(query: string): boolean {
  const normalized = normalizeDocumentLookupText(query);
  // Any R/Р + numeric prefix is code-bearing. Only the strict parser plus an
  // explicit curated alias may resolve it; malformed variants must never fall
  // through to fuzzy title matching, regardless of their punctuation.
  return /^[RrРр]+\s*\d/u.test(normalized);
}

function knownDocumentReferenceAlias(query: string): DocumentReferenceAlias | null {
  const reference = parseDocumentReference(query);
  if (!reference) return null;
  const alias = DOCUMENT_REFERENCE_ALIASES[reference.code];
  if (!alias) return null;
  const normalizedTitle = reference.title.toLowerCase();
  return alias.titles.some(title => normalizeDocumentLookupText(title).toLowerCase() === normalizedTitle)
    ? alias
    : null;
}

/**
 * Course references such as `R1.1:7 — Title` are presentation-layer aliases,
 * not indexed document identifiers. Keep the human title for deterministic
 * title matching. A bare reference is intentionally not guessed: the indexed
 * document has no canonical R-code field, so title-less resolution must fail
 * closed instead of selecting an unrelated assignment with a similar number.
 */
export function normalizeDocumentLookupQuery(query: string): string {
  const trimmed = normalizeDocumentLookupText(query);
  if (/^\p{L}?\d+(?:\.\d+)*(?::\d+)?$/u.test(trimmed)) return "";
  const withoutCourseReference = trimmed.replace(
    /^\p{L}?\d+(?:\.\d+)*(?::\d+)?\s*[—–-]\s*/u,
    "",
  ).trim();
  return withoutCourseReference;
}

export function classifyDocumentResolution(matches: ResolvedDocument[]): DocumentResolutionStatus {
  const first = matches[0];
  if (!first || first.score < DOCUMENT_RESOLUTION_MIN_SCORE) return "not_found";

  const second = matches[1];
  if (
    second
    && first.score - second.score < DOCUMENT_RESOLUTION_MIN_MARGIN
    && (first.filename !== second.filename || first.source !== second.source)
  ) {
    return "ambiguous";
  }
  return "resolved";
}

/**
 * Resolve a human title or filename to canonical, whole-document paths.
 *
 * This deliberately avoids embeddings, reranking and parent-content loading:
 * callers need one small routing record before `get_document`, not several
 * hundred kilobytes of candidate documents. Chunk rows (`filename::section`)
 * are excluded so a caller can never mistake a section for the whole file.
 */
export async function resolveDocument(
  env: Env,
  query: string,
  source?: string,
  limit: number = 3,
  userId?: string,
): Promise<ResolvedDocument[]> {
  const explicitReference = parseDocumentReference(query);
  const referenceAlias = knownDocumentReferenceAlias(query);
  if ((explicitReference || looksLikeCourseReference(query)) && !referenceAlias) return [];

  const normalizedQuery = normalizeDocumentLookupQuery(query);
  if (!normalizedQuery || normalizedQuery.length > DOCUMENT_LOOKUP_QUERY_MAX_CHARACTERS) return [];

  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 2), 5)
    : 3;
  const src = source?.trim() || null;
  if (referenceAlias && src && src !== referenceAlias.source) return [];
  const pool = createRequestPool(activeDsn(env));

  try {
    if (referenceAlias) {
      const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
        SELECT source_uri AS filename,
               source,
               source_kind AS source_type,
               COALESCE(
                 substring(left(content, 16000) from E'(?m)^#[[:space:]]+([^\\r\\n]+)'),
                 substring(left(content, 16000) from E'(?im)^title:[[:space:]]*["'']?([^"''\\r\\n]+)'),
                 source_uri
               ) AS title,
               1.0 AS score
        FROM ${sql.unsafe(knowledgeChunkTable)}
        WHERE account_id IS NULL
          AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
          AND parent_chunk_id IS NULL
          AND source_uri NOT LIKE '%::%'
          AND source = ${referenceAlias.source}
          AND source_uri = ${referenceAlias.filename}
        LIMIT 1
      `, pool);

      return rows.flatMap((r) => {
        const filename = r.filename as string;
        const resultSource = (r.source as string) || "";
        const title = ((r.title as string) || filename).slice(0, DOCUMENT_LOOKUP_TITLE_MAX_CHARACTERS);
        if (
          normalizeDocumentLookupText(title).toLowerCase()
          !== normalizeDocumentLookupText(referenceAlias.canonicalTitle).toLowerCase()
        ) {
          return [];
        }
        return [{
          filename,
          source: resultSource,
          source_type: (r.source_type as string) || "",
          title,
          score: 1,
          github_url: resolveGithubUrl(resultSource, filename),
        }];
      });
    }

    const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
      WITH candidates AS (
        SELECT source_uri AS filename,
               source,
               source_kind AS source_type,
               COALESCE(
                 substring(left(content, 16000) from E'(?m)^#[[:space:]]+([^\\r\\n]+)'),
                 substring(left(content, 16000) from E'(?im)^title:[[:space:]]*["'']?([^"''\\r\\n]+)'),
                 source_uri
               ) AS title
        FROM ${sql.unsafe(knowledgeChunkTable)}
        WHERE account_id IS NULL
          AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
          AND parent_chunk_id IS NULL
          AND source_uri NOT LIKE '%::%'
          AND (${src}::text IS NULL OR source = ${src})
      ), scored AS (
        SELECT filename, source, source_type, title,
               GREATEST(
                 CASE WHEN lower(filename) = lower(${normalizedQuery}) THEN 1.0 ELSE 0.0 END,
                 CASE WHEN lower(title) = lower(${normalizedQuery}) THEN 1.0 ELSE 0.0 END,
                 similarity(lower(title), lower(${normalizedQuery})),
                 word_similarity(lower(${normalizedQuery}), lower(title)),
                 similarity(lower(filename), lower(${normalizedQuery}))
               ) AS score
        FROM candidates
      )
      SELECT filename, source, source_type, title, score
      FROM scored
      WHERE score >= 0.25
      ORDER BY score DESC, length(filename) ASC, filename ASC, source ASC
      LIMIT ${safeLimit}
    `, pool);

    return rows.map((r) => {
      const filename = r.filename as string;
      const resultSource = (r.source as string) || "";
      return {
        filename,
        source: resultSource,
        source_type: (r.source_type as string) || "",
        title: ((r.title as string) || filename).slice(0, DOCUMENT_LOOKUP_TITLE_MAX_CHARACTERS),
        score: Number(r.score),
        github_url: resolveGithubUrl(resultSource, filename),
      };
    });
  } finally {
    await pool.end().catch((err) => {
      console.error("[resolve_document] pool.end() failed (contained):", err);
    });
  }
}

// Hidden sources still occupy candidates of search_platform_keyword_candidates
// (filtered after the call), so the call over-fetches by this factor.
const KEYWORD_CANDIDATE_OVERFETCH = 3;

async function keywordSearch(
  env: Env,
  query: string,
  source?: string,
  sourceType?: string,
  limit: number = 5,
  userId?: string,
  pool?: Pool,
  trace?: ReadTrace,
  allowedSources: string[] = PLATFORM_ALLOWED_SOURCES_PARAM
): Promise<SearchResult[]> {
  const src = source ?? null;
  const stype = sourceType ?? null;
  const pattern = `%${query}%`;
  // Normalize hyphens to spaces for FTS (e.g. "ролей-агентов" → "ролей агентов")
  const ftsQuery = query.replace(/-/g, " ");

  // Extract entity code for filename match, rest for content match
  // e.g. "DP.IWE.002 §4a" → entityPattern="%DP.IWE.002%", sectionPattern="%4a%"
  const entityMatch = query.match(/[A-Z]{2,}\.\w+\.\d+/);
  const entityPattern = entityMatch ? `%${entityMatch[0]}%` : null;
  const sectionRest = entityMatch
    ? query.replace(entityMatch[0], "").replace(/[§#]/g, "").trim()
    : null;
  const sectionPattern = sectionRest ? `%${sectionRest}%` : null;

  // Migration 029 exposes only platform candidates (account_id IS NULL), so GIN
  // can filter before heap reads without broadening the worker's RLS privileges.
  // The function keeps ranking and the global limit before materialization; its
  // sort keys preserve the original order after truncating response excerpts.
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT candidates.id, candidates.filename, candidates.content, candidates.source,
           candidates.source_type, candidates.score,
           CASE WHEN ${["hash", "platform-text"].includes(env.RETRIEVAL_OBSERVATION_MODE ?? "")}
             THEN (SELECT encode(sha256(convert_to(chunk.content, 'UTF8')), 'hex')
                   FROM ${sql.unsafe(knowledgeChunkTable)} AS chunk
                   WHERE chunk.legacy_id = candidates.id AND chunk.account_id IS NULL)
           END AS indexed_content_hash
    FROM ${sql.unsafe(`${getKnowledgeSchema(env)}.search_platform_keyword_candidates`)}(
      ${pattern}, ${entityPattern}, ${sectionPattern}, ${ftsQuery}, ${src}, ${stype}, ${limit * KEYWORD_CANDIDATE_OVERFETCH}
    ) AS candidates
    ORDER BY candidates.score DESC, candidates.sort_path_priority, candidates.sort_content_length DESC
  `, pool, trace);

  // WP-604 Ф14: search_platform_keyword_candidates (migration 029) is a
  // SECURITY DEFINER function with its own BYPASSRLS owner and restricted
  // grants — changing its SQL is a migration, not a code deploy. Filtering
  // the already-fetched rows here is a smaller, reversible surface for a
  // platform allow-list. A hidden row still takes one of the function's
  // LIMIT-ed candidates, so the function is asked for KEYWORD_CANDIDATE_OVERFETCH
  // times the limit and the allowed rows are cut back to the limit.
  // Ф8' moves this into the query itself.
  return rows
    .filter((r) => allowedSources.includes(r.source as string))
    .slice(0, limit)
    .map((r) => {
      const source = (r.source as string) || "";
      const filename = r.filename as string;
      return {
        id: r.id as number,
        ...(r.indexed_content_hash ? { indexed_content_hash: r.indexed_content_hash as string } : {}),
        filename,
        content: r.content as string,
        source,
        source_type: (r.source_type as string) || "",
        score: r.score as number,
        github_url: resolveGithubUrl(source, filename),
      };
    });
}

async function vectorSearch(
  env: Env,
  query: string,
  source?: string,
  sourceType?: string,
  limit: number = 5,
  userId?: string,
  pool?: Pool,
  trace?: ReadTrace,
  allowedSources: string[] = PLATFORM_ALLOWED_SOURCES_PARAM
): Promise<SearchResult[]> {
  const embed = () => getEmbedding(env.OPENROUTER_API_KEY, query, env.EMBEDDINGS_RELAY_SECRET);
  const embedding = await (trace ? trace.run("embedding", embed) : embed());
  const vec = `[${embedding.join(",")}]`;
  const src = source ?? null;
  const stype = sourceType ?? null;

  // WP-268: knowledge_chunk schema with id/filename/source_type aliases.
  // WP-7 Ф-L2-PRIVACY: explicit account_id filter — defense-in-depth alongside RLS (mvp/015).
  // WP-596 Ф10 п.12: with VECTOR_ITERATIVE_SCAN on, the HNSW scan continues until enough rows pass the filters.
  const scan = resolveVectorScanConfig(env);
  const retryScan = retryScanConfig(scan);
  let scanStarted = Date.now();
  const runScan = (config: VectorScanConfig) => withUserContext(activeDsn(env), userId, async (sql) => {
    await applyVectorScanSettings(sql, config);
    return sql`
    SELECT legacy_id AS id, source_uri AS filename,
           CASE WHEN ${["hash", "platform-text"].includes(env.RETRIEVAL_OBSERVATION_MODE ?? "")}
                THEN encode(sha256(convert_to(content, 'UTF8')), 'hex') END AS indexed_content_hash,
           CASE WHEN length(content) > ${SEARCH_RESPONSE_EXCERPT_CHARACTERS}
                THEN left(content, ${SEARCH_RESPONSE_EXCERPT_CHARACTERS}) || ${SEARCH_RESPONSE_TRUNCATION_MARKER}
                ELSE content END AS content,
           source, source_kind AS source_type,
           1 - (embedding <=> ${vec}::vector) AS score
    FROM ${sql.unsafe(knowledgeChunkTable)}
    WHERE embedding IS NOT NULL
      AND (${src}::text IS NULL OR source = ${src})
      AND (${stype}::text IS NULL OR source_kind = ${stype})
      AND account_id IS NULL
      AND source = ANY(${allowedSources}::text[])
    ORDER BY embedding <=> ${vec}::vector
    LIMIT ${limit}
  `;
  }, pool, trace);
  const isScanTimeout = (error: unknown) => scan.mode !== "off" && isStatementTimeout(error);
  let rows;
  try {
    // After an idle period the first scan reads the index from storage and can run out of time; the
    // pages it has read stay cached. The second scan gets a longer limit (WP-581, WP-560).
    rows = await runScan(scan).catch((error) => {
      if (!isScanTimeout(error)) throw error;
      console.warn(JSON.stringify({ event: "knowledge_search_vector_scan_retry", mode: scan.mode, timeout_ms: scan.statementTimeoutMs }));
      scanStarted = Date.now();
      return runScan(retryScan);
    });
  } catch (error) {
    if (isScanTimeout(error)) throw new VectorScanTimeoutError(scan.mode, retryScan.statementTimeoutMs, error);
    throw error;
  }
  // relaxed_order may return rows slightly out of distance order, while callers read rows[0] as the best hit
  // (confidence threshold below); ORDER BY cannot repair this because it is satisfied by the index scan.
  if (scan.mode === "relaxed_order") rows.sort((a, b) => (b.score as number) - (a.score as number));
  if (scan.mode !== "off") {
    console.info(JSON.stringify({
      event: "knowledge_search_vector_scan",
      mode: scan.mode,
      max_scan_tuples: scan.maxScanTuples ?? null,
      duration_ms: Date.now() - scanStarted,
      rows: rows.length,
      source_filter_present: src !== null,
    }));
  }

  return rows.map((r) => {
    const source = (r.source as string) || "";
    const filename = r.filename as string;
    return {
      id: r.id as number,
      ...(r.indexed_content_hash ? { indexed_content_hash: r.indexed_content_hash as string } : {}),
      filename,
      content: r.content as string,
      source,
      source_type: (r.source_type as string) || "",
      score: r.score as number,
      github_url: resolveGithubUrl(source, filename),
    };
  });
}

// --- LLM Reranking ---

/** The gateway sorts by score again, so a score above the previous one would undo the order chosen here. */
function withDescendingScores(ordered: SearchResult[]): SearchResult[] {
  let ceiling = Infinity;
  return ordered.map((r) => {
    ceiling = Math.min(ceiling, r.score);
    return r.score > ceiling ? { ...r, score: ceiling } : r;
  });
}

/**
 * LLM Reranking: sends query + candidate snippets to gpt-4o-mini for relevance scoring.
 * Returns reordered results with hybrid score (vector * 0.3 + llm * 0.7). The model names only
 * relevant candidates: scoring all 20 took 3-7 s against the 5 s deadline, this takes 1-3 s.
 * Candidates it left out follow in fallbackOrder.
 * Fallback: returns fallbackOrder (the original order by default) on any error/timeout.
 */
export async function rerankWithLLM(
  apiKey: string,
  query: string,
  results: SearchResult[],
  limit: number,
  fallbackOrder: SearchResult[] = results,
  relaySecret?: string
): Promise<SearchResult[]> {
  if (results.length <= 1) return results.slice(0, limit);

  // Prepare candidate snippets (truncate content to save tokens)
  const candidates = results.map((r, i) => ({
    index: i,
    filename: r.filename,
    snippet: r.content.slice(0, 500),
  }));

  const systemPrompt = `You are a relevance judge. Given a query and candidate documents, score each document's relevance to the query on a scale of 0.0 to 1.0.

Respond with a JSON object that maps candidate numbers to scores: {"scores": {"3": 0.85, "7": 0.4}}
Leave out every candidate that scores below 0.3. Score based on how well the document answers the query.`;

  const userPrompt = `Query: ${query}

Candidates:
${candidates.map((c) => `[${c.index}] ${c.filename}\n${c.snippet}`).join("\n\n")}`;

  const fallback = (reason: "timeout" | "request_failed" | "invalid_response"): SearchResult[] => {
    console.warn(JSON.stringify({ event: "rerank_fallback", reason }));
    return withDescendingScores(fallbackOrder.slice(0, limit));
  };

  try {
    return await withReadDeadline("reranking", async signal => {
      const response = await fetchReranking({
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: RERANK_MODEL,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0,
          response_format: { type: "json_object" },
        }),
        signal,
      }, relaySecret);

      if (!response.ok) {
        // Fallback: return original order
        return fallback("request_failed");
      }

      const data = (await readJson(response, "reranking")) as {
        choices: { message: { content: string } }[];
      };

      const content = data.choices[0]?.message?.content;
      if (!content) return fallback("invalid_response");

      const scores: unknown = JSON.parse(content)?.scores;
      if (typeof scores !== "object" || scores === null || Array.isArray(scores)) return fallback("invalid_response");

      const key = (r: SearchResult) => `${r.source}||${r.filename}`;
      const hybrid = (r: SearchResult, llmScore: number): SearchResult =>
        ({ ...r, score: r.score * RERANK_VECTOR_WEIGHT + llmScore * RERANK_LLM_WEIGHT });
      const named = new Set<string>();
      const relevant: SearchResult[] = [];
      results.forEach((r, i) => {
        const llmScore = (scores as Record<string, unknown>)[i];
        if (typeof llmScore !== "number") return;
        named.add(key(r));
        relevant.push(hybrid(r, Math.max(0, Math.min(1, llmScore))));
      });
      // An empty map means "nothing relevant"; a map without one usable score is a broken answer.
      if (relevant.length === 0 && Object.keys(scores).length > 0) return fallback("invalid_response");
      relevant.sort((a, b) => b.score - a.score);
      const rest = fallbackOrder.filter((r) => !named.has(key(r))).map((r) => hybrid(r, 0));
      return withDescendingScores([...relevant, ...rest].slice(0, limit));
    }, RERANK_TIMEOUT_MS);
  } catch (error) {
    const reason = error instanceof ReadFailure && error.code === "dependency_timeout" ? "timeout"
      : error instanceof ReadFailure && error.code === "dependency_invalid_response" ? "invalid_response"
      : "request_failed";
    return fallback(reason);
  }
}

/** Enrich search results with parent document content when available */
export async function enrichWithParentContent(env: Env, results: SearchResult[], userId?: string, pool?: Pool, trace?: ReadTrace): Promise<SearchResult[]> {
  if (results.length === 0) return results;

  // Batch-fetch parent info for all results that are chunks (have parent_id)
  const filenames = results.map((r) => r.filename);
  const sources = results.map((r) => r.source);

  // WP-268: knowledge_chunk schema. Self-FK через parent_chunk_id (UUID built by mvp/014).
  // Fallback path (если parent_chunk_id ещё не построен): JOIN ON p.legacy_id = c.parent_legacy_id.
  // После apply mvp/014 — parent_chunk_id заполнен и быстрее.
  // WP-7 Ф-L2-PRIVACY: withUserContext + explicit account_id filter — defense-in-depth
  // (parent доступен только если он принадлежит тому же account_id или platform).
  const parentRows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT c.source_uri AS chunk_filename, c.source AS chunk_source,
           p.source_uri AS parent_filename,
           CASE WHEN length(p.content) > ${SEARCH_RESPONSE_EXCERPT_CHARACTERS}
                THEN left(p.content, ${SEARCH_RESPONSE_EXCERPT_CHARACTERS}) || ${SEARCH_RESPONSE_TRUNCATION_MARKER}
                ELSE p.content END AS parent_content
    FROM ${sql.unsafe(knowledgeChunkTable)} c
    JOIN ${sql.unsafe(knowledgeChunkTable)} p ON p.chunk_uuid = c.parent_chunk_id
    WHERE c.parent_chunk_id IS NOT NULL
      AND (c.source_uri, c.source) IN (
        SELECT unnest(${filenames}::text[]), unnest(${sources}::text[])
      )
      AND p.account_id IS NULL
      AND c.account_id IS NULL
      AND p.source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
  `, pool, trace);

  const parentMap = new Map<string, { parent_filename: string; parent_content: string }>();
  for (const row of parentRows) {
    const key = `${row.chunk_filename}||${row.chunk_source}`;
    parentMap.set(key, {
      parent_filename: row.parent_filename as string,
      parent_content: row.parent_content as string,
    });
  }

  return results.map((r) => {
    const parent = parentMap.get(`${r.filename}||${r.source}`);
    if (parent) {
      return { ...r, parent_filename: parent.parent_filename, parent_content: parent.parent_content };
    }
    return r;
  });
}

/**
 * Order of a merged list when reranking fails. Keyword and semantic scores are not comparable:
 * chunks that merely contain all the words get a flat 0.8, longest first, and would bury every
 * semantic hit. Literal matches go first, then semantic hits, then the other keyword hits.
 */
function orderWithoutReranking(vectorResults: SearchResult[], keywordResults: SearchResult[]): SearchResult[] {
  // numeric arrives as a string from the driver
  const isLiteral = (hit: SearchResult) => Number(hit.score) > FULL_KEYWORD_MATCH_SCORE;
  const ordered = new Map<string, SearchResult>();
  for (const hit of [...keywordResults.filter(isLiteral), ...vectorResults, ...keywordResults]) {
    const key = `${hit.source}||${hit.filename}`;
    if (!ordered.has(key)) ordered.set(key, hit);
  }
  return [...ordered.values()];
}

export async function searchDocuments(
  env: Env,
  query: string,
  source?: string,
  sourceType?: string,
  limit: number = 5,
  userId?: string,
  excludedSources: readonly string[] = []
): Promise<PlatformSearchResults> {
  const trace = createReadTrace("platform_search");
  // The vector query filters on this list before its LIMIT; filtered afterwards, excluded sources could take
  // every candidate and leave an empty answer. The keyword branch still filters afterwards, see keywordSearch.
  const allowedSources = PLATFORM_ALLOWED_SOURCES_PARAM.filter((name) => !excludedSources.includes(name));
  return trace.run("search", async () => {
    limit = normalizeSearchResultLimit(limit);
    // One pool for this call's whole DB round-trip chain (up to 4 queries below, the keyword and the semantic one side by side),
    // never reused past it — see rls.ts createRequestPool() for why (issue #231).
    const pool = createRequestPool(activeDsn(env));
    let keywordRun: Promise<SearchResult[]> | undefined;
    const keyword = () => keywordRun ??= trace.run("keyword", () => keywordSearch(env, query, source, sourceType, limit, userId, pool, trace, allowedSources));
    const enrich = (results: SearchResult[]) => trace.run("parent_content", () => enrichWithParentContent(env, results, userId, pool, trace));
    // The semantic step failed. With no keyword hits an empty list would read as "the knowledge base
    // has nothing on this", so the failure is reported; with hits they are marked as incomplete.
    const keywordOrFailure = async (failure: ReadFailure): Promise<PlatformSearchResults> => {
      const results = await keyword();
      if (results.length === 0) throw failure;
      return Object.assign(await enrich(results), { degradation: failure.code });
    };
    const rerank = (results: SearchResult[], fallbackOrder?: SearchResult[]) =>
      trace.run("rerank", () => rerankWithLLM(env.OPENROUTER_API_KEY, query, results, limit, fallbackOrder, env.EMBEDDINGS_RELAY_SECRET));

    try {
      const queryType = detectQueryType(query);

      if (queryType === "keyword") {
        // Keyword-first: skip embedding generation (~200ms saved), no reranking needed
        const kwResults = await keyword();
        // numeric arrives as a string from the driver
        if (kwResults.some((hit) => Number(hit.score) >= FULL_KEYWORD_MATCH_SCORE)) return await enrich(kwResults);
        // Fallback to vector if keyword found no full match
      } else {
        // Semantic scores of ordinary phrases are mostly below the confidence threshold, so the keyword
        // hits are needed almost always: get them while the semantic step runs. A failure matters
        // only where the hits are used, and is thrown there. Closing the pool waits for this query,
        // so a confident semantic answer is never faster than it.
        keyword().catch(() => undefined);
      }

      // Vector path: fetch extra candidates for LLM reranking
      const fetchLimit = Math.max(limit, RERANK_CANDIDATES);
      let vectorResults: SearchResult[];
      try {
        vectorResults = await trace.run("vector", () => vectorSearch(env, query, source, sourceType, fetchLimit, userId, pool, trace, allowedSources));
      } catch (error) {
        if (error instanceof VectorScanTimeoutError) {
          console.warn(JSON.stringify({
            event: "knowledge_search_vector_scan_timeout",
            mode: error.mode,
            timeout_ms: error.timeoutMs,
            fallback: "keyword",
            source_filter_present: source !== undefined,
            source_type_filter_present: sourceType !== undefined,
          }));
          return await keywordOrFailure(new ReadFailure("dependency_timeout", "database"));
        }
        if (!(error instanceof EmbeddingUnavailableError)) throw error;

        console.warn(JSON.stringify({
          event: "knowledge_search_embedding_fallback",
          reason: error.reason,
          // Correlation keys: they match the "embedding_http_error" record of the last attempt.
          status: error.status,
          request_id: error.requestId,
          embedding_attempts: 2,
          fallback: "keyword",
          source_filter_present: source !== undefined,
          source_type_filter_present: sourceType !== undefined,
        }));

        return await keywordOrFailure(
          new ReadFailure(error.reason === "timeout" ? "dependency_timeout" : "dependency_unavailable", "embeddings")
        );
      }

      // Keyword fallback when the vector path cannot stand on its own: the top hit is below
      // the confidence threshold, OR the ANN query legitimately returned nothing (chunks
      // without an embedding, or a narrow source/source_type filter). Previously only the
      // low-confidence case fell back to keyword search — a legitimately empty vector result
      // skipped it entirely and returned `[]` with no fallback at all. A keyword-typed query
      // already ran keywordSearch above and found nothing, so it's not repeated here.
      const vectorEmpty = vectorResults.length === 0;
      const vectorLowConfidence = !vectorEmpty && vectorResults[0].score < VECTOR_CONFIDENCE_THRESHOLD;
      if (queryType !== "keyword" && (vectorEmpty || vectorLowConfidence)) {
        const kwFallback = await keyword();
        if (vectorEmpty) {
          // Same privacy contract as knowledge_search_embedding_fallback: no query text, no key.
          console.warn(JSON.stringify({
            event: "knowledge_search_vector_empty",
            fallback: "keyword",
            keyword_result_count: kwFallback.length,
            source_filter_present: source !== undefined,
            source_type_filter_present: sourceType !== undefined,
          }));
        }
        if (kwFallback.length > 0) {
          // Merge: deduplicate by filename, keep highest score
          const seen = new Map<string, SearchResult>();
          for (const r of [...kwFallback, ...vectorResults]) {
            const existing = seen.get(r.filename);
            if (!existing || r.score > existing.score) {
              seen.set(r.filename, r);
            }
          }
          const merged = [...seen.values()].sort((a, b) => b.score - a.score);
          // Rerank merged results
          const reranked = await rerank(merged, orderWithoutReranking(vectorResults, kwFallback));
          return await enrich(reranked);
        }
      }

      // LLM rerank vector results → return top-K
      const reranked = await rerank(vectorResults);
      return await enrich(reranked);
    } finally {
      await trace.run("pool_close", () => pool.end()).catch(() => {
        console.warn(JSON.stringify({ event: "search_pool_close_failed", reason: "dependency_unavailable" }));
      });
    }
  });
}

async function getDocument(
  env: Env,
  filename: string,
  source?: string,
  userId?: string
): Promise<{ filename: string; content: string; source: string; source_type: string; github_url: string | null } | null> {
  const src = source ?? null;

  // WP-268: knowledge_chunk schema with field aliases.
  // WP-7 Ф-L2-PRIVACY: explicit account_id filter — defense-in-depth.
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT source_uri AS filename, content, source, source_kind AS source_type
    FROM ${sql.unsafe(knowledgeChunkTable)}
    WHERE source_uri = ${filename}
      AND (${src}::text IS NULL OR source = ${src})
      AND account_id IS NULL
      AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
    LIMIT 1
  `);

  if (!rows.length) return null;
  const r = rows[0];
  const docSource = (r.source as string) || "";
  const docFilename = r.filename as string;
  return {
    filename: docFilename,
    content: r.content as string,
    source: docSource,
    source_type: (r.source_type as string) || "",
    github_url: resolveGithubUrl(docSource, docFilename),
  };
}

interface DocumentHeading {
  level: number;
  title: string;
  line: number;
  offset: number;
}

async function getDocumentStructure(
  env: Env,
  filename: string,
  source?: string,
  userId?: string
): Promise<{ filename: string; headings: DocumentHeading[] } | null> {
  const doc = await getDocument(env, filename, source, userId);
  if (!doc) return null;

  return { filename: doc.filename, headings: documentHeadings(doc.content) };
}

// --- One identified section by id, paged (see pattern-section.ts) ---

interface PatternSectionRow { source: string; filename: string; revision: string; occurrences: number; section: string }

/** Whole-file platform rows (chunk rows carry `::` in source_uri) that declare the section heading.
 * One regex pass per file cuts the section in the database, so only the section leaves it.
 * Duplicate headings are counted only on a first page: later pages are bound to the revision,
 * which a new duplicate would change. */
async function findPatternSections(env: Env, patternId: string, source: string | undefined, filename: string | undefined, countDuplicates: boolean, userId?: string): Promise<PatternSectionRow[]> {
  const file = filename ?? null;
  const requestedSource = source ?? null;
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT source, filename, revision, section,
      CASE WHEN ${countDuplicates}::boolean
        THEN (SELECT count(*) FROM regexp_matches(content, ${patternHeadingRegex(patternId)}, 'g'))
        ELSE 1 END AS occurrences
    FROM (
      SELECT source, source_uri AS filename, COALESCE(NULLIF(hash, ''), NULLIF(content_hash, ''), md5(content)) AS revision, content,
        substring(content from ${patternSectionRegex(patternId)}) AS section
      FROM ${sql.unsafe(knowledgeChunkTable)}
      WHERE account_id IS NULL
        AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
        AND (${requestedSource}::text IS NULL OR source = ${requestedSource})
        AND strpos(source_uri, '::') = 0
        AND content ~ ${patternHeadingRegex(patternId)}
        AND (${file}::text IS NULL OR source_uri = ${file})
    ) AS candidate
    WHERE section IS NOT NULL
    ORDER BY source, filename
  `);
  return rows.map((r) => ({
    source: r.source as string,
    filename: r.filename as string,
    revision: (r.revision as string) || "",
    occurrences: Number(r.occurrences),
    section: r.section as string,
  }));
}

/** Every section id declared in platform sources; read only to suggest ids after a miss. */
async function listPatternIds(env: Env, source: string | undefined, userId?: string): Promise<string[]> {
  const requestedSource = source ?? null;
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT DISTINCT (regexp_matches(content, ${PATTERN_ID_HEADING_REGEX}, 'g'))[1] AS id
    FROM ${sql.unsafe(knowledgeChunkTable)}
    WHERE account_id IS NULL
      AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
      AND (${requestedSource}::text IS NULL OR source = ${requestedSource})
      AND strpos(source_uri, '::') = 0
  `);
  return rows.map((r) => r.id as string).filter((id) => normalizePatternId(id) === id);
}

const MAX_FENCE_CONTINUATIONS = 64;

/** Extends a section the SQL cut ended inside a code fence (a `## ` line in a fenced example)
 * with the following `## ` chunks until the fence closes or the file ends. Each step reads the
 * same file at the same revision; a different revision means the file changed meanwhile. */
async function completeFencedSection(env: Env, row: PatternSectionRow, userId?: string): Promise<PatternSectionRow | "revision_changed" | "fence_unclosed"> {
  let section = row.section;
  const headingLine = section.split("\n", 1)[0];
  for (let step = 0; step < MAX_FENCE_CONTINUATIONS && endsInsideFence(section) && section.endsWith("\n"); step++) {
    const consumedChars = [...section].length; // Postgres counts code points, JS counts UTF-16 units
    const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
      SELECT COALESCE(NULLIF(hash, ''), NULLIF(content_hash, ''), md5(content)) AS revision,
        substring(substr(content,
          CASE WHEN starts_with(content, ${headingLine}) THEN 1 ELSE strpos(content, ${"\n" + headingLine}) + 1 END
            + ${consumedChars}::int) from ${NEXT_CHUNK_REGEX}) AS chunk
      FROM ${sql.unsafe(knowledgeChunkTable)}
      WHERE source = ${row.source}
        AND account_id IS NULL
        AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
        AND source_uri = ${row.filename}
    `);
    if (rows.length !== 1 || rows[0].revision !== row.revision) return "revision_changed";
    const chunk = rows[0].chunk as string | null;
    if (!chunk) return { ...row, section }; // end of file: an unclosed fence there is the whole text
    section += chunk;
  }
  // Still inside a fence after the step limit: the rest exists but was not read, so never pass
  // the partial text off as the whole pattern.
  if (endsInsideFence(section) && section.endsWith("\n")) return "fence_unclosed";
  return { ...row, section };
}

function patternReadError(id: string | number, errorCode: ToolErrorCode, body: Record<string, unknown>): McpResponse {
  console.log(JSON.stringify({ event: "pattern_section_read", status: body.error, pattern_id: body.pattern_id ?? null }));
  return toolError(id, body, errorCode);
}

function revisionChanged(id: string | number, patternId: string, filename: string): McpResponse {
  return patternReadError(id, "validation", { error: "revision_changed", pattern_id: patternId, filename, message: "The file was re-indexed or removed between pages. Discard the pages read so far and start again without cursor." });
}

/** get_document(pattern_id[, source][, filename][, cursor]) on platform sources. */
async function readPatternSection(id: string | number, env: Env, args: Record<string, unknown>, userId?: string): Promise<McpResponse> {
  const patternId = normalizePatternId(args.pattern_id);
  if (!patternId) {
    return patternReadError(id, "validation", { error: "invalid_pattern_id", message: "pattern_id must contain only letters, digits, '.', ':', '_' and '-'." });
  }
  if ((args.format ?? "full") !== "full") {
    return patternReadError(id, "validation", { error: "invalid_argument", pattern_id: patternId, message: "pattern_id reads take no format; use format:'headings' only with filename." });
  }
  if (args.include_sha !== undefined || args.ref !== undefined) {
    return patternReadError(id, "validation", { error: "invalid_argument", pattern_id: patternId, message: "pattern_id reads indexed platform sources; include_sha and ref apply to personal sources only." });
  }
  if (args.source !== undefined && (typeof args.source !== "string" || !(PLATFORM_ALLOWED_SOURCES as readonly string[]).includes(args.source))) {
    return patternReadError(id, "validation", { error: "pattern_id_source_unsupported", pattern_id: patternId, message: "source must name an indexed platform source." });
  }
  const source = args.source as string | undefined;
  const filename = typeof args.filename === "string" && args.filename ? args.filename : undefined;
  const cursor = args.cursor === undefined ? null : decodePatternCursor(args.cursor);
  if (args.cursor !== undefined && !cursor) {
    return patternReadError(id, "validation", { error: "invalid_cursor", pattern_id: patternId, message: "cursor must be a next_cursor returned by a previous pattern_id read; to start, omit cursor." });
  }
  if (cursor?.source && !(PLATFORM_ALLOWED_SOURCES as readonly string[]).includes(cursor.source)) {
    return patternReadError(id, "validation", { error: "invalid_cursor", pattern_id: patternId, message: "cursor names a source outside the platform allowlist; start again without cursor." });
  }
  if (cursor && (cursor.patternId !== patternId || (filename && filename !== cursor.filename) || (source && cursor.source && source !== cursor.source))) {
    return patternReadError(id, "validation", { error: "cursor_mismatch", pattern_id: patternId, message: "next_cursor belongs to another pattern_id, source or filename; pass the same arguments it was issued for." });
  }
  const effectiveSource = cursor?.source ?? source;

  const rows = await findPatternSections(env, patternId, effectiveSource, cursor?.filename ?? filename, cursor === null, userId);
  if (cursor && (rows.length !== 1 || rows[0].revision !== cursor.revision)) {
    return revisionChanged(id, patternId, cursor.filename);
  }
  if (rows.length === 0) {
    const nearest = nearestPatternIds(patternId, await listPatternIds(env, effectiveSource, userId));
    const caseOnly = nearest[0]?.toLowerCase() === patternId.toLowerCase() ? ` Ids are case-sensitive: did you mean ${nearest[0]}?` : "";
    return patternReadError(id, "not_found", { error: "pattern_not_found", pattern_id: patternId, ...(source ? { source } : {}), ...(filename ? { filename } : {}), nearest, message: nearest.length ? `No pattern ${patternId}.${caseOnly} Closest ids: ${nearest.join(", ")}.` : `No pattern ${patternId} in the requested platform sources.` });
  }
  if (rows.length > 1 || rows[0].occurrences > 1) {
    const message = rows.length > 1
      ? "The id heads a section in more than one file; pass source or filename to choose one."
      : "The id heads more than one section inside one file; filename cannot choose between them. The source needs fixing.";
    return patternReadError(id, "validation", { error: "pattern_ambiguous", pattern_id: patternId, candidates: rows.map((r) => ({ source: r.source, filename: r.filename, occurrences: r.occurrences })), message });
  }

  const completed = await completeFencedSection(env, rows[0], userId);
  if (completed === "revision_changed") return revisionChanged(id, patternId, rows[0].filename);
  if (completed === "fence_unclosed") {
    return patternReadError(id, "upstream", { error: "pattern_unreadable", pattern_id: patternId, filename: rows[0].filename, message: `The pattern holds a code block that does not close within ${MAX_FENCE_CONTINUATIONS} heading-like lines; its end cannot be found. The source needs fixing.` });
  }
  const row = completed;
  const offset = cursor?.offset ?? 0;
  if (offset >= row.section.length || !isPageBoundary(row.section, offset)) {
    return patternReadError(id, "validation", { error: "invalid_cursor", pattern_id: patternId, message: "cursor does not point at a page boundary of this pattern; start again without cursor." });
  }
  const page = patternPage(row.section, offset);
  const nextCursor = page.nextOffset === null ? null : encodePatternCursor({ patternId, source: row.source, filename: row.filename, revision: row.revision, offset: page.nextOffset });
  console.log(JSON.stringify({ event: "pattern_section_read", status: "ok", pattern_id: patternId, source: row.source, offset, complete: nextCursor === null }));
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          pattern_id: patternId,
          title: patternTitle(row.section, patternId),
          source: row.source,
          filename: row.filename,
          revision: row.revision,
          github_url: resolveGithubUrl(row.source, row.filename),
          ...licenseFieldsOf(row.source),
          total_chars: row.section.length,
          offset,
          complete: nextCursor === null,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
          content: page.content,
        }),
      }],
    },
  };
}

// CommonMark allows a fence to be indented up to 3 spaces; 4+ is an indented code block, not a
// fence (Codex cold review, round 8). Anchored at line start, not `trimStart()`, for that reason.
// The opener may be followed by anything (an info string like "python" or "js linenums"); only
// the closer is required to contain nothing but the fence character itself.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/** `line`/`offset` are additive (WP-7 Ф204): existing consumers reading only
 * {level, title} are unaffected. A heading inside a fenced code block or the
 * leading YAML frontmatter is not a real section boundary and is skipped —
 * otherwise `## comment syntax` in a snippet would shadow the real section.
 * Fences remember their own opening marker and length (Kimi cold review,
 * round 8): a plain toggle on any ```/~~~ line misreads a fenced block that
 * itself contains a shorter nested fence (a ```markdown block showcasing a
 * ```python snippet), or one fenced with the other character, as closed one
 * line early. CommonMark's own rule — a fence closes only on a line of the
 * SAME character repeated at least as many times as the opener, with
 * nothing else on it — avoids both. */
function documentHeadings(content: string): DocumentHeading[] {
  const headings: DocumentHeading[] = [];
  const lines = content.split("\n");
  // CRLF files keep a trailing \r on every split element (only "\n" is the delimiter). JS regex
  // `.` and `$` do not cross it, so every pattern below silently matched nothing at all on a
  // CRLF file before this strip (Kimi cold review, round 9 — found empirically, not by inspection:
  // the heading regex returned null outright on a line ending in \r, not a corrupted title as
  // first suspected). `offset` still accumulates the UNSTRIPPED `line.length`, so byte positions
  // into the original `content` stay exact.
  const stripCR = (line: string) => line.endsWith("\r") ? line.slice(0, -1) : line;
  // A leading "---" with no closing "---" anywhere after it is not frontmatter at all — just a
  // thematic break (Kimi + Codex cold review, round 8) — so it must not swallow every heading
  // in the file. `lines.length > 1` because a bare "---" on the only line of a file is already
  // handled correctly either way (nothing follows it to lose).
  const inFrontmatterAtAll = stripCR(lines[0]) === "---" && lines.length > 1 && lines.slice(1).some(l => stripCR(l) === "---");
  let inFrontmatter = inFrontmatterAtAll;
  let fence: { char: string; length: number } | null = null;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = stripCR(raw);
    if (inFrontmatter) {
      if (i > 0 && line === "---") inFrontmatter = false;
    } else if (fence) {
      const close = line.match(FENCE_CLOSE);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
    } else {
      const opens = line.match(FENCE_OPEN);
      if (opens) {
        fence = { char: opens[1][0], length: opens[1].length };
      } else {
        // Up to 3 leading spaces, same CommonMark tolerance already applied to fences above
        // (Kimi cold review, round 10).
        const heading = line.match(/^ {0,3}(#{1,6})\s+(.+)$/);
        // CommonMark ATX headings allow an optional closing run of # chars ("## Foo ##") that is
        // not part of the title (Kimi cold review, round 9) — stripped before trimming.
        if (heading) headings.push({ level: heading[1].length, title: heading[2].replace(/\s+#+\s*$/, "").trim(), line: i + 1, offset });
      }
    }
    offset += raw.length + 1; // the \r (if any) is part of the original document's bytes
  }
  return headings;
}

type SectionLookup =
  | { ok: true; start: number; end: number }
  | { ok: false; reason: "section_not_found"; headings: DocumentHeading[] }
  | { ok: false; reason: "section_ambiguous"; matches: { level: number; line: number }[] };

/** A section runs from its heading to the next heading of the same or higher
 * importance (lower or equal `level`) — the standard outline convention — or
 * to the end of the document (WP-7 Ф204, `get_document(section: "...")`). */
function resolveSection(content: string, title: string): SectionLookup {
  const headings = documentHeadings(content);
  const matches = headings.filter(h => h.title === title);
  if (matches.length === 0) return { ok: false, reason: "section_not_found", headings };
  if (matches.length > 1) {
    return { ok: false, reason: "section_ambiguous", matches: matches.map(h => ({ level: h.level, line: h.line })) };
  }
  const match = matches[0];
  const next = headings.find(h => h.offset > match.offset && h.level <= match.level);
  return { ok: true, start: match.offset, end: next ? next.offset : content.length };
}

/** Shared by the live and indexed `get_document` paths below, which otherwise repeat the same
 * not-found/ambiguous JSON shape for a `section` argument (WP-7 Ф204).
 *
 * "section_ambiguous" is NOT a failure (WP-596 Ф4): the caller asked for one heading, several
 * matched, and the response hands back exactly the list needed to pick one and retry — that is
 * useful content, not an empty-handed refusal. "section_not_found" stays a real miss: the
 * heading does not exist, and the returned outline is only a courtesy fallback, not an answer
 * to what was asked. */
function sectionWindowOrError(id: string | number, content: string, title: string):
  { bound: { start: number; end: number }; errorResult?: undefined }
  | { bound?: undefined; errorResult: McpResponse } {
  const lookup = resolveSection(content, title);
  if (lookup.ok) return { bound: { start: lookup.start, end: lookup.end } };
  if (lookup.reason === "section_not_found") {
    return { errorResult: toolError(id, {
      error: lookup.reason, message: "Заголовок не найден — вот оглавление файла.", headings: lookup.headings,
    }, "not_found") };
  }
  return { errorResult: {
    jsonrpc: "2.0", id,
    result: { content: [{ type: "text", text: JSON.stringify({
      error: lookup.reason, message: "Заголовок встречается несколько раз — уточни какой (см. matches).", matches: lookup.matches,
    }) }] },
  } };
}

/** Classifies success:false failures from personal.ts's delete/history GitHub operations into
 * the four MCP error_code buckets (WP-596 Ф4). `reason` (set by deleteFromGitHub for some of
 * its failures) takes priority; the message prefixes below are personal.ts's own fixed
 * vocabulary for these two functions — not externally-controlled text — so matching on them is
 * no less stable than matching `reason` itself. Falls back to "upstream": an unrecognized
 * failure here is a GitHub/DB dependency problem, not a caller mistake. */
function gitOperationErrorCode(result: { reason?: string; error?: string }): ToolErrorCode {
  if (result.reason === "invalid_expected_sha" || result.reason === "version_mismatch" || result.reason === "closed_to_platform") return "validation";
  if (result.reason === "github_write_denied" || isGitHubAccessRefusal(result.reason)) return "auth";
  const message = result.error ?? "";
  if (message.startsWith("Unknown source:") || message === "Invalid user context: missing userId" || message.startsWith("Repository path must")) return "validation";
  if (message.startsWith("File not found:")) return "not_found";
  if (message.includes("Переподключите GitHub")) return "auth";
  return "upstream";
}

// WP-7 Ф117: extractTitle/PathEntry/buildPathTree moved to ./path-tree.ts so layers/personal.ts
// can build the same tree shape for personalListPath without an index.ts -> personal.ts ->
// index.ts import cycle. `export ... from` only re-exports (no local binding), and listPath()
// below still needs these names in scope — hence a plain import alongside the re-export, both
// pointing at the single definition in path-tree.ts. Existing imports from "./index.js"
// (index.test.ts) keep working unchanged.
import { extractTitle, buildPathTree, utf8ByteLength, type PathEntry } from "./path-tree.js";
export { extractTitle, buildPathTree, type PathEntry } from "./path-tree.js";

async function listSources(
  env: Env,
  sourceType?: string,
  userId?: string
): Promise<{ source: string; source_type: string; doc_count: number }[]> {
  const stype = sourceType ?? null;

  // WP-268: knowledge_chunk schema. source_kind aliased back to source_type for API compat.
  // WP-7 Ф-L2-PRIVACY: explicit account_id filter — defense-in-depth.
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT source, source_kind AS source_type, COUNT(*)::int AS doc_count
    FROM ${sql.unsafe(knowledgeChunkTable)}
    WHERE (${stype}::text IS NULL OR source_kind = ${stype})
      AND account_id IS NULL
      AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
    GROUP BY source, source_kind
    ORDER BY source_kind, source
  `);

  return rows.map((r) => ({
    source: (r.source as string) || "",
    source_type: (r.source_type as string) || "",
    doc_count: r.doc_count as number,
  }));
}

async function listDocuments(
  env: Env,
  source?: string,
  sourceType?: string,
  limit: number = 100,
  userId?: string
): Promise<{ filename: string; source: string; source_type: string; github_url: string | null; size_bytes: number }[]> {
  const src = source ?? null;
  const stype = sourceType ?? null;

  // WP-268: knowledge_chunk schema. source_uri excludes chunk suffixes (::section) — the
  // rows selected here are "parent" rows holding the document's FULL content (see listPath
  // below). GROUP BY + MAX, not SELECT DISTINCT (WP-7 Ф122 cold review): DISTINCT over a
  // column that varies per row (size_bytes, derived from content) only dedupes rows that are
  // byte-identical across every selected column — a stray duplicate parent row with different
  // content for the same (source_uri, source) would silently surface as two near-identical
  // list entries instead of collapsing, same failure mode the personal-mode query below avoids
  // with GROUP BY.
  // WP-7 Ф-L2-PRIVACY: explicit account_id filter — defense-in-depth.
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT source_uri AS filename, source, source_kind AS source_type, MAX(octet_length(content)) AS size_bytes
    FROM ${sql.unsafe(knowledgeChunkTable)}
    WHERE source_uri NOT LIKE '%::%'
      AND (${src}::text IS NULL OR source = ${src})
      AND (${stype}::text IS NULL OR source_kind = ${stype})
      AND account_id IS NULL
      AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
    GROUP BY source_uri, source, source_kind
    ORDER BY source, source_uri
    LIMIT ${limit}
  `);

  return rows.map((r) => {
    const docSource = (r.source as string) || "";
    const docFilename = r.filename as string;
    return {
      filename: docFilename,
      source: docSource,
      source_type: (r.source_type as string) || "",
      github_url: resolveGithubUrl(docSource, docFilename),
      size_bytes: Number(r.size_bytes ?? 0),
    };
  });
}

async function listPath(
  env: Env,
  source?: string,
  pathPrefix?: string,
  depth: number = 1,
  userId?: string
): Promise<PathEntry[]> {
  const src = source ?? null;
  const prefix = pathPrefix ?? "";
  // LIKE-спецсимволы (_ matches any char, % matches any substring) экранируются —
  // иначе path_prefix вроде "01_intro" (обычное имя файла в IWE-конвенции) молча
  // матчил бы лишние строки вместо буквального совпадения (cold review finding).
  const likePrefix = prefix.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const limit = 2000; // WP-5 backlog #31 — достаточно для крупнейших Pack; см. list_documents limit=100 default (другой контракт, не переиспользуем).

  // Только parent-строки (source_uri без "::") — по одной на файл, с ПОЛНЫМ
  // исходным content (см. reindex INSERT: paragraph_pos=0/embedding=NULL для
  // больших файлов, единственная строка для малых). Тот же фильтр, что и
  // listDocuments — намеренная параллель, не дублирование бага.
  // WP-7 Ф-L2-PRIVACY: explicit account_id filter — defense-in-depth.
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT source_uri AS filename, source, content
    FROM ${sql.unsafe(knowledgeChunkTable)}
    WHERE source_uri NOT LIKE '%::%'
      AND (${src}::text IS NULL OR source = ${src})
      AND (${prefix}::text = '' OR source_uri LIKE ${likePrefix} ESCAPE '\')
      AND account_id IS NULL
      AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
    ORDER BY source, source_uri
    LIMIT ${limit}
  `);

  const docs = rows.map((r) => {
    const content = (r.content as string) || "";
    return {
      source: (r.source as string) || "",
      path: r.filename as string,
      title: extractTitle(content),
      size_bytes: utf8ByteLength(content),
    };
  });

  return buildPathTree(docs, prefix, depth);
}

// --- Feedback ---

async function recordFeedback(
  env: Env,
  documentId: number,
  query: string,
  helpfulness: boolean,
  userId?: string
): Promise<{ recorded: boolean }> {
  const queryHash = await hashQuery(query);
  // WP-268: retrieval_feedback document_id → knowledge_chunk.legacy_id (BIGINT).
  // WP-7 Ф-L2-PRIVACY: писать фидбек только если документ виден вызывающему
  // (платформенный с account_id IS NULL или собственный персональный).
  return await withUserContext(activeDsn(env), userId, async (sql) => {
    const visible = await sql`
      SELECT 1 FROM ${sql.unsafe(knowledgeChunkTable)}
      WHERE legacy_id = ${documentId}
        AND account_id IS NULL
        AND source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
      LIMIT 1
    `;
    if (visible.length === 0) {
      return { recorded: false };
    }
    await sql`
      INSERT INTO ${sql.unsafe(retrievalFeedbackTable)} (document_id, query_hash, helpfulness)
      VALUES (${documentId}, ${queryHash}, ${helpfulness})
    `;
    return { recorded: true };
  });
}

export async function hashQuery(query: string): Promise<string> {
  const data = new TextEncoder().encode(query);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 64);
}

async function getFeedbackStats(
  env: Env,
  days: number = 30,
  limit: number = 20,
  userId?: string
): Promise<Array<{ document_id: number; filename: string; source: string; helpful: number; not_helpful: number; total: number; helpfulness_rate: number }>> {
  // WP-268: knowledge_chunk schema. JOIN: retrieval_feedback.document_id (BIGINT) → knowledge_chunk.legacy_id.
  // WP-7 Ф-L2-PRIVACY: explicit account_id filter — defense-in-depth (statistics не должны включать чужие документы).
  const rows = await withUserContext(activeDsn(env), userId, (sql) => sql`
    SELECT
      f.document_id,
      d.source_uri AS filename,
      d.source,
      COUNT(*) FILTER (WHERE f.helpfulness = true)::int AS helpful,
      COUNT(*) FILTER (WHERE f.helpfulness = false)::int AS not_helpful,
      COUNT(*)::int AS total,
      ROUND(COUNT(*) FILTER (WHERE f.helpfulness = true)::numeric / NULLIF(COUNT(*), 0), 2) AS helpfulness_rate
    FROM ${sql.unsafe(retrievalFeedbackTable)} f
    JOIN ${sql.unsafe(knowledgeChunkTable)} d ON d.legacy_id = f.document_id
    WHERE f.created_at >= NOW() - make_interval(days => ${days})
      AND d.account_id IS NULL
      AND d.source = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[])
    GROUP BY f.document_id, d.source_uri, d.source
    ORDER BY total DESC, helpfulness_rate DESC
    LIMIT ${limit}
  `);
  return rows.map((r) => ({
    document_id: r.document_id as number,
    filename: r.filename as string,
    source: r.source as string,
    helpful: r.helpful as number,
    not_helpful: r.not_helpful as number,
    total: r.total as number,
    helpfulness_rate: Number(r.helpfulness_rate),
  }));
}

// --- WP-208: Concept Graph — analyze_verbalization ---

interface ConceptMatch {
  code: string;
  name: string;
  level: string;
  score: number; // cosine similarity to user text segment
}

interface VerbalizationResult {
  topic: string;
  total_concepts: number;
  matched_concepts: ConceptMatch[];
  missed_concepts: { code: string; name: string; centrality: number }[];
  coverage: number; // 0-1
  edge_coverage: number; // 0-1
  misconceptions_found: { text: string; correct: string | null; category: string; explanation?: string }[];
  recommendations: string[];
  mastery_updated: boolean;
}

// WP-268 Phase 2 cut-over: concept_graph (4 780 rows) мигрирован в `knowledge` БД,
// schema `concept_graph` (DDL: neon-migrations/mvp/017-knowledge-concept-graph.sql,
// ETL: neon-migrations/scripts/etl-concept-graph-bulk.py).
// Все запросы ниже schema-qualified `concept_graph.*` и используют KNOWLEDGE_DATABASE_URL
// (knowledge БД) — отдельный CONCEPT_DATABASE_URL не нужен.
async function analyzeVerbalization(
  env: Env,
  text: string,
  topic: string | undefined,
  domain: string | undefined,
  level: string | undefined,
  userId: string | undefined
): Promise<VerbalizationResult> {
  const sql = db(env);

  // 1. Get topic concepts subgraph
  // If topic is given, search for concepts matching the topic
  // Otherwise use domain/level filters
  let topicConcepts: any[];

  if (topic) {
    // Embed the topic to find relevant concepts
    const topicEmbedding = await getEmbedding(env.OPENROUTER_API_KEY, topic, env.EMBEDDINGS_RELAY_SECRET);
    const vecStr = `[${topicEmbedding.join(",")}]`;
    topicConcepts = await sql`
      SELECT id, code, name, definition, level, domain,
             1 - (embedding <=> ${vecStr}::vector) AS similarity
      FROM ${sql.unsafe(conceptsTable)}
      WHERE status = 'active'
        AND (source_repo IS NULL OR source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      ORDER BY embedding <=> ${vecStr}::vector
      LIMIT 50
    `;
  } else {
    // Filter by domain and/or level
    topicConcepts = await sql`
      SELECT id, code, name, definition, level, domain, 1.0 AS similarity
      FROM ${sql.unsafe(conceptsTable)}
      WHERE status = 'active'
        AND (${domain}::text IS NULL OR domain = ${domain})
        AND (${level}::text IS NULL OR level = ${level})
        AND (source_repo IS NULL OR source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      LIMIT 100
    `;
  }

  if (topicConcepts.length === 0) {
    return {
      topic: topic || domain || "all",
      total_concepts: 0,
      matched_concepts: [],
      missed_concepts: [],
      coverage: 0,
      edge_coverage: 0,
      misconceptions_found: [],
      recommendations: ["Тема не найдена в графе понятий"],
      mastery_updated: false,
    };
  }

  const conceptIds = topicConcepts.map((c) => c.id);

  // 2. Find which concepts appear in the user text via LLM-as-judge
  // Replaces stemming (too many false positives) with precise LLM classification
  const matched: ConceptMatch[] = [];
  const missed: { code: string; name: string; centrality: number }[] = [];
  const textLower = text.toLowerCase();

  // Build concept list for LLM
  const conceptList = topicConcepts.map((c, i) => `[${i}] ${c.name}`).join("\n");

  const matchPrompt = `Определи, какие понятия из списка реально использованы или объяснены в тексте ученика.

Текст:
"""
${text.slice(0, 2000)}
"""

Понятия:
${conceptList}

Правила:
- Понятие "использовано" если ученик упоминает его (в любой форме слова) ИЛИ объясняет его суть своими словами
- НЕ считай понятие использованным если упомянуто только одно общеупотребительное слово из составного термина (например, "роль" в бытовом смысле ≠ "проектная роль")
- Будь строгим: лучше пропустить, чем ложно засчитать

Ответь JSON: {"found": [0, 3, 7], "confidence": [0.9, 0.7, 0.8]}
Если ничего не найдено: {"found": [], "confidence": []}`;

  try {
    const matchResponse = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: matchPrompt }],
        temperature: 0.1,
        max_tokens: 300,
        response_format: { type: "json_object" },
      }),
    });

    if (matchResponse.ok) {
      const matchData = (await matchResponse.json()) as {
        choices: { message: { content: string } }[];
      };
      const parsed = JSON.parse(matchData.choices[0]?.message?.content || "{}") as {
        found: number[];
        confidence: number[];
      };

      const foundSet = new Set(parsed.found || []);
      for (let i = 0; i < topicConcepts.length; i++) {
        const concept = topicConcepts[i];
        if (foundSet.has(i)) {
          matched.push({
            code: concept.code,
            name: concept.name,
            level: concept.level,
            score: parsed.confidence?.[parsed.found.indexOf(i)] || 0.7,
          });
        } else {
          missed.push({
            code: concept.code,
            name: concept.name,
            centrality: Number(concept.similarity),
          });
        }
      }
    } else {
      // Fallback: simple full-name matching
      for (const concept of topicConcepts) {
        const conceptName = (concept.name as string).toLowerCase();
        if (textLower.includes(conceptName)) {
          matched.push({ code: concept.code, name: concept.name, level: concept.level, score: 0.9 });
        } else {
          missed.push({ code: concept.code, name: concept.name, centrality: Number(concept.similarity) });
        }
      }
    }
  } catch {
    // Fallback: simple full-name matching
    for (const concept of topicConcepts) {
      const conceptName = (concept.name as string).toLowerCase();
      if (textLower.includes(conceptName)) {
        matched.push({ code: concept.code, name: concept.name, level: concept.level, score: 0.9 });
      } else {
        missed.push({ code: concept.code, name: concept.name, centrality: Number(concept.similarity) });
      }
    }
  }

  // Sort matched by score desc, missed by centrality desc
  matched.sort((a, b) => b.score - a.score);
  missed.sort((a, b) => b.centrality - a.centrality);

  // 3. Edge coverage: how many edges between matched concepts exist
  const matchedIds = matched
    .map((m) => topicConcepts.find((c) => c.code === m.code)?.id)
    .filter(Boolean);

  let edgeCoverage = 0;
  if (matchedIds.length >= 2) {
    const edgeRows = await sql`
      SELECT COUNT(*) AS cnt
      FROM ${sql.unsafe(conceptEdgesTable)}
      WHERE from_concept_id = ANY(${matchedIds})
        AND to_concept_id = ANY(${matchedIds})
    `;
    const totalPossibleEdges = await sql`
      SELECT COUNT(*) AS cnt
      FROM ${sql.unsafe(conceptEdgesTable)}
      WHERE from_concept_id = ANY(${conceptIds})
        AND to_concept_id = ANY(${conceptIds})
    `;
    const matched_edges = Number(edgeRows[0]?.cnt || 0);
    const total_edges = Number(totalPossibleEdges[0]?.cnt || 0);
    edgeCoverage = total_edges > 0 ? matched_edges / total_edges : 0;
  }

  // 4. Check for misconceptions via LLM-as-judge (WP-208 Ф4)
  const misconceptions = await sql`
    SELECT cm.misconception_text, cm.correct_version, cm.category, cm.folk_term, c.name AS concept_name
    FROM ${sql.unsafe(misconceptionsTable)} cm
    JOIN ${sql.unsafe(conceptsTable)} c ON c.id = cm.concept_id
    WHERE cm.concept_id = ANY(${conceptIds})
    LIMIT 30
  `;

  const foundMisconceptions: VerbalizationResult["misconceptions_found"] = [];

  if (misconceptions.length > 0 && text.length > 20) {
    // Build misconception catalog for LLM
    const miscCatalog = misconceptions.map((m, i) =>
      `[${i}] Мем: ${m.misconception_text} | Понятие: ${m.concept_name} | Тип: ${m.category}${m.correct_version ? ` | Правильно: ${m.correct_version}` : ""}${m.folk_term ? ` | Бытовой термин: ${m.folk_term}` : ""}`
    ).join("\n");

    const llmPrompt = `Ты — эксперт по выявлению подмен понятий (мемов) в текстах учеников.

Текст ученика:
"""
${text.slice(0, 2000)}
"""

Каталог известных мемов (подмен понятий):
${miscCatalog}

Задача: определи, какие мемы из каталога проявляются в тексте ученика.

Мем проявляется если:
- Ученик использует бытовую подмену вместо правильного термина (folk_substitution)
- Ученик применяет понятие неправильно (wrong_application)
- Ученик путает одно понятие с другим (wrong_concept)

Мем проявляется, ТОЛЬКО ЕСЛИ в тексте есть конкретная фраза или предложение, где
ученик буквально приравнивает себя к роли или делает вывод из такого приравнивания
(например: "я и есть моя роль", "без роли я никто", "потеря роли = потеря себя",
"я не могу представить себя без этой роли"). Простое упоминание "моя роль — X"
без такого явного приравнивания (например, "моя роль в проекте — технический лид,
я отвечаю за архитектуру") НЕ является проявлением мема — это нейтральное описание
обязанностей, а не философское утверждение о тождестве личности и роли. Тот же
принцип для остальных мемов каталога: ищи саму описанную ошибку по конкретной
цитате, не тематическое совпадение.

Перед ответом найди в тексте конкретную цитату, поддерживающую находку. Если такой
цитаты нет — мем не найден, даже если тема разговора касается того же понятия.

Ответь СТРОГО в JSON формате:
{"found": [0, 3, 7], "quotes": ["точная цитата из текста для каждого найденного"], "explanations": ["краткое пояснение для каждого найденного"]}

Если мемов не обнаружено: {"found": [], "quotes": [], "explanations": []}`;

    try {
      const llmResponse = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: llmPrompt }],
          temperature: 0.1,
          // 500 -> 1500: ответ теперь несёт quotes (дословные цитаты) вдобавок
          // к explanations - при нескольких находках старый лимит рисковал
          // обрезать JSON и уводить в substring-фолбэк (WP-7, code review).
          max_tokens: 1500,
          response_format: { type: "json_object" },
        }),
      });

      if (llmResponse.ok) {
        const llmData = (await llmResponse.json()) as {
          choices: { message: { content: string } }[];
        };
        const content = llmData.choices[0]?.message?.content || "{}";
        const parsed = JSON.parse(content) as { found: number[]; explanations: string[] };

        for (let i = 0; i < (parsed.found || []).length; i++) {
          const idx = parsed.found[i];
          if (idx >= 0 && idx < misconceptions.length) {
            const m = misconceptions[idx];
            foundMisconceptions.push({
              text: m.misconception_text as string,
              correct: m.correct_version as string | null,
              category: m.category as string,
              explanation: parsed.explanations?.[i] || undefined,
            });
          }
        }
      }
    } catch {
      // Fallback to simple string matching if LLM fails
      for (const m of misconceptions) {
        const miscText = (m.misconception_text as string).toLowerCase().replace(/[«»"]/g, "");
        if (miscText.length > 5 && textLower.includes(miscText.slice(0, 20).toLowerCase())) {
          foundMisconceptions.push({
            text: m.misconception_text as string,
            correct: m.correct_version as string | null,
            category: m.category as string,
          });
        }
      }
    }
  }

  // 5. Generate recommendations
  const coverage = topicConcepts.length > 0 ? matched.length / topicConcepts.length : 0;
  const recommendations: string[] = [];

  if (coverage < 0.3) {
    recommendations.push(`Покрытие понятий низкое (${Math.round(coverage * 100)}%). Проговорите больше понятий темы.`);
  }

  // Top 3 missed high-centrality concepts
  const topMissed = missed.slice(0, 3);
  for (const m of topMissed) {
    recommendations.push(`Проговорите «${m.name}» — важное понятие темы.`);
  }

  if (foundMisconceptions.length > 0) {
    recommendations.push(`Обнаружено ${foundMisconceptions.length} подмен понятий — проверьте определения.`);
  }

  if (edgeCoverage < 0.3 && matched.length >= 3) {
    recommendations.push("Понятия упомянуты, но слабо связаны между собой. Попробуйте объяснить связи.");
  }

  // 6. Update learner mastery (Ф5) — Bayesian update per matched concept.
  // The write runs inside withUserContext: the mastery table is under row-level security keyed
  // by app.user_id and the worker's role does not bypass it (WP-7 Ф188), so a write from the
  // plain connection is rejected. A failed write must not discard the analysis already computed.
  let masteryUpdated = false;
  if (userId && matched.length > 0) {
    const ALPHA = 0.3; // learning rate
    try {
      await withUserContext(activeDsn(env), userId, async (tx) => {
        for (const m of matched) {
          const conceptRow = topicConcepts.find((c) => c.code === m.code);
          if (!conceptRow) continue;

          // Bayesian update: M_new = M_old + α * (score - M_old)
          await tx`
            INSERT INTO ${tx.unsafe(masteryTable)}
              (user_id, concept_id, mastery, attempts, last_score, last_assessed_at)
            VALUES (${userId}, ${conceptRow.id}, ${ALPHA * m.score}, 1, ${m.score}, NOW())
            ON CONFLICT (user_id, concept_id) DO UPDATE SET
              mastery = ${tx.unsafe(masteryTable)}.mastery +
                ${ALPHA} * (${m.score} - ${tx.unsafe(masteryTable)}.mastery),
              attempts = ${tx.unsafe(masteryTable)}.attempts + 1,
              last_score = ${m.score},
              last_assessed_at = NOW(),
              updated_at = NOW()
          `;
        }
      });
      masteryUpdated = true;
    } catch (err) {
      console.error(JSON.stringify({ event: "mastery_update_failed", error: err instanceof Error ? err.message : String(err) }));
    }
  }

  return {
    topic: topic || domain || "all",
    total_concepts: topicConcepts.length,
    matched_concepts: matched.slice(0, 20),
    missed_concepts: missed.slice(0, 10),
    coverage: Math.round(coverage * 1000) / 1000,
    edge_coverage: Math.round(edgeCoverage * 1000) / 1000,
    misconceptions_found: foundMisconceptions,
    recommendations,
    mastery_updated: masteryUpdated,
  };
}

// --- WP-242 Ф8.4: graph-as-runtime-instrument ---
// SC: DP.SC.121 / Method: DP.METHOD.042

type GraphUsageEvent = {
  query_text_hash: string;
  query_text_prefix?: string | null;
  scenario?: string | null;
  agent_id?: string | null;
  user_id_hash?: string | null;
  tool_name: string;
  seed_concept_ids?: number[];
  retrieved_concept_ids?: number[];
  edge_types_used?: string[];
  traversal_depth?: number | null;
  stale_citation_count?: number;
  misconception_as_auth_count?: number;
  mode_b_active?: boolean;
  latency_ms: number;
  fallback_reason?: string | null;
};

// PII-safe нормализация: lowercase, trim, убрать последовательности похожие на email/tg-id
function normalizeQueryForHash(query: string): string {
  return query
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\w.+-]+@[\w.-]+/g, "[email]")
    .replace(/@[a-z0-9_]{3,}/g, "[handle]")
    .replace(/\b\d{6,}\b/g, "[num]")
    .trim();
}

function safeQueryPrefix(query: string, maxLen = 40): string {
  const normalized = normalizeQueryForHash(query);
  return normalized.length <= maxLen ? normalized : normalized.slice(0, maxLen);
}

async function logGraphUsageEvent(env: Env, ev: GraphUsageEvent): Promise<void> {
  // Fire-and-forget: observability не должна ломать ответ.
  // WP-268 Phase 2 cleanup: target = `health` БД (DB #8), таблица в схеме public.
  try {
    const sql = healthDb(env);
    await sql`
      INSERT INTO ${sql.unsafe(graphEventsTable)} (
        query_text_hash, query_text_prefix, scenario, agent_id, user_id_hash,
        tool_name, seed_concept_ids, retrieved_concept_ids, edge_types_used,
        traversal_depth, stale_citation_count, misconception_as_auth_count,
        mode_b_active, latency_ms, fallback_reason
      ) VALUES (
        ${ev.query_text_hash}, ${ev.query_text_prefix ?? null},
        ${ev.scenario ?? null}, ${ev.agent_id ?? null}, ${ev.user_id_hash ?? null},
        ${ev.tool_name},
        ${ev.seed_concept_ids ?? []}::bigint[],
        ${ev.retrieved_concept_ids ?? []}::bigint[],
        ${ev.edge_types_used ?? []}::text[],
        ${ev.traversal_depth ?? null},
        ${ev.stale_citation_count ?? 0},
        ${ev.misconception_as_auth_count ?? 0},
        ${ev.mode_b_active ?? false},
        ${ev.latency_ms},
        ${ev.fallback_reason ?? null}
      )
    `;
  } catch (err) {
    // Лог в stderr, но не бросаем — observability не должна влиять на SLA tool'а
    console.error("logGraphUsageEvent failed:", err instanceof Error ? err.message : err);
  }
}

type ConceptStatusSqlRow = {
  id: number;
  code: string | null;
  name: string;
  status: "active" | "deprecated" | "draft" | "superseded";
  misconception: boolean;
  superseded_by: number | null;
  superseded_by_code: string | null;
  superseded_by_name: string | null;
  level: string;
  domain: string | null;
  definition: string | null;
  name_en: string | null;
  name_en_status: string | null;
};

type ConceptStatusRow = Omit<ConceptStatusSqlRow, "name_en" | "name_en_status"> & NameEnFields;

async function getConceptStatus(
  env: Env,
  ref: { concept_id?: number; code?: string; name?: string }
): Promise<ConceptStatusRow | null> {
  const sql = db(env);

  // WP-604 Ф14-б (2026-10-19), allow-list since 2026-12-14 — same PLATFORM_ALLOWED_SOURCES
  // on knowledge_chunk, applied here to concept_graph.concepts (separate DB/schema,
  // not covered by Ф14's original patch). superseded_by must be re-derived from the
  // filtered `sb` join (not the raw c.superseded_by id) so a denied successor's id
  // isn't exposed even when its code/name are already hidden by the join condition.
  let lookup;
  let order = sql``;
  if (ref.concept_id) {
    lookup = sql`c.id = ${ref.concept_id}`;
  } else if (ref.code) {
    lookup = sql`c.code = ${ref.code}`;
  } else if (ref.name) {
    lookup = sql`LOWER(c.name) = LOWER(${ref.name})`;
    order = sql`ORDER BY c.status = 'active' DESC, c.id`;
  } else {
    return null;
  }

  const rows = await sql`
    SELECT c.id, c.code, c.name, c.status, c.misconception, sb.id AS superseded_by,
           sb.code AS superseded_by_code, sb.name AS superseded_by_name,
           c.level, c.domain, c.definition, c.name_en, c.name_en_status
    FROM ${sql.unsafe(conceptsTable)} c
    LEFT JOIN ${sql.unsafe(conceptsTable)} sb ON sb.id = c.superseded_by
      AND (sb.source_repo IS NULL OR sb.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
    WHERE ${lookup}
      AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
    ${order}
    LIMIT 1
  ` as ConceptStatusSqlRow[];

  const row = rows[0];
  return row ? attachNameEnFields(row) : null;
}

type ConceptSearchSqlRow = {
  id: number;
  code: string | null;
  name: string;
  level: string;
  domain: string | null;
  status: string;
  misconception: boolean;
  similarity: number;
  name_en: string | null;
  name_en_status: string | null;
};

type ConceptSearchHit = Omit<ConceptSearchSqlRow, "name_en" | "name_en_status"> & NameEnFields;

async function searchConceptByName(
  env: Env,
  name: string,
  opts: { limit?: number; include_inactive?: boolean } = {}
): Promise<ConceptSearchHit[]> {
  const sql = db(env);
  const limit = Math.min(opts.limit ?? 10, 50);

  const rows = await sql`
    SELECT c.id, c.code, c.name, c.level, c.domain, c.status, c.misconception,
           similarity(c.name, ${name}) AS similarity,
           c.name_en, c.name_en_status
    FROM ${sql.unsafe(conceptsTable)} c
    WHERE c.name % ${name}
      AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      ${opts.include_inactive ? sql`` : sql`AND c.status = 'active'`}
    ORDER BY similarity DESC, c.id
    LIMIT ${limit}
  ` as ConceptSearchSqlRow[];

  return rows.map((row) => attachNameEnFields(row));
}

type ExpandedNeighbor = {
  id: number;
  code: string | null;
  name: string;
  status: string;
  misconception: boolean;
  level: string;
  domain: string | null;
  edge_type: string;
  edge_weight: number;
  direction: "out" | "in";
  depth: number;
} & NameEnFields;

async function expandConcept(
  env: Env,
  seedIds: number[],
  opts: {
    edge_types?: string[];
    depth?: number;
    limit?: number;
    include_inactive?: boolean;
  } = {}
): Promise<{
  neighbors: ExpandedNeighbor[];
  edges_traversed: number;
  edge_types_seen: string[];
}> {
  const sql = db(env);
  const depth = Math.min(Math.max(opts.depth ?? 1, 1), 3);
  const limit = Math.min(opts.limit ?? 20, 100);
  const edgeTypes = opts.edge_types && opts.edge_types.length > 0
    ? opts.edge_types
    : ["specializes", "part_of", "related", "prerequisite"];

  const neighbors: ExpandedNeighbor[] = [];
  const seen = new Set<number>(seedIds);
  const edgeTypesSeen = new Set<string>();
  let frontier = [...seedIds];
  let edgesTraversed = 0;
  const traversedEdgeIds: number[] = [];

  for (let d = 1; d <= depth; d++) {
    if (frontier.length === 0) break;

    const rows = await sql`
      SELECT e.id AS edge_id,
             e.from_concept_id, e.to_concept_id,
             e.edge_type, e.weight,
             fc.id AS fc_id, fc.code AS fc_code, fc.name AS fc_name,
             fc.status AS fc_status, fc.misconception AS fc_misc,
             fc.level AS fc_level, fc.domain AS fc_domain,
             fc.name_en AS fc_name_en, fc.name_en_status AS fc_name_en_status,
             tc.id AS tc_id, tc.code AS tc_code, tc.name AS tc_name,
             tc.status AS tc_status, tc.misconception AS tc_misc,
             tc.level AS tc_level, tc.domain AS tc_domain,
             tc.name_en AS tc_name_en, tc.name_en_status AS tc_name_en_status
      FROM ${sql.unsafe(conceptEdgesTable)} e
      JOIN ${sql.unsafe(conceptsTable)} fc ON fc.id = e.from_concept_id
      JOIN ${sql.unsafe(conceptsTable)} tc ON tc.id = e.to_concept_id
      WHERE (e.from_concept_id = ANY(${frontier}::bigint[])
          OR e.to_concept_id = ANY(${frontier}::bigint[]))
        AND e.edge_type = ANY(${edgeTypes}::text[])
        AND (fc.source_repo IS NULL OR fc.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
        AND (tc.source_repo IS NULL OR tc.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
        ${opts.include_inactive ? sql`` : sql`AND fc.status = 'active' AND tc.status = 'active'`}
    ` as Array<{
      edge_id: number;
      from_concept_id: number;
      to_concept_id: number;
      edge_type: string;
      weight: number;
      fc_id: number; fc_code: string | null; fc_name: string; fc_status: string; fc_misc: boolean; fc_level: string; fc_domain: string | null;
      fc_name_en: string | null; fc_name_en_status: string | null;
      tc_id: number; tc_code: string | null; tc_name: string; tc_status: string; tc_misc: boolean; tc_level: string; tc_domain: string | null;
      tc_name_en: string | null; tc_name_en_status: string | null;
    }>;

    const nextFrontier: number[] = [];
    const frontierSet = new Set(frontier);

    for (const r of rows) {
      edgesTraversed++;
      edgeTypesSeen.add(r.edge_type);
      traversedEdgeIds.push(r.edge_id);

      const isFromInFrontier = frontierSet.has(r.from_concept_id);
      const otherId = isFromInFrontier ? r.to_concept_id : r.from_concept_id;

      if (seen.has(otherId)) continue;
      seen.add(otherId);

      const n: ExpandedNeighbor = isFromInFrontier
        ? {
            id: r.tc_id, code: r.tc_code, name: r.tc_name,
            status: r.tc_status, misconception: r.tc_misc,
            level: r.tc_level, domain: r.tc_domain,
            edge_type: r.edge_type, edge_weight: r.weight,
            direction: "out", depth: d,
            ...nameEnFields(r.tc_name_en, r.tc_name_en_status),
          }
        : {
            id: r.fc_id, code: r.fc_code, name: r.fc_name,
            status: r.fc_status, misconception: r.fc_misc,
            level: r.fc_level, domain: r.fc_domain,
            edge_type: r.edge_type, edge_weight: r.weight,
            direction: "in", depth: d,
            ...nameEnFields(r.fc_name_en, r.fc_name_en_status),
          };

      neighbors.push(n);
      nextFrontier.push(otherId);
    }

    frontier = nextFrontier;
    if (neighbors.length >= limit) break;
  }

  // Обновляем last_traversed_at на пройденных рёбрах (fire-and-forget)
  if (traversedEdgeIds.length > 0) {
    try {
      await sql`
        UPDATE ${sql.unsafe(conceptEdgesTable)}
        SET last_traversed_at = NOW()
        WHERE id = ANY(${traversedEdgeIds}::bigint[])
      `;
    } catch (err) {
      console.error("update last_traversed_at failed:", err instanceof Error ? err.message : err);
    }
  }

  // Сортировка: по глубине, затем по весу
  neighbors.sort((a, b) => a.depth - b.depth || b.edge_weight - a.edge_weight);

  return {
    neighbors: neighbors.slice(0, limit),
    edges_traversed: edgesTraversed,
    edge_types_seen: Array.from(edgeTypesSeen),
  };
}

// --- WP-338 Ф5: Artifact traversal (pack_traverse) ---

type TraversedNode = {
  id: number;
  code: string | null;
  name: string;
  level: string;
  domain: string | null;
  node_type: string;
  edge_type: string;
  edge_weight: number;
  depth: number;
};

async function expandArtifact(
  env: Env,
  seedCodes: string[],
  opts: {
    edge_types?: string[];
    depth?: number;
    limit?: number;
  } = {}
): Promise<{
  nodes: TraversedNode[];
  edges_traversed: number;
  edge_types_seen: string[];
}> {
  const sql = db(env);
  const depth = Math.min(Math.max(opts.depth ?? 2, 1), 3);
  const limit = Math.min(opts.limit ?? 20, 100);
  const edgeTypes = opts.edge_types && opts.edge_types.length > 0
    ? opts.edge_types
    : ["pack_cites", "pack_depends_on", "pack_extends", "pack_implements", "artifact_defines_concept"];

  // Resolve seed codes to ids
  const seedRows = await sql`
    SELECT id, code, name, level, domain, node_type
    FROM ${sql.unsafe(conceptsTable)}
    WHERE code = ANY(${seedCodes}::text[])
      AND node_type = 'artifact'
      AND (source_repo IS NULL OR source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
  ` as Array<{ id: number; code: string | null; name: string; level: string; domain: string | null; node_type: string }>;

  const seedIds = seedRows.map((r) => r.id);
  if (seedIds.length === 0) {
    return { nodes: [], edges_traversed: 0, edge_types_seen: [] };
  }

  const nodes: TraversedNode[] = [];
  const seen = new Set<number>(seedIds);
  const edgeTypesSeen = new Set<string>();
  let frontier = [...seedIds];
  let edgesTraversed = 0;

  for (let d = 1; d <= depth; d++) {
    if (frontier.length === 0) break;

    const rows = await sql`
      SELECT e.id AS edge_id,
             e.from_concept_id, e.to_concept_id,
             e.edge_type, e.weight,
             tc.id AS tc_id, tc.code AS tc_code, tc.name AS tc_name,
             tc.level AS tc_level, tc.domain AS tc_domain,
             tc.node_type AS tc_node_type
      FROM ${sql.unsafe(conceptEdgesTable)} e
      JOIN ${sql.unsafe(conceptsTable)} fc ON fc.id = e.from_concept_id
      JOIN ${sql.unsafe(conceptsTable)} tc ON tc.id = e.to_concept_id
      WHERE e.from_concept_id = ANY(${frontier}::bigint[])
        AND e.edge_type = ANY(${edgeTypes}::text[])
        AND fc.node_type = 'artifact'
        AND (fc.source_repo IS NULL OR fc.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
        AND (tc.source_repo IS NULL OR tc.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
    ` as Array<{
      edge_id: number;
      from_concept_id: number;
      to_concept_id: number;
      edge_type: string;
      weight: number;
      tc_id: number; tc_code: string | null; tc_name: string;
      tc_level: string; tc_domain: string | null; tc_node_type: string;
    }>;

    const nextFrontier: number[] = [];

    for (const r of rows) {
      edgesTraversed++;
      edgeTypesSeen.add(r.edge_type);

      if (seen.has(r.to_concept_id)) continue;
      seen.add(r.to_concept_id);

      nodes.push({
        id: r.tc_id,
        code: r.tc_code,
        name: r.tc_name,
        level: r.tc_level,
        domain: r.tc_domain,
        node_type: r.tc_node_type,
        edge_type: r.edge_type,
        edge_weight: r.weight,
        depth: d,
      });
      nextFrontier.push(r.to_concept_id);
    }

    frontier = nextFrontier;
    if (nodes.length >= limit) break;
  }

  nodes.sort((a, b) => a.depth - b.depth || b.edge_weight - a.edge_weight);
  return {
    nodes: nodes.slice(0, limit),
    edges_traversed: edgesTraversed,
    edge_types_seen: Array.from(edgeTypesSeen),
  };
}

// --- WP-208: graph_stats ---

/**
 * One page of active concepts by ascending id (see concept-list.ts). Fetches limit + 1 rows to
 * learn whether a next page exists. The deny-list condition is the same as in getConceptStatus.
 */
async function listConcepts(env: Env, afterId: number, limit: number) {
  const sql = db(env);
  const rows = await sql`
    SELECT c.id, c.code, c.name, c.name_ru, c.level, c.domain, c.status, c.name_en, c.name_en_status
    FROM ${sql.unsafe(conceptsTable)} c
    WHERE c.status = 'active'
      AND c.id > ${afterId}
      AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
    ORDER BY c.id
    LIMIT ${limit + 1}
  ` as ConceptListSqlRow[];
  const [clock] = await sql`SELECT NOW() AS as_of` as { as_of: unknown }[];
  return buildConceptListPage(rows, limit, clock?.as_of);
}

async function getGraphStats(env: Env) {
  return withUserContext(activeDsn(env), null, async (sql) => {
    // Publishable English names among active concepts. The blank-character set is the same
    // string nameEnFields uses, so this count equals the per-concept name_en_publishable flags.
    // NOW() is the transaction start: as_of describes this query (concepts and the name_en counts).
    // The "hidden" counts are the concepts the closed-source deny-list keeps out of every concept
    // tool: a snapshot taken through the gateway has (concepts - hidden) rows, and its publishable
    // rows equal name_en_publishable_count - name_en_publishable_hidden_count.
    const [conceptCount] = await sql`
      WITH active AS (
        SELECT
          (name_en IS NOT NULL
            AND btrim(name_en, ${NAME_EN_BLANK_CHARS}) <> ''
            AND name_en_status = ${NAME_EN_PUBLISHABLE_STATUS}) AS publishable,
          (source_repo IS NOT NULL AND NOT (source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))) AS hidden
        FROM ${sql.unsafe(conceptsTable)}
        WHERE status = 'active'
      )
      SELECT
        COUNT(*)::int AS cnt,
        (COUNT(*) FILTER (WHERE publishable))::int AS name_en_publishable_count,
        (COUNT(*) FILTER (WHERE hidden))::int AS hidden_by_closed_sources_count,
        (COUNT(*) FILTER (WHERE hidden AND publishable))::int AS name_en_publishable_hidden_count,
        NOW() AS as_of
      FROM active
    `;
    const [edgeCount] = await sql`SELECT COUNT(*)::int AS cnt FROM ${sql.unsafe(conceptEdgesTable)}`;
    const [miscCount] = await sql`SELECT COUNT(*)::int AS cnt FROM ${sql.unsafe(misconceptionsTable)}`;

    const byLevel = await sql`
      SELECT level, COUNT(*)::int AS cnt
      FROM ${sql.unsafe(conceptsTable)} WHERE status = 'active'
      GROUP BY level ORDER BY cnt DESC
    `;

    const byEdgeType = await sql`
      SELECT edge_type, COUNT(*)::int AS cnt
      FROM ${sql.unsafe(conceptEdgesTable)}
      GROUP BY edge_type ORDER BY cnt DESC
    `;

    // WP-604 Ф14-б: orphans/suspicious_edges/top_central return concept
    // code/name individually (not just counts) — same deny-list as the other
    // concept-graph reads above.
    const orphans = await sql`
      SELECT c.code, c.name, c.level
      FROM ${sql.unsafe(conceptsTable)} c
      LEFT JOIN ${sql.unsafe(conceptEdgesTable)} e1 ON e1.from_concept_id = c.id
      LEFT JOIN ${sql.unsafe(conceptEdgesTable)} e2 ON e2.to_concept_id = c.id
      WHERE c.status = 'active' AND e1.id IS NULL AND e2.id IS NULL
        AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      LIMIT 20
    `;

    // Suspicious edges (АрхГейт L2.2 mitigation)
    const suspiciousEdges = await sql`
      SELECT c1.code AS from_code, c1.name AS from_name,
             c2.code AS to_code, c2.name AS to_name,
             e.weight, e.weight_source
      FROM ${sql.unsafe(conceptEdgesTable)} e
      JOIN ${sql.unsafe(conceptsTable)} c1 ON c1.id = e.from_concept_id
      JOIN ${sql.unsafe(conceptsTable)} c2 ON c2.id = e.to_concept_id
      WHERE e.edge_type = 'specializes'
        AND e.weight_source = 'embedding'
        AND (c1.source_repo IS NULL OR c1.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
        AND (c2.source_repo IS NULL OR c2.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
        AND e.weight < 0.8
      LIMIT 20
    `;

    const topCentral = await sql`
      SELECT c.code, c.name, COUNT(*)::int AS connections
      FROM ${sql.unsafe(conceptsTable)} c
      LEFT JOIN ${sql.unsafe(conceptEdgesTable)} e ON e.from_concept_id = c.id OR e.to_concept_id = c.id
      WHERE c.status = 'active'
        AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      GROUP BY c.id, c.code, c.name
      ORDER BY connections DESC
      LIMIT 10
    `;

    return {
      concepts: conceptCount.cnt,
      edges: edgeCount.cnt,
      misconceptions: miscCount.cnt,
      by_level: byLevel,
      by_edge_type: byEdgeType,
      orphans: orphans.length > 0 ? orphans : "none",
      suspicious_edges: suspiciousEdges.length > 0 ? suspiciousEdges : "none",
      top_central: topCentral,
      name_en_publishable_count: conceptCount.name_en_publishable_count,
      name_en_publishable_share: nameEnPublishableShare(Number(conceptCount.name_en_publishable_count), Number(conceptCount.cnt)),
      hidden_by_closed_sources_count: conceptCount.hidden_by_closed_sources_count,
      name_en_publishable_hidden_count: conceptCount.name_en_publishable_hidden_count,
      as_of: nameEnAsOf(conceptCount.as_of),
    };
  });
}

// --- WP-208 Ф5: learner_progress ---

async function getLearnerProgress(env: Env, userId: string, domain: string | undefined) {
  return withUserContext(activeDsn(env), userId, async (sql) => {
    // Overall stats
    const [totalConcepts] = await sql<{ cnt: number }>`
      SELECT COUNT(*)::int AS cnt FROM ${sql.unsafe(conceptsTable)}
      WHERE status = 'active' AND (${domain}::text IS NULL OR domain = ${domain})
    `;
    const [masteredCount] = await sql<{ cnt: number }>`
      SELECT COUNT(*)::int AS cnt FROM ${sql.unsafe(masteryTable)} lm
      JOIN ${sql.unsafe(conceptsTable)} c ON c.id = lm.concept_id
      WHERE lm.user_id = ${userId} AND lm.mastery >= 0.5
        AND (${domain}::text IS NULL OR c.domain = ${domain})
    `;
    const [totalAttempts] = await sql<{ cnt: number }>`
      SELECT COALESCE(SUM(attempts), 0)::int AS cnt FROM ${sql.unsafe(masteryTable)}
      WHERE user_id = ${userId}
    `;

    // Per-domain breakdown
    const byDomain = await sql`
      SELECT c.domain,
             COUNT(DISTINCT c.id)::int AS total_concepts,
             COUNT(DISTINCT lm.concept_id) FILTER (WHERE lm.mastery >= 0.5)::int AS mastered,
             ROUND(AVG(lm.mastery)::numeric, 2) AS avg_mastery
      FROM ${sql.unsafe(conceptsTable)} c
      LEFT JOIN ${sql.unsafe(masteryTable)} lm
        ON lm.concept_id = c.id AND lm.user_id = ${userId}
      WHERE c.status = 'active' AND c.domain IS NOT NULL
        AND (${domain}::text IS NULL OR c.domain = ${domain})
      GROUP BY c.domain
      ORDER BY total_concepts DESC
    `;

    // Top mastered concepts. WP-604 Ф14-б: user_id scopes the mastery row, not
    // visibility of the underlying concept — same deny-list as the rest of
    // concept_graph.
    const topMastered = await sql`
      SELECT c.code, c.name, c.level, lm.mastery, lm.attempts, lm.last_assessed_at
      FROM ${sql.unsafe(masteryTable)} lm
      JOIN ${sql.unsafe(conceptsTable)} c ON c.id = lm.concept_id
      WHERE lm.user_id = ${userId}
        AND (${domain}::text IS NULL OR c.domain = ${domain})
        AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      ORDER BY lm.mastery DESC
      LIMIT 10
    `;

    // Weakest concepts (assessed but low mastery)
    const weakest = await sql`
      SELECT c.code, c.name, c.level, lm.mastery, lm.attempts
      FROM ${sql.unsafe(masteryTable)} lm
      JOIN ${sql.unsafe(conceptsTable)} c ON c.id = lm.concept_id
      WHERE lm.user_id = ${userId} AND lm.mastery < 0.5 AND lm.attempts >= 1
        AND (${domain}::text IS NULL OR c.domain = ${domain})
        AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      ORDER BY lm.mastery ASC
      LIMIT 10
    `;

    // Recommended next concepts (high centrality, not yet assessed)
    const recommended = await sql`
      SELECT c.code, c.name, c.level, c.domain,
             COUNT(e.id)::int AS connections
      FROM ${sql.unsafe(conceptsTable)} c
      LEFT JOIN ${sql.unsafe(conceptEdgesTable)} e ON e.from_concept_id = c.id OR e.to_concept_id = c.id
      LEFT JOIN ${sql.unsafe(masteryTable)} lm ON lm.concept_id = c.id AND lm.user_id = ${userId}
      WHERE c.status = 'active' AND lm.id IS NULL
        AND c.level IN ('guide', 'pack')
        AND (${domain}::text IS NULL OR c.domain = ${domain})
        AND (c.source_repo IS NULL OR c.source_repo = ANY(${PLATFORM_ALLOWED_SOURCES_PARAM}::text[]))
      GROUP BY c.id, c.code, c.name, c.level, c.domain
      ORDER BY connections DESC
      LIMIT 5
    `;

    return {
      user_id: userId,
      domain: domain || "all",
      total_concepts: totalConcepts.cnt,
      mastered: masteredCount.cnt,
      coverage: totalConcepts.cnt > 0 ? Math.round(masteredCount.cnt / totalConcepts.cnt * 1000) / 1000 : 0,
      total_attempts: totalAttempts.cnt,
      by_domain: byDomain,
      top_mastered: topMastered,
      weakest: weakest,
      recommended_next: recommended,
    };
  });
}

// --- MCP tool definitions ---

export const TOOLS = [
  {
    name: "resolve_document",
    description:
      "Resolve a code-and-title course reference, human title, or filename to canonical whole-document paths. A bare course code is not sufficient. Returns compact metadata only; call get_document with the selected filename/source next.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 1000, description: "Code-and-title course reference, document title, or filename" },
        source: { type: "string", maxLength: 512, description: "Optional exact source name" },
        limit: { type: "number", minimum: 2, maximum: 5, description: "Maximum matches (default: 3, max: 5)" },
      },
      required: ["query"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "search",
    description:
      "Hybrid search across knowledge base documents with LLM reranking. Searches Pack entities, guides, and DS knowledge. Uses keyword search for entity codes (e.g. DP.AGENT.001) and semantic vector search with LLM reranking for natural language queries. Returns compact content excerpts and parent metadata; use get_document for full text.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text" },
        source: {
          type: "string",
          description: "Filter by specific source (e.g., 'PACK-digital-platform')",
        },
        source_type: {
          type: "string",
          enum: ["pack", "guides", "ds", "content"],
          description: "Filter by source type: pack (domain knowledge), guides (educational), ds (processes), content (posts/articles)",
        },
        exclude_sources: {
          type: "array",
          items: { type: "string" },
          description: "Sources never returned, e.g. ['docs-courses']. The semantic search filters them inside its query; the keyword search drops them from its candidates, so it may return fewer results than limit, or none.",
        },
        limit: { type: "number", minimum: 1, maximum: 20, description: "Maximum number of results (default: 5, max: 20)" },
      },
      required: ["query"],
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_document",
    description:
      "Get a specific document by filename, or extract its heading structure (table of contents). To read one identified level-2 section whole, pass pattern_id instead of filename; optionally pass source to search only that platform source. The answer is JSON {pattern_id, title, source, filename, revision, total_chars, offset, complete, next_cursor?, content}; while complete is false, call again with the same pattern_id and cursor: next_cursor. Use format=headings to see the outline without reading the full content. For a personal-source document you intend to edit and write back, pass include_sha: true — the returned sha is what write's expected_sha needs to detect a concurrent edit. To read a PRIOR version instead of the current one, pass ref (a commit sha from personal_history, or any git ref GitHub accepts) — this implies a live read the same way include_sha does.",
    inputSchema: {
      type: "object",
      properties: {
        filename: { type: "string", description: "Document filename (relative path). Required unless pattern_id is given; with pattern_id it only picks a file when the id is ambiguous." },
        source: { type: "string", description: "Source name to disambiguate a document, or to restrict a pattern_id read to one platform source. A team repository is named owner/repo and needs no connect_source call first." },
        pattern_id: { type: "string", maxLength: 64, description: "Platform reads only: the id of one identified level-2 section. Matched exactly: A.1 never returns A.1.1 or A.10. Returns the text from the section heading to the next level-2 heading, in pages of up to 40000 characters cut at paragraph boundaries. Errors: pattern_not_found (with nearest ids), pattern_ambiguous (pass source or filename), pattern_id_source_unsupported (source outside the platform allowlist). Not combinable with format=headings." },
        cursor: { type: "string", maxLength: 1024, description: "Platform pattern reads only: next_cursor from the previous pattern_id page, passed with the same pattern_id. On revision_changed the file was re-indexed: discard the pages and start again without cursor." },
        format: {
          type: "string",
          enum: ["full", "headings"],
          description: "Output format: full (default) returns document content, headings returns h1-h6 outline",
        },
        include_sha: { type: "boolean", description: "Personal sources only: read the live version straight from GitHub (not the search index). The response is then a JSON object {filename, source, sha, content} — use its sha as write's expected_sha. Set true whenever you intend to edit and write this document back. If the document is not in the index yet, pass source explicitly. Not combinable with format=headings." },
        ref: { type: "string", minLength: 1, description: "Personal sources only (WP-7 Ф176): a git ref (commit sha, branch or tag) to read that specific version instead of the current one — e.g. a sha from personal_history, or current_sha returned by a failed write. Forces a live GitHub read, same as include_sha. Not combinable with format=headings." },
      },
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_sources",
    description: "List all available knowledge sources with document counts",
    inputSchema: {
      type: "object",
      properties: {
        source_type: {
          type: "string",
          enum: ["pack", "guides", "ds"],
          description: "Filter by source type",
        },
      },
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_documents",
    description:
      "List documents (files) within a knowledge source. Returns filenames with GitHub links. Use to discover the structure of a guide, Pack, or DS source before retrieving specific documents.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Source name to list documents from (e.g., 'PACK-digital-platform', 'FMT-exocortex-template'). If omitted, lists across all visible sources.",
        },
        source_type: {
          type: "string",
          enum: ["pack", "guides", "ds", "content"],
          description: "Filter by source type",
        },
        limit: { type: "number", description: "Maximum number of documents (default: 100)" },
      },
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_path",
    description:
      "Navigate the directory structure of a knowledge source in one call (path_prefix + depth), instead of many semantic searches. Returns a mix of file and dir entries; dir entries collapse everything deeper than depth. File titles are extracted from the document's first H1 heading (not always present). Only sees content that has been indexed — not a live filesystem/git listing.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Source name to navigate (e.g., 'PACK-digital-platform'). If omitted, navigates across all visible sources.",
        },
        path_prefix: {
          type: "string",
          description: "Only return entries under this path prefix (e.g., 'digital-platform/02-domain-entities/'). Omit for the source root.",
        },
        depth: {
          type: "number",
          description: "How many path segments below path_prefix to expand before collapsing into a dir entry (default: 1).",
        },
      },
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },

  {
    name: "feedback",
    description:
      "Record helpfulness feedback for a retrieved document. Call after using a search result to signal whether it was actually helpful. This data improves future retrieval quality.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: { type: "number", description: "ID of the document from search results" },
        query: { type: "string", description: "Original search query that returned this document" },
        helpfulness: { type: "boolean", description: "true if document was helpful, false otherwise" },
        observation_id: { type: "string", description: "Optional observation_id from the exact search result; binds feedback to that returned snapshot. If not yet persisted, retry." },
        cited: { type: "boolean", description: "Whether this returned fragment was cited in the answer; omit when unknown. Independent of helpfulness." },
      },
      required: ["document_id", "query", "helpfulness"],
    },
  },
  {
    name: "feedback_stats",
    description:
      "Analytics: top documents by helpfulness feedback over a period. Shows which documents are actually used by agents.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", description: "Period in days (default: 30)" },
        limit: { type: "number", description: "Max results (default: 20)" },
      },
    },
  },
  {
    name: "analyze_verbalization",
    description:
      "Анализирует текст пользователя (ДЗ, эссе, проговаривание) на предмет использования понятий из графа знаний. Возвращает: покрытие понятий, пропущенные ключевые понятия, связность, обнаруженные мемы/подмены, рекомендации. Используй для оценки качества проговаривания или письменной работы.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Текст пользователя для анализа (ДЗ, эссе, проговаривание)" },
        topic: { type: "string", description: "Тема/раздел для сравнения (например, 'Роли и мастерство', 'Собранность'). Если не указано — анализ по всему графу" },
        domain: { type: "string", description: "Фильтр по домену: MIM, DP, PD, ECO и т.д." },
        level: { type: "string", enum: ["zp", "fpf", "pack", "guide", "course"], description: "Фильтр по уровню иерархии знаний" },
        user_id: { type: "string", description: "Ory user UUID — если передан, обновляет mastery ученика по результатам анализа" },
      },
      required: ["text"],
    },
  },
  {
    name: "graph_stats",
    description:
      "Статистика графа понятий: количество понятий по уровням, связи по типам, orphan-понятия (без связей), подозрительные edges для ревью, топ-10 центральных понятий. Доля английских имён, которые можно публиковать: name_en_publishable_count, name_en_publishable_share (от числа активных понятий) и as_of - время запроса, по которому посчитаны concepts и эти два поля; остальные счётчики читаются отдельными запросами. Сколько активных понятий скрыто закрытым списком источников и ни в одном инструменте понятий не видно: hidden_by_closed_sources_count, из них с публикуемым английским именем: name_en_publishable_hidden_count. Снимок через шлюз содержит concepts - hidden_by_closed_sources_count строк.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "learner_progress",
    description:
      "Прогресс ученика по освоению понятий: общее покрытие, разбивка по доменам, топ освоенных, слабые места, рекомендации что учить дальше. Данные обновляются при каждом вызове analyze_verbalization с user_id.",
    inputSchema: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Ory user UUID" },
        domain: { type: "string", description: "Фильтр по домену (MIM, PD, DP и т.д.)" },
      },
      required: ["user_id"],
    },
  },
  {
    name: CONCEPT_LIST_TOOL,
    description:
      "Только для сервисных ключей платформы (X-IWE-Service-Auth). Постраничная выгрузка всех видимых активных понятий графа по возрастанию id: id, code, name (русское имя: name_ru из шапки карточки, если задано, иначе name), level, domain, status и четыре поля английского имени (name_en, name_en_status_raw, name_en_publishable, name_en_publishable_rules_version). Закрытые источники не отдаются. Ответ: {as_of, rows, next_after_id}; next_after_id передать как after_id в следующем вызове, null - страниц больше нет. Сверка полноты: число строк за весь обход равно concepts минус hidden_by_closed_sources_count из graph_stats на тот же момент.",
    inputSchema: {
      type: "object",
      properties: {
        after_id: { type: "integer", minimum: 0, description: "Курсор: вернуть понятия с id больше этого. По умолчанию 0." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Размер страницы, по умолчанию 200, максимум 500." },
      },
    },
  },
  {
    name: "concept_status",
    description:
      "Возвращает статус концепта (active/deprecated/draft/superseded), признак misconception, и ссылку superseded_by, если концепт заменён новым. Используй перед тем как цитировать концепт в ответе, чтобы соответствовать DP.SC.121 mode (a) — не ссылаться на устаревшие/заблуждения. На найденном понятии также отдаёт английское имя: name_en, name_en_status_raw, name_en_publishable, name_en_publishable_rules_version. Нет строки в графе — {not_found: true}, без выдуманной строки.",
    inputSchema: {
      type: "object",
      properties: {
        concept_id: { type: "number", description: "id концепта (priority 1)" },
        code: { type: "string", description: "code концепта, например 'DP.SC.121' или 'MIM.FMT.001'" },
        name: { type: "string", description: "имя концепта (поиск exact lowercase)" },
      },
    },
  },
  {
    name: "concept_search_by_name",
    description:
      "Fuzzy-поиск концепта по имени (trigram). Для сценариев: (1) разрешить естественное имя в id; (2) проверить наличие концепта перед цитированием. Возвращает top-N с similarity, status, misconception. Отличается от 'search' тем, что работает только по полю name графа, а не по embed'ам документов. На каждом найденном понятии также name_en, name_en_status_raw, name_en_publishable, name_en_publishable_rules_version.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Имя концепта для поиска (подстрока ок)" },
        limit: { type: "number", description: "Макс. результатов (default: 10, max: 50)" },
        include_inactive: { type: "boolean", description: "Включать deprecated/superseded (default: false)" },
      },
      required: ["name"],
    },
  },
  {
    name: "concept_expand",
    description:
      "BFS-обход графа от seed-концептов: возвращает соседей через рёбра specializes/part_of/related/prerequisite. Используй когда пользователь задал термин и тебе нужны связанные понятия для развёрнутого ответа (DP.METHOD.042 сценарии: определение, Pack-обучение, онтологические ответы). Автоматически фильтрует deprecated/superseded в выдаче. Обновляет last_traversed_at на пройденных рёбрах. На каждом соседе также name_en, name_en_status_raw, name_en_publishable, name_en_publishable_rules_version.",
    inputSchema: {
      type: "object",
      properties: {
        concept_id: { type: "number", description: "id seed-концепта (альтернатива concept_ids/code)" },
        concept_ids: { type: "array", items: { type: "number" }, description: "Массив seed id (BFS из нескольких точек)" },
        code: { type: "string", description: "code seed-концепта, напр. 'DP.SC.121'" },
        edge_types: {
          type: "array",
          items: { type: "string", enum: ["specializes", "part_of", "related", "prerequisite", "contradicts"] },
          description: "Какие типы рёбер обходить. Default: specializes+part_of+related+prerequisite",
        },
        depth: { type: "number", description: "Глубина BFS (1-3, default 1)" },
        limit: { type: "number", description: "Макс. соседей в ответе (default 20, max 100)" },
        scenario: {
          type: "string",
          enum: ["claude-code", "pack-author", "portnoy", "ocenshik", "navigator", "learning-trajectory"],
          description: "Сценарий использования (для observability)",
        },
      },
    },
  },
  {
    name: "pack_traverse",
    description:
      "BFS-обход графа от seed-artifact'ов (Pack-файлов): возвращает достигнутые узлы через рёбра pack_cites/pack_depends_on/pack_extends/pack_implements/artifact_defines_concept. Используй для кросс-Pack запросов: 'покажи все произведения, которые меняют культуру' → обход от SA.D.001 через pack_cites + artifact_defines_concept. Стартует только от artifact-узлов (node_type='artifact').",
    inputSchema: {
      type: "object",
      properties: {
        seed_codes: {
          type: "array",
          items: { type: "string" },
          description: "Массив seed artifact codes, напр. ['PACK-systems-art/pack/SA.D.001.md']",
        },
        edge_types: {
          type: "array",
          items: {
            type: "string",
            enum: ["pack_cites", "pack_depends_on", "pack_extends", "pack_implements", "artifact_defines_concept"],
          },
          description: "Какие типы рёбер обходить. Default: все pack_* + artifact_defines_concept",
        },
        depth: { type: "number", description: "Глубина BFS (1-3, default 2)" },
        limit: { type: "number", description: "Макс. узлов в ответе (default 20, max 100)" },
      },
      required: ["seed_codes"],
    },
  },
  {
    name: "load_skill",
    description:
      "Load an IWE skill (SKILL.md) from the FMT-exocortex-template repository. Use when the user asks to load a skill by name, e.g. 'load skill day-open' or 'загрузи скилл week-close'. Returns the full SKILL.md content.",
    inputSchema: {
      type: "object",
      properties: {
        skill_name: { type: "string", description: "Skill name, e.g. 'day-open', 'week-close', 'apply-captures'" },
      },
      required: ["skill_name"],
    },
  },
];

// WP-7 F183: in private mode these public tools have no personal implementation
// (the personal DB has no platform knowledge.* tables) and failed with a raw
// Postgres error, verbatim the user's complaint. They are withdrawn as an
// unsupported personal contract: use the public-mode feedback for platform
// documents. load_skill is deliberately NOT in the set: the gateway builds
// personal_* from the backend tools/list, so hiding it would drop
// personal_load_skill (WP-560 F10/F11).
export const PUBLIC_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "resolve_document",
  "feedback",
  "feedback_stats",
]);

// WP-7 F186: withdrawn from the MCP surface in every mode. reindex_source ran a full
// platform (L2) reindex without any sign-in. A call without an explicit file list, dry_run
// included, spends the shared GitHub quota to list the source; a real run also reads every
// file from GitHub and spends the shared embedding key (changed files only). Concurrent
// runs (delete, then insert per file, no transaction or single-flight) can leave a stale
// or partial index. Platform sources are reindexed by the secret-protected POST /reindex route
// and the scheduled job; personal sources use the private-mode "reindex" tool. The
// refusal comes first in tools/call, before mode handling, so it does not depend on
// userId, headers or arguments. Not to be confused with PUBLIC_ONLY_TOOL_NAMES,
// which hides tools in private mode only.
export const WITHDRAWN_TOOL_MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    "reindex_source",
    'Tool "reindex_source" is withdrawn: platform sources are reindexed by the secret-protected /reindex route ' +
      'and the scheduled job; personal sources use the private-mode "reindex" tool',
  ],
]);

// Private-only tools (WP-410 срез-2b) — only surfaced in tools/list when MCP_MODE=private.
// Ported from personal-knowledge-mcp/src/index.ts getTools() write/propose_capture entries.
// No per-user `source` enum here (unlike the original getTools(ctx)): knowledge-mcp's tool
// list is a static const, not rebuilt per-request; source is validated at runtime instead
// (isToolAllowedInMode + ctx.sourceNames check in the handler) — same enforcement, no schema hint.
export const PRIVATE_TOOLS = [
  {
    name: "write",
    description: "Write a file to a personal knowledge repo via GitHub. Existing files and new ordinary/service Markdown are supported; search indexing is triggered asynchronously by the push and is NOT confirmed in the result (indexing.status: async) — this is expected and needs no follow-up call. When editing an existing file (not creating a new one), always pass expected_sha from a prior get_document(include_sha: true) call — without it, the write is refused with reason: sha_required rather than overwriting an unknown current version (WP-7 Ф99). A new publication-like file (frontmatter type: post or a channel filename) under TserenTserenov/DS-Knowledge-Index-Tseren docs/ is server-blocked: create its canonical draft with new_post(scaffold), then edit the returned existing paths with expected_sha. Local shell clients may use scripts/new-post.py with a validated shared reservation. To edit an EXISTING file without resending the rest of it, use mode:'append' (add to the end) or mode:'str_replace' (change one exact piece) instead of reading the whole file and rewriting it yourself (WP-7 Ф204).",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Target repo (source name)" },
        path: { type: "string", description: "File path relative to repo root (e.g. 'notes/my-note.md')" },
        content: { type: "string", description: "Required for mode:'replace' (default): the file's full content. Required for mode:'append': just the fragment to add at the end — never resend the rest of the file. Must be omitted for mode:'str_replace', which uses old_string/new_string instead." },
        mode: { type: "string", enum: ["replace", "append", "str_replace", "note", "note_undo"], description: "'note' / 'note_undo' (WP-262 F4): a quick note to the person's own notes inbox — the service picks the file (note_inbox), builds the block and inserts it under the header; pass operation_id and text only, never source/path/content. A repeat with the same operation_id never writes twice; outcome is done | in_progress | unknown (the write may or may not have landed — tell the person to check the inbox, do not resend) | failed | consent_revoked | not_configured. 'note_undo' removes that note by operation_id. 'replace' (default): content is the whole file, as today. 'append' (WP-7 Ф204): content is a fragment added after the current end of an EXISTING file. The join is normalised, not byte-wise: trailing line breaks of the file and leading line breaks of the fragment are removed and exactly one line break (CRLF if the file mostly uses CRLF, otherwise LF) is put between them, so append never inserts a blank line; a file that is empty or only line breaks is replaced by the fragment. To insert a blank line or exact bytes use str_replace with a unique anchor, or replace. 'str_replace' (WP-7 Ф204): old_string/new_string replace one exact piece of an EXISTING file. append/str_replace both require expected_sha and an already-existing file; the server reads the current file and writes the result in one commit — you never read or resend the rest of it. Not for creating new files." },
        old_string: { type: "string", minLength: 1, description: "mode:'str_replace' only. The exact text to replace — must occur in the current file's content EXACTLY ONCE (byte-for-byte, including whitespace and line endings). Zero matches: error fragment_not_found. Two or more: error fragment_ambiguous with every match's line number — add surrounding lines to old_string until it is unique, do not guess which one was meant." },
        new_string: { type: "string", description: "mode:'str_replace' only. Replaces the single old_string match verbatim — no line-break or whitespace normalization is applied to either string." },
        dry_run: { type: "boolean", description: "mode:'str_replace' only. true: run every check (expected_sha, uniqueness) and report the result (matching_lines) WITHOUT writing anything — use to confirm old_string is unique before committing to the real call. Never retries even with on_conflict:'retry' (default false)." },
        on_conflict: { type: "string", enum: ["fail", "retry"], description: "mode:'append'/'str_replace' only. 'fail' (default): a concurrent edit since expected_sha was read is reported as version_mismatch, nothing is written — re-read and retry yourself. 'retry': the server re-reads the current file and tries again, up to 3 times. For append this is always safe (appending never overwrites someone else's edit, both survive). For str_replace it is safe only when old_string is STILL the sole match in the freshly re-read content — if someone else's edit broke that, retry stops and reports fragment_not_found/fragment_ambiguous instead of guessing. Ignored for mode:'replace'." },
        operation_id: { type: "string", minLength: 1, maxLength: 128, description: "mode:'append'/'str_replace' only (ignored by dry_run). An id you generate once per logical edit and send on every retry of that SAME call (e.g. after a dropped response). If a prior call with this id already committed, you get that same result back (idempotent_replay: true) instead of the edit being applied a second time. Best-effort (checked against the last 10 commits on the path): a retry sent before the earlier call's commit becomes visible, or after 10+ other commits landed on the same path meanwhile, can still duplicate the edit — do not rely on this alone for a file multiple agents write to concurrently. Reuse across different edits defeats this — generate a new one each time you decide to make a new edit." },
        text: { type: "string", description: "mode:'note' only. The note text as the person wrote or dictated it (up to 8000 characters)." },
        source_label: { type: "string", enum: ["голос", "Siri"], description: "mode:'note' only. How the note was entered when not typed; shown next to the note time." },
        time_zone: { type: "string", description: "mode:'note' only. IANA zone for the note time shown in the file; default Europe/Moscow." },
        expected_sha: { type: "string", pattern: "^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$", description: "sha from get_document(include_sha: true). Required whenever the path already exists — omitting it there is refused with reason: sha_required (not a silent overwrite); required unconditionally for mode:'append'/'str_replace'. If the file changed since you read it, the write is refused with reason: version_mismatch instead (on_conflict:'retry' resolves this itself instead of refusing, where safe — see on_conflict). Omit only when creating a brand-new file with mode:'replace' (never pass an empty string)." },
      },
      // source/path are required by every mode except note/note_undo; the handler checks per mode.
      required: [],
    },
  },
  {
    // WP-262 F4 stage 2: the person's notes inbox and their standing consent to append to it.
    name: "note_inbox",
    description: "The person's quick-notes inbox (WP-262 F4). action:'get' — current setting. action:'set' — source, path (a Markdown file inside a connected source) and enabled; with enabled:true the service first checks that it can write there (and that expected_repository / expected_branch / expected_path match, when given) and answers not_ready without saving if not; enabled:true means the person explicitly turned on platform-written notes, enabled:false revokes it (new notes and retries are refused, undo keeps working). Call 'set' only on the person's own explicit action, never on your own initiative. action:'revoke' — switch the current inbox off: no other arguments, no subscription needed, works even when the source is no longer connected. action:'status' — readiness to write (configured, enabled, source connected, write access, optional expected_branch equals the repository default branch).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "status", "revoke"] },
        source: { type: "string", description: "action:'set' only. A connected source name." },
        path: { type: "string", description: "action:'set' only. Markdown file of the inbox, e.g. inbox/fleeting-notes.md." },
        enabled: { type: "boolean", description: "action:'set' only. The person's own choice: true = append notes, false = revoked." },
        expected_repository: { type: "string", description: "'set' with enabled:true and 'status'. owner/repo the window used so far." },
        expected_branch: { type: "string", description: "'set' with enabled:true and 'status'. Branch the window used so far; it must be the default branch." },
        expected_path: { type: "string", description: "'set' with enabled:true and 'status'. Path of the inbox file from the repository root, as the window used so far." },
      },
      required: ["action"],
    },
  },
  {
    // WP-7 Ф176: recovery path after an accidental overwrite (missing expected_sha used to
    // silently overwrite before Ф99; sha_required stops the write now, but a version already
    // lost to the old warn-mode behavior — or to a version_mismatch retry the caller answered
    // wrong — still needed a way back). List candidate shas here, then read one back with
    // get_document(ref: sha).
    name: "history",
    description: "List recent commits for one file's path in a personal knowledge repo — most recent first. Use to find a prior sha after an accidental overwrite or a version_mismatch/sha_required write error, then read that version with get_document(ref: sha). GitHub's own commit history, not a separate log — nothing to lose track of.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Target repo (source name)" },
        path: { type: "string", description: "File path relative to repo root, same as write's path" },
        limit: { type: "number", minimum: 1, maximum: 30, description: "Maximum number of commits to return (default: 10)" },
      },
      required: ["source", "path"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    // WP-560 Ф22: the registry is ~160 KB, over the 32 KB response budget, and search serves
    // stale snapshots of it — this reads the live file and returns parsed rows.
    name: "wp_list",
    description: "«Мои РП»: active work products from the live WP registry (docs/WP-REGISTRY.md), no search needed. Rows {wp, status, priority, title, progress}, newest first; default in_progress+pending+blocked. unrecognized_status_rows: rows with another status, shown by status=all. Then wp_card for one WP.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Governance repository (source name). Omit to find the connected source that has docs/WP-REGISTRY.md." },
        status: { type: "string", enum: [...WP_LIST_STATUS_FILTERS], description: "Filter (default active = in_progress + pending + blocked)." },
        priority: { type: "string", description: "Only rows of this project/priority column value, e.g. P1." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum rows (default 200). If the list does not fit the response, progress is dropped first (progress_omitted:true), then rows (truncated:true)." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wp_card",
    description: "«Что с РП-N»: one WP card read live; open phases only. No phase: key fields + overview of every open phase. phase=«Ф22» or «Phase 1»: that phase in full. Card file inbox/WP-N/WP-N.md (or zero-padded, WP-034) of the governance repository.",
    inputSchema: {
      type: "object",
      properties: {
        wp: { type: ["string", "integer"], description: "WP number: 560, «WP-560» or «РП-560»." },
        phase: { type: "string", description: "Optional phase, e.g. «Ф22» or «Phase 1»: return that section in full." },
        source: { type: "string", description: "Governance repository (source name). Omit to find the connected source that has this card." },
      },
      required: ["wp"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    // Day plans move from current/ to archive/day-plans/ when the day is closed, and the search
    // index keeps the moved files: only a live listing tells which plan is the latest.
    name: "day_plan",
    description: "«План на сегодня»: the latest day plan read live (current/ or archive/day-plans/), with its date and day_closed. date=YYYY-MM-DD for a given day. No search, no date guessing.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional day, YYYY-MM-DD. Omit for the latest plan." },
        source: { type: "string", description: "Governance repository (source name). Omit to find the connected source that has docs/WP-REGISTRY.md." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    // Week plans and week reports move from current/ to archive/week-plans|week-reports/ at the
    // next strategy session; only a live listing of both tells which one is the latest.
    name: "week_plan",
    description: "«План недели» / «итоги недели»: the latest week plan (kind=plan, default) or week report (kind=report), read live from current/ and the archive, with week number, week_start and archived. No search.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["plan", "report"], description: "plan (default) — latest WeekPlan; report — latest WeekReport." },
        source: { type: "string", description: "Governance repository (source name). Omit to find the connected source that has docs/WP-REGISTRY.md." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  PLAN_SNAPSHOT_TOOL,
  WEEK_RESULT_PROOF_TOOL,
  {
    name: "propose_capture",
    description: "Propose capturing knowledge to a personal repo. Returns a preview of what would be written. Call 'write' to confirm.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Knowledge content to capture" },
        suggested_source: { type: "string", description: "Suggested target repo" },
        suggested_path: { type: "string", description: "Suggested file path" },
      },
      required: ["content"],
    },
  },
  {
    name: "new_post",
    description: "Reserve a unique Knowledge Index post number, or atomically create its draft publication scaffold. Provide scaffold metadata in browser sessions: the server creates canonical club/channel files and returns paths, without needing shell. Read each returned path with personal_get_document(source, filename, include_sha:true), then fill that existing file with personal_write(expected_sha from the read); this works before search indexing finishes. Without scaffold, returns a reservation for scripts/new-post.py --post-number N --draft-id UUID. Reuse the same draft_id on retry; changed metadata or incomplete existing scaffolds are refused instead of overwritten. Creation leaves status:draft; it does not publish ready content.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Connected Knowledge Index source name" },
        draft_id: { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", description: "Stable UUID generated once per draft; use the same value on retries" },
        artifact_type: { type: "string", enum: ["post"] },
        scaffold: {
          type: "object", additionalProperties: false,
          description: "Optional metadata to create the draft files server-side; omission only reserves the number",
          properties: {
            date: { type: "string", description: "Publication date YYYY-MM-DD" },
            slug: { type: "string", maxLength: 100, description: "Lowercase ASCII slug with hyphens" },
            title: { type: "string", minLength: 1, maxLength: 300 },
            audience: { type: "string", enum: ["wide", "community", "advanced"], default: "community" },
            channels: { type: "array", items: { type: "string" }, maxItems: 16, description: "Convention channel names; club is always included" },
            source_knowledge: { type: "string", maxLength: 1000 },
            content_plan: { type: "string", maxLength: 1000 },
            related_wp: { type: "integer", minimum: 1 },
          },
          required: ["date", "slug", "title"],
        },
      },
      required: ["source", "draft_id", "artifact_type"],
    },
  },
  {
    name: "delete",
    description: "Удаляет файл из личного репозитория и поиска. Сначала прочитай точный файл через personal_get_document(source, filename, include_sha=true), назови человеку источник и путь, получи явное подтверждение удаления и передай прочитанный sha как expected_sha. Если файл изменился, повтори чтение и подтверждение.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Target repo (source name)" },
        path: { type: "string", description: "File path relative to repo root" },
        expected_sha: { type: "string", pattern: "^[0-9a-fA-F]{40}$", description: "SHA подтверждённой версии из personal_get_document(include_sha=true)" },
        message: { type: "string", description: "Commit message (default: 'Delete via Aisystant MCP')" },
      },
      required: ["source", "path", "expected_sha"],
    },
  },
  {
    name: "memory_search",
    description: "Recency-weighted search over personal notes — favors recently updated documents over pure relevance.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        recency_days: { type: "number", description: "Only consider documents updated within this many days" },
        limit: { type: "number", description: "Max results (default 5)" },
      },
      required: ["query"],
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "connect_source",
    description: "Connect a GitHub repo (already installed via the Aisystant Knowledge GitHub App) as a personal knowledge source. Triggers an async reindex of the repo — poll personal_reindex_status with the returned job_id.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Repo name, as it appears in the GitHub App installation" },
        skip_index: { type: "boolean", description: "Team source (owner/repo) only: connect for reading and writing without building a search index. The gateway sets it for users without a subscription; personal sources ignore it." },
      },
      required: ["source"],
    },
  },
  {
    // WP-410 группа В (session 2026-07-03-11 canary): dispatched name is UNPREFIXED, matching
    // every other private tool (write/delete/connect_source/...) — gateway-mcp's routeToolCall
    // mechanically strips "personal_" from the caller-facing name to get this name (see
    // gateway-mcp src/index.ts:1468-1478). Naming this "personal_reindex_source" instead (first
    // draft of this session) meant a call to gateway's "personal_reindex_source" stripped down
    // to backend name "reindex_source" — the formerly public tool of that name (withdrawn in F186), wrong DB for personal data.
    // Caught by the live canary, not by review or tests (neither exercises the gateway hop).
    name: "reindex",
    description: "Manually (re)trigger an async reindex of an already-connected personal source. Not needed for newly connected sources — connect_source does this automatically. Use for stuck/stale content, or after a bulk edit in the source repo. Returns a job_id; poll personal_reindex_status with it. (Exposed by the gateway as personal_reindex.)",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Connected repo name (from list_sources)" },
      },
      required: ["source"],
    },
  },
  {
    name: "reindex_status",
    description: "Poll the status of a reindex job started by connect_source or personal_reindex. (Exposed by the gateway as personal_reindex_status.)",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "job_id returned by connect_source or personal_reindex" },
      },
      required: ["job_id"],
    },
    // WP-560 Ф8: read-only hint for MCP clients (claude.ai skips the per-call approval
    // prompt only when the tool declares it). Read path only — SELECT queries, no reindex,
    // no job creation. The gateway re-checks this name against its own allowlist.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "disconnect_source",
    description: "Отключить репозиторий от личной базы знаний и удалить его индекс: документы с векторами поиска, статусы файлов, идущие задачи индексации (documents_deleted — сколько удалено; повторный вызов для уже отключённого дочищает остаток). Файлы в GitHub не меняются; запись об источнике остаётся, повторный connect_source заново строит индекс целиком. Push'и из этого репо после отключения игнорируются. Чтобы удалить и запись об источнике, используй purge_source.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Подключённый репозиторий (из list_sources)." },
      },
      required: ["source"],
    },
  },
  {
    name: "purge_source",
    description: "GDPR hard delete: удалить из личной базы знаний индекс репозитория: документы вместе с векторами поиска (documents), статусы файлов, задачи индексации (reindex_jobs) и запись об источнике (user_source). Необратимо. Работает и для отключённого (неактивного) репозитория: так удаляют данные после disconnect_source или после потери доступа GitHub App. Файлы в самом GitHub не меняются. Другие записи об источнике (ящик заметок, места приёма записей, права агентов, имя репозитория в списке поиска) эта команда не трогает. Ответ status=purged приходит только после повторной проверки, что в перечисленных таблицах (поле verified_tables) ничего не осталось; status=partial с полем remaining означает, что удалено не всё: повтори вызов, он дочистит остаток. Для мягкого отключения с сохранением данных используй disconnect_source.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Репозиторий для удаления." },
        confirm: { type: "boolean", description: "Обязательно true — подтверждение необратимого удаления." },
      },
      required: ["source", "confirm"],
    },
  },
];

// Private read contracts differ; never mutate the shared public definitions.
function privateToolDefinition(tool: (typeof TOOLS)[number]) {
  if (tool.name === "get_document") {
    const { pattern_id: _platformOnly, ...publicProperties } = tool.inputSchema.properties as Record<string, unknown>;
    return {
    ...tool,
    description: "Read a personal doc; pass source+filename. Over 32KB use section, tail_lines or cursor:'start'. A plain read may be a stale index fragment; include_sha:true gives the exact live file. (32000 UTF-8 response bytes). Small legacy responses keep their shape; oversized reads require cursor:'start', then next_cursor. complete covers the selected representation; indexed legacy data may be a fragment. Use include_sha:true for the exact live file and collect all pages before editing. Headings are never partial. For just the end or one heading of a large file, use tail_lines or section instead of paging through cursor from the start (WP-7 Ф204) — pick exactly one of cursor, tail_lines, section. Reading right after your OWN write without include_sha can return the pre-write content: search indexing happens asynchronously after the push, and a plain read (no include_sha, no ref) serves from that index, not live GitHub — tail_lines and section are no exception, they page the same stale copy if include_sha is omitted. Always pass include_sha:true (or ref) to see what you just wrote. tail_lines and section answers carry selection:{kind} and an instruction: the body is only part of the file, so edit with append/str_replace and expected_sha, never rewrite the file from it. With ref, sha is the sha of that version, not of the current file.",
    inputSchema: {
      ...tool.inputSchema,
      required: ["filename"],
      properties: {
        ...publicProperties,
        filename: { type: "string", description: "Document filename (relative path)" },
        cursor: { type: "string", maxLength: 512, description: "Private full reads only: 'start' opts into JSON pages; copy next_cursor with the same filename/source/include_sha/ref/content_field (the key name is not stored in the cursor: omit content_field on a later page and that page uses `content`). On document_changed, discard pages and restart. Each page rechecks access. Not combinable with headings, tail_lines or section." },
        content_field: { type: "string", enum: ["content", "body"], description: "Name of the JSON key that carries the document text in include_sha, ref, cursor, tail_lines and section responses. Default 'content'. Pass 'body' if a client shows an empty {} for those responses: the value is identical, only the key name differs. Has no effect on plain reads and format:'headings'." },
        tail_lines: { type: "integer", minimum: 1, description: "Private full reads only: the last N whole lines of the document, cheaper than paging from the start when you only need the end (e.g. before appending). If the budget cannot fit N lines, returns as many as fit with truncated:true; if even one line cannot fit, returns its tail with partial_line:true rather than nothing. Not combinable with cursor or section." },
        section: { type: "string", description: "Private full reads only: the content under one heading (its title, exact match — copy it from format:'headings' rather than retyping, leading/trailing whitespace is not trimmed), up to the next heading of the same or higher level or the end of the document. Headings inside fenced code blocks or YAML frontmatter do not count. No match returns the document's heading outline (error section_not_found); more than one match returns their line numbers (error section_ambiguous) — call get_document(format:'headings') or disambiguate and retry. A section larger than the budget pages the same way as cursor, via next_cursor. Not combinable with cursor or tail_lines." },
      },
    },
    };
  }
  if (tool.name !== "search") return tool;
  return {
    ...tool,
    description: "Search personal sources by keyword or semantic similarity (max 20 hits, 32000 UTF-8 response bytes). Content excerpts are marked when shortened; all selected hits are retained or an explicit size error is returned. Use get_document, with cursor:'start' for large documents. source_type and exclude_sources are ignored.",
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        source: { ...tool.inputSchema.properties.source, description: "Filter by a connected personal source" },
        source_type: { ...tool.inputSchema.properties.source_type, description: "Ignored in private mode; use source to select a personal source" },
        exclude_sources: { ...tool.inputSchema.properties.exclude_sources, description: "Ignored in private mode; use source to select a personal source" },
        limit: { ...tool.inputSchema.properties.limit, description: "Maximum results: finite numbers are truncated and clamped to 1..20; other values use 5 (default)." },
      },
    },
  };
}

// --- MCP handler ---

// WP-7 Ф187: the learner id of learner_progress / analyze_verbalization keys row-level
// security (withUserContext), so a verified JWT subject always wins over the argument.
// A verified but blank subject still wins: it never falls through to the caller's value.
// Without a JWT nothing changes: the argument is used exactly as before, because platform
// callers such as hw-checker send it directly and carry no token, and the gateway forwards
// opaque tokens this worker cannot verify after binding the argument itself.
// Whitespace-only values are no id (the gateway trims the verified subject the same way).
export function resolveLearnerId(jwtSubject: string | undefined, args: Record<string, unknown>): string | undefined {
  if (jwtSubject !== undefined) return jwtSubject.trim() || undefined;
  const argument = typeof args.user_id === "string" ? args.user_id.trim() : "";
  return argument || undefined;
}

// WP-7 Ф190: who is calling a learner tool. Three outcomes only: a verified JWT, a verified
// service credential, or neither. An Authorization header that did not verify (a forged JWT, an
// opaque gateway token) counts as neither: the worker cannot tell it from garbage.
export const SERVICE_AUTH_HEADER = "X-IWE-Service-Auth";
export type LearnerCaller = { kind: "jwt" } | { kind: "service"; name: string } | { kind: "unauthenticated" };

export function classifyLearnerCaller(env: Env, jwtSubject: string | undefined, rawRequest: Request | undefined): LearnerCaller {
  if (jwtSubject !== undefined) return { kind: "jwt" };
  const presented = rawRequest?.headers.get(SERVICE_AUTH_HEADER);
  if (presented && (env.LEARNER_TOOLS_SERVICE_SECRETS || env.LEARNER_TOOLS_GATEWAY_SECRET)) {
    let matched: string | undefined;
    // Compare against every configured secret without stopping at the first match.
    for (const pair of (env.LEARNER_TOOLS_SERVICE_SECRETS ?? "").split(",")) {
      const separator = pair.indexOf(":");
      if (separator <= 0) continue;
      const secret = pair.slice(separator + 1).trim();
      if (secret && secretsEqual(presented, secret)) matched ??= pair.slice(0, separator).trim();
    }
    if (env.LEARNER_TOOLS_GATEWAY_SECRET && secretsEqual(presented, env.LEARNER_TOOLS_GATEWAY_SECRET)) matched ??= "gateway";
    if (matched) return { kind: "service", name: matched };
  }
  return { kind: "unauthenticated" };
}

// Records who called a learner tool (no ids, no secrets) and, in enforce mode, refuses callers
// that are neither a verified user nor a platform service. Returns an error message or null.
export function gateLearnerCall(env: Env, tool: string, caller: LearnerCaller, argumentIdPresent: boolean): string | null {
  console.log(JSON.stringify({
    event: "learner_tool_caller",
    tool,
    caller: caller.kind,
    service: caller.kind === "service" ? caller.name : undefined,
    argument_id_present: argumentIdPresent,
    mode: env.LEARNER_TOOLS_SERVICE_AUTH === "enforce" ? "enforce" : "off",
  }));
  if (caller.kind === "unauthenticated" && env.LEARNER_TOOLS_SERVICE_AUTH === "enforce") {
    return `${tool} requires a verified user token or a platform service credential`;
  }
  return null;
}

/** WP-589 D19: list the intake tool only for an allowed, signed-in account while the flag is on; no work when it is off. */
async function intakeToolListed(env: Env, rawRequest: Request | undefined): Promise<boolean> {
  if (env.INTAKE_WRITE_ENABLED !== "1" || !rawRequest || !env.ORY_URL) return false;
  const token = extractBearerToken(rawRequest);
  return token !== null && intakeWriteEnabled(env, await verifyJwtLocally(env.ORY_URL, token));
}

export async function handleMcpRequest(request: McpRequest, env: Env, userId?: string, mode: McpMode = "public", rawRequest?: Request, jwtSubject?: string, observationRuntime?: ObservationRuntime): Promise<McpResponse> {
  const boundedRead = mode === "private" && request.method === "tools/call"
    && ["search", "get_document", "wp_list", "wp_card", "day_plan", "week_plan"].includes(request.params?.name as string);
  if (boundedRead) {
    const idError = privateReadIdError(request.id);
    if (idError) return idError;
  }
  const response = await handleMcpRequestImpl(request, env, userId, mode, rawRequest, jwtSubject, observationRuntime);
  return boundedRead ? enforcePrivateReadBudget(response) : response;
}

async function handleMcpRequestImpl(request: McpRequest, env: Env, userId: string | undefined, mode: McpMode, rawRequest?: Request, jwtSubject?: string, observationRuntime?: ObservationRuntime): Promise<McpResponse> {
  const { id, method, params } = request;

  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "knowledge-mcp", version: "4.1.0" },
          },
        };

      case "tools/list": {
        const isService = classifyLearnerCaller(env, jwtSubject, rawRequest).kind === "service";
        const shownTools = isService ? TOOLS : TOOLS.filter(tool => !SERVICE_ONLY_TOOL_NAMES.has(tool.name));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: mode === "private"
              ? [
                ...shownTools.filter(tool => !PUBLIC_ONLY_TOOL_NAMES.has(tool.name)).map(privateToolDefinition),
                ...PRIVATE_TOOLS,
                ...(await intakeToolListed(env, rawRequest) ? [INTAKE_TOOL] : []),
              ]
              : shownTools,
          },
        };
      }

      case "tools/call": {
        const toolName = (params as { name: string }).name;
        const args = (params as { arguments: Record<string, unknown> }).arguments || {};

        const withdrawnMessage = WITHDRAWN_TOOL_MESSAGES.get(toolName);
        if (withdrawnMessage) {
          return { jsonrpc: "2.0", id, error: { code: -32601, message: withdrawnMessage } };
        }

        if (mode === "private" && PUBLIC_ONLY_TOOL_NAMES.has(toolName)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Tool "${toolName}" is not available in private mode` },
          };
        }

        // WP-410 Q1: private-only tools carry no public data path. Refuse them in public
        // mode before dispatch.
        if (!isToolAllowedInMode(toolName, mode)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Tool "${toolName}" is not available in public mode` },
          };
        }

        // WP-410 срез-2b: private tools go through PrivateGuard before dispatch.
        if (PRIVATE_TOOL_NAMES.has(toolName)) {
          if (!rawRequest) {
            return { jsonrpc: "2.0", id, error: { code: -32001, message: "Private tool requires request context" } };
          }
          const guard = new JwtScopeGuard(env.ORY_URL);
          const principal = await guard.authenticate(rawRequest);
          if (!principal) {
            return toolError(id, {
              error: { code: -32001, message: "unauthenticated", data: { reason: "unauthenticated", attempted_tool: toolName } },
            }, "auth");
          }

          // WP-589 D19: off unless the flag is on AND this account is allowed; then the tool does not exist for the caller.
          if (toolName === INTAKE_TOOL_NAME && !intakeWriteEnabled(env, principal.userId)) {
            return { jsonrpc: "2.0", id, error: { code: -32601, message: `Tool "${INTAKE_TOOL_NAME}" is not available` } };
          }

          // WP-602 F18: resolves its own context so every failure, a source lookup outage
          // included, stays one of the tool's reason codes instead of a generic error.
          if (toolName === PLAN_SNAPSHOT_TOOL_NAME) {
            const snapshot = await personalPlanSnapshot(principal.userId, args, defaultPlanSnapshotDependencies(env));
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(snapshot) }],
              ...(snapshot.ok ? {} : { isError: true }) } };
          }

          if (toolName === WEEK_RESULT_PROOF_TOOL_NAME) {
            const proof = await personalWeekResultProof(principal.userId, args, defaultPlanSnapshotDependencies(env));
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(proof) }],
              ...(proof.ok || proof.reason === "result_pending" ? {} : { isError: true }) } };
          }

          let ctx = await resolveUserContext(env, principal.userId, {
            includeInitialTeamWrite: toolName === "write",
          });
          if (toolName === "write") {
            const named = await withNamedTeamSource(env, ctx, args.source, "write");
            if (named) {
              ctx = named.ctx;
              args.source = named.source;
            }
          }
          const meta = (params as { _meta?: Record<string, unknown> })._meta;
          const requestId = typeof meta?.request_id === "string" ? meta.request_id : undefined;

          // WP-589 D18 stage 2: intake writes; the destination is admitted from the person's list
          // and the write-scope check runs on it (handleIntakeToolCall), not on raw args.
          if (toolName === INTAKE_TOOL_NAME) {
            const intakeDsn = env.DATABASE_URL;
            if (!intakeDsn || !env.ORY_URL) return toolError(id, "Приём записей недоступен: база или вход не настроены.", "validation");
            const oryUrl = env.ORY_URL;
            const token = extractBearerToken(rawRequest);
            const gatewayRequestId = rawRequest.headers.get("X-Request-Id");
            const intakePool = createRequestPool(intakeDsn);
            const intakeOpenFile = createNoteFileAccessFactory(env, ctx);
            try {
              const intakeResponse = await handleIntakeToolCall(args, {
                principalAccountId: principal.userId,
                verifyOwner: async () => (token ? verifyOwner(oryUrl, token) : null),
                loadSnapshot: owner => loadDestinationSnapshot(createPgDestinationStore(env, owner, intakePool), owner),
                setDestination: (owner, entry) => createPgDestinationStore(env, owner, intakePool).set(entry),
                checkWritable: async (target, expected) => {
                  const { matches, checks } = await checkNoteTarget({ ctx, openFile: intakeOpenFile }, target, expected ?? {});
                  return { ready: matches, checks };
                },
                memoryNoteTargets: parseMemoryNoteTestTargets(env.INTAKE_MEMORY_NOTE_TEST),
                readNoteInbox: () => createPgNoteStore(env, principal.userId, intakePool).getInbox(),
                openJournal: owner => createPgIntakeJournal(env, owner, intakePool),
                openAcceptances: owner => createPgAcceptanceStore(env, owner, intakePool),
                openFile: intakeOpenFile,
                listFileNames: async (directory, branch) => {
                  const access = await intakeOpenFile(directory);
                  if (!access) return null;
                  try {
                    return await access.listFileNames(branch);
                  } finally {
                    await access.release();
                  }
                },
                authorizeWrite: async target => {
                  try {
                    await guard.authorize(principal, {
                      toolName: "personal_write",
                      // Only the destination: the text never leaves the intake module.
                      args: { source: target.source, path: target.path },
                      requestId,
                      activeSources: ctx.sourceNames,
                      indicatorsDatabaseUrl: env.INDICATORS_DATABASE_URL,
                      scopeGuardMode: env.SCOPE_GUARD_MODE,
                      policy: "configured",
                      requiresPath: true,
                    });
                    return null;
                  } catch (err) {
                    if (err instanceof ScopeDeniedError) return err.denyResponse;
                    throw err;
                  }
                },
                gatewayRequestId: isRequestId(gatewayRequestId) ? gatewayRequestId : null,
                // Only the gateway, presenting its own credential, may say which client the text came from.
                clientRoute: gatewayClientRoute(env, rawRequest.headers),
                typedVerbatim: gatewayTypedVerbatim(env, rawRequest.headers),
                now: () => new Date(),
                newLeaseToken: () => crypto.randomUUID(),
              });
              if (intakeResponse.kind === "invalid") return toolError(id, intakeResponse.message, "validation");
              if (intakeResponse.kind === "denied") return toolError(id, { error: intakeResponse.denyResponse }, "auth");
              return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(intakeResponse.payload, null, 2) }] } };
            } finally {
              await intakePool.end().catch(err => console.error("[intake] pool.end() failed (contained):", err));
            }
          }

          // WP-262 F4 stage 2: quick notes resolve their target inside the service, so the
          // write-scope check runs on that resolved target (handleNoteToolCall), not on args.
          if (isNoteToolCall(toolName, args)) {
            const noteDsn = env.DATABASE_URL;
            if (!noteDsn) return toolError(id, "Запись заметок недоступна: база не настроена.", "validation");
            const notePool = createRequestPool(noteDsn);
            try {
              const noteStore = createPgNoteStore(env, principal.userId, notePool);
              // WP-589 D18: while the intake tool is on for this account, saving the quick-notes
              // inbox also makes its inbox destination equal, in the same transaction ("note_inbox
              // wins"). Off, quick notes touch only their own table (the intake tables may be absent).
              // Switching quick notes off is saved even if the alignment fails (withRevokeFallback).
              if (intakeWriteEnabled(env, principal.userId)) {
                noteStore.setInbox = withRevokeFallback(
                  createSyncedNoteInboxSetter(env, principal.userId, notePool), noteStore.setInbox);
              }
              const noteResponse = await handleNoteToolCall(toolName, args, {
                userId: principal.userId,
                ctx,
                store: noteStore,
                openFile: createNoteFileAccessFactory(env, ctx),
                authorizeWrite: async target => {
                  try {
                    await guard.authorize(principal, {
                      toolName: "personal_write",
                      // Only the resolved target: the note text never leaves the notes module.
                      args: { source: target.source, path: target.path },
                      requestId,
                      activeSources: ctx.sourceNames,
                      indicatorsDatabaseUrl: env.INDICATORS_DATABASE_URL,
                      scopeGuardMode: env.SCOPE_GUARD_MODE,
                      policy: "configured",
                      requiresPath: true,
                    });
                    return null;
                  } catch (err) {
                    if (err instanceof ScopeDeniedError) return err.denyResponse;
                    throw err;
                  }
                },
                now: () => new Date(),
                newLeaseToken: () => crypto.randomUUID(),
              });
              if (noteResponse.kind === "invalid") return toolError(id, noteResponse.message, "validation");
              if (noteResponse.kind === "denied") return toolError(id, { error: noteResponse.denyResponse }, "auth");
              return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(noteResponse.payload, null, 2) }] } };
            } finally {
              await notePool.end().catch(err => console.error("[notes] pool.end() failed (contained):", err));
            }
          }

          // write / propose_capture / delete / disconnect_source / purge_source go through
          // the bridge write-scope check. `delete`/`disconnect_source`/`purge_source` reuse
          // the "personal_write" canonical scope (WP-410 срез-2b, peer-session 2026-07-01-27
          // for delete; peer-session 2026-07-01-29 Деплой-2 group А for disconnect/purge): the
          // original personal-knowledge-mcp never scope-checked these admin tools at all — any
          // authenticated user could disconnect/purge ANY source (escalated + confirmed with
          // Kimi turn 3, session 2026-07-01-29). There is no dedicated scope type for these
          // ops in agent_scopes_mvp; reusing personal_write's write-operation grant on the
          // target repo is the minimal fix.
          //
          // requiresPath below: disconnect_source/purge_source args carry no path (they operate
          // on a whole source, not a file). WP-410 Pre-Close checklist (session 2026-07-03-18)
          // found the prior claim here ("skips path-matching, degrades cleanly to a source-scope
          // check") was WRONG for the peer-pilot fallback identity — checkBridgeWriteScope denied
          // on `!path` before ever reaching the source-ownership check, permanently blocking
          // disconnect/purge on the caller's OWN source for any client without a declared
          // _meta.agent_id. Fixed in scope.ts; requiresPath: false here is what makes the fix
          // apply to these two tools specifically (write/delete keep the default `true` — they
          // always carry a real path and should still be denied without one).
          const SCOPE_CHECKED_TOOLS: Readonly<Record<string, string>> = {
            write: "personal_write",
            propose_capture: "personal_propose_capture",
            delete: "personal_write",
            disconnect_source: "personal_write",
            purge_source: "personal_write",
            // Commits to the allocator log the same way `write` commits to any other file —
            // reuses personal_write's grant rather than a dedicated scope for one narrow op.
            new_post: "personal_write",
          };
          // new_post has no caller-selected path. Its allocator-only branch writes the
          // fixed log; scaffold creation additionally authorizes every generated path
          // after planning and before any Git mutation (see its handler below).
          // propose_capture returns a preview only (no repo write happens here — the caller
          // confirms with a separate `write` call, which IS path-checked); suggested_path is
          // optional by the tool's own schema and the handler below fills a default when it's
          // omitted, but that fill happens AFTER this scope check — omitting it here previously
          // denied a legitimate call with the same path_not_allowed text a missing path gets.
          // Found alongside the required-argument gap, 2026-09-24 (peer-session with Kimi+Codex).
          const PATH_NOT_REQUIRED_TOOLS: ReadonlySet<string> = new Set(["disconnect_source", "purge_source", "new_post", "propose_capture"]);
          const canonicalToolName = SCOPE_CHECKED_TOOLS[toolName];

          if (canonicalToolName) {
            try {
              // purge_source must reach sources that are already inactive (disconnected, or the
              // GitHub App lost access): they still hold the person's data. Ownership is by
              // user_id, so the list never contains another person's source. Every other tool
              // keeps the active-only list.
              // The handlers below trim `source`; the scope check must judge the same value.
              const scopedArgs = (toolName === "purge_source" || toolName === "disconnect_source")
                && typeof args.source === "string"
                ? { ...args, source: args.source.trim() }
                : args;
              const authorizedSources = toolName === "purge_source" && typeof scopedArgs.source === "string" && scopedArgs.source !== ""
                ? await listOwnedSourceNames(env, principal.userId)
                : ctx.sourceNames;
              await guard.authorize(principal, {
                toolName: canonicalToolName,
                args: scopedArgs,
                requestId,
                activeSources: authorizedSources,
                indicatorsDatabaseUrl: env.INDICATORS_DATABASE_URL,
                scopeGuardMode: env.SCOPE_GUARD_MODE,
                policy: toolName === "delete" ? "required" : "configured",
                requiresPath: !PATH_NOT_REQUIRED_TOOLS.has(toolName),
              });
            } catch (err) {
              if (err instanceof ScopeDeniedError) {
                return toolError(id, { error: err.denyResponse }, "auth");
              }
              throw err;
            }
          }

          if (toolName === "write") {
            const source = args.source as string;
            const path = args.path as string;
            const message = (args.message as string) || "Update via Aisystant MCP";

            if (!ctx.sourceNames.includes(source)) {
              return toolError(id, `Error: source must be one of: ${ctx.sourceNames.join(", ")}`, "validation");
            }

            const expectedSha = args.expected_sha as string | undefined;
            const mode = (args.mode as string | undefined) ?? "replace";

            if (mode === "append" || mode === "str_replace") {
              // Mirrors the inline validation style already used in this handler (e.g. the
              // ref === "" check above) rather than relying on client-side schema enforcement,
              // which this server does not apply to tool arguments (WP-7 Ф204).
              if (expectedSha === undefined) {
                return toolError(id, `mode: '${mode}' требует expected_sha — прочитай personal_get_document(include_sha: true) и передай его sha.`, "validation");
              }
              const onConflictArg = args.on_conflict;
              if (onConflictArg !== undefined && onConflictArg !== "fail" && onConflictArg !== "retry") {
                return toolError(id, "on_conflict должен быть 'fail' или 'retry'.", "validation");
              }
              const operationIdArg = args.operation_id;
              if (operationIdArg !== undefined && (typeof operationIdArg !== "string" || operationIdArg.length === 0 || operationIdArg.length > 128)) {
                return toolError(id, "operation_id должен быть непустой строкой до 128 символов.", "validation");
              }
              const sharedOptions = { onConflict: onConflictArg as "fail" | "retry" | undefined, operationId: operationIdArg as string | undefined };

              if (mode === "append") {
                if (typeof args.content !== "string") {
                  return toolError(id, "mode: 'append' требует content (строку с добавляемым фрагментом).", "validation");
                }
                const appendResult = await appendToGitHub(env, ctx, source, path, args.content, message, expectedSha, sharedOptions);
                return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(appendResult, null, 2) }] } };
              }

              // mode === "str_replace"
              if (typeof args.old_string !== "string" || args.old_string.length === 0) {
                return toolError(id, "mode: 'str_replace' требует непустой old_string.", "validation");
              }
              if (typeof args.new_string !== "string") {
                return toolError(id, "mode: 'str_replace' требует new_string (строка, может быть пустой).", "validation");
              }
              const dryRunArg = args.dry_run;
              if (dryRunArg !== undefined && typeof dryRunArg !== "boolean") {
                return toolError(id, "dry_run должен быть булевым значением.", "validation");
              }
              const replaceResult = await strReplaceInGitHub(env, ctx, source, path, args.old_string, args.new_string, message, expectedSha, {
                ...sharedOptions, dryRun: dryRunArg === true,
              });
              return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(replaceResult, null, 2) }] } };
            }
            if (mode !== "replace") {
              return toolError(id, `mode должен быть 'replace', 'append' или 'str_replace', получено: ${JSON.stringify(mode)}.`, "validation");
            }

            if (typeof args.content !== "string") {
              return toolError(id, "mode: 'replace' требует content (строку с полным содержимым файла).", "validation");
            }
            const writeResult = await writeToGitHub(env, ctx, source, path, args.content, message, {}, expectedSha);
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(writeResult, null, 2) }] } };
          }

          if (toolName === "history") {
            const source = args.source as string;
            const path = args.path as string;
            const limit = args.limit as number | undefined;

            if (!ctx.sourceNames.includes(source)) {
              return toolError(id, `Error: source must be one of: ${ctx.sourceNames.join(", ")}`, "validation");
            }

            const historyResult = await personalGetDocumentHistory(env, ctx, source, path, limit);
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(historyResult, null, 2) }],
              ...(historyResult.success ? {} : { isError: true, error_code: gitOperationErrorCode(historyResult) }) } };
          }

          if (toolName === "wp_list" || toolName === "wp_card" || toolName === "day_plan" || toolName === "week_plan") {
            return await handleWorkProductRead(env, ctx, id, toolName, args);
          }

          if (toolName === "propose_capture") {
            const content = args.content as string;
            const suggestedSource = (args.suggested_source as string) || ctx.sourceNames[0];
            const suggestedPath = (args.suggested_path as string) || `inbox/${new Date().toISOString().slice(0, 10)}-capture.md`;
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{
                  type: "text",
                  text: JSON.stringify({
                    action: "propose_capture",
                    source: suggestedSource,
                    path: suggestedPath,
                    content_preview: content.slice(0, 500) + (content.length > 500 ? "..." : ""),
                    content_length: content.length,
                    hint: "Call 'write' with these parameters to confirm the capture.",
                  }, null, 2),
                }],
              },
            };
          }

          if (toolName === "delete") {
            const source = args.source as string;
            const path = args.path as string;
            const suppliedSha = args.expected_sha;
            const suppliedMessage = typeof args.message === "string" ? args.message : undefined;
            // Clients that connected before expected_sha became required still expose
            // source/path/message only. Carry the already-read blob SHA in their existing
            // message field; never write this transport marker into the Git commit.
            const legacyPrefix = "IWE-DELETE-SHA:";
            const legacySha = suppliedMessage?.startsWith(legacyPrefix)
              ? suppliedMessage.slice(legacyPrefix.length)
              : undefined;

            if (!ctx.sourceNames.includes(source)) {
              return toolError(id, `Error: source must be one of: ${ctx.sourceNames.join(", ")}`, "validation");
            }

            if (suppliedSha === undefined && !/^[0-9a-fA-F]{40}$/.test(legacySha ?? "")) {
              return toolError(id, {
                success: false,
                reason: "expected_sha_required",
                error: "Файл не удалён: нужен SHA версии, которую подтвердил человек.",
                next_action: "Прочитай точный файл через personal_get_document(source, filename, include_sha=true), назови человеку источник и путь и получи явное подтверждение удаления. Если в схеме personal_delete нет expected_sha, повтори вызов с теми же source/path и message='IWE-DELETE-SHA:<sha из чтения>' (ровно 40 hex-символов). Переподключение не требуется.",
              }, "validation");
            }
            if (suppliedSha !== undefined && legacySha !== undefined) {
              return toolError(id, {
                success: false,
                reason: "conflicting_sha_arguments",
                error: "Передай SHA только одним способом: expected_sha или совместимый маркер в message.",
              }, "validation");
            }

            const expectedSha = (suppliedSha ?? legacySha) as string;
            const message = legacySha !== undefined ? "Delete via Aisystant MCP" : suppliedMessage || "Delete via Aisystant MCP";

            const deleteResult = await deleteFromGitHub(env, ctx, source, path, message, expectedSha);
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(deleteResult, null, 2) }],
              ...(deleteResult.success ? {} : { isError: true, error_code: gitOperationErrorCode(deleteResult) }) } };
          }

          if (toolName === "new_post") {
            const source = args.source as string;
            const draftId = args.draft_id as string;
            const artifactType = args.artifact_type as string;

            if (!ctx.sourceNames.includes(source)) {
              return toolError(id, `Error: source must be one of: ${ctx.sourceNames.join(", ")}`, "validation");
            }

            const allocateResult = await createPersonalPost(env, ctx, {
              source, draftId, artifactType, scaffold: args.scaffold,
            }, {
              authorizePaths: async (paths) => {
                for (const path of paths) {
                  await guard.authorize(principal, {
                    toolName: "personal_write", args: { ...args, source, path }, requestId,
                    activeSources: ctx.sourceNames, indicatorsDatabaseUrl: env.INDICATORS_DATABASE_URL,
                    scopeGuardMode: env.SCOPE_GUARD_MODE, requiresPath: true,
                  });
                }
              },
            });
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(allocateResult, null, 2) }] } };
          }

          if (toolName === "memory_search") {
            const results = await personalMemorySearch(
              env,
              ctx,
              args.query as string,
              args.recency_days as number | undefined,
              (args.limit as number) || 5
            );
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] } };
          }

          if (toolName === "connect_source") {
            const connectResult = await connectSource(env, principal.userId, args.source as string, {}, { skipIndex: args.skip_index === true });
            // WP-410 Деплой-2 группа В: trigger reindex only for a source that actually just
            // changed state (newly_connected/reactivated) AND has write access. "already_connected"
            // is a no-op repeat call (e.g. a retry-happy client) — reindexing it every time would
            // re-walk + re-embed the whole repo on every call, guarded only by startReindexJob's
            // 60s cooldown (cold-review finding, session 2026-07-03-11). A user who genuinely
            // wants to force a re-reindex of an already-connected source has reindex (gateway: personal_reindex).
            // WP-560 Ф3: "rebound" = the name now points at another physical repository (or an
            // unverified legacy binding that had documents). connectSource already purged the old
            // index and pre-created a 'pending' job in the same transaction; start it regardless
            // of scope provisioning or cooldown — the source is fail-closed until it finishes.
            if (connectResult.status === "rebound" && connectResult.reindex_job_id) {
              const reindexResult = await startReindexJob(env, principal.userId, connectResult.source, { jobId: connectResult.reindex_job_id });
              connectResult.reindex_triggered = reindexResult.status === "running";
              if (reindexResult.status === "failed") {
                // Not a successful rebind: the source is fail-closed with no job — a client keyed
                // on `status` must see that, not a "rebound" that reads like success.
                connectResult.status = "error";
                connectResult.error = reindexResult.message;
                connectResult.message = `старый индекс удалён, но переиндексация не запустилась (источник остаётся недоступен для чтения): ${reindexResult.message}`;
                console.error(JSON.stringify({
                  phase: "connect_source_rebind_reindex_failed",
                  user_id_prefix: principal.userId.slice(0, 8),
                  source: connectResult.source,
                  job_id: connectResult.reindex_job_id,
                  reason: reindexResult.message,
                }));
              }
            } else if (
              (connectResult.status === "newly_connected" || connectResult.status === "reactivated"
                || connectResult.status === "newly_listed") &&
              connectResult.scope_provisioning === "ok"
            ) {
              const reindexResult = await startReindexJob(env, principal.userId, connectResult.source);
              connectResult.reindex_triggered = reindexResult.status === "running";
              connectResult.reindex_job_id = reindexResult.job_id || undefined;
              connectResult.message = reindexResult.status === "failed"
                ? `репо подключено, права на запись выданы, но переиндексация не запустилась: ${reindexResult.message}`
                : reindexResult.message;
              if (reindexResult.status === "failed") {
                console.error(JSON.stringify({
                  phase: "connect_source_reindex_failed",
                  user_id_prefix: principal.userId.slice(0, 8),
                  source: connectResult.source,
                  reason: reindexResult.message,
                }));
              }
            }
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(connectResult, null, 2) }] } };
          }

          if (toolName === "reindex") {
            const source = (args.source as string)?.trim();
            if (!source) {
              return toolError(id, "Error: source required", "validation");
            }
            if (!ctx.sourceNames.includes(source)) {
              return toolError(id, `Error: source must be one of: ${ctx.sourceNames.join(", ")}`, "validation");
            }
            const reindexResult = await startReindexJob(env, principal.userId, source);
            // "upstream" is correct only because the ctx.sourceNames check above makes
            // startReindexJob's own "Unknown source"/"job not found" failures unreachable
            // here; a future caller that skips that check or forwards a jobId must not
            // inherit this label unexamined.
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(reindexResult, null, 2) }],
              ...(reindexResult.status === "failed" ? { isError: true, error_code: "upstream" } : {}) } };
          }

          if (toolName === "reindex_status") {
            const jobId = (args.job_id as string)?.trim();
            if (!jobId) {
              return toolError(id, "Error: job_id required", "validation");
            }
            const status = await getReindexJobStatus(env, principal.userId, jobId);
            if (!status) {
              return toolError(id, `Error: no job ${jobId} found for this user`, "not_found");
            }
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] } };
          }

          if (toolName === "disconnect_source") {
            const source = (args.source as string)?.trim();
            if (!source) {
              return toolError(id, "Error: source required", "validation");
            }
            const disconnectResult = await disconnectSource(env, principal.userId, source);
            // disconnectSource's only error path is "no such active source for this user"
            // (status stays "already_disconnected") — a not_found condition, not an upstream
            // failure; it has no DB-exception branch that would populate .error otherwise.
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(disconnectResult, null, 2) }],
              ...(disconnectResult.error ? { isError: true, error_code: "not_found" } : {}) } };
          }

          if (toolName === "purge_source") {
            const source = (args.source as string)?.trim();
            const confirm = args.confirm as boolean;
            if (!source) {
              return toolError(id, "Error: source required", "validation");
            }
            if (!confirm) {
              return toolError(id, "Error: confirm must be true — это необратимое удаление всех данных репозитория.", "validation");
            }
            const purgeResult = await purgeSource(env, principal.userId, source);
            // "not_found": no such source for this user. "partial": the delete ran but the
            // re-count still found rows, so it is not reported as success (DP.SC.210).
            const purgeErrorCode = purgeResult.status === "partial" ? "upstream" : "not_found";
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(purgeResult, null, 2) }],
              ...(purgeResult.error ? { isError: true, error_code: purgeErrorCode } : {}) } };
          }

          // Defensive: every name in PRIVATE_TOOL_NAMES must have a dispatch branch above —
          // reaching here means the two were extended out of sync (see tools/list symmetry note).
          return { jsonrpc: "2.0", id, error: { code: -32601, message: `Private tool "${toolName}" has no dispatch handler` } };
        }

        // WP-410 срез-2b: dual-mode tools (exist in both modes, different backend). In private
        // mode, route to the personal-corpus implementation and return BEFORE the public-mode
        // code below — the public `searchDocuments`/`getDocument`/`listSources` functions and
        // their account_id IS NULL filtering are untouched by this branch (regression-test §Б.4:
        // 0 diff in their bodies). In public mode this whole block is skipped (mode !== "private").
        if (mode === "private" && DUAL_MODE_TOOL_NAMES.has(toolName)) {
          if (!rawRequest) {
            return { jsonrpc: "2.0", id, error: { code: -32001, message: "Private tool requires request context" } };
          }
          const guard = new JwtScopeGuard(env.ORY_URL);
          const principal = await guard.authenticate(rawRequest);
          if (!principal) {
            return toolError(id, {
              error: { code: -32001, message: "unauthenticated", data: { reason: "unauthenticated", attempted_tool: toolName } },
            }, "auth");
          }
          let ctx = await resolveUserContext(env, principal.userId);
          if (toolName === "get_document" || toolName === "list_path") {
            const named = await withNamedTeamSource(env, ctx, args.source, "read");
            if (named) {
              ctx = named.ctx;
              args.source = named.source;
            }
          }

          if (toolName === "search") {
            const results = await personalSearchDocuments(
              env,
              ctx,
              args.query as string,
              args.source as string | undefined,
              normalizeSearchResultLimit(args.limit)
            );
            return buildPrivateSearchResponse(id, results, results.degradation);
          }

          if (toolName === "get_document") {
            if (args.pattern_id !== undefined) {
              return privateReadError(id, "invalid_arguments", "pattern_id reads platform sources; call the platform get_document (knowledge_get_document) with pattern_id instead.");
            }
            const pageError = validateDocumentPageRequest(args);
            if (pageError) return privateReadError(id, pageError.code, pageError.message);
            const filename = args.filename as string;
            const ref = args.ref as string | undefined;
            const tailLines = args.tail_lines as number | undefined;
            const contentField = args.content_field as ContentField | undefined;
            const sectionTitle = args.section as string | undefined;

            // GitHub's Contents API treats an empty ref value as "no ref" and returns the
            // default-branch (current) version — not an error. Passing that empty ref through
            // silently, uncaught. Reject it explicitly instead of relying on GitHub's own
            // resolution (cold-review finding, verify session 26.09).
            if (ref === "") {
              return toolError(id, "ref не может быть пустой строкой — передай конкретный sha/ветку/тег из personal_history или не передавай параметр вовсе.", "validation");
            }

            if (args.include_sha === true || ref !== undefined) {
              // WP-7 Ф96 (reworked after verify peer-session 30.08): live-first,
              // index only as a source hint; sha travels INSIDE the text content
              // as a JSON envelope — a non-standard result sibling is invisible
              // to MCP clients. A headings outline has no meaningful sha pairing.
              // WP-7 Ф176: a ref forces the same live path — the search index
              // only ever holds the current version, never a prior one.
              if (args.format === "headings") {
                return toolError(id, "include_sha/ref и format=headings несовместимы: оба относятся к полному содержимому конкретной версии файла. Убери один из параметров.", "validation");
              }
              let liveResult;
              try {
                liveResult = await personalGetDocumentWithSha(env, ctx, filename, args.source as string | undefined, ref);
              } catch (e) {
                if (e instanceof AmbiguousSourceError) {
                  return toolError(id, `filename exists in multiple sources (${e.sources.join(", ")}) — pass source to disambiguate`, "validation");
                }
                throw e;
              }
              if (!liveResult) {
                const refHint = ref ? ` Или ref «${ref}» не существует для этого файла — проверь через personal_history.` : "";
                return toolError(id, `Документ не найден на GitHub (или недоступен). Проверь filename и source.${refHint}`, "not_found");
              }
              if (liveResult.kind === "source_required") {
                return toolError(id, JSON.stringify({ error: "source_required", message: "Документа нет в индексе — для живого чтения с GitHub передай source явно.", sources: liveResult.sources }), "validation");
              }
              let liveSection;
              if (sectionTitle !== undefined) {
                const resolved = sectionWindowOrError(id, liveResult.content, sectionTitle);
                if (resolved.errorResult) return resolved.errorResult;
                liveSection = resolved.bound;
              }
              return await buildPrivateDocumentResponse(id, liveResult, {
                userId: principal.userId, live: true, ref, cursor: args.cursor,
                ...(contentField !== undefined ? { contentField } : {}),
                ...(tailLines !== undefined ? { tailLines } : {}),
                ...(liveSection ? { section: liveSection } : {}),
              });
            }

            let doc;
            try {
              doc = await personalGetDocument(env, ctx, filename, args.source as string | undefined);
            } catch (e) {
              if (e instanceof AmbiguousSourceError) {
                return toolError(id, `filename exists in multiple sources (${e.sources.join(", ")}) — pass source to disambiguate`, "validation");
              }
              throw e;
            }
            if (!doc) {
              return toolError(id, "Document not found", "not_found");
            }
            let indexedSection;
            if (sectionTitle !== undefined) {
              const resolved = sectionWindowOrError(id, doc.content, sectionTitle);
              if (resolved.errorResult) return resolved.errorResult;
              indexedSection = resolved.bound;
            }
            return await buildPrivateDocumentResponse(id, doc, {
              userId: principal.userId, live: false, cursor: args.cursor,
              ...(contentField !== undefined ? { contentField } : {}),
              ...(args.format === "headings" ? { headings: documentHeadings(doc.content) } : {}),
              ...(tailLines !== undefined ? { tailLines } : {}),
              ...(indexedSection ? { section: indexedSection } : {}),
            });
          }

          if (toolName === "list_documents") {
            const docs = await personalListDocuments(
              env,
              ctx,
              args.source as string | undefined,
              args.source_type as string | undefined,
              (args.limit as number) || 100
            );
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(docs, null, 2) }] } };
          }

          if (toolName === "list_path") {
            const entries = await personalListPath(
              env,
              ctx,
              args.source as string | undefined,
              args.path_prefix as string | undefined,
              (args.depth as number) || 1
            );
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(entries, null, 2) }] } };
          }

          // list_sources
          const sources = await personalListSources(env, ctx);
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(sources, null, 2) }] } };
        }

        if (toolName === "resolve_document") {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          const source = args.source;
          const limit = args.limit;
          if (
            !query
            || query.length > DOCUMENT_LOOKUP_QUERY_MAX_CHARACTERS
            || (
              source !== undefined
              && (typeof source !== "string" || !source.trim() || source.length > 512)
            )
            || (
              limit !== undefined
              && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 2 || limit > 5)
            )
          ) {
            return toolError(id, "invalid resolve_document arguments", "validation");
          }

          const matches = await resolveDocument(
            env,
            query,
            source as string | undefined,
            (limit as number | undefined) ?? 3,
            userId,
          );
          const status = classifyDocumentResolution(matches);
          const licensed = matches.map(withPlatformLicense);
          const match = status === "resolved" ? licensed[0] : null;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  query,
                  normalized_query: normalizeDocumentLookupQuery(query),
                  status,
                  match_found: match !== null,
                  match,
                  alternatives: status === "resolved" ? licensed.slice(1) : licensed,
                  next_action: status === "resolved"
                    ? "read_document"
                    : status === "ambiguous" ? "ask_clarification" : "answer_not_found",
                  instruction: status === "resolved"
                    ? "Call get_document once with exactly match.filename and match.source."
                    : status === "ambiguous"
                      ? "Stop tool calls and ask the user which candidate they meant."
                      : "Stop tool calls and tell the user that no matching document was found.",
                }),
              }],
            },
          };
        }

        if (toolName === "search") {
          const excludedSources = parseExcludedSources(args.exclude_sources);
          if (!excludedSources) {
            return toolError(id, { error: "invalid_argument", message: "exclude_sources must be an array of source names." }, "validation");
          }
          const results = await searchDocuments(
            env,
            args.query as string,
            args.source as string | undefined,
            args.source_type as string | undefined,
            (args.limit as number) || 5,
            userId,
            excludedSources
          );
          const observation = beginObservation(env, observationRuntime, mode);
          const response = buildSearchToolResponse(id, results, SEARCH_TOOL_RESPONSE_BUDGET_BYTES, observation?.id);
          enqueueObservation(env, observation, args.query as string, results, response);
          return response;
        }

        if (toolName === "get_document") {
          if (args.pattern_id !== undefined) return await readPatternSection(id, env, args, userId);
          if (args.cursor !== undefined) {
            return toolError(id, { error: "invalid_argument", message: "cursor continues a pattern_id read; pass it together with pattern_id." }, "validation");
          }
          if (typeof args.filename !== "string" || !args.filename) {
            return toolError(id, { error: "invalid_argument", message: "Pass filename, or pattern_id to read one identified section." }, "validation");
          }
          const format = (args.format as string) || "full";
          if (format === "headings") {
            const structure = await getDocumentStructure(
              env,
              args.filename as string,
              args.source as string | undefined,
              userId
            );
            if (!structure) {
              return toolError(id, "Document not found", "not_found");
            }
            return {
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: JSON.stringify(structure, null, 2) }] },
            };
          }

          const doc = await getDocument(env, args.filename as string, args.source as string | undefined, userId);
          if (!doc) {
            return toolError(id, "Document not found", "not_found");
          }
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{
                type: "text",
                text: isPlatformAllowedSource(doc.source) ? doc.content + licenseFooter(doc.source) : doc.content,
              }],
            },
          };
        }

        if (toolName === "list_sources") {
          const sources = await listSources(env, args.source_type as string | undefined, userId);
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(sources.map(withPlatformLicense), null, 2) }] },
          };
        }

        if (toolName === "list_documents") {
          const docs = await listDocuments(
            env,
            args.source as string | undefined,
            args.source_type as string | undefined,
            (args.limit as number) || 100,
            userId
          );
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(docs.map(withPlatformLicense), null, 2) }] },
          };
        }

        if (toolName === "list_path") {
          const entries = await listPath(
            env,
            args.source as string | undefined,
            args.path_prefix as string | undefined,
            (args.depth as number) || 1,
            userId
          );
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(entries, null, 2) }] },
          };
        }

        if (toolName === "feedback") {
          if (args.observation_id !== undefined) {
            const result = await recordObservationFeedback(env, observationRuntime, args);
            return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } };
          }
          const result = await recordFeedback(
            env,
            args.document_id as number,
            args.query as string,
            args.helpfulness as boolean,
            userId
          );
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(result) }] },
          };
        }

        if (toolName === "feedback_stats") {
          const stats = await getFeedbackStats(env, (args.days as number) || 30, (args.limit as number) || 20, userId);
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(stats, null, 2) }] },
          };
        }

        if (toolName === "analyze_verbalization") {
          const refusal = gateLearnerCall(env, toolName, classifyLearnerCaller(env, jwtSubject, rawRequest), typeof args.user_id === "string" && args.user_id.trim() !== "");
          if (refusal) return { jsonrpc: "2.0", id, error: { code: -32001, message: refusal } };
          const result = await analyzeVerbalization(
            env,
            args.text as string,
            args.topic as string | undefined,
            args.domain as string | undefined,
            args.level as string | undefined,
            resolveLearnerId(jwtSubject, args)
          );
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
          };
        }

        if (SERVICE_ONLY_TOOL_NAMES.has(toolName)) {
          // Always enforced, independent of LEARNER_TOOLS_SERVICE_AUTH: these tools are not
          // user-facing, so there is no "observe first" mode.
          const caller = classifyLearnerCaller(env, jwtSubject, rawRequest);
          if (caller.kind !== "service") {
            return { jsonrpc: "2.0", id, error: { code: -32001, message: `${toolName} requires a platform service credential` } };
          }
        }

        if (toolName === CONCEPT_LIST_TOOL) {
          const afterId = parseAfterId(args.after_id);
          const limit = parseLimit(args.limit);
          if (typeof afterId === "string" || typeof limit === "string") {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: String(typeof afterId === "string" ? afterId : limit) } };
          }
          const page = await listConcepts(env, afterId, limit);
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(page, null, 2) }] },
          };
        }

        if (toolName === "graph_stats") {
          const stats = await getGraphStats(env);
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(stats, null, 2) }] },
          };
        }

        if (toolName === "learner_progress") {
          const refusal = gateLearnerCall(env, toolName, classifyLearnerCaller(env, jwtSubject, rawRequest), typeof args.user_id === "string" && args.user_id.trim() !== "");
          if (refusal) return { jsonrpc: "2.0", id, error: { code: -32001, message: refusal } };
          const learnerId = resolveLearnerId(jwtSubject, args);
          if (!learnerId) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: "user_id is required" } };
          }
          const progress = await getLearnerProgress(
            env,
            learnerId,
            args.domain as string | undefined
          );
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(progress, null, 2) }] },
          };
        }

        // --- WP-242 Ф8.4 tools ---

        if (toolName === "concept_status") {
          const t0 = Date.now();
          const concept = await getConceptStatus(env, {
            concept_id: args.concept_id as number | undefined,
            code: args.code as string | undefined,
            name: args.name as string | undefined,
          });
          const latency = Date.now() - t0;

          const queryText = (args.code as string) || (args.name as string) || String(args.concept_id ?? "");
          const queryHash = await hashQuery(normalizeQueryForHash(queryText));
          await logGraphUsageEvent(env, {
            query_text_hash: queryHash,
            query_text_prefix: safeQueryPrefix(queryText),
            tool_name: "concept_status",
            agent_id: null,
            seed_concept_ids: concept ? [concept.id] : [],
            retrieved_concept_ids: concept ? [concept.id] : [],
            traversal_depth: 0,
            latency_ms: latency,
            fallback_reason: concept ? null : "empty_result",
          });

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(concept ?? CONCEPT_NOT_FOUND, null, 2) }],
            },
          };
        }

        if (toolName === "concept_search_by_name") {
          const t0 = Date.now();
          const name = args.name as string;
          const hits = await searchConceptByName(env, name, {
            limit: args.limit as number | undefined,
            include_inactive: args.include_inactive as boolean | undefined,
          });
          const latency = Date.now() - t0;

          const queryHash = await hashQuery(normalizeQueryForHash(name));
          await logGraphUsageEvent(env, {
            query_text_hash: queryHash,
            query_text_prefix: safeQueryPrefix(name),
            tool_name: "concept_search_by_name",
            seed_concept_ids: [],
            retrieved_concept_ids: hits.map((h) => h.id),
            traversal_depth: 0,
            latency_ms: latency,
            fallback_reason: hits.length === 0 ? "empty_result" : null,
          });

          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(hits, null, 2) }] },
          };
        }

        if (toolName === "concept_expand") {
          const t0 = Date.now();

          // Resolve seed(s)
          let seedIds: number[] = [];
          if (Array.isArray(args.concept_ids)) {
            seedIds = (args.concept_ids as number[]).filter((x) => typeof x === "number");
          } else if (typeof args.concept_id === "number") {
            seedIds = [args.concept_id];
          } else if (typeof args.code === "string") {
            const c = await getConceptStatus(env, { code: args.code });
            if (c) seedIds = [c.id];
          }

          if (seedIds.length === 0) {
            const latency = Date.now() - t0;
            const queryText = (args.code as string) || JSON.stringify(args.concept_ids ?? args.concept_id ?? "");
            const queryHash = await hashQuery(normalizeQueryForHash(queryText));
            await logGraphUsageEvent(env, {
              query_text_hash: queryHash,
              query_text_prefix: safeQueryPrefix(queryText),
              tool_name: "concept_expand",
              scenario: (args.scenario as string | undefined) ?? null,
              seed_concept_ids: [],
              retrieved_concept_ids: [],
              traversal_depth: 0,
              latency_ms: latency,
              fallback_reason: "empty_result",
            });
            return {
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: JSON.stringify({ neighbors: [], reason: "seed not resolved" }) }] },
            };
          }

          const result = await expandConcept(env, seedIds, {
            edge_types: args.edge_types as string[] | undefined,
            depth: args.depth as number | undefined,
            limit: args.limit as number | undefined,
          });
          const latency = Date.now() - t0;

          const queryText = (args.code as string) || JSON.stringify(seedIds);
          const queryHash = await hashQuery(normalizeQueryForHash(queryText));
          await logGraphUsageEvent(env, {
            query_text_hash: queryHash,
            query_text_prefix: safeQueryPrefix(queryText),
            tool_name: "concept_expand",
            scenario: (args.scenario as string | undefined) ?? null,
            seed_concept_ids: seedIds,
            retrieved_concept_ids: result.neighbors.map((n) => n.id),
            edge_types_used: result.edge_types_seen,
            traversal_depth: (args.depth as number | undefined) ?? 1,
            latency_ms: latency,
            fallback_reason: result.neighbors.length === 0 ? "empty_result" : null,
          });

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      seeds: seedIds,
                      neighbors: result.neighbors,
                      edges_traversed: result.edges_traversed,
                      edge_types_seen: result.edge_types_seen,
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          };
        }

        if (toolName === "pack_traverse") {
          const t0 = Date.now();
          const seedCodes = (args.seed_codes as string[]) || [];

          const result = await expandArtifact(env, seedCodes, {
            edge_types: args.edge_types as string[] | undefined,
            depth: args.depth as number | undefined,
            limit: args.limit as number | undefined,
          });
          const latency = Date.now() - t0;

          const queryHash = await hashQuery(normalizeQueryForHash(seedCodes.join(",")));
          await logGraphUsageEvent(env, {
            query_text_hash: queryHash,
            query_text_prefix: safeQueryPrefix(seedCodes.join(",")),
            tool_name: "pack_traverse",
            scenario: null,
            seed_concept_ids: [],
            retrieved_concept_ids: result.nodes.map((n) => n.id),
            edge_types_used: result.edge_types_seen,
            traversal_depth: (args.depth as number | undefined) ?? 2,
            latency_ms: latency,
            fallback_reason: result.nodes.length === 0 ? "empty_result" : null,
          });

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      seeds: seedCodes,
                      nodes: result.nodes,
                      edges_traversed: result.edges_traversed,
                      edge_types_seen: result.edge_types_seen,
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          };
        }

        if (toolName === "load_skill") {
          const skillName = args.skill_name as string;
          if (!/^[a-z0-9_-]+$/.test(skillName)) {
            return toolError(id, `Invalid skill name: ${skillName}. Use only lowercase letters, numbers, hyphens and underscores.`, "validation");
          }
          try {
            const filename = `.claude/skills/${skillName}/SKILL.md`;
            const doc = await getDocument(env, filename, "FMT-exocortex-template", userId);
            if (!doc) {
              return toolError(id, `Skill not found: ${skillName}. Use list_documents(source: "FMT-exocortex-template") to discover available skills.`, "not_found");
            }
            return {
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: doc.content }], isError: false },
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            return toolError(id, `Error loading skill: ${msg}`, "upstream");
          }
        }

        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${toolName}` } };
      }

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (err) {
    if (err instanceof ClosedToPlatformError) {
      // The file exists; the owner closed it. "validation": the caller should pick another file,
      // not retry, authenticate or create it anew.
      return toolError(id, { error: "closed_to_platform", path: err.path,
        message: "Файл закрыт владельцем для платформы (platform: closed в шапке): платформа его не выдаёт." }, "validation");
    }
    if (err instanceof ReadFailure) {
      const failure = err.toJSON();
      console.warn(JSON.stringify({ event: "read_dependency_failed", ...failure }));
      return toolError(id, failure, failure.error_code);
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: err instanceof Error ? err.message : "Unknown error" },
    };
  }
}

// --- Reindex helpers ---

async function contentHash(content: string): Promise<string> {
  const data = new TextEncoder().encode(content);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/**
 * Read file from GitHub public API (no auth needed for public repos).
 * Falls back to raw.githubusercontent.com for speed.
 */
async function readFromGitHubPublic(base: string | undefined, filePath: string): Promise<string | null> {
  if (!base) return null;

  // Extract owner/repo from base URL: https://github.com/OWNER/REPO/blob/BRANCH
  const match = base.match(/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)/);
  if (!match) return null;

  const [, owner, repo, branch] = match;
  // filePath from webhook already contains full path from repo root (e.g. "pack/digital-platform/...")
  // Do NOT prepend pathPrefix — it would cause duplication (e.g. "pack/pack/...")
  const fullPath = filePath;

  const resp = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${fullPath}`, {
    headers: { "User-Agent": "aisystant-knowledge-mcp" },
  });

  if (!resp.ok) return null;
  return await resp.text();
}

function fetchGitHubTree(owner: string, repo: string, branch: string, token: string | undefined): Promise<Response> {
  return fetchGitHubApi(`https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`, token);
}

// WP-545 (2026-09-10): without env.GITHUB_TOKEN this endpoint is called unauthenticated (60 req/hour
// per IP, shared across every Worker invocation on this account/region) — a failed response
// needs to say WHETHER retrying makes sense, not just that it failed. A 5xx or network
// hiccup is worth one immediate retry; a rate-limit (403 + Remaining=0, or an explicit
// Retry-After) is not — hammering it again a few hundred ms later only makes the
// window worse, it needs to wait for the actual reset time.
// Shared with retryPendingHeartbeatSources() (below) via the stored `error` text —
// marks a failure a 15-minute retry cannot fix, so catch-up leaves it for tomorrow's
// full runHeartbeat() instead of re-hitting the same dead request every tick.
const TERMINAL_ERROR_TAG = "[terminal-until-next-night]";

function classifyGitHubTreeFailure(resp: Response): { retryable: boolean; resetAt: Date | null } {
  const remaining = resp.headers.get("X-RateLimit-Remaining");
  const reset = resp.headers.get("X-RateLimit-Reset");
  const retryAfter = resp.headers.get("Retry-After");
  if (resp.status === 403 && remaining === "0" && reset) {
    return { retryable: false, resetAt: new Date(Number(reset) * 1000) };
  }
  if (resp.status === 403 && retryAfter) {
    return { retryable: false, resetAt: new Date(Date.now() + Number(retryAfter) * 1000) };
  }
  if (resp.status >= 500) {
    return { retryable: true, resetAt: null };
  }
  return { retryable: false, resetAt: null };
}

/**
 * List all .md files the concept graph of a source is built from, via Trees API (recursive).
 * Returns paths relative to repo root (including pathPrefix if present).
 */
async function listGitHubFiles(source: string, token: string | undefined): Promise<string[]> {
  const config = SOURCE_GITHUB_BASE[source];
  // Both of these are static config errors (missing/malformed registry entry) — a
  // 15-minute retry can't fix a typo, tag terminal same as the HTTP-failure paths below.
  if (!config) throw new Error(`Unknown source: ${source} ${TERMINAL_ERROR_TAG}`);

  const match = conceptGraphBase(source)?.match(/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)/);
  if (!match) throw new Error(`Invalid GitHub base URL for source: ${source} ${TERMINAL_ERROR_TAG}`);
  const [, owner, repo, branch] = match;

  let resp = await fetchGitHubTree(owner, repo, branch, token);
  let failure = resp.ok ? null : classifyGitHubTreeFailure(resp);
  if (failure?.retryable) {
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 500));
    resp = await fetchGitHubTree(owner, repo, branch, token);
    failure = resp.ok ? null : classifyGitHubTreeFailure(resp);
  }
  if (!resp.ok) {
    if (failure?.resetAt) {
      // Parsed back by retryPendingHeartbeatSources() via GITHUB_RATE_LIMIT_RESET_RE —
      // keep this exact "reset_at=<ISO>" shape if you touch this message.
      throw new Error(`GitHub rate-limited for ${source}, reset_at=${failure.resetAt.toISOString()}`);
    }
    // No rate-limit signal — a plain 403/404/etc that a retry a few minutes from now
    // won't fix (bad path, revoked access, real block). Tagged TERMINAL_ERROR_TAG so
    // retryPendingHeartbeatSources() doesn't hammer the same dead request every 15
    // minutes on the same shared GitHub quota it exists to protect.
    throw new Error(`GitHub Trees API ${resp.status} for ${source} ${TERMINAL_ERROR_TAG}`);
  }
  const data = await resp.json() as { tree: Array<{ path: string; type: string }>; truncated?: boolean };
  if (data.truncated) {
    throw new Error(`GitHub tree truncated for ${source} — too many files. Use webhook-based reindex instead. ${TERMINAL_ERROR_TAG}`);
  }
  return data.tree
    .filter((f) =>
      f.type === "blob" &&
      f.path.endsWith(".md") &&
      (!config.pathPrefix || f.path.startsWith(config.pathPrefix))
    )
    .map((f) => f.path);
}

/**
 * Resolve source_type from SOURCE_GITHUB_BASE source name. It must agree with the bulk registry
 * (scripts/sources-platform.json): a refreshed row with another type leaves filtered searches.
 */
export function resolveSourceType(source: string): "pack" | "guides" | "ds" | "content" {
  if (source.startsWith("PACK-")) return "pack";
  if (source.startsWith("DS-")) return "ds";
  if (source === "SPF" || source === "FPF" || source === "ZP") return "pack";
  if (source === "aist-bot-docs") return "ds";
  if (source.startsWith("docs-") || source.endsWith("-docs") || source.startsWith("FMT-")) return "guides";
  return "ds";
}

/**
 * Chunk large file by ## / ### headers / paragraphs.
 * Matches ingest.ts chunkLargeFile() logic for consistency.
 */
function chunkLargeFile(content: string, filename: string): { filename: string; content: string }[] {
  const chunks: { filename: string; content: string }[] = [];

  const titleMatch = content.match(/^#\s+(.+)/m);
  const docTitle = titleMatch ? titleMatch[1].trim() : "";

  const sections = content.split(/^(?=## )/m);

  for (const section of sections) {
    if (section.trim().length < 10) continue;

    const headerMatch = section.match(/^##\s+(.+)/m);
    const sectionName = headerMatch ? headerMatch[1].trim() : "_intro";

    if (section.length <= CHUNK_CHAR_LIMIT) {
      const prefix = docTitle ? `> ${docTitle} > ${sectionName}\n\n` : "";
      chunks.push({ filename: `${filename}::${sectionName}`, content: prefix + section });
    } else {
      const subsections = section.split(/^(?=### )/m);
      for (const subsection of subsections) {
        if (subsection.trim().length < 10) continue;
        const subMatch = subsection.match(/^###\s+(.+)/m);
        const subName = subMatch ? `${sectionName} > ${subMatch[1].trim()}` : sectionName;

        if (subsection.length <= CHUNK_CHAR_LIMIT) {
          const prefix = docTitle ? `> ${docTitle} > ${subName}\n\n` : "";
          chunks.push({ filename: `${filename}::${subName}`, content: prefix + subsection });
        } else {
          const paragraphs = subsection.split(/\n\n+/);
          let accumulator = "";
          let partIndex = 0;
          for (const para of paragraphs) {
            if (accumulator.length + para.length + 2 > CHUNK_CHAR_LIMIT && accumulator.length > 0) {
              const prefix = docTitle ? `> [${filename.split("::")[0]}] ${docTitle} > ${subName} (part ${++partIndex})\n\n` : "";
              chunks.push({ filename: `${filename}::${subName}::part${partIndex}`, content: prefix + accumulator.trim() });
              accumulator = "";
            }
            accumulator += (accumulator ? "\n\n" : "") + para;
          }
          if (accumulator.trim().length >= 10) {
            if (partIndex > 0) {
              const prefix = docTitle ? `> [${filename.split("::")[0]}] ${docTitle} > ${subName} (part ${++partIndex})\n\n` : "";
              chunks.push({ filename: `${filename}::${subName}::part${partIndex}`, content: prefix + accumulator.trim() });
            } else {
              const prefix = docTitle ? `> ${docTitle} > ${subName}\n\n` : "";
              chunks.push({ filename: `${filename}::${subName}`, content: prefix + accumulator.trim() });
            }
          }
        }
      }
    }
  }

  return chunks;
}

/**
 * Reindex specific files from a platform knowledge source.
 * Called by Gateway webhook after push to PACK, SPF, FPF repos.
 * Reads files from GitHub public API, chunks, embeds, upserts to Neon.
 */
export async function reindexFiles(env: Env, req: ReindexRequest): Promise<{ processed: number; deleted: number; skipped: number; errors: string[]; status?: string; reason?: string }> {
  const sql = db(env);
  const result = { processed: 0, deleted: 0, skipped: 0, errors: [] as string[] };

  if (!SOURCE_GITHUB_BASE[req.source]) {
    // 2xx skip, not an `errors` entry (WP-545 Ф13): the webhook fans every push to this
    // endpoint regardless of prefix (e.g. every personal "DS-*" repo, not only platform ones),
    // so "unknown to this worker" is the normal state for a personal source, not an anomaly —
    // treating it as a partial failure paged the pilot's own knowledge-mcp partial-failure
    // alert on every single push to their personal governance repo. Still logged, for the rare
    // genuine case of a forgotten platform-repo registration.
    console.warn(JSON.stringify({ phase: "platform_source_unknown", source: req.source }));
    return { ...result, status: "skipped", reason: "unknown_platform_source" };
  }

  // A push to the Russian original says nothing about the English edition the texts come from:
  // a new file is not translated yet and a removed one may still be published. These texts change
  // only through scripts/ingest.ts, from a clone of the English edition (WP-581).
  if (CONCEPT_GRAPH_GITHUB_BASE[req.source]) {
    return { ...result, status: "skipped", reason: "texts_from_translated_edition" };
  }

  // WP-589 F31 (DP.ARCH.015 §3.4): a personal (L4) source is indexed only by the personal pipeline,
  // which checks the person's search list. This call carries no user, and this database keeps an old
  // copy of user_sources without repository ids or a search list, so it cannot apply that rule.
  if (!L2_PLATFORM_SOURCES.has(req.source)) {
    console.warn(JSON.stringify({ phase: "platform_l4_skipped", source: req.source }));
    return { ...result, status: "skipped", reason: "personal_source_indexed_by_personal_pipeline" };
  }
  const registered = await sql`SELECT 1 FROM user_sources WHERE source = ${req.source} LIMIT 1`;
  if (registered.length > 0) {
    result.errors.push(`Conflict: ${req.source} is L2 platform but registered in user_sources`);
    return result;
  }

  // WP-596 F7: classification metadata (not access control). Only L2 platform methodology reaches here.
  const sourceClass = "methodology";
  const sourceOwner = "platform";

  const sourceType = resolveSourceType(req.source);
  const sourceConfig = SOURCE_GITHUB_BASE[req.source];
  const pathPrefix = sourceConfig?.pathPrefix || "";

  for (const file of req.files) {
    if (!file.path.endsWith(".md")) {
      result.skipped++;
      continue;
    }

    // Normalize: strip pathPrefix from webhook path to match ingest.ts filenames in DB.
    // Webhook sends "pack/digital-platform/..." but DB stores "digital-platform/..."
    const dbFilename = pathPrefix && file.path.startsWith(pathPrefix)
      ? file.path.slice(pathPrefix.length)
      : file.path;

    // WP-268 cut-over notes для INSERT в knowledge_chunk:
    //  - collection_kind: 'platform' (only L2 sources are indexed here, WP-589 F31)
    //  - account_id: NULL for platform rows
    //  - source_uri = legacy filename
    //  - source_kind = legacy source_type
    //  - search_vector — generated stored, не передаём
    //  - Уникальность для ON CONFLICT: idx_kc_source_account (source_uri, source, COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid))
    //    создаётся в mvp/016 одновременно с retrieval_feedback DDL.
    const collectionKind = "platform";
    const accountUuid: string | null = null;
    try {
      if (file.action === "removed") {
        // WP-7 Ф-L2-PRIVACY: account_id фильтр чтобы L4-источник не прибил чужие L2 чанки с тем же source_uri
        await sql`DELETE FROM ${sql.unsafe(knowledgeChunkTable)} WHERE source = ${req.source}
          AND (source_uri = ${dbFilename} OR starts_with(source_uri, ${dbFilename + "::"}))
          AND (account_id IS NOT DISTINCT FROM ${accountUuid}::uuid)`;
        result.deleted++;
        continue;
      }

      // Read content from GitHub public API (use full path from repo root)
      const content = await readFromGitHubPublic(sourceConfig.base, file.path);
      if (!content) {
        result.errors.push(`Cannot read ${file.path} from GitHub for source ${req.source}`);
        continue;
      }

      const sizeRejection = checkFileSizeAdmission(content.length);
      if (sizeRejection) {
        result.skipped++;
        // Unlike the hash-match skip below, this file will never become
        // searchable as-is — the caller needs to see that, not read
        // "skipped" as "already up to date" (WP-532, 2026-09-02).
        result.errors.push(`${file.path}: ${sizeRejection}`);
        continue;
      }

      // Check hash — skip if unchanged
      const hash = await contentHash(content);
      const existing = await sql`SELECT hash FROM ${sql.unsafe(knowledgeChunkTable)} WHERE source_uri = ${dbFilename} AND source = ${req.source} LIMIT 1`;
      if (existing.length > 0 && existing[0].hash === hash) {
        result.skipped++;
        continue;
      }

      // Build the replacement before touching the visible document. A failed
      // embedding or write leaves the previous version searchable.
      const deleteOldDocument = sql`DELETE FROM ${sql.unsafe(knowledgeChunkTable)} WHERE source = ${req.source}
        AND (source_uri = ${dbFilename} OR starts_with(source_uri, ${dbFilename + "::"}))
        AND (account_id IS NOT DISTINCT FROM ${accountUuid}::uuid)`;

      if (content.length > LARGE_FILE_THRESHOLD) {
        const chunks = chunkLargeFile(content, dbFilename);
        const embeddings: number[][] = [];
        const chunkHashes: string[] = [];
        for (const chunk of chunks) {
          embeddings.push(await getEmbedding(env.OPENROUTER_API_KEY, chunk.content.slice(0, CHUNK_CHAR_LIMIT)));
          chunkHashes.push(await contentHash(chunk.content));
        }

        await sql.transaction([
          deleteOldDocument,
          sql`
            INSERT INTO ${sql.unsafe(knowledgeChunkTable)}
              (chunk_id, document_path, paragraph_pos, content_hash, source_uri, content, source, source_kind, hash, embedding, account_id, collection_kind, source_class, source_owner)
            VALUES
              (${dbFilename + '::p0'}, ${dbFilename}, 0, ${hash}, ${dbFilename}, ${content}, ${req.source}, ${sourceType}, ${hash}, NULL,
               ${accountUuid}::uuid, ${collectionKind}, ${sourceClass}, ${sourceOwner})
            ON CONFLICT (source_uri, source, COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid))
              DO NOTHING
          `,
          ...chunks.map((chunk, index) => {
            const chunkPos = index + 1;
            const vec = `[${embeddings[index].join(",")}]`;
            const chunkHash = chunkHashes[index];
            return sql`
              INSERT INTO ${sql.unsafe(knowledgeChunkTable)}
                (chunk_id, document_path, paragraph_pos, content_hash, source_uri, content, source, source_kind, hash, embedding, parent_chunk_id, account_id, collection_kind, source_class, source_owner)
              VALUES (
                ${chunk.filename + '::p' + chunkPos}, ${chunk.filename}, ${chunkPos}, ${chunkHash},
                ${chunk.filename}, ${chunk.content}, ${req.source}, ${sourceType}, ${chunkHash},
                ${vec}::vector,
                (SELECT chunk_uuid FROM ${sql.unsafe(knowledgeChunkTable)} WHERE source_uri = ${dbFilename} AND source = ${req.source} LIMIT 1),
                ${accountUuid}::uuid, ${collectionKind}, ${sourceClass}, ${sourceOwner}
              )
              ON CONFLICT (source_uri, source, COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid))
                DO NOTHING
            `;
          }),
        ]);
      } else {
        const embedding = await getEmbedding(env.OPENROUTER_API_KEY, content.slice(0, CHUNK_CHAR_LIMIT));
        const vec = `[${embedding.join(",")}]`;

        await sql.transaction([
          deleteOldDocument,
          sql`
            INSERT INTO ${sql.unsafe(knowledgeChunkTable)}
              (chunk_id, document_path, paragraph_pos, content_hash, source_uri, content, source, source_kind, hash, embedding, account_id, collection_kind, source_class, source_owner)
            VALUES
              (${dbFilename + '::p0'}, ${dbFilename}, 0, ${hash}, ${dbFilename}, ${content}, ${req.source}, ${sourceType}, ${hash}, ${vec}::vector,
               ${accountUuid}::uuid, ${collectionKind}, ${sourceClass}, ${sourceOwner})
            ON CONFLICT (source_uri, source, COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid))
              DO NOTHING
          `,
        ]);
      }

      result.processed++;
    } catch (err) {
      result.errors.push(`${file.path}: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }

  return result;
}

// WP-560 Ф11 (cold-review follow-up): pure decision extracted out of scheduled()
// so the branch itself is unit-testable without mocking Cloudflare's runtime or
// the three side-effecting jobs it dispatches to. A silent fallthrough here is
// exactly the bug class that nearly dropped the daily PACK/FPF heartbeat earlier
// today (WP-560 Ф11 incident) — this function is what src/index.test.ts asserts
// against for every (mode, cron) combination that can occur.
export function resolveScheduledJob(mode: McpMode, cron: string): "watchdog" | "skills" | "heartbeat" {
  if (mode === "private") return "watchdog";
  if (cron === "*/15 * * * *") return "skills";
  return "heartbeat";
}

// --- HTTP server ---

// WP-560 Ф19: tool names this worker serves, so the ingress log names a known tool and
// collapses anything else to "other".
const KNOWN_TOOL_NAMES = new Set<string>([...TOOLS, ...PRIVATE_TOOLS].map(tool => tool.name).concat([...WITHDRAWN_TOOL_MESSAGES.keys()]));

function logIngress(request: Request, env: Env, details: { jwtSubject?: string; jwtChecked?: boolean; body?: unknown } = {}): void {
  console.log(JSON.stringify(buildIngressEvent(request, env.MCP_MODE === "private" ? "private" : "public", {
    ...details,
    isKnownTool: name => KNOWN_TOOL_NAMES.has(name),
    serviceHeaderName: SERVICE_AUTH_HEADER,
  })));
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    // WP-268 Phase 3: Schema parameterization for database migrations
    initTables(env);

    const url = new URL(request.url);
    // /mcp POST is logged after its body is parsed, so the line can name the RPC method and tool.
    if (!(url.pathname === "/mcp" && request.method === "POST")) logIngress(request, env);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, x-trace-id",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      const traceId = request.headers.get("x-trace-id") || undefined;

      // WP-410 Q1: resolve operating mode. Unknown MCP_MODE → fail-closed HTTP 500.
      let mode: McpMode;
      try {
        mode = resolveMode(env.MCP_MODE);
      } catch (err) {
        logIngress(request, env);
        console.error("[mcp] MCP_MODE misconfigured:", err instanceof Error ? err.message : err);
        return new Response(JSON.stringify({ error: "Server misconfigured: invalid MCP_MODE" }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // JWT verification (B4.21): verify Bearer token locally.
      // If Authorization header is present → MUST be a valid JWT; no x-user-id fallback
      // (prevents spoofing userId with an expired/invalid token + custom x-user-id).
      // If no Authorization header → fall back to x-user-id for internal/platform requests
      // (e.g. reindexer calls that don't carry a user token).
      let userId: string | undefined;
      let jwtSubject: string | undefined; // set only by a verified JWT, never by x-user-id
      const authHeader = request.headers.get("Authorization");
      if (authHeader?.startsWith("Bearer ") && env.ORY_URL) {
        const token = authHeader.slice(7);
        let sub: string | null;
        try {
          sub = await verifyJwtLocally(env.ORY_URL, token);
        } catch (err) {
          // A failing token check still leaves its ingress line; the error propagates as before.
          logIngress(request, env, { jwtChecked: true });
          throw err;
        }
        userId = sub ?? undefined;
        jwtSubject = userId;
        // Note: opaque tokens (from Gateway /userinfo flow) return null sub → userId=undefined,
        // treated as unauthenticated. Gateway should only forward JWTs to knowledge-mcp.
      } else {
        userId = request.headers.get("x-user-id") || undefined;
      }

      const jwtChecked = !!(authHeader?.startsWith("Bearer ") && env.ORY_URL);
      let body: McpRequest;
      try {
        body = (await request.json()) as McpRequest;
      } catch (err) {
        // Malformed bodies still leave a line (probing direct callers matter here); the
        // error propagates exactly as before.
        logIngress(request, env, { jwtSubject, jwtChecked, body: PARSE_FAILED });
        throw err;
      }
      logIngress(request, env, { jwtSubject, jwtChecked, body });
      const response = await handleMcpRequest(body, env, userId, mode, request, jwtSubject,
        ctx ? { verifiedAccountId: jwtSubject, waitUntil: task => ctx.waitUntil(task) } : undefined);
      const responseHeaders: Record<string, string> = {
        ...corsHeaders,
        "Content-Type": "application/json",
      };
      if (traceId) {
        responseHeaders["x-trace-id"] = traceId;
      }
      return new Response(JSON.stringify(response), {
        headers: responseHeaders,
      });
    }

    // Reindex endpoint — called by Gateway webhook handler after push to platform repos
    if (url.pathname === "/reindex" && request.method === "POST") {
      // Fail closed: with no secret configured at all this endpoint used to
      // accept ANY caller (`if (env.REINDEX_SECRET) {...}` with no else —
      // peer-review finding, verify session 30.08). Either the platform secret
      // (public worker) or the personal push-webhook secret (shared worker,
      // WP-7 Ф95) must match.
      const configuredSecrets = [env.REINDEX_SECRET, env.PERSONAL_REINDEX_SECRET].filter((s): s is string => !!s);
      if (configuredSecrets.length === 0) {
        return new Response(JSON.stringify({ error: "Service Unavailable", reason: "reindex_secret_not_configured" }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const auth = request.headers.get("Authorization");
      const presented = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!presented || !configuredSecrets.some(s => secretsEqual(presented, s))) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      // Isolation guard (WP-7 Ф100 cutover, WP-545 Ф13): a personal push authenticated by
      // PERSONAL_REINDEX_SECRET must never fall through to the PLATFORM indexer below — that
      // would write personal files into the shared platform tables. Equal secrets make the two
      // callers indistinguishable, so that misconfiguration also fails closed.
      if (env.REINDEX_SECRET && env.PERSONAL_REINDEX_SECRET && secretsEqual(env.REINDEX_SECRET, env.PERSONAL_REINDEX_SECRET)) {
        return new Response(JSON.stringify({ error: "Service Unavailable", reason: "reindex_secrets_not_distinguishable" }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const isPlatformCaller = !!env.REINDEX_SECRET && secretsEqual(presented, env.REINDEX_SECRET);
      const isPersonalCaller = !isPlatformCaller && !!env.PERSONAL_REINDEX_SECRET && secretsEqual(presented, env.PERSONAL_REINDEX_SECRET);

      if (isPersonalCaller) {
        // WP-545 Ф13: personal source, incremental push-triggered reindex — queues the pushed
        // files through the same REINDEX_QUEUE/handleQueue path the full-reindex flow already
        // uses (kind='incremental'), instead of the unconditional 403 this route used to answer
        // (WP-7 Ф100 fail-closed guard, live 30.08-18.09, closed by this phase). Design consensus
        // + implementation review: peer-sessions 2026-09-18-11-wp545-f13-personal-reindex and
        // 2026-09-18-12-wp545-f13-reindex-impl (Kimi + Codex).
        if (env.MCP_MODE !== "private" || !env.DATABASE_URL || !env.REINDEX_QUEUE) {
          return new Response(JSON.stringify({ error: "Service Unavailable", reason: "personal_reindex_unavailable" }), {
            status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const body = (await request.json()) as ReindexRequest;
        if (!body.user_id) {
          return new Response(JSON.stringify({ error: "Bad Request", reason: "user_id_required" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const result = await startIncrementalReindexJob(env, body.user_id, body.source, body.files);
        console.log(JSON.stringify({
          phase: "personal_reindex_webhook",
          user_id_prefix: body.user_id.slice(0, 8),
          source: body.source,
          files_count: body.files.length,
          result_status: result.status,
          job_id: result.job_id,
          reason: result.reason,
        }));

        if (result.status === "failed") {
          return new Response(JSON.stringify({ error: "Internal Server Error", message: result.message }), {
            status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(
          result.status === "queued"
            ? { status: "queued", job_id: result.job_id }
            : { status: "skipped", reason: result.reason, rejected_paths: result.rejected_paths }
        ), {
          status: result.status === "queued" ? 202 : 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (!isPlatformCaller) {
        return new Response(JSON.stringify({ error: "Forbidden", reason: "caller_not_recognized" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const body = (await request.json()) as ReindexRequest;
      const chunkResult = await reindexFiles(env, body);

      // WP-339 Ф3: Incremental concept graph update for Pack sources
      let graphResult;
      if (body.source.startsWith("PACK-")) {
        graphResult = await reindexConceptsForFiles(
          env,
          body.source,
          body.files,
          (path: string) => readFromGitHubPublic(conceptGraphBase(body.source), path)
        );
        if (graphResult.errors.length > 0) {
          console.error(
            `[reindex] ${body.source}: concept graph ${graphResult.errors.length} file error(s), first: ${graphResult.errors[0]}`
          );
        }
      }

      return new Response(JSON.stringify({ chunks: chunkResult, graph: graphResult }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // WP-545 Ф5: ported from personal-knowledge-mcp (WP-7 Ф100 canonical-owner cut-over).
    // Missed by the Ф5 functional-completeness gate — github-integration-service calls both
    // routes on every new repo connect / rename, found only by a live post-cutover 404 probe.
    if (url.pathname === "/reindex-full" && request.method === "POST") {
      const authHeader = request.headers.get("Authorization");
      if (!authHeader?.startsWith("Bearer ")) {
        return new Response(JSON.stringify({ error: "Unauthorized", reason: "missing_token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
        });
      }
      const token = authHeader.slice(7);
      const body = await parseJsonBody<{ source?: string; user_id?: string }>(request);
      if (!body?.source || typeof body.source !== "string") {
        return new Response(JSON.stringify({ error: "Bad Request", reason: "missing_source" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const effectiveUserId = await resolveServiceOrUserAuth(env, token, body.user_id);
      if (!effectiveUserId) {
        return new Response(JSON.stringify({ error: "Unauthorized", reason: "invalid_token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json", "WWW-Authenticate": "Bearer error=\"invalid_token\"" },
        });
      }
      if (effectiveUserId === "bad_request") {
        return new Response(JSON.stringify({ error: "Bad Request", reason: "user_id_required_for_service_auth" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const result = await startReindexJob(env, effectiveUserId, body.source);
      return new Response(JSON.stringify(result), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Bridge scope auto-provision: when a personal repo is added, ensure the bridge
    // write-scope exists so personal_write does not fail with scope_not_found.
    // Auth mirrors /reindex-full.
    if (url.pathname === "/provision-bridge-scopes" && request.method === "POST") {
      const authHeader = request.headers.get("Authorization");
      if (!authHeader?.startsWith("Bearer ")) {
        return new Response(JSON.stringify({ error: "Unauthorized", reason: "missing_token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
        });
      }
      const token = authHeader.slice(7);
      const body = await parseJsonBody<{ source?: string; user_id?: string }>(request);
      if (!body?.source || typeof body.source !== "string") {
        return new Response(JSON.stringify({ error: "Bad Request", reason: "missing_source" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const effectiveUserId = await resolveServiceOrUserAuth(env, token, body.user_id);
      if (!effectiveUserId) {
        return new Response(JSON.stringify({ error: "Unauthorized", reason: "invalid_token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json", "WWW-Authenticate": "Bearer error=\"invalid_token\"" },
        });
      }
      if (effectiveUserId === "bad_request") {
        return new Response(JSON.stringify({ error: "Bad Request", reason: "user_id_required_for_service_auth" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Ownership check: a valid token proves who is calling, not that `source` belongs
      // to them. Require an active user_sources row — the webhook path already INSERTs
      // it synchronously before this fire-and-forget call.
      //
      // WP-545 Ф5 hotfix (found live in the observation window, 31.08): user_sources
      // lives in the PERSONAL database (env.DATABASE_URL via personalDb), the same
      // place resolveUserContext/connectSource read it — not in the shared knowledge
      // database that db(env) connects to. The ported code used db(env) (correct in
      // the old single-purpose personal-tree, where "the database" WAS the personal
      // one) and threw `relation "knowledge.user_sources" does not exist` on every
      // real call: two production repo-connect attempts failed this way before the fix.
      const sql = personalDb(env);
      const userSourcesTable = KNOWLEDGE_TABLES.user_sources(getKnowledgeSchema(env));
      const ownedSourceRows = await sql`
        SELECT github_owner, github_repo FROM ${sql.unsafe(userSourcesTable)}
        WHERE user_id = ${effectiveUserId} AND source = ${body.source} AND active = true
        LIMIT 1
      `;
      if (ownedSourceRows.length === 0) {
        return new Response(JSON.stringify({ error: "Forbidden", reason: "source_not_owned" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      // WP-5 Ф66 (2026-10-29): the webhook sends only the short source name, so without the
      // owner provisionBridgeScopes skipped the run_strategist/run_extractor server-scope for
      // every personal source. The owner/repo comes from the same row that proved ownership.
      const { github_owner: owner, github_repo: repo } = ownedSourceRows[0] as {
        github_owner: string | null; github_repo: string | null;
      };
      const fullRepo = owner && repo ? `${owner}/${repo}` : undefined;

      let scopeProvisioning: "ok" | "failed" | "skipped" = "skipped";
      if (env.INDICATORS_DATABASE_URL) {
        try {
          await provisionBridgeScopes(neon(env.INDICATORS_DATABASE_URL), effectiveUserId, body.source, fullRepo);
          scopeProvisioning = "ok";
        } catch (err) {
          scopeProvisioning = "failed";
          // Detail stays server-side (may carry SQL/table names) — the client only gets
          // the stable "failed" status, never the raw exception text.
          console.error(JSON.stringify({
            phase: "bridge_scopes_provision_failed",
            severity: "error",
            user_id_prefix: effectiveUserId.slice(0, 8),
            source: body.source,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      }

      return new Response(JSON.stringify({
        source: body.source,
        user_id: effectiveUserId,
        scope_provisioning: scopeProvisioning,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // WP-532 Ф9: deliberate trigger for the batched full-ingest of oversized platform documents
    // (FPF-Spec.md). The daily cron is the normal path; this route lets a person start the FIRST
    // live run and watch it, and lets a dry run report the plan (chunk count, queue messages,
    // skip reason) without writing anything. dry_run defaults to TRUE — writing needs an explicit
    // `"dry_run": false`. Same platform secret as /reindex; never available on the personal worker.
    if (url.pathname === "/full-ingest" && request.method === "POST") {
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      if (resolveMode(env.MCP_MODE) === "private") {
        return json(503, { error: "Service Unavailable", reason: "not_available_in_private_mode" });
      }
      if (!env.REINDEX_SECRET) {
        return json(503, { error: "Service Unavailable", reason: "reindex_secret_not_configured" });
      }
      if (env.PERSONAL_REINDEX_SECRET && secretsEqual(env.REINDEX_SECRET, env.PERSONAL_REINDEX_SECRET)) {
        return json(503, { error: "Service Unavailable", reason: "reindex_secrets_not_distinguishable" });
      }
      const auth = request.headers.get("Authorization");
      const presented = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!presented || !secretsEqual(presented, env.REINDEX_SECRET)) {
        return json(401, { error: "Unauthorized" });
      }
      let body: { source?: string; path?: string; dry_run?: boolean; prune?: boolean; max_ratio?: number };
      try {
        body = ((await request.json()) ?? {}) as typeof body;
      } catch {
        return json(400, { error: "Bad Request", reason: "invalid_json" });
      }
      const source = typeof body.source === "string" ? body.source : "";
      if (!FULL_INGEST_SOURCES.includes(source)) {
        return json(400, { error: "Bad Request", reason: "source_not_in_full_ingest_sources", allowed: FULL_INGEST_SOURCES });
      }
      const dryRun = body.dry_run !== false;
      try {
        // WP-596 Ф14: one-off cleanup above the daily guard (max_ratio), e.g. after a folder move that
        // touched more than PRUNE_MAX_RATIO of the files. dry_run defaults to true here as well.
        if (body.prune === true) {
          const maxRatio = body.max_ratio;
          if (maxRatio !== undefined && !(typeof maxRatio === "number" && maxRatio >= 0 && maxRatio <= 1)) {
            return json(400, { error: "Bad Request", reason: "max_ratio_must_be_between_0_and_1" });
          }
          const tree = await listGitHubFilesWithSize(source, env.GITHUB_TOKEN);
          const prune = await pruneMissingPlatformFiles(env, source, tree.map((f) => f.path), { maxRatio, dryRun });
          console.log(JSON.stringify({ phase: "full_ingest_manual_prune", source, dry_run: dryRun, blocked: prune.blocked, planned: prune.planned.length, deleted_files: prune.deletedFiles }));
          return json(200, { source, dry_run: dryRun, prune });
        }
        const results = await runOversizedFullIngest(env, source, { dryRun, path: body.path });
        console.log(JSON.stringify({ phase: "full_ingest_manual_trigger", source, dry_run: dryRun, results }));
        return json(200, { source, dry_run: dryRun, results });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(JSON.stringify({ phase: "full_ingest_manual_trigger_failed", source, dry_run: dryRun, error: message }));
        return json(502, { error: "Bad Gateway", message });
      }
    }

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({
        ok: true,
        version: env.CF_VERSION_METADATA ?? null,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/") {
      // WP-560 Ф11: durable, not in-memory — a module-level timestamp would reset
      // on any cold start of any one Worker isolate and could read back "never
      // updated" even right after a real successful run on a different isolate.
      // One indexed SELECT is an acceptable cost for a low-QPS health endpoint;
      // correctness matters more than shaving a DB round-trip here.
      let skillsLastReindexedAt: string | null = null;
      try {
        const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));
        const freshTable = HEALTH_TABLES.graph_freshness_events(getHealthSchema(env));
        const [row] = await healthSql`
          SELECT created_at FROM ${healthSql.unsafe(freshTable)}
          WHERE source = ${SKILLS_HEARTBEAT_SOURCE_LABEL} AND reindexed = true
          ORDER BY created_at DESC LIMIT 1
        `;
        skillsLastReindexedAt = row ? new Date(row.created_at as string).toISOString() : null;
      } catch (e) {
        console.error(JSON.stringify({ phase: "health_skills_reindex_lookup_failed", error: e instanceof Error ? e.message : String(e) }));
      }

      return new Response(
        JSON.stringify({
          name: "Knowledge MCP Server",
          version: "4.1.0",
          description: "Hybrid MCP — OpenAI Embeddings + Neon pgvector + pg_trgm + LLM Reranking + Parent Retrieval",
          mcp_endpoint: "/mcp",
          tools: TOOLS.map((t) => t.name),
          source_types: ["pack", "guides", "ds", "content"],
          skills_last_reindexed_at: skillsLastReindexedAt,
        }),
        { headers: { "Content-Type": "application/json", ...corsHeaders } }
      );
    }

    return new Response("Not found", { status: 404, headers: corsHeaders });
  },

  // WP-339 Ф5+Ф6 (public deploy) / WP-410 срез-2b Деплой-2 группа В (private deploy): the same
  // cron trigger fires a different job depending which wrangler config it was deployed with and,
  // on the public deploy, which of the two crons in wrangler.toml actually fired — Cloudflare
  // passes the matched cron string on `_event.cron`, not just "the schedule ran".
  //
  // public knowledge-mcp's wrangler.toml already ran "30 0 * * *" daily before WP-560 Ф11 (a
  // corrected finding: an earlier version of this comment claimed the public deploy had no
  // [triggers] at all and that runHeartbeat had never fired in production — both false, caught
  // only after the pilot pasted the actual file content, which this environment cannot read
  // directly). WP-560 Ф11 added a second cron, "*/15 * * * *", for the new narrow
  // rebuildSkillsIndex() — it must not replace the daily tick's call to runHeartbeat() (PACK-*
  // drift-check + FPF full-ingest, WP-532), so scheduled() branches on which cron actually fired.
  // private personal-knowledge-mcp's wrangler.private.toml runs its own 15-min cron for the
  // reindex watchdog, not the public drift-check heartbeat (which needs KNOWLEDGE_DATABASE_URL,
  // not bound on that deploy).
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // WP-560 Ф11 incident: rebuildSkillsIndex/runHeartbeat both read the module-level
    // table vars that used to be assigned only in fetch() — a cron-triggered isolate
    // never runs fetch() first. See initTables() above for the full incident note.
    initTables(env);
    const job = resolveScheduledJob(resolveMode(env.MCP_MODE), _event.cron);
    if (env.RETRIEVAL_OBSERVATION_DATABASE_URL) ctx.waitUntil(expireObservations(env));
    if (job === "watchdog") {
      ctx.waitUntil(handleWatchdog(env));
    } else if (job === "skills") {
      // WP-545 (2026-09-10): catch-up runs after the skills rebuild, not concurrently
      // with it — both hit GitHub's API, and running them back-to-back rather than in
      // parallel avoids doubling up on the same rate-limit window.
      ctx.waitUntil((async () => {
        await rebuildSkillsIndex(env);
        await retryPendingHeartbeatSources(env);
        // WP-532 Ф9: DB-only, no GitHub calls — doesn't compete for the rate-limit
        // window the two calls above are sequenced to protect.
        await retryStalledFullIngestSwaps(env);
        await abandonStaleFullIngestRuns(env);
      })());
    } else {
      ctx.waitUntil(runHeartbeat(env));
    }
  },

  // WP-410 срез-2b Деплой-2 группа Б: real consumer, ported from personal-knowledge-mcp
  // (see ./layers/reindex.ts). Only private-mode deploys bind REINDEX_QUEUE at all (public
  // knowledge-mcp's wrangler.toml has no [[queues]] section) — the mode check is defensive,
  // matching the scheduled() heartbeat-skip pattern above, not an expected runtime path.
  async queue(batch: MessageBatch<ReindexBatchMessage | FullIngestBatchMessage>, env: Env): Promise<void> {
    // WP-532 Ф9: attemptFullIngestSwap() reads the shared knowledgeChunkTable module-
    // level variable (see initTables() and the WP-560 Ф11 incident note on it) — queue()
    // never needed it before (handleQueue()/layers/reindex.ts resolve their own table
    // references per-call), so this entry point never called initTables(). Same bug
    // class Ф11 already fixed for scheduled(), just not here since nothing exercised it.
    initTables(env);
    // WP-532 Ф9: FULL_INGEST_QUEUE_NAME is bound only on the public deployment (unlike
    // REINDEX_QUEUE below, which is private-only) — routed first, by queue name, before
    // the private-mode gate that would otherwise reject it.
    // A public deployment binds exactly one queue consumer (this one), so any batch it receives
    // belongs here even if the queue was created under another name — silently acknowledging an
    // unknown queue's messages would hide a naming slip until the run times out.
    if (batch.queue === FULL_INGEST_QUEUE_NAME || resolveMode(env.MCP_MODE) !== "private") {
      await handleFullIngestBatch(batch as MessageBatch<FullIngestBatchMessage>, env);
      return;
    }
    await handleQueue(batch as MessageBatch<ReindexBatchMessage>, env);
  },
};

// --- WP-339 Ф5+Ф6: Heartbeat + drift detector ---

// Pack sources checked on every heartbeat run. Mirrors PACK-* keys in SOURCE_GITHUB_BASE.
export const HEARTBEAT_PACK_SOURCES = Object.keys(SOURCE_GITHUB_BASE).filter(
  (s) => s.startsWith("PACK-")
);

const DRIFT_ALERT_THRESHOLD = 5;
const STALENESS_ALERT_HOURS = 48;

// WP-532 (2026-09-02): sources with no push-webhook and no place in the PACK-* drift
// check above. Two separate gaps, both closed the same way for now:
// (1) the owner hasn't installed the GitHub App on their account (verified via
//     `knowledge.github_installations` — zero rows for e.g. ailev/FPF), so GitHub never
//     calls this service's /github/webhook for their pushes;
// (2) HEARTBEAT_PACK_SOURCES only covers "PACK-*" names, and even if it didn't,
//     the loop above calls reindexConceptsForFiles() — the concept-graph indexer
//     (concept_graph.concepts/edges), not reindexFiles() — so it wouldn't touch the
//     knowledge_chunk rows knowledge_search actually reads (concept-indexer.ts says as
//     much: "Non-Pack sources ... remain in full ingest").
// This is a daily full pass through reindexFiles() instead — see syncFullIngestSource().
//
// SPF added 2026-09-29 (peer-session Claude+Kimi+Codex, WP-532): same gap as FPF —
// SPF has no GitHub App installed and isn't a PACK-* name, so neither the webhook nor
// the drift-heartbeat above ever touches it. Unlike FPF, SPF is the pilot's own repo
// (TserenTserenov/SPF, not an external author's) — pushing to it is the pilot's own
// action, so there's no cross-owner consistency question, only "server sees only what
// was pushed, not uncommitted local edits" (same as every other source here). Measured
// before adding: 46 .md files, 288KB total (github API, 2026-09-29) — same order of
// magnitude as FPF's 7 files, well inside the per-file MAX_FILE_CHARS limit and no
// concern for Worker CPU time. Not gated on "FPF has run stably for a while" as the
// previous comment here planned — that couldn't be checked (see syncFullIngestSource's
// health-write addition, same commit): there was no queryable row for FPF's daily run
// at all until this change, only Worker console logs. Going in in the same commit as
// that observability fix rather than waiting on a signal nothing was producing.
export const FULL_INGEST_SOURCES = ["FPF", "SPF"];

// WP-532 Ф10 (2026-10-02): pure decision extracted out of runHeartbeat() so the order is
// unit-testable without mocking GitHub, OpenRouter and two Neon databases — same reasoning
// as resolveScheduledJob() above (WP-560 Ф11: "a silent fallthrough/reorder here is exactly
// the bug class that nearly dropped the daily PACK/FPF heartbeat"). FULL_INGEST_SOURCES first:
// FPF/SPF get one chance a day to run the batched full-ingest of oversized documents, and a
// pack source whose own reindex overruns this invocation's time budget (live case,
// 2026-10-02: PACK-digital-platform, 1735 files, four consecutive timeouts) must not be able
// to consume the whole budget before FPF/SPF even start.
//
// Temporary mitigation, not a fix: both groups still run sequentially, one `await` after
// another, inside the same invocation's time budget — this only changes WHICH group goes
// first, not whether a slow one can still exhaust that budget. If FPF or SPF's ordinary
// (non-batched) reindexFiles() path ever has to process a large diff the same way
// PACK-digital-platform does today, it would now delay or block every pack source instead.
// The real fix is the same kind of batched, resumable, time-boxed processing WP-532 Ф9
// already built for one oversized document, generalized to a source's whole file list —
// tracked as a capture, not a new work item invented here.
export function heartbeatSourceOrder(): { first: readonly string[]; second: readonly string[] } {
  return { first: FULL_INGEST_SOURCES, second: HEARTBEAT_PACK_SOURCES };
}

interface GitHubFileMeta {
  path: string;
  /** Bytes, from the GitHub Trees API — not the same unit as MAX_FILE_CHARS (JS string
   *  length). See partitionFilesBySize(). */
  size: number;
  /** Git blob SHA — content-addressed, immutable. WP-532 Ф9: batched full-ingest pins
   *  this before enqueueing so every batch fetches the exact same bytes regardless of
   *  what happens on the branch afterward (readGitHubBlobBySha), not a second read of
   *  "whatever HEAD is now". */
  sha: string;
}

async function listGitHubFilesWithSize(source: string, token: string | undefined): Promise<GitHubFileMeta[]> {
  const config = SOURCE_GITHUB_BASE[source];
  if (!config) throw new Error(`Unknown source: ${source}`);

  const match = config.base.match(/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)/);
  if (!match) throw new Error(`Invalid GitHub base URL for source: ${source}`);

  const [, owner, repo, branch] = match;
  const resp = await fetchGitHubTree(owner, repo, branch, token);

  if (!resp.ok) throw new Error(`GitHub Trees API ${resp.status} for ${source}`);
  const data = await resp.json() as { tree: Array<{ path: string; type: string; size?: number; sha: string }>; truncated?: boolean };
  if (data.truncated) {
    throw new Error(`GitHub tree truncated for ${source} — too many files.`);
  }
  return data.tree
    .filter((f) =>
      f.type === "blob" &&
      f.path.endsWith(".md") &&
      (!config.pathPrefix || f.path.startsWith(config.pathPrefix))
    )
    .map((f) => ({ path: f.path, size: f.size ?? 0, sha: f.sha }));
}

/**
 * Read a file's exact content by its immutable Git blob SHA — not by branch, which can move
 * while a batched full-ingest run (WP-532 Ф9) is in progress. Asks for the RAW media type so the
 * body is the file itself: the default JSON+base64 form, decoded with Uint8Array.from(atob(...)),
 * grew the heap to 526 MB on the 15.6 MB FPF-Spec.md (Worker isolate limit: 128 MB), measured
 * 2026-09-29. One anonymous API call per run — see the 60 requests/hour note above.
 */
async function readGitHubBlobBySha(source: string, sha: string, token: string | undefined): Promise<string | null> {
  const config = SOURCE_GITHUB_BASE[source];
  if (!config) return null;
  const match = config.base.match(/github\.com\/([^/]+)\/([^/]+)\/blob\//);
  if (!match) return null;
  const [, owner, repo] = match;

  const resp = await fetchGitHubApi(`https://api.github.com/repos/${owner}/${repo}/git/blobs/${sha}`, token, {
    Accept: "application/vnd.github.raw+json",
  });
  if (!resp.ok) return null;
  return await resp.text();
}

/**
 * Split files by GitHub's reported byte size against the character-based
 * MAX_FILE_CHARS admission limit reindexFiles() will apply anyway. UTF-8 byte count is
 * always >= character count, so `size <= maxBytes` guarantees `content.length <= maxBytes`
 * too — this can only be overly conservative (excluding a non-ASCII-heavy file whose byte
 * count crosses maxBytes while its real character count wouldn't), never the reverse. That
 * trade is worth it to avoid a wasted GitHub fetch on files we already expect to be
 * rejected. Boundary matches checkFileSizeAdmission()'s own `> MAX_FILE_CHARS` (i.e. a
 * file at exactly the limit is admitted by both).
 */
export function partitionFilesBySize<T extends { size: number }>(
  files: T[],
  maxBytes: number
): { eligible: T[]; excluded: T[] } {
  const eligible: T[] = [];
  const excluded: T[] = [];
  for (const f of files) {
    (f.size <= maxBytes ? eligible : excluded).push(f);
  }
  return { eligible, excluded };
}

// --- WP-532 Ф9: batched full-ingest for files over MAX_FILE_CHARS ---
//
// Why this exists: a file this large (FPF-Spec.md: 15.6 MB, 5896 chunks under chunkLargeFile)
// cannot go through reindexFiles()'s sequential per-chunk path inside one Worker invocation,
// and that path deletes the old rows first — a run that dies midway leaves the document
// missing from search. This path stages everything invisibly to search and swaps it into
// knowledge_chunk in ONE transaction, only when the whole document is ready.
//
// Design, "freeze then embed" (peer-session 2026-09-29-09-wp532-batched-full-ingest, Claude +
// Kimi + Codex; it replaces the first design of session 2026-09-29-02):
//  1. Producer (daily cron, or POST /full-ingest): pins the blob by its immutable Git SHA, reads
//     it ONCE, chunks it ONCE and writes every chunk's text into knowledge_chunk_staging with
//     embedding NULL, then fans index ranges out over the queue.
//  2. Consumers only embed: SELECT their range WHERE embedding IS NULL, embed, UPDATE. They never
//     touch GitHub and never re-chunk, so a redeploy in the middle of a run cannot make producer
//     and consumers disagree about chunk boundaries, and a redelivered message costs nothing.
//  3. attemptFullIngestSwap() is the only writer to knowledge_chunk. The CAS running -> swapping
//     and every later statement live in one transaction; each statement after the CAS is guarded
//     by status = 'swapping', so a consumer that loses the CAS changes nothing.
//
// Measured facts that shaped this (real FPF-Spec.md, Node/V8; a Worker isolate has 128 MB):
//  - Uint8Array.from(atob(...), fn) on the 15.6 MB blob grows the heap 42 -> 526 MB. The blob is
//    therefore read with the raw media type and resp.text() — no base64 anywhere.
//  - One INSERT carrying the whole document text: 15.7 MB request body, ~63 MB peak heap, well
//    inside the 64 MB Neon HTTP limit.
//  - Anonymous GitHub API: 60 requests/hour per IP, shared with every other job of this account
//    (see the WP-545 note at classifyGitHubTreeFailure) -> exactly one API call per run.
//  - Cloudflare Queues sendBatch: at most 100 messages and 256 KB per call.

const FULL_INGEST_QUEUE_NAME = "full-ingest-batches";
// Chunks per queue message. Not measured; bounded by embedding latency (a message embeds this
// many chunks one after another) and by the 15 min consumer wall clock.
const FULL_INGEST_BATCH_SIZE = 10;
// A run that has been running this long is treated as dead (abandonStaleFullIngestRuns). A first
// run is expected to take 20-60 minutes (590 messages x ~4-11 s at concurrency 2).
const FULL_INGEST_RUN_TTL_HOURS = 4;
// Queues sendBatch limits are 100 messages / 256 KB; stay under the byte cap with margin.
const QUEUE_SEND_BATCH_MAX_MESSAGES = 100;
const QUEUE_SEND_BATCH_MAX_BYTES = 200 * 1024;
// Staging inserts go out as one sql.transaction per group. Bounded by rows and by total text so
// a group of worst-case chunks (78 K chars each) stays far below the 64 MB Neon HTTP body limit.
const STAGING_INSERT_GROUP_MAX_ROWS = 50;
const STAGING_INSERT_GROUP_MAX_CHARS = 2_000_000;
// The parent row (whole document) is appended in slices of this many characters.
const PARENT_PIECE_CHARS = 1_000_000;
const FULL_INGEST_RETRY_BASE_SECONDS = 30;
const FULL_INGEST_RETRY_MAX_SECONDS = 300;

// What neon(url) returns: rows as objects, not the "full results" form.
type KnowledgeSql = NeonQueryFunction<false, false>;

interface FullIngestBatchMessage {
  run_id: string;
  source: string;
  document_path: string;
  /** Half-open range over the CHILD chunk indices (index 0 is the parent row, written by the
   *  producer and never part of a range). Chunk texts live in staging, not in the message. */
  batch_start: number;
  batch_end: number;
}

export interface FullIngestStartResult {
  path: string;
  outcome:
    | "queued"
    | "unchanged"
    | "in_progress"
    | "disabled"
    | "queue_unbound"
    | "fetch_failed"
    | "failed"
    | "dry_run";
  total_chunks?: number;
  messages?: number;
  run_id?: string;
  source_revision?: string;
  detail?: string;
}

/** Table names and identity of one batched run, shared by the producer helpers. */
interface FullIngestRunContext {
  knowledgeSql: KnowledgeSql;
  runsTable: string;
  stagingTable: string;
  runId: string;
  source: string;
  sourceKind: string;
  path: string;
}

/**
 * Half-open [batch_start, batch_end) ranges over child indices 1..totalChunks-1 (index 0 is the
 * parent row, written directly by the caller, never part of a range here). Pure and separate
 * from startBatchedFullIngest() so it is unit-tested without a DB/GitHub/queue — this range
 * math is exactly the kind of off-by-one surface that broke silently in an earlier draft.
 */
export function buildFullIngestBatchRanges(totalChunks: number, batchSize: number): { batch_start: number; batch_end: number }[] {
  const ranges: { batch_start: number; batch_end: number }[] = [];
  for (let start = 1; start < totalChunks; start += batchSize) {
    ranges.push({ batch_start: start, batch_end: Math.min(start + batchSize, totalChunks) });
  }
  return ranges;
}

/** Kill switch for NEW runs only. Runs already in flight are stopped by pausing queue delivery
 *  and/or setting their full_ingest_runs row to 'abandoned' (see the launch runbook). */
export function fullIngestDisabled(env: { FULL_INGEST_DISABLED?: string }): boolean {
  return env.FULL_INGEST_DISABLED === "true";
}

/** Splits queue messages into sendBatch calls that respect both the message-count and the
 *  total-bytes limits (a single oversized item still goes out alone rather than being lost). */
export function splitForSendBatch<T>(
  items: T[],
  maxCount: number = QUEUE_SEND_BATCH_MAX_MESSAGES,
  maxBytes: number = QUEUE_SEND_BATCH_MAX_BYTES,
): T[][] {
  const encoder = new TextEncoder();
  const groups: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const bytes = encoder.encode(JSON.stringify(item)).length;
    if (current.length > 0 && (current.length >= maxCount || currentBytes + bytes > maxBytes)) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Groups staging rows so one sql.transaction stays small in both row count and text volume. */
export function groupStagingRows<T extends { content: string }>(
  rows: T[],
  maxRows: number = STAGING_INSERT_GROUP_MAX_ROWS,
  maxChars: number = STAGING_INSERT_GROUP_MAX_CHARS,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  for (const row of rows) {
    if (current.length > 0 && (current.length >= maxRows || currentChars + row.content.length > maxChars)) {
      groups.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(row);
    currentChars += row.content.length;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Retry delay for a redelivered queue message: 30 s, 60 s, 120 s, 240 s, then 300 s. */
export function fullIngestRetryDelaySeconds(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(FULL_INGEST_RETRY_MAX_SECONDS, FULL_INGEST_RETRY_BASE_SECONDS * 2 ** (n - 1));
}

/**
 * Same suffix rule as scripts/ingest.ts (repeated chunk names get "#2", "#3", ...): the manual
 * loader and this path then produce the SAME source_uri for the same chunk, and the swap's plain
 * INSERT cannot trip idx_kc_source_uri_source_account on a repeated section title. (Today
 * FPF-Spec.md has no repeated names; a future edition may.)
 */
export function dedupeChunkFilenames<T extends { filename: string }>(chunks: T[]): T[] {
  const seen = new Map<string, number>();
  return chunks.map((chunk) => {
    const count = seen.get(chunk.filename) ?? 0;
    seen.set(chunk.filename, count + 1);
    return count > 0 ? { ...chunk, filename: `${chunk.filename}#${count + 1}` } : chunk;
  });
}

/**
 * Marks a run abandoned and drops its staging rows in ONE statement. A crash between two separate
 * statements would leave rows nobody cleans (the sweep only looks at what it flips itself), which
 * is how the first design leaked a 15 MB parent row per failed start.
 */
async function abandonRunAndDropStaging(ctx: FullIngestRunContext): Promise<void> {
  const { knowledgeSql, runsTable, stagingTable, runId } = ctx;
  await knowledgeSql`
    WITH changed AS (
      UPDATE ${knowledgeSql.unsafe(runsTable)} SET status = 'abandoned'
      WHERE run_id = ${runId} AND status IN ('running', 'swapping')
      RETURNING run_id
    ), doomed AS (
      SELECT run_id FROM changed
      UNION
      SELECT run_id FROM ${knowledgeSql.unsafe(runsTable)} WHERE run_id = ${runId} AND status = 'abandoned'
    )
    DELETE FROM ${knowledgeSql.unsafe(stagingTable)} WHERE run_id IN (SELECT run_id FROM doomed)
  `;
}

/**
 * What the producer must know before spending a 15 MB download: is a run already in flight, and
 * which blob is currently installed. "Installed" means the last swapped run whose parent row is
 * STILL live — the manual loader (scripts/ingest.ts) can overwrite the document after our swap,
 * and the parent row's chunk_uuid is the run_id of the swap that installed it, so a mismatch
 * means the live copy is no longer ours and the document must be rebuilt even at the same SHA.
 */
async function readFullIngestState(
  knowledgeSql: KnowledgeSql,
  runsTable: string,
  source: string,
  path: string,
): Promise<{ active: number; installedRevision: string | null }> {
  const [state] = await knowledgeSql`
    SELECT
      (SELECT count(*) FROM ${knowledgeSql.unsafe(runsTable)}
         WHERE source = ${source} AND document_path = ${path} AND status IN ('running', 'swapping'))::int AS active,
      (SELECT r.source_revision FROM ${knowledgeSql.unsafe(runsTable)} r
         WHERE r.source = ${source} AND r.document_path = ${path} AND r.status = 'swapped'
           AND EXISTS (SELECT 1 FROM ${knowledgeSql.unsafe(knowledgeChunkTable)} k
                       WHERE k.chunk_uuid = r.run_id::uuid AND k.account_id IS NULL)
         ORDER BY r.swapped_at DESC NULLS LAST
         LIMIT 1) AS installed_revision
  ` as { active: number; installed_revision: string | null }[];
  return { active: state.active, installedRevision: state.installed_revision };
}

/** Single-writer claim: the partial unique index uq_running_ingest_per_doc makes a second
 *  concurrent claim for the same document impossible, not merely unlikely. */
async function claimFullIngestRun(ctx: FullIngestRunContext, sha: string, totalChunks: number): Promise<boolean> {
  const { knowledgeSql, runsTable, runId, source, path } = ctx;
  const claimed = await knowledgeSql`
    INSERT INTO ${knowledgeSql.unsafe(runsTable)}
      (run_id, source, document_path, source_revision, total_chunks, status)
    VALUES (${runId}, ${source}, ${path}, ${sha}, ${totalChunks}, 'running')
    ON CONFLICT (source, document_path) WHERE status = 'running' DO NOTHING
    RETURNING run_id
  ` as unknown[];
  return claimed.length > 0;
}

/** Parent row (index 0): the whole document. It goes in PIECES (an empty row, then appended slices):
 *  one INSERT carrying 15.6 MB would put a second and third copy of the text (JSON body, encoded
 *  bytes) in memory exactly when the chunks already exist, the worst moment for a 128 MB isolate.
 *  Every statement is conditional on the run still being 'running', so a sweep that abandoned a
 *  slow start stops all further writes. */
async function insertStagingParent(ctx: FullIngestRunContext, content: string, contentHashValue: string): Promise<void> {
  const { knowledgeSql, runsTable, stagingTable, runId, source, sourceKind, path } = ctx;
  await knowledgeSql`
    INSERT INTO ${knowledgeSql.unsafe(stagingTable)}
      (run_id, chunk_index, role, chunk_uuid, parent_chunk_uuid, chunk_id, document_path,
       paragraph_pos, content_hash, source_uri, content, source, source_kind, hash, embedding, collection_kind)
    SELECT ${runId}::text, 0, 'parent', ${runId}::uuid, NULL::uuid, ${path + "::p0"}::text, ${path}::text,
           0, ${contentHashValue}::text, ${path}::text, ''::text, ${source}::text, ${sourceKind}::text, ${contentHashValue}::text,
           NULL, 'platform'
    FROM ${knowledgeSql.unsafe(runsTable)} r
    WHERE r.run_id = ${runId} AND r.status = 'running'
  `;
  for (let offset = 0; offset < content.length; offset += PARENT_PIECE_CHARS) {
    const piece = content.slice(offset, offset + PARENT_PIECE_CHARS);
    await knowledgeSql`
      UPDATE ${knowledgeSql.unsafe(stagingTable)} s SET content = s.content || ${piece}::text
      WHERE s.run_id = ${runId} AND s.chunk_index = 0
        AND EXISTS (SELECT 1 FROM ${knowledgeSql.unsafe(runsTable)} r WHERE r.run_id = s.run_id AND r.status = 'running')
    `;
  }
}

/** Child rows (indices 1..N): every chunk's text with embedding NULL, in bounded transactions.
 *  chunk_uuid is generated here and each child points at the parent (whose chunk_uuid is the
 *  run_id), so the swap can copy everything with one INSERT ... SELECT and no second pass. */
async function insertStagingChildren(ctx: FullIngestRunContext, chunks: { filename: string; content: string }[]): Promise<void> {
  const { knowledgeSql, runsTable, stagingTable, runId, source, sourceKind } = ctx;
  const rows = chunks.map((c, k) => ({ index: k + 1, filename: c.filename, content: c.content }));
  for (const group of groupStagingRows(rows)) {
    const statements = [];
    for (const row of group) {
      const rowHash = await contentHash(row.content);
      statements.push(knowledgeSql`
        INSERT INTO ${knowledgeSql.unsafe(stagingTable)}
          (run_id, chunk_index, role, chunk_uuid, parent_chunk_uuid, chunk_id, document_path,
           paragraph_pos, content_hash, source_uri, content, source, source_kind, hash, embedding, collection_kind)
        SELECT ${runId}::text, ${row.index}::int, 'child', ${crypto.randomUUID()}::uuid, ${runId}::uuid,
               ${row.filename + "::p" + row.index}::text, ${row.filename}::text, ${row.index}::int, ${rowHash}::text,
               ${row.filename}::text, ${row.content}::text, ${source}::text, ${sourceKind}::text, ${rowHash}::text,
               NULL, 'platform'
        FROM ${knowledgeSql.unsafe(runsTable)} r
        WHERE r.run_id = ${runId} AND r.status = 'running'
      `);
    }
    await knowledgeSql.transaction(statements);
  }
}

/**
 * Producer: decides whether the document needs a run, reads it once, chunks it once, stages every
 * chunk's text, and fans index ranges out over the queue. dryRun does everything up to (and
 * including) chunking and reports the plan, but writes nothing and enqueues nothing.
 *
 * Fail-safe by construction: any failure after the run row is claimed abandons the run and
 * removes its staging rows; live knowledge_chunk rows are only ever touched by the swap.
 */
async function startBatchedFullIngest(
  env: Env,
  source: string,
  file: GitHubFileMeta,
  opts: { dryRun?: boolean } = {},
): Promise<FullIngestStartResult> {
  const dryRun = opts.dryRun === true;
  const result = (r: Omit<FullIngestStartResult, "path">): FullIngestStartResult => ({ path: file.path, ...r });

  if (fullIngestDisabled(env)) {
    console.log(JSON.stringify({ phase: "full_ingest_disabled", source, path: file.path }));
    return result({ outcome: "disabled" });
  }
  // A dry run must work before the queue exists — that is when it is most useful.
  if (!dryRun && !env.FULL_INGEST_QUEUE) {
    console.log(JSON.stringify({ phase: "full_ingest_batch_queue_unbound", source, path: file.path }));
    return result({ outcome: "queue_unbound" });
  }

  // Both new tables live in the KNOWLEDGE database (not health): the swap moves rows into
  // knowledge_chunk within one transaction, possible only inside one Postgres database.
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
  const schema = getKnowledgeSchema(env);
  const ctx: FullIngestRunContext = {
    knowledgeSql,
    runsTable: KNOWLEDGE_TABLES.full_ingest_runs(schema),
    stagingTable: KNOWLEDGE_TABLES.knowledge_chunk_staging(schema),
    runId: crypto.randomUUID(),
    source,
    sourceKind: resolveSourceType(source),
    path: file.path,
  };

  try {
    const state = await readFullIngestState(knowledgeSql, ctx.runsTable, source, file.path);
    if (state.active > 0) {
      console.log(JSON.stringify({ phase: "full_ingest_batch_already_running", source, path: file.path }));
      return result({ outcome: "in_progress" });
    }
    if (state.installedRevision === file.sha) {
      console.log(JSON.stringify({ phase: "full_ingest_unchanged", source, path: file.path, sha: file.sha }));
      return result({ outcome: "unchanged", source_revision: file.sha });
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ phase: "full_ingest_state_check_failed", source, path: file.path, error: detail }));
    return result({ outcome: "failed", detail: `state check failed: ${detail}` });
  }

  let content: string | null;
  try {
    content = await readGitHubBlobBySha(source, file.sha, env.GITHUB_TOKEN);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ phase: "full_ingest_batch_fetch_failed", source, path: file.path, sha: file.sha, error: detail }));
    return result({ outcome: "fetch_failed", detail });
  }
  if (content === null) {
    console.error(JSON.stringify({ phase: "full_ingest_batch_fetch_failed", source, path: file.path, sha: file.sha }));
    return result({ outcome: "fetch_failed" });
  }
  const parentHash = await contentHash(content);
  const chunks = dedupeChunkFilenames(chunkLargeFile(content, file.path));
  if (chunks.length === 0) {
    console.error(JSON.stringify({ phase: "full_ingest_batch_no_chunks", source, path: file.path, sha: file.sha }));
    return result({ outcome: "failed", detail: "no chunks" });
  }
  // Parent occupies index 0; children occupy 1..chunks.length.
  const totalChunks = chunks.length + 1;
  const ranges = buildFullIngestBatchRanges(totalChunks, FULL_INGEST_BATCH_SIZE);

  if (dryRun) {
    console.log(JSON.stringify({ phase: "full_ingest_dry_run", source, path: file.path, sha: file.sha, total_chunks: totalChunks, messages: ranges.length }));
    return result({ outcome: "dry_run", total_chunks: totalChunks, messages: ranges.length, source_revision: file.sha });
  }

  try {
    // The download and chunking took seconds: look again before claiming, so a run that finished
    // or started meanwhile does not cause a pointless rebuild.
    const again = await readFullIngestState(knowledgeSql, ctx.runsTable, source, file.path);
    if (again.active > 0 || again.installedRevision === file.sha) {
      console.log(JSON.stringify({ phase: "full_ingest_state_changed_meanwhile", source, path: file.path }));
      return result({ outcome: again.active > 0 ? "in_progress" : "unchanged", source_revision: file.sha });
    }
    if (!(await claimFullIngestRun(ctx, file.sha, totalChunks))) {
      console.log(JSON.stringify({ phase: "full_ingest_batch_already_running", source, path: file.path }));
      return result({ outcome: "in_progress" });
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ phase: "full_ingest_batch_claim_failed", source, path: file.path, error: detail }));
    return result({ outcome: "failed", detail: `claim failed: ${detail}` });
  }

  try {
    await insertStagingParent(ctx, content, parentHash);
    // The full text is in the database now; drop the only large reference before the child
    // inserts (best effort — chunks built with an empty title prefix can still slice into it).
    content = null;
    await insertStagingChildren(ctx, chunks);

    // Publish only a fully staged run: a half-staged run must never reach a consumer.
    const [staged] = await knowledgeSql`
      SELECT (SELECT count(*) FROM ${knowledgeSql.unsafe(ctx.stagingTable)} WHERE run_id = ${ctx.runId})::int AS cnt,
             (SELECT status FROM ${knowledgeSql.unsafe(ctx.runsTable)} WHERE run_id = ${ctx.runId}) AS status
    ` as { cnt: number; status: string | null }[];
    if (staged.cnt !== totalChunks || staged.status !== "running") {
      throw new Error(`staging incomplete: ${staged.cnt} of ${totalChunks} rows, run status ${staged.status}`);
    }

    const messages: FullIngestBatchMessage[] = ranges.map((r) => ({
      run_id: ctx.runId, source, document_path: file.path, batch_start: r.batch_start, batch_end: r.batch_end,
    }));
    for (const slice of splitForSendBatch(messages)) {
      await env.FULL_INGEST_QUEUE!.sendBatch(slice.map((m) => ({ body: m })));
    }

    console.log(JSON.stringify({
      phase: "full_ingest_batch_started", source, path: file.path, run_id: ctx.runId,
      total_chunks: totalChunks, messages: messages.length,
    }));
    return result({ outcome: "queued", run_id: ctx.runId, total_chunks: totalChunks, messages: messages.length, source_revision: file.sha });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    // Whatever was staged or enqueued is now worthless: consumers that already got a message
    // see status != 'running' and acknowledge it without work.
    await abandonRunAndDropStaging(ctx)
      .catch((e2) => console.error(JSON.stringify({ phase: "full_ingest_abandon_failed", run_id: ctx.runId, error: e2 instanceof Error ? e2.message : String(e2) })));
    console.error(JSON.stringify({ phase: "full_ingest_batch_start_failed", source, path: file.path, run_id: ctx.runId, error: detail }));
    return result({ outcome: "failed", run_id: ctx.runId, detail });
  }
}

/**
 * Consumer: embeds the still-empty rows of its range and tries the swap. Never reads GitHub and
 * never re-chunks: the texts were frozen in staging by the producer. Redelivery is free — only
 * rows with embedding IS NULL are selected, so finished work is never paid for twice.
 */
async function handleFullIngestBatch(batch: MessageBatch<FullIngestBatchMessage>, env: Env): Promise<void> {
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
  const runsTable = KNOWLEDGE_TABLES.full_ingest_runs(getKnowledgeSchema(env));
  const stagingTable = KNOWLEDGE_TABLES.knowledge_chunk_staging(getKnowledgeSchema(env));

  for (const msg of batch.messages) {
    const { run_id, source, document_path, batch_start, batch_end } = msg.body;
    try {
      const [run] = await knowledgeSql`
        SELECT status FROM ${knowledgeSql.unsafe(runsTable)} WHERE run_id = ${run_id}
      ` as { status: string }[];
      if (!run || run.status !== "running") {
        console.log(JSON.stringify({ phase: "full_ingest_batch_skip_not_running", run_id, status: run?.status ?? "missing" }));
        msg.ack();
        continue;
      }

      const pending = await knowledgeSql`
        SELECT chunk_index, content FROM ${knowledgeSql.unsafe(stagingTable)}
        WHERE run_id = ${run_id} AND role = 'child' AND embedding IS NULL
          AND chunk_index >= ${batch_start} AND chunk_index < ${batch_end}
        ORDER BY chunk_index
      ` as { chunk_index: number; content: string }[];

      for (const row of pending) {
        const embedding = await getEmbedding(env.OPENROUTER_API_KEY, row.content.slice(0, CHUNK_CHAR_LIMIT));
        const vec = `[${embedding.join(",")}]`;
        // Conditional on the run still running and the row still empty: a sweep or a parallel
        // duplicate delivery can only make this a no-op, never a double write.
        await knowledgeSql`
          UPDATE ${knowledgeSql.unsafe(stagingTable)} s SET embedding = ${vec}::vector
          WHERE s.run_id = ${run_id} AND s.chunk_index = ${row.chunk_index} AND s.embedding IS NULL
            AND EXISTS (SELECT 1 FROM ${knowledgeSql.unsafe(runsTable)} r WHERE r.run_id = s.run_id AND r.status = 'running')
        `;
      }

      console.log(JSON.stringify({ phase: "full_ingest_range_done", run_id, source, path: document_path, batch_start, batch_end, embedded: pending.length }));
      await attemptFullIngestSwap(env, run_id);
      msg.ack();
    } catch (e) {
      console.error(JSON.stringify({ phase: "full_ingest_batch_error", run_id, source, path: document_path, attempts: msg.attempts, error: e instanceof Error ? e.message : String(e) }));
      msg.retry({ delaySeconds: fullIngestRetryDelaySeconds(msg.attempts) });
    }
  }
}

/**
 * CAS + atomic swap, the only writer to knowledge_chunk on this path. Everything is ONE
 * transaction (sql.transaction): the first statement takes the same advisory lock the manual
 * loader (scripts/ingest.ts) takes for this document, the CAS flips running -> swapping only when
 * the run is provably complete, and every later statement is guarded by status = 'swapping' — a
 * caller that loses the CAS therefore changes NOTHING (the first design let its unguarded
 * "DELETE FROM staging" run after every lost CAS and erase the run's own work).
 *
 * The next-to-last statement asserts the live row count; a mismatch raises (division by zero) and
 * rolls the whole transaction back, so the previous edition of the document is never lost.
 */
async function attemptFullIngestSwap(env: Env, runId: string): Promise<void> {
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
  const runsTable = KNOWLEDGE_TABLES.full_ingest_runs(getKnowledgeSchema(env));
  const stagingTable = KNOWLEDGE_TABLES.knowledge_chunk_staging(getKnowledgeSchema(env));

  // Document identity comes from the run row, not from the queue message.
  const [run] = await knowledgeSql`
    SELECT source, document_path FROM ${knowledgeSql.unsafe(runsTable)} WHERE run_id = ${runId} AND status = 'running'
  ` as { source: string; document_path: string }[];
  if (!run) return;

  const results = await knowledgeSql.transaction([
    // Same key as scripts/ingest.ts (`source::unit`), so the two writers serialize.
    knowledgeSql`SELECT pg_advisory_xact_lock(hashtext(${run.source + "::" + run.document_path}))`,
    knowledgeSql`
      UPDATE ${knowledgeSql.unsafe(runsTable)} r SET status = 'swapping'
      WHERE r.run_id = ${runId} AND r.status = 'running' AND r.total_chunks >= 1
        AND (SELECT count(*) FROM ${knowledgeSql.unsafe(stagingTable)} s WHERE s.run_id = r.run_id) = r.total_chunks
        AND EXISTS (
          SELECT 1 FROM ${knowledgeSql.unsafe(stagingTable)} p
          WHERE p.run_id = r.run_id AND p.chunk_index = 0 AND p.role = 'parent'
            AND p.embedding IS NULL AND p.parent_chunk_uuid IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM ${knowledgeSql.unsafe(stagingTable)} s
              WHERE s.run_id = r.run_id AND (
                s.chunk_index < 0 OR s.chunk_index >= r.total_chunks
                OR (s.chunk_index = 0 AND s.staging_id <> p.staging_id)
                OR (s.chunk_index > 0 AND (s.role <> 'child' OR s.embedding IS NULL OR s.parent_chunk_uuid IS DISTINCT FROM p.chunk_uuid))
              )
            )
        )
      RETURNING r.run_id
    `,
    // account_id IS NULL, not a variable: every source in FULL_INGEST_SOURCES is a platform
    // source (kc_kind_consistency requires collection_kind='platform' rows to carry account_id
    // NULL). starts_with, not LIKE: a document_path containing "_" or "%" must not widen the delete.
    knowledgeSql`
      DELETE FROM ${knowledgeSql.unsafe(knowledgeChunkTable)} k
      USING ${knowledgeSql.unsafe(runsTable)} r
      WHERE r.run_id = ${runId} AND r.status = 'swapping'
        AND k.source = r.source AND k.account_id IS NULL
        AND (k.source_uri = r.document_path OR starts_with(k.source_uri, r.document_path || '::'))
    `,
    knowledgeSql`
      INSERT INTO ${knowledgeSql.unsafe(knowledgeChunkTable)}
        (chunk_uuid, chunk_id, document_path, paragraph_pos, content_hash, source_uri, content, source, source_kind, hash, embedding, parent_chunk_id, account_id, collection_kind, source_class, source_owner)
      -- WP-596 Ф7: FULL_INGEST_SOURCES is exclusively platform sources (comment above
      -- hardcodes account_id IS NULL for the same reason) — literal, not from staging.
      SELECT s.chunk_uuid, s.chunk_id, s.document_path, s.paragraph_pos, s.content_hash, s.source_uri, s.content, s.source, s.source_kind, s.hash, s.embedding, s.parent_chunk_uuid, NULL, s.collection_kind, 'methodology', 'platform'
      FROM ${knowledgeSql.unsafe(stagingTable)} s
      WHERE s.run_id = ${runId}
        AND EXISTS (SELECT 1 FROM ${knowledgeSql.unsafe(runsTable)} r WHERE r.run_id = s.run_id AND r.status = 'swapping')
      ORDER BY s.chunk_index
    `,
    knowledgeSql`
      DELETE FROM ${knowledgeSql.unsafe(stagingTable)} s
      WHERE s.run_id = ${runId}
        AND EXISTS (SELECT 1 FROM ${knowledgeSql.unsafe(runsTable)} r WHERE r.run_id = s.run_id AND r.status = 'swapping')
    `,
    // Post-condition: the live copy must hold exactly total_chunks rows now. A mismatch means
    // something is wrong with the data (raise -> the transaction, including the CAS, rolls back).
    // The divisor depends on the row on purpose: a literal 1 / 0 is folded at PLAN time and would
    // fail every swap (found by the PostgreSQL integration test).
    knowledgeSql`
      SELECT CASE WHEN (
        SELECT count(*) FROM ${knowledgeSql.unsafe(knowledgeChunkTable)} k
        WHERE k.source = r.source AND k.account_id IS NULL
          AND (k.source_uri = r.document_path OR starts_with(k.source_uri, r.document_path || '::'))
      ) = r.total_chunks THEN 1 ELSE 1 / (r.total_chunks - r.total_chunks) END AS ok
      FROM ${knowledgeSql.unsafe(runsTable)} r
      WHERE r.run_id = ${runId} AND r.status = 'swapping'
    `,
    knowledgeSql`
      UPDATE ${knowledgeSql.unsafe(runsTable)} SET status = 'swapped', swapped_at = now()
      WHERE run_id = ${runId} AND status = 'swapping'
    `,
  ]);

  if (Array.isArray(results[1]) && results[1].length > 0) {
    console.log(JSON.stringify({ phase: "full_ingest_swapped", run_id: runId, source: run.source, path: run.document_path }));
  }
}

/**
 * Scheduled sweep (wired into the existing 15-min "skills" tick, not a new cron trigger): a run
 * stuck in 'running' or 'swapping' past its TTL is dead. Also removes the staging rows of EVERY
 * abandoned run, including ones abandoned by other paths — the first design only cleaned what
 * the sweep itself flipped and left orphans (a 15 MB parent row per failed start) forever.
 * One statement, so a crash cannot mark a run abandoned without cleaning it.
 */
export async function abandonStaleFullIngestRuns(env: Env): Promise<void> {
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
  const runsTable = KNOWLEDGE_TABLES.full_ingest_runs(getKnowledgeSchema(env));
  const stagingTable = KNOWLEDGE_TABLES.knowledge_chunk_staging(getKnowledgeSchema(env));
  try {
    const cleaned = await knowledgeSql`
      WITH stale AS (
        UPDATE ${knowledgeSql.unsafe(runsTable)}
        SET status = 'abandoned'
        WHERE status IN ('running', 'swapping')
          AND created_at < now() - make_interval(hours => ${FULL_INGEST_RUN_TTL_HOURS}::int)
        RETURNING run_id
      ), doomed AS (
        SELECT run_id FROM stale
        UNION
        SELECT run_id FROM ${knowledgeSql.unsafe(runsTable)} WHERE status = 'abandoned'
      ), removed AS (
        DELETE FROM ${knowledgeSql.unsafe(stagingTable)} WHERE run_id IN (SELECT run_id FROM doomed) RETURNING run_id
      )
      SELECT run_id, count(*)::int AS rows FROM removed GROUP BY run_id
    ` as { run_id: string; rows: number }[];
    if (cleaned.length === 0) return;
    console.log(JSON.stringify({ phase: "full_ingest_staging_cleaned", runs: cleaned }));
  } catch (e) {
    console.error(JSON.stringify({ phase: "full_ingest_stale_sweep_failed", error: e instanceof Error ? e.message : String(e) }));
  }
}

/**
 * Recovery for a run that is fully embedded but was never swapped (its last message failed the
 * swap and exhausted its retries, or was lost): try the swap again from the scheduled tick instead
 * of letting the run expire after the TTL and paying for the whole document again tomorrow.
 * minAgeMinutes keeps it away from runs whose last messages are still being delivered.
 */
export async function retryStalledFullIngestSwaps(env: Env, minAgeMinutes: number = 10): Promise<void> {
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
  const runsTable = KNOWLEDGE_TABLES.full_ingest_runs(getKnowledgeSchema(env));
  const stagingTable = KNOWLEDGE_TABLES.knowledge_chunk_staging(getKnowledgeSchema(env));
  try {
    const ready = await knowledgeSql`
      SELECT r.run_id FROM ${knowledgeSql.unsafe(runsTable)} r
      WHERE r.status = 'running' AND r.created_at < now() - make_interval(mins => ${minAgeMinutes}::int)
        AND (SELECT count(*) FROM ${knowledgeSql.unsafe(stagingTable)} s WHERE s.run_id = r.run_id) = r.total_chunks
        AND NOT EXISTS (SELECT 1 FROM ${knowledgeSql.unsafe(stagingTable)} s
                        WHERE s.run_id = r.run_id AND s.role = 'child' AND s.embedding IS NULL)
    ` as { run_id: string }[];
    for (const { run_id } of ready) {
      try {
        await attemptFullIngestSwap(env, run_id);
      } catch (e) {
        console.error(JSON.stringify({ phase: "full_ingest_swap_recovery_failed", run_id, error: e instanceof Error ? e.message : String(e) }));
      }
    }
  } catch (e) {
    console.error(JSON.stringify({ phase: "full_ingest_swap_recovery_query_failed", error: e instanceof Error ? e.message : String(e) }));
  }
}

/**
 * Daily entry to the batched path for the oversized files of one source. Never throws: a failure
 * becomes a line in the freshness row's error text (so it is visible on the drift dashboard)
 * instead of aborting the caller. "queue_unbound" and "disabled" are expected states, not errors.
 */
async function startOversizedFullIngests(env: Env, source: string, excluded: GitHubFileMeta[]): Promise<string[]> {
  const problems: string[] = [];
  for (const f of excluded) {
    console.log(JSON.stringify({ phase: "full_ingest_excluded", source, path: f.path, size_bytes: f.size, reason: `over MAX_FILE_CHARS prefilter (limit ${MAX_FILE_CHARS} bytes)` }));
    try {
      const r = await startBatchedFullIngest(env, source, f);
      if (r.outcome === "failed" || r.outcome === "fetch_failed") {
        problems.push(`${f.path}: batched ingest ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(JSON.stringify({ phase: "full_ingest_batch_unexpected_error", source, path: f.path, error: message }));
      problems.push(`${f.path}: batched ingest crashed (${message})`);
    }
  }
  return problems;
}

/**
 * Manual entry point behind POST /full-ingest: lists the source's oversized files and starts (or,
 * with dryRun, only plans) the batched ingest for each. The daily cron reaches the same
 * startBatchedFullIngest() through syncFullIngestSource().
 */
async function runOversizedFullIngest(env: Env, source: string, opts: { dryRun: boolean; path?: string }): Promise<FullIngestStartResult[]> {
  const { excluded } = partitionFilesBySize(await listGitHubFilesWithSize(source, env.GITHUB_TOKEN), MAX_FILE_CHARS);
  const targets = opts.path ? excluded.filter((f) => f.path === opts.path) : excluded;
  const results: FullIngestStartResult[] = [];
  for (const file of targets) {
    results.push(await startBatchedFullIngest(env, source, file, { dryRun: opts.dryRun }));
  }
  return results;
}

/**
 * Daily full-ingest pass for a source with no push-webhook (see FULL_INGEST_SOURCES).
 * Unchanged files cost one GitHub fetch + one hash SELECT each — reindexFiles() checks
 * the content hash before any DELETE/INSERT or embedding call — so running this against
 * every file every day is cheap as long as the file count stays small (checked live for
 * FPF: 7 total .md files, 2026-09-02; SPF: 46 files / 288KB total, 2026-09-29 — same
 * order of magnitude, well under a size or CPU-time concern).
 *
 * Scope of this first pass: only additions/modifications. A file removed upstream stays
 * in the index until someone reindexes explicitly — detecting removals here would need a
 * DB-vs-GitHub diff like the PACK-* branch above; deferred to keep this change narrow.
 * Also no single-flight guard against an overlapping manual POST /reindex call on the
 * same source — acceptable at once-a-day cron frequency, revisit if that changes.
 * (The public reindex_source tool that used to add unauthenticated callers was withdrawn, F186.)
 *
 * Freshness write (2026-09-29, peer-session Claude+Kimi+Codex, WP-532): before this,
 * the only record of a run was console.log/console.error inside the Worker — with no
 * queryable row, nobody could tell a healthy daily cron from a cron that silently
 * stopped firing after the first run (found live: health.graph_freshness_events had
 * zero rows for source=FPF, 27 days after this function first shipped). Same table,
 * same non-blocking pattern as rebuildSkillsIndex() below — reused under the real
 * source name (FPF/SPF), not a pseudo-label, since neither name collides with the
 * PACK-* heartbeat rows already in that table.
 *
 * github_count/db_count keep the SAME meaning here as in runHeartbeatForSource() for
 * PACK-* sources ("files GitHub has" vs "files the index has"), not this function's
 * own found/eligible split — a cold review caught the first version of this write
 * putting eligibleCount (files that passed the size pre-filter) into db_count. That
 * silently changes what `drift` (GENERATED ALWAYS AS github_count - db_count, migration
 * 015, indexed and read by the Metabase drift dashboard) means for these two rows
 * versus every other row in the same table — a size-prefilter exclusion isn't GitHub-
 * vs-DB drift, and a dashboard filtering `ABS(drift) > 5` across all sources uniformly
 * would get a number that means something different for FPF/SPF than for PACK-*
 * without any way to tell the two apart from the column alone. db_count here is a real
 * count of DISTINCT FILES (source_uri before "::", platform layer) in knowledge_chunk — the same
 * unit as github_count. Counting source_uri as is counts chunks ("file::section"), so drift read
 * -25 000 every day and could never show a stale file (WP-596 Ф14).
 */
export interface PruneResult {
  planned: string[];
  deletedFiles: number;
  deletedRows: number;
  skippedActive: string[];
  blocked: boolean;
  missingRatio: number;
}

/**
 * Removes platform-layer rows of files that are no longer in the source's GitHub tree (WP-596 Ф14).
 * Each file goes in its own transaction under the same advisory lock the batched swap takes
 * (`source::path`), and a file with a full-ingest run in flight is skipped, otherwise the swap
 * would put its rows back. dryRun plans only.
 */
export async function pruneMissingPlatformFiles(
  env: Env,
  source: string,
  treeFiles: string[],
  opts: { maxRatio?: number; dryRun?: boolean } = {},
): Promise<PruneResult> {
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
  const schema = getKnowledgeSchema(env);
  const chunkTable = KNOWLEDGE_TABLES.knowledge_chunk(schema);
  const runsTable = KNOWLEDGE_TABLES.full_ingest_runs(schema);

  const rows = await knowledgeSql`
    SELECT DISTINCT split_part(source_uri, '::', 1) AS path
    FROM ${knowledgeSql.unsafe(chunkTable)}
    WHERE source = ${source} AND account_id IS NULL
  ` as { path: string }[];
  const plan = planPrune(rows.map((r) => r.path), treeFiles, opts.maxRatio);
  const result: PruneResult = {
    planned: plan.toDelete, deletedFiles: 0, deletedRows: 0, skippedActive: [],
    blocked: plan.blocked, missingRatio: plan.missingRatio,
  };
  if (plan.blocked) {
    console.warn(JSON.stringify({ phase: "full_ingest_prune_blocked", source, missing_ratio: plan.missingRatio, indexed: rows.length, tree: treeFiles.length }));
    return result;
  }

  for (const path of opts.dryRun ? [] : plan.toDelete) {
    const { active } = await readFullIngestState(knowledgeSql, runsTable, source, path);
    if (active > 0) {
      result.skippedActive.push(path);
      continue;
    }
    // starts_with, not LIKE: "_" and "%" in a file name must not widen the match.
    const [, removed] = await knowledgeSql.transaction([
      knowledgeSql`SELECT pg_advisory_xact_lock(hashtext(${source + "::" + path}))`,
      knowledgeSql`
        WITH gone AS (
          DELETE FROM ${knowledgeSql.unsafe(chunkTable)}
          WHERE source = ${source} AND account_id IS NULL
            AND (source_uri = ${path} OR starts_with(source_uri, ${path + "::"}))
          RETURNING 1
        ) SELECT count(*)::int AS n FROM gone`,
    ]) as unknown as [unknown, { n: number }[]];
    result.deletedFiles++;
    result.deletedRows += removed[0]?.n ?? 0;
  }
  console.log(JSON.stringify({
    phase: "full_ingest_pruned", source, dry_run: !!opts.dryRun, planned: plan.toDelete.length,
    deleted_files: result.deletedFiles, deleted_rows: result.deletedRows, skipped_active: result.skippedActive.length,
  }));
  return result;
}

async function syncFullIngestSource(env: Env, source: string): Promise<void> {
  const startedAt = Date.now();
  let foundCount = 0;
  let eligibleCount = 0;
  let processed = 0;
  let skipped = 0;
  let errors: string[] = [];
  // Same distinction as rebuildSkillsIndex()'s ranToCompletion: whether the RUN
  // finished, not whether every file in it was clean. A single persistently bad
  // file must not make the freshness signal look permanently stuck.
  let ranToCompletion = false;

  try {
    const allFiles = await listGitHubFilesWithSize(source, env.GITHUB_TOKEN);
    foundCount = allFiles.length;
    const { eligible, excluded } = partitionFilesBySize(allFiles, MAX_FILE_CHARS);
    eligibleCount = eligible.length;

    const result = await reindexFiles(env, {
      source,
      files: eligible.map((f) => ({ path: f.path, action: "modified" as const })),
    });
    processed = result.processed;
    skipped = result.skipped;
    errors = result.errors;
    ranToCompletion = true;

    // WP-532 Ф9: files over MAX_FILE_CHARS go through the batched path — LAST, and in their own
    // guard. The pass above is the one that already works every day; the batched path (one 15 MB
    // download, thousands of staged rows) must not be able to delay or abort it.
    errors = errors.concat(await startOversizedFullIngests(env, source, excluded));

    // WP-596 Ф14: drop rows of files that left the tree. Compared with ALL tree files, not
    // `eligible`: oversized files (FPF-Spec.md) are in the tree but take the batched path.
    const prune = await pruneMissingPlatformFiles(env, source, allFiles.map((f) => f.path));
    if (prune.blocked) {
      errors.push(`prune blocked: ${Math.round(prune.missingRatio * 100)}% of indexed files are missing from the tree (limit ${Math.round(PRUNE_MAX_RATIO * 100)}%); check the tree, then POST /full-ingest with prune and max_ratio`);
    }

    console.log(JSON.stringify({
      phase: errors.length > 0 ? "full_ingest_partial" : "full_ingest_ok",
      source,
      found: foundCount,
      eligible: eligibleCount,
      excluded: excluded.length,
      processed,
      skipped,
      errors,
      duration_ms: Date.now() - startedAt,
    }));
  } catch (e) {
    errors = [e instanceof Error ? e.message : String(e)];
    console.error(JSON.stringify({
      phase: "full_ingest_error",
      source,
      error: errors[0],
      duration_ms: Date.now() - startedAt,
    }));
  }

  // Real DB artifact count for drift semantics — see the function comment above for
  // why this can't be eligibleCount. Its own try/catch: a failed count must not lose
  // the freshness row entirely (falls back to eligibleCount, the best count already in
  // hand, rather than skipping the INSERT below and losing the whole signal for today).
  let dbCount = eligibleCount;
  try {
    const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));
    const chunkTable = KNOWLEDGE_TABLES.knowledge_chunk(getKnowledgeSchema(env));
    const [row] = await knowledgeSql`
      SELECT count(DISTINCT split_part(source_uri, '::', 1))::int AS cnt
      FROM ${knowledgeSql.unsafe(chunkTable)}
      WHERE source = ${source} AND account_id IS NULL
    `;
    dbCount = row.cnt as number;
  } catch (e) {
    console.error(JSON.stringify({ phase: "full_ingest_db_count_failed", source, error: e instanceof Error ? e.message : String(e) }));
  }

  try {
    const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));
    const healthSchema = getHealthSchema(env);
    const freshTable = HEALTH_TABLES.graph_freshness_events(healthSchema);
    await healthSql`
      INSERT INTO ${healthSql.unsafe(freshTable)}
        (source, github_count, db_count, reindexed, reindex_processed, reindex_skipped, error)
      VALUES (
        ${source}, ${foundCount}, ${dbCount},
        ${ranToCompletion}, ${processed}, ${skipped},
        ${errors.length > 0 ? errors.join("; ") : null}
      )
    `;
  } catch (e) {
    console.error(JSON.stringify({ phase: "full_ingest_health_write_failed", source, error: e instanceof Error ? e.message : String(e) }));
  }
}

// WP-560 Ф10/Ф11 (peer-session 2026-09-04, ArchGate 03.09 — variant В, scheduled
// rebuild every 15 min): the browser skill index (knowledge_load_skill /
// personal_load_skill, both route here per Ф10's gateway-mcp fix) went stale
// because no cron ever touched .claude/skills/ specifically — FMT-exocortex-template
// isn't a PACK-* source (HEARTBEAT_PACK_SOURCES, above) or a FULL_INGEST_SOURCES
// entry, and the whole source is too broad to add there anyway (ArchGate: reindexing
// non-skill files on every 15-min tick risks contending with other readers of the
// same index — narrower than syncFullIngestSource's per-source granularity).
// Deliberately hand-filters to the .md files lying directly in a skill folder before
// calling reindexFiles(), never passes the full source listing to it. SKILL.md alone is
// not enough: a skill may load its neighbours (practicum-onboarding keeps its checklists
// in s0.md…s3.md), and refreshing only SKILL.md serves a new skill with old checklists.
//
// Two accepted limitations, same trade-off syncFullIngestSource makes above for its
// own (daily) cadence: (1) a file removed/renamed upstream stays servable via
// load_skill until someone reindexes explicitly — no DB-vs-GitHub diff here, kept
// narrow; (2) no single-flight guard against an overlapping run from the next tick —
// acceptable at a handful of small files with reindexFiles()'s own hash-skip making
// re-runs on unchanged content a no-op (no wasted embedding calls).
const SKILLS_SOURCE = "FMT-exocortex-template";
const SKILLS_HEARTBEAT_SOURCE_LABEL = "FMT-exocortex-template-skills";
export const SKILL_FILE_PATTERN = /^\.claude\/skills\/[^/]+\/[^/]+\.md$/;

async function rebuildSkillsIndex(env: Env): Promise<void> {
  const startedAt = Date.now();
  let processed = 0;
  let skipped = 0;
  let errors: string[] = [];
  let foundCount = 0;
  let eligibleCount = 0;
  // Distinct from `errors`: a total failure (GitHub fetch throws, reindexFiles()
  // itself throws) vs. a run that completed with some per-file errors (one
  // oversized/unreadable file) are different severities. `reindexed` below reports
  // whether the RUN completed, not whether every file in it was clean — a single
  // persistently bad file must not make the freshness signal look stuck forever
  // while everything else keeps updating (cold review flagged the naive `errors.length
  // === 0` version of this as too strict for that reason).
  let ranToCompletion = false;

  try {
    const allFiles = await listGitHubFilesWithSize(SKILLS_SOURCE, env.GITHUB_TOKEN);
    const skillFiles = allFiles.filter((f) => SKILL_FILE_PATTERN.test(f.path));
    foundCount = skillFiles.length;
    const { eligible, excluded } = partitionFilesBySize(skillFiles, MAX_FILE_CHARS);
    eligibleCount = eligible.length;

    for (const f of excluded) {
      console.log(JSON.stringify({ phase: "skills_reindex_excluded", path: f.path, size_bytes: f.size, reason: `over MAX_FILE_CHARS prefilter (limit ${MAX_FILE_CHARS} bytes)` }));
    }

    const result = await reindexFiles(env, {
      source: SKILLS_SOURCE,
      files: eligible.map((f) => ({ path: f.path, action: "modified" as const })),
    });
    processed = result.processed;
    skipped = result.skipped;
    errors = result.errors;
    ranToCompletion = true;

    console.log(JSON.stringify({
      phase: errors.length > 0 ? "skills_reindex_partial" : "skills_reindex_ok",
      found: foundCount, eligible: eligibleCount, excluded: excluded.length,
      processed, skipped, errors,
      duration_ms: Date.now() - startedAt,
    }));
  } catch (e) {
    errors = [e instanceof Error ? e.message : String(e)];
    console.error(JSON.stringify({
      phase: "skills_reindex_error",
      error: errors[0],
      duration_ms: Date.now() - startedAt,
    }));
  }

  // health.graph_freshness_events already holds one row per (source, run) for the
  // PACK-* heartbeat above (migration 015) — reused here under a distinct
  // pseudo-source label rather than adding a new table for the same shape of fact
  // (source, counts, success, timestamp). Non-blocking: an observability write must
  // never fail the actual reindex it's reporting on.
  try {
    const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));
    const healthSchema = getHealthSchema(env);
    const freshTable = HEALTH_TABLES.graph_freshness_events(healthSchema);
    // reindexed must reflect actual completion, not "a run happened" — the whole
    // point of this row is a freshness signal the / endpoint trusts (see below). A
    // hardcoded `true` here would mark a total GitHub-fetch failure as fresh,
    // silently masking an indefinitely-broken cron (cold review, Critical).
    await healthSql`
      INSERT INTO ${healthSql.unsafe(freshTable)}
        (source, github_count, db_count, reindexed, reindex_processed, reindex_skipped, error)
      VALUES (
        ${SKILLS_HEARTBEAT_SOURCE_LABEL}, ${foundCount}, ${eligibleCount},
        ${ranToCompletion}, ${processed}, ${skipped},
        ${errors.length > 0 ? errors.join("; ") : null}
      )
    `;
  } catch (e) {
    console.error(JSON.stringify({ phase: "skills_reindex_health_write_failed", error: e instanceof Error ? e.message : String(e) }));
  }
}

// WP-545 (2026-09-10): shared by runHeartbeatForSource() (writer) and both its
// callers, runHeartbeat()'s nightly loop and retryPendingHeartbeatSources()'s
// 15-minute catch-up (readers) — one source must not be reindexed by both at once.
const IN_PROGRESS_MARKER = "in_progress";
const IN_PROGRESS_STALE_AFTER_MIN = 20; // safety TTL if a run crashed before writing its real completion row

function isClaimedByAnotherRun(error: string | null, createdAt: string | undefined, now: number): boolean {
  if (error !== IN_PROGRESS_MARKER || !createdAt) return false;
  const ageMin = (now - Date.parse(createdAt)) / 60000;
  return ageMin <= IN_PROGRESS_STALE_AFTER_MIN; // crashed run past the TTL is reclaimable, not "claimed"
}

// Extracted from runHeartbeat() (WP-545, 2026-09-10) so the same per-source check +
// health-row write can also run from retryPendingHeartbeatSources() — the 15-minute
// catch-up that recovers sources the once-a-day run missed or lost to a rate-limit.
async function runHeartbeatForSource(
  env: Env,
  source: string,
  ct: string,
  freshTable: string,
): Promise<void> {
  // Built locally rather than threaded through as a parameter — matches the healthSql
  // client a few lines down, and passing a neon() client's inferred type across a
  // function boundary trips a TS overload-resolution mismatch (tried, reverted).
  const knowledgeSql = neon(env.KNOWLEDGE_DATABASE_URL.replace("-pooler", ""));

  // WP-545 (2026-09-10): mark this source as claimed BEFORE doing any work. Both the
  // nightly cron and the 15-minute catch-up (retryPendingHeartbeatSources) call this
  // same function — without this row, a nightly reindex still running past 15 minutes
  // (plausible: it fetches every file in the source, not just the diff) would look
  // like "no run yet today" to the catch-up tick, which would launch a second,
  // concurrent reindex of the same source. IN_PROGRESS_MARKER is read back by
  // retryPendingHeartbeatSources() as a skip signal, with a TTL there in case a run
  // crashes before reaching the completion write below.
  try {
    const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));
    await healthSql`
      INSERT INTO ${healthSql.unsafe(freshTable)}
        (source, github_count, db_count, reindexed, error)
      VALUES (${source}, 0, 0, false, ${IN_PROGRESS_MARKER})
    `;
  } catch (e) {
    console.error(`[heartbeat] in-progress marker write failed for ${source}:`, e instanceof Error ? e.message : e);
  }

  let githubCount = 0;
  let dbCount = 0;
  let reindexed = false;
  let reindexProcessed: number | null = null;
  let reindexSkipped: number | null = null;
  let p99Hours: number | null = null;
  let error: string | null = null;

  try {
    // 1. GitHub file count — O(1) API call via Trees endpoint
    const files = await listGitHubFiles(source, env.GITHUB_TOKEN);
    githubCount = files.length;

    // 2. DB artifact count
    const [dbRow] = await knowledgeSql`
      SELECT count(*)::int AS cnt
      FROM ${knowledgeSql.unsafe(ct)}
      WHERE source_repo = ${source} AND node_type = 'artifact'
    `;
    dbCount = dbRow.cnt as number;

    // 3. P99 staleness
    const [staleRow] = await knowledgeSql`
      SELECT percentile_cont(0.99) WITHIN GROUP (
        ORDER BY EXTRACT(EPOCH FROM (NOW() - updated_at)) / 3600
      ) AS p99
      FROM ${knowledgeSql.unsafe(ct)}
      WHERE source_repo = ${source} AND node_type = 'artifact'
    `;
    p99Hours = (staleRow?.p99 as number | null) ?? null;

    const drift = Math.abs(githubCount - dbCount);
    const stale = p99Hours !== null && p99Hours > STALENESS_ALERT_HOURS;

    if (drift > DRIFT_ALERT_THRESHOLD || stale) {
      // 4. Reindex if drift or staleness exceeds threshold.
      // Detect orphan nodes: files that are in DB but no longer in GitHub → action: "removed"
      const dbFilesRows = await knowledgeSql`
        SELECT DISTINCT source_doc
        FROM ${knowledgeSql.unsafe(ct)}
        WHERE source_repo = ${source} AND node_type = 'artifact' AND source_doc IS NOT NULL
      `;
      const githubFileSet = new Set(files);
      const removedPaths = dbFilesRows
        .map((r: any) => r.source_doc as string)
        .filter((p) => !githubFileSet.has(p));

      const fileObjs = [
        ...files.map((p) => ({ path: p, action: "modified" as const })),
        ...removedPaths.map((p) => ({ path: p, action: "removed" as const })),
      ];

      console.log(
        `[heartbeat] ${source}: drift=${githubCount - dbCount}, p99=${p99Hours?.toFixed(1)}h — reindexing (modified=${files.length}, removed=${removedPaths.length})`
      );
      const result = await reindexConceptsForFiles(
        env,
        source,
        fileObjs,
        (path) => readFromGitHubPublic(conceptGraphBase(source), path)
      );
      reindexed = true;
      reindexProcessed = result.processed;
      reindexSkipped = result.skipped;
      // Per-file failures do not throw; without this the freshness log showed a "successful"
      // reindex that wrote nothing for two months (WP-620 Ф3).
      if (result.errors.length > 0) {
        error = `graph: ${result.errors.length} file error(s), first: ${result.errors[0]}`;
        console.error(`[heartbeat] ${source} ${error}`);
      }
    } else {
      console.log(
        `[heartbeat] ${source}: drift=${githubCount - dbCount}, p99=${p99Hours?.toFixed(1)}h — OK`
      );
    }
  } catch (e) {
    error = String(e);
    console.error(`[heartbeat] ${source} error:`, error);
  }

  // 5. Write metrics to health DB (non-blocking — observability must not affect SLA)
  try {
    const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));
    await healthSql`
      INSERT INTO ${healthSql.unsafe(freshTable)}
        (source, github_count, db_count, reindexed, reindex_processed, reindex_skipped, p99_staleness_hours, error)
      VALUES (
        ${source}, ${githubCount}, ${dbCount},
        ${reindexed}, ${reindexProcessed}, ${reindexSkipped},
        ${p99Hours}, ${error}
      )
    `;
  } catch (e) {
    console.error(`[heartbeat] health write failed for ${source}:`, e instanceof Error ? e.message : e);
  }
}

async function runHeartbeat(env: Env): Promise<void> {
  console.log("[heartbeat] start, sources:", HEARTBEAT_PACK_SOURCES.join(", "));
  const cgSchema = env.CONCEPT_GRAPH_DB_SCHEMA ?? "concept_graph";
  const healthSchema = env.HEALTH_DB_SCHEMA ?? "health";
  const ct = `${cgSchema}.concepts`;
  const freshTable = HEALTH_TABLES.graph_freshness_events(healthSchema);
  const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));

  // WP-532 Ф10: order is heartbeatSourceOrder()'s call, not a literal list here — see its
  // comment for why FULL_INGEST_SOURCES must go first.
  const { first, second } = heartbeatSourceOrder();

  for (const source of first) {
    await syncFullIngestSource(env, source);
  }

  for (const source of second) {
    // Mirrors the guard retryPendingHeartbeatSources() applies — without this, a
    // catch-up tick's still-running reindex would get a second, concurrent nightly
    // run of the same source colliding with it (WP-545, cold review found this gap
    // was only guarded in the catch-up→nightly direction, not nightly→catch-up).
    try {
      const [latest] = await healthSql`
        SELECT error, created_at FROM ${healthSql.unsafe(freshTable)}
        WHERE source = ${source}
        ORDER BY created_at DESC LIMIT 1
      `;
      if (latest && isClaimedByAnotherRun(latest.error as string | null, latest.created_at as string | undefined, Date.now())) {
        console.log(`[heartbeat] ${source}: skipping, already in progress via catch-up`);
        continue;
      }
    } catch (e) {
      console.error(`[heartbeat] in-progress check failed for ${source}, proceeding anyway:`, e instanceof Error ? e.message : e);
    }
    await runHeartbeatForSource(env, source, ct, freshTable);
  }

  console.log("[heartbeat] complete");
}

// WP-545 (2026-09-10): the daily heartbeat above has exactly one shot per source per
// day — a rate-limited or lost run stays lost until tomorrow. Piggybacks on the
// existing 15-minute skills cron (no new Cloudflare cron trigger) to pick up any
// PACK-* source that hasn't recorded a clean run yet today, respecting the reset time
// a rate-limit failure already carries in its `error` text (see listGitHubFiles()).
const GITHUB_RATE_LIMIT_RESET_RE = /reset_at=(\S+)/;

// Cap how many sources one catch-up tick will reindex. A source that went stale over
// an outage reindexes every current file (not just the diff, see DRIFT_ALERT_THRESHOLD
// above), each file a separate GitHub subrequest — left uncapped, a bad night could
// stack several such sources plus rebuildSkillsIndex()'s own fetches into one Worker
// invocation and risk the platform's subrequest ceiling. Recovers up to 3 sources
// per 15-minute tick instead — full backlog clears within a few ticks either way.
const MAX_CATCHUP_SOURCES_PER_TICK = 3;

async function retryPendingHeartbeatSources(env: Env): Promise<void> {
  const healthSchema = env.HEALTH_DB_SCHEMA ?? "health";
  const freshTable = HEALTH_TABLES.graph_freshness_events(healthSchema);
  const healthSql = neon(env.HEALTH_DATABASE_URL.replace("-pooler", ""));
  const cgSchema = env.CONCEPT_GRAPH_DB_SCHEMA ?? "concept_graph";
  const ct = `${cgSchema}.concepts`;

  let latestRows: any[];
  try {
    latestRows = await healthSql`
      SELECT DISTINCT ON (source) source, error, created_at
      FROM ${healthSql.unsafe(freshTable)}
      WHERE source = ANY(${HEARTBEAT_PACK_SOURCES}::text[])
        AND created_at >= date_trunc('day', now(), 'UTC')
      ORDER BY source, created_at DESC
    `;
  } catch (e) {
    console.error("[heartbeat-catchup] failed to read freshness events:", e instanceof Error ? e.message : e);
    return;
  }

  const latestBySource = new Map(
    latestRows.map((r) => [r.source as string, { error: r.error as string | null, createdAt: r.created_at as string }])
  );
  const now = Date.now();
  const pending = HEARTBEAT_PACK_SOURCES.filter((source) => {
    const latest = latestBySource.get(source);
    if (!latest) return true; // no run at all today
    if (latest.error === null) return false; // already completed successfully today
    if (isClaimedByAnotherRun(latest.error, latest.createdAt, now)) return false; // nightly run still has it
    if (latest.error.includes(TERMINAL_ERROR_TAG)) return false; // won't succeed on retry — wait for tomorrow's full run
    const resetMatch = latest.error.match(GITHUB_RATE_LIMIT_RESET_RE);
    if (resetMatch && Date.parse(resetMatch[1]) > now) return false; // still inside the rate-limit window
    return true;
  });

  if (pending.length === 0) return;
  const toRun = pending.slice(0, MAX_CATCHUP_SOURCES_PER_TICK);
  console.log("[heartbeat-catchup] retrying:", toRun.join(", "), pending.length > toRun.length ? `(${pending.length - toRun.length} deferred to next tick)` : "");
  for (const source of toRun) {
    await runHeartbeatForSource(env, source, ct, freshTable);
  }
}
