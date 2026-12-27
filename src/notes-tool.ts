// MCP entry for quick notes (WP-262 F4 stage 2): write modes "note"/"note_undo" and the
// note_inbox tool (get / set / status). Kept out of index.ts so it can be tested with fakes.

import { resolveSourcePath } from "./repository-path.js";
import { hasDotfileSegment } from "./scope.js";
import {
  undoNote, validateOperationId, writeNote,
  type NoteDependencies, type NoteInbox, type NoteResult, type NoteSourceLabel, type NoteStore, type NoteTargetRef,
} from "./layers/notes.js";
import type { NoteRepositoryAccess } from "./layers/notes-github.js";
import type { UserContext } from "./layers/personal.js";

export const NOTE_WRITE_MODES = ["note", "note_undo"] as const;
const SOURCE_LABELS: ReadonlySet<string> = new Set(["голос", "Siri"]);

export type NoteToolResponse =
  | { kind: "ok"; payload: unknown }
  | { kind: "invalid"; message: string }
  | { kind: "denied"; denyResponse: unknown };

export interface NoteToolContext {
  userId: string;
  ctx: UserContext;
  store: NoteStore;
  openFile(target: NoteTargetRef): Promise<NoteRepositoryAccess | null>;
  /** The same write-scope check personal_write gets, on the resolved target; null = allowed. */
  authorizeWrite(target: NoteTargetRef): Promise<unknown | null>;
  now(): Date;
  newLeaseToken(): string;
}

export function isNoteToolCall(toolName: string, args: Record<string, unknown>): boolean {
  return toolName === "note_inbox"
    || (toolName === "write" && (NOTE_WRITE_MODES as readonly unknown[]).includes(args.mode));
}

function logOutcome(action: string, outcome: string): void {
  // No note text, operation id or path: the id can carry a chat id, the path a person's layout.
  console.info(JSON.stringify({ event: "note_tool", action, outcome }));
}

function dependencies(tool: NoteToolContext): NoteDependencies {
  return { store: tool.store, openFile: tool.openFile, authorize: tool.authorizeWrite, now: tool.now, newLeaseToken: tool.newLeaseToken };
}

/** Engine outcome → MCP response; a scope denial is an auth error, not a payload. */
function fromResult(result: NoteResult): NoteToolResponse {
  return result.outcome === "scope_denied" ? { kind: "denied", denyResponse: result.deny } : { kind: "ok", payload: result };
}

const INBOX_ACTIONS: ReadonlySet<unknown> = new Set(["get", "set", "status", "revoke"]);

export async function handleNoteToolCall(
  toolName: string, args: Record<string, unknown>, tool: NoteToolContext,
): Promise<NoteToolResponse> {
  // Only known values reach the log: action and mode come from the caller.
  const action = toolName === "note_inbox"
    ? `inbox_${INBOX_ACTIONS.has(args.action) ? String(args.action) : "other"}`
    : (NOTE_WRITE_MODES as readonly unknown[]).includes(args.mode) ? String(args.mode) : "other";
  console.info(JSON.stringify({ event: "note_tool_start", action }));
  const response = toolName === "note_inbox" ? await handleInbox(args, tool) : await handleWriteMode(args, tool);
  logOutcome(action, response.kind === "ok" ? String((response.payload as { outcome?: unknown }).outcome ?? "ok") : response.kind);
  return response;
}

