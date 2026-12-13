import { ConflictError, ValidationError } from "@scalius/core/errors";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import type { LinePropertyInput } from "@scalius/shared/line-identity";

export const AGENT_STOREFRONT_MAX_CART_LINES = MAX_ORDER_LINES;
/** What an agent's cart operations accept for one line; a browser cart line takes up to MAX_LINE_QUANTITY. */
export const AGENT_STOREFRONT_MAX_LINE_QUANTITY = 99;
/** The discount codes a context holds at once (the checkout's own limit). */
export const STOREFRONT_CONTEXT_MAX_DISCOUNT_CODES = 10;

/**
 * One line of a context's cart. An agent's line is a variant and a quantity;
 * a browser's line also carries its cart key, the buyer's inputs and purchase
 * options and the unit price the buyer saw (checked, never trusted), as the
 * storefront cart holds them. A line's identity is its cart key, else its
 * variant.
 */
export interface AgentStorefrontCartLine {
  variantId: string;
  quantity: number;
  cartKey?: string;
  productId?: string;
  price?: number;
  productName?: string | null;
  variantLabel?: string | null;
  properties?: LinePropertyInput[];
  purchaseOptions?: string[];
}

/** A line's identity in its cart. */
export function storefrontCartLineKey(line: Pick<AgentStorefrontCartLine, "cartKey" | "variantId">): string {
  return line.cartKey ?? line.variantId;
}

/**
 * Where the context's order is delivered, as far as shipping zones and the
 * delivery rate look at it (MARKETS-DESIGN step 3b): a country (null:
 * Bangladesh), Bangladesh's City/Thana/Area ids, or another country's admin
 * area and postal code. The street lines come with the checkout submit.
 */
export interface AgentStorefrontDeliverySelection {
  countryCode?: string | null;
  cityId: string | null;
  zoneId: string | null;
  areaId: string | null;
  adminArea?: string | null;
  postalCode?: string | null;
  shippingMethodId: string | null;
}

/**
 * A context's billing location for a cart with nothing physical: its
 * delivery selection's country, region and postal code (the quote taxes it
 * there, and submit bills it there). Null without a country.
 */
export function agentContextBillingLocation(
  row: { countryCode?: string | null; adminArea?: string | null; postalCode?: string | null },
): { billingCountryCode: string; billingAdminArea: string | null; billingPostalCode: string | null } | null {
  return row.countryCode
    ? { billingCountryCode: row.countryCode, billingAdminArea: row.adminArea ?? null, billingPostalCode: row.postalCode ?? null }
    : null;
}

function normalizeVariantId(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("A saved product variant is required.");
  }
  const variantId = value.trim();
  if (!variantId || variantId.length > 180 || variantId === "default") {
    throw new ValidationError("A saved product variant is required.");
  }
  return variantId;
}

function normalizeQuantity(value: unknown, max = AGENT_STOREFRONT_MAX_LINE_QUANTITY): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < 1
    || value > max
  ) {
    throw new ValidationError(
      `Quantity must be a whole number from 1 to ${max}.`,
    );
  }
  return value;
}

function optionalString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

/**
 * A stored line, its optional browser facts kept only in their stored shape
 * (the API validated them on the way in; anything else is dropped).
 */
function normalizeStoredLine(row: Record<string, unknown>): AgentStorefrontCartLine {
  const line: AgentStorefrontCartLine = {
    variantId: normalizeVariantId(row.variantId),
    quantity: normalizeQuantity(row.quantity, MAX_LINE_QUANTITY),
  };
  const cartKey = optionalString(row.cartKey, 256);
  if (cartKey) line.cartKey = cartKey;
  const productId = optionalString(row.productId, 180);
  if (productId) line.productId = productId;
  if (typeof row.price === "number" && Number.isFinite(row.price) && row.price >= 0) line.price = row.price;
  if (row.productName === null || optionalString(row.productName, 255)) line.productName = row.productName as string | null;
  if (row.variantLabel === null || optionalString(row.variantLabel, 500)) line.variantLabel = row.variantLabel as string | null;
  if (Array.isArray(row.properties) && row.properties.length > 0) {
    line.properties = row.properties.filter((entry): entry is LinePropertyInput =>
      Boolean(entry) && typeof entry === "object"
      && typeof (entry as LinePropertyInput).key === "string"
      && typeof (entry as LinePropertyInput).value === "string");
  }
  if (Array.isArray(row.purchaseOptions) && row.purchaseOptions.length > 0) {
    line.purchaseOptions = row.purchaseOptions.filter((entry): entry is string => typeof entry === "string");
  }
  return line;
}

