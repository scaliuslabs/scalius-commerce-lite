// The one sanitizer for HTML an app gives the storefront: an allowlist for
// what its storefront module draws (sections, components, skins and app
// pages; packages/plugin-sdk/docs/storefront.md, "Security"). Content, table, list and
// form tags, `h1`, `video`, an SVG drawing subset, inline style that loads
// nothing (no `url()` or other loading function, no escapes, no comments),
// `id`s under the app's own prefix (`<app name>-…`, so markup never
// clobbers the page's ids), forms posting to a same-store path (on an app
// page, only to the app's own routes: `formsTo`; a POST form stamped with the
// app's id, `APP_FORM_OWNER_ATTRIBUTE`), islands, core embeds,
// deferred markup and schema.org JSON-LD (re-serialized; left out on a
// `noindex` page).
//
// Deferred markup (`STOREFRONT_DEFERRED_TAG`) is the one place a `<template>`
// is written: `<scalius-deferred data-hydrate="…" style="…"><template>…
// </template></scalius-deferred>`, the template its only child (whitespace
// aside) and written without attributes (no `shadowrootmode`). Its content
// passes this same check, within the same bounds, and keeps no core embed
// (the store cuts markup at embeds before it renders them) and no JSON-LD
// (the page's facts are never deferred). Deferred markup may nest. Any other
// shape is unwrapped, and a template anywhere else goes with its content.
//
// Always: no event handlers, no script-capable URLs (links: same-store
// paths, https, mailto/tel and fragments; images and video: https or
// same-store paths), no `name` outside form controls, no host-owned
// `data-sx-*` attributes. Unknown tags are unwrapped; executable or raw-text
// ones are dropped with their content. Input, output, depth and element count
// are bounded: over a bound the result is `ok: false` (render nothing), never
// truncated markup. An attribute value over its bound is left out: an island's
// `data-props` over `islandPropsBytes` (named in `oversizedProps`), any other
// over 2,000 characters.
//
// Parser differentials (mXSS) cannot change the result: the input is parsed
// into a tree and the output written from what is kept, through the one HTML
// writer the merchant sanitizer uses too (`../html-writer.ts`), every text escaped
// (`& < >`) and every attribute value quoted and escaped (`& < > "`). No
// raw-text, RCDATA or foreign-content trap is ever written (style, script,
// noscript, template, title, xmp, iframe, math, SVG foreignObject and
// animation; a textarea keeps its text only; JSON-LD is re-serialized with no
// `<`, `>` or `&`). So the browser reads exactly the tags written here,
// whatever htmlparser2 made of the input, and decoded entities stay text.
//
// Pure and deterministic: the storefront sanitizes every component's output
// before it renders it.

import { isTag, isText, type ChildNode, type Element } from "domhandler";
import { parseDocument } from "htmlparser2";
import { RAW_TEXT_ELEMENTS, UNTRUSTED_HTML_PARSING, VOID_ELEMENTS, escapeHtmlAttribute, escapeHtmlText, untrustedHtml, writeStartTag } from "../html-writer";
import { STOREFRONT_COMPONENT_LIMITS, STOREFRONT_DEFERRED_HYDRATION, STOREFRONT_DEFERRED_TAG, STOREFRONT_STYLE_FUNCTIONS } from "./storefront-protocol";
import { APP_FORM_OWNER_ATTRIBUTE } from "./app-form";

export interface PluginHtmlOptions {
  /** The app the markup belongs to: its id prefix (`<app name>-`). */
  pluginId: string;
  /** Forms post only to paths under this prefix (an app page: `/apps/<plugin id>/`); default any store path. */
  formsTo?: string;
  /** Keep schema.org JSON-LD (false on a `noindex` page). Default true. */
  jsonLd?: boolean;
}

export type PluginHtmlResult =
  | {
    ok: true;
    html: string;
    /** Elements and attributes left out (an author diagnostic). */
    dropped: number;
    /** Islands (by name, at most 8; an invalid name as "(invalid name)") whose `data-props` is over `islandPropsBytes`: left out, so they mount with no props. */
    oversizedProps: string[];
  }
  | { ok: false; reason: "too_large" | "too_complex" };

// ── Elements ──────────────────────────────────────────────────────────────

