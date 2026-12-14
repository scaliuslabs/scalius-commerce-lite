// Shared by the sanitizer's safety tests (html-sanitize.fixed-point.test.ts and
// html-sanitize.browser.test.ts): hostile payloads, the containers a browser
// reads as non-markup, and the checks that an output is inert and a fixed point.
// Needs a DOM (`@vitest-environment happy-dom`) for `domFindings`.
import { expect } from "vitest";
import { isTag, type ChildNode } from "domhandler";
import { parseDocument } from "htmlparser2";

const KEPT_TAGS = new Set([
  "a", "abbr", "article", "aside", "b", "blockquote", "br", "button", "caption", "code", "col", "colgroup", "dd",
  "del", "details", "div", "dl", "dt", "em", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "i", "iframe", "img", "ins", "li", "main", "mark", "nav", "ol", "p", "picture", "pre", "s",
  "section", "small", "source", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th",
  "thead", "tr", "u", "ul",
]);
const VIDEO_SRC = /^https:\/\/(?:www\.youtube-nocookie\.com\/embed\/|player\.vimeo\.com\/video\/)/;

/** Why an element a parser built from sanitized output is not inert; null when it is. */
function unsafeElement(tag: string, attributes: Array<[string, string]>, childCount: number): string | null {
  if (!KEPT_TAGS.has(tag)) return `<${tag}> written`;
  for (const [name, value] of attributes) {
    if (name.startsWith("on")) return `${tag}[${name}]`;
    if (name === "id" || name === "name") return `${tag}[${name}] (clobbering)`;
    if ((name === "href" || name === "src") && /^\s*(?:javascript|vbscript|data:(?!image\/))/i.test(value)) return `${tag}[${name}=${value}]`;
    if (name === "style" && /url\(|position|expression|@import|\\/i.test(value)) return `${tag}[style=${value}]`;
    if (name === "srcdoc" || name === "formaction" || name === "action") return `${tag}[${name}]`;
  }
  if (tag === "iframe") {
    const src = attributes.find(([name]) => name === "src")?.[1] ?? "";
    if (!VIDEO_SRC.test(src)) return `iframe src ${src}`;
    if (childCount > 0) return "iframe with content";
  }
  return null;
}

/** Inert as htmlparser2 reads it (the sanitizer's own parser). */
export function parserFindings(html: string): string[] {
  const findings: string[] = [];
  const visit = (nodes: ChildNode[]) => {
    for (const node of nodes) {
      if (node.type === "comment" || node.type === "cdata" || node.type === "directive") findings.push(`${node.type} written`);
      if (!isTag(node)) continue;
      const finding = unsafeElement(node.name, Object.entries(node.attribs), node.children.length);
      if (finding) findings.push(finding);
      visit(node.children);
    }
  };
  visit(parseDocument(html, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true }).children);
  return findings;
}

/** Inert as a browser-grade DOM (happy-dom) reads it. */
export function domFindings(html: string): string[] {
  const template = document.createElement("template");
  template.innerHTML = html;
  const findings: string[] = [];
  for (const element of template.content.querySelectorAll("*")) {
    const finding = unsafeElement(
      element.tagName.toLowerCase(),
      [...element.attributes].map((attribute) => [attribute.name.toLowerCase(), attribute.value]),
      element.childNodes.length,
    );
    if (finding) findings.push(finding);
  }
  return findings;
}

/** A sanitizer's output for `input` is inert to both a tree parser and a DOM, however its parser recovered the markup. */
export function expectInert(sanitize: (html: string) => string, input: string) {
  const once = sanitize(input);
  expect(parserFindings(once), `unsafe output ${JSON.stringify(once)} for ${JSON.stringify(input)}`).toEqual([]);
  expect(domFindings(once), `unsafe DOM ${JSON.stringify(once)} for ${JSON.stringify(input)}`).toEqual([]);
}

/** `expectInert`, and sanitizing the output again changes nothing. */
export function expectSafeFixedPoint(sanitize: (html: string) => string, input: string) {
  const once = sanitize(input);
  expect(sanitize(once), `not a fixed point for ${JSON.stringify(input)}`).toBe(once);
  expectInert(sanitize, input);
}

export const PAYLOADS = [
  "<img src=x onerror=alert(1)>",
  "&lt;img src=x onerror=alert(1)&gt;",
  "&amp;lt;img src=x onerror=alert(1)&amp;gt;",
  "&#60;img src=x onerror=alert(1)&#62;",
  "&#x3c;svg onload=alert(1)&#x3e;",
  "<script>alert(1)</script>",
  "&lt;script&gt;alert(1)&lt;/script&gt;",
  "<svg><script>alert(1)</script></svg>",
  '<a href="javascript:alert(1)">x</a>',
  '<a href="java&#x09;script:alert(1)">x</a>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>',
  "</noscript><img src=x onerror=alert(1)>",
  "</xmp><img src=x onerror=alert(1)>",
  "</textarea><img src=x onerror=alert(1)>",
  "</title><img src=x onerror=alert(1)>",
  "</style><img src=x onerror=alert(1)>",
  "<!--><img src=x onerror=alert(1)>-->",
  '<p title="</noscript><img src=x onerror=alert(1)>">t</p>',
  '<div style="position:fixed;inset:0;background:url(javascript:alert(1))">cover</div>',
  '<form><button formaction="javascript:alert(1)">go</button></form>',
  '<a id="config" name="config">clobber</a>',
];

/** Every container whose content a browser does not read as markup, foreign content, and markup-less wrappers. */
export const CONTAINERS: Array<(inner: string) => string> = [
  ...["noscript", "xmp", "style", "script", "textarea", "title", "iframe", "noembed", "noframes", "plaintext", "template", "svg", "math", "select", "option", "object", "custom-card", "form", "font"].flatMap((tag) => [
    (inner: string) => `<${tag}>${inner}</${tag}>`,
    (inner: string) => `<${tag.toUpperCase()}>${inner}</${tag.toUpperCase()}>`,
    (inner: string) => `<${tag[0]!.toUpperCase()}${tag.slice(1)} class="x">${inner}`,
    (inner: string) => `<${tag} >${inner}</${tag} >`,
    (inner: string) => `<${tag}/>${inner}`,
  ]),
  (inner) => `<!--${inner}-->`,
  (inner) => `<![CDATA[${inner}]]>`,
  (inner) => `<svg><foreignObject>${inner}</foreignObject></svg>`,
  (inner) => `<math><mi><mglyph><style>${inner}</style></mglyph></mi></math>`,
  (inner) => `<p>${inner}</p>`,
  (inner) => `<table><tr><td>${inner}</td></tr></table>`,
  (inner) => `<a href="/x">${inner}</a>`,
  (inner) => `<div class="rich-video-embed"><iframe src="https://www.youtube.com/watch?v=dQw4w9WgXcQ">${inner}</iframe></div>`,
];

