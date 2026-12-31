/**
 * The theme editor's messages between the dashboard and the storefront
 * preview it frames (docs: storefront-theme.md, "Editor"). Both sides check
 * the other's exact origin (the dashboard and storefront origins from
 * Platform settings) and the window the message came from before reading
 * one, then validate its shape here. Messages carry mark ids, paths, layout
 * boxes and the editor's unsaved theme values: never a preview token or
 * anything a buyer typed.
 *
 * The preview reports where each marked part is (`layout`), so the editor
 * draws hover and selection in its own overlay above the frame. The editor
 * sends unsaved edits: tokens apply at once, text patches in place, sections
 * move in the page, and `render` and `paint` ask the storefront's
 * preview-only routes to draw unsaved sections and theme settings.
 *
 * Every command after `connect` carries a `seq`; the preview answers `ack`
 * once it applied it (a render or paint: once it landed or failed). The
 * editor sends a command again until its ack arrives, so an edit sent while
 * the frame navigates or reloads is never lost.
 *
 * Before any page, the embed page (`/theme-preview/embed`) speaks: it says
 * `embed`, takes the one-time code of a preview session, answers `session`
 * once the frame's cookie is set, and `picture` when it shows the last
 * picture of the page its address names (`#/path`). Asked with `look`, it
 * shows the store's home page as an unsaved theme draws it, a picture too.
 */

export const THEME_EDITOR_SOURCE = "scalius-theme-editor";
export const THEME_PREVIEW_SOURCE = "scalius-theme-preview";

/** Mark ids follow the section id rule. */
export const THEME_PREVIEW_MARK_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** Most marks one page reports (sections of one page plus the page's fixed parts). */
export const THEME_PREVIEW_MARKS_MAX = 96;
/** Largest unsaved document or section list one `render` or `paint` carries, in characters. */
export const THEME_PREVIEW_BODY_MAX = 600_000;
/** The preview-only routes the bridge posts unsaved state to (same origin as the page). */
export const THEME_PREVIEW_RENDER_PATH = "/theme-preview/render";
export const THEME_PREVIEW_PAINT_PATH = "/theme-preview/paint";
/** The page that takes a session's code and shows a page's last picture. */
export const THEME_PREVIEW_EMBED_PATH = "/theme-preview/embed";
/** Draws the store's home page with a theme nobody saved (the embed page's `look`). */
export const THEME_PREVIEW_LOOK_PATH = "/theme-preview/look";
/** Where the storefront keeps those pictures: this Cache Storage, in the dashboard's partition of its origin. */
export const THEME_PREVIEW_PICTURES = "scalius-theme-pictures";
/** The key a page's picture is kept under, before its encoded path (no request ever asks for it). */
export const THEME_PREVIEW_PICTURE_KEY = "/theme-preview/picture?of=";
/** A preview session's one-time code. */
export const THEME_PREVIEW_CODE = /^tpc_[A-Za-z0-9_-]{48}$/;
/** Scalar merchant copy only; filtered/repeated items require stable item identity. */
export const THEME_TEXT_FIELDS = ["heading", "text", "cta.label", "body"] as const;
/**
 * An app section's text setting, by its key (the plugin SDK's
 * `editable(context, key)`): the plugin setting key rule. The storefront
 * accepts it only inside an app section's mark, the editor only for a
 * `text` or `textarea` setting the section's app declares.
 */
export const THEME_APP_TEXT_FIELD = /^[a-z][a-z0-9_]{0,47}$/;
/** A platform section's field (`THEME_TEXT_FIELDS`) or an app section's setting key (`THEME_APP_TEXT_FIELD`). */
export type ThemeTextField = (typeof THEME_TEXT_FIELDS)[number] | (string & {});
export type ThemePreviewField = { id: string; field: ThemeTextField; rect: ThemePreviewRect };
const textField = (value: unknown): value is ThemeTextField => typeof value === "string"
  && ((THEME_TEXT_FIELDS as readonly string[]).includes(value) || THEME_APP_TEXT_FIELD.test(value));

/** A part's box in the frame's viewport, in CSS pixels: start (left), top, width, height. */
export type ThemePreviewRect = readonly [number, number, number, number];

/** Keys the preview forwards to the editor while the frame has focus (its shortcuts). */
export const THEME_PREVIEW_FORWARDED_KEYS = ["z", "y", "s", "d", "h", "/", "\\", "Escape", "Enter", "Delete", "Backspace"] as const;

/** The document a page is drawn from. */
export interface ThemePreviewShows { kind: "draft" | "version"; revision: number }

/** Preview → dashboard. */
export type ThemePreviewMessage =
  /** The embed page waits for a session's code. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "embed" }
  /** The code became the frame's cookie, which ends then (ms); null: it was refused. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "session"; expiresAt: number | null }
  /** The embed page shows the last picture of the page. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "picture" }
  /** The bridge loaded and waits for `connect`; `shows`: the draft (or published version) the page is drawn from. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "hello"; path: string; shows: ThemePreviewShows }
  /** The page's first screen is complete: its fonts and photos are there. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "drawn" }
  /** After `connect` (and after a swap): the page's marks, in page order. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "ready"; path: string; marks: string[]; fields?: 1 }
  /** Where each shown mark is, the scroll position and the page height. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "layout"; rects: Record<string, ThemePreviewRect>; scrollY: number; height: number; field?: ThemePreviewField | null }
  /** Banner sections whose words stand on the photo without a shade: the contrast they reach there (WCAG ratio), when it changes. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "words"; ratios: Record<string, number> }
  | { source: typeof THEME_PREVIEW_SOURCE; type: "hover"; id: string | null }
  /** The merchant clicked a marked part with the inspector on. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "select"; id: string; field?: ThemeTextField }
  | { source: typeof THEME_PREVIEW_SOURCE; type: "edit-text"; id: string; field: ThemeTextField; rect?: ThemePreviewRect }
  /** A shortcut pressed while the frame had focus. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "key"; key: string; mod: boolean; shift: boolean; alt: boolean }
  /** A preview-only render failed: the last canvas stays and the merchant can try again. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "render-failed" }
  /** The preview session ended (expired or revoked): the dashboard opens a new one. */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "expired" }
  /** A command was applied (`marks`: the page's marks after a render changed them). */
  | { source: typeof THEME_PREVIEW_SOURCE; type: "ack"; seq: number; marks?: string[]; status?: "stale" | "failed" };

