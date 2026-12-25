/**
 * Whether opening a stored text in the editor would lose formatting the store
 * shows. The store allows more HTML than the editor has parts for (an import
 * or an agent writes a caption, a small print, a definition list), and the
 * editor drops what it does not know as it loads. Measured, not listed: the
 * characters under each kind of element, before and after, so a kind the
 * store allows later is noticed too. The same for what an attribute shows:
 * a direction, a list's lettering, a cell's alignment and width.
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
/** Attributes a buyer sees or hears, with the value that is the same as none. */
const SHOWN_ATTRIBUTES: Readonly<Record<string, string | null>> = { dir: null, lang: null, title: null, type: null, start: "1", reversed: null, colspan: "1", rowspan: "1" };
/** Inline styles that place text; the editor writes the rest of a photo's and a table's itself. */
const SHOWN_STYLES: Readonly<Record<string, readonly string[]>> = { "text-align": ["left", "start"], width: ["auto"] };

/** What one element adds to how the text in it looks. */
function shownBy(element: Element): string[] {
  const kinds = GROUPING.has(element.localName) ? [] : [SAME[element.localName] ?? element.localName];
  for (const [name, none] of Object.entries(SHOWN_ATTRIBUTES)) {
    const value = element.getAttribute(name);
    if (value !== null && value !== none) kinds.push(`${name}=${value}`);
  }
  for (const declaration of (element.getAttribute("style") ?? "").split(";")) {
    const [property = "", value = ""] = declaration.split(":").map((part) => part.trim());
    if (value && SHOWN_STYLES[property]?.includes(value) === false) kinds.push(`${property}:${value}`);
  }
  return kinds;
}

function measure(html: SafeHtml): Map<string, number> {
  // An inert document, only counted: nothing of it reaches the page.
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const amounts = new Map<string, number>();
  const add = (kind: string, amount: number) => amounts.set(kind, (amounts.get(kind) ?? 0) + amount);
  for (const element of body.querySelectorAll(WITHOUT_TEXT)) for (const kind of shownBy(element)) add(kind, 1);
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const length = (walker.currentNode.nodeValue ?? "").replace(/\s+/g, "").length;
    if (length === 0) continue;
    const kinds = new Set<string>();
    for (let parent = walker.currentNode.parentElement; parent && parent !== body; parent = parent.parentElement) {
      for (const kind of shownBy(parent)) kinds.add(kind);
    }
    for (const kind of kinds) add(kind, length);
  }
  return amounts;
}

export function losesFormatting(stored: SafeHtml, edited: SafeHtml): boolean {
  const after = measure(edited);
  return [...measure(stored)].some(([kind, amount]) => (after.get(kind) ?? 0) < amount);
}
