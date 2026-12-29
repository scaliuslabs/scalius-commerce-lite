// The declarative UI tree of an app (packages/plugin-sdk/docs/apps.md, "UI trees"):
// one versioned node vocabulary that the store draws with its own
// components, on two surfaces:
//
// - `admin`: the app's dashboard pages, resource cards and widgets (its admin
//   routes answer a tree);
// - `buyer`: the UI slots of the buyer's own pages (cart, checkout, the
//   receipt, the account; storefront-protocol.ts), where a storefront extension's
//   render answers a tree and no app code runs.
//
// A node means the same on both surfaces; each surface allows a subset of the
// nodes, actions and link targets (`PLUGIN_UI_SURFACES`). Text is always plain
// text (never HTML); a text node's links are pieces of its sentence. One action union: a request to the app's own route, a
// cart operation (buyer), or opening a page.
//
//   { version: 1, root: { type: "stack", children: [ { type: "text", text: "…" } ] } }
//
// Strict, bounded and versioned: within `PLUGIN_UI_VERSION` the tree changes
// only additively; a host that meets a newer version says so instead of
// guessing. Part of the versioned plugin API.

import { z } from "zod";
import { storefrontStorePathSchema } from "../storefront-theme/links";
import { PLUGIN_KEY_PATTERN, PLUGIN_KEY_RULE, PLUGIN_URL_NAME_PATTERN, PLUGIN_URL_NAME_RULE } from "./manifest-patterns";
import { APP_ROUTE_SUBPATH_MAX, APP_ROUTE_SUBPATH_PATTERN } from "./route-path";
import { PLUGIN_FILE_ID_PATTERN, PLUGIN_FILE_ID_RULE, PURCHASE_OPTION_ID_MAX_LENGTH, PURCHASE_OPTION_ID_PATTERN } from "./ids";
import { ADMIN_UPLOAD_TYPES, BUYER_UPLOAD_DECLARATION_LIMITS } from "../buyer-uploads";
import { LINE_INPUT_CHANGE_KEY_PATTERN, LINE_INPUT_CHANGE_LIMITS } from "./line-input-change";
import { isBlankWords, storeWordsIssues, type StoreWordsLabel } from "../store-words";
import { cleanAppLine, cleanAppText, stripBidiMarks } from "./app-text";
import { PLUGIN_ADMIN_TARGETS } from "./admin-targets";
import { nameKnownKeys } from "./unknown-keys";
import { MAX_MINOR_AMOUNT } from "../money";

export const PLUGIN_UI_VERSION = 1 as const;

/** Bounds every tree keeps (each surface also bounds its node count, depth and bytes). */
export const PLUGIN_UI_LIMITS = {
  maxChildren: 100,
  maxTableColumns: 12,
  maxTableRows: 100,
  maxOptions: 100,
  maxKeyValueItems: 50,
  /** Pieces of one text node's sentence (`PluginUiSpan`); they are not nodes. */
  maxSpans: 20,
  text: 2000,
  label: 120,
} as const;

/**
 * Bounds of the blocks added after the first seal (charts, rich text, the
 * multi-select, money, colour and resource fields, `visibleWhen`). The sealed
 * document schema carries each, so they only ever loosen.
 */
export const PLUGIN_UI_BLOCK_LIMITS = {
  /** Points on a chart's axis (its labels), and values in each series. */
  chartPoints: 100,
  /** Series of a line, area or bar chart, and slices of a donut: the dashboard's five chart colours. */
  chartSeries: 5,
  /** Ids one resource picker holds. */
  pickerIds: 50,
  /** Values a `visibleWhen` `in` lists. */
  conditionValues: 20,
  /** Blocks of one rich text. */
  richTextBlocks: 100,
  /** Pieces of one rich-text paragraph, heading, quote or list item. */
  richTextPieces: 50,
  /** Items of one rich-text list. */
  richTextItems: 50,
  /** Characters of one rich text in all. */
  richTextChars: 10_000,
} as const;

/** Badge, banner and text tones (DESIGN.md status colors). */
export const PLUGIN_UI_TONES = ["neutral", "info", "success", "warning", "critical"] as const;
export type PluginUiTone = (typeof PLUGIN_UI_TONES)[number];

/**
 * Scalius pages an admin link can open: every resource a card or action can
 * attach to (`PLUGIN_ADMIN_TARGETS`, the one list), each its detail page; a
 * variant opens its product's page, a return its order's and a conversation
 * its thread in the inbox.
 */
export const PLUGIN_UI_RESOURCES = PLUGIN_ADMIN_TARGETS;
export type PluginUiResource = (typeof PLUGIN_UI_RESOURCES)[number];

/** Resources a `resource-picker` finds through the dashboard's own search; it sends their ids. */
export const PLUGIN_UI_PICKER_RESOURCES = ["product", "variant", "customer", "collection", "category", "order"] as const;
export type PluginUiPickerResource = (typeof PLUGIN_UI_PICKER_RESOURCES)[number];

/** How a chart draws its series. */
export const PLUGIN_UI_CHART_KINDS = ["line", "area", "bar", "donut"] as const;

/** How the dashboard writes a chart's values (and a typed table column sorts and filters). */
export const PLUGIN_UI_CHART_FORMATS = ["number", "percent", "money"] as const;

/** Column types of a table: what its cells hold, how it sorts and how it filters. */
export const PLUGIN_UI_COLUMN_TYPES = ["text", "number", "money", "date", "badge", "boolean"] as const;
export type PluginUiColumnType = (typeof PLUGIN_UI_COLUMN_TYPES)[number];
/** Column types a table filters on: words searched, or one of the values its rows hold. */
export const PLUGIN_UI_FILTER_COLUMN_TYPES = ["text", "badge", "boolean"] as const satisfies readonly PluginUiColumnType[];

/** Methods a route action may use against the app's own route. */
export const PLUGIN_UI_ACTION_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
export type PluginUiActionMethod = (typeof PLUGIN_UI_ACTION_METHODS)[number];

/**
 * Input node types: valid only inside a form (the buyer surface allows no
 * form). `file-field`: the dashboard uploads the chosen file first and the
 * form sends its upload id (`ctx.files`).
 */
export const PLUGIN_UI_INPUT_TYPES = [
  "text-field", "textarea", "number-field", "select", "checkbox", "date-field", "file-field",
  "multi-select", "money-field", "color-field", "resource-picker", "host-field",
] as const;
export type PluginUiInputType = (typeof PLUGIN_UI_INPUT_TYPES)[number];

const NODE_TYPES = [
  "page", "section", "card", "stack", "columns", "heading", "text", "badge", "banner", "key-value", "stat", "table",
  "empty-state", "image", "link", "divider", "button", "form", ...PLUGIN_UI_INPUT_TYPES, "field", "progress", "disclosure", "mark",
  "chart", "rich-text",
] as const;
export type PluginUiNodeType = (typeof NODE_TYPES)[number];

/**
 * What each surface allows. `admin`: every node but `field`,
 * `disclosure` and `mark` (`progress`, `chart`, `rich-text` and every input
 * only here), and no toned `stack`;
 * route and navigate actions, links to app pages, resources and https
 * sites, images by https URL. `buyer`: content nodes, buttons, checkout `field`s,
 * `disclosure`s, `mark`s and toned stacks (no pages, forms or tables),
 * route, cart and navigate actions, links to store paths and to the app's own pages,
 * images from the store's media or the app's public files. A tree is also
 * held to its surface's node count, depth and size.
 */
export const PLUGIN_UI_SURFACES = {
  admin: {
    nodes: NODE_TYPES.filter((type) => type !== "field" && type !== "disclosure" && type !== "mark"),
    actions: ["route", "navigate"],
    targets: ["app-page", "resource", "external", "file"],
    images: "url",
    maxNodes: 400,
    maxDepth: 10,
    maxBytes: 256 * 1024,
  },
  buyer: {
    nodes: ["stack", "columns", "heading", "text", "badge", "banner", "key-value", "image", "link", "divider", "button", "field", "disclosure", "mark"],
    actions: ["route", "cart", "navigate"],
    targets: ["store", "app-page"],
    images: "asset",
    maxNodes: 200,
    maxDepth: 8,
    maxBytes: 32 * 1024,
  },
} as const satisfies Record<string, {
  nodes: readonly PluginUiNodeType[];
  actions: readonly PluginUiAction["kind"][];
  targets: readonly PluginUiTarget["kind"][];
  images: "url" | "asset";
  maxNodes: number;
  maxDepth: number;
  maxBytes: number;
}>;
export type PluginUiSurface = keyof typeof PLUGIN_UI_SURFACES;

