// WP-602 F18: proof used by the gateway before it records "weekly plan revised" (week_plan_revised).
//
// What it proves, and only that: `path` is a current regular file (not a symlink) on the default
// branch of a repository the caller has connected, `commit` is that branch head or its ancestor,
// the file's blob is the same at `commit` and at the head, and the SHA-256 of its raw bytes.
// It proves neither authorship nor that the file is a plan: the gateway owns those semantics.
//
// Read-only: no writes to GitHub or the database. The participant is only the verified caller;
// no account is ever taken from arguments. Results never carry file contents, owner logins or
// tokens, and logs carry only reason codes.

import { ReadFailure, fetchReadResponse, readJson, withReadDeadline } from "../read-failure.js";
import { githubBranchApiUrl, normalizeRepositoryPath } from "../repository-path.js";
import { getInstallationToken, resolveUserContext, type PersonalEnv, type UserContext, type UserSource } from "./personal.js";
import { repositoryToken } from "./team-github.js";

/** Dispatched name; the gateway exposes it as personal_plan_snapshot (it adds "personal_" itself). */
export const PLAN_SNAPSHOT_TOOL_NAME = "plan_snapshot";
export const WEEK_RESULT_PROOF_TOOL_NAME = "week_result_proof";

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
  | { ok: true; repo: string; path: string; commit: string; head: string; blob_sha: string; snapshot_sha256: string; repository_id: number }
  | { ok: false; reason: PlanSnapshotReason };

interface PlanSnapshotRequest { repo: string; path: string; commit: string }
type WeekResultProofRequest = PlanSnapshotRequest & { snapshotSha256: string };

export type WeekResultProof =
  | {
    ok: true;
    repo: string;
    path: string;
    commit: string;
    snapshot_sha256: string;
    repository_id: number;
    pull_request_id: number;
    pull_request_number: number;
    merged_at: string;
    merge_commit: string;
  }
  | { ok: false; reason: "result_pending"; repo: string; repository_id: number; pull_request_number: number; default_branch: string }
  | {
    ok: false;
    reason: PlanSnapshotReason | "snapshot_mismatch" | "main_task_unresolved" | "result_unconfirmed"
      | "wrong_target_branch" | "empty_pull_request" | "merge_target_unconfirmed" | "merge_commits_disabled"
      | "trial_merge_outdated";
  };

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
// _meta (agent_id and the like) reaches every private tool's arguments; it is accepted and ignored.
const ARGUMENT_NAMES = new Set(["repo", "path", "commit", "_meta"]);
// Git tree entry modes of a regular file; 120000 is a symlink, 160000 a submodule.
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
// A plan is a few KB; the cap only keeps a hostile blob from exhausting the worker's memory.
const BLOB_MAX_BYTES = 10 * 1024 * 1024;

export const PLAN_SNAPSHOT_TOOL = {
  name: PLAN_SNAPSHOT_TOOL_NAME,
  description: "Prove that a regular file in one of your connected repositories is a current snapshot on the default branch: given repo (name only), path and a full commit SHA, returns the commit, the default branch head, the Git blob SHA and the SHA-256 of the file's raw bytes. Proves neither authorship nor what the file is. Read-only; returns no file contents. Used by the gateway before it records a weekly plan revision.",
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

export const WEEK_RESULT_PROOF_TOOL = {
  ...PLAN_SNAPSHOT_TOOL,
  name: WEEK_RESULT_PROOF_TOOL_NAME,
  description: "Read a historical weekly plan by commit and verify its merged GitHub pull request. The pilot expects the plan heading after optional YAML frontmatter, followed by the line '- **Главное дело:** Слить https://github.com/OWNER/REPO/pull/N'. The PR must be in the same connected personal repository, change at least one file and be merged into the default branch by its linked owner with a merge commit (not squash or rebase). For an open PR, result_pending confirms that the marker, snapshot and GitHub access were checked before the merge. The caller must separately match the snapshot and merge time to the platform's recorded plan confirmation.",
  inputSchema: {
    ...PLAN_SNAPSHOT_TOOL.inputSchema,
    properties: {
      ...PLAN_SNAPSHOT_TOOL.inputSchema.properties,
      snapshot_sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Digest of the previously confirmed snapshot." },
    },
    required: [...PLAN_SNAPSHOT_TOOL.inputSchema.required, "snapshot_sha256"],
  },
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

function parseWeekResultArguments(args: unknown): WeekResultProofRequest | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  const { snapshot_sha256: digest, ...planArgs } = args as Record<string, unknown>;
  const plan = parseArguments(planArgs);
  return plan && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)
    ? { ...plan, snapshotSha256: digest }
    : null;
}

