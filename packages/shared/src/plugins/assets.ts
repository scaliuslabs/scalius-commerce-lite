// The files a release carries for the dashboard, and the checks on them: its
// listing images (icon, screenshots; packages/plugin-sdk/docs/apps.md,
// "Listing") and its full screens' script and stylesheet (screens.ts). Their
// digests are sealed into the bundle. The packer checks a file before it
// bundles it, and the API again before it serves one, so an image that
// reaches the dashboard is always a real PNG, JPEG or WebP, or an SVG that
// cannot run code or load anything:
//
// - the bytes must match the declared type (magic numbers), within the size cap;
// - an SVG is parsed as XML and must use only drawing elements, no event
//   handler attributes, no references except to its own `#ids`, and nothing
//   in its styles that loads: styles are read as the browser reads them, with
//   entities decoded and then CSS escapes (`cssTokens`). No DOCTYPE, entity
//   declaration or encoding but UTF-8. An SVG that breaks a rule is refused,
//   never rewritten.
//
// Every image is also served under `SVG_FILE_CSP` (http-security.ts) and
// `nosniff`, so a check that missed something still runs and loads nothing.

import { Parser } from "htmlparser2";
import { cssTokens } from "./buyer-chrome-css";
import { STOREFRONT_COMPONENT_LIMITS, STOREFRONT_FILE_PATH, STOREFRONT_PUBLIC_FILE_TYPES } from "./storefront-components";
import {
  PLUGIN_ICON_MAX_BYTES,
  PLUGIN_ICON_TYPES,
  PLUGIN_SCREENSHOT_MAX_BYTES,
  PLUGIN_SCREENSHOT_TYPES,
  type PluginManifest,
} from "./manifest";
import { SCREEN_LIMITS, screenScriptFile, screenStyleFile } from "./screens";

export type PluginAssetRole = "icon" | "screenshot" | "screen-script" | "screen-style";

export interface PluginAssetFile {
  /** The path in the package. */
  path: string;
  role: PluginAssetRole;
}

/** Every such file a manifest names, each path once: a release holds exactly these. */
export function pluginAssetFiles(manifest: Pick<PluginManifest, "icon" | "screenshots" | "providers" | "admin">): PluginAssetFile[] {
  const files: PluginAssetFile[] = [
    ...(manifest.icon ? [{ path: manifest.icon, role: "icon" as const }] : []),
    ...manifest.screenshots.map((path) => ({ path, role: "screenshot" as const })),
    ...manifest.providers.flatMap((provider) => (provider.icon ? [{ path: provider.icon, role: "icon" as const }] : [])),
    ...manifest.admin.screens.flatMap((screen) => [
      { path: screenScriptFile(screen.id), role: "screen-script" as const },
      { path: screenStyleFile(screen.id), role: "screen-style" as const },
    ]),
  ];
  return [...new Map(files.map((file) => [file.path, file])).values()];
}

const SVG_ELEMENTS = new Set([
  "svg", "g", "defs", "symbol", "use", "title", "desc", "metadata", "style",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textpath",
  "lineargradient", "radialgradient", "stop", "clippath", "mask", "pattern", "marker",
  "filter", "feblend", "fecolormatrix", "fecomposite", "feflood", "fegaussianblur", "femerge", "femergenode", "feoffset",
]);

/** CSS functions that load, or pick at computed time what to load; `url()` is read on its own. */
const LOADING_FUNCTIONS = new Set([
  "image-set", "-webkit-image-set", "src", "image", "cross-fade", "-webkit-cross-fade", "element", "-moz-element", "attr", "expression",
]);
/** Names that ran code or loaded in older browsers when a colon follows. */
const UNSAFE_NAMES = new Set(["javascript", "behavior", "-moz-binding"]);

/**
 * Whether CSS text (a style sheet, a `style` attribute or a presentation
 * attribute, entities already decoded) refers to anything but the image's own
 * `#ids`: read token by token as the browser does, so an escaped spelling
 * (`u\\72l(`) is the name it spells.
 */
function loadsFromStyle(css: string): boolean {
  const tokens = cssTokens(css).filter((token) => token.type !== "ws");
  return tokens.some((token, index) => {
    const next = tokens[index + 1];
    switch (token.type) {
      case "bad-url": return true;
      case "url": return !token.value.trim().startsWith("#");
      case "at-keyword": return token.value.toLowerCase() === "import";
      case "ident": return next?.type === "colon" && UNSAFE_NAMES.has(token.value.toLowerCase());
      case "function": {
        const name = token.value.toLowerCase();
        return LOADING_FUNCTIONS.has(name) || (name === "url" && !(next?.type === "string" && next.value.trim().startsWith("#")));
      }
      default: return false;
    }
  });
}

