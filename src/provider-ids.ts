// Identifier checks shared by the platform-search and personal-search embedding paths.
// WP-560 F23: the personal path logged no provider ids at all because these lived in index.ts.

export const SAFE_REQUEST_ID_RE = /^[\w.\-]{1,128}$/;
export const SAFE_CF_RAY_RE = /^[\w.\-]{1,64}$/;

export function safeHeaderValue(value: string | null | undefined, pattern: RegExp): string | null {
  return value && pattern.test(value) ? value : null;
}

// Last line of defence: a shape regex cannot stop a reflected secret such as
// "sk-secret-echo", so every provider-controlled string is also checked against
// both secrets (the API key and the embedding input) before it is logged.
// A value is treated as an echo when it contains the whole secret, is itself a
// substring of the secret, or shares a LEAK_WINDOW-char window with it. The
// window slides by 1, so a fragment that straddles a block boundary is caught.
// The threshold is deliberate: a wrapper sharing fewer than LEAK_WINDOW chars
// with a secret is not treated as a leak (short overlaps are coincidence for
// identifiers). One rule for both secrets.
const LEAK_WINDOW = 16;

function echoesSecret(value: string, secret: string): boolean {
  if (!secret) return false;
  if (value.includes(secret) || secret.includes(value)) return true;
  // "value contains a window of the secret" is the same statement as "a window of
  // the value occurs in the secret". Sliding over the short value (<=128 chars)
  // bounds the number of windows and allocations by the value, not by the secret.
  // Each includes() over a huge secret is still linear, so an unbounded query is
  // a cost to cap upstream, not here.
  for (let i = 0; i + LEAK_WINDOW <= value.length; i++) {
    if (secret.includes(value.slice(i, i + LEAK_WINDOW))) return true;
  }
  return false;
}

export function containsSensitiveFragment(value: string, apiKey: string, text: string): boolean {
  return !!value && (echoesSecret(value, apiKey) || echoesSecret(value, text));
}
