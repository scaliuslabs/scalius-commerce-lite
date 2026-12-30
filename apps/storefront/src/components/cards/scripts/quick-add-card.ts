import type { ProductPageData } from "@/lib/api/product-payloads";
import { addToCart, cartLineKeyFor, cartStore, hydrateCartFromStorage, removeCartItemByKey, updateCartItemByKey, type CartItem } from "@/store/cart";
import { binAnswers, binAppeared, stepperHtml, stepperView } from "@/lib/cart/stepper";
import { formatCount } from "@/lib/store-time-zone";
import { resolveVariantCartMedia } from "@/components/product/lib/cart-media";
import { calculateVariantPrice } from "@/components/product/lib/pricing-engine";
import { getCurrencyCode } from "@/lib/currency";
import { isVariantAvailable, resolveBuyerVariants } from "@/lib/product-sellable-variants";

/** Listing data has no SKU ID; the public detail read resolves the exact simple SKU on click. */
export function quickAddCartLine(data: ProductPageData, currencyCode: string): CartItem | null {
  const { product, variants } = data;
  if (
    !product.isActive || product.deletedAt || product.availableForSale === false ||
    product.hasVariants || product.requiresCustomization || product.customizationUnavailable ||
    (product.customization?.fields.length ?? 0) > 0
  ) return null;
  const resolution = resolveBuyerVariants(variants);
  const variant = resolution.mode === "simple" ? resolution.variants[0] : null;
  if (!variant || !isVariantAvailable(variant)) return null;
  // A digital item is paid online only: its page says whether this store can
  // take that payment, so the card opens it instead of adding (buyer QA M1).
  if (variant.fulfillmentKind === "digital") return null;
  const price = calculateVariantPrice({
    basePrice: product.price,
    discountType: product.discountType,
    discountPercentage: product.discountPercentage,
    discountAmount: product.discountAmount,
    currencyCode,
  }, variant).finalPrice;
  if (!(price > 0)) return null;
  return {
    id: product.id,
    variantId: variant.id,
    slug: product.slug,
    name: product.name,
    price,
    quantity: 1,
    ...resolveVariantCartMedia(variant, product),
    freeDelivery: product.freeDelivery,
    ...(variant.fulfillmentKind ? { fulfillmentKind: variant.fulfillmentKind } : {}),
  };
}

let quickAddInstalled = false;
/** The stepper closes to its number this long after the last press on it. */
const STEPPER_RESTS = 3000;

const productLines = (productId: string) => Object.entries(cartStore.get().items).filter(([, line]) => line.id === productId);

/** What the buttons of a page's cards say, written once by the first card that has one. */
function cardWords() {
  const { less = "", more = "", remove = "", inside = "" } = document.querySelector<HTMLElement>("template[data-card-words]")?.dataset ?? {};
  return { decrease: less, increase: more, remove, inside };
}

/** Every add button holds the number of its product that lies in the cart. */
function showCounts(): void {
  for (const add of document.querySelectorAll<HTMLElement>(".product-card-add")) {
    const productId = add.closest<HTMLElement>("[data-product]")?.dataset.product;
    const button = add.querySelector<HTMLElement>(":scope > a");
    if (!productId || !button) continue;
    const count = productLines(productId).reduce((sum, [, line]) => sum + line.quantity, 0);
    if ((add.dataset.count ?? "") === (count ? String(count) : "")) continue;
    add.dataset.plus ??= button.innerHTML;
    button.dataset.name ??= button.getAttribute("aria-label") ?? "";
    if (count > 0) {
      add.dataset.count = String(count);
      // A wide button says it in words, a round one by its number.
      button.textContent = add.dataset.button === "plus" ? formatCount(count) : cardWords().inside.replace("{count}", formatCount(count));
      button.setAttribute("aria-label", `${cardWords().inside.replace("{count}", formatCount(count))}. ${button.dataset.name}`);
    } else {
      delete add.dataset.count;
      button.innerHTML = add.dataset.plus;
      button.setAttribute("aria-label", button.dataset.name);
      closeStepper(add);
    }
    const stepper = add.querySelector<HTMLElement>(":scope > [data-part]");
    if (count > 0 && stepper) drawStepper(add, count);
  }
}

const resting = new WeakMap<HTMLElement, number>();

function closeStepper(add: HTMLElement): void {
  window.clearTimeout(resting.get(add));
  const stepper = add.querySelector<HTMLElement>(":scope > [data-part]");
  const button = add.querySelector<HTMLElement>(":scope > a");
  if (!stepper || !button) return;
  const held = stepper.contains(document.activeElement);
  stepper.remove();
  button.hidden = false;
  if (held) button.focus({ preventScroll: true });
}