export function parseAgentStorefrontCartJson(value: string): AgentStorefrontCartLine[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ConflictError("This storefront context has invalid cart state. Close it and start a new context.");
  }
  if (!Array.isArray(parsed) || parsed.length > AGENT_STOREFRONT_MAX_CART_LINES) {
    throw new ConflictError("This storefront context has invalid cart state. Close it and start a new context.");
  }

  const lines: AgentStorefrontCartLine[] = [];
  const keys = new Set<string>();
  try {
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid line");
      const line = normalizeStoredLine(entry as Record<string, unknown>);
      const key = storefrontCartLineKey(line);
      if (keys.has(key)) throw new Error("duplicate line");
      keys.add(key);
      lines.push(line);
    }
  } catch {
    throw new ConflictError("This storefront context has invalid cart state. Close it and start a new context.");
  }
  return lines;
}

export function serializeAgentStorefrontCart(lines: readonly AgentStorefrontCartLine[]): string {
  if (lines.length > AGENT_STOREFRONT_MAX_CART_LINES) {
    throw new ValidationError(
      `A storefront cart supports at most ${AGENT_STOREFRONT_MAX_CART_LINES} distinct items.`,
    );
  }
  const keys = new Set<string>();
  return JSON.stringify(lines.map((input) => {
    const line = normalizeStoredLine(input as unknown as Record<string, unknown>);
    const key = storefrontCartLineKey(line);
    if (keys.has(key)) {
      throw new ValidationError(line.cartKey
        ? "Each cart line can appear only once in the cart."
        : "Each saved product variant can appear only once in the cart.");
    }
    keys.add(key);
    return line;
  }));
}

/** The discount codes a context row holds, in the order applied. */
export function parseStorefrontContextDiscountCodes(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((code) => typeof code === "string")) return parsed as string[];
  } catch {
    // Fails closed below.
  }
  throw new ConflictError("This storefront context has invalid discount state. Close it and start a new context.");
}

/** Codes trimmed, upper-cased and de-duplicated, as a context stores them. */
export function normalizeStorefrontContextDiscountCodes(codes: readonly string[]): string[] {
  const normalized = [...new Set(codes.map(normalizeAgentStorefrontDiscountCode))];
  if (normalized.length > STOREFRONT_CONTEXT_MAX_DISCOUNT_CODES) {
    throw new ValidationError(`Apply at most ${STOREFRONT_CONTEXT_MAX_DISCOUNT_CODES} discount codes.`);
  }
  return normalized;
}

export function addAgentStorefrontCartLine(
  lines: readonly AgentStorefrontCartLine[],
  input: AgentStorefrontCartLine,
): AgentStorefrontCartLine[] {
  const variantId = normalizeVariantId(input.variantId);
  const quantity = normalizeQuantity(input.quantity);
  const existing = lines.find((line) => storefrontCartLineKey(line) === variantId);
  if (existing) {
    const nextQuantity = existing.quantity + quantity;
    if (nextQuantity > AGENT_STOREFRONT_MAX_LINE_QUANTITY) {
      throw new ValidationError(
        `Quantity must not exceed ${AGENT_STOREFRONT_MAX_LINE_QUANTITY}.`,
      );
    }
    return lines.map((line) => storefrontCartLineKey(line) === variantId
      ? { variantId, quantity: nextQuantity }
      : { ...line });
  }
  if (lines.length >= AGENT_STOREFRONT_MAX_CART_LINES) {
    throw new ValidationError(
      `A storefront cart supports at most ${AGENT_STOREFRONT_MAX_CART_LINES} distinct items.`,
    );
  }
  return [...lines.map((line) => ({ ...line })), { variantId, quantity }];
}

