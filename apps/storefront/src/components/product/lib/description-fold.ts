// Where a long description folds: before a block, never inside a table, a
// list or a picture, and never right after a heading. A paragraph alone may
// be cut, at the end of a line. The server works it out from the text (a
// phone's lines), so nothing is measured or moved in the browser.
import { htmlToPlainText, sanitizeHtml } from "@scalius/shared/html-sanitize";

export interface DescriptionFold {
  /** What stands from the start. */
  shown: string;
  /** What a press opens; null: nothing after the paragraph that is cut. */
  rest: string | null;
  /** The last paragraph shown is longer than its lines (`FOLD_LINES`). */
  cut: boolean;
}

/** Lines a paragraph that is cut keeps. */
export const FOLD_LINES = 7;
const LINE = 26;
/** Letters on a line of a phone. */
const LETTERS = 40;
/** What stands before the fold, about: px of a phone. */
const SHOWN = FOLD_LINES * LINE;
/** Less than this behind the fold is not worth a press. */
const WORTH = 120;
const VOID = /^(?:area|br|col|embed|hr|img|input|source|track|wbr)$/;

interface Block { html: string; tag: string; height: number }

const lines = (text: string) => Math.max(1, Math.ceil(text.length / LETTERS));

function heightOf(tag: string, html: string): number {
  const pictures = html.match(/<(?:img|video|iframe)\b/g)?.length ?? 0;
  const text = htmlToPlainText(html).trim();
  if (tag === "table" || html.includes("<table")) return (html.match(/<tr\b/g)?.length ?? 1) * 44;
  const items = [...html.matchAll(/<li\b[^>]*>(.*?)(?=<li\b|<\/[uo]l>)/gs)];
  if (items.length > 0) return items.reduce((sum, [, item]) => sum + lines(htmlToPlainText(item)) * LINE + 4, 0);
  return pictures * 220 + (text || !pictures ? lines(text) * LINE : 0) + 12;
}

/** The blocks of a text one after another. The sanitizer wrote it: every tag is closed, and no value holds a `<` or `>`. */
function blocksOf(html: string): Block[] {
  const blocks: Block[] = [];
  let depth = 0;
  let start = 0;
  let tag = "";
  const end = (at: number) => {
    const part = html.slice(start, at);
    if (part.trim()) blocks.push({ html: part, tag, height: heightOf(tag, part) });
    start = at;
    tag = "";
  };
  for (const found of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)\b[^>]*>/g)) {
    const [whole, closes, name] = found as unknown as [string, string, string];
    if (depth === 0 && !closes && /^(?:p|h[1-6]|ul|ol|table|figure|div|section|blockquote|pre|hr|details|iframe|video)$/.test(name)) {
      end(found.index);
      tag = name;
    }
    if (closes) depth -= 1;
    else if (!VOID.test(name)) depth += 1;
    if (depth === 0 && tag && (closes || name === "hr")) end(found.index + whole.length);
  }
  end(html.length);
  return blocks;
}

const isHeading = ({ tag }: Block) => /^h[1-6]$/.test(tag);

/** Null: the text stands whole. */
export function foldDescription(content: string): DescriptionFold | null {
  const blocks = blocksOf(sanitizeHtml(content));
  let at = 0;
  let height = 0;
  /** Of `height`, what is no heading. */
  let words = 0;
  let cut = false;
  for (; at < blocks.length; at += 1) {
    const block = blocks[at]!;
    if (height + block.height > SHOWN) {
      if (words >= SHOWN / 2) break;
      // Next to nothing stands yet: a picture, a list or a table stands whole, a paragraph with its first lines.
      cut = block.tag === "p" && !block.html.includes("<img") && block.height > SHOWN;
      at += 1;
      break;
    }
    height += block.height;
    if (!isHeading(block)) words += block.height;
  }
  while (at > 0 && !cut && isHeading(blocks[at - 1]!)) at -= 1;
  const hidden = blocks.slice(at).reduce((sum, block) => sum + block.height, 0) + (cut ? blocks[at - 1]!.height - SHOWN : 0);
  if (at === 0 || hidden < WORTH) return null;
  const join = (part: Block[]) => part.map(({ html }) => html).join("");
  return { shown: join(blocks.slice(0, at)), rest: at < blocks.length ? join(blocks.slice(at)) : null, cut };
}
