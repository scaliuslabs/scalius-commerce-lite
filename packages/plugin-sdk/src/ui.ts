// One builder for an app's `ui` trees (`@scalius/shared/plugins/ui`): the
// dashboard's pages, cards and widgets (admin surface) and the UI slots of
// the buyer's own pages (buyer surface, a storefront extension's answer).
// Plain functions that build the documented shapes (types only from
// `@scalius/shared`, so a packed plugin carries no schema code); the host
// validates what arrives against its surface.
//
//   routes: {
//     admin: {
//       overview: (request, ctx) => ({ body: ui.page([ui.stat("Wishes", 12)]) }),
//       "mark-done": (request) => ({ body: ui.result({ toast: "Done", refresh: true }) }),
//     },
//   },
//   functions: {
//     "checkout.actions.before": () => ({ ui: ui.view([ui.text("120 points"), ui.button("Redeem", ui.cart.applyCode("POINTS"))]) }),
//   }

import type {
  PluginAdminActionBody,
  PluginUiChartSeries,
  PluginUiCondition,
  PluginUiConditionValue,
  PluginUiPickerResource,
  PluginUiRichBlock,
  PluginUiRichPiece,
  PluginUiAction,
  PluginUiActionResult,
  PluginUiButton,
  PluginUiDocument,
  PluginUiImageSource,
  PluginUiNode,
  PluginUiRouteAction,
  PluginUiSpan,
  PluginUiTarget,
  PluginUiTone,
} from "@scalius/shared/plugins";
import type { PluginRouteRequest } from "./context";
import { formatNumber } from "@scalius/shared/locale-format";

type NodeOf<T extends PluginUiNode["type"]> = Extract<PluginUiNode, { type: T }>;
type Options<T extends PluginUiNode["type"], Omitted extends string = never> = Omit<NodeOf<T>, "type" | Omitted>;

const pieces = (content: string | PluginUiRichPiece[]): PluginUiRichPiece[] => (typeof content === "string" ? [{ text: content }] : content);
type InputType = Extract<PluginUiNode, { name: string; label: string }>["type"];
// Newer builders from small factories: every app bundles the `ui` object whole, so it stays small. Their
// calls are marked pure, so an app that never uses `ui` still leaves it (and what it imports) out.
const input = <T extends InputType>(type: T) => (name: string, label: string, options: Options<T, "name" | "label"> = {} as Options<T, "name" | "label">): PluginUiNode =>
  ({ type, name, label, ...options }) as PluginUiNode;
const block = (type: "paragraph" | "heading" | "quote") => (content: string | PluginUiRichPiece[]): PluginUiRichBlock => ({ type, content: pieces(content) });

/** A UI document: what admin routes and storefront extensions answer. */
function document(root: PluginUiNode): PluginUiDocument {
  return { version: 1, root };
}