function drawStepper(add: HTMLElement, count: number): void {
  const button = add.querySelector<HTMLElement>(":scope > a")!;
  const before = add.querySelector<HTMLElement>(":scope > [data-part]");
  const held = before && document.activeElement instanceof HTMLElement && before.contains(document.activeElement)
    ? document.activeElement.hasAttribute("data-stepper-more") ? "more" : "less"
    : null;
  add.insertAdjacentHTML("beforeend", stepperHtml(stepperView(count), { count: formatCount(count), labels: cardWords(), less: "", more: "" }));
  if (before) {
    before.remove();
    // Only its first drawing opens it.
    (add.lastElementChild as HTMLElement).style.animation = "none";
  }
  button.hidden = true;
  if (held) add.querySelector<HTMLElement>(`[data-stepper-${held}]`)?.focus({ preventScroll: true });
  window.clearTimeout(resting.get(add));
  resting.set(add, window.setTimeout(() => {
    if (!add.matches(":hover, :has(:focus-visible)") || matchMedia("(hover: none)").matches) closeStepper(add);
  }, STEPPER_RESTS));
}

/** One more or one less of what lies there; the last one goes with the bin. */
function step(add: HTMLElement, more: boolean): void {
  const productId = add.closest<HTMLElement>("[data-product]")!.dataset.product!;
  const line = productLines(productId).at(-1);
  if (!line) return;
  const [key, { quantity }] = line;
  if (more) updateCartItemByKey(key, { quantity: quantity + 1 });
  else if (quantity > 1) {
    if (quantity === 2) binAppeared(key);
    updateCartItemByKey(key, { quantity: quantity - 1 });
  } else if (binAnswers(key)) removeCartItemByKey(key);
}

/** Puts one of the card's product into the cart; its page where that needs a choice. Resolves to whether it did. */
async function add(link: HTMLAnchorElement): Promise<string | undefined | false> {
  const slug = new URL(link.href).pathname.split("/").pop();
  if (!slug) return false;
  const { fetchProductBySlugResult } = await import("@/lib/api/browser-products");
  const result = await fetchProductBySlugResult(decodeURIComponent(slug));
  const line = result.state === "found" ? quickAddCartLine(result.data, getCurrencyCode()) : null;
  if (!line || !(await addToCart(line))) return false;
  return cartLineKeyFor({ id: line.id, variantId: line.variantId! }).catch(() => undefined);
}

/** Installs the one delegated listener: the store's cards step in place, a link an app draws adds and opens the cart. */
export function initQuickAddCards(): void {
  if (quickAddInstalled) return;
  quickAddInstalled = true;
  hydrateCartFromStorage();
  showCounts();
  cartStore.listen(showCounts);
  // Cards that a listing adds later hold their numbers too.
  document.addEventListener("catalog:more", showCounts);
  document.addEventListener("click", (event) => void (async () => {
    const target = event.target;
    if (!(target instanceof Element) || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const stepped = target.closest<HTMLElement>(".product-card-add [data-stepper-less], .product-card-add [data-stepper-more]");
    if (stepped) return step(stepped.closest<HTMLElement>(".product-card-add")!, stepped.hasAttribute("data-stepper-more"));
    const whole = target.closest<HTMLAnchorElement>("a[data-product-sheet]");
    if (whole) {
      event.preventDefault();
      whole.setAttribute("aria-busy", "true");
      return import("@/components/product/scripts/product-sheet")
        .then(({ openProductSheet }) => openProductSheet(whole), () => window.location.assign(whole.href))
        .finally(() => whole.removeAttribute("aria-busy"));
    }
    const link = target.closest<HTMLAnchorElement>("a[data-card-quick-add]");
    if (!link) return;
    event.preventDefault();
    const holder = link.closest<HTMLElement>(".product-card-add");
    const inside = Number(holder?.dataset.count ?? 0);
    if (holder && inside > 0) return drawStepper(holder, inside);
    if (link.dataset.busy) return;
    link.dataset.busy = "true";
    link.setAttribute("aria-busy", "true");
    // The number stands at once; the shop's answer corrects it.
    if (holder) drawStepper(holder, 1);
    try {
      const key = await add(link);
      if (key === false) return window.location.assign(link.href);
      if (!holder) document.dispatchEvent(new CustomEvent("open-cart", { detail: { addedLineKey: key } }));
    } catch {
      window.location.assign(link.href);
    } finally {
      delete link.dataset.busy;
      link.removeAttribute("aria-busy");
    }
  })());
}