/** Dashboard → preview. Every command but `connect` carries `seq` (see `ack`). */
export type ThemeEditorCommand =
  /** A preview session's one-time code, to the embed page. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "code"; code: string }
  /** The home page as this theme draws it, to the embed page: a picture, not a page to edit. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "look"; theme: unknown }
  /** Start editing; `scrollY` restores the place a replaced frame showed. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "connect"; inspector: boolean; scrollY: number | null }
  /** Inspector on: a click selects. Off: the page behaves as buyers see it. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "inspector"; on: boolean }
  /** Bring a mark into view only when it is outside the view, to the nearest edge; `slide`: its carousel shows that slide while the part is edited. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "reveal"; id: string; slide?: number }
  /** Go to the part of the page a setting of the design is seen on, and open it where it has to be opened (a menu, the cart); null puts that away. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "show"; part: ThemePreviewPart | null }
  /** Theme tokens as custom properties (`--name: value`), the body's theme attributes and the product grid's rules, applied at once. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "tokens"; vars: Record<string, string>; attributes: Record<string, string>; grid: string }
  /** A section's own style on the frame around it, applied at once (its picture comes with the render that follows). */
  | { source: typeof THEME_EDITOR_SOURCE; type: "frame"; id: string; scheme: string | null; hideOn: string | null; css: string }
  /** The whole unsaved document: the storefront paints tokens, fonts and card attributes from it. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "paint"; theme: unknown }
  /** Track one explicitly addressed field's viewport rect. Null clears it. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "field"; target: { id: string; field: ThemeTextField } | null }
  /** Replace one explicitly marked leaf; canonical rendering follows every settings change. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "text"; id: string; field: ThemeTextField; value: string }
  /** A region's shown sections, in order: the others hide. */
  | { source: typeof THEME_EDITOR_SOURCE; type: "arrange"; region: string; order: string[] }
  /** Draw unsaved sections through the preview-only route (canonical regions place new units). */
  | { source: typeof THEME_EDITOR_SOURCE; type: "render"; body: unknown; after: string | null };

export type ThemeEditorMessage =
  | Extract<ThemeEditorCommand, { type: "connect" | "code" | "look" }>
  | (Exclude<ThemeEditorCommand, { type: "connect" | "code" | "look" }> & { seq?: number; revision?: number });

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const markId = (value: unknown): value is string => typeof value === "string" && THEME_PREVIEW_MARK_PATTERN.test(value);
const path = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && value.length <= 512;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const seqOf = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const rect = (value: unknown): value is ThemePreviewRect =>
  Array.isArray(value) && value.length === 4 && value.every(finite) && (value[2] as number) >= 0 && (value[3] as number) >= 0;