async function handleWriteMode(args: Record<string, unknown>, tool: NoteToolContext): Promise<NoteToolResponse> {
  if (!validateOperationId(args.operation_id)) {
    return { kind: "invalid", message: "operation_id обязателен: 1–128 знаков из букв, цифр и : . _ -" };
  }
  const operationId = args.operation_id;
  // Checked for both modes: a stray source would also let a window be counted as a team-repo call.
  if (args.source !== undefined || args.path !== undefined || args.content !== undefined) {
    return { kind: "invalid", message: "mode: 'note'/'note_undo' не принимают source, path и content: ящик знает служба (note_inbox)." };
  }

  if (args.mode === "note_undo") {
    return fromResult(await undoNote(dependencies(tool), { userId: tool.userId, operationId }));
  }

  if (typeof args.text !== "string") return { kind: "invalid", message: "mode: 'note' требует text (текст заметки)." };
  if (args.source_label !== undefined && (typeof args.source_label !== "string" || !SOURCE_LABELS.has(args.source_label))) {
    return { kind: "invalid", message: "source_label: «голос», «Siri» или не передавать." };
  }
  if (args.time_zone !== undefined && typeof args.time_zone !== "string") {
    return { kind: "invalid", message: "time_zone должен быть строкой IANA (например Europe/Moscow)." };
  }

  // The engine authorizes the target each write actually goes to (pinned for a repeat).
  return fromResult(await writeNote(dependencies(tool), {
    userId: tool.userId,
    operationId,
    text: args.text,
    sourceLabel: (args.source_label as NoteSourceLabel | undefined) ?? null,
    timeZone: args.time_zone as string | undefined,
  }));
}

async function handleInbox(args: Record<string, unknown>, tool: NoteToolContext): Promise<NoteToolResponse> {
  switch (args.action) {
    case "get":
      return storedInbox(await tool.store.getInbox());
    case "revoke":
      return revokeInbox(tool);
    case "set":
      return setInbox(args, tool);
    case "status":
      return inboxStatus(args, tool);
    default:
      return { kind: "invalid", message: "action: 'get', 'set', 'status' или 'revoke'." };
  }
}

function storedInbox(inbox: NoteInbox | null): NoteToolResponse {
  return { kind: "ok", payload: inbox
    ? { outcome: "ok", configured: true, source: inbox.source, path: inbox.path, enabled: inbox.enabled }
    : { outcome: "ok", configured: false } };
}

/**
 * Withdraws the person's own consent. It takes no target, so it cannot repoint the inbox, and it
 * works after the source is disconnected; the gateway lets it through without a subscription.
 */
async function revokeInbox(tool: NoteToolContext): Promise<NoteToolResponse> {
  const inbox = await tool.store.getInbox();
  if (!inbox?.enabled) return storedInbox(inbox);
  return storedInbox(await tool.store.setInbox({ source: inbox.source, path: inbox.path, enabled: false }));
}

async function setInbox(args: Record<string, unknown>, tool: NoteToolContext): Promise<NoteToolResponse> {
  const { source, path, enabled } = args;
  if (typeof source !== "string" || !tool.ctx.sourceNames.includes(source)) {
    return { kind: "invalid", message: `source должен быть одним из подключённых: ${tool.ctx.sourceNames.join(", ")}` };
  }
  if (typeof path !== "string" || !path.toLowerCase().endsWith(".md")) {
    return { kind: "invalid", message: "path — путь к Markdown-файлу ящика внутри источника (например inbox/fleeting-notes.md)." };
  }
  if (typeof enabled !== "boolean") {
    return { kind: "invalid", message: "enabled обязателен: true — человек включил запись заметок через платформу, false — выключил." };
  }
  const userSource = tool.ctx.sources.find(s => s.source === source);
  let fullPath: string;
  try {
    fullPath = resolveSourcePath(userSource?.pathPrefix ?? "", path).fullPath;
  } catch (err) {
    return { kind: "invalid", message: err instanceof Error ? err.message : "Недопустимый путь." };
  }
  // Same rule the bridge scope check applies to every write, enforced here regardless of
  // SCOPE_GUARD_MODE: notes never go into dot directories (.github/, .claude/, …).
  if (hasDotfileSegment(fullPath)) {
    return { kind: "invalid", message: "Ящик заметок не может лежать в служебной папке (имя начинается с точки)." };
  }
  // Only switching the current inbox off needs no write right (revoking is always allowed);
  // enabling or pointing the inbox anywhere else is checked like a write to that file.
  const current = await tool.store.getInbox();
  const revokeOnly = !enabled && current !== null && current.source === source && current.path === path;
  if (!revokeOnly) {
    const denied = await tool.authorizeWrite({ source, path });
    if (denied) return { kind: "denied", denyResponse: denied };
  }
  // Consent is saved only for a target the service can really write to: a window that finds
  // the inbox not ready must be left exactly where it was, not with a switched-off setting.
  if (enabled) {
    const expected = parseExpected(args);
    if ("invalid" in expected) return { kind: "invalid", message: expected.invalid };
    const { matches, ...readiness } = await checkTarget(tool, { source, path }, expected);
    if (!matches) return { kind: "ok", payload: { outcome: "not_ready", ready: false, ...readiness } };
  }
  const inbox = await tool.store.setInbox({ source, path, enabled });
  return { kind: "ok", payload: { outcome: "ok", configured: true, source: inbox.source, path: inbox.path, enabled: inbox.enabled } };
}