/** The pilot puts its one structured task immediately after the plan title. */
function markedPullRequest(bytes: Uint8Array, source: UserSource): number | null {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = text.split(/\r?\n/);
  let bodyStart = lines.findIndex(line => line.trim() !== "");
  if (bodyStart < 0) return null;
  if (lines[bodyStart]!.trimEnd() === "---") {
    // Skip only a closed leading block. Never read a marker from its metadata.
    const closing = lines.findIndex((line, index) => index > bodyStart && line.trimEnd() === "---");
    if (closing < 0) return null;
    bodyStart = closing + 1;
  }
  const [title, task] = lines.slice(bodyStart).filter(line => line.trim() !== "");
  if (!title?.startsWith("# ") || title.includes("<") || !task) return null;
  const link = /^- \*\*Главное дело:\*\* Слить https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)[ \t]*$/.exec(task);
  if (!link || link[1]!.toLowerCase() !== source.githubOwner.toLowerCase()
    || link[2]!.toLowerCase() !== source.githubRepo.toLowerCase()) return null;
  const number = Number(link[3]);
  return Number.isSafeInteger(number) ? number : null;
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
// A 404 on an object this run already saw (the commit, a walked tree, a named blob) is lost access, not absence.
const lostAccess = () => new ReadFailure("dependency_unavailable", "github_content", 404);

/** GitHub's own account: the committer of merges made with its button or API, signed with its key. */
const WEB_FLOW_ID = 19864447;
const COMMITS_PER_PAGE = 100;
const MERGE_SEARCH_PAGES = 5;
const ACTIVITY_PER_PAGE = 100;
const ACTIVITY_PAGES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A result is accepted until the end of the week after the plan week: two weeks, and a day to spare. */
const RESULT_WINDOW_MS = 15 * DAY_MS;

function parentShas(commit: Record<string, unknown>): string[] {
  if (!Array.isArray(commit.parents)) throw invalidResponse();
  return commit.parents.map(parent => {
    const sha = (parent as { sha?: unknown } | null)?.sha;
    if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) throw invalidResponse();
    return sha;
  });
}

/** The `after` cursor of the rel="next" link; only the cursor is taken, never the URL itself. */
function nextCursor(link: string | null): string | null {
  const url = link?.split(",").map(part => /^\s*<([^>]+)>\s*;.*\brel="next"/.exec(part)?.[1]).find(Boolean);
  return url && URL.canParse(url) ? new URL(url).searchParams.get("after") : null;
}

interface TreeEntry { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown; size?: unknown }

