// Admission of a write from a file-less window to one destination the person has
// enabled (WP-589 Д19, DRR-Д19). The window's agent only proposes a destination;
// this module decides. First slice of destinations: the person's inbox file, the
// inbox of one work product, a note in the memory repository.
//
// Identity, destination snapshot and admitted result are created only by the
// factories below and recognised by identity (WeakSet), so a caller cannot hand
// over a hand-built object. The storing call (intake-write.ts) accepts only an AdmittedIntake
// that was consumed once (consumeAdmittedIntake), in the same request handler: a WeakSet
// does not survive a queue, RPC or another isolate.

import { verifyJwtLocally } from "../auth.js";
import { normalizeRepositoryPath } from "../repository-path.js";
import { screenIntake, type IntakeFinding } from "./intake-screen.js";

export type DestinationKind = "inbox" | "wp_inbox" | "memory_note";

export interface VerifiedOwner {
  readonly accountId: string;
}

export interface EnabledDestination {
  readonly kind: DestinationKind;
  readonly source: string;
  /** Exact file for "inbox" and "wp_inbox" (one work product per entry); not used for "memory_note". */
  readonly path?: string;
  readonly enabled: boolean;
}

export interface DestinationSnapshot {
  readonly ownerAccountId: string;
  readonly revision: string;
  readonly entries: readonly EnabledDestination[];
}

export interface AdmittedIntake {
  /** The storing call writes only into this person's repository and re-checks the snapshot revision. */
  readonly ownerAccountId: string;
  readonly kind: DestinationKind;
  readonly source: string;
  readonly path: string;
  readonly text: string;
  readonly snapshotRevision: string;
}

export type IntakeDenyReason =
  | "invalid_request"
  | "untrusted_identity"
  | "untrusted_snapshot"
  | "snapshot_owner_mismatch"
  | "unknown_kind"
  | "non_canonical_path"
  | "path_shape"
  | "not_enabled";

export type IntakeReview =
  | { readonly kind: "admitted"; readonly intake: AdmittedIntake }
  | { readonly kind: "denied"; readonly reason: IntakeDenyReason }
  /** `inPath`: the finding is in the file name the window chose, not in the text. */
  | { readonly kind: "quarantine"; readonly findings: readonly IntakeFinding[]; readonly truncated: boolean; readonly inPath: boolean }
  | { readonly kind: "too_large" };