// ── Shared pieces ─────────────────────────────────────────────────────────

// Every word an app's tree draws is cleaned as it is read, never refused for a
// mark (app-text.ts): the bidi embedding, override and isolate marks are
// removed, so an app can never draw "redro ecalP" reversed into "Place order".
// Body words keep their spaces and line breaks; a label is one line, trimmed.
/** Words drawn as written (a text's body, a banner's text, help): bidi marks removed. */
const text = z.string().overwrite(stripBidiMarks).max(PLUGIN_UI_LIMITS.text);
/** One line of words up to `max` (a cell, a value, an image's description): cleaned (`cleanAppText`). */
const line = (max: number) => z.string().overwrite(cleanAppText).max(max);
const label = line(PLUGIN_UI_LIMITS.label).min(1);
const optionalLabel = line(PLUGIN_UI_LIMITS.label);
const tone = z.enum(PLUGIN_UI_TONES);
const recordId = z.string().trim().min(1).max(128);
const routeName = z.string().regex(PLUGIN_URL_NAME_PATTERN, PLUGIN_URL_NAME_RULE);
const attributeKey = z.string().regex(PLUGIN_KEY_PATTERN, PLUGIN_KEY_RULE);
/** Path segments after a route name: letters, digits and `-_.~`, never dot segments. */
const subpath = z.string().max(APP_ROUTE_SUBPATH_MAX).regex(APP_ROUTE_SUBPATH_PATTERN, "Use plain path segments.");
const queryValue = z.string().max(512);
const query = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/), queryValue)
  .refine((value) => Object.keys(value).length <= 20, "At most 20 query values.");
/** An https URL without credentials. */
const httpsUrl = z.string().max(2048).url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}, "Use an https:// address.");
export const PLUGIN_UI_STORE_PATH_REASON = "store_path_reserved";
/** A page on this store (`/products/x`): the storefront's one store-path schema. */
const storePath = storefrontStorePathSchema(PLUGIN_UI_STORE_PATH_REASON);

type JsonPrimitive = string | number | boolean | null;
export type PluginUiJson = JsonPrimitive | PluginUiJson[] | { [key: string]: PluginUiJson };
// A recursive schema's lazy returns one schema built once: zod's JSON Schema
// conversion calls a lazy's getter again (and a refined clone resolves its own
// copy until the first resolve is cached), so a getter that builds a new union
// on every call changes the sealed ABI schema with what ran first.
const jsonUnion = z.union([
  z.string().max(PLUGIN_UI_LIMITS.text), z.number().finite(), z.boolean(), z.null(),
  z.array(z.lazy(() => json)).max(100), z.record(z.string().max(64), z.lazy(() => json)),
]);
const json: z.ZodType<PluginUiJson> = z.lazy(() => jsonUnion).meta({ id: "PluginUiJson" });

/**
 * Where a link goes. Admin: one of this app's pages (by manifest page id), a
 * Scalius resource's detail page, an https site (a new tab), or one of this
 * app's files (`ctx.files`), which is saved. Buyer: a path on the store, or
 * one of this app's own pages (`app-page`, by the name of its public route).
 */
export const pluginUiTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("app-page"), page: z.string().regex(PLUGIN_URL_NAME_PATTERN, PLUGIN_URL_NAME_RULE), query: query.optional() }).strict(),
  z.object({ kind: z.literal("resource"), resource: z.enum(PLUGIN_UI_RESOURCES), id: recordId }).strict(),
  z.object({ kind: z.literal("external"), href: httpsUrl }).strict(),
  z.object({ kind: z.literal("store"), path: storePath }).strict(),
  z.object({ kind: z.literal("file"), file: z.string().regex(PLUGIN_FILE_ID_PATTERN, PLUGIN_FILE_ID_RULE) }).strict(),
]);
export type PluginUiTarget = z.infer<typeof pluginUiTargetSchema>;

/**
 * A request to the app's own route, with a JSON body: an admin route
 * (`/api/v1/plugins/<id>/admin/<route>[/<subpath>]`) on the admin surface, a
 * public route through the store's proxy (`/apps/<id>/<route>`) on the buyer
 * surface. Forms add their values under `values`.
 */
export const pluginUiRouteActionSchema = z.object({
  kind: z.literal("route"),
  route: routeName,
  subpath: subpath.optional(),
  method: z.enum(PLUGIN_UI_ACTION_METHODS).default("POST"),
  body: z.record(z.string().max(64), json).optional(),
}).strict();
export type PluginUiRouteAction = z.input<typeof pluginUiRouteActionSchema>;

/**
 * A change to one of the calling app's own line inputs (manifest
 * `checkout.lineInputs`) on cart lines: a buyer UI `set_line_input` button
 * and an island's `context.cart.setLineInput` send this one shape, and the
 * host runs one implementation for both. `key` is the input's key without
 * the app id (an app names only its own inputs); `value` null or "" clears
 * the answer. `lineKeys` names the cart lines (a `cart.line.after` extension
 * reads each line's key in `input.lines[].lineKey`); without it, every line the
 * input applies to (clearing: every line that has an answer). The host
 * checks it as the cart's own controls do: the input applies to each named
 * line, a choice that needs confirmation is asked for in the host's dialog
 * and carries the agreement's revision, and the store prices the line again;
 * checkout checks every answer again.
 */
export const lineInputChangeSchema = z.object({
  key: z.string().regex(LINE_INPUT_CHANGE_KEY_PATTERN, PLUGIN_KEY_RULE),
  value: z.string().max(LINE_INPUT_CHANGE_LIMITS.value).nullable(),
  lineKeys: z.array(z.string().min(1).max(LINE_INPUT_CHANGE_LIMITS.lineKey)).min(1).max(LINE_INPUT_CHANGE_LIMITS.lineKeys).optional(),
}).strict();
export type { LineInputChange } from "./line-input-change";

/**
 * What a button does: its app's route, a cart operation (buyer: add a line,
 * apply a code, set a checkout attribute, set or clear one of the app's own
 * line inputs), or open a page. `add_line` may name one of the app's own
 * purchase options (`<app id>.<key>`): the line is bought under it and the
 * app prices it.
 */
export const pluginUiActionSchema = z.union([
  pluginUiRouteActionSchema,
  z.object({ kind: z.literal("navigate"), to: pluginUiTargetSchema }).strict(),
  z.object({
    kind: z.literal("cart"), op: z.literal("add_line"), variantId: z.string().min(1).max(128), quantity: z.number().int().min(1).max(10),
    purchaseOption: z.string().max(PURCHASE_OPTION_ID_MAX_LENGTH).regex(PURCHASE_OPTION_ID_PATTERN).optional(),
  }).strict(),
  z.object({ kind: z.literal("cart"), op: z.literal("apply_code"), code: z.string().min(1).max(64) }).strict(),
  /** `key` is one of the app's `checkout.attributes`. */
  z.object({ kind: z.literal("cart"), op: z.literal("set_attribute"), key: attributeKey, value: z.string().max(500) }).strict(),
  /** One of the app's own `checkout.lineInputs` on cart lines (`lineInputChangeSchema`): value null clears it. */
  z.object({ kind: z.literal("cart"), op: z.literal("set_line_input"), ...lineInputChangeSchema.shape }).strict(),
]);
export type PluginUiAction = z.input<typeof pluginUiActionSchema>;
export type PluginUiCartAction = Extract<PluginUiAction, { kind: "cart" }>;

/** Asked before a button or form sends anything. */
export const pluginUiConfirmSchema = z.object({
  title: label,
  text: text.optional(),
  confirmLabel: label.optional(),
  /** Draw the confirm button as destructive. */
  destructive: z.boolean().optional(),
}).strict();

/** An image: an https URL on one of the app's approved hosts (`allowedHosts`) or the store's media (admin), or the store's media by id or one of the app's public files (buyer). */
export type PluginUiImageSource = string | { media: string } | { app: string };

// ── Node types ────────────────────────────────────────────────────────────