export const ui = {
  /** A full app page (admin); `children` are its sections, cards and tables. */
  page: (children: PluginUiNode[], options: Options<"page", "children"> = {}) => document({ type: "page", ...options, children }),
  /** A resource card or home widget body (admin), or a UI slot's content (buyer). */
  view: (children: PluginUiNode[]) => document({ type: "stack", children }),
  section: (title: string, children: PluginUiNode[], options: Options<"section", "children" | "title"> = {}): PluginUiNode => ({ type: "section", title, ...options, children }),
  card: (title: string, children: PluginUiNode[], options: Options<"card", "children" | "title"> = {}): PluginUiNode => ({ type: "card", title, ...options, children }),
  /**
   * Children in a column, or a row with `direction: "horizontal"`: a vertical
   * stack in a row takes the room left. `tone` (buyer) draws it on a toned
   * surface: an offer row, a status box (`ui.stack([ui.mark("warning"), ui.stack([…]), ui.button(…)], { direction: "horizontal", tone: "warning" })`).
   */
  stack: (children: PluginUiNode[], options: Options<"stack", "children"> = {}): PluginUiNode => ({ type: "stack", ...options, children }),
  columns: (children: PluginUiNode[]): PluginUiNode => ({ type: "columns", children }),
  heading: (text: string, level: 2 | 3 | 4 = 2): PluginUiNode => ({ type: "heading", text, level }),
  /**
   * Words, or a sentence of pieces whose links are drawn inside it:
   * `ui.text([{ text: "Covers repairs. " }, { text: "Read the terms", to: ui.to.store("/pages/protection") }])`.
   * Plain pieces keep their spaces; a link's words are a link's (1 to 120 characters).
   */
  text: (text: string | readonly PluginUiSpan[], options: Options<"text", "text"> = {}): PluginUiNode =>
    ({ type: "text", text: typeof text === "string" ? text : [...text], ...options }),
  badge: (text: string, tone: PluginUiTone = "neutral"): PluginUiNode => ({ type: "badge", text, tone }),
  banner: (tone: PluginUiTone, text: string, options: Options<"banner", "tone" | "text"> = {}): PluginUiNode => ({ type: "banner", tone, text, ...options }),
  keyValue: (items: NodeOf<"key-value">["items"]): PluginUiNode => ({ type: "key-value", items }),
  stat: (label: string, value: string | number, help?: string): PluginUiNode => ({ type: "stat", label, value, ...(help ? { help } : {}) }),
  /**
   * A progress bar at `value` of `max` with its percentage (admin), e.g. a
   * background job's `progress.done` of `progress.total`. `live: true`
   * makes the dashboard read the surface again every few seconds while it is
   * shown, so the bar moves on its own; leave it off once the job is done.
   */
  progress: (label: string, value: number, max: number, options: Options<"progress", "label" | "value" | "max"> = {}): PluginUiNode =>
    ({ type: "progress", label, value, max, ...options }),
  table: (options: Options<"table">): PluginUiNode => ({ type: "table", ...options }),
  empty: (title: string, options: Options<"empty-state", "title"> = {}): PluginUiNode => ({ type: "empty-state", title, ...options }),
  /** An https URL on one of your `allowedHosts` or the store's media (admin), or `{ media }` / `{ app: "public/…" }` (buyer). */
  image: (src: PluginUiImageSource, alt: string, options: Options<"image", "src" | "alt"> = {}): PluginUiNode => ({ type: "image", src, alt, ...options }),
  link: (text: string, to: PluginUiTarget): PluginUiNode => ({ type: "link", text, to }),
  /** A tone's glyph in a circle beside words that say the same (buyer): "!", a tick, "i", "×" or a dot. */
  mark: (tone: PluginUiTone): PluginUiNode => ({ type: "mark", tone }),
  divider: (): PluginUiNode => ({ type: "divider" }),
  /**
   * A summary line the buyer opens to show `children` (buyer): the browser's
   * own disclosure, so it opens with a click or the keyboard and without
   * scripts. `open: true` draws it open.
   */
  disclosure: (summary: string, children: PluginUiNode[], options: Options<"disclosure", "summary" | "children"> = {}): PluginUiNode =>
    ({ type: "disclosure", summary, ...options, children }),
  /** A button: `ui.route(…)`, `ui.navigate(…)` or a `ui.cart.*` operation. */
  button: (label: string, action: PluginUiAction, options: Omit<PluginUiButton, "type" | "label" | "action"> = {}): PluginUiButton =>
    ({ type: "button", label, action, ...options }),
  /** A form (admin) that sends its values to one of this app's routes. */
  form: (action: PluginUiRouteAction, submitLabel: string, children: PluginUiNode[], options: Options<"form", "action" | "submitLabel" | "children"> = {}): PluginUiNode =>
    ({ type: "form", action, submitLabel, ...options, children }),
  textField: (name: string, label: string, options: Options<"text-field", "name" | "label"> = {}): PluginUiNode => ({ type: "text-field", name, label, ...options }),
  textarea: (name: string, label: string, options: Options<"textarea", "name" | "label"> = {}): PluginUiNode => ({ type: "textarea", name, label, ...options }),
  numberField: (name: string, label: string, options: Options<"number-field", "name" | "label"> = {}): PluginUiNode => ({ type: "number-field", name, label, ...options }),
  select: (name: string, label: string, options: NodeOf<"select">["options"], rest: Options<"select", "name" | "label" | "options"> = {}): PluginUiNode =>
    ({ type: "select", name, label, options, ...rest }),
  checkbox: (name: string, label: string, options: Options<"checkbox", "name" | "label"> = {}): PluginUiNode => ({ type: "checkbox", name, label, ...options }),
  dateField: (name: string, label: string, options: Options<"date-field", "name" | "label"> = {}): PluginUiNode => ({ type: "date-field", name, label, ...options }),
  /**
   * A file staff choose (admin), e.g. a CSV to import: the form sends its
   * upload id under `name`; hand it to a job and read it with `ctx.files.read`.
   */
  fileField: (name: string, label: string, options: Options<"file-field", "name" | "label"> = {}): PluginUiNode => ({ type: "file-field", name, label, ...options }),
  /** Several of `options` (admin); sends the chosen values in the options' order. */
  multiSelect: (name: string, label: string, options: NodeOf<"multi-select">["options"], rest: Options<"multi-select", "name" | "label" | "options"> = {}): PluginUiNode =>
    ({ type: "multi-select", name, label, options, ...rest }),
  /** Money (admin): `value`, `min` (default 0), `max` in minor units of `currency` (default the store's); sends `{ amountMinor, currency }`. */
  moneyField: /* @__PURE__ */ input("money-field"),
  /** A colour (admin); sends `#rrggbb`. */
  colorField: /* @__PURE__ */ input("color-field"),
  /**
   * An https address your app sends to (admin; `merchantHosts: true` in the
   * manifest). On save the store asks the owner whether your app may send to
   * its host, then sends you the form: `ctx.http.fetch` reaches it from then on.
   */
  hostField: /* @__PURE__ */ input("host-field"),
  /** Records found through the dashboard's search (admin); sends the id, or with `multiple` up to `max` (50) ids. */
  resourcePicker: (name: string, label: string, resource: PluginUiPickerResource, options: Options<"resource-picker", "name" | "label" | "resource"> = {}): PluginUiNode =>
    ({ type: "resource-picker", name, label, resource, ...options }),
  /** `visibleWhen: ui.when("mode").equals("fixed")`: shown while an earlier input holds it; hidden, not sent. */
  when: (field: string): {
    equals: (value: PluginUiConditionValue) => PluginUiCondition;
    notEquals: (value: PluginUiConditionValue) => PluginUiCondition;
    in: (values: PluginUiConditionValue[]) => PluginUiCondition;
    truthy: (truthy?: boolean) => PluginUiCondition;
  } => ({
    equals: (equals) => ({ field, equals }),
    notEquals: (notEquals) => ({ field, notEquals }),
    in: (values) => ({ field, in: values }),
    truthy: (truthy = true) => ({ field, truthy }),
  }),
  /** A chart (admin): one value per label in each series; `format: "money"` takes minor units of `currency`. */
  chart: (kind: NodeOf<"chart">["kind"], title: string, labels: string[], series: PluginUiChartSeries[], options: Options<"chart", "kind" | "title" | "labels" | "series"> = {}): PluginUiNode =>
    ({ type: "chart", kind, title, labels, series, ...options }),
  /** Formatted words (admin), never markup: blocks from `ui.rich.*`. */
  richText: (blocks: PluginUiRichBlock[]): PluginUiNode => ({ type: "rich-text", blocks }),
  /** Blocks of pieces `{ text, bold?, italic?, code?, to? }`, or a string. */
  rich: {
    paragraph: /* @__PURE__ */ block("paragraph"),
    heading: /* @__PURE__ */ block("heading"),
    quote: /* @__PURE__ */ block("quote"),
    list: (items: Array<string | PluginUiRichPiece[]>, options: { ordered?: boolean } = {}): PluginUiRichBlock =>
      ({ type: "list", ...options, items: items.map(pieces) }),
  },
  /**
   * One of the app's checkout attributes, or at an order or account slot one of the extension's own `fields`
   * (the block's `ui.route` button sends those), drawn by the store (buyer). `choices`
   * (a `text` attribute only, at most 50) offers what the extension computed
   * now, such as the open delivery slots from a list read; the app's
   * `cart.validate` still checks the answer.
   */
  field: (attribute: string, options: { choices?: Array<{ value: string; label: string }> } = {}): PluginUiNode => ({
    type: "field",
    attribute,
    ...(options.choices ? { choices: options.choices } : {}),
  }),
  /** A request to one of this app's routes: an admin route (admin), a public route through the store's proxy (buyer). */
  route: (route: string, options: Omit<PluginUiRouteAction, "kind" | "route"> = {}): PluginUiRouteAction => ({ kind: "route", route, ...options }),
  /** Opens a page (`ui.to.*`). */
  navigate: (to: PluginUiTarget): PluginUiAction => ({ kind: "navigate", to }),
  /** Cart operations (buyer, on the cart and checkout pages). */
  cart: {
    addLine: (variantId: string, quantity = 1): PluginUiAction => ({ kind: "cart", op: "add_line", variantId, quantity }),
    applyCode: (code: string): PluginUiAction => ({ kind: "cart", op: "apply_code", code }),
    /** Sets one of the app's checkout attributes. */
    setAttribute: (key: string, value: string): PluginUiAction => ({ kind: "cart", op: "set_attribute", key, value }),
    /**
     * Sets one of the app's own line inputs (`checkout.lineInputs` key) to
     * `value` on the named cart lines (`line.lineKey` of `input.lines` in a
     * `cart.line.after` extension), or on every line it applies to. The store
     * checks it as its own cart controls do: a choice that needs confirmation
     * asks in the store's dialog, and the line is priced again.
     */
    setLineInput: (key: string, value: string, lineKeys?: string[]): PluginUiAction =>
      ({ kind: "cart", op: "set_line_input", key, value, ...(lineKeys ? { lineKeys } : {}) }),
    /** Clears one of the app's own line inputs from the named lines, or from every line that has an answer. */
    clearLineInput: (key: string, lineKeys?: string[]): PluginUiAction =>
      ({ kind: "cart", op: "set_line_input", key, value: null, ...(lineKeys ? { lineKeys } : {}) }),
  },
  /** Where links go: a Scalius resource page, one of this app's pages, an https site or one of its files, which is saved (admin); a path on the store or one of this app's own pages (buyer). */
  to: {
    resource: (resource: Extract<PluginUiTarget, { kind: "resource" }>["resource"], id: string): PluginUiTarget => ({ kind: "resource", resource, id }),
    /** Admin: a page of the app, by its id in the manifest. Buyer: the page a public route answers, by the route's name; on an order's page a route that `needs` the order is opened for that one. */
    page: (page: string, query?: Record<string, string>): PluginUiTarget => ({ kind: "app-page", page, ...(query ? { query } : {}) }),
    external: (href: string): PluginUiTarget => ({ kind: "external", href }),
    store: (path: string): PluginUiTarget => ({ kind: "store", path }),
    /** Saves one of the app's files (`ctx.files`, by its id) on the staff member's device. */
    file: (id: string): PluginUiTarget => ({ kind: "file", file: id }),
  },
  /** What a button's or form's admin route answers. */
  result: (result: Omit<PluginUiActionResult, "toast"> & { toast?: string | PluginUiActionResult["toast"] }): PluginUiActionResult => {
    const { toast, ...rest } = result;
    return { ...rest, ...(toast === undefined ? {} : { toast: typeof toast === "string" ? { message: toast, tone: "success" } : toast }) };
  },
};

