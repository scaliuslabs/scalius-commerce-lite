/** Elements without an end tag. */
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** Elements whose content is text, not markup. */
const RAW = new Set(["script", "style", "textarea", "title"]);
/** Elements that take no place on the page. */
const UNSEEN = new Set(["script", "style", "link", "meta", "template"]);
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;

/**
 * A page part's markup with the theme editor's mark on each of its outermost
 * elements. A preview so has exactly the elements a buyer's page has: a
 * wrapper around the part would break every style that looks at what stands
 * beside it. One that has a mark of its own keeps it.
 */
export function markThemeEditorPart(html: string, id: string): string {
  let depth = 0;
  let out = "";
  let copied = 0;
  TOKEN.lastIndex = 0;
  for (let token = TOKEN.exec(html); token; token = TOKEN.exec(html)) {
    const [text, closes, tag, attributes] = token;
    if (!tag) continue;
    const name = tag.toLowerCase();
    if (closes) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && !UNSEEN.has(name) && !/\sdata-theme-section-id=/.test(attributes!)) {
      const at = token.index + 1 + tag.length;
      out += `${html.slice(copied, at)} data-theme-section-id="${id}"`;
      copied = at;
    }
    if (VOID.has(name) || attributes!.endsWith("/")) continue;
    if (RAW.has(name)) {
      const end = html.toLowerCase().indexOf(`</${name}`, token.index + text.length);
      if (end < 0) break;
      TOKEN.lastIndex = html.indexOf(">", end) + 1;
      continue;
    }
    depth += 1;
  }
  return out + html.slice(copied);
}
