// WP-602 F18: proof that a participant's plan file is a real, current snapshot in a repository
// they connected, so the gateway can record "weekly plan revised" (event week_plan_revised).
// Read-only: no writes to GitHub or the database. The participant is only the verified caller;
// no account is ever taken from arguments. Results never carry file contents, owner logins or
// tokens, and logs carry only reason codes.

import { ReadFailure, fetchReadResponse, readJson, withReadDeadline } from "../read-failure.js";
import { githubBranchApiUrl, encodeGitHubContentsPath, normalizeRepositoryPath } from "../repository-path.js";
import { getInstallationToken, resolveUserContext, type PersonalEnv, type UserContext, type UserSource } from "./personal.js";
import { repositoryToken } from "./team-github.js";

/** Dispatched name; the gateway exposes it as personal_plan_snapshot (it adds "personal_" itself). */
export const PLAN_SNAPSHOT_TOOL_NAME = "plan_snapshot";

export type PlanSnapshotReason =
  | "not_connected"
  | "ambiguous_source"
  | "commit_not_found"
  | "path_not_found"
  | "not_on_default_branch"
  | "snapshot_not_current"
  | "unavailable"
  | "invalid_arguments";

export type PlanSnapshotResult =
  | { ok: true; repo: string; path: string; commit: string; head: string; blob_sha: string; snapshot_sha256: string }
  | { ok: false; reason: PlanSnapshotReason };

interface PlanSnapshotRequest { repo: string; path: string; commit: string }

type RepositoryLease = { token: string; repositoryId?: number; release(): Promise<void> };

export interface PlanSnapshotDependencies {
  resolveContext(userId: string): Promise<UserContext>;
  lease(ctx: UserContext, source: UserSource, signal: AbortSignal): Promise<RepositoryLease | null>;
  timeoutMs: number;
}

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const GIT_OBJECT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PATH_MAX_LENGTH = 300;
const ARGUMENT_NAMES = new Set(["repo", "path", "commit"]);
// A plan is a few KB; the cap only keeps a hostile blob from exhausting the worker's memory.
const BLOB_MAX_BYTES = 10 * 1024 * 1024;

export const PLAN_SNAPSHOT_TOOL = {
  name: PLAN_SNAPSHOT_TOOL_NAME,
  description: "Prove that a file in one of your connected repositories is a current snapshot on the default branch: given repo (name only), path and a full commit SHA, returns the commit, the default branch head, the Git blob SHA and the SHA-256 of the file's raw bytes. Read-only; returns no file contents. Used by the gateway before it records a weekly plan revision.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      repo: { type: "string", pattern: "^[A-Za-z0-9._-]{1,100}$", description: "Repository name only, without the owner, e.g. DS-my-strategy." },
      path: { type: "string", maxLength: PATH_MAX_LENGTH, description: "Repository-relative file path, e.g. \"current/WeekPlan W52 2026.md\"." },
      commit: { type: "string", pattern: "^[0-9a-f]{40}$", description: "Full 40-character lowercase commit SHA." },
    },
    required: ["repo", "path", "commit"],
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

function isValidPath(path: string): boolean {
  if (path.length === 0 || path.length > PATH_MAX_LENGTH) return false;
  if (path.includes("\\") || CONTROL_CHARS.test(path)) return false;
  return path.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..");
}

function parseArguments(args: unknown): PlanSnapshotRequest | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  if (Object.keys(record).some(key => !ARGUMENT_NAMES.has(key))) return null;
  const { repo, path, commit } = record;
  if (typeof repo !== "string" || !REPO_NAME.test(repo) || repo === "." || repo === "..") return null;
  if (typeof path !== "string" || !isValidPath(path)) return null;
  if (typeof commit !== "string" || !COMMIT_SHA.test(commit)) return null;
  return { repo, path, commit };
}

/** True when `path` lies inside the source's path prefix (an empty prefix covers the repository). */
function prefixCovers(pathPrefix: string, path: string): boolean {
  if (!pathPrefix) return true;
  let prefix: string;
  try {
    prefix = normalizeRepositoryPath(pathPrefix);
  } catch {
    return false;
  }
  return path.startsWith(`${prefix}/`);
}