/**
 * One piece of a text node's sentence: plain words, or a link's words with
 * `to` (a link's rules: trimmed, 1 to 120 characters, the surface's targets).
 * Plain words are kept as written, spaces included, so the app sets the
 * spacing between pieces. Text, never markup.
 */
export interface PluginUiSpan {
  text: string;
  to?: PluginUiTarget;
}

export interface PluginUiButton {
  type: "button";
  label: string;
  tone?: "primary" | "secondary" | "critical";
  action: PluginUiAction;
  confirm?: z.infer<typeof pluginUiConfirmSchema>;
  disabled?: boolean;
}

export type PluginUiCell =
  | string
  | number
  | boolean
  | null
  | { badge: string; tone?: PluginUiTone }
  | { text: string; to: PluginUiTarget }
  /** Money as every app boundary carries it (`PluginMoney`): integer minor units of `currency` (ISO 4217). */
  | { amountMinor: number; currency: string }
  /** An ISO date or date-time, shown in the viewer's locale. */
  | { date: string };

export interface PluginUiTableColumn {
  key: string;
  label: string;
  align?: "start" | "end";
  /**
   * What the column's cells hold, so the dashboard sorts and filters it by
   * value: `text` (words or link cells), `number`, `money`, `date`, `badge`
   * or `boolean`; each cell is of that type or null. Needed for `sortable`
   * and `filterable`.
   */
  type?: PluginUiColumnType;
  /** Staff sort the table's rows by this column (the rows the table holds: never with `pagination`). */
  sortable?: boolean;
  /**
   * Staff filter the rows by this column: a `text` column by the words typed
   * in the table's search, a `badge` or `boolean` column by one of the values
   * its rows hold (never with `pagination`).
   */
  filterable?: boolean;
}

export interface PluginUiTableRow {
  id?: string;
  cells: Record<string, PluginUiCell>;
  /** The row opens this page. */
  to?: PluginUiTarget;
}

/** A value a `visibleWhen` compares with. */
export type PluginUiConditionValue = string | number | boolean | null;

/**
 * When a form's input or section is shown: a test of the value another
 * input of the same form, one before it, would send (`field` names it). A
 * hidden input is not drawn, not checked and not sent (its key is left out of
 * `values`), and reads as null to the conditions after it, so a chain hides
 * together. A list value (a multi-select, a picker of many) equals a value it
 * holds and is `in` a list it shares a value with; a money value compares
 * its `amountMinor`. `truthy: true` holds for any value but null, "", false,
 * 0 and an empty list; `truthy: false` for those.
 */
export type PluginUiCondition =
  | { field: string; equals: PluginUiConditionValue }
  | { field: string; notEquals: PluginUiConditionValue }
  | { field: string; in: PluginUiConditionValue[] }
  | { field: string; truthy: boolean };

interface InputBase {
  /** The key the value is sent under, unique within its form. */
  name: string;
  label: string;
  help?: string;
  required?: boolean;
  /** A validation message from the app (shown under the input). */
  error?: string;
  disabled?: boolean;
  /** Shown only while this holds (`PluginUiCondition`); hidden, it is neither checked nor sent. */
  visibleWhen?: PluginUiCondition;
}

/**
 * One piece of a rich text's paragraph, heading, quote or list item: words,
 * optionally bold, italic or set as code, or a link's words with `to` (a
 * link's rules, as a text node's). Text, never markup.
 */
export interface PluginUiRichPiece {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  to?: PluginUiTarget;
}

/**
 * One block of rich text: a paragraph, a heading (drawn one level under the
 * heading around it), a quote, or a list (`ordered`: numbered) whose items
 * are runs of pieces. Lists do not nest.
 */
export type PluginUiRichBlock =
  | { type: "paragraph"; content: PluginUiRichPiece[] }
  | { type: "heading"; content: PluginUiRichPiece[] }
  | { type: "quote"; content: PluginUiRichPiece[] }
  | { type: "list"; ordered?: boolean; items: PluginUiRichPiece[][] };

/** A chart's series: its name (the legend) and one value per label, null for a gap. */
export interface PluginUiChartSeries {
  name: string;
  values: Array<number | null>;
}

export type PluginUiInput =
  | (InputBase & { type: "text-field"; value?: string; placeholder?: string; minLength?: number; maxLength?: number; format?: "text" | "email" | "url" | "tel" })
  | (InputBase & { type: "textarea"; value?: string; placeholder?: string; maxLength?: number; rows?: number })
  | (InputBase & { type: "number-field"; value?: number | null; min?: number; max?: number; step?: number; integer?: boolean })
  | (InputBase & { type: "select"; value?: string | null; options: Array<{ value: string; label: string }>; placeholder?: string })
  | (InputBase & { type: "checkbox"; value?: boolean })
  /** `YYYY-MM-DD`. */
  | (InputBase & { type: "date-field"; value?: string | null; min?: string; max?: string })
  /**
   * A file staff choose (admin): the dashboard sends it to the platform,
   * which types it from its bytes and keeps it privately for this app; the
   * form sends its upload id (`bup_…`) under `name`, or null. `accept`: the
   * types it takes (`text/csv`, the default: UTF-8 text); `maxBytes`: at most
   * the store's upload size, which the platform enforces whatever is declared.
   */
  | (InputBase & { type: "file-field"; accept?: Array<(typeof ADMIN_UPLOAD_TYPES)[number]>; maxBytes?: number })
  /**
   * Several of the options (admin): ticks for a short list, a searched list
   * and chips for a long one. Sends the chosen values as a list, in the
   * options' order. `min` and `max` bound how many (`required`: at least one).
   */
  | (InputBase & { type: "multi-select"; value?: string[]; options: Array<{ value: string; label: string }>; min?: number; max?: number })
  /**
   * An amount of money (admin), typed and shown the dashboard's way (the
   * currency's symbol, its decimals, the store's whole-unit rule for its own
   * currency). `currency` (ISO 4217) defaults to the store's; `value`, `min`
   * and `max` are integer minor units of it (`min` defaults to 0). Sends
   * `{ amountMinor, currency }`, or null.
   */
  | (InputBase & { type: "money-field"; value?: number | null; currency?: string; min?: number; max?: number })
  /** A colour (admin): a swatch that opens the system picker beside a `#rrggbb` field. Sends `#rrggbb` (lower case), or null. */
  | (InputBase & { type: "color-field"; value?: string | null })
  /**
   * Records staff find through the dashboard's own search (admin): products,
   * variants (SKUs), customers, collections, categories or orders. Sends the
   * id, or null; with `multiple`, a list of up to `max` ids (at most 50). A
   * staff member who may not see that resource sees the field read-only.
   */
  | (InputBase & { type: "resource-picker"; resource: PluginUiPickerResource; multiple?: boolean; max?: number; value?: string | string[] | null; placeholder?: string })
  /**
   * An https address the app may send to (admin; the manifest says
   * `merchantHosts: true`). When staff save the form the store asks the
   * owner, in its own dialog, whether the app may send to that host; only
   * then is the form sent, with the address as text (or null).
   */
  | (InputBase & { type: "host-field"; value?: string | null; placeholder?: string });

