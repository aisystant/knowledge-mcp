// Screens text that a file-less window wants to write (WP-589 Д19, DRR-Д19).
// Runs before anything is stored, the operation journal included. A finding
// carries only its kind and line number: matched values are never returned,
// thrown or logged.
//
// Rules mirror the checks on the person's computer (.claude/hooks/secret_patterns.py
// PATTERNS + ASSIGNMENT_PATTERNS, iwe-local-config scripts/pd-memory/personal_scan.py
// rules 2026-12-10.1), plus prose passwords, credentials in link userinfo and
// international phone numbers.
//
// First slice policy, deliberately conservative: every e-mail address and every
// phone number is quarantined, the person's own included. The platform has no
// trusted source of the owner's contacts yet (the sign-in token carries only the
// account id). All three first-slice destinations are closed repositories with
// one policy; a stricter class (open persona store) arrives with that destination.
//
// Known gaps (fixed by tests as such): e-mail with a non-ASCII local part,
// IP-literal domains and quoted local parts; a password on the line after
// "пароль:", or without any separator; card, passport and similar numbers;
// deliberate obfuscation (invisible characters inside a key). Known costs
// (false positives accepted in the first slice): an 11-digit number starting
// with 7 or 8, "git@host:" addresses, random-looking ids in link paths.
//
// Backtracking: every quantifier is bounded, no unbounded quantifier is nested,
// and the input size is checked first.

export const INTAKE_SCREEN_RULES_VERSION = "2026-12-13.3";
export const INTAKE_MAX_BYTES = 32768;
export const INTAKE_MAX_FINDINGS = 64;
const MAX_DECODE_LAYERS = 16;

export interface IntakeFinding {
  readonly kind: string;
  readonly line: number;
}

export type IntakeScreenResult =
  | { readonly verdict: "allowed"; readonly findings: readonly [] }
  | { readonly verdict: "quarantine"; readonly findings: readonly IntakeFinding[]; readonly truncated: boolean }
  | { readonly verdict: "too_large" };

