import { describe, expect, it, vi } from "vitest";
import { INTAKE_MAX_BYTES, INTAKE_MAX_FINDINGS, screenDocumentKinds, screenIntake } from "./intake-screen.js";
import {
  consumeAdmittedIntake,
  createDestinationSnapshot,
  IntakeNotAdmitted,
  InvalidDestinationSnapshot,
  isAdmittedIntake,
  spendConsumedIntake,
  reviewIntake,
  verifyOwner,
  type DestinationSnapshot,
  type VerifiedOwner,
} from "./intake-destinations.js";

vi.mock("../auth.js", () => ({
  verifyJwtLocally: vi.fn(async (_oryUrl: string, token: string) =>
    ({ "token-1": "account-1", "token-2": "account-2" } as Record<string, string>)[token] ?? null),
}));

async function owner(token: string): Promise<VerifiedOwner> {
  const verified = await verifyOwner("https://ory.example.test", token);
  if (!verified) throw new Error("test token was not accepted");
  return verified;
}

// Fictional credentials are assembled from pieces so no complete secret-shaped
// literal sits in the source file (secret scanners and redaction would rewrite it).
const join = (...parts: string[]) => parts.join("");
const run = (char: string, n: number) => char.repeat(n);
// Deterministic mixed-case token with digits: high entropy, not hex, not a note id.
const randomLooking = (n: number) =>
  Array.from({ length: n }, (_, i) => "aZ9bY8cX7dW6eV5fU4gT3hS2iR1jQ0kP"[(i * 7 + 3) % 32]).join("");

const SECRETS: Array<[string, string]> = [
  ["secret:neon-api", join("napi_", run("a1B2", 9))],
  ["secret:database-url", join("postgres", "ql://writer:", "Fict10nal", "@db.example.test/app")],
  ["secret:service-url-credentials", join("redis://cache:", "s3cretValue", "@cache.example.test:6379")],
  ["secret:anthropic-api", join("sk-", "ant-api03-", run("Ab1_", 9))],
  ["secret:openai-scoped", join("sk-", "proj-", run("Ab12", 6))],
  ["secret:openrouter-api", join("sk-", "or-v1-", run("0a1b", 9))],
  ["secret:stripe-key", join("sk", "_live_", run("Ab12", 5))],
  ["secret:github-token", join("gh", "p_", run("Ab12", 9))],
  ["secret:aws-access-key", join("AK", "IA", run("AB12", 4))],
  ["secret:google-api", join("AI", "za", run("Ab1_", 8), "Abc")],
  ["secret:slack-token", join("xo", "xb-", run("1234", 4))],
  ["secret:private-key", join("-----BEGIN ", "OPENSSH ", "PRIVATE KEY-----")],
  ["secret:bearer-token", join("Authorization: Bear", "er ", run("Ab1.", 6))],
  ["secret:jwt", join("eyJ", "hbGciOi", ".eyJ", "zdWIiOi", ".", run("Ab1_", 4))],
  ["secret:telegram-bot", join("123456789", ":", run("Ab1_", 8), "Abc")],
  ["secret:key-assignment", join("API", "_KEY=", run("0a1b", 9))],
  ["secret:password-assignment", join("DB_PASS", "WORD=\"", "Fict10nal99", "\"")],
  ["secret:password-assignment", join("DB_PASS", "WORD=", "Fict10nal99")],
  ["secret:password-assignment", join("PGPASS", "WORD=", "Fict10nal99")],
  ["secret:key-assignment", join("TOK", "EN: ", run("Ab12", 5))],
  ["secret:key-assignment", join("\"api", "_key\": \"", run("Ab12", 5), "\"")],
  ["secret:url-credentials", join("ftp://deploy:", "Fict10nal", "@files.example.test/")],
  ["secret:password-prose", join("пароль от базы: ", "Fict10nal")],
  ["secret:password-prose", join("my pass", "word is ", "Qwerty12")],
];

