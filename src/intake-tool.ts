// MCP entry for intake writes from file-less windows (WP-589 D18 stage 2, decision D19): the
// "intake" tool with actions destinations / enable / disable / write / confirm / status / undo.
// enable / disable change the person's own list of destinations (the person's action, never the
// agent's own decision); enabling checks the platform can write there, switching off never does.
// OFF by default: it is
// listed and served only when INTAKE_WRITE_ENABLED is "1" AND the signed-in account is in
// INTAKE_WRITE_ACCOUNTS (the DRR allows nobody but the pilot on fictional data until review).
// Quick notes (write mode note/note_undo) do not go through here yet. Kept out of index.ts so it
// can be tested with fakes.

import {
  consumeAdmittedIntake, inboxDestinationFromNoteInbox, InvalidDestinationSnapshot, reviewIntake, validateDestinationEntry,
  type DestinationSnapshot, type EnabledDestination, type VerifiedOwner,
} from "./layers/intake-destinations.js";
import type { IntakeFinding } from "./layers/intake-screen.js";
import {
  INTAKE_MAX_TEXT_CHARS, isIntakeRoute, isRequestId, readIntakeOperation, storeAdmittedIntake, undoIntake, wpCardState,
  type IntakeDependencies, type IntakeJournal, type IntakeResult, type IntakeRoute,
} from "./layers/intake-write.js";
import { validateOperationId, type NoteFileAccess, type NoteTargetRef } from "./layers/notes.js";
import { secretsEqual } from "./auth.js";

export const INTAKE_TOOL_NAME = "intake";
const ACTIONS = ["destinations", "enable", "disable", "write", "confirm", "status", "undo"] as const;
type IntakeAction = typeof ACTIONS[number];
const SETTING_ACTIONS: ReadonlySet<IntakeAction> = new Set<IntakeAction>(["destinations", "enable", "disable"]);

export const INTAKE_TOOL = {
  name: INTAKE_TOOL_NAME,
  description: "Write a short text from this window into a destination the person enabled for the platform (WP-589 D19, test stage). " +
    "action:'destinations' — the enabled destinations (kind inbox | wp_inbox | memory_note, source, path). " +
    "action:'enable' / 'disable' — kind, source, path: only when the person asks to switch a destination on or off; enabling checks " +
    "the platform can write there (the inbox follows the quick-notes inbox, note_inbox: enable that one first). action:'write' — operation_id, " +
    "kind, source, path (exactly as listed), text; the platform checks the destination and screens the text for secrets and personal data " +
    "before anything is stored (outcome quarantine: nothing saved, tell the person why). A write usually answers confirmation_required " +
    "(an inbox write the platform knows was typed by hand in full goes through at once): show the person the text and the destination, " +
    "and only if they agree repeat the same call with " +
    "action:'confirm'. Never confirm on your own. A repeat with the same operation_id never writes twice; outcome unknown means the write may " +
    "or may not have landed — tell the person to check, do not resend. action:'status' / 'undo' — by operation_id. memory_note is not " +
    "available yet.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS] },
      operation_id: { type: "string", minLength: 1, maxLength: 128, description: "write/confirm/status/undo. One id per logical write, the same on every retry and on the confirming call." },
      kind: { type: "string", enum: ["inbox", "wp_inbox", "memory_note"], description: "write/confirm/enable/disable. Destination kind." },
      source: { type: "string", description: "write/confirm/enable/disable. Destination source (a connected source)." },
      path: { type: "string", description: "write/confirm/enable/disable. Destination path: the inbox file, or inbox/WP-<N>/INBOX.md; not used for memory_note." },
      text: { type: "string", description: `write/confirm. The text as the person said it (up to ${INTAKE_MAX_TEXT_CHARS} characters); the confirming call sends the same text.` },
      client_request_id: { type: "string", description: "write/confirm. Optional id of the calling client's own request (letters, digits, : . _ -)." },
      time_zone: { type: "string", description: "write/confirm. IANA zone for the time shown in the file; default Europe/Moscow." },
    },
    required: ["action"],
  },
} as const;

export interface IntakeToolEnv {
  INTAKE_WRITE_ENABLED?: string;
  /** WP-560 F19: the gateway's own credential; only a request presenting it may name the route. */
  LEARNER_TOOLS_GATEWAY_SECRET?: string;
  /** Comma-separated sign-in account ids allowed to use the tool while it is tested. */
  INTAKE_WRITE_ACCOUNTS?: string;
}