const CONTENT_TAGS = new Set([
  "a", "abbr", "article", "aside", "b", "bdi", "blockquote", "br", "button", "caption", "code", "dd", "del", "details",
  "div", "dl", "dt", "em", "figcaption", "figure", "footer", "form", "h2", "h3", "h4", "h5", "h6", "header", "hr",
  "i", "img", "input", "ins", "label", "li", "mark", "nav", "ol", "optgroup", "option", "p", "picture", "pre", "q",
  "s", "section", "select", "small", "source", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td",
  "textarea", "tfoot", "th", "thead", "time", "tr", "u", "ul",
]);

/** SVG drawing elements, by lower-case name, with the spelling written out. */
const SVG_TAGS: Readonly<Record<string, string>> = {
  svg: "svg", g: "g", path: "path", circle: "circle", ellipse: "ellipse", line: "line", polyline: "polyline",
  polygon: "polygon", rect: "rect", defs: "defs", lineargradient: "linearGradient", radialgradient: "radialGradient",
  stop: "stop", clippath: "clipPath",
};

const TAGS = new Set([...CONTENT_TAGS, "h1", "video", "scalius-island", "scalius-embed", ...Object.keys(SVG_TAGS)]);

/** Dropped with everything inside them (executable, raw text, foreign parsing, or loading); a textarea keeps its text only. */
const DROP_WITH_CONTENT: ReadonlySet<string> = new Set([
  ...[...RAW_TEXT_ELEMENTS].filter((tag) => tag !== "textarea"),
  "applet", "audio", "base", "canvas", "embed", "frame", "frameset", "head", "link", "math", "meta",
  "object", "param", "portal", "foreignobject", "animate", "animatemotion", "animatetransform", "set", "use", "image",
  "feimage", "mpath", "discard",
]);

// ── Attributes ────────────────────────────────────────────────────────────

