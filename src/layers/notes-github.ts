// GitHub file access for quick notes (WP-262 F4 stage 2).
// Same token path as personal_write: the aisystant-knowledge installation token narrowed to
// one repository, or a team lease for "owner/repo" sources (repositoryToken).

import { githubCommitsApiUrl, githubContentsApiUrl, resolveSourcePath } from "../repository-path.js";
import type { NoteCommitScan, NoteFileAccess, NoteFileRead, NotePutResult, NoteTargetRef } from "./notes.js";

/** File access plus the repository's default branch, used by the readiness check.
 *  defaultBranch() is null when the repository cannot be read or takes no writes (archived). */
export interface NoteRepositoryAccess extends NoteFileAccess {
  defaultBranch(): Promise<string | null>;
  /** Names of the files directly in the target directory; null when it cannot be listed in full. */
  listFileNames(): Promise<string[] | null>;
}
import { getInstallationToken, type PersonalEnv, type UserContext } from "./personal.js";
import { repositoryToken } from "./team-github.js";

const GITHUB_TIMEOUT_MS = 15_000;
const COMMIT_PAGE_SIZE = 100;
const COMMIT_MAX_PAGES = 5;
/** The contents API returns at most this many directory entries, without saying that it cut the list. */
const DIRECTORY_MAX_ENTRIES = 1000;
const COMMIT_SINCE_MARGIN_MS = 10 * 60 * 1000;
const GIT_BLOB_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Strict: invalid UTF-8 throws and the BOM is kept, so a write never silently rewrites such a file. */
function decodeBase64Utf8(value: string): string {
  const binary = atob(value.replace(/\s/g, ""));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Classify a GitHub contents PUT response; only a proven refusal counts as "not applied". */
export async function classifyNotePut(response: Response): Promise<NotePutResult> {
  if (response.ok) {
    const body = await response.json() as { content?: { sha?: unknown; html_url?: unknown } };
    const sha = body.content?.sha;
    if (typeof sha !== "string" || !GIT_BLOB_SHA.test(sha)) return { kind: "unknown" };
    return { kind: "ok", fileSha: sha, url: typeof body.content?.html_url === "string" ? body.content.html_url : null };
  }
  // With redirect: "manual" a moved repository answers 3xx before anything is written.
  if (response.status >= 300 && response.status < 400) return { kind: "not_applied", reason: "moved" };
  const text = await response.text();
  if (response.status === 409 || (response.status === 422 && /sha/i.test(text))) return { kind: "conflict" };
  if (response.status === 429 || (response.status === 403 && /rate limit/i.test(text))) {
    return { kind: "not_applied", reason: "rate_limited" };
  }
  if (response.status === 401 || response.status === 403) return { kind: "not_applied", reason: "no_access" };
  if (response.status >= 400 && response.status < 500) return { kind: "rejected", status: response.status };
  return { kind: "unknown" };
}

/** Every entry type the contents API documents for a directory. */
const DIRECTORY_ENTRY_TYPES: ReadonlySet<unknown> = new Set(["file", "dir", "symlink", "submodule"]);

function isDirectoryEntry(entry: unknown): entry is { type: string; name: string } {
  if (typeof entry !== "object" || entry === null) return false;
  const { type, name } = entry as Record<string, unknown>;
  return DIRECTORY_ENTRY_TYPES.has(type) && typeof name === "string" && name.trim().length > 0 && !name.includes("/") && name !== "." && name !== "..";
}

/** File names of a GitHub contents answer for a directory; null when the list is not certainly complete. */
export async function directoryFileNames(response: Response): Promise<string[] | null> {
  // 404 is also GitHub's answer without access, so a missing directory is never read as an empty one.
  if (!response.ok) return null;
  const entries: unknown = await response.json();
  if (!Array.isArray(entries) || entries.length >= DIRECTORY_MAX_ENTRIES) return null;
  // A dropped malformed entry could be a note, and the caller would take a partial reading for a full one.
  if (!entries.every(isDirectoryEntry)) return null;
  return entries.filter(entry => entry.type === "file").map(entry => entry.name);
}

export function createNoteFileAccessFactory(
  env: PersonalEnv,
  ctx: UserContext,
  githubFetch: typeof fetch = fetch,
): (target: NoteTargetRef) => Promise<NoteRepositoryAccess | null> {
  return async target => {
    const userSource = ctx.sources.find(s => s.source === target.source);
    if (!userSource) return null;
    let fullPath: string;
    try {
      fullPath = resolveSourcePath(userSource.pathPrefix, target.path).fullPath;
    } catch {
      return null;
    }
    const lease = await repositoryToken(env, ctx, target.source, "write",
      () => getInstallationToken(env, ctx.userId, userSource.githubRepo));
    if (!lease) return null;

    const headers = {
      Authorization: `Bearer ${lease.token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "aisystant-knowledge",
    };
    const contentsUrl = githubContentsApiUrl(userSource.githubOwner, userSource.githubRepo, fullPath);
    const commitsUrl = githubCommitsApiUrl(userSource.githubOwner, userSource.githubRepo, fullPath, COMMIT_PAGE_SIZE);
    const repositoryUrl = `https://api.github.com/repos/${encodeURIComponent(userSource.githubOwner)}/${encodeURIComponent(userSource.githubRepo)}`;

    return {
      async read(): Promise<NoteFileRead> {
        let response: Response;
        try {
          response = await githubFetch(contentsUrl, { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
        } catch {
          return { state: "unavailable" };
        }
        if (response.status === 404) return { state: "missing" };
        if (!response.ok) return { state: "unavailable" };
        try {
          const body = await response.json() as { sha?: unknown; content?: unknown; encoding?: unknown };
          if (typeof body.sha !== "string" || !GIT_BLOB_SHA.test(body.sha)) return { state: "unavailable" };
          // Files over 1 MB come back without inline content (encoding "none"); never treat that as empty.
          if (body.encoding === "none") return { state: "too_large" };
          if (body.encoding !== "base64" || typeof body.content !== "string") return { state: "unavailable" };
          return { state: "exists", sha: body.sha, content: decodeBase64Utf8(body.content) };
        } catch {
          return { state: "unavailable" };
        }
      },

      async put(content, message, sha): Promise<NotePutResult> {
        let response: Response;
        try {
          response = await githubFetch(contentsUrl, {
            method: "PUT",
            redirect: "manual",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ message, content: encodeBase64Utf8(content), ...(sha ? { sha } : {}) }),
            signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
          });
        } catch {
          return { kind: "unknown" };
        }
        try {
          return await classifyNotePut(response);
        } catch {
          return { kind: "unknown" };
        }
      },

      async commitMessagesSince(since): Promise<NoteCommitScan> {
        // Commit dates are second-precision and GitHub's clock may lag ours: widen the window.
        const from = new Date(since.getTime() - COMMIT_SINCE_MARGIN_MS).toISOString();
        const messages: string[] = [];
        for (let page = 1; page <= COMMIT_MAX_PAGES; page++) {
          let commits: unknown;
          try {
            const response = await githubFetch(`${commitsUrl}&since=${encodeURIComponent(from)}&page=${page}`,
              { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
            if (!response.ok) return { complete: false };
            commits = await response.json();
          } catch {
            return { complete: false };
          }
          if (!Array.isArray(commits)) return { complete: false };
          for (const commit of commits) {
            if (typeof commit.commit?.message === "string") messages.push(commit.commit.message);
          }
          if (commits.length < COMMIT_PAGE_SIZE) return { complete: true, messages };
        }
        return { complete: false };
      },

      async defaultBranch(): Promise<string | null> {
        try {
          const response = await githubFetch(repositoryUrl, { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
          if (!response.ok) return null;
          const body = await response.json() as { default_branch?: unknown; archived?: unknown };
          if (body.archived === true) return null;
          return typeof body.default_branch === "string" ? body.default_branch : null;
        } catch {
          return null;
        }
      },

      async listFileNames(): Promise<string[] | null> {
        try {
          const response = await githubFetch(contentsUrl, { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
          return await directoryFileNames(response);
        } catch {
          return null;
        }
      },

      release: () => lease.release(),
    };
  };
}