const KINDS: ReadonlySet<string> = new Set<DestinationKind>(["inbox", "wp_inbox", "memory_note"]);
const PATH_KINDS: ReadonlySet<DestinationKind> = new Set<DestinationKind>(["inbox", "wp_inbox"]);
const WP_INBOX = /^inbox\/WP-[1-9][0-9]{0,5}\/INBOX\.md$/;
// No control, format (direction marks) or line/paragraph separator characters, no leading dot or space;
// the file name must fit 255 bytes (Linux limit).
const MEMORY_NOTE = /^notes\/[^./\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}][^/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{0,240}\.md$/u;
const MAX_FILE_NAME_BYTES = 255;

const owners = new WeakSet<object>();
const snapshots = new WeakSet<object>();
const admitted = new WeakSet<object>();
const consumed = new WeakSet<object>();

export class InvalidDestinationSnapshot extends Error {}

/** Thrown for a value that is not an unconsumed result of reviewIntake. */
export class IntakeNotAdmitted extends Error {}

/** The only way to obtain a VerifiedOwner: the sign-in token is verified here, its subject is the account. */
export async function verifyOwner(oryUrl: string, token: string): Promise<VerifiedOwner | null> {
  const accountId = await verifyJwtLocally(oryUrl, token);
  if (!accountId) return null;
  const owner = Object.freeze({ accountId });
  owners.add(owner);
  return owner;
}

/** False for a path the normalizer rejects (empty, absolute, backslash, escaping the root) or rewrites. */
function canonical(path: string): boolean {
  try {
    return normalizeRepositoryPath(path) === path;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

function hasFixedShape(kind: DestinationKind, path: string): boolean {
  if (kind === "wp_inbox") return WP_INBOX.test(path);
  if (kind === "memory_note") {
    return MEMORY_NOTE.test(path) && new TextEncoder().encode(path.slice("notes/".length)).length <= MAX_FILE_NAME_BYTES;
  }
  return !path.split("/").some(segment => segment.startsWith("."));
}

/**
 * The one rule for a list entry, shared by the snapshot and by the store before it writes.
 * Copies each field once, then validates the copy: what was checked is exactly what is kept.
 */
export function validateDestinationEntry(entry: unknown): EnabledDestination {
  if (typeof entry !== "object" || entry === null) {
    throw new InvalidDestinationSnapshot("Destination entry must be an object");
  }
  const { kind, source, path, enabled } = entry as Record<string, unknown>;
  if (typeof kind !== "string" || !KINDS.has(kind) || typeof source !== "string" || !source || typeof enabled !== "boolean") {
    throw new InvalidDestinationSnapshot("Destination entry needs a known kind, a source and a boolean enabled");
  }
  const destination = kind as DestinationKind;
  if (!PATH_KINDS.has(destination)) return Object.freeze({ kind: destination, source, enabled });
  if (typeof path !== "string" || !canonical(path) || !hasFixedShape(destination, path)) {
    throw new InvalidDestinationSnapshot("Inbox and work product inbox entries need one canonical file path");
  }
  return Object.freeze({ kind: destination, source, path, enabled });
}

/**
 * The inbox destination equal to the quick-notes consent (note_inbox), with the path in canonical
 * form (the file quick notes really write to: "./inbox/n.md" → "inbox/n.md"); null when that path
 * does not fit the destination rule, so the new tool must not admit the inbox at all.
 */
export function inboxDestinationFromNoteInbox(inbox: { source: string; path: string; enabled: boolean }): EnabledDestination | null {
  let path: string;
  try {
    path = normalizeRepositoryPath(inbox.path);
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
  try {
    return validateDestinationEntry({ kind: "inbox", source: inbox.source, path, enabled: inbox.enabled });
  } catch (error) {
    if (error instanceof InvalidDestinationSnapshot) return null;
    throw error;
  }
}

/** Built only from the person's stored list of enabled destinations. */
export function createDestinationSnapshot(
  owner: VerifiedOwner,
  revision: string,
  entries: readonly EnabledDestination[],
): DestinationSnapshot {
  if (!owners.has(owner)) throw new InvalidDestinationSnapshot("Snapshot owner is not a verified identity");
  if (typeof revision !== "string" || !revision) throw new InvalidDestinationSnapshot("Snapshot needs a string revision");
  if (!Array.isArray(entries)) throw new InvalidDestinationSnapshot("Snapshot entries must be a list");
  const copies = (entries as readonly unknown[]).map(validateDestinationEntry);
  const snapshot = Object.freeze({ ownerAccountId: owner.accountId, revision, entries: Object.freeze(copies) });
  snapshots.add(snapshot);
  return snapshot;
}

function admitDestination(
  request: { kind: string; source: string; path: string },
  snapshot: DestinationSnapshot,
): IntakeDenyReason | null {
  if (!KINDS.has(request.kind)) return "unknown_kind";
  const kind = request.kind as DestinationKind;
  if (!canonical(request.path)) return "non_canonical_path";
  if (!hasFixedShape(kind, request.path)) return "path_shape";
  const enabled = snapshot.entries.some(entry =>
    entry.enabled === true && entry.kind === kind && entry.source === request.source &&
    (!PATH_KINDS.has(kind) || entry.path === request.path));
  return enabled ? null : "not_enabled";
}

/** The single check a storing call runs: destination admission first, then the content screen. */
export function reviewIntake(
  request: { kind: string; source: string; path: string; text: string },
  snapshot: DestinationSnapshot,
  owner: VerifiedOwner,
): IntakeReview {
  // Each field is read once, so a getter cannot show one value to the checks and another to the result.
  const fields = request as Record<string, unknown> | null;
  if (typeof fields !== "object" || fields === null) return { kind: "denied", reason: "invalid_request" };
  const { kind, source, path, text } = fields;
  if (typeof kind !== "string" || typeof source !== "string" || typeof path !== "string" || typeof text !== "string") {
    return { kind: "denied", reason: "invalid_request" };
  }
  if (!owners.has(owner)) return { kind: "denied", reason: "untrusted_identity" };
  if (!snapshots.has(snapshot)) return { kind: "denied", reason: "untrusted_snapshot" };
  if (snapshot.ownerAccountId !== owner.accountId) return { kind: "denied", reason: "snapshot_owner_mismatch" };
  const denied = admitDestination({ kind, source, path }, snapshot);
  if (denied) return { kind: "denied", reason: denied };
  const pathScreen = screenIntake(path);
  if (pathScreen.verdict === "quarantine") {
    return { kind: "quarantine", findings: pathScreen.findings, truncated: pathScreen.truncated, inPath: true };
  }
  const screen = screenIntake(text);
  if (screen.verdict === "too_large") return { kind: "too_large" };
  if (screen.verdict === "quarantine") {
    return { kind: "quarantine", findings: screen.findings, truncated: screen.truncated, inPath: false };
  }
  const intake = Object.freeze({
    ownerAccountId: owner.accountId,
    kind: kind as DestinationKind,
    source,
    path,
    text,
    snapshotRevision: snapshot.revision,
  });
  admitted.add(intake);
  return { kind: "admitted", intake };
}

/** True only for an identity issued by verifyOwner in this process. */
export function isVerifiedOwner(value: unknown): value is VerifiedOwner {
  return typeof value === "object" && value !== null && owners.has(value);
}

/** For the storing call: true only for a result produced by reviewIntake in this process. */
export function isAdmittedIntake(value: unknown): value is AdmittedIntake {
  return typeof value === "object" && value !== null && admitted.has(value);
}

/**
 * Takes an admitted result out of the admitted set, so one admission leads to at most one store.
 * A second consume of the same object, or of anything reviewIntake did not admit, throws.
 */
export function consumeAdmittedIntake(value: unknown): AdmittedIntake {
  if (typeof value !== "object" || value === null || !admitted.has(value)) {
    throw new IntakeNotAdmitted("Intake is not admitted or was already consumed");
  }
  admitted.delete(value);
  consumed.add(value);
  return value as AdmittedIntake;
}

/** For the storing call only: true once for a consumed intake, false for anything else or a second time. */
export function spendConsumedIntake(value: unknown): value is AdmittedIntake {
  if (typeof value !== "object" || value === null || !consumed.has(value)) return false;
  consumed.delete(value);
  return true;
}
