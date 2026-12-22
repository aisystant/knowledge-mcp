/**
 * License and attribution of the platform sources.
 *
 * The knowledge server already decides which platform sources are readable
 * (PLATFORM_ALLOWED_SOURCES); it also states under which terms each one may be
 * reused, so every client (Open, the subscription gateway, the bot) gets the
 * same answer and none of them keeps its own copy (owner decision 2026-12-21,
 * WP-581, after review of method-library #49).
 *
 * Values were checked against the LICENSE file of each repository on
 * 2026-12-14 and moved here unchanged from method-library. A source without an
 * entry is reported as unlicensed rather than guessed.
 */

export type SourceLicense = {
  license: string;
  license_url: string;
  attribution: string | null;
};

export type LicenseFields = {
  license: string | null;
  license_url: string | null;
  attribution: string | null;
  license_note?: string;
};

const CC_BY = "https://creativecommons.org/licenses/by/4.0/";

export const SOURCE_LICENSES: Readonly<Record<string, SourceLicense>> = {
  FPF: { license: "CC-BY-4.0", license_url: CC_BY, attribution: "Anatoly Levenchuk, First Principles Framework (FPF)" },
  "PACK-digital-platform": { license: "CC-BY-4.0", license_url: CC_BY, attribution: "MIM, PACK-digital-platform" },
  "PACK-ecosystem": { license: "CC-BY-4.0", license_url: CC_BY, attribution: null },
  "PACK-personal": {
    license: "MIT",
    license_url: "https://opensource.org/license/mit",
    attribution: "AISYSTANT, PACK-personal (Copyright (c) 2025 AISYSTANT)",
  },
};

export const NO_LICENSE_NOTE =
  "No license is recorded for this source: do not call it open or freely reusable; name the source and link to it only.";

export function licenseFieldsOf(source: string): LicenseFields {
  const known = Object.hasOwn(SOURCE_LICENSES, source) ? SOURCE_LICENSES[source] : undefined;
  return known
    ? { ...known }
    : { license: null, license_url: null, attribution: null, license_note: NO_LICENSE_NOTE };
}

/** One closing line for a plain-text document, which has no fields to carry the license. */
export function licenseFooter(source: string): string {
  const { license, license_url, attribution, license_note } = licenseFieldsOf(source);
  if (license === null) return `\n\n[Source: ${source}. ${license_note}]`;
  const by = attribution ? ` Attribution: ${attribution}.` : "";
  return `\n\n[Source: ${source}. License: ${license} (${license_url}).${by}]`;
}