/** Both switches: the flag is exactly "1" and the account is listed. */
export function intakeWriteEnabled(env: IntakeToolEnv, accountId: string | null | undefined): boolean {
  if (env.INTAKE_WRITE_ENABLED !== "1" || !accountId) return false;
  return (env.INTAKE_WRITE_ACCOUNTS ?? "").split(",").map(id => id.trim()).filter(Boolean).includes(accountId);
}

/** Header carrying the gateway's own credential (the same one the learner tools accept). */
export const GATEWAY_AUTH_HEADER = "X-IWE-Service-Auth";
/** Header the gateway sets to the client the text came from: window | bot | voice | siri. */
export const CLIENT_ROUTE_HEADER = "X-IWE-Client-Route";
/**
 * Header the gateway sets to "1" when the assistant window's program attested that the text is,
 * unchanged, everything the person typed by hand after an explicit "входящие:" label (pilot 15.12).
 * The gateway drops any incoming copy and sets it itself, only for the verified window client.
 */
export const TYPED_VERBATIM_HEADER = "X-IWE-Typed-Verbatim";

function presentsGatewaySecret(env: IntakeToolEnv, headers: Headers): boolean {
  const presented = headers.get(GATEWAY_AUTH_HEADER);
  return Boolean(presented && env.LEARNER_TOOLS_GATEWAY_SECRET && secretsEqual(presented, env.LEARNER_TOOLS_GATEWAY_SECRET));
}

/**
 * The entry route, or null when unknown. A window agent must not be able to claim "siri", so the
 * route is never taken from tool arguments, only from the gateway's header, and only when the
 * request presents the gateway's OWN credential (not another platform service's); otherwise null.
 */
export function gatewayClientRoute(env: IntakeToolEnv, headers: Headers): IntakeRoute | null {
  if (!presentsGatewaySecret(env, headers)) return null;
  const route = headers.get(CLIENT_ROUTE_HEADER);
  return isIntakeRoute(route) ? route : null;
}

