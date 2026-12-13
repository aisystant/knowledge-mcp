// MCP entry for intake writes from file-less windows (WP-589 D18 stage 2, decision D19): the
// "intake" tool with actions destinations / write / confirm / status / undo. OFF by default: it is
// listed and served only when INTAKE_WRITE_ENABLED is "1" AND the signed-in account is in
// INTAKE_WRITE_ACCOUNTS (the DRR allows nobody but the pilot on fictional data until review).
// Quick notes (write mode note/note_undo) do not go through here yet. Kept out of index.ts so it
// can be tested with fakes.

import {
  consumeAdmittedIntake, reviewIntake, type DestinationSnapshot, type VerifiedOwner,
} from "./layers/intake-destinations.js";
import type { IntakeFinding } from "./layers/intake-screen.js";
import {
  INTAKE_MAX_TEXT_CHARS, INTAKE_ROUTES, isIntakeRoute, isRequestId, readIntakeOperation, storeAdmittedIntake, undoIntake,
  type IntakeDependencies, type IntakeJournal, type IntakeResult, type IntakeRoute,
} from "./layers/intake-write.js";
import { validateOperationId, type NoteFileAccess, type NoteTargetRef } from "./layers/notes.js";

export const INTAKE_TOOL_NAME = "intake";
const ACTIONS = ["destinations", "write", "confirm", "status", "undo"] as const;
type IntakeAction = typeof ACTIONS[number];

export const INTAKE_TOOL = {
  name: INTAKE_TOOL_NAME,
  description: "Write a short text from this window into a destination the person enabled for the platform (WP-589 D19, test stage). " +
    "action:'destinations' — the enabled destinations (kind inbox | wp_inbox | memory_note, source, path). action:'write' — operation_id, " +
    "kind, source, path (exactly as listed), text; the platform checks the destination and screens the text for secrets and personal data " +
    "before anything is stored (outcome quarantine: nothing saved, tell the person why). An inbox write happens at once; any other destination " +
    "answers confirmation_required: show the person the text and the destination, and only if they agree repeat the same call with " +
    "action:'confirm'. Never confirm on your own. A repeat with the same operation_id never writes twice; outcome unknown means the write may " +
    "or may not have landed — tell the person to check, do not resend. action:'status' / 'undo' — by operation_id. memory_note is not " +
    "available yet.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS] },
      operation_id: { type: "string", minLength: 1, maxLength: 128, description: "write/confirm/status/undo. One id per logical write, the same on every retry and on the confirming call." },
      kind: { type: "string", enum: ["inbox", "wp_inbox", "memory_note"], description: "write/confirm. Destination kind from action:'destinations'." },
      source: { type: "string", description: "write/confirm. Destination source from action:'destinations'." },
      path: { type: "string", description: "write/confirm. Destination path from action:'destinations'." },
      text: { type: "string", description: `write/confirm. The text as the person said it (up to ${INTAKE_MAX_TEXT_CHARS} characters); the confirming call sends the same text.` },
      route: { type: "string", enum: [...INTAKE_ROUTES], description: "write/confirm. How the text came in; default window." },
      client_request_id: { type: "string", description: "write/confirm. Optional id of the calling client's own request (letters, digits, : . _ -)." },
      time_zone: { type: "string", description: "write/confirm. IANA zone for the time shown in the file; default Europe/Moscow." },
    },
    required: ["action"],
  },
} as const;

export interface IntakeToolEnv {
  INTAKE_WRITE_ENABLED?: string;
  /** Comma-separated sign-in account ids allowed to use the tool while it is tested. */
  INTAKE_WRITE_ACCOUNTS?: string;
}

/** Both switches: the flag is exactly "1" and the account is listed. */
export function intakeWriteEnabled(env: IntakeToolEnv, accountId: string | null | undefined): boolean {
  if (env.INTAKE_WRITE_ENABLED !== "1" || !accountId) return false;
  return (env.INTAKE_WRITE_ACCOUNTS ?? "").split(",").map(id => id.trim()).filter(Boolean).includes(accountId);
}

export type IntakeToolResponse =
  | { kind: "ok"; payload: unknown }
  | { kind: "invalid"; message: string }
  | { kind: "denied"; denyResponse: unknown };

export interface IntakeToolContext {
  /** Account the request's sign-in was verified for (the private-tool guard). */
  principalAccountId: string;
  /** Issues the identity reviewIntake accepts, from the same sign-in token; null if it does not verify. */
  verifyOwner(): Promise<VerifiedOwner | null>;
  loadSnapshot(owner: VerifiedOwner): Promise<DestinationSnapshot>;
  openJournal(owner: VerifiedOwner): IntakeJournal;
  openFile(target: NoteTargetRef): Promise<NoteFileAccess | null>;
  /** The same write-scope check personal_write gets, on the destination; null = allowed. */
  authorizeWrite(target: NoteTargetRef): Promise<unknown | null>;
  /** The gateway's X-Request-Id, when it is a well-formed id. */
  gatewayRequestId: string | null;
  now(): Date;
  newLeaseToken(): string;
}

const UNVERIFIED = { code: -32001, message: "unauthenticated", data: { reason: "intake_identity_mismatch", attempted_tool: INTAKE_TOOL_NAME } };

function isAction(value: unknown): value is IntakeAction {
  return typeof value === "string" && (ACTIONS as readonly string[]).includes(value);
}

