// Public storefront head contributions and proxy pages (slots: storefront-protocol.ts).

import { z } from "zod";
import { serializeSchemaJsonLd } from "./html";
import { pluginKeySchema } from "./manifest-patterns";
import { nameKnownKeys } from "./unknown-keys";

export { serializeJsonLd } from "./html";

/**
 * At most this many app sections render on one page (a page's whole section
 * cap): component sections draw at the edge from the page's own data.
 */
export const PLUGIN_HOME_SECTIONS_MAX = 24;
/** At most this many app components render on one product page (its product-slot placements). */
export const PLUGIN_PRODUCT_BLOCKS_MAX = 10;
/** A failed render is retried after this long (the page stays cacheable meanwhile). */
export const PLUGIN_RENDER_RETRY_SECONDS = 60;

/** `<plugin id>/<type or id>`: how a theme names an app's section, component, skin or template (a snake_case key). */
export const PLUGIN_SURFACE_KEY_PATTERN = /^([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?)\/([a-z][a-z0-9_]{0,47})$/;

export function pluginSurfaceKey(pluginId: string, type: string): string {
  return `${pluginId}/${type}`;
}

export function parsePluginSurfaceKey(key: string): { pluginId: string; type: string } | null {
  const match = PLUGIN_SURFACE_KEY_PATTERN.exec(key);
  return match ? { pluginId: match[1]!, type: match[2]! } : null;
}

// ── Head contributions ────────────────────────────────────────────────────

/** Meta names the page owns (or that change how the page is indexed or shown). */
const RESERVED_META_NAMES = new Set([
  "robots", "googlebot", "bingbot", "viewport", "referrer", "description", "theme-color", "color-scheme",
  "generator", "application-name", "keywords", "author", "format-detection",
]);
const META_NAME = /^[a-z][a-z0-9:._-]{0,63}$/;
/** `og:` and `twitter:` belong to the page; apps may add product facts and their own verification tags. */
const META_PROPERTY = /^(?:product|article|fb|al):[a-z0-9:._-]{1,60}$/;
export const PLUGIN_HEAD_LIMITS = { meta: 10, jsonLd: 3, jsonLdBytes: 16 * 1024, content: 500 } as const;

export const pluginHeadSchema = z.object({
  meta: z.array(z.object({
    name: z.string().optional(),
    property: z.string().optional(),
    content: z.string().max(PLUGIN_HEAD_LIMITS.content),
  }).strict()).max(PLUGIN_HEAD_LIMITS.meta).optional(),
  jsonLd: z.array(z.record(z.string(), z.unknown())).max(PLUGIN_HEAD_LIMITS.jsonLd).optional(),
}).strict();
export type PluginHeadInput = z.infer<typeof pluginHeadSchema>;

/** Head tags ready to render: meta pairs and JSON-LD already serialized for a `<script type="application/ld+json">`. */
export interface PluginHead {
  meta: Array<{ attribute: "name" | "property"; key: string; content: string }>;
  jsonLd: string[];
}

export const EMPTY_PLUGIN_HEAD: Readonly<PluginHead> = Object.freeze({ meta: [], jsonLd: [] });

function plainContent(value: string): string {
  let text = "";
  for (const character of value) {
    const code = character.charCodeAt(0);
    text += code < 0x20 || code === 0x7f ? " " : character;
  }
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Keeps the head tags an app may add: meta tags whose name the page does not
 * own (no robots, viewport, description, og: or twitter:), plain-text
 * content; schema.org JSON-LD objects, bounded. Anything else is dropped.
 */
export function sanitizePluginHead(value: unknown): PluginHead {
  const parsed = pluginHeadSchema.safeParse(value);
  if (!parsed.success) return { meta: [], jsonLd: [] };
  const meta: PluginHead["meta"] = [];
  for (const entry of parsed.data.meta ?? []) {
    const content = plainContent(entry.content);
    if (!content) continue;
    if (entry.name !== undefined && entry.property === undefined) {
      const key = entry.name.toLowerCase();
      if (META_NAME.test(key) && !RESERVED_META_NAMES.has(key) && !key.startsWith("og:") && !key.startsWith("twitter:")) {
        meta.push({ attribute: "name", key, content });
      }
    } else if (entry.property !== undefined && entry.name === undefined) {
      const key = entry.property.toLowerCase();
      if (META_PROPERTY.test(key)) meta.push({ attribute: "property", key, content });
    }
  }
  const jsonLd: string[] = [];
  for (const entry of parsed.data.jsonLd ?? []) {
    const serialized = serializeSchemaJsonLd(entry);
    if (!serialized || new TextEncoder().encode(serialized).byteLength > PLUGIN_HEAD_LIMITS.jsonLdBytes) continue;
    jsonLd.push(serialized);
  }
  return { meta, jsonLd };
}

// ── Proxy pages ──────────────────────────────────────────────────────────

/** A same-store path to send the browser to (`/apps/<id>/thanks`, `/products/x`), never another origin. */
export const pluginRedirectPathSchema = z.string().max(600).regex(/^\/(?![/\\])[^\s\\]*$/, "Use a path on this store.");

/** Most JSON bytes of the props one app page hands its component. */
export const PLUGIN_PAGE_PROPS_MAX_BYTES = 64 * 1024;

/**
 * What a proxied route answers for a browser navigation: a page the store
 * draws in its layout, its body drawn by the app's own component (a
 * `storefront.components` entry targeting `page`) from `props`. The
 * component's JSX escapes every string in them; its forms post only to the
 * app's own routes (`/apps/<plugin id>/…`).
 */
export const pluginPageOutputSchema = z.union([
  z.object({
    page: z.object({
      title: z.string().trim().min(1).max(120),
      description: z.string().trim().max(300).optional(),
      /** The component that draws the page body (its manifest type). */
      component: pluginKeySchema(),
      /** What the component gets as `props` (JSON). */
      props: z.record(z.string().max(64), z.unknown()).default({})
        .refine((props) => new TextEncoder().encode(JSON.stringify(props)).byteLength <= PLUGIN_PAGE_PROPS_MAX_BYTES, "A page's props are at most 64 KiB."),
      head: z.unknown().optional(),
      /** Proxy pages are `noindex` unless the app says the page is public content. */
      index: z.boolean().optional(),
    }).strict(),
  }).strict(),
  z.object({ redirect: pluginRedirectPathSchema }).strict(),
]);
export type PluginPageOutput = z.infer<typeof pluginPageOutputSchema>;

/** What a proxied route answered: a page to draw in the store layout, a redirect, or plain JSON (null here). */
export function parsePluginPageOutput(value: unknown): PluginPageOutput | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("page" in value) && !("redirect" in value)) return null;
  const parsed = pluginPageOutputSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Why an answer that means to be a page or a redirect is neither; null for a good one and for plain JSON. */
export function pluginPageOutputProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const [page, redirect] = pluginPageOutputSchema.options;
  const schema = "page" in value ? page : "redirect" in value ? redirect : null;
  const issue = schema?.safeParse(value, { error: nameKnownKeys }).error?.issues[0];
  return issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : null;
}
