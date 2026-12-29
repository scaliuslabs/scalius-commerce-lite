/**
 * The order form an app places in its markup (`<scalius-embed kind="order_form">`, the SDK
 * storefront guide, "Core embeds"): the buyer picks an option and a
 * quantity and fills in name, phone and address on the landing page itself;
 * the form posts to the quick checkout (`/checkout/quick`), which checks
 * everything, quotes delivery, and places the cash-on-delivery order at a
 * total the buyer has seen, on the form (order-form-total.ts) or on its page. The lines are the same cart lines a product
 * page's quick buy builds, priced by the same engine.
 */
import type { ProductPageData } from "@/lib/api/products";
import { createCartItemKey, type CartItem } from "@/store/cart";
import { resolveVariantCartMedia } from "@/components/product/lib/cart-media";
import { calculateVariantPrice } from "@/components/product/lib/pricing-engine";
import { createInitialSelection } from "@/components/product/lib/variant-state-machine";
import { isVariantAvailable, resolveBuyerVariants } from "@/lib/product-sellable-variants";

export interface OrderFormOption {
  /** The variant id (the radio's value key). */
  id: string;
  /** "Red / XL", or the product name for a product without options. */
  label: string;
  /** The unit price in the store's minor-unit amount the cart uses. */
  price: number;
  /** Its value of each option, in the product's option order. */
  values: string[];
  /** The posted cart lines (`{ [cartKey]: CartItem }`, quantity 1), JSON. */
  cartItems: string;
}

export { QUICK_CHECKOUT_LINE_MAX_QUANTITY as ORDER_FORM_MAX_QUANTITY } from "./quick-checkout";

/**
 * The options a landing form offers, in the product's option order: every
 * available variant with its price. Empty when the product cannot be bought
 * from a form (inactive, sold out, needs buyer input or a gift card): the
 * embed then links to the product page instead.
 */
export function orderFormOptions(data: ProductPageData, currencyCode: string): OrderFormOption[] {
  const { product, variants } = data;
  if (
    !product.isActive || product.deletedAt || product.availableForSale === false || product.isGiftCard ||
    product.requiresCustomization || product.customizationUnavailable || (product.customization?.fields.length ?? 0) > 0
  ) return [];
  const resolution = resolveBuyerVariants(variants);
  if (resolution.mode === "ambiguous") return [];
  // In the product's own option order (S, M, L, XL), whatever order the variants were made in.
  const rank = (variant: (typeof resolution.variants)[number]) => [...variant.selectedOptions]
    .sort((left, right) => left.position - right.position)
    .map((option) => option.valuePosition);
  const ordered = [...resolution.variants].sort((left, right) => {
    const a = rank(left);
    const b = rank(right);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const difference = (a[index] ?? 0) - (b[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  });
  return ordered.filter(isVariantAvailable).flatMap((variant) => {
    const price = calculateVariantPrice({
      basePrice: product.price,
      discountType: product.discountType,
      discountPercentage: product.discountPercentage,
      discountAmount: product.discountAmount,
      currencyCode,
    }, variant).finalPrice;
    if (!(price > 0)) return [];
    const options = [...variant.selectedOptions].sort((left, right) => left.position - right.position);
    const label = options.length > 0 ? options.map((option) => option.value).join(" / ") : product.name;
    const line: CartItem = {
      id: product.id,
      variantId: variant.id,
      slug: product.slug,
      name: product.name,
      price,
      quantity: 1,
      ...(options.length > 0 ? { options: options.map((option) => ({ name: option.name, label: option.value })) } : {}),
      ...resolveVariantCartMedia(variant, product),
      freeDelivery: product.freeDelivery,
      ...(variant.fulfillmentKind ? { fulfillmentKind: variant.fulfillmentKind } : {}),
    };
    return [{ id: variant.id, label, price, values: options.map((option) => option.value), cartItems: JSON.stringify({ [createCartItemKey({ id: product.id, variantId: variant.id })]: line }) }];
  });
}

export interface OrderFormAxis {
  name: string;
  /** Every value the product has, in its own order; one nobody can buy now is shown struck through. */
  values: Array<{ label: string; sells: boolean }>;
}

/**
 * The product's options apart (Colour, Size), for a form with two or more: one group of chips each, instead of a row
 * per combination. The chips pick among the posted options; with fewer than two options there are none.
 */
export function orderFormAxes(data: ProductPageData, options: readonly OrderFormOption[]): OrderFormAxis[] {
  const axes = new Map<number, { name: string; values: Map<string, number> }>();
  for (const variant of data.variants) {
    for (const option of variant.selectedOptions) {
      const axis = axes.get(option.position) ?? { name: option.name, values: new Map<string, number>() };
      axis.values.set(option.value, option.valuePosition ?? 0);
      axes.set(option.position, axis);
    }
  }
  if (axes.size < 2 || options.length < 2) return [];
  return [...axes].sort(([left], [right]) => left - right).map(([, axis], index) => ({
    name: axis.name,
    values: [...axis.values].sort(([, left], [, right]) => left - right).map(([label]) => ({ label, sells: options.some((option) => option.values[index] === label) })),
  }));
}

/**
 * The option the form opens on, or null while a question is open: as on the
 * product's own page only what is chosen by looking is chosen for the buyer,
 * never a size. `values` in the product's option order, "" where it is asked.
 */
export function orderFormOpening(data: ProductPageData, options: readonly OrderFormOption[]): { values: string[]; option: OrderFormOption | null } {
  const definitions = data.product.options ?? [];
  const chosen = createInitialSelection(definitions, resolveBuyerVariants(data.variants).variants);
  const values = definitions.map(({ id, values: all }) => all.find((value) => value.id === chosen[id])?.value ?? "");
  return { values, option: options.length === 1 ? options[0]! : options.find((option) => values.length > 0 && option.values.every((value, index) => value === values[index])) ?? null };
}

/** The options' name as the picker's label ("Size", "Size / Colour"); null for a product without options. */
export function orderFormOptionName(data: ProductPageData): string | null {
  const names = new Map<number, string>();
  for (const variant of data.variants) {
    for (const option of variant.selectedOptions) if (!names.has(option.position)) names.set(option.position, option.name);
  }
  const ordered = [...names].sort(([left], [right]) => left - right).map(([, name]) => name.trim()).filter(Boolean);
  return ordered.length > 0 ? ordered.join(" / ") : null;
}
