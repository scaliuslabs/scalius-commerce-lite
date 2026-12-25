/**
 * Whether opening a stored text in the editor would lose formatting the store
 * shows. The store allows more HTML than the editor has parts for (an import
 * or an agent writes a caption, a small print, a definition list), and the
 * editor drops what it does not know as it loads. Measured, not listed: the
 * characters under each kind of element, before and after, so a kind the
 * store allows later is noticed too.
 */
import type { SafeHtml } from "@scalius/shared/html-sanitize";

/** Two names of one thing: the editor writes the second. */
const SAME: Readonly<Record<string, string>> = { b: "strong", i: "em", del: "s" };
/** Elements that only group: losing one changes nothing a buyer reads. */
const GROUPING = new Set([
  "html", "head", "body", "p", "div", "span", "section", "article", "main", "header", "footer", "nav", "aside",
  "figure", "picture", "source", "br", "thead", "tbody", "tfoot", "colgroup", "col",
]);
const WITHOUT_TEXT = "hr, img, iframe";

function measure(html: SafeHtml): Map<string, number> {
  // An inert document, only counted: nothing of it reaches the page.
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const amounts = new Map<string, number>();
  const add = (kind: string, amount: number) => amounts.set(kind, (amounts.get(kind) ?? 0) + amount);
  for (const element of body.querySelectorAll(WITHOUT_TEXT)) add(element.localName, 1);
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const length = (walker.currentNode.nodeValue ?? "").replace(/\s+/g, "").length;
    if (length === 0) continue;
    const kinds = new Set<string>();
    for (let parent = walker.currentNode.parentElement; parent && parent !== body; parent = parent.parentElement) {
      if (!GROUPING.has(parent.localName)) kinds.add(SAME[parent.localName] ?? parent.localName);
    }
    for (const kind of kinds) add(kind, length);
  }
  return amounts;
}

export function losesFormatting(stored: SafeHtml, edited: SafeHtml): boolean {
  const after = measure(edited);
  return [...measure(stored)].some(([kind, amount]) => (after.get(kind) ?? 0) < amount);
}
