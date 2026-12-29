/**
 * Spellings of a work product number in repository paths.
 *
 * The IWE template's create-wp.sh and the create_wp tool name the card folder with at least three
 * digits (inbox/WP-034/WP-034.md); older repositories have unpadded folders (inbox/WP-34/WP-34.md).
 * Both are the same work product.
 */

/** Folder names of a work product, the padded one (what the tools create) first. */
export function wpFolderNames(wp: number): string[] {
  const plain = `WP-${wp}`;
  const padded = `WP-${String(wp).padStart(3, "0")}`;
  return padded === plain ? [plain] : [padded, plain];
}
