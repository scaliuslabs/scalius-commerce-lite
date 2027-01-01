// src/components/CartFlyout.tsx
import * as Dialog from "@radix-ui/react-dialog";
import {
  cartStore,
  hydrateCartFromStorage,
  updateCartItemByKey,
  quantityBeforeAdd,
  removeCartItemByKey,
  addToCart,
  cartLineKeyFor,
  cartLinePropertyInputs,
  adoptCheckedLines,
  repriceCartForMarket,
  cartLineCheckPrice,
  type CartStore,
} from "@/store/cart";
import { writeCartLineEdit } from "@/lib/cart/line-edit";
import { purchaseOptionsField } from "@/lib/cart/purchase-option";
import { useStore } from "@nanostores/react";
import { atom } from "nanostores";
import { Check, X } from "@/components/icons/lucide-svg";
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { cartCurrencyCode, formatMoney, getDecimalPlaces } from "@/lib/cart/money";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { addOnRowsOver, readAddOnRows, type AddOnTotalRow } from "@scalius/shared/add-on-totals";
import type { AddOnRowsShown } from "@/lib/add-on-row";
import { formatCount, pageLanguage } from "@/lib/store-time-zone";
import { cartDrawerCopy, type CartDrawerCopy } from "@/lib/cart-drawer-copy";
import { cartLineCopy, isLongAnswer } from "@/lib/cart-line-copy";
import { buyerApiErrorTextNow, loadBuyerApiErrors } from "@/lib/buyer-api-error-text-later";
import { lineEntryWords } from "@scalius/shared/line-entry-words";
import { PRODUCT_IMAGE_FALLBACK, productImageSources, resolveProductImageUrl } from "@/lib/product-media";
import type { ImageSlot } from "@/lib/responsive-image";
import type { readCartCheckDiscount } from "@/lib/cart/browser-api";
import { discountLineKey, type CheckoutDiscountFacts } from "@/lib/checkout/quote-facts";
import type { CartValidationIssue, CartValidationResult } from "@/lib/api/orders";
import type { CartRuleErrorGroups } from "@/lib/cart/rule-errors";
import { cartItemVariantLabel } from "@/lib/cart/item-options";
import { formatDiscountLineLabel } from "@scalius/shared/checkout-language-format";
import { currentPresence, pagePath } from "@/lib/presence-url";
import { isSecondPress, openedNow, type Opening } from "@/lib/double-press";
import { readBuyerAttributes } from "@/lib/buyer-ui/state";
import { browserBuyerUiLocaleHeaders } from "@/lib/buyer-ui/browser-locale";
import { renderBuyerUiWhenNeeded } from "@/lib/buyer-ui/lazy";
import { CART_FORM_HASH } from "@/lib/cart/form-address";
import { readCartDrawerPlan, type CartDrawerNode } from "@/lib/cart/drawer-plan";
import { orderClass, reordered, titleFirst, type OrderedLineNode } from "@/lib/cart/line-reading-order";
import { cartLineInputFacts, NO_LINE_INPUTS, type CartLineInputFacts } from "@/lib/cart/line-inputs";
import { undoCartChange } from "@/lib/cart/undo";
import { REMOVED_STANDS_MS, closeRemovedLine, linePlace, withRemovedLines, type RemovedLine } from "@/lib/cart/removed-lines";
import { STEPPER_LOOK, STEPPER_MARKS, binAnswers, binAppeared, stepperView } from "@/lib/cart/stepper";
import { cartEstimate, cartHasMixedFulfilment, cartLineDiscountsOf, cartLineEntries, cartLineIssues, cartLineView, type CartLineDiscount } from "@/lib/cart/line-view";
import { mediaGroundOf } from "@scalius/shared/media-variants";

/** The drawer's suggestions: a chunk of their own, loaded with the open drawer (never with the first add to cart). Nobody waits for them: when it does not come, nothing is drawn and the drawer stays. */
const DrawerRecommendations = React.lazy(() => import("./cart/DrawerRecommendations").catch(() => ({ default: () => null })));

const cartOpenState = atom<boolean>(false);

/*
 * The drawer's class lists are written out whole: it ships no runtime class
 * merger (tailwind-merge alone was 8.8 KiB gzip of the first add to cart), so
 * each list is what that merge would keep (CartFlyout.classes.test.tsx). The
 * merge does not see every overlap (`inset-y-0` and `top-auto` both set `top`),
 * so a list never repeats a property the stylesheet's order would then decide.
 */
const DRAWER_OVERLAY =
  "fixed inset-0 z-[var(--scalius-z-overlay,70)] bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0";
/**
 * A phone: a sheet from below, as high as what is in it and at most 90% of the screen (the page shows above it, and a tap
 * there closes it). From `sm`: a side sheet, its width the theme's.
 */
const DRAWER_SHEET =
  "z-[var(--scalius-z-overlay,70)] w-full flex flex-col p-0 bg-background shadow-float gap-0 transition-transform duration-slow border-s border-none focus:outline-none *:animate-[press-dropped_600ms]"
  + " data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-slow"
  + " fixed inset-x-0 bottom-0 max-h-[90dvh] top-auto rounded-t-sheet border-t-0"
  + " sm:fixed sm:inset-y-0 sm:inset-e-0 sm:inset-s-auto sm:h-full sm:max-h-none sm:w-full sm:rounded-none sm:border-s";
/** The line's photo, as on the cart page. */
const CART_LINE_IMAGE: ImageSlot = { width: 128, sizes: "64px", maxWidth: 256 };

function productImageProps(
  url: string | null | undefined,
  slot: ImageSlot,
): { src: string; srcSet?: string; sizes?: string } {
  const { src, srcset, sizes } = productImageSources(url, slot);
  return { src, srcSet: srcset, sizes };
}


export type AddToCartEventDetail = Parameters<typeof addToCart>[0] & {
  redirectToCart?: boolean;
};

/**
 * Detail of the document `open-cart` event. `addedLineKey` is the cart line
 * an add just created or grew: the drawer then confirms it ("Added to your
 * cart") and lists it first. A plain `open-cart` (the header cart icon) shows
 * the cart as it is.
 */
export type OpenCartEventDetail = { addedLineKey?: string; addedCount?: number };

interface Props {
  onReady?: () => void;
}

/** No buyer UI blocks (one array, so an unchanged answer redraws nothing). */
const NO_BLOCKS: unknown[] = [];
const NO_RULES: CartRuleErrorGroups = { lines: {}, cart: [] };

/**
 * A line's stock words ("Only 2 left", "Sold out"), from the check's facts: loaded with the first line that has any,
 * never with the drawer's first frame (every line has none until the check answers).
 */
type StockWords = (typeof import("@/lib/cart-line-stock-copy"))["cartLineStockText"];
let stockWords: StockWords | null = null;
let stockWordsLoading: Promise<StockWords> | null = null;
const loadStockWords = () => (stockWordsLoading ??= import("@/lib/cart-line-stock-copy").then((module) => (stockWords = module.cartLineStockText)));
const NO_LINE_DISCOUNTS = new Map<string, CartLineDiscount>();

/** The lines and codes the cart check prices the discounts for: when they change, the shown discounts are for another cart. */
function cartPricingKey(cart: Pick<CartStore, "items" | "discountCodes">): string {
  return JSON.stringify([cart.items, cart.discountCodes]);
}