/** GitHub reads for one repository under one lease. A 404 is returned as null; any other failure throws ReadFailure. */
function githubReader(owner: string, repo: string, token: string, signal: AbortSignal) {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
    "User-Agent": "aisystant-knowledge", "Cache-Control": "no-cache" };
  const getPage = async (url: string): Promise<{ body: Record<string, unknown> | unknown[] | null; next: string | null }> => {
    try {
      const response = await fetchReadResponse(url, { redirect: "manual", headers }, "github_content", signal);
      const next = nextCursor(response.headers.get("link"));
      const body = await readJson(response, "github_content");
      if (typeof body !== "object" || body === null) throw invalidResponse();
      return { body: body as Record<string, unknown> | unknown[], next };
    } catch (error) {
      if (error instanceof ReadFailure && error.status === 404) return { body: null, next: null };
      throw error;
    }
  };
  const get = async (url: string) => (await getPage(url)).body;
  const object = async (url: string): Promise<Record<string, unknown> | null> => {
    const body = await get(url);
    if (Array.isArray(body)) throw invalidResponse();
    return body;
  };
  return {
    repository: () => object(base),
    /** Commit a pull request ref points to. GitHub keeps `merge` (a trial merge) only while the PR is open and has no conflicts. */
    pullRef: async (number: number, kind: "head" | "merge"): Promise<string | null> => {
      const body = await object(`${base}/git/ref/pull/${number}/${kind}`);
      if (body === null) return null;
      const sha = (body.object as { sha?: unknown } | undefined)?.sha;
      if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) throw invalidResponse();
      return sha;
    },
    /** One commit with its parents and the files changed against the first parent. */
    commit: async (sha: string): Promise<{ parents: string[]; changedFiles: number }> => {
      const body = await object(`${base}/commits/${sha}?per_page=1`);
      if (!Array.isArray(body?.files)) throw invalidResponse();
      return { parents: parentShas(body), changedFiles: body.files.length };
    },
    /** A page of commits the owner made through GitHub itself (web-flow) on `branch`, newest first. */
    ownerWebCommits: async (branch: string, login: string, since: string, page: number): Promise<Record<string, unknown>[]> => {
      const query = new URLSearchParams({ sha: branch, author: login, committer: "web-flow", since, per_page: String(COMMITS_PER_PAGE), page: String(page) });
      const body = await get(`${base}/commits?${query}`);
      if (!Array.isArray(body)) throw invalidResponse();
      return body as Record<string, unknown>[];
    },
    /**
     * True when the owner's pull request merge moved `branch` itself to `sha`. The commit list cannot tell this:
     * a merge into another branch gets into its history once that branch is merged. The activity log names the
     * updated ref and needs only the Contents permission. It may lag behind a merge made seconds ago.
     */
    pullRequestMergeMovedBranch: async (branch: string, login: string, sha: string, mergedAt: string): Promise<boolean> => {
      let cursor: string | null = null;
      for (let page = 1; page <= ACTIVITY_PAGES; page++) {
        const query = new URLSearchParams({ ref: `refs/heads/${branch}`, activity_type: "pr_merge", actor: login,
          time_period: "quarter", per_page: String(ACTIVITY_PER_PAGE), ...(cursor === null ? {} : { after: cursor }) });
        const { body, next } = await getPage(`${base}/activity?${query}`);
        if (!Array.isArray(body)) throw invalidResponse();
        const entries = body as { after?: unknown; ref?: unknown; activity_type?: unknown; timestamp?: unknown }[];
        if (entries.some(entry => entry?.after === sha && entry.ref === `refs/heads/${branch}` && entry.activity_type === "pr_merge")) return true;
        // Newest first: past the merge time there is nothing left to find.
        const oldest = Date.parse(String(entries.at(-1)?.timestamp));
        if (next === null || oldest < Date.parse(mergedAt) - DAY_MS) return false;
        cursor = next;
      }
      throw invalidResponse();
    },
    branchHead: async (branch: string): Promise<string> => {
      const body = await object(githubBranchApiUrl(encodeURIComponent(owner), encodeURIComponent(repo), branch));
      const sha = (body?.commit as { sha?: unknown } | undefined)?.sha;
      if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) throw invalidResponse();
      return sha;
    },
    /** Compare status of base...head ("ahead", "identical", "behind", "diverged"); null on 404 (unknown base or no common ancestor). */
    compare: async (baseSha: string, headSha: string): Promise<string | null> => {
      const body = await object(`${base}/compare/${baseSha}...${headSha}?per_page=1`);
      if (body === null) return null;
      if (typeof body.status !== "string") throw invalidResponse();
      return body.status;
    },
    commitExists: async (sha: string): Promise<boolean> => (await object(`${base}/git/commits/${sha}`)) !== null,
    /** Committer time of a commit in ISO form; null when there is no such commit. */
    commitTime: async (sha: string): Promise<string | null> => {
      const body = await object(`${base}/git/commits/${sha}`);
      if (body === null) return null;
      const date = (body.committer as { date?: unknown } | undefined)?.date;
      if (typeof date !== "string" || !Number.isFinite(Date.parse(date))) throw invalidResponse();
      return date;
    },
    /**
     * Blob SHA and size of a regular file at `path` in commit `ref`; null when the path is absent or
     * is anything else (symlink, submodule, directory). Walks the trees one directory per request:
     * the contents API follows symlinks and would answer with the target's blob.
     */
    fileAt: async (path: string, ref: string): Promise<{ sha: string; size: number | null } | null> => {
      const segments = path.split("/");
      let tree = ref;
      for (const [index, name] of segments.entries()) {
        const body = await object(`${base}/git/trees/${tree}`);
        if (body === null) throw lostAccess();
        if (!Array.isArray(body.tree)) throw invalidResponse();
        const entry = (body.tree as TreeEntry[]).find(candidate => candidate?.path === name);
        // A truncated listing cannot prove the entry is absent.
        if (!entry) { if (body.truncated === true) throw invalidResponse(); return null; }
        if (typeof entry.sha !== "string" || !GIT_OBJECT_SHA.test(entry.sha)) throw invalidResponse();
        if (index < segments.length - 1) {
          if (entry.type !== "tree") return null;
          tree = entry.sha;
          continue;
        }
        if (entry.type !== "blob" || typeof entry.mode !== "string" || !REGULAR_FILE_MODES.has(entry.mode)) return null;
        return { sha: entry.sha, size: typeof entry.size === "number" ? entry.size : null };
      }
      return null;
    },
    blobBytes: async (sha: string): Promise<Uint8Array<ArrayBuffer>> => {
      const body = await object(`${base}/git/blobs/${sha}`);
      if (!body) throw lostAccess();
      if (body.encoding !== "base64" || typeof body.content !== "string") throw invalidResponse();
      const bytes = decodeBase64(body.content);
      if (!bytes || (typeof body.size === "number" && body.size !== bytes.length)) throw invalidResponse();
      return bytes;
    },
  };
}