export type PluginUiNode =
  | { type: "page"; title?: string; description?: string; actions?: PluginUiButton[]; children: PluginUiNode[] }
  /** `visibleWhen` (inside a form): shown, its inputs with it, only while it holds. */
  | { type: "section"; title?: string; description?: string; visibleWhen?: PluginUiCondition; children: PluginUiNode[] }
  | { type: "card"; title?: string; description?: string; actions?: PluginUiButton[]; children: PluginUiNode[] }
  /**
   * Children in a column, or in a row (`horizontal`): a row lays its pieces
   * side by side where its box is wide enough and wraps them where it is
   * not; a vertical stack in it (a column of words) takes the room left and
   * goes to a line of its own before it gets too narrow to read. `tone`
   * (buyer) draws it on a toned surface (an offer row, a status box) whose
   * pieces a theme styles on that surface; a toned row keeps its last
   * piece (its action) at the row's end when it wraps.
   */
  | { type: "stack"; direction?: "vertical" | "horizontal"; gap?: "sm" | "md" | "lg"; tone?: PluginUiTone; children: PluginUiNode[] }
  | { type: "columns"; children: PluginUiNode[] }
  | { type: "heading"; text: string; level?: 2 | 3 | 4 }
  /**
   * Words, or a sentence of pieces (`PluginUiSpan[]`) some of which are links
   * drawn inside it. `tone` colours the words (a price, a warning); `mono`
   * sets them in the monospace face (an ID, a code).
   */
  | { type: "text"; text: string | PluginUiSpan[]; tone?: PluginUiTone; size?: "sm" | "md"; emphasis?: "strong" | "mono" }
  | { type: "badge"; text: string; tone?: PluginUiTone }
  | { type: "banner"; tone: PluginUiTone; title?: string; text?: string; actions?: PluginUiButton[] }
  | { type: "key-value"; items: Array<{ label: string; value: string | number | boolean | null; tone?: PluginUiTone }> }
  | { type: "stat"; label: string; value: string | number; help?: string }
  | { type: "table"; caption?: string; columns: PluginUiTableColumn[]; rows: PluginUiTableRow[]; pagination?: { previous?: string | null; next?: string | null; total?: number | null }; empty?: { title: string; text?: string } }
  | { type: "empty-state"; title: string; text?: string; action?: PluginUiButton }
  | { type: "image"; src: PluginUiImageSource; alt: string; width?: number; height?: number }
  | { type: "link"; text: string; to: PluginUiTarget }
  | { type: "divider" }
  | PluginUiButton
  | { type: "form"; action: PluginUiRouteAction; submitLabel: string; confirm?: z.infer<typeof pluginUiConfirmSchema>; children: PluginUiNode[] }
  | PluginUiInput
  /** A checkout attribute the app declares (`checkout.attributes`), drawn as the store's own input (buyer). */
  | { type: "field"; attribute: string; choices?: Array<{ value: string; label: string }> }
  /**
   * Progress of a long action, e.g. a background job (`ctx.jobs.get`): a bar
   * at `value` of `max` (`0 <= value <= max`, `max > 0`) with its percentage
   * (admin). `live: true` makes the dashboard read the surface again every
   * few seconds while a live progress is shown (for at most 10 minutes).
   */
  | { type: "progress"; label: string; value: number; max: number; help?: string; live?: boolean }
  /**
   * A summary line the buyer opens to show its children (buyer): drawn as the
   * browser's own disclosure (`<details>`), so it opens with a click, Enter or
   * Space and without scripts. `open` draws it open at first. Its nodes count
   * toward the tree's limit like any other.
   */
  | { type: "disclosure"; summary: string; open?: boolean; children: PluginUiNode[] }
  /**
   * A small glyph of a tone in a circle (buyer): "!" warning, a tick
   * success, "i" info, "×" critical, a dot neutral. Decoration beside the
   * words that say the same, so assistive technology skips it.
   */
  | { type: "mark"; tone: PluginUiTone }
  /**
   * A chart of the document's own numbers (admin): `line`, `area` or `bar`
   * series over the `labels` axis, or a `donut` of one series' shares.
   * `format` writes the values: `number`, `percent` (12.5 is 12.5%) or
   * `money` (integer minor units of `currency`). `title` names it for
   * everyone; the dashboard also gives screen readers its numbers as a table
   * and keyboard users the arrow keys.
   */
  | {
    type: "chart";
    kind: (typeof PLUGIN_UI_CHART_KINDS)[number];
    title: string;
    description?: string;
    labels: string[];
    series: PluginUiChartSeries[];
    format?: (typeof PLUGIN_UI_CHART_FORMATS)[number];
    currency?: string;
  }
  /** Formatted words (admin): paragraphs, headings, quotes and lists of pieces (`PluginUiRichBlock`), never markup. */
  | { type: "rich-text"; blocks: PluginUiRichBlock[] };

const buttonSchema = z.object({
  type: z.literal("button"),
  label,
  tone: z.enum(["primary", "secondary", "critical"]).optional(),
  action: pluginUiActionSchema,
  confirm: pluginUiConfirmSchema.optional(),
  disabled: z.boolean().optional(),
}).strict();

const buttons = z.array(buttonSchema).max(5);
const cellSchema = z.union([
  text,
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.object({ badge: optionalLabel, tone: tone.optional() }).strict(),
  z.object({ text: line(PLUGIN_UI_LIMITS.label * 2), to: pluginUiTargetSchema }).strict(),
  z.object({ amountMinor: z.number().int().safe(), currency: z.string().regex(/^[A-Z]{3}$/) }).strict(),
  z.object({ date: z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), "Use an ISO date.") }).strict(),
]);
const columnKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/);
/** Whether a cell holds what a column of `type` holds (null always does). */
function cellFitsColumn(cell: PluginUiCell, type: PluginUiColumnType): boolean {
  if (cell === null) return true;
  switch (type) {
    case "text":
      return typeof cell === "string" || (typeof cell === "object" && "to" in cell);
    case "number":
      return typeof cell === "number";
    case "boolean":
      return typeof cell === "boolean";
    case "badge":
      return typeof cell === "object" && "badge" in cell;
    case "money":
      return typeof cell === "object" && "amountMinor" in cell;
    case "date":
      return typeof cell === "object" && "date" in cell;
  }
}
const filterColumnTypes = new Set<string>(PLUGIN_UI_FILTER_COLUMN_TYPES);
const tableSchema = z.object({
  type: z.literal("table"),
  caption: optionalLabel.optional(),
  columns: z.array(z.object({
    key: columnKey,
    label: optionalLabel,
    align: z.enum(["start", "end"]).optional(),
    type: z.enum(PLUGIN_UI_COLUMN_TYPES).optional(),
    sortable: z.boolean().optional(),
    filterable: z.boolean().optional(),
  }).strict())
    .min(1).max(PLUGIN_UI_LIMITS.maxTableColumns),
  rows: z.array(z.object({
    id: recordId.optional(),
    cells: z.record(columnKey, cellSchema),
    to: pluginUiTargetSchema.optional(),
  }).strict()).max(PLUGIN_UI_LIMITS.maxTableRows),
  pagination: z.object({
    previous: z.string().max(512).nullable().optional(),
    next: z.string().max(512).nullable().optional(),
    total: z.number().int().min(0).nullable().optional(),
  }).strict().optional(),
  empty: z.object({ title: label, text: text.optional() }).strict().optional(),
}).strict().superRefine((table, context) => {
  const keys = table.columns.map((column) => column.key);
  if (new Set(keys).size !== keys.length) context.addIssue({ code: "custom", path: ["columns"], message: "Column keys must be unique." });
  table.rows.forEach((row, index) => {
    const unknown = Object.keys(row.cells).find((key) => !keys.includes(key));
    if (unknown) context.addIssue({ code: "custom", path: ["rows", index, "cells", unknown], message: `Unknown column ${unknown}.` });
  });
  table.columns.forEach((column, index) => {
    const at = ["columns", index];
    if ((column.sortable || column.filterable) && !column.type) {
      context.addIssue({ code: "custom", path: [...at, "type"], message: "A sortable or filterable column says its type." });
      return;
    }
    if (column.filterable && column.type && !filterColumnTypes.has(column.type)) {
      context.addIssue({ code: "custom", path: [...at, "filterable"], message: `Filter a text, badge or boolean column; a ${column.type} column sorts.` });
    }
    if ((column.sortable || column.filterable) && table.pagination) {
      context.addIssue({ code: "custom", path: [...at], message: "A paged table sorts and filters on the app's side: sortable and filterable columns sort only the rows a table holds." });
    }
    if (!column.type) return;
    const type = column.type;
    const row = table.rows.findIndex((entry) => entry.cells[column.key] !== undefined && !cellFitsColumn(entry.cells[column.key]!, type));
    if (row >= 0) context.addIssue({ code: "custom", path: ["rows", row, "cells", column.key], message: `A ${type} column holds ${type} cells or null.` });
  });
});

