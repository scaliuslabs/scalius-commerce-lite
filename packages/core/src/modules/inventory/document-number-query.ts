// A staff search box that holds a document number: `1001`, `#1001`, `PO-1001`,
// `T 1001`. Read by one pass over the characters, never by a backtracking
// pattern, and refused past a short length, so a long query costs nothing.

const MAX_QUERY_LENGTH = 64;
const MAX_DIGITS = 9;

function isSpace(char: string | undefined): boolean {
  return char !== undefined && char.trim() === "";
}

/**
 * The number a search query names for a document whose number is written with
 * `prefix` (`po`, `t`; lower case): an optional `#`, the optional prefix and an
 * optional `-`, each followed by any spaces, then one to nine digits. Null for
 * anything else.
 */
export function documentNumberFromQuery(query: string, prefix: string): number | null {
  const text = query.trim();
  if (text.length === 0 || text.length > MAX_QUERY_LENGTH) return null;
  let at = 0;
  const skipSpaces = () => {
    while (isSpace(text[at])) at += 1;
  };
  if (text[at] === "#") at += 1;
  skipSpaces();
  if (text.slice(at, at + prefix.length).toLowerCase() === prefix) at += prefix.length;
  skipSpaces();
  if (text[at] === "-") at += 1;
  skipSpaces();
  const digits = text.slice(at);
  if (digits.length === 0 || digits.length > MAX_DIGITS) return null;
  for (const char of digits) if (char < "0" || char > "9") return null;
  return Number(digits);
}