export function setCartOpen(value: boolean) {
  if (typeof window !== "undefined") {
    try {
      cartOpenState.set(value);
    } catch (err: unknown) {
      console.error("Error setting cart open state:", err);
    }
  }
}

/** Draws again once the refusal catalogue (buyer-api-error-text-later.ts) has loaded, when a line needs it. */
function useRefusalWords(needed: boolean): void {
  const [, setLoaded] = useState(false);
  useEffect(() => {
    if (needed) void loadBuyerApiErrors().then((loaded) => setLoaded(Boolean(loaded)), () => undefined);
  }, [needed]);
}

/**
 * Live facts for the open drawer: automatic savings and offers from the
 * server, per-line stock problems, so a buyer hears about them before
 * reaching checkout, and the store apps' blocks for the drawer's footer
 * (the same check answers them: no request of their own).
 */
function useDrawerCartFacts(cart: CartStore, isOpen: boolean) {
  const [discounts, setDiscounts] = useState<CheckoutDiscountFacts & { totalDiscount: number } | null>(null);
  /** Each line's share of those discounts, by cart key, for the quantity it was priced at (a free gift reads free). */
  const [lineDiscounts, setLineDiscounts] = useState<Map<string, CartLineDiscount>>(NO_LINE_DISCOUNTS);
  /** Every issue of each line, grouped as the cart page groups them (`cartLineIssues`): the estimate counts lines through them. */
  const [issueLists, setIssueLists] = useState<Record<string, CartValidationIssue[]>>({});
  /** The lines and codes the shown discounts were priced for: another set means they are being priced again. */
  const [pricedFor, setPricedFor] = useState("");
  /** Units the store can sell of each line, as the check said (the cart page's limits): "+" stops there. */
  const [limits, setLimits] = useState<Record<string, number | null>>({});
  /** Store app rules that block checkout, in the app's own words. */
  const [ruleErrors, setRuleErrors] = useState<CartRuleErrorGroups>(NO_RULES);
  /** The apps' add-on rows as the check folded them (the server's rows; the drawer never folds its own). */
  const [addOnRows, setAddOnRows] = useState<AddOnTotalRow[]>([]);
  /** The rows the drawer's checks showed last, across its openings (lib/add-on-row.ts). */
  const addOnRowsShown = useRef<AddOnRowsShown>({}).current;
  /** The apps' buyer UI blocks, as the check answered them (parsed where they are drawn). */
  const [buyerUi, setBuyerUi] = useState<unknown[]>(NO_BLOCKS);
  /** The apps' line inputs each line takes (the check's), drawn by line-input-controls.ts. */
  const [lineInputs, setLineInputs] = useState<CartLineInputFacts>(NO_LINE_INPUTS);
  /** Bumped when a block changed what the check reads (an answer it set). */
  const [revision, setRevision] = useState(0);
  const recheck = useCallback(() => setRevision((value) => value + 1), []);
  // What a check reads: the lines and their quantities. A line taking its words and price from
  // the check (`adoptCheckedLines`) changes neither, so it never asks for a second check.
  const checkKey = useMemo(() => JSON.stringify(Object.entries(cart.items).map(([key, item]) => [key, item.quantity])), [cart.items]);
  useEffect(() => {
    const items = Object.entries(cart.items);
    if (!isOpen || items.length === 0) return;
    let current = true;
    // The cart's discounts come with the check (its codes sent): the lines it can sell, at the store's prices.
    const priceDiscounts = (answer: Awaited<ReturnType<typeof readCartCheckDiscount>>) => {
      if (!current) return;
      setDiscounts(answer.ok ? answer : null);
      setLineDiscounts(answer.ok ? cartLineDiscountsOf(items, answer.lineDiscountsMinor) : NO_LINE_DISCOUNTS);
      setPricedFor(cartPricingKey(cartStore.get()));
    };
    const timer = window.setTimeout(() => {
      const attributes = readBuyerAttributes();
      void fetch("/api/checkout/validate-cart", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...browserBuyerUiLocaleHeaders() },
        body: JSON.stringify({
          items: items.map(([cartKey, item]) => ({
            cartKey,
            productId: item.id,
            variantId: item.variantId,
            quantity: item.quantity,
            ...cartLineCheckPrice(item),
            productName: item.name,
            variantLabel: cartItemVariantLabel(item.options),
            ...(item.properties?.length ? { properties: cartLinePropertyInputs(item) } : {}),
            ...purchaseOptionsField(item),
          })),
          // Answers to the apps' checkout questions: their rules and blocks read them.
          ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
          // The page's market prices the cart (MARKETS-DESIGN D5).
          ...(currentPresence() ? { presence: currentPresence() } : {}),
          // The applied codes: the check answers the cart's discounts too (no request of their own).
          discountCodes: cart.discountCodes,
        }),
      })
        .then(async (response) => ({ response, json: await response.json() as { data?: CartValidationResult; details?: { itemIssues?: CartValidationIssue[] } } }))
        .then(async ({ response, json }) => {
          const addOnRows = readAddOnRows((json?.data as { addOns?: unknown } | undefined)?.addOns);
          // The row markup loads with the first add-on row, so the rows draw with the amounts they add up to;
          // with none, the next row to show is one the buyer adds (it opens by itself).
          if (addOnRows.length > 0) await addOnRowMarkup();
          else addOnRowsShown.keys = new Set();
          if (!current) return;
          // The page's market prices the cart: one last priced in another currency moves to this check's.
          const { issues: found, revalidate } = repriceCartForMarket(json?.data, json?.data?.issues ?? json?.details?.itemIssues ?? []);
          if (revalidate) return recheck();
          // An edited line takes the store's price from this check.
          if (json?.data?.items) adoptCheckedLines(json.data.items);
          setLineInputs(json?.data ? cartLineInputFacts(json.data, found) : NO_LINE_INPUTS);
          setLimits(Object.fromEntries((json?.data?.items ?? []).flatMap((line) => {
            const key = line.cartKey ?? items[line.index]?.[0];
            return key ? [[key, typeof line.availableQuantity === "number" ? Math.max(0, Math.floor(line.availableQuantity)) : null]] : [];
          })));
          // An app's rule is rare: its reader loads with the first check that names one, not with the drawer.
          const rules = json?.data?.ruleErrors;
          if (Array.isArray(rules) && rules.length > 0) {
            const { groupCartRuleErrors, parseCartRuleErrors } = await import("@/lib/cart/rule-errors");
            setRuleErrors(groupCartRuleErrors(parseCartRuleErrors(rules), cart.items));
          } else setRuleErrors(NO_RULES);
          setAddOnRows(addOnRows);
          // A refused check keeps no blocks: they belong to a cart the store read.
          const blocks = json?.data?.buyerUi;
          setBuyerUi(Array.isArray(blocks) && blocks.length > 0 ? blocks : NO_BLOCKS);
          setIssueLists(cartLineIssues(found, cart.items));
          // The check's discount reader loads with its first answer, not with the drawer's first frame.
          const { readCartCheckDiscount: readDiscount } = await import("@/lib/cart/browser-api");
          priceDiscounts(await readDiscount(response, json, items.length));
        })
        // A check that failed prices no discount.
        .catch(() => priceDiscounts({ ok: false, message: null }));
    }, 300);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [checkKey, cart.discountCodes, isOpen, revision]);
  const hasItems = Object.keys(cart.items).length > 0;
  // The lines the cart still holds, regrouped against them: an "only N left" the line already follows
  // (capped after the add) is not shown again. A line's first issue is the one it shows.
  const currentIssueLists = useMemo(() => cartLineIssues(Object.values(issueLists).flat(), cart.items), [issueLists, cart.items]);
  const current = useMemo(() => Object.fromEntries(Object.entries(currentIssueLists).map(([key, list]) => [key, list[0]!])), [currentIssueLists]);
  // Discounts priced for other lines than these are being priced again: shown as pending, never as final.
  const discountsPending = hasItems && pricedFor !== cartPricingKey(cart) && (discounts?.totalDiscount ?? 0) > 0;
  return { discounts: hasItems ? discounts : null, discountsPending, lineDiscounts, issues: current, issueLists: currentIssueLists, limits, ruleErrors, buyerUi: hasItems ? buyerUi : NO_BLOCKS, lineInputs: hasItems ? lineInputs : NO_LINE_INPUTS, addOnRows: hasItems ? addOnRows : [], addOnRowsShown, recheck };
}