const inputName = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/);
const conditionValue = z.union([z.string().max(128), z.number().finite(), z.boolean(), z.null()]);
const CONDITION_OPERATORS = ["equals", "notEquals", "in", "truthy"] as const;
/** A `visibleWhen`: one input's name and exactly one test (`PluginUiCondition`). */
const conditionSchema = z.object({
  field: inputName,
  equals: conditionValue.optional(),
  notEquals: conditionValue.optional(),
  in: z.array(conditionValue).min(1).max(PLUGIN_UI_BLOCK_LIMITS.conditionValues).optional(),
  truthy: z.boolean().optional(),
}).strict().refine(
  (condition) => CONDITION_OPERATORS.filter((operator) => condition[operator] !== undefined).length === 1,
  "Give visibleWhen exactly one of equals, notEquals, in or truthy.",
);
const inputBase = {
  name: inputName,
  label,
  help: text.optional(),
  required: z.boolean().optional(),
  error: optionalLabel.optional(),
  disabled: z.boolean().optional(),
  visibleWhen: conditionSchema.optional(),
};
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const inputSchemas = [
  z.object({
    ...inputBase,
    type: z.literal("text-field"),
    value: z.string().max(PLUGIN_UI_LIMITS.text).optional(),
    placeholder: optionalLabel.optional(),
    minLength: z.number().int().min(0).max(PLUGIN_UI_LIMITS.text).optional(),
    maxLength: z.number().int().min(1).max(PLUGIN_UI_LIMITS.text).optional(),
    format: z.enum(["text", "email", "url", "tel"]).optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("textarea"),
    value: z.string().max(10_000).optional(),
    placeholder: optionalLabel.optional(),
    maxLength: z.number().int().min(1).max(10_000).optional(),
    rows: z.number().int().min(2).max(20).optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("number-field"),
    value: z.number().finite().nullable().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    integer: z.boolean().optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("select"),
    value: z.string().max(128).nullable().optional(),
    options: z.array(z.object({ value: z.string().min(1).max(128), label }).strict()).min(1).max(PLUGIN_UI_LIMITS.maxOptions),
    placeholder: optionalLabel.optional(),
  }).strict(),
  z.object({ ...inputBase, type: z.literal("checkbox"), value: z.boolean().optional() }).strict(),
  z.object({ ...inputBase, type: z.literal("date-field"), value: isoDate.nullable().optional(), min: isoDate.optional(), max: isoDate.optional() }).strict(),
] as const;
/** Added after the sealed nodes (the union's positions stay): an admin form's file. */
const fileFieldSchema = z.object({
  ...inputBase,
  type: z.literal("file-field"),
  accept: z.array(z.enum(ADMIN_UPLOAD_TYPES)).min(1).max(ADMIN_UPLOAD_TYPES.length).optional(),
  maxBytes: z.number().int().min(1).max(BUYER_UPLOAD_DECLARATION_LIMITS.maxBytes).optional(),
}).strict();

const optionValue = z.string().min(1).max(128);
const options = z.array(z.object({ value: optionValue, label }).strict()).min(1).max(PLUGIN_UI_LIMITS.maxOptions);
const currencyCode = z.string().regex(/^[A-Z]{3}$/, "Use an ISO 4217 currency code, such as BDT.");
/** Integer minor units within the platform's money range. */
const minorAmount = z.number().int().min(-MAX_MINOR_AMOUNT).max(MAX_MINOR_AMOUNT);
const count = (max: number) => z.number().int().min(0).max(max);
/** Added after the sealed nodes: the admin form's newer inputs. */
const newerInputSchemas = [
  z.object({
    ...inputBase,
    type: z.literal("multi-select"),
    value: z.array(optionValue).max(PLUGIN_UI_LIMITS.maxOptions).optional(),
    options,
    min: count(PLUGIN_UI_LIMITS.maxOptions).optional(),
    max: count(PLUGIN_UI_LIMITS.maxOptions).min(1).optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("money-field"),
    value: minorAmount.nullable().optional(),
    currency: currencyCode.optional(),
    min: minorAmount.optional(),
    max: minorAmount.optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("color-field"),
    value: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use a #rrggbb colour.").overwrite((value) => value.toLowerCase()).nullable().optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("resource-picker"),
    resource: z.enum(PLUGIN_UI_PICKER_RESOURCES),
    multiple: z.boolean().optional(),
    max: count(PLUGIN_UI_BLOCK_LIMITS.pickerIds).min(1).optional(),
    value: z.union([recordId, z.array(recordId).max(PLUGIN_UI_BLOCK_LIMITS.pickerIds)]).nullable().optional(),
    placeholder: optionalLabel.optional(),
  }).strict(),
  z.object({
    ...inputBase,
    type: z.literal("host-field"),
    value: z.string().max(PLUGIN_UI_LIMITS.text).nullable().optional(),
    placeholder: optionalLabel.optional(),
  }).strict(),
] as const;

/**
 * A span's words, cleaned and never trimmed: plain ones as written (spaces
 * and line breaks kept, bidi marks removed), a link's one line of 1 to 120
 * characters with no space at either end (the app puts the spaces between
 * pieces in its plain words, so nothing is glued or moved).
 */
const spanSchema = z.object({
  text: z.string().min(1, "A piece has words.").max(PLUGIN_UI_LIMITS.text, `A piece holds at most ${PLUGIN_UI_LIMITS.text} characters.`),
  to: pluginUiTargetSchema.optional(),
}).strict()
  .overwrite((span) => ({ ...span, text: span.to ? cleanAppLine(span.text) : stripBidiMarks(span.text) }))
  .superRefine((span, context) => {
    if (!span.to) return;
    if (span.text.length < 1 || span.text.length > PLUGIN_UI_LIMITS.label) {
      context.addIssue({ code: "custom", path: ["text"], message: `A link's words are 1 to ${PLUGIN_UI_LIMITS.label} characters.` });
    } else if (/^\s|\s$/u.test(span.text)) {
      context.addIssue({ code: "custom", path: ["text"], message: "A link's words have no space at either end: put it in the plain piece beside the link." });
    }
  });
/**
 * A text node's sentence: 1 to 20 pieces of at most 2000 characters in all
 * (as one text). A plain piece that cleans to nothing is dropped.
 */
const spans = z.array(spanSchema)
  .overwrite((pieces) => pieces.filter((piece) => piece.to || piece.text !== ""))
  .min(1, `A text's pieces are 1 to ${PLUGIN_UI_LIMITS.maxSpans}: give it words.`)
  .max(PLUGIN_UI_LIMITS.maxSpans, `A text holds at most ${PLUGIN_UI_LIMITS.maxSpans} pieces.`)
  .refine(
    (pieces) => pieces.reduce((total, piece) => total + piece.text.length, 0) <= PLUGIN_UI_LIMITS.text,
    `A text's pieces hold at most ${PLUGIN_UI_LIMITS.text} characters in all.`,
  );

/**
 * A rich-text piece: words (bidi marks removed), with marks, or a link's
 * words (`to`, the link rules of a text node's span: one line, 1 to 120
 * characters, no space at either end).
 */
const richPieceSchema = z.object({
  text: z.string().min(1, "A piece has words.").max(PLUGIN_UI_LIMITS.text, `A piece holds at most ${PLUGIN_UI_LIMITS.text} characters.`),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  code: z.boolean().optional(),
  to: pluginUiTargetSchema.optional(),
}).strict()
  .overwrite((piece) => ({ ...piece, text: piece.to ? cleanAppLine(piece.text) : stripBidiMarks(piece.text) }))
  .superRefine((piece, context) => {
    if (piece.to && (piece.text.length < 1 || piece.text.length > PLUGIN_UI_LIMITS.label || /^\s|\s$/u.test(piece.text))) {
      context.addIssue({ code: "custom", path: ["text"], message: `A link's words are one line of 1 to ${PLUGIN_UI_LIMITS.label} characters with no space at either end.` });
    } else if (!piece.to && piece.text === "") {
      context.addIssue({ code: "custom", path: ["text"], message: "A piece has words." });
    }
  });
const richPieces = z.array(richPieceSchema).min(1).max(PLUGIN_UI_BLOCK_LIMITS.richTextPieces);
const richBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("paragraph"), content: richPieces }).strict(),
  z.object({ type: z.literal("heading"), content: richPieces }).strict(),
  z.object({ type: z.literal("quote"), content: richPieces }).strict(),
  z.object({ type: z.literal("list"), ordered: z.boolean().optional(), items: z.array(richPieces).min(1).max(PLUGIN_UI_BLOCK_LIMITS.richTextItems) }).strict(),
]);
/** Every piece of a rich text, in reading order. */
export function pluginUiRichPieces(blocks: readonly PluginUiRichBlock[]): PluginUiRichPiece[] {
  return blocks.flatMap((block) => (block.type === "list" ? block.items.flat() : block.content));
}
const richBlocks = z.array(richBlockSchema).min(1).max(PLUGIN_UI_BLOCK_LIMITS.richTextBlocks).refine(
  (blocks) => pluginUiRichPieces(blocks as PluginUiRichBlock[]).reduce((total, piece) => total + piece.text.length, 0) <= PLUGIN_UI_BLOCK_LIMITS.richTextChars,
  `A rich text holds at most ${PLUGIN_UI_BLOCK_LIMITS.richTextChars} characters in all.`,
);

