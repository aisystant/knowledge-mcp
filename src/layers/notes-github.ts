// GitHub file access for quick notes (WP-262 F4 stage 2).
// Same token path as personal_write: the aisystant-knowledge installation token narrowed to
// one repository, or a team lease for "owner/repo" sources (repositoryToken).

import { isClosedToPlatform } from "./platform-closed.js";
import { encodeGitHubContentsPath, githubBranchApiUrl, githubCommitsApiUrl, githubContentsApiUrl, resolveSourcePath } from "../repository-path.js";
import type { NoteCommitScan, NoteFileAccess, NoteFileRead, NotePutResult, NoteTargetRef } from "./notes.js";

/** File access plus the repository's default branch, used by the readiness check.
 *  defaultBranch() is null when the repository cannot be read or takes no writes (archived). */
export interface NoteRepositoryAccess extends NoteFileAccess {
  defaultBranch(): Promise<string | null>;
  /**
   * The entries directly in the target directory at the current commit of `branch` (the branch the
   * caller has checked), with that commit, so the files are read from the same snapshot; null when
   * it cannot be listed in full.
   */
  listFileNames(branch: string): Promise<DirectorySnapshot | null>;
}

/** A file or a link directly in the directory, as the commit's tree records it. */
export interface DirectoryEntry {
  name: string;
  /** Git mode 120000: a link, whatever the contents API would answer for it. */
  link: boolean;
  /** The blob sha in that commit; a read at the commit returns this sha for a regular file. */
  sha: string;
}

export interface DirectorySnapshot {
  /** The commit the list was taken at; pass it to read(). */
  commit: string;
  entries: DirectoryEntry[];
}
import { getInstallationToken, githubAccessRefusal, type PersonalEnv, type UserContext } from "./personal.js";
import { repositoryToken } from "./team-github.js";

const GITHUB_TIMEOUT_MS = 15_000;
const COMMIT_PAGE_SIZE = 100;
const COMMIT_MAX_PAGES = 5;
const COMMIT_SINCE_MARGIN_MS = 10 * 60 * 1000;
const GIT_OBJECT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value.replace(/\s/g, ""));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/** The SHA-1 git object id of a blob with these bytes; a repository with SHA-256 ids is never matched, so its files are not read. */
async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const object = new Uint8Array(head.length + bytes.length);
  object.set(head);
  object.set(bytes, head.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", object));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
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
    if (typeof sha !== "string" || !GIT_OBJECT_SHA.test(sha)) return { kind: "unknown" };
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

/** The object type git records for each mode of a tree entry: files and a link are blobs. */
const TYPE_OF_MODE: ReadonlyMap<unknown, string> = new Map([
  ["100644", "blob"], ["100755", "blob"], ["120000", "blob"], ["040000", "tree"], ["160000", "commit"],
]);
const LINK_MODE = "120000";

/**
 * Files and links of a git tree answer for one directory; null when the list is not certainly complete.
 * The tree records the real type: GitHub's contents API answers for a link to a file as for a file,
 * so the type is taken from here and never from a read. Directories and submodules are not notes.
 */
export async function treeEntries(response: Response): Promise<DirectoryEntry[] | null> {
  // 404 is also GitHub's answer without access, so a missing directory is never read as an empty one.
  if (!response.ok) return null;
  const body = await response.json() as { sha?: unknown; tree?: unknown; truncated?: unknown };
  // A tree answer names its own object; one without it is malformed, never read as an empty directory.
  // This checks the form of the answer only, not that it is about the tree that was asked for.
  if (typeof body.sha !== "string" || !GIT_OBJECT_SHA.test(body.sha) || body.truncated !== false || !Array.isArray(body.tree)) return null;
  const entries: DirectoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of body.tree as unknown[]) {
    if (typeof item !== "object" || item === null) return null;
    const { path: name, mode, type, sha } = item as Record<string, unknown>;
    // A dropped malformed entry could be a note, and the caller would take a partial reading for a full one.
    if (typeof name !== "string" || name.trim().length === 0 || name.includes("/") || name === "." || name === "..") return null;
    if (typeof sha !== "string" || !GIT_OBJECT_SHA.test(sha)) return null;
    // A mode with another object type (a "directory" that is a blob) is not a tree git can hold.
    if (!TYPE_OF_MODE.has(mode) || TYPE_OF_MODE.get(mode) !== type) return null;
    if (seen.has(name)) return null;
    seen.add(name);
    if (type !== "blob") continue;
    entries.push({ name, link: mode === LINK_MODE, sha: sha.toLowerCase() });
  }
  return entries;
}