type SourceChoice = { source: UserSource } | { reason: "not_connected" | "ambiguous_source" };

function chooseSource(ctx: UserContext, repo: string, path: string): SourceChoice {
  const wanted = repo.toLowerCase();
  const matches = ctx.sources.filter(source => source.githubRepo.toLowerCase() === wanted);
  if (matches.length === 0) return { reason: "not_connected" };
  const repositories = new Set(matches.map(source => `${source.githubOwner.toLowerCase()}/${source.githubRepo.toLowerCase()}`));
  if (repositories.size > 1) return { reason: "ambiguous_source" };
  const covering = matches.find(source => prefixCovers(source.pathPrefix, path));
  return covering ? { source: covering } : { reason: "not_connected" };
}

async function gitBlobSha1(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const object = new Uint8Array(header.length + bytes.length);
  object.set(header);
  object.set(bytes, header.length);
  return hex(await crypto.subtle.digest("SHA-1", object));
}

function hex(digest: ArrayBuffer): string {
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(encoded.replace(/\s/g, "")), char => char.charCodeAt(0));
  } catch {
    return null;
  }
}

const invalidResponse = () => new ReadFailure("dependency_invalid_response", "github_content");

/** GitHub reads for one repository under one lease. A 404 is returned as null; any other failure throws ReadFailure. */
function githubReader(owner: string, repo: string, token: string, signal: AbortSignal) {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
    "User-Agent": "aisystant-knowledge", "Cache-Control": "no-cache" };
  const get = async (url: string): Promise<Record<string, unknown> | unknown[] | null> => {
    try {
      const response = await fetchReadResponse(url, { redirect: "manual", headers }, "github_content", signal);
      const body = await readJson(response, "github_content");
      if (typeof body !== "object" || body === null) throw invalidResponse();
      return body as Record<string, unknown> | unknown[];
    } catch (error) {
      if (error instanceof ReadFailure && error.status === 404) return null;
      throw error;
    }
  };
  const object = async (url: string): Promise<Record<string, unknown> | null> => {
    const body = await get(url);
    if (Array.isArray(body)) throw invalidResponse();
    return body;
  };
  return {
    repository: () => object(base),
    branchHead: async (branch: string): Promise<string> => {
      const body = await object(githubBranchApiUrl(encodeURIComponent(owner), encodeURIComponent(repo), branch));
      const sha = (body?.commit as { sha?: unknown } | undefined)?.sha;
      if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) throw invalidResponse();
      return sha;
    },
    /** Compare status of base...head ("ahead", "identical", "behind", "diverged"); null when GitHub does not know base. */
    compare: async (baseSha: string, headSha: string): Promise<string | null> => {
      const body = await object(`${base}/compare/${baseSha}...${headSha}?per_page=1`);
      if (body === null) return null;
      if (typeof body.status !== "string") throw invalidResponse();
      return body.status;
    },
    /** Blob SHA and size of a regular file at ref; null when the path is missing or is not a file. */
    fileAt: async (path: string, ref: string): Promise<{ sha: string; size: number | null } | null> => {
      const body = await get(`${base}/contents/${encodeGitHubContentsPath(path)}?ref=${ref}`);
      if (body === null || Array.isArray(body) || body.type !== "file") return null;
      if (typeof body.sha !== "string" || !GIT_OBJECT_SHA.test(body.sha)) throw invalidResponse();
      return { sha: body.sha, size: typeof body.size === "number" ? body.size : null };
    },
    blobBytes: async (sha: string): Promise<Uint8Array<ArrayBuffer>> => {
      const body = await object(`${base}/git/blobs/${sha}`);
      if (!body || body.encoding !== "base64" || typeof body.content !== "string") throw invalidResponse();
      const bytes = decodeBase64(body.content);
      if (!bytes || (typeof body.size === "number" && body.size !== bytes.length)) throw invalidResponse();
      return bytes;
    },
  };
}

