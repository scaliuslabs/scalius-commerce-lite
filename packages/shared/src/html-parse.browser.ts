import type { ParsedNode } from "./html-node";
import { untrustedHtml } from "./html-writer";

/**
 * Untrusted HTML read into a tree by the browser's own parser, for the
 * dashboard (`#html-parse` resolves here for a browser bundle). The document
 * is `document.implementation.createHTMLDocument`'s: it has no browsing
 * context, so parsing runs no script and loads nothing. Only the sanitizer's
 * allowlist and writer decide what is kept; this reads the markup into the
 * same node shape as `html-parse.ts`. HTML5 error recovery differs from
 * htmlparser2's for malformed markup (misnested tags, tables, a stray `<p>`),
 * so such input can come out shaped differently; well-formed markup comes out
 * the same (html-sanitize.browser.test.ts).
 */
export function parseHtml(html: string): ParsedNode[] {
  const body = document.implementation.createHTMLDocument("").body;
  body.innerHTML = untrustedHtml(html);
  const root: ParsedNode[] = [];
  // An explicit stack: nesting depth never costs call stack.
  const stack: Array<{ from: NodeListOf<ChildNode>; into: ParsedNode[]; index: number }> = [{ from: body.childNodes, into: root, index: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const node = frame.from[frame.index++];
    if (!node) {
      stack.pop();
      continue;
    }
    if (node.nodeType === 3) {
      frame.into.push({ type: "text", data: node.nodeValue ?? "" });
    } else if (node.nodeType === 8) {
      frame.into.push({ type: "comment" });
    } else if (node.nodeType === 1) {
      const element = node as Element;
      const attribs: Record<string, string> = Object.create(null);
      for (const attribute of element.attributes) attribs[attribute.name.toLowerCase()] = attribute.value;
      const children: ParsedNode[] = [];
      frame.into.push({ type: "tag", name: element.localName.toLowerCase(), attribs, children });
      stack.push({ from: element.childNodes, into: children, index: 0 });
    }
  }
  return root;
}