/** A preview message's data, or null when it is not one. */
export function readThemePreviewMessage(data: unknown): ThemePreviewMessage | null {
  const message = record(data);
  if (!message || message.source !== THEME_PREVIEW_SOURCE) return null;
  const source = THEME_PREVIEW_SOURCE;
  switch (message.type) {
    case "embed":
    case "picture":
    case "drawn":
      return { source, type: message.type };
    case "session":
      return message.expiresAt === null || seqOf(message.expiresAt) ? { source, type: "session", expiresAt: message.expiresAt } : null;
    case "hello": {
      const shows = record(message.shows);
      return path(message.path) && shows && (shows.kind === "draft" || shows.kind === "version") && seqOf(shows.revision)
        ? { source, type: "hello", path: message.path, shows: { kind: shows.kind, revision: shows.revision } } : null;
    }
    case "ready":
      return path(message.path) && Array.isArray(message.marks) && message.marks.length <= THEME_PREVIEW_MARKS_MAX && message.marks.every(markId)
        ? { source, type: "ready", path: message.path, marks: [...message.marks], ...(message.fields === 1 ? { fields: 1 as const } : {}) }
        : null;
    case "layout": {
      const rects = record(message.rects);
      if (!rects || !finite(message.scrollY) || !finite(message.height)) return null;
      const entries = Object.entries(rects);
      if (entries.length > THEME_PREVIEW_MARKS_MAX || !entries.every(([id, box]) => markId(id) && rect(box))) return null;
      const field = record(message.field);
      if (message.field !== undefined && message.field !== null && (!field || !markId(field.id) || !textField(field.field) || !rect(field.rect))) return null;
      return { source, type: "layout", rects: Object.fromEntries(entries) as Record<string, ThemePreviewRect>, scrollY: message.scrollY, height: message.height,
        ...(message.field === undefined ? {} : { field: field ? { id: field.id as string, field: field.field as ThemeTextField, rect: field.rect as ThemePreviewRect } : null }) };
    }
    case "words": {
      const entries = Object.entries(record(message.ratios) ?? {});
      return entries.length <= THEME_PREVIEW_MARKS_MAX && entries.every(([id, ratio]) => markId(id) && finite(ratio))
        ? { source, type: "words", ratios: Object.fromEntries(entries) as Record<string, number> } : null;
    }
    case "hover":
      return message.id === null || markId(message.id) ? { source, type: "hover", id: message.id } : null;
    case "select":
      return markId(message.id) && (message.field === undefined || textField(message.field))
        ? { source, type: "select", id: message.id, ...(textField(message.field) ? { field: message.field } : {}) } : null;
    case "edit-text":
      return markId(message.id) && textField(message.field) && (message.rect === undefined || rect(message.rect))
        ? { source, type: "edit-text", id: message.id, field: message.field, ...(rect(message.rect) ? { rect: message.rect } : {}) } : null;
    case "key":
      return typeof message.key === "string" && (THEME_PREVIEW_FORWARDED_KEYS as readonly string[]).includes(message.key)
        && typeof message.mod === "boolean" && typeof message.shift === "boolean" && typeof message.alt === "boolean"
        ? { source, type: "key", key: message.key, mod: message.mod, shift: message.shift, alt: message.alt }
        : null;
    case "render-failed":
    case "expired":
      return { source, type: message.type };
    case "ack":
      if (!seqOf(message.seq)) return null;
      if (message.status !== undefined && message.status !== "stale" && message.status !== "failed") return null;
      if (message.marks !== undefined && (!Array.isArray(message.marks) || message.marks.length > THEME_PREVIEW_MARKS_MAX || !message.marks.every(markId))) return null;
      return { source, type: "ack", seq: message.seq,
        ...(message.marks === undefined ? {} : { marks: [...(message.marks as string[])] }),
        ...(message.status === undefined ? {} : { status: message.status }),
      };
    default:
      return null;
  }
}

/**
 * What a setting of the design is seen on. The page knows where each stands
 * (theme-preview-bridge.ts), and has none that this page does not show:
 * `header` is the header with its own ground (after a scroll, where it lies on
 * a photo), `added` what happens after "Add to cart".
 */
export const THEME_PREVIEW_PARTS = ["top", "header", "menu", "cards", "photos", "options", "buttons", "details", "added", "footer"] as const;
export type ThemePreviewPart = (typeof THEME_PREVIEW_PARTS)[number];

/**
 * Preview marks for page parts that are not sections, so the editor selects
 * them from the preview like sections: every page's header, announcement bar
 * and footer; a product page's main area (gallery and buy box), each module
 * below it and its app blocks; a listing's results and its filters; a CMS
 * page's content and the cart; and the main part of the editor's sample
 * checkout, receipt and account. They follow the section id rule and no
 * section type is named like them.
 */
export const THEME_EDITOR_MARKS = {
  header: "header",
  announcement: "announcement",
  footer: "footer",
  productMain: "product-main",
  productApps: "product-apps",
  listing: "listing",
  listingFilters: "listing-filters",
  pageContent: "page-content",
  cart: "cart-main",
  checkout: "checkout-main",
  receipt: "receipt-main",
  account: "account-main",
} as const;

/**
 * The section regions a page shows: `page` (the homepage's or a landing
 * page's sections), or a template's sections `before` and `after` its fixed
 * part.
 */
export const THEME_PREVIEW_REGIONS = ["page", "before", "after"] as const;
export type ThemePreviewRegion = (typeof THEME_PREVIEW_REGIONS)[number];

/** The mark of one product page module (`module-reviews`). */
export function themeEditorModuleMark(module: string): string {
  return `module-${module}`;
}

/** An http(s) origin exactly as `URL.origin` writes it, or "" for anything else. */
export function themeEditorOrigin(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return "";
    return url.origin;
  } catch {
    return "";
  }
}

/**
 * Whether a received message may be read: it came from the expected window
 * and from exactly the expected origin (never "*" or a prefix match).
 */
export function isTrustedThemeEditorEvent(
  event: { origin: string; source: unknown },
  expected: { origin: string; source: unknown },
): boolean {
  return Boolean(expected.origin) && expected.source !== null && expected.source !== undefined
    && event.origin === expected.origin && event.source === expected.source;
}