async function readVerifiedBlob(
  github: ReturnType<typeof githubReader>, file: { sha: string; size: number | null },
): Promise<{ bytes: Uint8Array<ArrayBuffer>; snapshotSha256: string }> {
  if (file.size !== null && file.size > BLOB_MAX_BYTES) throw invalidResponse();
  const bytes = await github.blobBytes(file.sha);
  if (bytes.length > BLOB_MAX_BYTES) throw invalidResponse();
  if (file.sha.length === 40 && await gitBlobSha1(bytes) !== file.sha) throw invalidResponse();
  return { bytes, snapshotSha256: hex(await crypto.subtle.digest("SHA-256", bytes)) };
}

async function proveSnapshot(
  request: PlanSnapshotRequest, source: UserSource, lease: RepositoryLease, signal: AbortSignal,
): Promise<PlanSnapshotResult> {
  const github = githubReader(source.githubOwner, source.githubRepo, lease.token, signal);
  const repository = await github.repository();
  if (!repository || typeof repository.default_branch !== "string" || !repository.default_branch
    || typeof repository.id !== "number" || !Number.isSafeInteger(repository.id) || repository.id <= 0) throw invalidResponse();
  // A team lease names the repository by immutable ID: a different repository now living under
  // the same name is not the one the participant connected.
  if (lease.repositoryId !== undefined && repository.id !== lease.repositoryId) return { ok: false, reason: "not_connected" };

  // Read once: every later check is against this one head.
  const head = await github.branchHead(repository.default_branch);
  if (request.commit !== head) {
    const status = await github.compare(request.commit, head);
    // 404 is both "no such commit" and "no common ancestor"; only the first is commit_not_found.
    if (status === null) return { ok: false, reason: await github.commitExists(request.commit) ? "not_on_default_branch" : "commit_not_found" };
    if (status === "behind" || status === "diverged") return { ok: false, reason: "not_on_default_branch" };
    if (status !== "ahead" && status !== "identical") throw invalidResponse();
  }

  const atCommit = await github.fileAt(request.path, request.commit);
  if (!atCommit) return { ok: false, reason: "path_not_found" };
  if (request.commit !== head) {
    const atHead = await github.fileAt(request.path, head);
    if (!atHead || atHead.sha !== atCommit.sha) return { ok: false, reason: "snapshot_not_current" };
  }
  // Hash the bytes decoded from base64, before any text decoding: a BOM or CRLF is part of the snapshot.
  const { snapshotSha256 } = await readVerifiedBlob(github, atCommit);
  return { ok: true, repo: source.githubRepo, path: request.path, commit: request.commit, head,
    blob_sha: atCommit.sha, snapshot_sha256: snapshotSha256, repository_id: repository.id };
}