/** What the calling window believes the inbox leads to; every given value must match. */
export interface ExpectedTarget {
  repository?: string;
  branch?: string;
  path?: string;
}

const EXPECTED_ARGUMENTS = ["expected_repository", "expected_branch", "expected_path"] as const;

function parseExpected(args: Record<string, unknown>): ExpectedTarget | { invalid: string } {
  const wrong = EXPECTED_ARGUMENTS.find(name => args[name] !== undefined && typeof args[name] !== "string");
  if (wrong) return { invalid: `${wrong} должен быть строкой.` };
  return {
    repository: args.expected_repository as string | undefined,
    branch: args.expected_branch as string | undefined,
    path: args.expected_path as string | undefined,
  };
}

/**
 * Where a target really leads: write access plus the repository, branch and path behind it.
 * Also used by the intake tool before a person enables a destination (WP-589 D18).
 */
export async function checkTarget(tool: Pick<NoteToolContext, "ctx" | "openFile">, target: NoteTargetRef, expected: ExpectedTarget = {}) {
  const userSource = tool.ctx.sources.find(s => s.source === target.source);
  const connected = userSource !== undefined && tool.ctx.sourceNames.includes(target.source);
  const repository = userSource ? `${userSource.githubOwner}/${userSource.githubRepo}` : null;
  let path: string | null = null;
  let defaultBranch: string | null = null;
  try {
    path = userSource ? resolveSourcePath(userSource.pathPrefix, target.path).fullPath : null;
    const file = connected ? await tool.openFile(target) : null;
    if (file) {
      try {
        defaultBranch = await file.defaultBranch();
      } finally {
        await file.release();
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "note_target_check_failed", error: err instanceof Error ? err.name : "unknown" }));
  }
  // A minted token proves little: the repository must also answer and take writes.
  const writeAccess = defaultBranch !== null;
  const checks = {
    source_connected: connected,
    write_access: writeAccess,
    // GitHub repository names are case-insensitive; branches and paths are not.
    repository_matches: expected.repository === undefined ? null
      : repository?.toLowerCase() === expected.repository.toLowerCase(),
    branch_matches: expected.branch === undefined ? null : defaultBranch === expected.branch,
    path_matches: expected.path === undefined ? null : path === expected.path,
  };
  const matches = connected && writeAccess
    && checks.repository_matches !== false && checks.branch_matches !== false && checks.path_matches !== false;
  return { matches, checks, default_branch: defaultBranch, repository, repository_path: path };
}

/** Readiness for switching a person to platform-written notes; the window only reads the answer. */
async function inboxStatus(args: Record<string, unknown>, tool: NoteToolContext): Promise<NoteToolResponse> {
  const expected = parseExpected(args);
  if ("invalid" in expected) return { kind: "invalid", message: expected.invalid };
  const inbox = await tool.store.getInbox();
  const target = inbox
    ? await checkTarget(tool, { source: inbox.source, path: inbox.path }, expected)
    : null;
  const checks = {
    configured: inbox !== null,
    enabled: inbox?.enabled ?? false,
    ...(target?.checks ?? {
      source_connected: false, write_access: false,
      repository_matches: null, branch_matches: null, path_matches: null,
    }),
  };
  const ready = checks.enabled && target?.matches === true;
  return { kind: "ok", payload: {
    outcome: ready ? "ready" : "not_ready", ready, checks, default_branch: target?.default_branch ?? null,
  } };
}