const chartSchema = z.object({
  type: z.literal("chart"),
  kind: z.enum(PLUGIN_UI_CHART_KINDS),
  title: label,
  description: text.optional(),
  labels: z.array(label).min(1).max(PLUGIN_UI_BLOCK_LIMITS.chartPoints),
  series: z.array(z.object({
    name: label,
    values: z.array(z.number().finite().nullable()).min(1).max(PLUGIN_UI_BLOCK_LIMITS.chartPoints),
  }).strict()).min(1).max(PLUGIN_UI_BLOCK_LIMITS.chartSeries),
  format: z.enum(PLUGIN_UI_CHART_FORMATS).optional(),
  currency: currencyCode.optional(),
}).strict().superRefine((chart, context) => {
  const issue = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
  chart.series.forEach((series, index) => {
    if (series.values.length !== chart.labels.length) issue(["series", index, "values"], `A series holds one value per label (${chart.labels.length}).`);
  });
  if ((chart.format === "money") !== (chart.currency !== undefined)) {
    issue(["currency"], chart.format === "money" ? "A money chart names its currency." : "Only a money chart names a currency.");
  }
  if (chart.format === "money") {
    chart.series.forEach((series, index) => {
      const at = series.values.findIndex((value) => value !== null && (!Number.isInteger(value) || Math.abs(value) > MAX_MINOR_AMOUNT));
      if (at >= 0) issue(["series", index, "values", at], "Money is integer minor units.");
    });
  }
  if (chart.kind === "donut") {
    if (chart.series.length !== 1) issue(["series"], "A donut draws one series.");
    if (chart.labels.length > PLUGIN_UI_BLOCK_LIMITS.chartSeries) issue(["labels"], `A donut has at most ${PLUGIN_UI_BLOCK_LIMITS.chartSeries} slices: join the rest as one.`);
    const at = chart.series[0]?.values.findIndex((value) => value === null || value < 0) ?? -1;
    if (at >= 0) issue(["series", 0, "values", at], "A donut's slices are zero or more.");
  }
});

const children = z.array(z.lazy(() => pluginUiNodeSchema)).max(PLUGIN_UI_LIMITS.maxChildren);
/** An app's public file (`public/…`, served under its release). */
const appFile = z.string().max(256).regex(/^public\/[a-zA-Z0-9_/-]+(?:\.[a-zA-Z0-9]+)?$/).refine((path) => !path.includes(".."));

const nodeUnion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("page"), title: optionalLabel.optional(), description: text.optional(), actions: buttons.optional(), children }).strict(),
  z.object({ type: z.literal("section"), title: optionalLabel.optional(), description: text.optional(), visibleWhen: conditionSchema.optional(), children }).strict(),
  z.object({ type: z.literal("card"), title: optionalLabel.optional(), description: text.optional(), actions: buttons.optional(), children }).strict(),
  z.object({
    type: z.literal("stack"),
    direction: z.enum(["vertical", "horizontal"]).optional(),
    gap: z.enum(["sm", "md", "lg"]).optional(),
    tone: tone.optional(),
    children,
  }).strict(),
  z.object({ type: z.literal("columns"), children: z.array(z.lazy(() => pluginUiNodeSchema)).min(1).max(4) }).strict(),
  z.object({ type: z.literal("heading"), text: label, level: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional() }).strict(),
  z.object({
    type: z.literal("text"),
    text: z.union([text, spans]),
    tone: tone.optional(),
    size: z.enum(["sm", "md"]).optional(),
    emphasis: z.enum(["strong", "mono"]).optional(),
  }).strict(),
  z.object({ type: z.literal("badge"), text: label, tone: tone.optional() }).strict(),
  z.object({ type: z.literal("banner"), tone, title: optionalLabel.optional(), text: text.optional(), actions: buttons.optional() }).strict(),
  z.object({
    type: z.literal("key-value"),
    items: z.array(z.object({
      label,
      value: z.union([text, z.number().finite(), z.boolean(), z.null()]),
      tone: tone.optional(),
    }).strict()).max(PLUGIN_UI_LIMITS.maxKeyValueItems),
  }).strict(),
  z.object({ type: z.literal("stat"), label, value: z.union([line(PLUGIN_UI_LIMITS.label), z.number().finite()]), help: optionalLabel.optional() }).strict(),
  tableSchema,
  z.object({ type: z.literal("empty-state"), title: label, text: text.optional(), action: buttonSchema.optional() }).strict(),
  z.object({
    type: z.literal("image"),
    src: z.union([httpsUrl, z.object({ media: z.string().min(1).max(128) }).strict(), z.object({ app: appFile }).strict()]),
    alt: line(PLUGIN_UI_LIMITS.label * 2),
    width: z.number().int().min(1).max(4000).optional(),
    height: z.number().int().min(1).max(4000).optional(),
  }).strict(),
  z.object({ type: z.literal("link"), text: label, to: pluginUiTargetSchema }).strict(),
  z.object({ type: z.literal("divider") }).strict(),
  buttonSchema,
  z.object({
    type: z.literal("form"),
    action: pluginUiRouteActionSchema,
    submitLabel: label,
    confirm: pluginUiConfirmSchema.optional(),
    children,
  }).strict(),
  ...inputSchemas,
  z.object({
    type: z.literal("field"),
    attribute: attributeKey,
    /**
     * Choices the extension computed for this render (open delivery slots
     * from its records and `input.now`), drawn as a select: over a `text`
     * attribute (the answer is text the app's `cart.validate` checks), a
     * `date` (valid days, written in the reader's language) or a `choice`
     * (some of its declared values; the order keeps the declared label).
     */
    choices: z.array(z.object({ value: z.string().min(1).max(500), label }).strict()).min(1).max(50).optional(),
  }).strict(),
  z.object({
    type: z.literal("progress"),
    label,
    value: z.number().finite().min(0),
    max: z.number().finite().positive(),
    help: optionalLabel.optional(),
    live: z.boolean().optional(),
  }).strict(),
  fileFieldSchema,
  z.object({ type: z.literal("disclosure"), summary: label, open: z.boolean().optional(), children }).strict(),
  z.object({ type: z.literal("mark"), tone }).strict(),
  ...newerInputSchemas,
  chartSchema,
  z.object({ type: z.literal("rich-text"), blocks: richBlocks }).strict(),
]);

/**
 * One node of either surface (the surface rules are checked on the whole tree:
 * `pluginUiTreeSchema`). The lazy returns the one union above, never a new one.
 */
export const pluginUiNodeSchema: z.ZodType<PluginUiNode> = z.lazy(() => nodeUnion).meta({ id: "PluginUiNode" }) as z.ZodType<PluginUiNode>;

/** What a UI route or function answers: the tree and its version. */
export interface PluginUiDocument {
  version: typeof PLUGIN_UI_VERSION;
  root: PluginUiNode;
}

/** The child lists of a node (attached buttons excluded: `attachedButtons`). */
function childNodes(node: PluginUiNode): readonly PluginUiNode[] {
  switch (node.type) {
    case "page":
    case "section":
    case "card":
    case "stack":
    case "columns":
    case "form":
    case "disclosure":
      return node.children;
    default:
      return [];
  }
}

function attachedButtons(node: PluginUiNode): readonly PluginUiButton[] {
  switch (node.type) {
    case "page":
    case "card":
    case "banner":
      return node.actions ?? [];
    case "empty-state":
      return node.action ? [node.action] : [];
    default:
      return [];
  }
}

