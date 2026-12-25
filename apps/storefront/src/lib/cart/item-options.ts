import { isRecord } from "@/lib/is-record";
export type CartItemOption = {
  name: string;
  label: string;
};

// Product option matrices support at most five axes. Keep cart metadata bounded
// to the same contract so local storage and checkout payloads cannot grow
// without limit while still preserving every valid merchant-defined axis.
export const MAX_CART_ITEM_OPTIONS = 5;
const MAX_OPTION_NAME_LENGTH = 80;
const MAX_OPTION_LABEL_LENGTH = 160;
const MAX_VARIANT_LABEL_LENGTH = 200;

function truncateUtf16(value: string, maxLength: number): string {
  const truncated = value.slice(0, maxLength);
  const lastCodeUnit = truncated.charCodeAt(truncated.length - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
    ? truncated.slice(0, -1)
    : truncated;
}

/** A name or label for the page: control characters read as spaces, longer text is cut; null when nothing is left. */
export function normalizeText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 ? " " : character;
    })
    .join("")
    .trim();
  return normalized ? truncateUtf16(normalized, maxLength) : null;
}

/**
 * Reads ordered, buyer-facing option metadata from an untrusted cart snapshot.
 * Invalid entries are ignored because product and variant IDs remain the
 * authoritative checkout identity; this metadata is display-only.
 */
export function normalizeCartItemOptions(
  value: unknown,
): CartItemOption[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const options: CartItemOption[] = [];
  const seenNames = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const name = normalizeText(entry.name, MAX_OPTION_NAME_LENGTH);
    const label = normalizeText(entry.label, MAX_OPTION_LABEL_LENGTH);
    if (!name || !label) continue;

    const normalizedName = name.toLocaleLowerCase();
    if (seenNames.has(normalizedName)) continue;
    seenNames.add(normalizedName);
    options.push({ name, label });
    if (options.length >= MAX_CART_ITEM_OPTIONS) break;
  }

  return options.length > 0 ? options : undefined;
}

/**
 * A cart line's name in its controls and announcements ("Increase {item}
 * quantity", "Remove {item} from cart"): the product, then what tells it from
 * another line of the same product, its option labels and its purchase option,
 * so two sizes of one shirt read "Shirt (M)" and "Shirt (L)". A line with
 * neither reads as its product. Buyer inputs (an engraving) stay out of this
 * short name: they describe the same controls instead (`aria-describedby` on
 * the line's inputs list, `cartLineInputsId`), so two engravings of one SKU
 * are still two lines. Only punctuation joins the parts, the same in English
 * and Bangla; the phrase around the name comes from the catalogue.
 */
export function cartLineName(item: {
  name: string;
  options?: unknown;
  purchaseOptions?: ReadonlyArray<{ title: string }> | null;
}): string {
  const parts = (normalizeCartItemOptions(item.options) ?? []).map((option) => option.label);
  for (const option of item.purchaseOptions ?? []) if (option.title) parts.push(option.title);
  return parts.length > 0 ? `${item.name} (${parts.join(", ")})` : item.name;
}

export function cartItemVariantLabel(value: unknown): string | null {
  const options = normalizeCartItemOptions(value);
  if (!options) return null;
  return truncateUtf16(
    options.map((option) => option.label).join(" / "),
    MAX_VARIANT_LABEL_LENGTH,
  );
}