async function proveSnapshot(
  request: PlanSnapshotRequest, source: UserSource, lease: RepositoryLease, signal: AbortSignal,
): Promise<PlanSnapshotResult> {
  const github = githubReader(source.githubOwner, source.githubRepo, lease.token, signal);
  const repository = await github.repository();
  if (!repository || typeof repository.default_branch !== "string" || !repository.default_branch) throw invalidResponse();
  // A team lease names the repository by immutable ID: a different repository now living under
  // the same name is not the one the participant connected.
  if (lease.repositoryId !== undefined && repository.id !== lease.repositoryId) return { ok: false, reason: "not_connected" };

  // Read once: every later check is against this one head.
  const head = await github.branchHead(repository.default_branch);
  if (request.commit !== head) {
    const status = await github.compare(request.commit, head);
    if (status === null) return { ok: false, reason: "commit_not_found" };
    if (status === "behind" || status === "diverged") return { ok: false, reason: "not_on_default_branch" };
    if (status !== "ahead" && status !== "identical") throw invalidResponse();
  }

  const atCommit = await github.fileAt(request.path, request.commit);
  if (!atCommit) return { ok: false, reason: "path_not_found" };
  if (request.commit !== head) {
    const atHead = await github.fileAt(request.path, head);
    if (!atHead || atHead.sha !== atCommit.sha) return { ok: false, reason: "snapshot_not_current" };
  }
  if (atCommit.size !== null && atCommit.size > BLOB_MAX_BYTES) throw invalidResponse();

  // Hash the bytes decoded from base64, before any text decoding: a BOM or CRLF is part of the snapshot.
  const bytes = await github.blobBytes(atCommit.sha);
  if (bytes.length > BLOB_MAX_BYTES) throw invalidResponse();
  // SHA-1 repositories: the bytes must be the blob GitHub named, or the hash would prove another file.
  if (atCommit.sha.length === 40 && await gitBlobSha1(bytes) !== atCommit.sha) throw invalidResponse();
  const snapshotSha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
  return { ok: true, repo: source.githubRepo, path: request.path, commit: request.commit, head,
    blob_sha: atCommit.sha, snapshot_sha256: snapshotSha256 };
}

export function defaultPlanSnapshotDependencies(env: PersonalEnv): PlanSnapshotDependencies {
  return {
    resolveContext: userId => resolveUserContext(env, userId),
    lease: (ctx, source, signal) => repositoryToken(env, ctx, source.source, "read", () => getInstallationToken(
      env, ctx.userId, source.githubRepo,
      (input, init) => fetchReadResponse(input, init ?? {}, "github_token", signal), "read")),
    timeoutMs: 15_000,
  };
}

function logOutcome(outcome: PlanSnapshotReason | "ok", startedAt: number, failure?: ReadFailure): void {
  console.info(JSON.stringify({
    event: "plan_snapshot", outcome, ms: Date.now() - startedAt,
    ...(failure ? { failure: failure.code, stage: failure.stage, ...(failure.status === undefined ? {} : { status: failure.status }) } : {}),
  }));
}

export async function personalPlanSnapshot(
  userId: string,
  args: unknown,
  deps: PlanSnapshotDependencies,
): Promise<PlanSnapshotResult> {
  const startedAt = Date.now();
  const finish = (result: PlanSnapshotResult, failure?: ReadFailure): PlanSnapshotResult => {
    logOutcome(result.ok ? "ok" : result.reason, startedAt, failure);
    return result;
  };
  const request = parseArguments(args);
  if (!request) return finish({ ok: false, reason: "invalid_arguments" });
  try {
    return finish(await withReadDeadline("github_content", async signal => {
      const ctx = await deps.resolveContext(userId);
      const choice = chooseSource(ctx, request.repo, request.path);
      if ("reason" in choice) return { ok: false, reason: choice.reason };
      // No lease means the GitHub connection could not be confirmed right now; it is not proof
      // that the repository is disconnected, so the caller may retry.
      const lease = await deps.lease(ctx, choice.source, signal);
      if (!lease) throw new ReadFailure("github_not_connected", "github_token");
      try {
        return await proveSnapshot(request, choice.source, lease, signal);
      } finally {
        await lease.release();
      }
    }, deps.timeoutMs));
  } catch (error) {
    const failure = error instanceof ReadFailure ? error : new ReadFailure("dependency_unavailable", "github_content");
    return finish({ ok: false, reason: "unavailable" }, failure);
  }
}