/** Every link target a node names (its own, its text's links, its table's rows and cells). */
export function nodeTargets(node: PluginUiNode): PluginUiTarget[] {
  if (node.type === "link") return [node.to];
  if (node.type === "text") return typeof node.text === "string" ? [] : node.text.flatMap((span) => (span.to ? [span.to] : []));
  if (node.type === "rich-text") return pluginUiRichPieces(node.blocks).flatMap((piece) => (piece.to ? [piece.to] : []));
  if (node.type === "button" && node.action.kind === "navigate") return [node.action.to];
  if (node.type === "table") {
    return node.rows.flatMap((row) => [
      ...(row.to ? [row.to] : []),
      ...Object.values(row.cells).flatMap((cell) => (cell && typeof cell === "object" && "to" in cell ? [cell.to] : [])),
    ]);
  }
  return [];
}

/** Every action in the tree: buttons (attached ones too) and forms. */
export function pluginUiActions(root: PluginUiNode): PluginUiAction[] {
  const actions: PluginUiAction[] = [];
  const visit = (node: PluginUiNode) => {
    if (node.type === "button") actions.push(node.action);
    if (node.type === "form") actions.push(node.action);
    for (const button of attachedButtons(node)) actions.push(button.action);
    childNodes(node).forEach(visit);
  };
  visit(root);
  return actions;
}

/** Every route action in the tree (the host checks each against the app's declared routes). */
export function pluginUiRouteActions(root: PluginUiNode): PluginUiRouteAction[] {
  return pluginUiActions(root).filter((action): action is PluginUiRouteAction => action.kind === "route");
}

/** Whether the tree shows a `live` progress (the dashboard then reads the surface again every few seconds). */
export function pluginUiHasLiveProgress(root: PluginUiNode): boolean {
  return pluginUiNodes(root).some((node) => node.type === "progress" && node.live === true);
}

/** Every node of the tree, attached buttons included, depth first. */
export function pluginUiNodes(root: PluginUiNode): PluginUiNode[] {
  const nodes: PluginUiNode[] = [];
  const visit = (node: PluginUiNode) => {
    nodes.push(node, ...attachedButtons(node));
    childNodes(node).forEach(visit);
  };
  visit(root);
  return nodes;
}

const inputTypes = new Set<string>(PLUGIN_UI_INPUT_TYPES);

type BuyerLabel = StoreWordsLabel;
type BuyerNodeType = (typeof PLUGIN_UI_SURFACES.buyer.nodes)[number];
const none = (): BuyerLabel[] => [];
/**
 * A sentence's labels: its whole words as one (a text that is only "Total",
 * beside a price, reads as the store's row), and each run of its links joined
 * across the plain pieces between them that hold only spaces ("Place" " "
 * "order" drawn as one underlined "Place order").
 */
function sentenceLabels(pieces: string | readonly PluginUiSpan[], at: (string | number)[]): BuyerLabel[] {
  if (typeof pieces === "string") return [{ text: pieces, at, kind: "sentence" }];
  const labels: BuyerLabel[] = [{ text: pieces.map((piece) => piece.text).join(""), at, kind: "sentence" }];
  let run: { text: string; index: number; links: number } | null = null;
  const close = () => { if (run && run.links > 0) labels.push({ text: run.text, at: [...at, run.index, "text"], kind: "link" }); run = null; };
  pieces.forEach((piece, index) => {
    if (piece.to) {
      run = run ? { ...run, text: run.text + piece.text, links: run.links + 1 } : { text: piece.text, index, links: 1 };
    } else if (run && isBlankWords(piece.text)) {
      run = { ...run, text: run.text + piece.text };
    } else {
      close();
    }
  });
  close();
  return labels;
}

/**
 * The words each buyer node draws, each with its label kind: what may never
 * pass for the store's words where that kind is held to them
 * (store-words.ts `STORE_WORD_LABEL_KINDS`: a button or link to the action
 * words, a heading, badge, banner title or key-value label to the amount
 * words, a sentence or a description only as a whole fixed word).
 * Key-value values are values ("Paid" beside "Status"). Keyed by the buyer
 * surface's nodes, so a node the surface gains names its labels here.
 */
const BUYER_LABELS: { [T in BuyerNodeType]: (node: Extract<PluginUiNode, { type: T }>) => BuyerLabel[] } = {
  stack: none, columns: none, divider: none, mark: none,
  image: (node) => [{ text: node.alt, at: ["alt"], kind: "alt" }],
  heading: (node) => [{ text: node.text, at: ["text"], kind: "heading" }],
  badge: (node) => [{ text: node.text, at: ["text"], kind: "badge" }],
  link: (node) => [{ text: node.text, at: ["text"], kind: "link" }],
  text: (node) => sentenceLabels(node.text, ["text"]),
  banner: (node) => [...(node.title ? [{ text: node.title, at: ["title"], kind: "banner-title" as const }] : []), ...(node.text ? sentenceLabels(node.text, ["text"]) : [])],
  "key-value": (node) => node.items.map((item, index) => ({ text: item.label, at: ["items", index, "label"], kind: "key-value" as const })),
  // A buyer button asks nothing first (`confirm` is refused on the buyer surface).
  button: (node) => [{ text: node.label, at: ["label"], kind: "button" }],
  field: (node) => (node.choices ?? []).map((choice, index) => ({ text: choice.label, at: ["choices", index, "label"], kind: "choice" as const })),
  disclosure: (node) => [{ text: node.summary, at: ["summary"], kind: "disclosure" }],
};

function buyerLabels(node: PluginUiNode): BuyerLabel[] {
  const labels = BUYER_LABELS[node.type as BuyerNodeType] as ((node: PluginUiNode) => BuyerLabel[]) | undefined;
  return labels ? labels(node) : [];
}

/**
 * Structural rules zod cannot say: the surface's nodes, actions, link
 * targets and image sources, its size and depth, pages only at the root,
 * inputs only in forms, unique input names, and on a buyer page no label,
 * link or button that reads as the store's own action or amount word.
 */
function checkTree(root: PluginUiNode, surface: PluginUiSurface, context: z.RefinementCtx): void {
  const rules = PLUGIN_UI_SURFACES[surface];
  const nodeTypes = new Set<string>(rules.nodes);
  const actionKinds = new Set<string>(rules.actions);
  const targetKinds = new Set<string>(rules.targets);
  let nodes = 0;
  let reported = false;
  const report = (path: (string | number)[], message: string) => {
    if (reported) return;
    reported = true;
    context.addIssue({ code: "custom", path, message });
  };
  const allowed = (node: PluginUiNode, path: (string | number)[]): boolean => {
    if (!nodeTypes.has(node.type)) return report([...path, "type"], `${node.type} is not shown on the ${surface} surface.`), false;
    const action = node.type === "button" ? node.action : node.type === "form" ? node.action : null;
    if (action && !actionKinds.has(action.kind)) return report([...path, "action"], `A ${action.kind} action is not available on the ${surface} surface.`), false;
    const target = nodeTargets(node).find((entry) => !targetKinds.has(entry.kind));
    if (target) return report(path, `A ${target.kind} link is not available on the ${surface} surface.`), false;
    // The store draws no dialog before a buyer button runs: a confirm it would never ask is refused, not ignored.
    if (node.type === "button" && node.confirm && surface === "buyer") return report([...path, "confirm"], "A buyer button runs when pressed: confirm is drawn on the dashboard only."), false;
    if (node.type === "image" && (typeof node.src === "string") !== (rules.images === "url")) {
      return report([...path, "src"], surface === "admin" ? "Use an https:// image address." : "Use { media } or { app } for an image."), false;
    }
    // On a buyer page an app's words never pass for the store's action or amount words where they could (store-words.ts):
    // the block is refused, which costs the buyer one app block and never the checkout.
    if (surface === "buyer") {
      const [word] = storeWordsIssues(buyerLabels(node), "say what your block does");
      if (word) {
        if (!reported) context.addIssue({ code: "custom", path: [...path, ...word.path], message: word.message, params: { reason: word.reason } });
        reported = true;
        return false;
      }
    }
    return true;
  };
  const visit = (node: PluginUiNode, depth: number, path: (string | number)[], inForm: Set<string> | null) => {
    nodes += 1 + attachedButtons(node).length;
    if (nodes > rules.maxNodes) return report(path, `A tree has at most ${rules.maxNodes} nodes.`);
    if (depth > rules.maxDepth) return report(path, `A tree nests at most ${rules.maxDepth} levels.`);
    if (!allowed(node, path)) return;
    if (attachedButtons(node).some((button, index) => !allowed(button, [...path, "actions", index]))) return;
    if (node.type === "page" && depth !== 1) return report(path, "A page is only ever the root.");
    if (node.type === "stack" && node.tone && surface !== "buyer") return report([...path, "tone"], `A toned stack is not shown on the ${surface} surface.`);
    if (node.type === "field" && node.choices && new Set(node.choices.map((choice) => choice.value)).size !== node.choices.length) {
      return report([...path, "choices"], "Choice values must be unique.");
    }
    const when = node.type === "section" || inputTypes.has(node.type) ? (node as { visibleWhen?: PluginUiCondition }).visibleWhen : undefined;
    if (when) {
      if (!inForm) return report([...path, "visibleWhen"], "visibleWhen shows or hides part of a form: use it inside a form.");
      // Only an input before it: the form reads its conditions in order, so none can wait on itself.
      if (!inForm.has(when.field)) return report([...path, "visibleWhen", "field"], `visibleWhen names ${when.field}, which is not an input before it in this form.`);
    }
    if (inputTypes.has(node.type)) {
      if (!inForm) return report(path, "Inputs belong inside a form.");
      const name = (node as PluginUiInput).name;
      if (inForm.has(name)) return report([...path, "name"], `Two inputs are named ${name}.`);
      inForm.add(name);
    }
    if (node.type === "form" && inForm) return report(path, "Forms do not nest.");
    if (node.type === "number-field" && node.min !== undefined && node.max !== undefined && node.min > node.max) {
      return report([...path, "min"], "min must not exceed max.");
    }
    if (node.type === "progress" && node.value > node.max) {
      return report([...path, "value"], "value must not exceed max.");
    }
    if (node.type === "select" && node.value != null && !node.options.some((option) => option.value === node.value)) {
      return report([...path, "value"], "The value must be one of the options.");
    }
    const problem = newerInputProblem(node);
    if (problem) return report([...path, ...problem.at], problem.message);
    const formNames = node.type === "form" ? new Set<string>() : inForm;
    childNodes(node).forEach((child, index) => visit(child, depth + 1, [...path, "children", index], formNames));
  };
  visit(root, 1, [], null);
}

