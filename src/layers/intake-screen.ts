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
// with 7 or 8, "git@host:" addresses, random-looking ids in link paths (document
// links), an English password policy written with a colon.
//
// Backtracking: every quantifier is bounded, no unbounded quantifier is nested,
// and the input size is checked first.

export const INTAKE_SCREEN_RULES_VERSION = "2026-12-25.1";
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
// A third element is a check on each match that can veto it (test names, word-like values).
// Lowercase only and at least three underscores: dense runs such as test_9999... stay findings.
const looksLikeIdentifier = (m: string) => m === m.toLowerCase() && (m.match(/_/g) ?? []).length >= 3;
type SecretRule = readonly [string, RegExp, ((match: string) => boolean)?];
const SECRET_RULES: ReadonlyArray<SecretRule> = [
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
  // A real key has about 40 random base64 characters after the prefix, so it has an uppercase
  // letter. Lowercase words joined by underscores are identifiers (test names, slugs) and are
  // excluded, as on the computer (WP-589 F31: 101 such names in the session journal, no key).
  ["secret:yookassa", /(?<![A-Za-z0-9_])(?:live|test)_[A-Za-z0-9_-]{30,512}/g, m => !looksLikeIdentifier(m)],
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
  ["secret:key-assignment", /(?<![A-Za-z0-9_])["']?(?:[A-Za-z_][A-Za-z0-9_]{0,64}[_-])?(?:API[_-]?KEY|SECRET|TOKEN)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?=[A-Za-z0-9_./+=-]{0,512}[0-9])(?=[A-Za-z0-9_./+=-]{0,512}[A-Za-z])[A-Za-z0-9_./+=-]{16,512}/gi,
    m => !isWordLike(m.replace(/^.*?[:=][ \t"']*/, ""))],
  // Quotes optional (DB_PASSWORD=..., PGPASSWORD=...); a value that starts with $, < or { is a reference, not a password.
  ["secret:password-assignment", /(?<![A-Za-z0-9])[A-Za-z0-9_]{0,64}(?:PASSWORD|PASSWD)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?![$<{])(?=[^"'\s]{0,256}[0-9])(?=[^"'\s]{0,256}[A-Za-z])[^"'\s]{8,256}(?=["'\s,;]|$)/i],
  ["secret:sql-password", /(?<![A-Za-z0-9_])PASSWORD[ \t]{1,8}'(?=[^'\s]{0,256}[0-9])[^'\s]{8,256}'/i],
  // Prose: "пароль: abc123", "password is Qwerty12". A separator is required ("password SHA256" passes).
  // A strong value (starts with a Latin letter and has a digit, or has a Latin capital, a Latin lowercase
  // letter and a digit anywhere) is caught whatever follows;
  // a weak one (Cyrillic, starts with a digit) only when it ends the phrase, so password policies pass
  // ("пароль — минимум12 символов", "password is 8chars minimum"). Cyrillic needs explicit letter boundaries.
  ["secret:password-prose", /(?<![\p{L}\p{N}_])(?:[Пп]арол[ьяеюи]|ПАРОЛ[ЬЯЕЮИ]|[Pp]ass[Ww]ord|PASSWORD|[Pp]asswd|PASSWD|[Pp]wd|PWD)(?![\p{L}\p{N}_])[ \t]{0,8}(?:[:=\-–—]|[Ii]s|IS|[Ээ]то|ЭТО|[Оо]т[ \t]{1,8}[^\s:]{1,64}[ \t]{0,8}[:=\-–—]|ОТ[ \t]{1,8}[^\s:]{1,64}[ \t]{0,8}[:=\-–—])[ \t]{0,8}(?:[A-Za-z](?=[^\s]{0,127}[0-9])[^\s]{5,127}|(?=[^\s]{0,128}[A-Z])(?=[^\s]{0,128}[a-z])(?=[^\s]{0,128}[0-9])[^\s]{6,128}|(?=[^\s]{0,128}[0-9])(?=[^\s]{0,128}\p{L})[^\s]{6,128}(?=[ \t]{0,8}(?:[,;.)!?]|$)))/u], // case-sensitive: the capital-letter check must see real capitals
];

const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9])/;
const PHONE_RU = /(?<![\w.+])[78][\s\-(]{0,3}\d{3}[\s\-)]{0,3}\d{3}[\s\-]{0,2}\d{2}[\s\-]{0,2}\d{2}(?![\w.])/;
// International: "+" then 8 to 15 digits with common separators (E.164 length). Real dates and times
// are blanked first, so "+2 2026-12-13 10:00" is not a phone and a phone next to a date still is.
const PHONE_INTL = /(?<![\w.+])\+\d[\d \t().\-]{6,24}\d(?![\w.])/g;
const DATE_OR_TIME = /(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/g;
// Upper bound is the input size: a longer run cannot exist, so a long key is never cut into an unmatched piece.
const TOKEN = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{32,32768}(?![A-Za-z0-9+/=_-])/g;
// Single character class with one bounded quantifier: linear, and long enough for the whole input.
const URL = /https?:\/\/[^\s)\]>"']{1,32768}/gi;
const NOTE_ID = /mem_[0-9A-HJKMNP-TV-Z]{26}/g;
// An identifier word: a capitalised or lowercase run of at least three lowercase letters.
const WORD = /[A-Z]?[a-z]{3,}/g;

// Global expressions are compiled once and used only through matchAll/replace, which copy or reset
// lastIndex, so no state leaks between calls.
function* all(rule: RegExp, text: string): Generator<string> {
  for (const m of text.matchAll(rule)) yield m[0];
}

/**
 * A path (pieces between - _ / are mostly words: lowercase, Capitalised, a short ALLCAPS abbreviation or a
 * number; one of them a real lowercase word) or an identifier (words cover at least 70 % of it). Random
 * keys practically never qualify: random mixed-case letters are not a word, and the share decides.
 */
function isWordLike(token: string): boolean {
  const pieces = token.split(/[-_/]/).filter(Boolean);
  if (pieces.length >= 3 && pieces.every(p => p.length <= 24)) {
    const structural = pieces.filter(p => /^(?:[a-z]+|[A-Z][a-z]*|[A-Z]{1,8}|[0-9]+)$/.test(p)).length;
    if (structural / pieces.length >= 0.7 && pieces.some(p => /[a-z]{3,}/.test(p))) return true;
  }
  const covered = [...all(WORD, token)].reduce((sum, w) => sum + w.length, 0);
  return covered / token.length >= 0.7;
}

function shannon(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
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
  for (const link of all(URL, line)) {
    const rest = link.replace(/^https?:\/\//i, "");
    const hostEnd = rest.search(/[/?#]|$/);
    const at = rest.lastIndexOf("@", hostEnd);
    const userinfo = at >= 0 ? rest.slice(0, at) : "";
    view.parts.push(rest.slice(at + 1, hostEnd).replace(/:\d{1,5}$/, "")); // the host: a random string can sit there too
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
  const withoutDates = text.replace(DATE_OR_TIME, " ");
  if (PHONE_RU.test(withoutDates)) return true;
  for (const candidate of all(PHONE_INTL, withoutDates)) {
    const digits = candidate.replace(/\D/g, "").length;
    if (digits >= 8 && digits <= 15) return true;
  }
  return false;
}

function matchesRule([, rule, accept]: SecretRule, text: string): boolean {
  return accept ? [...all(rule, text)].some(accept) : rule.test(text);
}

function lineFindings(line: string): string[] {
  const link = linkView(line);
  const views = [line, ...link.parts];
  // Link text is scanned through its parts; the raw line keeps everything outside links.
  const tokenViews = [line.replace(URL, " "), ...link.parts];
  const kinds = new Set<string>();
  if (link.credentials) kinds.add("secret:url-credentials");
  if (link.tooDeep) kinds.add("suspicious-encoding");
  for (const rule of SECRET_RULES) {
    if (views.some(v => matchesRule(rule, v))) kinds.add(rule[0]);
  }
  if (views.some(v => EMAIL.test(v))) kinds.add("email");
  if (views.some(hasPhone)) kinds.add("phone");
  if (tokenViews.some(v => [...all(TOKEN, v)].some(isRandomLooking))) kinds.add("high-entropy-string");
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

/**
 * Kinds found anywhere in a whole document, line by line, without the size cap of a window write
 * (a repository file is checked when it is indexed, WP-589 F31 slice 2, part 2). Kinds only: matched
 * values are never returned. Every quantifier is bounded, so long lines stay linear.
 */
export function screenDocumentKinds(text: string): string[] {
  const kinds = new Set<string>();
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    for (const kind of lineFindings(line)) kinds.add(kind);
  }
  return [...kinds].sort();
}