/** What a dashboard request is about: the card's or action's target, the selected ids, a table cursor, form values. */
export interface PluginAdminContext {
  /** The `target` its card or action names in the manifest (`order`, `product`, …); null for pages and widgets. */
  target: string | null;
  /** The resource a card is shown for, or the one resource of a detail-page action. */
  id: string | null;
  /** Every resource an action runs on (one for a detail page, many for a bulk action). */
  ids: string[];
  /** The manifest action id of an action request. */
  action: string | null;
  /** A table's pagination cursor. */
  cursor: string | null;
  /** A form's values by input name. */
  values: Record<string, unknown>;
  /**
   * The staff member's dashboard language (the dashboard sends it as
   * `Accept-Language`): write the screen's headings, labels and messages in
   * it. The manifest's own titles take `translations`.
   */
  locale: PluginAdminLocale;
}

/** Dashboard languages. */
export type PluginAdminLocale = "en" | "bn";

/** The dashboard's language from a request's `Accept-Language` (English unless Bangla leads). */
export function adminLocale(request: Pick<PluginRouteRequest, "headers">): PluginAdminLocale {
  return /^\s*bn\b/i.test(request.headers["accept-language"] ?? "") ? "bn" : "en";
}

/**
 * A number in the dashboard language's digits and grouping (`adminLocale`):
 * "1,250" in English, "১,২৫০" in Bangla. Admin copy formats numbers with it,
 * never with `Intl` directly, so every app writes numbers as the dashboard does.
 */