/** The add-on rows' markup (lib/add-on-row.ts), loaded with the check that first names one. */
const addOnRowMarkup = () => import("@/lib/add-on-row");

/**
 * Draws the apps' line inputs into the drawer's line mounts and its bulk bar
 * after each render; the controls' module loads only once the check names
 * an input some line takes.
 */
function useDrawerLineInputs(root: React.RefObject<HTMLElement | null>, facts: CartLineInputFacts, cart: CartStore): void {
  useEffect(() => {
    const element = root.current;
    if (!element || facts.inputs.size === 0) return;
    let current = true;
    void import("@/lib/cart/line-input-controls").then(({ mountCartLineInputs }) => {
      if (current) mountCartLineInputs(element, facts);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [root, facts, cart.items]);
}

/**
 * The drawer's own buyer UI mount (`cart_drawer.footer`): hidden until a
 * block lands, so a drawer without one never shifts. The drawer is its own
 * scope, so the page's renders (the cart page's) never clear its mounts, nor
 * it theirs; one render draws the footer and the blocks under each line
 * (`cart.line.after`), again whenever the lines change. The renderer loads
 * only once there is something to draw.
 */
function DrawerBuyerUi({ blocks, onChange, lines, lineInputs }: { blocks: unknown[]; onChange: () => void; lines: unknown; lineInputs: CartLineInputFacts }) {
  const mount = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = mount.current?.closest<HTMLElement>("[data-buyer-ui-scope]") ?? mount.current;
    if (element) void renderBuyerUiWhenNeeded(blocks, { root: element, onChange, lineInputs: () => lineInputs });
  }, [blocks, onChange, lines, lineInputs]);
  return <div ref={mount} data-buyer-ui-target="cart_drawer.footer" className="space-y-pair text-sm" hidden />;
}

/**
 * True shortly after `active` turns on (or `key` changes while on). A live
 * region only speaks text that arrives after it is in the page, and the
 * drawer mounts its content together with the region.
 */
function useDelayedFlag(active: boolean, key: string | null): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    setOn(false);
    if (!active) return;
    const timer = window.setTimeout(() => setOn(true), 150);
    return () => window.clearTimeout(timer);
  }, [active, key]);
  return on;
}

/**
 * A line photo. It loads at once (the drawer shows it straight away; lazy
 * loading inside a sliding sheet can leave it empty) and falls back to the
 * stored full image, then the placeholder, when a rendition fails to load.
 */
function CartLineImage({ url, alt }: { url: string | undefined; alt: string }) {
  const [stage, setStage] = useState<"rendition" | "original" | "placeholder">("rendition");
  useEffect(() => setStage("rendition"), [url]);
  const sources =
    stage === "rendition"
      ? productImageProps(url, CART_LINE_IMAGE)
      : { src: stage === "original" ? resolveProductImageUrl(url) : PRODUCT_IMAGE_FALLBACK };
  return (
    <img
      {...sources}
      alt={alt}
      width={64}
      height={64}
      decoding="async"
      onError={() => {
        setStage((current) =>
          current === "rendition" && resolveProductImageUrl(url) !== sources.src ? "original" : "placeholder");
      }}
      className="photo"
    />
  );
}