/** Null when the SVG is safe to serve, else the reason it is refused. */
export function checkPluginSvg(text: string): string | null {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return "An SVG may not declare a DOCTYPE or entities.";
  let problem: string | null = null;
  let depth = 0;
  let root: string | null = null;
  /** The open style element's text: it arrives in pieces (an entity, a comment or CDATA splits it) and is one sheet. */
  let style: string | null = null;
  const fail = (reason: string) => {
    problem ??= reason;
  };
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        const element = name.toLowerCase();
        if (depth === 0) root ??= element;
        depth += 1;
        if (!SVG_ELEMENTS.has(element)) return fail(`An SVG may not use <${name}>.`);
        if (style !== null) return fail("An SVG style may hold only text.");
        if (element === "style") style = "";
        for (const [attribute, value] of Object.entries(attributes)) {
          const key = attribute.toLowerCase();
          if (key.startsWith("on") || key === "xml:base") return fail(`An SVG may not use the ${attribute} attribute.`);
          if ((key === "href" || key.endsWith(":href")) && !value.trim().startsWith("#")) {
            return fail("An SVG may refer only to its own elements (#id).");
          }
          if ((key === "style" || value.includes("(")) && loadsFromStyle(value)) return fail(`An SVG may not load anything (${attribute}).`);
        }
      },
      ontext(data) {
        if (style !== null) style += data;
      },
      onclosetag(name) {
        depth -= 1;
        if (name.toLowerCase() !== "style" || style === null) return;
        if (loadsFromStyle(style)) fail("An SVG style may not load anything.");
        style = null;
      },
      onprocessinginstruction(name, data) {
        if (!/^\?xml$/i.test(name)) fail("An SVG may not hold processing instructions.");
        const encoding = /encoding\s*=\s*["']([^"']*)/i.exec(data)?.[1];
        if (encoding !== undefined && encoding.toLowerCase() !== "utf-8") fail("An SVG must be UTF-8.");
      },
      oncdatastart() {
        if (style === null) fail("An SVG may not hold CDATA outside a style.");
      },
    },
    { xmlMode: true, recognizeCDATA: true },
  );
  parser.write(text);
  parser.end();
  if (problem) return problem;
  if (root !== "svg") return "The file is not an SVG image.";
  return null;
}

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** Whether the bytes are what the content type says. */
function matchesType(bytes: Uint8Array, contentType: string): boolean {
  switch (contentType) {
    case "image/png":
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "image/webp":
      return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8);
    case "image/avif":
      // An ISO-BMFF `ftyp` box of an AVIF brand.
      return startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4) && /^avi[fs]$/.test(String.fromCharCode(...bytes.slice(8, 12)));
    case "font/woff2":
      return startsWith(bytes, [0x77, 0x4f, 0x46, 0x32]);
    case "font/woff":
      return startsWith(bytes, [0x77, 0x4f, 0x46, 0x46]);
    default:
      return false;
  }
}

/** Null when a screen's file is text within its bound; a screen without styles has an empty stylesheet. */
function checkScreenFile(path: string, bytes: Uint8Array, role: "screen-script" | "screen-style"): string | null {
  const max = role === "screen-script" ? SCREEN_LIMITS.scriptBytes : SCREEN_LIMITS.styleBytes;
  if (role === "screen-script" && bytes.byteLength === 0) return `${path} is empty.`;
  if (bytes.byteLength > max) return `${path} is ${bytes.byteLength} bytes; the limit is ${max}.`;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return `${path} is not UTF-8 text.`;
  }
  return null;
}

/**
 * Null when the file may be what its role says, else the reason it is
 * refused. `path` is its path in the package (an image's extension names the type).
 */
export function checkPluginAsset(path: string, bytes: Uint8Array, role: PluginAssetRole): string | null {
  if (role === "screen-script" || role === "screen-style") return checkScreenFile(path, bytes, role);
  const types: Record<string, string> = role === "icon" ? PLUGIN_ICON_TYPES : PLUGIN_SCREENSHOT_TYPES;
  const contentType = types[path.slice(path.lastIndexOf(".") + 1)];
  if (!contentType) return `${path}: the ${role} must be ${Object.keys(types).join(", ")}.`;
  const max = role === "icon" ? PLUGIN_ICON_MAX_BYTES : PLUGIN_SCREENSHOT_MAX_BYTES;
  if (bytes.byteLength === 0) return `${path} is empty.`;
  if (bytes.byteLength > max) return `${path} is ${bytes.byteLength} bytes; the ${role} limit is ${max}.`;
  if (contentType === "image/svg+xml") {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return `${path} is not UTF-8 text.`;
    }
    const problem = checkPluginSvg(text);
    return problem ? `${path}: ${problem}` : null;
  }
  return matchesType(bytes, contentType) ? null : `${path} is not a ${contentType} file.`;
}

/**
 * Null when the file may be one of an app's storefront public files (a font
 * or an image under `public/`, served from the store's origin), else the
 * reason it is refused. The same rules as listing images: real bytes of the
 * named type, and an SVG that cannot run code or load anything.
 */
export function checkStorefrontPublicFile(path: string, bytes: Uint8Array): string | null {
  if (!STOREFRONT_FILE_PATH.test(`public/${path}`) || path.includes("..")) {
    return `public/${path}: use lower-case names (a-z, 0-9, -, _, .) at most four folders deep.`;
  }
  const contentType = STOREFRONT_PUBLIC_FILE_TYPES[path.slice(path.lastIndexOf(".") + 1)];
  if (!contentType) return `public/${path}: public files are ${Object.keys(STOREFRONT_PUBLIC_FILE_TYPES).join(", ")}.`;
  if (bytes.byteLength === 0) return `public/${path} is empty.`;
  if (bytes.byteLength > STOREFRONT_COMPONENT_LIMITS.publicFileBytes) {
    return `public/${path} is ${bytes.byteLength} bytes; one public file is at most ${STOREFRONT_COMPONENT_LIMITS.publicFileBytes}.`;
  }
  if (contentType === "image/svg+xml") {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return `public/${path} is not UTF-8 text.`;
    }
    const problem = checkPluginSvg(text);
    return problem ? `public/${path}: ${problem}` : null;
  }
  return matchesType(bytes, contentType) ? null : `public/${path} is not a ${contentType} file.`;
}