export function adminNumber(value: number, locale: PluginAdminLocale): string {
  return formatNumber(value, locale === "bn" ? "bn-BD" : "en-US");
}

/** Reads the dashboard's request: GET carries `target`, `id` and `cursor` in the query; actions send `{ target, ids, action, values }`. */
export function adminContext(request: PluginRouteRequest): PluginAdminContext {
  const body = (typeof request.body === "object" && request.body !== null ? request.body : {}) as Partial<PluginAdminActionBody> & Record<string, unknown>;
  const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string").slice(0, 250) : [];
  const target = typeof body.target === "string" ? body.target : request.query.target ?? null;
  const id = request.query.id ?? (ids.length === 1 ? ids[0]! : null);
  return {
    target,
    id,
    ids: ids.length > 0 ? ids : id ? [id] : [],
    action: typeof body.action === "string" ? body.action : null,
    cursor: request.query.cursor ?? null,
    values: typeof body.values === "object" && body.values !== null && !Array.isArray(body.values) ? body.values as Record<string, unknown> : {},
    locale: adminLocale(request),
  };
}

/** Whether a proxied request is a browser navigation that wants a page (answer `{ page }` or `{ redirect }`). */
export function wantsPage(request: PluginRouteRequest): boolean {
  return (request.headers.accept ?? "").includes("text/html");
}