// Existence checks use non-global expressions: `test` keeps no lastIndex state.
const SECRET_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["secret:neon-api", /napi_[A-Za-z0-9]{30,512}/],
  ["secret:database-url", /postgres(?:ql)?(?:\+[A-Za-z0-9_.-]{1,64})?:\/\/[^:\s]{1,256}:[^@\s]{1,256}@/i],
  ["secret:service-url-credentials", /(?:mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^:\s/@]{1,256}:[^@\s/]{6,256}@/i],
  // Any scheme with "user:password@" (ftp, ssh, smtps, ...); http(s) userinfo is also checked in decoded form below.
  ["secret:url-credentials", /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^:\s/@]{1,256}:[^@\s/]{1,256}@/],
  ["secret:anthropic-api", /sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{30,512}/],
  ["secret:openai-scoped", /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,512}/],
  ["secret:openrouter-api", /sk-or-v1-[0-9a-f]{32,512}/],
  ["secret:openai-legacy", /sk-[A-Za-z0-9]{20,512}/],
  ["secret:stripe-key", /(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,512}/],
  // Test names (test_lower_case_words) are excluded below, as on the computer.
  ["secret:yookassa", /(?<![A-Za-z0-9_])(?:live|test)_[A-Za-z0-9_-]{30,512}/],
  ["secret:github-token", /(?:github_pat_[A-Za-z0-9_]{20,512}|ghs_[A-Za-z0-9_.-]{30,1024}|gh[poru]_[A-Za-z0-9]{30,512})/],
  ["secret:aws-access-key", /AKIA[0-9A-Z]{16}/],
  ["secret:google-api", /AIza[0-9A-Za-z_-]{35}/],
  ["secret:betterstack", /ust_[A-Za-z0-9]{20,512}/],
  ["secret:slack-token", /xox[baprs]-[A-Za-z0-9-]{10,512}/],
  ["secret:private-key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ["secret:bearer-token", /Bearer[ \t]{1,8}[A-Za-z0-9._~+/=-]{20,1024}/i],
  ["secret:jwt", /eyJ[A-Za-z0-9_-]{1,2048}\.eyJ[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{1,2048}/],
  ["secret:telegram-bot", /(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/],
  ["secret:key-assignment", /(?<![A-Za-z0-9_])(?:[A-Za-z_][A-Za-z0-9_]{0,64}_)?(?:API_KEY|SECRET|HMAC|TOKEN|KEY)[ \t]{0,8}=[ \t]{0,8}["']?(?:[a-f0-9]{32,512}|[A-Za-z0-9_./+=-]{40,512})/i],
  // Config and JSON forms: TOKEN: value, "api_key": "value" — a shorter value, but letters and digits.
  ["secret:key-assignment", /(?<![A-Za-z0-9_])["']?(?:[A-Za-z_][A-Za-z0-9_]{0,64}[_-])?(?:API[_-]?KEY|SECRET|TOKEN)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?=[A-Za-z0-9_./+=-]{0,512}[0-9])(?=[A-Za-z0-9_./+=-]{0,512}[A-Za-z])[A-Za-z0-9_./+=-]{16,512}/i],
  // Quotes optional (DB_PASSWORD=..., PGPASSWORD=...); references ($VAR, <...>, {...}) stay untouched.
  ["secret:password-assignment", /(?<![A-Za-z0-9])[A-Za-z0-9_]{0,64}(?:PASSWORD|PASSWD)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?=[^"'\s]{0,256}[0-9])(?=[^"'\s]{0,256}[A-Za-z])[^"'\s$<>{}]{8,256}(?=["'\s,;]|$)/i],
  ["secret:sql-password", /(?<![A-Za-z0-9_])PASSWORD[ \t]{1,8}'(?=[^'\s]{0,256}[0-9])[^'\s]{8,256}'/i],
  // Prose: "пароль: abc123", "password is Qwerty12". A separator is required ("password SHA256"
  // passes) and the value must end the phrase ("пароль — минимум12 символов" passes).
  // Cyrillic needs explicit letter boundaries, not \b.
  ["secret:password-prose", /(?<![\p{L}\p{N}_])(?:пароль|парол[ьяеюи]|password|passwd|pwd)(?![\p{L}\p{N}_])[ \t]{0,8}(?:[:=\-–—]|is|это|от[ \t]{1,8}[^\s:]{1,64}[ \t]{0,8}[:=\-–—])[ \t]{0,8}(?=[^\s]{0,128}[0-9])(?=[^\s]{0,128}\p{L})[^\s]{6,128}(?=[ \t]{0,8}(?:[,;.)!?]|$))/iu],
];

const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9])/;
const PHONE_RU = /(?<![\w.+])[78][\s\-(]{0,3}\d{3}[\s\-)]{0,3}\d{3}[\s\-]{0,2}\d{2}[\s\-]{0,2}\d{2}(?![\w.])/;
// International: "+" then 8 to 15 digits with common separators (E.164 length); a date or time inside is not a phone.
const PHONE_INTL_SOURCE = String.raw`(?<![\w.+])\+\d[\d \t().\-]{6,24}\d(?![\w.])`;
const DATE_OR_TIME = /\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}/;
const YOOKASSA_TEST_NAME = /^test_[a-z][a-z0-9]*(?:_[a-z][a-z0-9]*){4,}$/;
// Upper bound is the input size: a longer run cannot exist, so a long key is never cut into an unmatched piece.
const TOKEN_SOURCE = String.raw`(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{32,32768}(?![A-Za-z0-9+/=_-])`;
// Single character class with one bounded quantifier: linear, and long enough for the whole input.
const URL_SOURCE = String.raw`https?://[^\s)\]>"']{1,32768}`;
const NOTE_ID = /mem_[0-9A-HJKMNP-TV-Z]{26}/g;

function* all(source: string, flags: string, text: string): Generator<string> {
  for (const m of text.matchAll(new RegExp(source, `g${flags}`))) yield m[0];
}

function shannon(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

/** Word-like runs mark a path or an identifier: two lowercase runs of 4+ with a slash, three of 5+ without. */
function isWordLike(token: string): boolean {
  const runs = (min: number) => (token.match(new RegExp(`[a-z]{${min},}`, "g")) ?? []).length;
  return token.includes("/") ? runs(4) >= 2 : runs(5) >= 3;
}

function isRandomLooking(token: string): boolean {
  const t = token.replace(NOTE_ID, "");
  if (t.length < 32 || isWordLike(t)) return false;
  if (/^[0-9a-f]+$/i.test(t) && (t.length === 40 || t.length === 64)) return false;
  const mixed = /[0-9]/.test(t) && /[A-Z]/.test(t) && /[a-z]/.test(t);
  return mixed && shannon(t) >= 4.0;
}

const UTF8 = new TextDecoder("utf-8"); // non-fatal: an invalid byte becomes U+FFFD, the valid bytes around it still decode

/** Decodes every run of %XX escapes byte by byte; a malformed escape or invalid UTF-8 does not stop the rest. */
function decodeOnce(component: string): string {
  return component.replace(/(?:%[0-9A-Fa-f]{2}){1,32768}/g, run =>
    UTF8.decode(Uint8Array.from(run.slice(1).split("%"), hex => parseInt(hex, 16))));
}

/** Raw component and every decoding layer until nothing changes. Still changing after the cap counts as a finding. */
function decodeLayers(component: string): { views: string[]; tooDeep: boolean } {
  const views = [component];
  let current = component;
  for (let i = 0; i < MAX_DECODE_LAYERS; i++) {
    const next = decodeOnce(current);
    if (next === current) return { views, tooDeep: false };
    views.push(next);
    current = next;
  }
  return { views, tooDeep: true };
}

interface LinkView {
  parts: string[];
  credentials: boolean;
  tooDeep: boolean;
}

// Scheme and host of a link are an address. Userinfo, every path segment, the
// query and the fragment are scanned on their own, raw and in each decoded layer.
function linkView(line: string): LinkView {
  const view: LinkView = { parts: [], credentials: false, tooDeep: false };
  for (const link of all(URL_SOURCE, "i", line)) {
    const rest = link.replace(/^https?:\/\//i, "");
    const hostEnd = rest.search(/[/?#]|$/);
    const at = rest.lastIndexOf("@", hostEnd);
    const userinfo = at >= 0 ? rest.slice(0, at) : "";
    const userinfoViews = decodeLayers(userinfo);
    view.tooDeep ||= userinfoViews.tooDeep;
    // An encoded separator (alice%3Apassword) is a password too: check every decoded layer.
    if (userinfoViews.views.some(v => /:[^:]/.test(v))) view.credentials = true;
    view.parts.push(...userinfoViews.views.flatMap(v => v.split(":")).filter(Boolean));
    const afterHost = rest.slice(at + 1).replace(/^[^/?#]*/, "");
    for (const piece of afterHost.split(/[/?#&=]/)) {
      if (!piece) continue;
      const decoded = decodeLayers(piece);
      view.parts.push(...decoded.views);
      view.tooDeep ||= decoded.tooDeep;
    }
  }
  return view;
}

function hasPhone(text: string): boolean {
  if (PHONE_RU.test(text)) return true;
  for (const candidate of all(PHONE_INTL_SOURCE, "", text)) {
    if (DATE_OR_TIME.test(candidate)) continue;
    const digits = candidate.replace(/\D/g, "").length;
    if (digits >= 8 && digits <= 15) return true;
  }
  return false;
}

function matchesRule(kind: string, rule: RegExp, text: string): boolean {
  if (kind !== "secret:yookassa") return rule.test(text);
  return [...all(rule.source, rule.flags, text)].some(m => !YOOKASSA_TEST_NAME.test(m));
}

function lineFindings(line: string): string[] {
  const link = linkView(line);
  const views = [line, ...link.parts];
  // Link text is scanned through its parts; the raw line keeps everything outside links.
  const tokenViews = [line.replace(new RegExp(URL_SOURCE, "gi"), " "), ...link.parts];
  const kinds = new Set<string>();
  if (link.credentials) kinds.add("secret:url-credentials");
  if (link.tooDeep) kinds.add("suspicious-encoding");
  for (const [kind, rule] of SECRET_RULES) {
    if (views.some(v => matchesRule(kind, rule, v))) kinds.add(kind);
  }
  if (views.some(v => EMAIL.test(v))) kinds.add("email");
  if (views.some(hasPhone)) kinds.add("phone");
  if (tokenViews.some(v => [...all(TOKEN_SOURCE, "", v)].some(isRandomLooking))) kinds.add("high-entropy-string");
  return [...kinds];
}

export function screenIntake(text: string): IntakeScreenResult {
  if (new TextEncoder().encode(text).length > INTAKE_MAX_BYTES) return { verdict: "too_large" };
  const findings: IntakeFinding[] = [];
  let truncated = false;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length && !truncated; i++) {
    for (const kind of lineFindings(lines[i])) {
      if (findings.length === INTAKE_MAX_FINDINGS) { truncated = true; break; }
      findings.push({ kind, line: i + 1 });
    }
  }
  return findings.length ? { verdict: "quarantine", findings, truncated } : { verdict: "allowed", findings: [] };
}
