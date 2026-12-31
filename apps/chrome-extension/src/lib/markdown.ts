// The small Markdown subset models answer in, parsed to a tree the panel draws
// as React elements: never HTML, so model or store text cannot inject markup.
// Links keep only http(s) targets.

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "break" };

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "list"; ordered: boolean; items: Inline[][] }
  | { type: "code"; text: string }
  | { type: "table"; header: Inline[][]; rows: Inline[][][] }
  | { type: "rule" };

const LIST_ITEM = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Parses inline marks: `code`, **strong**, *em* / _em_, [text](url) and bare URLs. */
export function parseInline(source: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ type: "text", text });
    text = "";
  };
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    let match: RegExpMatchArray | null;
    if (rest[0] === "\n") {
      flush();
      out.push({ type: "break" });
      i += 1;
    } else if ((match = rest.match(/^`([^`\n]+)`/))) {
      flush();
      out.push({ type: "code", text: match[1]! });
      i += match[0].length;
    } else if ((match = rest.match(/^\*\*(?=\S)([\s\S]*?\S)\*\*/))) {
      flush();
      out.push({ type: "strong", children: parseInline(match[1]!) });
      i += match[0].length;
    } else if ((match = rest.match(/^(?:\*(?=[^\s*])([^*\n]*?[^\s*])\*|_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9]))/)) && !/[A-Za-z0-9]$/.test(text)) {
      flush();
      out.push({ type: "em", children: parseInline(match[1] ?? match[2]!) });
      i += match[0].length;
    } else if ((match = rest.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/))) {
      const href = safeHref(match[2]!);
      flush();
      out.push(href ? { type: "link", href, children: parseInline(match[1]!) } : { type: "text", text: match[1]! });
      i += match[0].length;
    } else if ((match = rest.match(/^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/)) && !/[A-Za-z0-9]$/.test(text)) {
      const href = safeHref(match[0]);
      flush();
      out.push(href ? { type: "link", href, children: [{ type: "text", text: match[0] }] } : { type: "text", text: match[0] });
      i += match[0].length;
    } else {
      text += rest[0];
      i += 1;
    }
  }
  flush();
  return out;
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/** Parses a message into blocks. Unfinished input (a reply still streaming) parses too. */
export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", children: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fence = line.match(/^\s*```/);
    if (fence) {
      endParagraph();
      const code: string[] = [];
      for (i += 1; i < lines.length && !/^\s*```/.test(lines[i]!); i += 1) code.push(lines[i]!);
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    if (!line.trim()) {
      endParagraph();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      endParagraph();
      blocks.push({ type: "heading", level: heading[1]!.length, children: parseInline(heading[2]!.replace(/\s+#+\s*$/, "")) });
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      endParagraph();
      blocks.push({ type: "rule" });
      continue;
    }
    if (line.includes("|") && TABLE_DIVIDER.test(lines[i + 1] ?? "")) {
      endParagraph();
      const header = tableCells(line).map(parseInline);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim(); i += 1) rows.push(tableCells(lines[i]!).map(parseInline));
      i -= 1;
      blocks.push({ type: "table", header, rows });
      continue;
    }
    const item = line.match(LIST_ITEM);
    if (item) {
      endParagraph();
      const ordered = item[2] !== undefined;
      const items: Inline[][] = [];
      for (; i < lines.length; i += 1) {
        const next = lines[i]!.match(LIST_ITEM);
        if (!next || (next[2] !== undefined) !== ordered) break;
        let text = next[3]!;
        // A wrapped item continues on indented lines.
        while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]!) && !LIST_ITEM.test(lines[i + 1]!)) text += `\n${lines[++i]!.trim()}`;
        items.push(parseInline(text));
      }
      i -= 1;
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    paragraph.push(line);
  }
  endParagraph();
  return blocks;
}