// Seeded generator: real random bytes, reproducible, so a miss is a stable failing case, not a flake.
function randomKeys(count: number, length: number, alphabet: "base64" | "base64url"): string[] {
  let state = 0x9e3779b9 ^ (length * 2654435761) ^ (alphabet === "base64" ? 1 : 2);
  const byte = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) & 0xff;
  };
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = Uint8Array.from({ length: Math.ceil(length * 3 / 4) + 3 }, byte);
    let encoded = Buffer.from(bytes).toString(alphabet).replace(/=+$/, "");
    if (alphabet === "base64") encoded = encoded.replace(/\+/g, "/"); // keep slashes, drop plus to stay inside one token
    keys.push(encoded.slice(0, length));
  }
  return keys;
}

function snapshotFor(owner: VerifiedOwner): DestinationSnapshot {
  return createDestinationSnapshot(owner, "rev-1", [
    { kind: "inbox", source: "example/strategy", path: "inbox/fleeting-notes.md", enabled: true },
    { kind: "wp_inbox", source: "example/strategy", path: "inbox/WP-589/INBOX.md", enabled: true },
    { kind: "memory_note", source: "example/memory", enabled: true },
    { kind: "memory_note", source: "example/old-memory", enabled: false },
  ]);
}

describe("screenIntake", () => {
  it("allows ordinary prose, commit hashes, note ids and allowed service addresses", () => {
    const text = [
      "Отчёты присылай по понедельникам, пароль сменить завтра.",
      `commit ${run("a", 40)} and sha256 ${run("b", 64)}`,
      "note mem_01M9FW0S3VXQNVKMF43ESN90M8",
      "hash the password SHA256 before storing",
      "see https://host.example.test/docs/guide%zz/page",
    ].join("\n");
    expect(screenIntake(text)).toEqual({ verdict: "allowed", findings: [] });
  });

  it.each(SECRETS)("quarantines %s and never returns the matched value", (kind, value) => {
    const result = screenIntake(`first line\nnote: ${value}\n`);
    expect(result.verdict).toBe("quarantine");
    if (result.verdict !== "quarantine") return;
    expect(result.findings).toContainEqual({ kind, line: 2 });
    expect(JSON.stringify(result)).not.toContain(value);
    for (const finding of result.findings) expect(Object.keys(finding).sort()).toEqual(["kind", "line"]);
  });

  it.each([
    ["a personal address", join("написать andrey", "@mail.example.test"), "email"],
    ["a service address", join("noreply", "@example.com"), "email"],
    ["a GitHub noreply address", join("12345+someone", "@users.noreply.github.com"), "email"],
    ["a Russian phone", join("позвонить Андрею +7 ", "900 123-45-67"), "phone"],
    ["a Russian phone with 8", join("позвонить 8 ", "(900) 123 45 67"), "phone"],
    ["a Finnish phone", join("call +358 ", "40 123 4567"), "phone"],
    ["a US phone", join("call +1 ", "(212) 555-0147"), "phone"],
  ])("quarantines %s in the first slice, the owner's contacts included", (_name, text, kind) => {
    expect(screenIntake(text)).toMatchObject({ verdict: "quarantine", findings: [{ kind, line: 1 }] });
  });

  it("does not recognise an e-mail address with a non-ASCII local part (known gap, same as on the computer)", () => {
    expect(screenIntake(join("андрей", "@mail.example.test"))).toEqual({ verdict: "allowed", findings: [] });
  });

  it.each([
    [40, "base64"], [64, "base64"], [88, "base64"], [200, "base64"], [1000, "base64"], [3000, "base64"],
    [43, "base64url"], [200, "base64url"], [1000, "base64url"], [3000, "base64url"],
  ] as const)("quarantines every one of 200 real random keys of %i characters (%s)", (length, alphabet) => {
    const missed = randomKeys(200, length, alphabet).filter(key => screenIntake(`ключ ${key}`).verdict !== "quarantine");
    expect(missed).toHaveLength(0);
  });

  it.each(["live_", "test_"])("flags every one of 200 random YooKassa-shaped keys after %s", prefix => {
    const missed = randomKeys(200, 43, "base64url")
      .filter(key => !screenDocumentKinds(join(prefix, key)).includes("secret:yookassa"));
    expect(missed).toHaveLength(0);
  });

  it.each([
    ["a dense run", join("test_", run("9", 32))],
    ["mixed-case words", join("test_", "Alpha_bravo_charlie_delta_echo")],
    ["a lowercase run with one inner underscore", join("live_", "abcdefghijklmnopq_rstuvwxyz0123")],
  ])("flags %s as a YooKassa key", (_name, value) => {
    expect(screenDocumentKinds(`note ${value}`)).toContain("secret:yookassa");
  });

  it.each([
    ["a five-word test name", join("test_", "critical_alert_dispatch_once")],
    ["a test name with a digit word", join("test_", "wp149_checks_2026_12_25_x")],
    ["a test name with a double underscore", join("test__", "get_strategy_inputs_for_month")],
    ["a live_ slug", join("live_", "quick_close_and_something_else")],
  ])("does not flag %s as a YooKassa key", (_name, value) => {
    expect(screenDocumentKinds(`прогон ${value} прошёл`)).not.toContain("secret:yookassa");
  });

  it.each([
    ["after a login", join("пароль от базы: ", "Fict10nal", " логин admin")],
    ["before a remark in brackets", join("пароль: ", "Fict10nal", " (старый)")],
    ["before a dash remark", join("пароль: ", "Fict10nal", " — не забыть")],
    ["in English with a continuation", join("password is ", "Fict10nal", " for staging")],
    ["starting with a digit before a continuation", join("пароль: ", "9Fict10nal", " для стенда")],
    ["starting with a sign before a continuation", join("пароль: ", "!Fict10nal", " для стенда")],
    ["with an upper-case link word", join("PASSWORD IS ", "Fict10nal")],
    ["with a capitalised link word", join("Password Is ", "Fict10nal")],
    ["in an upper-case case form", join("ПАРОЛЯ - ", "Fict10nal")],
    ["in mixed case", join("PassWord - ", "Fict10nal")],
    ["with an upper-case Russian link word", join("Пароль ОТ БАЗЫ: ", "Fict10nal")],
  ])("quarantines a prose password %s", (_name, text) => {
    expect(screenIntake(text)).toMatchObject({ verdict: "quarantine", findings: [{ kind: "secret:password-prose", line: 1 }] });
  });

  it("quarantines a random string right after https://", () => {
    expect(screenIntake(`https://${randomKeys(1, 40, "base64url")[0]}.example.test/`)).toMatchObject({
      verdict: "quarantine", findings: [{ kind: "high-entropy-string", line: 1 }],
    });
  });

  it.each([
    ["next to a date", join("+358 40 ", "123 4567 2026-12-13")],
    ["with a date-like digit group", join("+375 29 ", "1234-56-78")],
  ])("quarantines a phone %s", (_name, text) => {
    expect(screenIntake(text)).toMatchObject({ verdict: "quarantine", findings: [{ kind: "phone", line: 1 }] });
  });

  it("quarantines an unquoted password with $ inside and allows a variable reference", () => {
    expect(screenIntake(join("DB_PASS", "WORD=", "Fict$10nal99"))).toMatchObject({
      verdict: "quarantine", findings: [{ kind: "secret:password-assignment", line: 1 }],
    });
    expect(screenIntake("DB_PASSWORD=${DATABASE_PASSWORD_FROM_VAULT}")).toEqual({ verdict: "allowed", findings: [] });
  });

  it.each([[40], [2049], [3000]])("quarantines a random-looking string of %i characters", length => {
    expect(screenIntake(`token ${randomLooking(length)}`)).toMatchObject({
      verdict: "quarantine", findings: [{ kind: "high-entropy-string", line: 1 }],
    });
  });

  it.each([
    ["a repository path", "положил в DS-my-strategy/inbox/WP-589/INBOX.md и в knowledge-mcp-wp589-intake/src/layers"],
    ["a long identifier", "функция parseWp589ProvenanceFromLegacyHeadersV2 падает"],
    ["a password policy", "пароль: сменить2раза в год"],
    ["another password policy", "пароль — минимум12 символов"],
    ["an English password policy", "password is 8chars minimum"],
    ["a meeting time", "встреча +2 2026-12-13 10:00"],
    ["a test name", "упал " + join("te" + "st_", "writes_note_without_secret_in_header_ok")],
    ["a token label naming a work item", "token: wp589-intake-secrets-destinations"],
  ])("allows %s in ordinary prose", (_name, text) => {
    expect(screenIntake(text)).toEqual({ verdict: "allowed", findings: [] });
  });

  it.each([
    ["an 11-digit number starting with 7", "заказ 78123456789", "phone"],
    ["a git remote address", join("git", "@github.com:example/repo.git"), "email"],
    ["an English password policy with a colon", "password: minimum8chars, rotate yearly", "secret:password-prose"],
    ["a password template", "password: <your-password-1>", "secret:password-prose"],
  ])("quarantines %s (known cost of the strict first slice)", (_name, text, kind) => {
    const result = screenIntake(text);
    expect(result.verdict).toBe("quarantine");
    if (result.verdict === "quarantine") expect(result.findings).toContainEqual({ kind, line: 1 });
  });

  it.each([
    ["a password on the next line", "пароль:\nFict10nal"],
    ["a password without a separator", join("пароль ", "Fict10nal")],
    ["a card number", "карта 4111 1111 1111 1111"],
    ["a key made of plain words after TOKEN:", "TOKEN: prod-main-service-key-2026"],
  ])("does not recognise %s (known gap)", (_name, text) => {
    expect(screenIntake(text)).toEqual({ verdict: "allowed", findings: [] });
  });

  it("checks link userinfo, fragment and up to three percent-decoding layers of a path", () => {
    const key = join("sk-", "proj-", run("Ab12", 6));
    const once = encodeURIComponent(key).replace(/-/g, "%2D");
    const twice = encodeURIComponent(once);
    for (const link of [
      join("https://user:", key, "@host.example.test/a"),
      `https://host.example.test/a#${key}`,
      `https://host.example.test/hook/${twice}`,
    ]) {
      const result = screenIntake(link);
      expect(result.verdict).toBe("quarantine");
      if (result.verdict === "quarantine") expect(result.findings).toContainEqual({ kind: "secret:openai-scoped", line: 1 });
    }
  });

  it("quarantines a plain password in link userinfo", () => {
    const result = screenIntake(join("https://alice:", "Passw0rd", "@host.example.test/a"));
    expect(result.verdict).toBe("quarantine");
    if (result.verdict === "quarantine") expect(result.findings).toContainEqual({ kind: "secret:url-credentials", line: 1 });
  });

  it("quarantines a password behind a percent-encoded userinfo separator", () => {
    const result = screenIntake(join("https://alice%3A", "Passw0rd", "@host.example.test/a"));
    expect(result.verdict).toBe("quarantine");
    if (result.verdict === "quarantine") expect(result.findings).toContainEqual({ kind: "secret:url-credentials", line: 1 });
  });

  it("decodes the other escapes of a segment despite a malformed escape or invalid UTF-8, and reads an upper-case scheme", () => {
    const key = join("sk-", "proj-", run("Ab12", 6));
    const encoded = encodeURIComponent(encodeURIComponent(key).replace(/-/g, "%2D"));
    for (const link of [
      `https://host.example.test/a/%zz${encoded}`,
      `https://host.example.test/a/%C3%28${encodeURIComponent(key).replace(/-/g, "%2D")}`,
      `HTTPS://host.example.test/${encoded}`,
      `https://host.example.test/${run("a/", 4000)}${encoded}`,
    ]) {
      const result = screenIntake(link);
      expect(result.verdict).toBe("quarantine");
      if (result.verdict === "quarantine") expect(result.findings).toContainEqual({ kind: "secret:openai-scoped", line: 1 });
    }
  });

  it("flags a path segment that is still changing after the decoding cap", () => {
    let segment = "x";
    for (let i = 0; i < 18; i++) segment = encodeURIComponent(segment.replace(/x/g, "%78")).replace(/%25/g, "%2525");
    const result = screenIntake(`https://host.example.test/${segment}`);
    expect(result.verdict).toBe("quarantine");
    if (result.verdict === "quarantine") expect(result.findings).toContainEqual({ kind: "suspicious-encoding", line: 1 });
  });

  it("counts lines the same way for LF, CRLF and lone CR", () => {
    const value = join("gh", "p_", run("Ab12", 9));
    for (const eol of ["\n", "\r\n", "\r"]) {
      expect(screenIntake(["a", "b", value].join(eol))).toMatchObject({ findings: [{ line: 3 }] });
    }
  });

  it("refuses text above the byte limit before scanning", () => {
    expect(screenIntake("я".repeat(INTAKE_MAX_BYTES / 2 + 1))).toEqual({ verdict: "too_large" });
  });

  it("stops at the findings limit and says so", () => {
    const lines = Array.from({ length: INTAKE_MAX_FINDINGS + 5 }, () => join("gh", "p_", run("Ab12", 9)));
    const result = screenIntake(lines.join("\n"));
    expect(result).toMatchObject({ verdict: "quarantine", truncated: true });
    if (result.verdict === "quarantine") expect(result.findings).toHaveLength(INTAKE_MAX_FINDINGS);
  });

  it.each([
    ["one repeated letter", run("a", 32000)],
    ["near-miss key prefixes", run("sk-", 10000)],
    ["near-miss tokens", run("eyJ.", 8000)],
    ["near-miss database urls", run("postgres://u:", 2400)],
    ["near-miss passwords", run("пароль: ", 2000)],
    ["a link with thousands of segments", `https://host.example.test/${run("a/", 16000)}`],
    ["a link with thousands of escapes", `https://host.example.test/${run("%41", 10000)}`],
  ])("finishes quickly on %s at the size limit", (_name, text) => {
    const started = performance.now();
    screenIntake(text);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("reviewIntake", async () => {
  const pilot = await owner("token-1");
  const snapshot = snapshotFor(pilot);
  const review = (kind: string, source: string, path: string, text = "отчёты по понедельникам") =>
    reviewIntake({ kind, source, path, text }, snapshot, pilot);

  it("issues no identity for a token the verifier rejects", async () => {
    expect(await verifyOwner("https://ory.example.test", "forged")).toBeNull();
  });

  it("admits the three first-slice destinations and returns a frozen result tied to the snapshot", () => {
    for (const [kind, source, path] of [
      ["inbox", "example/strategy", "inbox/fleeting-notes.md"],
      ["wp_inbox", "example/strategy", "inbox/WP-589/INBOX.md"],
      ["memory_note", "example/memory", "notes/reports-on-monday.md"],
    ]) {
      const result = review(kind, source, path);
      expect(result).toEqual({
        kind: "admitted",
        intake: { ownerAccountId: "account-1", kind, source, path, text: "отчёты по понедельникам", snapshotRevision: "rev-1" },
      });
      if (result.kind !== "admitted") continue;
      expect(Object.isFrozen(result.intake)).toBe(true);
      expect(isAdmittedIntake(result.intake)).toBe(true);
    }
  });

  it("does not recognise a hand-built admitted result", () => {
    expect(isAdmittedIntake({
      kind: "memory_note", source: "example/memory", path: "notes/x.md", text: "x", snapshotRevision: "rev-1",
    })).toBe(false);
  });

  it.each([
    ["x/../notes/a.md"], ["./notes/a.md"], ["notes//a.md"], ["/notes/a.md"], ["notes\\a.md"], [""],
  ])("refuses the non-canonical path %j", path => {
    expect(review("memory_note", "example/memory", path)).toEqual({ kind: "denied", reason: "non_canonical_path" });
  });

  it.each([
    ["memory_note", "notes/sub/a.md"],
    ["memory_note", "notes/.hidden.md"],
    ["memory_note", "notes/a.txt"],
    ["memory_note", "MEMORY.md"],
    ["wp_inbox", "inbox/WP-0589/INBOX.md"],
    ["wp_inbox", "inbox/WP-0/INBOX.md"],
    ["wp_inbox", "inbox/WP-000/INBOX.md"],
    ["wp_inbox", "inbox/WP-01/INBOX.md"],
    ["wp_inbox", "inbox/WP-589/WP-589.md"],
  ])("refuses %s at %s by path shape", (kind, path) => {
    const source = kind === "memory_note" ? "example/memory" : "example/strategy";
    expect(review(kind, source, path)).toEqual({ kind: "denied", reason: "path_shape" });
  });

  it("refuses destinations the person did not enable or switched off", () => {
    expect(review("wp_inbox", "example/strategy", "inbox/WP-590/INBOX.md")).toEqual({ kind: "denied", reason: "not_enabled" });
    expect(review("inbox", "example/strategy", "inbox/other.md")).toEqual({ kind: "denied", reason: "not_enabled" });
    expect(review("memory_note", "example/other", "notes/a.md")).toEqual({ kind: "denied", reason: "not_enabled" });
    expect(review("memory_note", "example/old-memory", "notes/a.md")).toEqual({ kind: "denied", reason: "not_enabled" });
  });

  it("refuses an unknown destination kind", () => {
    expect(review("persona", "example/persona", "personal/card.md")).toEqual({ kind: "denied", reason: "unknown_kind" });
  });

  it("refuses a hand-built identity or snapshot and a snapshot of another person", async () => {
    const request = { kind: "memory_note", source: "example/memory", path: "notes/a.md", text: "x" };
    expect(reviewIntake(request, snapshot, { accountId: "account-1" })).toEqual({ kind: "denied", reason: "untrusted_identity" });
    expect(reviewIntake(request, { ...snapshot }, pilot)).toEqual({ kind: "denied", reason: "untrusted_snapshot" });
    expect(reviewIntake(request, snapshot, await owner("token-2"))).toEqual({ kind: "denied", reason: "snapshot_owner_mismatch" });
  });

  it.each([
    [null], [{ kind: "memory_note", source: "example/memory", path: 7, text: "x" }],
    [{ kind: "memory_note", source: null, path: "notes/a.md", text: "x" }], [{ kind: "memory_note", source: "example/memory", path: "notes/a.md" }],
  ])("refuses a malformed request %j without throwing", request => {
    expect(reviewIntake(request as never, snapshot, pilot)).toEqual({ kind: "denied", reason: "invalid_request" });
  });

  it("screens the note file name the window chose", () => {
    const result = review("memory_note", "example/memory", join("notes/key-", "gh", "p_", run("Ab12", 9), ".md"));
    expect(result).toMatchObject({ kind: "quarantine", inPath: true, findings: [{ kind: "secret:github-token", line: 1 }] });
  });

  it.each([
    ["a control character", "notes/a\u0007b.md"],
    ["a new line", "notes/a\nb.md"],
    ["a leading space", "notes/ a.md"],
    ["a direction mark", "notes/a\u202eb.md"],
    ["a line separator", "notes/a\u2028b.md"],
    ["a name over 255 bytes", `notes/${"я".repeat(127)}.md`],
  ])("refuses a note name with %s", (_name, path) => {
    expect(review("memory_note", "example/memory", path)).toEqual({ kind: "denied", reason: "path_shape" });
  });

  it("accepts a Cyrillic note name of exactly 255 bytes", () => {
    expect(review("memory_note", "example/memory", `notes/${"я".repeat(126)}.md`)).toMatchObject({ kind: "admitted" });
  });

  it("passes the size refusal through for an admitted destination", () => {
    expect(review("memory_note", "example/memory", "notes/a.md", "я".repeat(INTAKE_MAX_BYTES))).toEqual({ kind: "too_large" });
  });

  it("screens the text only for an admitted destination and passes quarantine through", () => {
    const secret = join("gh", "p_", run("Ab12", 9));
    expect(review("memory_note", "example/memory", "notes/a.md", `ключ ${secret}`)).toMatchObject({
      kind: "quarantine", findings: [{ kind: "secret:github-token", line: 1 }],
    });
    expect(review("memory_note", "example/other", "notes/a.md", `ключ ${secret}`)).toEqual({ kind: "denied", reason: "not_enabled" });
  });

  it("refuses to build a snapshot from an unverified owner or a malformed entry", () => {
    expect(() => createDestinationSnapshot({ accountId: "account-1" }, "rev", [])).toThrow(InvalidDestinationSnapshot);
    expect(() => createDestinationSnapshot(pilot, "", [])).toThrow(InvalidDestinationSnapshot);
    expect(() => createDestinationSnapshot(pilot, 7 as never, [])).toThrow(InvalidDestinationSnapshot);
    expect(() => createDestinationSnapshot(pilot, "rev", null as never)).toThrow(InvalidDestinationSnapshot);
    for (const path of [undefined, "./inbox/a.md", "inbox/.hidden.md"]) {
      expect(() => createDestinationSnapshot(pilot, "rev", [{ kind: "inbox", source: "example/strategy", path, enabled: true }]))
        .toThrow(InvalidDestinationSnapshot);
    }
    for (const path of [undefined, "inbox/WP-0589/INBOX.md", "inbox/WP-589/WP-589.md"]) {
      expect(() => createDestinationSnapshot(pilot, "rev", [{ kind: "wp_inbox", source: "example/strategy", path, enabled: true }]))
        .toThrow(InvalidDestinationSnapshot);
    }
    expect(() => createDestinationSnapshot(pilot, "rev", [{ kind: "persona" as never, source: "s", enabled: true }]))
      .toThrow(InvalidDestinationSnapshot);
    expect(() => createDestinationSnapshot(pilot, "rev", [{ kind: "memory_note", source: "example/memory", enabled: "false" as never }]))
      .toThrow(InvalidDestinationSnapshot);
  });

  it("consumes an admitted result once: a second consume fails, and so does a hand-built one", () => {
    const result = review("inbox", "example/strategy", "inbox/fleeting-notes.md");
    if (result.kind !== "admitted") throw new Error("expected admission");
    expect(consumeAdmittedIntake(result.intake)).toBe(result.intake);
    expect(isAdmittedIntake(result.intake)).toBe(false);
    expect(() => consumeAdmittedIntake(result.intake)).toThrow(IntakeNotAdmitted);
    expect(() => consumeAdmittedIntake({ ...result.intake })).toThrow(IntakeNotAdmitted);
    expect(() => consumeAdmittedIntake(null)).toThrow(IntakeNotAdmitted);
  });

  it("lets a consumed result be spent by the storing call exactly once", () => {
    const result = review("wp_inbox", "example/strategy", "inbox/WP-589/INBOX.md");
    if (result.kind !== "admitted") throw new Error("expected admission");
    expect(spendConsumedIntake(result.intake)).toBe(false); // admitted, not consumed yet
    consumeAdmittedIntake(result.intake);
    expect(spendConsumedIntake({ ...result.intake })).toBe(false);
    expect(spendConsumedIntake(result.intake)).toBe(true);
    expect(spendConsumedIntake(result.intake)).toBe(false);
  });
});
