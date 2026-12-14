import { parseDocument } from "htmlparser2";
import type { ParsedNode } from "./html-node";
import { UNTRUSTED_HTML_PARSING, untrustedHtml } from "./html-writer";

/**
 * Untrusted HTML read into a tree by htmlparser2: the parser of the API and
 * storefront Workers, and of tests. `html-sanitize.ts` imports it as
 * `#html-parse`, which a browser bundle resolves to `html-parse.browser.ts`
 * (packages/shared/package.json), so the dashboard does not carry htmlparser2.
 */
export function parseHtml(html: string): ParsedNode[] {
  return parseDocument(untrustedHtml(html), UNTRUSTED_HTML_PARSING).children;
}