/** What a newer input's own fields cannot say alone (null when it is sound). */
function newerInputProblem(node: PluginUiNode): { at: (string | number)[]; message: string } | null {
  const unique = (values: readonly string[]) => new Set(values).size === values.length;
  switch (node.type) {
    case "multi-select": {
      const values = node.options.map((option) => option.value);
      if (!unique(values)) return { at: ["options"], message: "Option values must be unique." };
      if (node.min !== undefined && node.max !== undefined && node.min > node.max) return { at: ["min"], message: "min must not exceed max." };
      if (node.min !== undefined && node.min > values.length) return { at: ["min"], message: "min must not exceed the options." };
      const chosen = node.value ?? [];
      if (!unique(chosen)) return { at: ["value"], message: "Each value is chosen once." };
      if (chosen.some((value) => !values.includes(value))) return { at: ["value"], message: "Each value must be one of the options." };
      if (node.max !== undefined && chosen.length > node.max) return { at: ["value"], message: "The value holds more than max." };
      return null;
    }
    case "money-field":
      return node.min !== undefined && node.max !== undefined && node.min > node.max ? { at: ["min"], message: "min must not exceed max." } : null;
    case "resource-picker": {
      if (!node.multiple && node.max !== undefined) return { at: ["max"], message: "max bounds a picker of many: set multiple." };
      if (node.value == null) return null;
      if (Array.isArray(node.value) !== (node.multiple === true)) {
        return { at: ["value"], message: node.multiple ? "A picker of many takes a list of ids." : "A picker of one takes one id." };
      }
      if (Array.isArray(node.value)) {
        if (!unique(node.value)) return { at: ["value"], message: "Each id is chosen once." };
        if (node.value.length > (node.max ?? PLUGIN_UI_BLOCK_LIMITS.pickerIds)) return { at: ["value"], message: "The value holds more ids than max." };
      }
      return null;
    }
    default:
      return null;
  }
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;
}

/** A tree's root held to one surface's rules. */
export function pluginUiTreeSchema(surface: PluginUiSurface): z.ZodType<PluginUiNode> {
  return pluginUiNodeSchema.superRefine((root, context) => {
    if (jsonBytes(root) > PLUGIN_UI_SURFACES[surface].maxBytes) {
      context.addIssue({ code: "custom", message: `A ${surface} tree is at most ${PLUGIN_UI_SURFACES[surface].maxBytes / 1024} KiB.` });
      return;
    }
    checkTree(root, surface, context);
  });
}

/** A UI document held to one surface's rules. */
export function pluginUiDocumentSchema(surface: PluginUiSurface) {
  return z.object({ version: z.literal(PLUGIN_UI_VERSION), root: pluginUiTreeSchema(surface) }).strict();
}

export type PluginUiParseResult =
  | { ok: true; document: PluginUiDocument }
  | { ok: false; reason: "version" | "invalid" | "too_large"; issues: Array<{ path: string; message: string }> };

/**
 * Parses what a route or function answered as a UI document of one surface
 * (admin by default). A newer `version` is reported as such (the host asks
 * for an update instead of drawing a guess); anything else invalid lists its
 * first issues.
 */
export function parsePluginUiDocument(value: unknown, surface: PluginUiSurface = "admin"): PluginUiParseResult {
  let bytes: number;
  try {
    bytes = jsonBytes(value);
  } catch {
    return { ok: false, reason: "invalid", issues: [{ path: "(root)", message: "The answer is not JSON." }] };
  }
  const maxBytes = PLUGIN_UI_SURFACES[surface].maxBytes;
  if (bytes > maxBytes) {
    return { ok: false, reason: "too_large", issues: [{ path: "(root)", message: `The answer is larger than ${maxBytes / 1024} KiB.` }] };
  }
  const version = typeof value === "object" && value !== null ? (value as { version?: unknown }).version : undefined;
  if (typeof version === "number" && version > PLUGIN_UI_VERSION) {
    return { ok: false, reason: "version", issues: [{ path: "version", message: `UI version ${version} is newer than this host.` }] };
  }
  const parsed = pluginUiDocumentSchema(surface).safeParse(value, { error: nameKnownKeys });
  if (parsed.success) return { ok: true, document: parsed.data as PluginUiDocument };
  return {
    ok: false,
    reason: "invalid",
    issues: firstIssues(parsed.error),
  };
}

const firstIssues = (error: z.ZodError) => error.issues.slice(0, 5).map((issue) => ({ path: issue.path.join(".") || "(root)", message: issue.message }));

// ── Action results (admin) ────────────────────────────────────────────────

/**
 * What a button's or form's admin route may answer: a toast, validation
 * messages by input name, a refresh of the surface that sent it, a page to
 * open, or a replacement tree.
 */
export const pluginUiActionResultSchema = z.object({
  toast: z.object({ message: label, tone: z.enum(["success", "info", "critical"]).optional() }).strict().optional(),
  errors: z.record(z.string().max(64), optionalLabel).optional(),
  refresh: z.boolean().optional(),
  navigate: pluginUiTargetSchema.optional(),
  ui: pluginUiDocumentSchema("admin").optional(),
}).strict();
export type PluginUiActionResult = z.infer<typeof pluginUiActionResultSchema>;

/**
 * Checks an action's answer. An empty body is an answer with nothing to say
 * (`{}`); anything else that is not an action result lists its first issues.
 */
export function parsePluginUiActionResult(value: unknown):
  | { ok: true; result: PluginUiActionResult }
  | { ok: false; issues: Array<{ path: string; message: string }> } {
  const parsed = pluginUiActionResultSchema.safeParse(value ?? {}, { error: nameKnownKeys });
  return parsed.success ? { ok: true, result: parsed.data } : { ok: false, issues: firstIssues(parsed.error) };
}

// ── What the dashboard sends ──────────────────────────────────────────────

export interface PluginAdminActionBody {
  /** What the action is attached to: its `target` in the manifest. */
  target: string;
  /** The resources it runs on: one for a detail-page action, up to 250 for a bulk action. */
  ids: string[];
  /** The manifest action id. */
  action: string;
  /** A form's values, by input name. */
  values?: Record<string, PluginUiJson>;
}

/** Most resources one bulk action runs on. */
export const PLUGIN_BULK_ACTION_MAX_IDS = 250;