/**
 * Classify a GitHub contents GET answer for one note file. Only a regular file at the requested path
 * counts. GitHub follows a link to a file and answers as for a file at the requested path, with the
 * linked file's content but the link's own sha (checked live, 21.12.2026): content whose git blob sha
 * differs from the answer's sha is never read as the note, so a link put in place of a note between
 * listing and reading is refused.
 */
export async function classifyNoteRead(body: unknown, fullPath: string): Promise<NoteFileRead> {
  const { type, path, sha, content, encoding } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (type !== "file" || path !== fullPath) return { state: "unavailable" };
  if (typeof sha !== "string" || !GIT_OBJECT_SHA.test(sha)) return { state: "unavailable" };
  // Files over 1 MB come back without inline content (encoding "none"); never treat that as empty.
  if (encoding === "none") return { state: "too_large", sha };
  if (encoding !== "base64" || typeof content !== "string") return { state: "unavailable" };
  const bytes = decodeBase64(content);
  if (await gitBlobSha(bytes) !== sha.toLowerCase()) return { state: "unavailable" };
  // Strict: invalid UTF-8 throws and the BOM is kept, so a write never silently rewrites such a file.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  // Checked on the version read, as the personal layer does (WP-589 F31 slice 2, part 1b). A file
  // over 1 MB is refused above without being read, so it is never shown or written either.
  if (isClosedToPlatform(text)) return { state: "closed", sha };
  return { state: "exists", sha, content: text };
}

function atRef(url: string, ref: string | undefined): string {
  return ref === undefined ? url : `${url}?ref=${encodeURIComponent(ref)}`;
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
      () => getInstallationToken(env, ctx.userId, userSource.githubOwner, userSource.githubRepo))
      .catch(githubAccessRefusal);
    // Notes tell "no confirmed access" apart from "unknown"; a refusal is the former.
    if (!lease || "success" in lease) return null;

    const headers = {
      Authorization: `Bearer ${lease.token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "aisystant-knowledge",
    };
    const contentsUrl = githubContentsApiUrl(userSource.githubOwner, userSource.githubRepo, fullPath);
    const commitsUrl = githubCommitsApiUrl(userSource.githubOwner, userSource.githubRepo, fullPath, COMMIT_PAGE_SIZE);
    const repositoryUrl = `https://api.github.com/repos/${encodeURIComponent(userSource.githubOwner)}/${encodeURIComponent(userSource.githubRepo)}`;

    return {
      async read(ref?: string): Promise<NoteFileRead> {
        let response: Response;
        try {
          response = await githubFetch(atRef(contentsUrl, ref), { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
        } catch {
          return { state: "unavailable" };
        }
        if (response.status === 404) return { state: "missing" };
        if (!response.ok) return { state: "unavailable" };
        try {
          return await classifyNoteRead(await response.json(), fullPath);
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

      async listFileNames(branch: string): Promise<DirectorySnapshot | null> {
        try {
          const head = await githubFetch(githubBranchApiUrl(userSource.githubOwner, userSource.githubRepo, branch),
            { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
          if (!head.ok) return null;
          const commit = ((await head.json()) as { commit?: { sha?: unknown } }).commit?.sha;
          if (typeof commit !== "string" || !GIT_OBJECT_SHA.test(commit)) return null;
          const entries = await treeEntries(await githubFetch(`${repositoryUrl}/git/trees/${commit}:${encodeGitHubContentsPath(fullPath)}`,
            { headers, redirect: "manual", signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) }));
          return entries ? { commit, entries } : null;
        } catch {
          return null;
        }
      },

      release: () => lease.release(),
    };
  };
}
