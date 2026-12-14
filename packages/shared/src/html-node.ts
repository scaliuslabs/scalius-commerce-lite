/**
 * The tree both HTML parsers hand the sanitizer (`html-parse.ts`: htmlparser2
 * for Workers and tests; `html-parse.browser.ts`: the browser's own parser for
 * the dashboard). It is the part of domhandler's node shape the sanitizer
 * reads: `type` is "text", "tag"/"script"/"style" (an element), or any other
 * word for a node the sanitizer skips (comment, CDATA, doctype).
 */
export interface ParsedNode {
  readonly type: string;
  /** A text node's text. */
  readonly data?: string;
  /** An element's lower-case name. */
  readonly name?: string;
  /** An element's attributes, names lower case, the first of a repeated name. */
  readonly attribs?: Record<string, string>;
  readonly children?: ParsedNode[];
}

export interface ParsedText extends ParsedNode {
  readonly data: string;
}

export interface ParsedElement extends ParsedNode {
  readonly name: string;
  readonly attribs: Record<string, string>;
  readonly children: ParsedNode[];
}

export function isText(node: ParsedNode): node is ParsedText {
  return node.type === "text";
}

export function isTag(node: ParsedNode): node is ParsedElement {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}
