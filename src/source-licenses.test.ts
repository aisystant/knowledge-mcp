import { describe, expect, it } from "vitest";
import { buildSearchToolResponse, withPlatformLicense, type SearchResult } from "./index.js";
import { NO_LICENSE_NOTE, licenseFieldsOf, licenseFooter } from "./source-licenses.js";

const hit = (source: string): SearchResult => ({
  id: 1,
  filename: "a.md",
  content: "text",
  source,
  source_type: "pack",
  score: 0.9,
  github_url: null,
});

describe("source licenses", () => {
  it("states the recorded license and attribution of a known source", () => {
    expect(licenseFieldsOf("FPF")).toEqual({
      license: "CC-BY-4.0",
      license_url: "https://creativecommons.org/licenses/by/4.0/",
      attribution: "Anatoly Levenchuk, First Principles Framework (FPF)",
    });
  });

  it("reports a source without a recorded license as unlicensed, not open", () => {
    expect(licenseFieldsOf("docs-courses")).toEqual({
      license: null,
      license_url: null,
      attribution: null,
      license_note: NO_LICENSE_NOTE,
    });
  });

  it("closes a plain-text document with its license, or with the unlicensed note", () => {
    expect(licenseFooter("PACK-personal")).toBe(
      "\n\n[Source: PACK-personal. License: MIT (https://opensource.org/license/mit). Attribution: AISYSTANT, PACK-personal (Copyright (c) 2025 AISYSTANT).]",
    );
    expect(licenseFooter("PACK-ecosystem")).toBe(
      "\n\n[Source: PACK-ecosystem. License: CC-BY-4.0 (https://creativecommons.org/licenses/by/4.0/).]",
    );
    expect(licenseFooter("docs-courses")).toBe(`\n\n[Source: docs-courses. ${NO_LICENSE_NOTE}]`);
  });

  it("adds license fields only to entries of platform sources", () => {
    expect(withPlatformLicense({ source: "PACK-ecosystem", filename: "x.md" })).toEqual({
      source: "PACK-ecosystem",
      filename: "x.md",
      license: "CC-BY-4.0",
      license_url: "https://creativecommons.org/licenses/by/4.0/",
      attribution: null,
    });
    const personal = { source: "my-notes", filename: "x.md" };
    expect(withPlatformLicense(personal)).toBe(personal);
  });

  it("puts the license on each search hit and keeps one content block", () => {
    const response = buildSearchToolResponse(1, [hit("FPF"), hit("my-notes")]);
    const content = (response.result as { content: { text: string }[] }).content;
    expect(content).toHaveLength(1);
    const hits = JSON.parse(content[0].text);
    expect(hits[0]).toMatchObject({ source: "FPF", license: "CC-BY-4.0" });
    expect(hits[1]).not.toHaveProperty("license");
  });
});
