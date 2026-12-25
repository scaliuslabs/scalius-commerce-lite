// An order placed on `/de` keeps, beside the merchant's names of each line (the
// record of the sale: staff, reports, apps), the ones its buyer read there
// (`order_items.buyer_text`). Pure: the dashboard prints a buyer's invoice by it.

const NAME_MAX = 300;
const cut = (text: string) => text.slice(0, NAME_MAX);

/** A product and its chosen options as a buyer reads them (`translateCartRows`). */
export interface BuyerLineWords {
  name: string;
  options: ReadonlyArray<{ value: string }>;
}

const labelOf = (words: BuyerLineWords) => words.options.map((option) => option.value).join(" / ") || null;

/** The words as one title, as a kit's: "Winter set (Blue)". */
export function buyerLineTitle(words: BuyerLineWords): string {
  const label = labelOf(words);
  return label ? `${words.name} (${label})` : words.name;
}

/**
 * `order_items.buyer_text` for a line named so: the names its buyer read
 * (`words`, from the read that priced the line), or null where they are the
 * merchant's own. `kit`: the kit the line was sold in, by the merchant's title
 * and the buyer's. A long name is cut, never refused.
 */
export function orderLineBuyerText(
  line: { productName: string | null; variantLabel: string | null },
  words: BuyerLineWords | undefined,
  kit?: { title: string; buyerTitle: string | null } | null,
): string | null {
  if (!words) return null;
  const label = labelOf(words);
  const kitTitle = kit && kit.buyerTitle !== kit.title ? kit.buyerTitle : null;
  if (words.name === line.productName && label === line.variantLabel && !kitTitle) return null;
  return JSON.stringify({ name: cut(words.name), label: label && cut(label), kit: kitTitle && cut(kitTitle) });
}

/** What a stored `buyer_text` says; null without one. */
export function readOrderLineBuyerText(stored: string | null | undefined): { name: string; label: string | null; kit: string | null } | null {
  return stored ? JSON.parse(stored) as { name: string; label: string | null; kit: string | null } : null;
}

/** The line as its buyer read it, in one text for staff; null where that is the merchant's own name. */
export function orderLineBuyerName(stored: string | null | undefined): string | null {
  const read = readOrderLineBuyerText(stored);
  return read && (read.label ? `${read.name} (${read.label})` : read.name);
}

/** A line read with its `buyerText`, named as its buyer reads it: for a document that also has a staff copy (`buyerLineNames` elsewhere). */
export function asBuyerReads<T extends { productName: string | null; variantLabel: string | null; buyerText?: string | null }>(line: T): T {
  const read = readOrderLineBuyerText(line.buyerText);
  return read ? { ...line, productName: read.name, variantLabel: read.label } : line;
}