const GENERAL_ATTRIBUTES = new Set(["class", "dir", "lang", "role", "title", "hidden"]);
/** What components may add on any element. */
const COMPONENT_GENERAL_ATTRIBUTES = new Set([
  ...GENERAL_ATTRIBUTES, "id", "style", "tabindex", "inert", "translate", "popover", "popovertarget", "popovertargetaction",
]);
const TAG_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  a: new Set(["href", "rel", "target", "hreflang"]),
  button: new Set(["type", "name", "value", "disabled"]),
  details: new Set(["open"]),
  form: new Set(["action", "method", "enctype"]),
  img: new Set(["src", "srcset", "sizes", "alt", "width", "height", "loading", "decoding"]),
  input: new Set([
    "type", "name", "value", "placeholder", "required", "min", "max", "step", "minlength", "maxlength", "pattern",
    "checked", "disabled", "readonly", "autocomplete", "inputmode", "size", "accept", "multiple",
  ]),
  ol: new Set(["start", "reversed", "type"]),
  optgroup: new Set(["label", "disabled"]),
  option: new Set(["value", "selected", "disabled", "label"]),
  select: new Set(["name", "required", "disabled", "multiple", "size"]),
  source: new Set(["srcset", "sizes", "media", "type", "width", "height"]),
  td: new Set(["colspan", "rowspan"]),
  textarea: new Set(["name", "rows", "cols", "minlength", "maxlength", "placeholder", "required", "disabled", "readonly"]),
  th: new Set(["colspan", "rowspan", "scope", "abbr"]),
  time: new Set(["datetime"]),
};
/** What components may add on these elements. */
const COMPONENT_TAG_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  img: new Set(["fetchpriority"]),
  input: new Set(["autofocus"]),
  label: new Set(["for"]),
  "scalius-embed": new Set(["kind"]),
  source: new Set(["src"]),
  video: new Set(["src", "poster", "preload", "muted", "loop", "playsinline", "controls", "autoplay", "width", "height"]),
};
/** SVG presentation attributes, by lower-case name, with the spelling written out. */
const SVG_ATTRIBUTES: Readonly<Record<string, string>> = Object.fromEntries([
  "viewBox", "preserveAspectRatio", "focusable", "fill", "fill-opacity", "fill-rule", "clip-rule", "clip-path",
  "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset",
  "stroke-miterlimit", "stroke-opacity", "opacity", "vector-effect", "pathLength", "transform", "d", "points", "cx",
  "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "width", "height", "offset", "stop-color", "stop-opacity",
  "gradientUnits", "gradientTransform", "fx", "fy", "spreadMethod", "clipPathUnits",
].map((name) => [name.toLowerCase(), name]));
/** An SVG attribute value: numbers, paths, colours and `url(#…)` references only. */
const SVG_VALUE = /^[\w\s#.,%()+-]{0,4000}$/;

const BOOLEAN_ATTRIBUTES = new Set([
  "hidden", "disabled", "required", "checked", "selected", "readonly", "multiple", "open", "reversed", "inert",
  "autofocus", "muted", "loop", "playsinline", "controls", "autoplay",
]);
const INPUT_TYPES = new Set(["hidden", "text", "email", "tel", "number", "search", "checkbox", "radio", "submit", "button", "reset", "date", "url", "file"]);
const BUTTON_TYPES = new Set(["button", "submit", "reset"]);
const INTEGER_ATTRIBUTES = new Set(["width", "height", "colspan", "rowspan", "rows", "cols", "size", "start", "minlength", "maxlength"]);
const ENUMERATED: Readonly<Record<string, ReadonlySet<string>>> = {
  loading: new Set(["lazy", "eager"]),
  decoding: new Set(["async", "sync", "auto"]),
  fetchpriority: new Set(["high", "low", "auto"]),
  preload: new Set(["none", "metadata", "auto"]),
  target: new Set(["_blank", "_self"]),
  dir: new Set(["ltr", "rtl", "auto"]),
  popover: new Set(["", "auto", "manual", "hint"]),
  popovertargetaction: new Set(["show", "hide", "toggle"]),
  translate: new Set(["yes", "no"]),
  // The one a form with files is sent as; the others are how a form is sent anyway.
  enctype: new Set(["multipart/form-data"]),
};
const MAX_ATTRIBUTE_VALUE = 2_000;
const MAX_CLASS_TOKENS = 40;
const CLASS_TOKEN = /^[A-Za-z0-9_:/[\]().%#!@,-]{1,80}$/;
const DATA_ATTRIBUTE = /^data-(?!sx-)[a-z][a-z0-9-]{0,40}$/;
const ARIA_ATTRIBUTE = /^aria-[a-z]{2,24}$/;
const ID_REFERENCE = /^[A-Za-z][\w-]{0,99}$/;


/**
 * Inline style that loads and hides nothing: `property: value` declarations
 * whose functions are in the sealed `STOREFRONT_STYLE_FUNCTIONS` (no `url()`,
 * `image-set()`, `attr()`, `src()`, …), without escapes, comments, rules or
 * markup.
 */
const STYLE_FUNCTIONS: ReadonlySet<string> = new Set(STOREFRONT_STYLE_FUNCTIONS);
const STYLE_PROPERTY = /^(?:--[\w-]{1,60}|-?[a-z][a-z-]{1,40})$/;

function safeStyle(value: string): string | null {
  if (/[\\<>{}@]|\/\*/.test(value)) return null;
  for (const call of value.matchAll(/([\w-]*)\s*\(/g)) {
    if (call[1] && !STYLE_FUNCTIONS.has(call[1].toLowerCase())) return null;
  }
  const declarations: string[] = [];
  for (const declaration of value.split(";")) {
    if (!declaration.trim()) continue;
    const colon = declaration.indexOf(":");
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const body = declaration.slice(colon + 1).trim();
    if (colon < 0 || !STYLE_PROPERTY.test(property) || !body) return null;
    declarations.push(`${property}:${body}`);
  }
  return declarations.length > 0 ? declarations.join(";") : null;
}

const sorted = (values: Iterable<string>) => [...values].sort();
const sortedTable = (table: Readonly<Record<string, Iterable<string>>>) => Object.fromEntries(Object.entries(table).sort(([a], [b]) => a.localeCompare(b)).map(([key, values]) => [key, sorted(values)]));

/**
 * What a skin's markup may hold, as data: the tags, attributes and values
 * this sanitizer keeps (its own sets, so the check and the seal read one
 * list). Sealed grow-only in the plugin protocol seal (contract-tables.ts):
 * markup that passes today keeps passing. The style functions are
 * `STOREFRONT_STYLE_FUNCTIONS`, sealed with the protocol constants.
 */
export const STOREFRONT_SKIN_HTML_ALLOW_LIST = {
  tags: sorted(TAGS),
  svgTags: sorted(Object.values(SVG_TAGS)),
  attributes: sorted(GENERAL_ATTRIBUTES),
  componentAttributes: sorted(COMPONENT_GENERAL_ATTRIBUTES),
  tagAttributes: sortedTable(TAG_ATTRIBUTES),
  componentTagAttributes: sortedTable(COMPONENT_TAG_ATTRIBUTES),
  svgAttributes: sorted(Object.values(SVG_ATTRIBUTES)),
  booleanAttributes: sorted(BOOLEAN_ATTRIBUTES),
  inputTypes: sorted(INPUT_TYPES),
  buttonTypes: sorted(BUTTON_TYPES),
  values: sortedTable(ENUMERATED),
  patterns: { data: DATA_ATTRIBUTE.source, aria: ARIA_ATTRIBUTE.source, class: CLASS_TOKEN.source, svgValue: SVG_VALUE.source, styleProperty: STYLE_PROPERTY.source },
};

/** The allow-list's bounds: limits that only rise (plugins/app-limits.ts). */
export const STOREFRONT_SKIN_HTML_BOUNDS = { attributeValue: MAX_ATTRIBUTE_VALUE, classTokens: MAX_CLASS_TOKENS } as const;

// ── URLs ──────────────────────────────────────────────────────────────────

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** A C0 control character or DEL anywhere in the value. */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * A same-store path (`/x`, never `//x` or `/\x`), a fragment, or one of the
 * schemes allowed for this attribute. `http` also allows http URLs: component
 * media comes from the store's own media origin, which is http on a local stack.
 */
export function sanitizePluginUrl(value: string, kind: "link" | "image", http = false): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ATTRIBUTE_VALUE) return null;
  if (trimmed.includes("\\") || hasControlCharacter(trimmed)) return null;
  if (trimmed.startsWith("/")) return trimmed.startsWith("//") ? null : trimmed;
  if (kind === "link" && trimmed.startsWith("#")) return /^#[A-Za-z0-9_-]{0,80}$/.test(trimmed) ? trimmed : null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol === "https:" || (http && url.protocol === "http:")) return url.username || url.password ? null : url.href;
  if (kind === "link" && (url.protocol === "mailto:" || url.protocol === "tel:")) return trimmed;
  return null;
}

function sanitizeSrcset(value: string, http: boolean): string | null {
  const candidates = value.split(",").map((candidate) => {
    const [url = "", ...descriptors] = candidate.trim().split(/\s+/);
    const safe = sanitizePluginUrl(url, "image", http);
    if (!safe || !descriptors.every((descriptor) => /^\d+(?:\.\d+)?[wx]$/.test(descriptor))) return null;
    return [safe, ...descriptors].join(" ");
  });
  return candidates.every((candidate) => candidate !== null) && candidates.length > 0 ? candidates.join(", ") : null;
}

/** A form action: a same-store path; on an app page, only under the app's own routes. */
function sanitizeFormAction(value: string, scope: Scope): string | null {
  const safe = sanitizePluginUrl(value, "link");
  if (!safe?.startsWith("/")) return null;
  if (scope.formsTo === null) return safe;
  if (!safe.startsWith(scope.formsTo)) return null;
  const path = safe.split(/[?#]/, 1)[0]!;
  if (path.split("/").some((segment) => segment === "." || segment === ".." || /%2e|%2f|%5c/i.test(segment))) return null;
  return safe;
}

// ── JSON-LD ───────────────────────────────────────────────────────────────

/** JSON for a `<script type="application/ld+json">`: nothing in it can close the element or start markup. */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
    .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");
}

/** A schema.org JSON-LD object, serialized for a script element; null for anything else. */
export function serializeSchemaJsonLd(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const context = entry["@context"];
  if (context !== "https://schema.org" && context !== "http://schema.org" && context !== "https://schema.org/") return null;
  if (typeof entry["@type"] !== "string" || !/^[A-Za-z]{2,60}$/.test(entry["@type"])) return null;
  try {
    return serializeJsonLd({ ...entry, "@context": "https://schema.org" });
  } catch {
    return null;
  }
}

// ── The walk ──────────────────────────────────────────────────────────────

interface Scope {
  pluginId: string;
  formsTo: string | null;
  jsonLd: boolean;
  /** Component ids start with it: `<app name>-`. */
  idPrefix: string;
  maxDepth: number;
  maxElements: number;
  elements: number;
  dropped: number;
  /** Islands whose props were over their bound. */
  oversizedProps: string[];
  exceeded: boolean;
  /** Inside deferred markup's template: no core embeds, no JSON-LD. */
  deferred: boolean;
  /** Enclosing forms, links and buttons: a core embed inside one renders nothing (the store's forms and controls cannot nest). */
  wrapped: number;
}

/** Elements a core embed may never sit inside: the browser would fold the store's form or control into the app's. */
const EMBED_WRAPPERS: ReadonlySet<string> = new Set(["form", "a", "button"]);

/** A declared island's name (its `islands/<name>.js`). */
const ISLAND_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
/** Islands `oversizedProps` names at most. */
const MAX_NAMED_ISLANDS = 8;

/** An island's props: JSON, bounded on its own (it stays escaped text the island only `JSON.parse`s). */
function islandProps(tag: string, name: string): boolean {
  return tag === "scalius-island" && name === "data-props";
}

function attribute(name: string, value: string, tag: string, svg: boolean, scope: Scope): [string, string] | null {
  if (name.startsWith("on")) return null;
  if (islandProps(tag, name)) return byteLength(value) <= STOREFRONT_COMPONENT_LIMITS.islandPropsBytes ? [name, value] : null;
  if (value.length > MAX_ATTRIBUTE_VALUE) return null;
  if (svg && SVG_ATTRIBUTES[name]) {
    if (!SVG_VALUE.test(value) || /url\s*\(\s*(?!#)/i.test(value)) return null;
    return [SVG_ATTRIBUTES[name]!, value];
  }
  const allowed = TAG_ATTRIBUTES[tag]?.has(name) || GENERAL_ATTRIBUTES.has(name)
    || COMPONENT_GENERAL_ATTRIBUTES.has(name) || COMPONENT_TAG_ATTRIBUTES[tag]?.has(name)
    || ARIA_ATTRIBUTE.test(name) || DATA_ATTRIBUTE.test(name);
  if (!allowed) return null;
  if (BOOLEAN_ATTRIBUTES.has(name)) return [name, ""];
  if (INTEGER_ATTRIBUTES.has(name)) return /^\d{1,5}$/.test(value.trim()) ? [name, value.trim()] : null;
  const choices = ENUMERATED[name];
  if (choices) return choices.has(value.toLowerCase()) ? [name, value.toLowerCase()] : null;
  switch (name) {
    case "class": {
      const tokens = value.split(/\s+/).filter((token) => CLASS_TOKEN.test(token)).slice(0, MAX_CLASS_TOKENS);
      return tokens.length > 0 ? [name, tokens.join(" ")] : null;
    }
    case "id":
      return value.startsWith(scope.idPrefix) && ID_REFERENCE.test(value) ? [name, value] : null;
    case "for":
    case "popovertarget":
      return ID_REFERENCE.test(value) ? [name, value] : null;
    case "tabindex":
      return /^-?\d{1,3}$/.test(value.trim()) ? [name, value.trim()] : null;
    case "style": {
      const style = safeStyle(value);
      return style ? [name, style] : null;
    }
    case "href": {
      const href = sanitizePluginUrl(value, "link", true);
      return href ? [name, href] : null;
    }
    case "src":
    case "poster": {
      const src = sanitizePluginUrl(value, "image", true);
      return src ? [name, src] : null;
    }
    case "srcset": {
      const srcset = sanitizeSrcset(value, true);
      return srcset ? [name, srcset] : null;
    }
    case "rel":
      return [name, value.split(/\s+/).filter((token) => /^[a-z-]{1,20}$/.test(token)).join(" ")];
    case "type":
      if (tag === "input") return INPUT_TYPES.has(value.toLowerCase()) ? [name, value.toLowerCase()] : null;
      if (tag === "button") return [name, BUTTON_TYPES.has(value.toLowerCase()) ? value.toLowerCase() : "button"];
      if (tag === "ol") return /^[1aAiI]$/.test(value) ? [name, value] : null;
      if (tag === "source") return /^[a-z]+\/[a-z0-9.+-]+$/i.test(value) ? [name, value] : null;
      return null;
    case "action": {
      const action = sanitizeFormAction(value, scope);
      return action ? [name, action] : null;
    }
    case "method":
      return [name, value.toLowerCase() === "post" ? "post" : "get"];
    case "accept":
      return /^[a-z0-9 .,/*+-]{1,200}$/i.test(value) ? [name, value] : null;
    case "autocomplete":
      return /^[a-z -]{1,40}$/.test(value) ? [name, value] : null;
    default:
      return [name, value];
  }
}

/** The element's kept attributes; null when the element itself must go (an unsafe image, input, form or video). */
function attributes(tag: string, input: Record<string, string>, svg: boolean, scope: Scope): Map<string, string> | null {
  const result = new Map<string, string>();
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.toLowerCase();
    const kept = attribute(name, String(rawValue ?? ""), tag, svg, scope);
    if (kept) result.set(kept[0], kept[1]);
    else {
      scope.dropped += 1;
      if (islandProps(tag, name) && scope.oversizedProps.length < MAX_NAMED_ISLANDS) {
        // Only a name an island may have, so a log line carries nothing an app chose freely.
        const island = input["data-island"] ?? "";
        scope.oversizedProps.push(ISLAND_NAME.test(island) ? island : "(invalid name)");
      }
    }
  }
  if (tag === "input" && input.type !== undefined && !result.has("type")) return null; // a password or image input
  if (tag === "a" && result.get("target") === "_blank") {
    const rel = new Set((result.get("rel") ?? "").split(/\s+/).filter(Boolean));
    rel.add("noopener");
    rel.add("noreferrer");
    result.set("rel", [...rel].join(" "));
  }
  if (tag === "img") {
    if (!result.has("src")) return null;
    if (!result.has("loading")) result.set("loading", "lazy");
    if (!result.has("decoding")) result.set("decoding", "async");
    if (!result.has("alt")) result.set("alt", "");
  }
  if (tag === "video" && !result.has("src") && input.src !== undefined) return null;
  if (tag === "form") {
    if (!result.has("action")) return null;
    if (!result.has("method")) result.set("method", "get");
    // Who drew a POST form: the gateway adds an app's form token only to that app's own forms.
    if (result.get("method") === "post") result.set(APP_FORM_OWNER_ATTRIBUTE, scope.pluginId);
  }
  if (tag === "button" && !result.has("type")) result.set("type", "button");
  return result;
}

const DEFERRED_HYDRATION: ReadonlySet<string> = new Set(STOREFRONT_DEFERRED_HYDRATION);

/** Deferred markup's one child: a `<template>` (whitespace and comments aside), or null for any other shape. */
function deferredTemplate(node: Element): Element | null {
  let template: Element | null = null;
  for (const child of node.children) {
    if (isText(child)) {
      if (child.data.trim() !== "") return null;
    } else if (isTag(child)) {
      if (template || child.name.toLowerCase() !== "template") return null;
      template = child;
    }
  }
  return template;
}

/** Deferred markup's attributes: its moment (`visible` unless valid) and inline style that loads nothing. */
function deferredAttributes(input: Record<string, string>, scope: Scope): string {
  let hydrate = "visible";
  let style: string | null = null;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.toLowerCase();
    const value = String(rawValue ?? "");
    if (name === "data-hydrate" && DEFERRED_HYDRATION.has(value)) {
      hydrate = value;
    } else if (name === "style") {
      style = value.length <= MAX_ATTRIBUTE_VALUE ? safeStyle(value) : null;
      if (!style) scope.dropped += 1;
    } else {
      scope.dropped += 1;
    }
  }
  return ` data-hydrate="${hydrate}"${style ? ` style="${escapeHtmlAttribute(style)}"` : ""}`;
}

function textOf(nodes: ChildNode[]): string {
  return nodes.map((node) => (isText(node) ? node.data : isTag(node) ? textOf(node.children) : "")).join("");
}

function walk(nodes: ChildNode[], depth: number, scope: Scope, inForm: boolean, svg: boolean, out: string[]): void {
  for (const node of nodes) {
    if (scope.exceeded) return;
    if (isText(node)) {
      out.push(escapeHtmlText(node.data));
      continue;
    }
    if (!isTag(node)) continue; // comments, CDATA, processing instructions, doctype
    const tag = node.name.toLowerCase();
    if (tag === "script" && (node.attribs.type ?? "").trim().toLowerCase() === "application/ld+json") {
      let json: string | null = null;
      try {
        json = scope.jsonLd && !scope.deferred ? serializeSchemaJsonLd(JSON.parse(textOf(node.children))) : null;
      } catch {
        json = null;
      }
      if (json) out.push(`<script type="application/ld+json">${json}</script>`);
      else scope.dropped += 1;
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag)) {
      scope.dropped += 1;
      continue;
    }
    if (depth > scope.maxDepth) {
      scope.exceeded = true;
      return;
    }
    // Deferred content places no core embed: the store would cut its template
    // there. Nor does a form, link or button: the browser would drop the
    // store's nested form, and its fields would post with the app's.
    if (tag === "scalius-embed" && (scope.deferred || scope.wrapped > 0)) {
      scope.dropped += 1;
      continue;
    }
    const template = tag === STOREFRONT_DEFERRED_TAG && !svg ? deferredTemplate(node) : null;
    if (template) {
      scope.elements += 2;
      if (scope.elements > scope.maxElements || depth + 1 > scope.maxDepth) {
        scope.exceeded = true;
        return;
      }
      // The template is written bare: no `shadowrootmode` or anything else of it.
      scope.dropped += Object.keys(template.attribs).length;
      out.push(`<${STOREFRONT_DEFERRED_TAG}${deferredAttributes(node.attribs, scope)}><template>`);
      const outer = scope.deferred;
      scope.deferred = true;
      walk(template.children, depth + 2, scope, inForm, false, out);
      scope.deferred = outer;
      out.push(`</template></${STOREFRONT_DEFERRED_TAG}>`);
      continue;
    }
    const allowed = TAGS.has(tag)
      && (svg ? SVG_TAGS[tag] !== undefined || tag === "a" : tag === "svg" || SVG_TAGS[tag] === undefined)
      && !(tag === "form" && inForm);
    const kept = allowed ? attributes(tag, node.attribs, svg || tag === "svg", scope) : null;
    if (!kept) {
      // An unknown or unsafe element goes, its text stays (an image, input or video has none).
      scope.dropped += 1;
      if (tag !== "img" && tag !== "input" && tag !== "video") walk(node.children, depth + 1, scope, inForm || tag === "form", svg, out);
      continue;
    }
    scope.elements += 1;
    if (scope.elements > scope.maxElements) {
      scope.exceeded = true;
      return;
    }
    const name = SVG_TAGS[tag] ?? tag;
    out.push(writeStartTag(name, kept));
    if (VOID_ELEMENTS.has(tag)) continue;
    // RCDATA in the browser: a textarea shows text only.
    if (tag === "textarea") out.push(escapeHtmlText(textOf(node.children)));
    else {
      const wraps = EMBED_WRAPPERS.has(tag);
      if (wraps) scope.wrapped += 1;
      walk(node.children, depth + 1, scope, inForm || tag === "form", svg || tag === "svg", out);
      if (wraps) scope.wrapped -= 1;
    }
    out.push(`</${name}>`);
  }
}

/**
 * Sanitizes one component's HTML. `ok: false` means render nothing (and
 * log it for the merchant): the input or output is over its size bound, or
 * the markup is deeper or larger than a render allows.
 */
export function sanitizePluginHtml(html: string, options: PluginHtmlOptions): PluginHtmlResult {
  const maxBytes = STOREFRONT_COMPONENT_LIMITS.htmlBytes;
  if (typeof html !== "string") return { ok: false, reason: "too_complex" };
  if (byteLength(html) > maxBytes) return { ok: false, reason: "too_large" };
  const nodes = parseDocument(untrustedHtml(html), { ...UNTRUSTED_HTML_PARSING, recognizeSelfClosing: true }).children;
  const scope: Scope = {
    pluginId: options.pluginId,
    formsTo: options.formsTo ?? null,
    jsonLd: options.jsonLd !== false,
    idPrefix: `${options.pluginId.slice(options.pluginId.indexOf(".") + 1)}-`,
    maxDepth: STOREFRONT_COMPONENT_LIMITS.htmlDepth,
    maxElements: STOREFRONT_COMPONENT_LIMITS.htmlElements,
    elements: 0,
    dropped: 0,
    oversizedProps: [],
    exceeded: false,
    deferred: false,
    wrapped: 0,
  };
  const out: string[] = [];
  walk(nodes, 1, scope, false, false, out);
  if (scope.exceeded) return { ok: false, reason: "too_complex" };
  const output = out.join("");
  if (byteLength(output) > maxBytes) return { ok: false, reason: "too_large" };
  return { ok: true, html: output, dropped: scope.dropped, oversizedProps: scope.oversizedProps };
}
