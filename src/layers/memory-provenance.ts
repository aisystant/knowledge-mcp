// Wire-format and warning parity with scripts/pd-memory/provenance.py (WP-589 F29 D17).
type SourceValue = string | MemorySource;
export interface MemorySource {
  [key: string]: SourceValue | undefined;
}

const TOKEN = /\s*(?:([{}:,])|"((?:[^"\\]|\\.)*)"|([^\s{}:,"]+))/y;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION = /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d{4}-\d{2}-\d{2}-\d{2,}-[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const WP = /^WP-\d+$/;
const CONTEXT_FIELDS = ["session", "wp"] as const;
const OBSERVATION_FIELDS = ["executor", "role", "method"] as const;

export class InvalidMemorySource extends Error {}

type Token = { punctuation: string } | { text: string };

export function parseMemorySource(value: string): MemorySource {
  const pattern = new RegExp(TOKEN);
  const input = value.trimEnd();
  let end = 0;

  function token(): Token | undefined {
    if (end === input.length) return undefined;
    pattern.lastIndex = end;
    const match = pattern.exec(input);
    if (!match) throw new InvalidMemorySource("Invalid source token");
    end = pattern.lastIndex;
    if (match[1]) return { punctuation: match[1] };
    return { text: match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, "$1") };
  }

  let next = token();
  function take(): Token | undefined {
    const current = next;
    next = token();
    return current;
  }

  function isPunctuation(current: Token | undefined, symbol: string): boolean {
    return current !== undefined && "punctuation" in current && current.punctuation === symbol;
  }

  function parseMap(depth: number): MemorySource {
    if (depth > 32 || !isPunctuation(take(), "{")) {
      throw new InvalidMemorySource("Expected a source map");
    }
    const result: MemorySource = Object.create(null);
    if (isPunctuation(next, "}")) {
      take();
      return result;
    }

    for (;;) {
      const key = take();
      if (!key || !("text" in key) || !KEY.test(key.text) || !isPunctuation(take(), ":") ||
          Object.hasOwn(result, key.text)) {
        throw new InvalidMemorySource("Invalid or duplicate source key");
      }
      if (isPunctuation(next, "{")) {
        result[key.text] = parseMap(depth + 1);
      } else {
        const field = take();
        if (!field || !("text" in field)) throw new InvalidMemorySource("Expected a source value");
        result[key.text] = field.text;
      }
      const separator = take();
      if (isPunctuation(separator, "}")) return result;
      if (!isPunctuation(separator, ",")) throw new InvalidMemorySource("Expected comma or end of source map");
    }
  }

  const source = parseMap(1);
  if (next !== undefined) throw new InvalidMemorySource("Text after the source map");
  return source;
}

function present(value: SourceValue | undefined): boolean {
  return typeof value === "string" ? value.length > 0 : value !== undefined && Object.keys(value).length > 0;
}

function hasText(value: SourceValue | undefined): boolean {
  return typeof value === "string" ? value.trim().length > 0 : value !== undefined;
}

export function isLegacyMemorySource(source: MemorySource): boolean {
  return !["kind", "session", "wp", "context_gaps"].some(key => Object.hasOwn(source, key));
}

export function checkMemorySource(source: MemorySource): string[] {
  const codes: string[] = [];
  if (!present(source.channel)) codes.push("PROV_CHANNEL_MISSING");
  if (!present(source.ref)) codes.push("PROV_REF_MISSING");
  if (source.kind !== "note" && source.kind !== "derived") codes.push("PROV_KIND_INVALID");

  let gaps = source.context_gaps;
  if (typeof gaps === "string") {
    codes.push("PROV_GAPS_INVALID");
    gaps = undefined;
  }
  let hasUnknownContext = false;
  for (const field of CONTEXT_FIELDS) {
    const value = source[field];
    const gap = gaps?.[field];
    const label = "PROV_" + field.toUpperCase();
    if (present(value)) {
      if (present(gap)) codes.push(label + "_AND_GAP");
      const pattern = field === "session" ? SESSION : WP;
      if (typeof value !== "string" || !pattern.test(value)) codes.push(label + "_FORMAT");
      continue;
    }
    if (typeof gap !== "object") {
      codes.push(label + "_MISSING");
      continue;
    }
    if (gap.status !== "not_applicable" && gap.status !== "unknown") codes.push(label + "_GAP_STATUS");
    if (!hasText(gap.why)) codes.push(label + "_GAP_REASON");
    if (gap.status === "unknown") hasUnknownContext = true;
  }
  for (const key of Object.keys(gaps ?? {})) {
    if (key !== "session" && key !== "wp") codes.push("PROV_GAP_KEY_UNKNOWN");
  }

  const observation = source.observation;
  if (observation !== undefined) {
    if (typeof observation !== "object" || OBSERVATION_FIELDS.some(key => !hasText(observation[key]))) {
      codes.push("PROV_OBSERVATION_INCOMPLETE");
    }
  } else if (source.kind === "derived") {
    codes.push(present(source.ref) ? "PROV_DERIVED_OBSERVATION_BY_REF" : "PROV_DERIVED_NO_OBSERVATION");
  }
  if (source.kind === "derived" && hasUnknownContext) codes.push("PROV_DERIVED_UNKNOWN_CONTEXT");
  return codes;
}