async function proveWeekResult(
  request: WeekResultProofRequest, source: UserSource, lease: RepositoryLease, signal: AbortSignal,
): Promise<WeekResultProof> {
  const github = githubReader(source.githubOwner, source.githubRepo, lease.token, signal);
  const repository = await github.repository();
  const owner = repository?.owner as { id?: unknown; login?: unknown; type?: unknown } | undefined;
  const repositoryId = repository?.id;
  if (typeof repositoryId !== "number" || !Number.isSafeInteger(repositoryId) || repositoryId <= 0
    || owner?.type !== "User" || typeof owner.id !== "number" || !Number.isSafeInteger(owner.id)
    || typeof owner.login !== "string" || owner.login.toLowerCase() !== source.githubOwner.toLowerCase()
    || (lease.repositoryId !== undefined && repositoryId !== lease.repositoryId)) {
    return { ok: false, reason: "not_connected" };
  }
  const defaultBranch = repository?.default_branch;
  if (typeof defaultBranch !== "string" || !defaultBranch) throw invalidResponse();
  const planTime = await github.commitTime(request.commit);
  if (planTime === null) return { ok: false, reason: "commit_not_found" };
  const file = await github.fileAt(request.path, request.commit);
  if (!file) return { ok: false, reason: "path_not_found" };
  const { bytes, snapshotSha256 } = await readVerifiedBlob(github, file);
  if (snapshotSha256 !== request.snapshotSha256) return { ok: false, reason: "snapshot_mismatch" };
  const number = markedPullRequest(bytes, source);
  if (number === null) return { ok: false, reason: "main_task_unresolved" };
  const head = await github.pullRef(number, "head");
  if (head === null) return { ok: false, reason: "result_unconfirmed" };
  const merge = await findOwnerMerge(github, head, { number, branch: defaultBranch, login: owner.login, ownerId: owner.id, planTime });
  if (merge === "elsewhere") return { ok: false, reason: "merge_target_unconfirmed" };
  if (merge) {
    if ((await github.commit(merge.sha)).changedFiles === 0) return { ok: false, reason: "empty_pull_request" };
    // GitHub's global PR id needs the App permission "Pull requests". The number is unique inside the
    // repository, and the result is keyed by repository and PR, so the number identifies it as well.
    return {
      ok: true, repo: source.githubRepo, path: request.path, commit: request.commit, snapshot_sha256: snapshotSha256,
      repository_id: repositoryId, pull_request_id: number, pull_request_number: number, merged_at: merge.mergedAt, merge_commit: merge.sha,
    };
  }
  // Checked while the PR is still open: after the merge neither the target nor an empty change can be corrected.
  const trialMerge = await github.pullRef(number, "merge");
  if (trialMerge === null) return { ok: false, reason: "result_unconfirmed" };
  const { parents: [target, trialHead], changedFiles } = await github.commit(trialMerge);
  if (!target) throw invalidResponse();
  // GitHub rebuilds the trial merge with a delay and not at all while there are conflicts: one built for an
  // older head says nothing about this PR.
  if (trialHead !== head) return { ok: false, reason: "trial_merge_outdated" };
  const targetStatus = await github.compare(target, await github.branchHead(defaultBranch));
  if (targetStatus !== "ahead" && targetStatus !== "identical") return { ok: false, reason: "wrong_target_branch" };
  if (changedFiles === 0) return { ok: false, reason: "empty_pull_request" };
  // GitHub shows this setting only to some tokens; when it is absent the caller has to warn in words.
  if (repository?.allow_merge_commit === false) return { ok: false, reason: "merge_commits_disabled" };
  // A branch just cut from the default one passes the target check above, and the App cannot read the PR's
  // target. The participant compares the branch name on the PR page.
  return { ok: false, reason: "result_pending", repo: source.githubRepo, repository_id: repositoryId,
    pull_request_number: number, default_branch: defaultBranch };
}

/**
 * The merge of the PR head into the default branch, made by the owner with GitHub's merge button.
 * The App has no "Pull requests" permission, so the merge is read from the history: the commit has
 * the PR head as its second parent, GitHub committed and signed it (its time is GitHub's clock), and
 * its author is the account that merged. A squash or rebase leaves no such commit and is not found.
 * "elsewhere": such a merge is in the history, but the branch activity does not show that it was made
 * into the default branch itself (it went into another branch first, or the activity log is late).
 * Two pull requests can share one head. GitHub's default message names the merged one. With another message
 * (edited, or set differently in the repository) they cannot be told apart, and the recorded number may be the
 * other one; event-gateway then refuses a second result for the same merge commit.
 */
