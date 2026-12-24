// What the indexer does with a file of an open repository (DP.ARCH.015 §3.4, WP-589 F31 slice 2, part 2).
//
// At connect and at every rebuild each file passes the same screen as a window write. Pilot decision
// 24.12.2026 (variant A): a file with a suspected secret of a known shape (database URL with a
// password, private key, API key...) stays out of the index; e-mail addresses, phone numbers and
// random-looking strings only count and are shown to the owner, the file is still indexed. The rule for
// e-mail and phone is an open question of §8; random-looking strings would keep about one file in ten
// of a working repository out (commit hashes, links), measured 24.12 on real repositories.

import { screenDocumentKinds } from "./intake-screen.js";

export interface IndexScreen {
  /** Secret kinds found: the file is kept out of the index. */
  readonly secrets: string[];
  /** Other kinds found (email, phone, high-entropy-string): counted for the owner, the file is indexed. */
  readonly notices: string[];
}

export function screenForIndex(content: string): IndexScreen {
  const kinds = screenDocumentKinds(content);
  return {
    secrets: kinds.filter(kind => kind.startsWith("secret:")),
    notices: kinds.filter(kind => !kind.startsWith("secret:")),
  };
}

/** The reason stored for a file kept out: kinds only, never the matched text. */
export function keptOutReason(secrets: readonly string[]): string {
  return `kept out of the index: suspected secret (${secrets.map(kind => kind.slice("secret:".length)).join(", ")}); remove it from the file to index it`;
}
