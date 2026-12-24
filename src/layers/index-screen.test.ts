import { describe, expect, it } from "vitest";
import { keptOutReason, screenForIndex } from "./index-screen.js";

// DP.ARCH.015 §3.4, WP-589 F31 slice 2, part 2: pilot 24.12, variant A.
describe("screenForIndex", () => {
  const secret = "post" + "gres://demo:" + "not-a-real-pass" + "@db.example.invalid/x";

  it("puts known secret shapes on the keep-out side and other findings on the notice side", () => {
    const screen = screenForIndex(`база: ${secret}\nпочта: someone@example.com\n`);
    // A database URL with a password also matches the general "credentials in a link" rule.
    expect(screen.secrets).toEqual(["secret:database-url", "secret:url-credentials"]);
    expect(screen.notices).toContain("email");
  });

  it("does not keep a file out for e-mail, phone or random-looking strings alone", () => {
    const screen = screenForIndex("Пишите someone@example.com, звоните +7 916 123-45-67\nкоммит 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39\n");
    expect(screen.secrets).toEqual([]);
    expect(screen.notices.length).toBeGreaterThan(0);
  });

  it("checks a document larger than a window write, line by line", () => {
    const big = "обычная строка без секретов\n".repeat(3000) + `в конце: ${secret}\n`;
    expect(new TextEncoder().encode(big).length).toBeGreaterThan(32768);
    expect(screenForIndex(big).secrets).toEqual(["secret:database-url", "secret:url-credentials"]);
  });

  it("finds nothing in a clean file", () => {
    expect(screenForIndex("# Заметка\n\nОбычный текст.\n")).toEqual({ secrets: [], notices: [] });
  });

  it("names the kinds in the stored reason, never the value", () => {
    const reason = keptOutReason(["secret:database-url", "secret:private-key"]);
    expect(reason).toBe("kept out of the index: suspected secret (database-url, private-key); remove it from the file to index it");
  });
});