export async function handleIntakeToolCall(args: Record<string, unknown>, tool: IntakeToolContext): Promise<IntakeToolResponse> {
  // Only known values reach the log: never text, ids, sources or paths.
  const action = isAction(args.action) ? args.action : "other";
  console.info(JSON.stringify({ event: "intake_tool_start", action }));
  const response = await dispatch(action, args, tool);
  const outcome = response.kind === "ok" ? String((response.payload as { outcome?: unknown }).outcome ?? "ok") : response.kind;
  console.info(JSON.stringify({ event: "intake_tool", action, outcome }));
  return response;
}

async function dispatch(action: IntakeAction | "other", args: Record<string, unknown>, tool: IntakeToolContext): Promise<IntakeToolResponse> {
  if (action === "other") return { kind: "invalid", message: `action: ${ACTIONS.join(", ")}.` };
  if (action !== "destinations" && !validateOperationId(args.operation_id)) {
    return { kind: "invalid", message: "operation_id обязателен: 1–128 знаков из букв, цифр и : . _ -" };
  }
  const invalid = action === "write" || action === "confirm" ? writeArgumentsError(args) : null;
  if (invalid) return { kind: "invalid", message: invalid };

  // The identity reviewIntake trusts must be the account the guard signed in, from the same token.
  const owner = await tool.verifyOwner();
  if (!owner || owner.accountId !== tool.principalAccountId) return { kind: "denied", denyResponse: UNVERIFIED };

  switch (action) {
    case "destinations":
      return listDestinations(tool, owner);
    case "write":
    case "confirm":
      return write(args, tool, owner, action === "confirm");
    case "status":
      return { kind: "ok", payload: await readIntakeOperation(dependencies(tool, owner), { owner, operationId: args.operation_id as string }) };
    case "undo":
      return fromResult(await undoIntake(dependencies(tool, owner), { owner, operationId: args.operation_id as string }));
  }
}

function writeArgumentsError(args: Record<string, unknown>): string | null {
  for (const name of ["kind", "source", "path", "text"] as const) {
    if (typeof args[name] !== "string") return `${name} обязателен (строка).`;
  }
  if ((args.text as string).length > INTAKE_MAX_TEXT_CHARS) return `Текст длиннее ${INTAKE_MAX_TEXT_CHARS} знаков.`;
  if (args.route !== undefined && !isIntakeRoute(args.route)) return `route: ${INTAKE_ROUTES.join(", ")} или не передавать.`;
  if (args.client_request_id !== undefined && !isRequestId(args.client_request_id)) {
    return "client_request_id: 1–128 знаков из букв, цифр и : . _ -";
  }
  if (args.time_zone !== undefined && typeof args.time_zone !== "string") return "time_zone должен быть строкой IANA.";
  return null;
}

function dependencies(tool: IntakeToolContext, owner: VerifiedOwner): IntakeDependencies {
  return {
    journal: tool.openJournal(owner), openFile: tool.openFile, authorize: tool.authorizeWrite,
    now: tool.now, newLeaseToken: tool.newLeaseToken,
  };
}

/** A scope denial is an auth error, not a payload. */
function fromResult(result: IntakeResult): IntakeToolResponse {
  return result.outcome === "scope_denied" ? { kind: "denied", denyResponse: result.deny } : { kind: "ok", payload: result };
}

async function listDestinations(tool: IntakeToolContext, owner: VerifiedOwner): Promise<IntakeToolResponse> {
  const snapshot = await tool.loadSnapshot(owner);
  const destinations = snapshot.entries.filter(entry => entry.enabled)
    .map(entry => ({ kind: entry.kind, source: entry.source, path: entry.path ?? "" }));
  return { kind: "ok", payload: { outcome: "ok", revision: snapshot.revision, destinations } };
}

function quarantinePayload(findings: readonly IntakeFinding[], truncated: boolean, inPath: boolean) {
  return {
    success: false, outcome: "quarantine", findings, truncated, in_path: inPath,
    message: inPath
      ? "Не записано: в имени файла похоже на секрет или личные данные."
      : "Не записано: в тексте похоже на секрет или личные данные (номера строк и виды — в findings). Уберите их и повторите.",
  };
}

async function write(args: Record<string, unknown>, tool: IntakeToolContext, owner: VerifiedOwner, confirming: boolean): Promise<IntakeToolResponse> {
  const operationId = args.operation_id as string;
  const snapshot = await tool.loadSnapshot(owner);
  const review = reviewIntake(
    { kind: args.kind as string, source: args.source as string, path: args.path as string, text: args.text as string }, snapshot, owner);
  // Refusals before any storing: nothing reaches the journal, so nothing of the text leaves a trace.
  switch (review.kind) {
    case "denied":
      return { kind: "ok", payload: { success: false, outcome: "not_admitted", operation_id: operationId, reason: review.reason,
        message: review.reason === "not_enabled" ? "Это место не включено человеком для записи платформой." : "Место записи не допущено." } };
    case "quarantine":
      return { kind: "ok", payload: { operation_id: operationId, ...quarantinePayload(review.findings, review.truncated, review.inPath) } };
    case "too_large":
      return { kind: "ok", payload: { success: false, outcome: "too_large", operation_id: operationId, message: "Текст слишком большой." } };
  }
  return fromResult(await storeAdmittedIntake(dependencies(tool, owner), {
    intake: consumeAdmittedIntake(review.intake),
    owner,
    operationId,
    route: (args.route as IntakeRoute | undefined) ?? "window",
    confirming,
    clientRequestId: (args.client_request_id as string | undefined) ?? null,
    gatewayRequestId: tool.gatewayRequestId,
    timeZone: args.time_zone as string | undefined,
  }));
}
