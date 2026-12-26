/**
 * Inventory of direct `active = true` uses (WP-589 F31, peer review 26.12).
 *
 * Every read that indexes or serves a personal source must go through searchableCondition (the
 * person's search list). A bare `active = true` is allowed only for the technical uses below. A new
 * one makes this test fail: either use searchableCondition, or add it here with the reason.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");

const ALLOWED: Record<string, { count: number; reason: string }> = {
  "layers/search-list.ts": { count: 1, reason: "the rule itself: searchable = active AND on the list" },
  "index.ts": { count: 1, reason: "/provision-bridge-scopes: ownership check before a write-scope grant, no content" },
  "layers/team-github.ts": { count: 1, reason: "activeTeamBinding: team binding table, not user_sources" },
  "layers/personal.ts": {
    count: 9,
    reason: "delete of a document after a remote delete (snapshot and its fence, the source already came "
      + "from the gated context); list_sources inventory of unlisted sources (names only); team "
      + "subscription flag; and five writes that SET active = true in connect paths",
  },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("direct active checks outside the search list rule (WP-589 F31)", () => {
  it("are only the allowed technical ones", () => {
    const found: Record<string, number> = {};
    for (const file of sourceFiles(SRC)) {
      const count = (readFileSync(file, "utf8").match(/\bactive\s*=\s*true\b/g) ?? []).length;
      if (count > 0) found[relative(SRC, file)] = count;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, { count }]) => [file, count])));
  });
});