/** True only for exactly "1" on a request presenting the gateway's own credential; anything else is false. */
export function gatewayTypedVerbatim(env: IntakeToolEnv, headers: Headers): boolean {
  return presentsGatewaySecret(env, headers) && headers.get(TYPED_VERBATIM_HEADER) === "1";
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
  /** Saves one entry of the person's list (enable or switch off); returns the new revision. */
  setDestination(owner: VerifiedOwner, entry: EnabledDestination): Promise<string>;
  /** Whether the platform can really write to the target (the check note_inbox runs before enabling). */
  checkWritable(target: NoteTargetRef): Promise<{ ready: boolean; checks: Record<string, unknown> }>;
  /** The signed-in person's quick-notes consent (note_inbox), or null. */
  readNoteInbox(): Promise<{ source: string; path: string; enabled: boolean } | null>;
  openJournal(owner: VerifiedOwner): IntakeJournal;
  openFile(target: NoteTargetRef): Promise<NoteFileAccess | null>;
  /** The same write-scope check personal_write gets, on the destination; null = allowed. */
  authorizeWrite(target: NoteTargetRef): Promise<unknown | null>;
  /** The gateway's X-Request-Id, when it is a well-formed id. */
  gatewayRequestId: string | null;
  /** From gatewayClientRoute: null unless the gateway, with its own credential, named it. */
  clientRoute: IntakeRoute | null;
  /** From gatewayTypedVerbatim: false unless the gateway, with its own credential, attested it. */
  typedVerbatim: boolean;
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
  if (!SETTING_ACTIONS.has(action) && !validateOperationId(args.operation_id)) {
    return { kind: "invalid", message: "operation_id обязателен: 1–128 знаков из букв, цифр и : . _ -" };
  }
  const invalid = action === "write" || action === "confirm" ? writeArgumentsError(args)
    : action === "enable" || action === "disable" ? settingArgumentsError(args) : null;
  if (invalid) return { kind: "invalid", message: invalid };

  // The identity reviewIntake trusts must be the account the guard signed in, from the same token.
  const owner = await tool.verifyOwner();
  if (!owner || owner.accountId !== tool.principalAccountId) return { kind: "denied", denyResponse: UNVERIFIED };

  switch (action) {
    case "destinations":
      return listDestinations(tool, owner);
    case "enable":
    case "disable":
      return changeDestination(args, tool, owner, action === "enable");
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
  // The route is the gateway's statement, never the caller's (a window could claim "siri").
  if (args.route !== undefined) return "route не передаётся: маршрут ставит шлюз платформы.";
  // Same for the hand-typed attestation: a model must not be able to claim it.
  if (args.typed_verbatim !== undefined || args.typedVerbatim !== undefined) {
    return "typed_verbatim не передаётся: признак ручного набора ставит шлюз платформы.";
  }
  if (args.client_request_id !== undefined && !isRequestId(args.client_request_id)) {
    return "client_request_id: 1–128 знаков из букв, цифр и : . _ -";
  }
  if (args.time_zone !== undefined && typeof args.time_zone !== "string") return "time_zone должен быть строкой IANA.";
  return null;
}

function settingArgumentsError(args: Record<string, unknown>): string | null {
  if (typeof args.kind !== "string") return "kind обязателен (строка).";
  if (typeof args.source !== "string") return "source обязателен (строка).";
  if (args.kind !== "memory_note" && typeof args.path !== "string") return "path обязателен (строка).";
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

const SETTING_MESSAGES = {
  kind_not_available: "Заметки памяти пока нельзя включить: ждёт решения о праве записи в репозиторий памяти (РП-73).",
  note_inbox_mismatch: "Входящие следуют ящику быстрых заметок: сначала включите этот файл через note_inbox (action: 'set').",
  not_ready: "Платформа не может писать в это место (источник не подключён или нет права записи) — не включено.",
  wp_card_missing: "У этого РП нет карточки (inbox/WP-N/WP-N.md) в этом источнике — входящие закрытого или незаведённого РП не включаются.",
} as const;

const INBOX_OFF_NOTE = " Входящие следуют ящику быстрых заметок: если снова сохранить его через note_inbox, место включится опять.";

function refusal(outcome: keyof typeof SETTING_MESSAGES, destination: object, extra: object = {}): IntakeToolResponse {
  return { kind: "ok", payload: { success: false, outcome, destination, ...extra, message: SETTING_MESSAGES[outcome] } };
}

/** Why enabling this entry is refused, or null; switching off never comes here. */
async function enableRefusal(entry: EnabledDestination, tool: IntakeToolContext): Promise<IntakeToolResponse | null> {
  const destination = { kind: entry.kind, source: entry.source, path: entry.path ?? "" };
  if (entry.kind === "memory_note") return refusal("kind_not_available", destination);
  // validateDestinationEntry guarantees a path for the inbox kinds.
  const target = { source: entry.source, path: entry.path as string };
  if (entry.kind === "inbox") {
    // "note_inbox wins": an inbox the quick-notes consent does not point at could never be written.
    const quick = await tool.readNoteInbox();
    const mirror = quick ? inboxDestinationFromNoteInbox(quick) : null;
    if (!mirror?.enabled || mirror.source !== target.source || mirror.path !== target.path) return refusal("note_inbox_mismatch", destination);
  }
  const denied = await tool.authorizeWrite(target);
  if (denied) return { kind: "denied", denyResponse: denied };
  const readiness = await tool.checkWritable(target);
  if (!readiness.ready) return refusal("not_ready", destination, { checks: readiness.checks });
  if (entry.kind === "wp_inbox") {
    const card = await wpCardState(tool.openFile, target.source, target.path);
    if (card === "missing") return refusal("wp_card_missing", destination);
    if (card === "unavailable") return refusal("not_ready", destination, { checks: { ...readiness.checks, card_readable: false } });
  }
  return null;
}

async function changeDestination(
  args: Record<string, unknown>, tool: IntakeToolContext, owner: VerifiedOwner, enabled: boolean,
): Promise<IntakeToolResponse> {
  let entry: EnabledDestination;
  try {
    entry = validateDestinationEntry({ kind: args.kind, source: args.source, path: args.kind === "memory_note" ? undefined : args.path, enabled });
  } catch (error) {
    if (!(error instanceof InvalidDestinationSnapshot)) throw error;
    return { kind: "invalid", message: "Место не подходит: kind inbox | wp_inbox | memory_note; путь — канонический файл (inbox/WP-<N>/INBOX.md для входящих РП), без папок с точкой." };
  }
  if (enabled) {
    const refused = await enableRefusal(entry, tool);
    if (refused) return refused;
  }
  const revision = await tool.setDestination(owner, entry);
  return { kind: "ok", payload: {
    success: true, outcome: "ok", destination: { kind: entry.kind, source: entry.source, path: entry.path ?? "" }, enabled, revision,
    message: enabled ? "Место включено для записи платформой."
      : `Место выключено: платформа больше не пишет туда.${entry.kind === "inbox" ? INBOX_OFF_NOTE : ""}`,
  } };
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
    route: tool.clientRoute,
    typedVerbatim: tool.typedVerbatim,
    confirming,
    clientRequestId: (args.client_request_id as string | undefined) ?? null,
    gatewayRequestId: tool.gatewayRequestId,
    timeZone: args.time_zone as string | undefined,
  }));
}