export function setAgentStorefrontCartLineQuantity(
  lines: readonly AgentStorefrontCartLine[],
  variantIdInput: string,
  quantityInput: number,
): AgentStorefrontCartLine[] {
  const variantId = normalizeVariantId(variantIdInput);
  const quantity = normalizeQuantity(quantityInput);
  if (!lines.some((line) => storefrontCartLineKey(line) === variantId)) {
    throw new ValidationError("This variant is not in the storefront cart.");
  }
  return lines.map((line) => storefrontCartLineKey(line) === variantId
    ? { variantId, quantity }
    : { ...line });
}

export function removeAgentStorefrontCartLine(
  lines: readonly AgentStorefrontCartLine[],
  variantIdInput: string,
): AgentStorefrontCartLine[] {
  const variantId = normalizeVariantId(variantIdInput);
  if (!lines.some((line) => storefrontCartLineKey(line) === variantId)) {
    throw new ValidationError("This variant is not in the storefront cart.");
  }
  return lines
    .filter((line) => storefrontCartLineKey(line) !== variantId)
    .map((line) => ({ ...line }));
}

export function normalizeAgentStorefrontDiscountCode(value: string): string {
  const code = value.trim().toUpperCase();
  if (!code || code.length > 100) {
    throw new ValidationError("Enter a discount code with at most 100 characters.");
  }
  return code;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (value == null || value.trim() === "") return null;
  const id = value.trim();
  if (id.length > 180) throw new ValidationError("Delivery identifiers must be at most 180 characters.");
  return id;
}

function normalizeOptionalText(value: string | null | undefined, max: number, label: string): string | null {
  if (value == null || value.trim() === "") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length > max) throw new ValidationError(`${label} must be at most ${max} characters.`);
  return text;
}

/** An ISO country other than Bangladesh, or null (Bangladesh, the default). */
function normalizeDestinationCountry(value: string | null | undefined): string | null {
  if (value == null || value.trim() === "") return null;
  const code = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new ValidationError("Use a two-letter ISO country code, such as BD or US.");
  return code === DELIVERY_HIERARCHY_COUNTRY ? null : code;
}

export function normalizeAgentStorefrontDeliverySelection(
  value: AgentStorefrontDeliverySelection,
): Required<AgentStorefrontDeliverySelection> {
  const countryCode = normalizeDestinationCountry(value.countryCode);
  const selection = {
    countryCode,
    cityId: normalizeOptionalId(value.cityId),
    zoneId: normalizeOptionalId(value.zoneId),
    areaId: normalizeOptionalId(value.areaId),
    adminArea: normalizeOptionalText(value.adminArea, 120, "The region"),
    postalCode: normalizeOptionalText(value.postalCode, 20, "The postal code"),
    shippingMethodId: normalizeOptionalId(value.shippingMethodId),
  };
  if (countryCode && (selection.cityId || selection.zoneId || selection.areaId)) {
    throw new ValidationError("City, thana and area are Bangladesh's delivery places. Send the region and postal code for another country.");
  }
  if (!countryCode && (selection.adminArea || selection.postalCode)) {
    throw new ValidationError("A Bangladesh address takes a city, thana and area. Send countryCode for another country.");
  }
  if (!selection.cityId && (selection.zoneId || selection.areaId)) {
    throw new ValidationError("Select a city before selecting a zone or area.");
  }
  if (!selection.zoneId && selection.areaId) {
    throw new ValidationError("Select a zone before selecting an area.");
  }
  // A method alone is valid: a pickup rate needs no address. The delivery
  // preflight refuses a delivery rate without its city and zone.
  if (selection.shippingMethodId && selection.cityId && !selection.zoneId) {
    throw new ValidationError("Select a zone for this city, or clear the city to collect at a pickup point.");
  }
  return selection;
}