/** The stepper's own marks (lib/cart/stepper.ts), as the cart page draws them. */
function StepperMark({ mark }: { mark: keyof typeof STEPPER_MARKS }) {
  return (
    <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {STEPPER_MARKS[mark].map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

/** The drawer's plain layouts (a theme shapes them further through their `data-hook`). */
const DRAWER_LAYOUTS: Record<string, string> = {
  stack: "flex min-w-0 flex-col gap-pair",
  columns: "grid min-w-0 gap-pair sm:grid-flow-col sm:auto-cols-fr",
  grid: "grid min-w-0 gap-pair",
  group: "min-w-0",
};

function drawerHas(nodes: readonly CartDrawerNode[], part: string): boolean {
  return nodes.some((node) => (node.type === "part" && node.part === part) || (node.type === "layout" && drawerHas(node.children, part)));
}

/**
 * A theme's arrangement of the drawer or of its line: its parts where it put
 * them and the host's layouts. `target` draws an extension target (a line's is its `target` part);
 * `scroll` the drawer's scrolling region.
 */
function drawerNodes(
  nodes: readonly OrderedLineNode[],
  parts: Record<string, React.ReactNode>,
  hosts: { target?: (name: string) => React.ReactNode; scroll?: (children: React.ReactNode, key: number) => React.ReactNode } = {},
): React.ReactNode {
  return nodes.map((node, index) => {
    // A part or target moved ahead of the title's box mates keeps its place on screen (line-reading-order.ts).
    const placed = (content: React.ReactNode) => node.order === undefined ? <React.Fragment key={index}>{content}</React.Fragment> : <div key={index} className={`min-w-0 ${orderClass(node)}`}>{content}</div>;
    if (node.type === "part") return placed(parts[node.part!]);
    if (node.type === "target") return placed(hosts.target ? hosts.target(node.target!) : parts.target);
    // The plan names host parts, targets and layouts only: anything else draws nothing.
    if (node.type !== "layout" || !Array.isArray(node.children)) return null;
    const children = drawerNodes(node.children, parts, hosts);
    if (node.layout === "scroll" && hosts.scroll) return hosts.scroll(children, index);
    const column = node.layout === "group" && reordered(node.children) ? "flex flex-col" : "";
    return <div key={index} data-layout={node.layout} data-hook={node.hook} className={`${column}${DRAWER_LAYOUTS[node.layout!] ?? "min-w-0"} ${orderClass(node)}`.trim()}>{children}</div>;
  });
}

/** An offer's saving in the page's digits: "20% off", "২০% ছাড়", or "free". */
function offerSaving(percentOff: number, copy: CartDrawerCopy): string {
  if (percentOff >= 100) return copy.offerFree;
  return copy.offerPercent(formatCount(percentOff / 100, { style: "percent", maximumFractionDigits: 0 }));
}

export default function CartFlyout({ onReady }: Props) {
  // The page's language: Bangla words and digits on a Bangla page.
  const copy = cartDrawerCopy();
  const lineCopy = cartLineCopy();
  // The platform's words on a line ("Yes", "Add-on") in the page's language, from the checkout catalogue.
  const lineWords = lineEntryWords(pageLanguage());
  // A line's buyer inputs describe its controls: two engravings of one SKU are two lines.
  const inputsIdBase = useId();
  const inputsId = (index: number, item: { properties?: unknown[] }) =>
    item.properties && item.properties.length > 0 ? `${inputsIdBase}-inputs-${index}` : undefined;
  const cart = useStore(cartStore);
  const isOpen = useStore(cartOpenState);
  // Draws again once a line's stock words have loaded (`loadStockWords`).
  const [, setStockWordsReady] = useState(stockWords !== null);
  const { discounts, discountsPending, lineDiscounts, issues, issueLists, limits, ruleErrors, buyerUi, lineInputs, addOnRows, addOnRowsShown, recheck } = useDrawerCartFacts(cart, isOpen);
  // Any other issue in the catalogue's words (never the API's English), which load with the first one.
  useRefusalWords(Object.keys(issues).length > 0);
  // Some lines ship and some don't: the ones that don't say so, as on the cart page.
  const mixedFulfilment = cartHasMixedFulfilment(cart.items);
  const linesRef = useRef<HTMLDivElement>(null);
  useDrawerLineInputs(linesRef, lineInputs, cart);
  // The theme's drawer (lib/cart/drawer-plan.ts): its frame, its arrangement and its words. It
  // suggests products only where its arrangement keeps them (none are fetched otherwise).
  const plan = readCartDrawerPlan();
  const look = { width: plan.frame === "wide" ? "wide" : "standard", recommendations: !plan.layout || drawerHas(plan.layout, "recommendations") };
  const label = (key: string, fallback: string) => plan.labels[key] ?? fallback;

  // A line that can't be bought as is blocks Checkout here, like on the cart page,
  // and so does a store app's rule (on its line, or about the whole cart).
  const lineIssues = Object.entries(issues).filter(([key]) => cart.items[key]);
  // Each line's rules while the line is still in the cart (the next check groups them again).
  const rules = { cart: ruleErrors.cart, lines: Object.fromEntries(Object.entries(ruleErrors.lines).filter(([key]) => cart.items[key])) };
  const cartRuleMessages = rules.cart.map(({ message }) => message).filter(Boolean);
  const checkoutBlocked =
    lineIssues.length > 0 || Object.keys(rules.lines).length > 0 || rules.cart.length > 0;
  const blockedText = cartRuleMessages.length > 0 && lineIssues.length === 0 && Object.keys(rules.lines).length === 0
    ? cartRuleMessages.join(" ")
    : copy.fixToCheckout;
  // The cart page's amounts (`cartEstimate`): the subtotal of what can be bought now,
  // the discounts listed above, and the total net of them.
  const discountTotal = discounts?.totalDiscount ?? 0;
  const estimate = cartEstimate(cart.items, issueLists, discountTotal);
  const moneyPlaces = getDecimalPlaces(cartCurrencyCode());
  // The check's add-on rows over the estimate's subtotal: Subtotal is what they leave of it.
  const addOns = addOnRowsOver(toMinor(estimate.subtotal, moneyPlaces), addOnRows);
  /** The lines taken out whose places still stand in the list (removed-lines.ts), each with its way back. */
  const [removed, setRemoved] = useState<RemovedLine[]>([]);
  const removeLine = (key: string, name: string) => {
    const place = linePlace(linesRef.current, key);
    const before = cartStore.get();
    removeCartItemByKey(key);
    const after = cartStore.get();
    setRemoved((others) => [...others.filter((other) => other.key !== key), { key, ...place, name, before, after }]);
    window.setTimeout(() => setRemoved((others) => others.some((other) => other.key === key && other.after === after) ? closeRemovedLine(others, key) : others), REMOVED_STANDS_MS);
  };
  const undoRemoval = (place: RemovedLine) => {
    setRemoved((others) => others.filter((other) => other !== place));
    undoCartChange(place.before, place.after);
  };
  const cartTriggerRef = useRef<HTMLElement | null>(null);
  const openedAt = useRef<Opening>({ at: 0, place: null });
  useEffect(() => { if (isOpen) openedAt.current = openedNow(); }, [isOpen]);
  /** The line an add just touched; null for a plain open. */
  const [addedKey, setAddedKey] = useState<string | null>(null);
  /** How many lines one action added (Buy again adds several); 1 for a single add. */
  const [addedCount, setAddedCount] = useState(1);
  const addedItem = addedKey ? cart.items[addedKey] : undefined;
  const announced = useDelayedFlag(isOpen && Boolean(addedItem), addedKey);
  /**
   * What the add came to once the server counted the stock: the line capped
   * to the units left (Shopify: "All 40 … are in your cart"), or nothing
   * left to add. Null while the add went through as asked.
   */
  const [addedOutcome, setAddedOutcome] = useState<{ key: string; left: number; put: number } | null>(null);
  useEffect(() => {
    if (!addedKey) {
      setAddedOutcome(null);
      return;
    }
    const issue = issues[addedKey];
    const line = cart.items[addedKey];
    if (!line || issue?.code !== "quantity_unavailable" || typeof issue.availableQuantity !== "number") return;
    const left = Math.max(0, Math.floor(issue.availableQuantity));
    // The buyer asked for more than is left: the line takes what is left,
    // instead of an "added" note beside an error on the same line.
    if (left >= 1 && line.quantity > left) updateCartItemByKey(addedKey, { quantity: left });
    setAddedOutcome({ key: addedKey, left, put: Math.max(0, left - quantityBeforeAdd(addedKey)) });
  }, [addedKey, issues, cart.items]);
  // "Added 3 (all that's left)" is about the number in the line: once the buyer lowers it, it no longer holds.
  const outcome = addedOutcome && addedOutcome.key === addedKey && (addedItem?.quantity ?? 0) >= addedOutcome.left ? addedOutcome : null;
  const addedText = !outcome
    ? copy.added
    : outcome.left === 0
      ? copy.soldOut
      // What the press put in, never what the shop had left: one more of a line that held all but one is "1".
      : outcome.put > 0 ? copy.addedLeft(formatCount(outcome.put)) : copy.allInCart(formatCount(outcome.left), outcome.left === 1);
  const itemsText = copy.itemCount(formatCount(cart.totalItems), cart.totalItems === 1);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollMore, setCanScrollMore] = useState(false);

  const checkScroll = useCallback(() => {
    if (!scrollRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
    const hasMoreBelow = scrollHeight - scrollTop - clientHeight > 10;
    setCanScrollMore(hasMoreBelow);
  }, []);

  useEffect(() => {
    if (isOpen) {
      setTimeout(checkScroll, 100);
      setTimeout(checkScroll, 500);
    }
  }, [isOpen, cart.items, checkScroll]);

  useEffect(() => {
    hydrateCartFromStorage();

    /** Remembers what to refocus on close; a re-add while open keeps the first. */
    const rememberTrigger = () => {
      if (cartOpenState.get()) return;
      const activeElement = document.activeElement;
      cartTriggerRef.current = activeElement instanceof HTMLElement && activeElement !== document.body
        ? activeElement
        : null;
    };

    const openCart = (addedLineKey?: string, count = 1) => {
      rememberTrigger();
      setAddedKey(addedLineKey ?? null);
      setAddedCount(count);
      setAddedOutcome(null);
      setCartOpen(true);
    };

    const handleAddToCartEvent = async (event: CustomEvent<AddToCartEventDetail>) => {
      if (!event.detail) return;
      if (!(await addToCart(event.detail))) return;
      if (event.detail.redirectToCart) {
        window.location.href = pagePath("/cart");
      } else {
        const { id, variantId, properties } = event.detail;
        openCart(variantId ? await cartLineKeyFor({ id, variantId, properties }).catch(() => undefined) : undefined);
      }
    };

    const handleOpenCartEvent = (event?: Event) => {
      const detail = (event as CustomEvent<OpenCartEventDetail | undefined> | undefined)?.detail;
      openCart(detail?.addedLineKey, detail?.addedCount);
    };

    const onAddToCart: EventListener = (event) =>
      void handleAddToCartEvent(event as CustomEvent<AddToCartEventDetail>);
    document.addEventListener("add-to-cart", onAddToCart);
    document.addEventListener("open-cart", handleOpenCartEvent);
    window.addEventListener("resize", checkScroll);

    const pendingEvents = window.__scaliusCartPendingEvents?.splice(0) ?? [];
    for (const pendingEvent of pendingEvents) {
      if (pendingEvent.type === "add") {
        void handleAddToCartEvent(
          new CustomEvent<AddToCartEventDetail>("add-to-cart", {
            detail: pendingEvent.detail,
          }),
        );
      } else {
        openCart(pendingEvent.detail?.addedLineKey, pendingEvent.detail?.addedCount);
      }
    }
    onReady?.();

    return () => {
      document.removeEventListener("add-to-cart", onAddToCart);
      document.removeEventListener("open-cart", handleOpenCartEvent);
      window.removeEventListener("resize", checkScroll);
    };
  }, [checkScroll, onReady]);

  // The cart page is the checkout; a long cart stands there before its form, and "Check out" passes it.
  const checkoutHref = `${pagePath("/cart")}${CART_FORM_HASH}`;
  const cartHref = pagePath("/cart");
  // The cart page's order (`cartLineEntries`); the line an add just touched is marked, not moved.
  const lineEntries = cartLineEntries(cart.items);

  // ── The drawer's parts (private-anatomy.ts, page `cartDrawer`) ──────────
  // Each is drawn the same way in the host's own drawer and in a theme's
  // arrangement; only where it sits differs.
  /** For three seconds after an add, the head says so in the title's place; the line itself keeps its tick. */
  const [saysAdded, setSaysAdded] = useState(false);
  useEffect(() => {
    if (!addedKey || !isOpen) return setSaysAdded(false);
    setSaysAdded(true);
    const timer = window.setTimeout(() => setSaysAdded(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [addedKey, isOpen]);
  const showsAdded = Boolean(addedItem) && (saysAdded || outcome !== null);
  const header = (
    <div className="flex min-h-13 shrink-0 items-center justify-between gap-field border-b border-border ps-page pe-tie" data-part="drawer-header">
      <Dialog.Title className="type-section flex min-w-0 items-baseline gap-pair text-foreground" data-part="drawer-title">
        <span className={showsAdded ? "sr-only" : undefined}>{label("drawer.title", copy.title)}</span>
        {showsAdded && <span aria-hidden="true" className="text-base font-semibold" data-cart-added data-cart-added-text>{addedText}</span>}
        {!showsAdded && cart.totalItems > 0 && (
          <span aria-hidden="true" className="text-base font-normal tabular-nums text-muted-foreground" data-part="drawer-count">{formatCount(cart.totalItems)}</span>
        )}
        <span className="sr-only">{itemsText}</span>
      </Dialog.Title>
      <p role="status" className="sr-only">
        {addedItem && announced
          ? addedCount > 1
            ? copy.announceAddedMany(formatCount(addedCount), itemsText)
            : outcome
              ? copy.announceOutcome(addedItem.name, addedText, itemsText)
              : copy.announceAdded(addedItem.name, itemsText)
          : ""}
      </p>
      <Dialog.Close aria-label={copy.close} className="button-icon shrink-0" data-part="drawer-close">
        <X className="size-5" />
      </Dialog.Close>
    </div>
  );
  const emptyState = (
    <div className="flex flex-col items-center gap-title py-section text-center" data-part="drawer-empty">
      {plan.icons["drawer.empty"] && <img src={plan.icons["drawer.empty"]} alt="" width={48} height={48} className="size-12 object-contain" data-part="drawer-empty-icon" />}
      <h3 className="type-group text-foreground">{label("drawer.empty", copy.empty)}</h3>
      <button type="button" onClick={() => setCartOpen(false)} data-theme-component="button" data-theme-variant="default" data-theme-size="sm" className="button-main">
        {label("drawer.startShopping", copy.startShopping)}
      </button>
    </div>
  );
  // The suggestions load with the open drawer once it holds items (components/cart/DrawerRecommendations.tsx).
  const recommendationsPart = isOpen && look.recommendations && cart.totalItems > 0 && (
    <React.Suspense fallback={null}>
      <DrawerRecommendations productIds={Object.values(cart.items).map((item) => item.id)} />
    </React.Suspense>
  );
  /** One line: its sub-parts, in the host's own card or the theme's arrangement of them. */
  const line = ([key, item]: (typeof lineEntries)[number], index: number) => {
    const view = cartLineView(key, item, {
      discount: lineDiscounts.get(key),
      quantityLimit: limits[key] ?? null,
      mixedFulfilment,
      words: lineWords,
      surchargeText: "+{price}",
      issues: issueLists[key],
    });
    // A stock issue in the words the cart page uses; any other issue as the check said it.
    const stockText = view.stock ? stockWords?.(view) ?? null : null;
    if (view.stock && !stockWords) void loadStockWords().then(() => setStockWordsReady(true));
    const describedBy = inputsId(index, item);
    const stepper = stepperView(item.quantity, view.increaseBlocked !== null);
    const remove = () => removeLine(key, view.lineName);
    const unitPrice = view.unitPrice && (
      <span className="block text-sm font-normal tabular-nums text-muted-foreground" data-cart-line-unit-price>{view.unitPrice} {lineCopy.each}</span>
    );
    const parts: Record<string, React.ReactNode> = {
      image: (
        <div className="relative size-16 shrink-0" data-part="line-image">
          <div className="photo-table size-full overflow-hidden rounded-control" data-ground={mediaGroundOf(view.image) ?? undefined}><CartLineImage url={view.image} alt="" /></div>
          {key === addedKey && (
            <span aria-hidden="true" className="absolute -end-1 -top-1 flex size-5 items-center justify-center rounded-full bg-foreground text-background" data-line-added><Check className="size-3" strokeWidth={3} /></span>
          )}
        </div>
      ),
      title: (
        // The clamp is the link's own (as on the cart page): a clamp on the heading would clip the link's focus ring.
        <h3 className="press-lines min-w-11 text-sm font-semibold text-foreground" data-part="line-title">
          <a href={view.productHref} className="-mt-tie line-clamp-2 break-words pt-tie" data-cart-line-name>{view.name}</a>
        </h3>
      ),
      details: (
        <>
          {view.options.length > 0 && (
            <div className="break-words text-sm text-muted-foreground" data-part="line-details" data-cart-line-options>
              {view.options.map((option) => option.label).join(" · ")}
            </div>
          )}
          {view.purchaseOptions.map((option) => (
            <p key={option.id} className="text-sm text-foreground" data-cart-line-purchase-option data-part="line-details">
              {option.title}
            </p>
          ))}
          {(view.inputs.length > 0 || view.components.length > 0) && (
            <div className="text-sm text-muted-foreground" data-cart-line-properties data-part="line-details">
              <ul id={describedBy}>
                {view.inputs.map((input) => (
                  <li key={input.key} className="break-words" data-property-key={input.key}>
                    {/* A long answer folds to three lines, as on the cart page (lib/long-answer.ts). */}
                    {isLongAnswer(input.text) ? (
                      <span className="long-answer block" data-long-answer>
                        <span className="long-answer-text" data-answer-text>{input.text}</span>
                        <details className="long-answer-toggle">
                          <summary><span className="long-answer-more">{lineCopy.answerMore}</span><span className="long-answer-less">{lineCopy.answerLess}</span></summary>
                        </details>
                      </span>
                    ) : input.text}
                  </li>
                ))}
                {view.components.map((component, position) => (
                  <li key={`component:${position}`} className="break-words" data-cart-line-component>
                    {component}
                  </li>
                ))}
              </ul>
              {view.editHref && (
                <a
                  data-cart-line-edit=""
                  href={view.editHref}
                  className="link press-area inline-flex items-center text-foreground"
                  aria-label={copy.editItem(view.lineName)}
                  aria-describedby={describedBy}
                  onClick={() => {
                    // Session storage, not the URL: the inputs are buyer content.
                    writeCartLineEdit({
                      lineKey: key,
                      productId: item.id,
                      variantId: item.variantId,
                      quantity: item.quantity,
                      properties: cartLinePropertyInputs(item),
                      ...purchaseOptionsField(item),
                    });
                  }}
                >
                  {copy.edit}
                </a>
              )}
            </div>
          )}
          {view.fulfilment && (
            <p
              className={view.fulfilment === "ships-free" ? "text-sm text-foreground" : "text-sm text-muted-foreground"}
              data-cart-line-fulfilment={view.fulfilment}
              data-part="line-details"
            >
              {view.fulfilment === "ships-free" ? lineCopy.shipsFree : view.fulfilment === "digital" ? lineCopy.digital : lineCopy.service}
            </p>
          )}
        </>
      ),
      inputs: <div className="mt-pair grid gap-pair" data-cart-line-inputs data-line-key={key} hidden data-part="line-inputs" />,
      // The apps' block for this line (`cart.line.after`), drawn by DrawerBuyerUi.
      target: <div className="mt-pair grid gap-pair text-sm" data-buyer-ui-target="cart.line.after" data-buyer-ui-line={key} data-buyer-ui-line-name={view.lineName} hidden />,
      issue: issues[key] && (
        <div className="space-y-tie" role="alert" data-part="line-issue">
          <p className="text-sm text-destructive" data-cart-line-stock={view.stock && view.stock.state !== "at-limit" ? view.stock.state : undefined}>
            {view.stock && view.stock.state !== "at-limit" ? stockText : buyerApiErrorTextNow(issues[key]) ?? copy.fixToCheckout}
          </p>
          {issues[key].action === "reduce_quantity" && (issues[key].availableQuantity ?? 0) >= 1 ? (
            <button
              type="button"
              data-control="action"
              className="button-small"
              aria-label={lineCopy.updateQuantityFor(formatCount(Math.floor(issues[key].availableQuantity!)), view.lineName)}
              aria-describedby={describedBy}
              onClick={() => {
                updateCartItemByKey(key, { quantity: Math.floor(issues[key]!.availableQuantity!) });
              }}
            >
              {lineCopy.updateQuantity(formatCount(Math.floor(issues[key].availableQuantity!)))}
            </button>
          ) : null}
        </div>
      ),
      rule: (rules.lines[key] ?? []).map((rule, position) => (
        <p key={`${rule.code}:${position}`} className="text-sm text-destructive" role="alert" data-part="line-rule">
          {rule.message}
        </p>
      )),
      // Price: a free line struck then zero, as the cart page and the receipt draw it.
      price: (
        <div className="text-sm font-semibold text-foreground tabular-nums text-end shrink-0" data-part="line-price">
          <div data-cart-line-price data-cart-line-free={view.free ? "" : undefined}>
            {view.compareAt ? (
              <>
                <span className="sr-only">{lineCopy.freeLine(view.compareAt)}</span>
                <span aria-hidden="true">
                  <s className="me-tie font-normal text-muted-foreground" data-cart-line-compare-at>{view.compareAt}</s>
                  <span data-cart-line-amount>{view.linePrice}</span>
                </span>
              </>
            ) : <span data-cart-line-amount>{view.linePrice}</span>}
          </div>
          {plan.line && unitPrice}
        </div>
      ),
      quantity: (
        <div className={STEPPER_LOOK.box} data-part="line-quantity">
          <button
            type="button"
            aria-label={stepper.less === "bin" ? lineCopy.removeFor(view.lineName) : copy.decrease(view.lineName)}
            aria-describedby={describedBy}
            data-part={stepper.less === "bin" ? "line-remove" : undefined}
            data-stepper-less=""
            onClick={() => {
              if (stepper.less === "bin") {
                if (binAnswers(key)) remove();
                return;
              }
              if (stepper.lessTo === 1) binAppeared(key);
              updateCartItemByKey(key, { quantity: stepper.lessTo });
            }}
            className={STEPPER_LOOK.button}
          >
            <StepperMark mark={stepper.less} />
          </button>
          <span className={STEPPER_LOOK.count} aria-live="polite" data-cart-line-quantity>{view.quantityText}</span>
          <button
            type="button"
            aria-label={copy.increase(view.lineName)}
            aria-describedby={describedBy}
            // Off, not `disabled`: a disabled button drops the keyboard that just pressed it.
            aria-disabled={stepper.moreOff || undefined}
            data-stepper-more=""
            onClick={() => {
              if (!stepper.moreOff) updateCartItemByKey(key, { quantity: stepper.moreTo });
            }}
            className={STEPPER_LOOK.button}
          >
            <StepperMark mark="plus" />
          </button>
        </div>
      ),
      // At one piece the stepper's bin is the way out; a theme's line that places its own draws it from two on.
      remove: stepper.less === "minus" && (
        <button type="button" aria-label={lineCopy.removeFor(view.lineName)} aria-describedby={describedBy} onClick={remove} data-control="action" className="press press-area inline-flex size-9 items-center justify-center rounded-control text-muted-foreground" data-part="line-remove">
          <StepperMark mark="bin" />
        </button>
      ),
      limit: view.stock?.state === "at-limit" && (
        <p className="text-sm text-muted-foreground" data-cart-line-limit data-part="line-limit">{stockText}</p>
      ),
    };
    if (plan.line) {
      return (
        <div key={key} data-line-key={key} aria-current={key === addedKey ? "true" : undefined} className="relative min-w-0 py-field" data-part="line">
          {drawerNodes(titleFirst(plan.line), parts)}
        </div>
      );
    }
    // What one costs and the whole line out in one press; at one piece, where the bin does that, the same row unseen
    // (lib/cart/line-html.ts `lineFoot`): the line keeps its height.
    const foot = stepper.less === "bin" ? (
      <div className="invisible flex flex-wrap items-baseline gap-x-field text-sm tabular-nums" aria-hidden="true"><span>{view.linePrice} {lineCopy.each}</span><span>{lineCopy.remove}</span></div>
    ) : (
      <div className="flex flex-wrap items-baseline gap-x-field text-sm text-muted-foreground">
        {unitPrice}
        <button type="button" aria-label={lineCopy.removeFor(view.lineName)} aria-describedby={describedBy} onClick={remove} data-part="line-remove" className="press link press-area min-h-0 focus-visible:outline-2 focus-visible:outline-ring">{lineCopy.remove}</button>
      </div>
    );
    // The apps' block sits where the cart page's line puts it (`plan.lineTarget`): in the text column, or under the
    // whole line at its full width, from the image's edge.
    const below = plan.lineTarget === "below";
    // The cart page's line, part for part (lib/cart/line-html.ts).
    return (
      <div key={key} data-line-key={key} aria-current={key === addedKey ? "true" : undefined} className="relative py-field" data-part="line">
        <div className="flex gap-field">
          {parts.image}
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-field">{parts.title}{parts.price}</div>
            <div className="mt-tie flex flex-wrap items-start justify-between gap-x-field gap-y-pair">
              <div className="min-w-0 flex-1 basis-28">{parts.details}{foot}</div>
              {parts.quantity}
            </div>
            {parts.limit}
            {parts.inputs}
            {!below && parts.target}
            {parts.issue}
            {parts.rule}
          </div>
        </div>
        {below && parts.target}
      </div>
    );
  };
  /** What the add touched stands first, so the answer to the press is the first thing seen; the rest in the cart's own order. */
  const shownLines = withRemovedLines(
    [...lineEntries].sort(([a], [b]) => Number(b === addedKey) - Number(a === addedKey)),
    removed.filter(({ key }) => !cart.items[key]),
  );
  const lineList = (withRecommendations: boolean) => (
    <div ref={linesRef} data-part="drawer-lines">
      {/* The apps' bulk actions on their line inputs, drawn by the line-input controls (only once a line takes one). */}
      {lineInputs.inputs.size > 0 && <div className="flex flex-wrap gap-pair" data-cart-line-input-bulk hidden />}
      {lineInputs.inputs.size > 0 && <p className="sr-only" role="status" data-cart-line-input-status />}
      <div className="divide-y divide-border">
        {shownLines.map((entry, index) => Array.isArray(entry) ? line(entry, index) : removedLine(entry))}
      </div>
      {withRecommendations && recommendationsPart}
    </div>
  );
  /** A removed line's place, at the line's own height: nothing comes up under the finger that pressed "remove". */
  const removedLine = (place: RemovedLine) => (
    <div key={`removed:${place.key}`} data-removed-key={place.key} style={{ minBlockSize: place.height }} className="flex items-center justify-between gap-field py-field text-sm text-muted-foreground" data-part="drawer-undo">
      <p role="status" className="min-w-0 break-words">{copy.removed(place.name)}</p>
      <button type="button" onClick={() => undoRemoval(place)} className="link press-area shrink-0 font-semibold text-foreground">{copy.undo}</button>
    </div>
  );
  // Savings and offers the cart already qualifies for.
  const offers = cart.totalItems > 0 && discounts && discounts.offers.length > 0 && (
    <div className="shrink-0 space-y-tie border-t border-border px-page py-pair text-sm" data-part="drawer-offers">
      {discounts.offers.map((offer) => (
        <div key={offer.promotionId} className="flex items-center justify-between gap-field text-foreground">
          <span className="line-clamp-2 min-w-0 break-words">
            <span className="font-normal">{offer.title}:</span>{" "}
            {offer.products.map(({ name }) => name).join(" / ")} {offerSaving(offer.percentOff, copy)}
          </span>
          {offer.products[0]?.variantId && offer.products[0].price !== null ? (
            <button
              type="button"
              className="button-small shrink-0"
              onClick={() => {
                const product = offer.products[0]!;
                void addToCart({
                  id: product.id,
                  slug: product.slug,
                  name: product.name,
                  price: product.price!,
                  currency: cartCurrencyCode(),
                  variantId: product.variantId!,
                  quantity: Math.max(1, offer.quantity),
                });
              }}
            >
              {copy.add}
            </button>
          ) : offer.products[0] ? (
            <a href={pagePath(`/products/${encodeURIComponent(offer.products[0].slug)}`)} className="link shrink-0 text-sm">
              {copy.view}
            </a>
          ) : null}
        </div>
      ))}
    </div>
  );
  // The one order of money rows on every surface (lib/money-summary-order.ts): subtotal, the apps' add-ons, discounts, total.
  const summaryRows = cart.totalItems > 0 && (
    <>
      {(discountTotal > 0 || addOns.rows.length > 0) && (
        <div className="space-y-tie text-sm" data-part="drawer-summary">
          <div className="flex items-center justify-between gap-field text-muted-foreground" data-cart-subtotal-row data-summary-row="subtotal">
            <span>{copy.subtotal}</span>
            <span className="tabular-nums" data-cart-subtotal>{formatMoney(fromMinor(addOns.itemsSubtotalMinor, moneyPlaces))}</span>
          </div>
          {/* The add-on rows, drawn into their box on every render by lib/add-on-row.ts (the one row markup): a row
              the buyer opened stays open as the drawer redraws, and one the buyer just added opens by itself. */}
          {addOns.rows.length > 0 && <div className="space-y-tie" data-add-on-rows ref={(root) => {
            if (root) void addOnRowMarkup().then((rows) => rows.drawAddOnRows(root, addOns.rows, cartCurrencyCode(), "drawer", addOnRowsShown, true));
          }} />}
          {discounts?.discounts.map((line, position) => ({ line, key: discountLineKey(line, position) })).filter(({ line }) => line.amount > 0).map(({ line, key }) => (
            <div key={key} className="flex justify-between gap-field text-foreground" data-discount-line={key} data-summary-row="discount">
              <span className="min-w-0">{formatDiscountLineLabel(copy.discount, line)}</span>
              <span className="shrink-0 tabular-nums" aria-busy={discountsPending || undefined}>{discountsPending ? copy.updating : `-${formatMoney(line.amount)}`}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
  const totalLabel = discountTotal > 0 || addOns.rows.length > 0 ? copy.estimatedTotal : copy.subtotal;
  const delivers = Object.values(cart.items).some((item) => (item.fulfillmentKind ?? "physical") === "physical");
  const summaryTotal = cart.totalItems > 0 && (
    <>
      <div className="flex items-baseline justify-between gap-field" data-summary-row="total" data-part="drawer-total">
        <div className="text-sm text-muted-foreground">
          {/* Subtotal is the items alone wherever add-on rows show: the sum below them is the total. */}
          {delivers ? copy.beforeDelivery(totalLabel) : totalLabel}
        </div>
        <div className="text-base font-semibold tabular-nums text-foreground" data-cart-total aria-busy={discountsPending || undefined}>
          {discountsPending ? copy.updating : formatMoney(estimate.total)}
        </div>
      </div>
      {checkoutBlocked && (
        <p id="drawerCheckoutBlocked" className="text-sm text-destructive" role="status" data-part="drawer-blocked">{blockedText}</p>
      )}
    </>
  );
  const footerTarget = cart.totalItems > 0 && <DrawerBuyerUi blocks={buyerUi} onChange={recheck} lines={cart.items} lineInputs={lineInputs} />;
  const mainAction = cart.totalItems > 0 && (
    <>
      {/* One primary action (Shopify): Check out. The cart page is a link beside Continue shopping; Clear cart lives there. */}
      {checkoutBlocked ? (
        <button
          type="button"
          disabled
          aria-describedby="drawerCheckoutBlocked"
          data-theme-component="button"
          data-theme-variant="default"
          data-theme-size="default"
          className="button-main w-full disabled:opacity-50"
          data-part="drawer-checkout"
        >
          <span>{label("drawer.checkout", copy.checkout)}</span>
        </button>
      ) : (
        <a
          href={checkoutHref}
          onClick={() => setCartOpen(false)}
          data-theme-component="button"
          data-theme-variant="default"
          data-theme-size="default"
          className="button-main w-full"
          data-part="drawer-checkout"
        >
          <span>{label("drawer.checkout", copy.checkout)}</span>
        </a>
      )}
    </>
  );
  const secondaryActions = cart.totalItems > 0 && (
    <>
      <div className="flex items-center justify-between gap-field" data-part="drawer-actions">
        <a
          href={cartHref}
          onClick={() => setCartOpen(false)}
          className="link inline-flex min-h-control items-center text-sm text-foreground"
          data-part="drawer-view-cart"
        >
          {label("drawer.viewCart", copy.viewCart)}
        </a>
        <button
          type="button"
          onClick={() => setCartOpen(false)}
          className="link press-area min-h-control cursor-pointer text-sm text-muted-foreground"
          data-part="drawer-continue"
        >
          {label("drawer.continue", copy.continueShopping)}
        </button>
      </div>
    </>
  );
  /**
   * The bottom group's rows above the total: the money rows and the apps' footer blocks (`cart_drawer.footer`), or
   * what a theme placed after its scrolling region. They end the scrolling region, at the sheet's foot while the lines
   * leave room (`mt-auto`) and after the lines once they do not, each block at its own height: the lines keep the
   * sheet, nothing is ever squeezed or clipped to a sliver, and only the total and Check out stay pinned under it.
   */
  const extrasBox = (children: React.ReactNode) => (
    <div className="mt-auto shrink-0 space-y-field border-t border-border px-page py-field [&:not(:has(>:not([hidden])))]:hidden" data-drawer-extras>{children}</div>
  );
  /** The scrolling region between the drawer's fixed parts (its rows above the total last), with its fade when more lies below. */
  const scrollRegion = (children: React.ReactNode, key?: number, extras?: React.ReactNode) => (
    <div key={key} className="relative flex min-h-0 flex-1 flex-col overflow-hidden" data-layout="scroll" data-part="drawer-scroll">
      <div
        ref={scrollRef}
        onScroll={checkScroll}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain"
      >
        <div className="shrink-0 px-page">{children}</div>
        {extras}
      </div>

      {/* More below: a soft fade only, so nothing covers a price or a button. */}
      <div
        aria-hidden="true"
        className={`absolute bottom-0 inset-s-0 inset-e-0 h-6 bg-linear-to-t from-background to-transparent pointer-events-none transition-opacity duration-slow ${canScrollMore ? "opacity-100" : "opacity-0"}`}
      />
    </div>
  );
  /** The total and Check out with View cart, pinned at the sheet's foot. */
  const pinned = (children: React.ReactNode) => (
    <div className="z-30 shrink-0 space-y-pair border-t border-border bg-background px-page pt-field [--foot-room:max(var(--theme-space-pair),env(safe-area-inset-bottom))] pb-(--foot-room)" data-layout="group" data-drawer-pinned>{children}</div>
  );
  /**
   * A theme's arrangement of the drawer, with the same guarantee as the host's: what it places after its scrolling region
   * ends that region (money rows, the apps' footer blocks, offers), and the total, Check out and View cart stay pinned.
   */
  const themeDrawer = (layout: readonly CartDrawerNode[]) => {
    const hosts = { target: (name: string) => (name === "cart_drawer.footer" ? footerTarget : null), scroll: scrollRegion };
    const at = layout.findIndex((node) => node.type === "layout" && node.layout === "scroll");
    const after = at < 0 ? [] : layout.slice(at + 1);
    const total = drawerHas(after, "summary");
    const buttons = drawerHas(after, "actions");
    if (at < 0 || cart.totalItems === 0 || (!total && !buttons && after.length === 0)) return drawerNodes(layout, pageParts, hosts);
    const extraParts = { ...pageParts, ...(total ? { summary: summaryRows } : {}), ...(buttons ? { actions: null } : {}) };
    const extras = extrasBox(drawerNodes(after, extraParts, hosts));
    return (
      <>
        {drawerNodes(layout.slice(0, at + 1), pageParts, { ...hosts, scroll: (children, key) => scrollRegion(children, key, extras) })}
        {(total || buttons) && pinned(<>{total && summaryTotal}{buttons && <>{mainAction}{secondaryActions}</>}</>)}
      </>
    );
  };
  const pageParts: Record<string, React.ReactNode> = {
    header,
    // The theme placed the suggestions on their own: the lines draw without them.
    lines: cart.totalItems === 0 ? emptyState : lineList(false),
    recommendations: cart.totalItems > 0 && recommendationsPart,
    undo: null,
    offers,
    summary: <>{summaryRows}{summaryTotal}</>,
    actions: <>{mainAction}{secondaryActions}</>,
  };

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={setCartOpen}
    >
      <Dialog.Portal>
      <Dialog.Overlay className={DRAWER_OVERLAY} />
      <Dialog.Content
        data-buyer-ui-scope=""
        role="dialog"
        aria-modal="true"
        onPointerDownOutside={(event) => { if (isSecondPress(openedAt.current, event.detail.originalEvent, true)) event.preventDefault(); }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = cartTriggerRef.current;
          cartTriggerRef.current = null;
          window.requestAnimationFrame(() => {
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
          });
        }}
        className={`${DRAWER_SHEET} ${look.width === "wide" ? "sm:max-w-[480px]" : "sm:max-w-[420px]"}`}
        data-private="cart-drawer"
      >
        <Dialog.Description className="text-sm text-muted-foreground sr-only">
          {addedItem ? copy.describeAdded(addedItem.name, addedCount > 1 ? formatCount(addedCount) : undefined) : copy.describe}
        </Dialog.Description>
        {plan.layout ? themeDrawer(plan.layout) : (
        <>
        {/* 1. HEADER */}
        {header}

        {/* 2. CONTENT: the lines, then the offers (each with its own Add, read with the lines, never with the total),
            then the rows above the total: the money rows and the apps' footer blocks. */}
        {scrollRegion(cart.totalItems === 0 ? emptyState : lineList(true), undefined, cart.totalItems > 0 && <>{offers}{extrasBox(<>{summaryRows}{footerTarget}</>)}</>)}

        {/* 3. FOOTER: the total and Check out, pinned. */}
        {cart.totalItems > 0 && pinned(<>{summaryTotal}{mainAction}{secondaryActions}</>)}
        </>
        )}
      </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
