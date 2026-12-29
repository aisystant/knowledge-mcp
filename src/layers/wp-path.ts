/**
 * Spellings of a work product number in repository paths.
 *
 * The IWE template's create-wp.sh and the create_wp tool name the card folder with at least three
 * digits (inbox/WP-034/WP-034.md); older repositories have unpadded folders (inbox/WP-34/WP-34.md).
 * Both are the same work product.
 */

/** Regular expression source of a folder number: 34 or 034. Longer padding (0034) is written by no tool. */
const WP_FOLDER_NUMBER = "0(?:0[1-9]|[1-9][0-9])|[1-9][0-9]{0,5}";

/** A work product mailbox path; group 1 is the number as its folder spells it. */
export const WP_INBOX_PATH = new RegExp(`^inbox/WP-(${WP_FOLDER_NUMBER})/INBOX\\.md$`);

/** Folder names of a work product, the padded one (what the tools create) first. */
export function wpFolderNames(wp: number): string[] {
  const plain = `WP-${wp}`;
  const padded = `WP-${String(wp).padStart(3, "0")}`;
  return padded === plain ? [plain] : [padded, plain];
}