async function findOwnerMerge(
  github: ReturnType<typeof githubReader>, head: string,
  where: { number: number; branch: string; login: string; ownerId: number; planTime: string },
): Promise<{ sha: string; mergedAt: string } | "elsewhere" | null> {
  // The plan is committed before the merge. Its time comes from the participant's computer: a day covers
  // a small error, and a time in the future is replaced by the whole period in which a result is accepted.
  const planTime = Date.parse(where.planTime);
  const since = new Date(planTime > Date.now() ? Date.now() - RESULT_WINDOW_MS : planTime - DAY_MS).toISOString();
  let elsewhere = false;
  for (let page = 1; page <= MERGE_SEARCH_PAGES; page++) {
    const commits = await github.ownerWebCommits(where.branch, where.login, since, page);
    for (const commit of commits) {
      const parents = parentShas(commit);
      if (parents.length !== 2 || parents[1] !== head) continue;
      const details = commit.commit as { message?: unknown; committer?: { date?: unknown }; verification?: { verified?: unknown } } | undefined;
      const named = /^\s*Merge pull request #(\d+)\b/i.exec(String(details?.message))?.[1];
      if (named !== undefined && Number(named) !== where.number) continue;
      const mergedAt = details?.committer?.date;
      if ((commit.author as { id?: unknown } | null)?.id !== where.ownerId
        || (commit.committer as { id?: unknown } | null)?.id !== WEB_FLOW_ID
        || details?.verification?.verified !== true) continue;
      if (typeof commit.sha !== "string" || !COMMIT_SHA.test(commit.sha)
        || typeof mergedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(mergedAt)) throw invalidResponse();
      if (await github.pullRequestMergeMovedBranch(where.branch, where.login, commit.sha, mergedAt)) return { sha: commit.sha, mergedAt };
      elsewhere = true;
    }
    if (commits.length < COMMITS_PER_PAGE) return elsewhere ? "elsewhere" : null;
  }
  throw invalidResponse();
}

export async function personalWeekResultProof(
  userId: string, args: unknown, deps: PlanSnapshotDependencies,
): Promise<WeekResultProof> {
  const startedAt = Date.now();
  const finish = (proof: WeekResultProof, failure?: ReadFailure): WeekResultProof => {
    logOutcome("week_result_proof", proof.ok ? "ok" : proof.reason, startedAt, failure);
    return proof;
  };
  const request = parseWeekResultArguments(args);
  if (!request) return finish({ ok: false, reason: "invalid_arguments" });
  try {
    return finish(await withReadDeadline("github_content", async signal => {
      const ctx = await deps.resolveContext(userId);
      const choice = chooseSource(ctx, request.repo, request.path);
      if ("reason" in choice) return { ok: false, reason: choice.reason };
      if (choice.source.source.includes("/")) return { ok: false, reason: "not_connected" };
      const lease = await deps.lease(ctx, choice.source, signal);
      if (!lease) throw new ReadFailure("github_not_connected", "github_token");
      try {
        return await proveWeekResult(request, choice.source, lease, signal);
      } finally {
        await lease.release();
      }
    }, deps.timeoutMs));
  } catch (error) {
    return finish({ ok: false, reason: "unavailable" }, error instanceof ReadFailure ? error : undefined);
  }
}

export function defaultPlanSnapshotDependencies(env: PersonalEnv): PlanSnapshotDependencies {
  return {
    // The proof reads GitHub live and never the index, so a source whose index is being rebuilt
    // (a full reindex, a fresh connect) is still connected for it.
    resolveContext: userId => resolveUserContext(env, userId, { includeReindexing: true }),
    lease: (ctx, source, signal) => repositoryToken(env, ctx, source.source, "read", () => getInstallationToken(
      env, ctx.userId, source.githubOwner, source.githubRepo,
      (input, init) => fetchReadResponse(input, init ?? {}, "github_token", signal), "read")),
    timeoutMs: 15_000,
  };
}

function logOutcome(event: "plan_snapshot" | "week_result_proof", outcome: string, startedAt: number, failure?: ReadFailure): void {
  console.info(JSON.stringify({
    event, outcome, ms: Date.now() - startedAt,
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
    logOutcome("plan_snapshot", result.ok ? "ok" : result.reason, startedAt, failure);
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
