// What a person approves when an agent asks: which operations need their
// approval, and the fields of an operation's input the approval page shows.
// The API writes an approval's rows from these (apps/api/src/agent-access/
// mcp/confirm-summary.ts), and the dashboard's census holds its approval
// copy (en and bn) to every field and value they can carry, so a change the
// page cannot put in words cannot be approved there.
import { resolveComponentSchemaRef, type ComponentSchemas } from "./openapi-schema-refs";

/**
 * Why a write needs a person's approval, strictest first. Three classes, so an
 * owner reads one of three reasons, never a taxonomy:
 * - `money_out`: money leaves the store or is forgone, or who is paid or what
 *   is charged changes (refunds, payouts, gift-card value, prices, discounts,
 *   fees, taxes, payment methods);
 * - `destructive`: it deletes, trashes or archives, or ends a document for
 *   good (an ordinary write the registry marks `confirmation: "required"`:
 *   cancelling a purchase order, a transfer or a return);
 * - `security`: it changes access keys, roles, webhooks, platform origins or
 *   what code runs on the storefront.
 */
export type ApprovalClass = "money_out" | "destructive" | "security";
export const APPROVAL_CLASSES: readonly ApprovalClass[] = ["money_out", "destructive", "security"];

export interface ApprovalGatedOperation {
  risk: string;
  method: string;
  confirmation?: string;
  impact?: string;
}

/**
 * The approval class of an operation, or null when it runs without one. A
 * write whose impact is `money_fields` is `money_out` only when this request
 * changes one of them (`changedMoneyFields`). A security read (a GET such as
 * the masked email or SMS setup) keeps its tag but changes nothing, so it
 * needs no approval. A registry entry can add the gate, never remove one.
 * `changedMoneyFields` undefined asks whether the operation can ever need one.
 */
export function approvalClassOf(operation: ApprovalGatedOperation, changedMoneyFields?: readonly string[]): ApprovalClass | null {
  const write = operation.risk !== "read";
  const moneyFieldsChange = changedMoneyFields === undefined || changedMoneyFields.length > 0;
  if (
    operation.risk === "financial" ||
    (write && operation.impact === "money") ||
    (write && operation.impact === "money_fields" && moneyFieldsChange)
  ) return "money_out";
  if (operation.risk === "destructive") return "destructive";
  if ((operation.risk === "security" && operation.method !== "GET") || (write && operation.impact === "security")) return "security";
  return operation.confirmation === "required" ? "destructive" : null;
}

/**
 * Inputs that bind an approval but change nothing a person decides (reviewed,
 * one name at a time): retry keys, the revisions and stored values a write
 * checks before it runs (it runs only when they still hold), paging, dry
 * runs, and a selection by filter (refused for a change that needs approval).
 * A field is "no effect" when any part of its path is one of these. A new
 * field is shown until it is reviewed here, and the census then asks for its
 * label.
 */
export const NO_EFFECT_FIELDS: ReadonlySet<string> = new Set([
  "requestKey", "idempotencyKey", "commandKey", "operationKey", "cursor", "offset", "dryRun",
  "revision", "aggregateRevision", "basePublishedRevision", "quoteFingerprint",
  "expected", "expectedRevision", "expectedVersion", "expectedAggregateRevision", "expectedStockVersion",
  "expectedDraftRevision", "expectedPublishedRevision", "expectedPriceMinor", "expectedCost",
  "expectedTaxExempt", "expectedTaxExemptionId", "expectedQuoteFingerprint",
  // `expectedTotalMinor` and `expectedAmountDueMinor` are not here: the order
  // runs only at that total, so the page shows it as the order's total.
]);

/**
 * Secrets (reviewed): bound, and shown only as the last characters so a
 * person can tell which key or account it is. Anything else, keys that only
 * name something (a publishable key, a field's key) included, is shown.
 */
export const SECRET_FIELDS: ReadonlySet<string> = new Set([
  "password", "currentPassword", "newPassword", "secretKey", "apiSecret", "apiKey", "accessToken",
  "whatsappAccessToken", "webhookSecret", "serviceAccount", "privateKey", "clientSecret", "shippingRateToken",
]);

/** How the page treats a field: shown in words, shown as a secret's last characters, or not listed. */
export type ApprovalFieldDisposition = "shown" | "masked" | "no_effect";

/** A field path's disposition (`body.items.*.unitPriceMinor`, `query.view`, `path.id`). */
export function approvalFieldDisposition(path: string): ApprovalFieldDisposition {
  if (/^body\.(?:matching|filter)(?:\.|$)/.test(path)) return "no_effect";
  const segments = path.split(".").filter((segment) => segment !== "*");
  if (segments.some((segment) => NO_EFFECT_FIELDS.has(segment))) return "no_effect";
  return SECRET_FIELDS.has(segments.at(-1) ?? "") ? "masked" : "shown";
}

/** The last characters of a secret, as the page shows it: never more than four, never more than a third. */
export function secretTail(value: string): string {
  const shown = Math.min(4, Math.floor(value.length / 3));
  return shown > 0 ? value.slice(-shown) : "";
}

/** The key a field is labelled by: its last named segment (`body.effects.*.config.basisPoints` → `basisPoints`). */
export function approvalFieldKey(path: string): string {
  return path.split(".").filter((segment) => segment !== "*").at(-1) ?? path;
}

/**
 * Fields whose number is a percentage, as hundredths of a percent (1000 = 10%)
 * or as the percent itself. The approval page and the agent's plain-text
 * summary both read these, so neither shows a merchant a raw "1000".
 */
export const APPROVAL_BASIS_POINT_FIELDS: ReadonlySet<string> = new Set(["basisPoints", "rateBps"]);
export const APPROVAL_PERCENT_FIELDS: ReadonlySet<string> = new Set(["percent", "feePercentage", "discountPercentage", "priceAdjustmentPercent"]);

/** A field's number as the percent it means (`1000` basis points → 10), or null when the field is not a percentage. */
export function approvalPercentOf(path: string, value: number): number | null {
  const key = approvalFieldKey(path);
  if (APPROVAL_BASIS_POINT_FIELDS.has(key)) return value / 100;
  if (APPROVAL_PERCENT_FIELDS.has(key)) return value;
  return null;
}

/** The key with its parent (`combinesWith.product`), for a label the key alone would leave unclear. */
export function approvalFieldParentKey(path: string): string | null {
  const segments = path.split(".").filter((segment) => segment !== "*");
  return segments.length >= 2 ? `${segments.at(-2)}.${segments.at(-1)}` : null;
}

/** The notification event a `channels.<event>` list is for (`channels.order_created`), or null for any other field. */
export function approvalChannelsEvent(path: string): string | null {
  return /(?:^|\.)channels\.([a-z_]+)(?:\.\*)?$/.exec(path)?.[1] ?? null;
}

/** The key a field's listed values are labelled by: its own, and `channels` for an event's channels. */
export function approvalValueKey(path: string): string {
  return approvalChannelsEvent(path) ? "channels" : approvalFieldKey(path);
}

/** One input field: its path, how the page treats it, and what its schema says about its values. */
export interface ApprovalInputField {
  /** `body.effects.*.config.basisPoints`, `query.view`, `path.id`. */
  path: string;
  disposition: ApprovalFieldDisposition;
  /** The values it may take, when the schema lists them. */
  enumValues: readonly unknown[] | null;
  type: string | null;
  /** It holds money (`x-scalius-money`). */
  money: boolean;
}

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Every field of an operation's input (parameters and JSON body), resolving
 * component references and every union branch, each with its disposition.
 */
export function approvalInputFields(inputSchema: unknown, components: ComponentSchemas): ApprovalInputField[] {
  const fields = new Map<string, ApprovalInputField>();
  const visit = (raw: unknown, path: string, depth: number, refs: ReadonlySet<unknown>) => {
    const node = resolveComponentSchemaRef(raw, components);
    if (!isNode(node) || depth > 16 || refs.has(node)) return;
    const seen = new Set(refs).add(node);
    for (const key of ["anyOf", "oneOf", "allOf"] as const) {
      const variants = node[key];
      if (Array.isArray(variants)) for (const variant of variants) visit(variant, path, depth + 1, seen);
    }
    const properties = isNode(node.properties) ? node.properties : null;
    if (properties) for (const [key, child] of Object.entries(properties)) visit(child, `${path}.${key}`, depth + 1, seen);
    if (node.items !== undefined) visit(node.items, `${path}.*`, depth + 1, seen);
    if (isNode(node.additionalProperties)) visit(node.additionalProperties, `${path}.*`, depth + 1, seen);
    const composite = properties || node.items !== undefined || node.anyOf || node.oneOf || node.allOf;
    if (composite) return;
    const existing = fields.get(path);
    const enumValues = Array.isArray(node.enum) ? node.enum.filter((value) => value !== null) : null;
    const type = typeof node.type === "string" ? node.type : Array.isArray(node.type) ? String(node.type.find((each) => each !== "null") ?? "") : null;
    fields.set(path, {
      path,
      disposition: approvalFieldDisposition(path),
      enumValues: existing?.enumValues || enumValues ? [...new Set([...(existing?.enumValues ?? []), ...(enumValues ?? [])])] : null,
      type: existing?.type ?? type,
      money: (existing?.money ?? false) || isNode(node["x-scalius-money"]),
    });
  };
  const input = isNode(inputSchema) ? inputSchema : {};
  for (const parameter of Array.isArray(input.parameters) ? input.parameters : []) {
    if (!isNode(parameter) || (parameter.in !== "path" && parameter.in !== "query")) continue;
    visit(parameter.schema, `${parameter.in}.${String(parameter.name)}`, 0, new Set());
  }
  const body = isNode(input.requestBody) && isNode(input.requestBody.content)
    ? Object.values(input.requestBody.content)[0]
    : undefined;
  if (isNode(body)) visit(body.schema, "body", 0, new Set());
  return [...fields.values()];
}

/**
 * The kinds of store record an approval names for the person, by the name
 * staff call it, with its id beside: the API reads each one's name when the
 * page opens (apps/api/src/agent-access/approvals.ts, one reader per kind).
 */
export const APPROVAL_RECORD_KINDS = [
  "product", "variant", "order", "order_item", "customer", "saved_payment_method", "discount", "category",
  "collection", "brand", "page", "menu", "staff", "role", "payment", "dispute", "delivery_zone", "shipping_method",
  "shipping_profile", "place", "market", "location", "sales_channel", "price_list", "segment", "tax_class",
  "tax_region", "tax_rate", "webhook", "gift_card", "warranty_policy", "app", "agent_connection", "supplier",
  "purchase_order", "transfer", "media", "analytics_tag", "checkout_language", "custom_field", "digital_asset",
  "delivery_provider", "attribute", "attribute_group", "media_folder", "url_redirect", "order_return",
  "shopping_session",
] as const;
export type ApprovalRecordKind = (typeof APPROVAL_RECORD_KINDS)[number];

/** Input keys that name a store record, wherever they sit in the input. */
const RECORD_KEYS: Readonly<Record<string, ApprovalRecordKind>> = {
  productId: "product", productIds: "product", featuredProductId: "product",
  variantId: "variant", variantIds: "variant",
  orderId: "order", orderIds: "order", orderItemId: "order_item",
  customerId: "customer", customerIds: "customer", ownerId: "customer",
  paymentMethodId: "saved_payment_method",
  categoryId: "category", categoryIds: "category", collectionIds: "collection", brandId: "brand",
  menuId: "menu", userId: "staff", staffMemberId: "staff", roleId: "role",
  paymentId: "payment", disputeId: "dispute",
  shippingMethodId: "shipping_method", methodId: "shipping_method", rateId: "shipping_method",
  shippingProfileId: "shipping_profile", excludedProfileIds: "shipping_profile",
  city: "place", zone: "place", area: "place", placeId: "place",
  marketId: "market", locationId: "location", locationIds: "location",
  salesChannelId: "sales_channel", salesChannelIds: "sales_channel", channelIds: "sales_channel",
  segmentId: "segment", segmentIds: "segment", customerSegmentIds: "segment",
  taxClassId: "tax_class", defaultTaxClassId: "tax_class", shippingTaxClassId: "tax_class", taxRegionId: "tax_region",
  giftCardId: "gift_card", warrantyPolicyId: "warranty_policy", appIds: "app", grantId: "agent_connection",
  supplierId: "supplier", purchaseOrderId: "purchase_order", transferId: "transfer",
  mediaId: "media", mediaIds: "media", imageId: "media",
  definitionId: "custom_field", assetId: "digital_asset", attributeId: "attribute",
  shippingRateId: "shipping_method", placeIds: "place",
};

/** A path's resource segment (`products` in `/products/{id}`), or the list an `id` sits in (`variants.*.id`). */
const RECORD_SEGMENTS: Readonly<Record<string, ApprovalRecordKind>> = {
  products: "product", variants: "variant", skus: "variant", orders: "order", customers: "customer",
  discounts: "discount", categories: "category", collections: "collection", brands: "brand", pages: "page",
  menus: "menu", users: "staff", roles: "role", payments: "payment", disputes: "dispute",
  "shipping-methods": "delivery_zone", rates: "shipping_method", profiles: "shipping_profile",
  "delivery-locations": "place", markets: "market", locations: "location", "sales-channels": "sales_channel",
  "price-lists": "price_list", "customer-segments": "segment", segments: "segment", classes: "tax_class",
  regions: "tax_region", "tax-classes": "tax_class", "tax-regions": "tax_region", "tax-rates": "tax_rate", webhooks: "webhook", "webhook-subscriptions": "webhook", "gift-cards": "gift_card",
  "warranty-policies": "warranty_policy", apps: "app", grants: "agent_connection", suppliers: "supplier",
  "purchase-orders": "purchase_order", transfers: "transfer", "inventory-transfers": "transfer", media: "media",
  analytics: "analytics_tag", "checkout-languages": "checkout_language", "custom-field-definitions": "custom_field",
  "digital-assets": "digital_asset", "delivery-providers": "delivery_provider", attributes: "attribute",
  "payment-methods": "saved_payment_method", groups: "attribute_group", "attribute-groups": "attribute_group", "product-specs": "product", folders: "media_folder",
  "url-redirects": "url_redirect", returns: "order_return",
  "shipping-zones": "delivery_zone", "shipping-profiles": "shipping_profile",
};

/**
 * Ids of a part of the record a change edits (a product's option, media
 * entry or content block, a customer's address, an order's hold or
 * shipment, an app's delivery): the page shows the id beside the record it
 * belongs to, which it names (reviewed, one by one).
 */
export const APPROVAL_PART_IDS: ReadonlySet<string> = new Set([
  "path.addressId", "path.deliveryId", "path.featureId", "path.holdId", "path.returnId", "path.shipmentId",
  "path.eventId", "path.attemptId", "path.valueId", "path.credentialId",
  "options.*.id", "options.*.values.*.id", "optionMatrix.options.*.id", "optionMatrix.options.*.values.*.id",
  "optionMatrix.variants.*.id", "media.*.id", "additionalInfo.*.id", "contentBlocks.*.id", "blocks.*.id",
  "plans.*.id", "items.*.id", "itemId", "selectedOptionValueIds", "acknowledgedSkuImageRemovalIds", "mergeIntoValueId",
  "variants.*.selectedOptionValueIds",
]);

/**
 * Inputs whose name says "id" but that hold a value staff type or pick,
 * never a store record: shown as written (reviewed).
 */
export const APPROVAL_VALUE_IDS: ReadonlySet<string> = new Set([
  "tracking.trackingId", "ga4.measurementId", "pixelId", "whatsappPhoneNumberId", "registryId", "path.section",
  "path.kind", "path.type", "path.resourceType", "path.event", "path.locale", "path.point", "path.commandId", "path.contextId", "providerId", "apps.registry_install:id",
]);

/**
 * Keys one operation uses for another kind than `RECORD_KEYS` says: a
 * delivery zone's `locationIds` are delivery places, not stock locations.
 */
const RECORD_KEYS_BY_OPERATION: Readonly<Record<string, ApprovalRecordKind>> = {
  "shipping_zones.create:locationIds": "place", "shipping_zones.update:locationIds": "place",
  // A buyer checkout's shopping session: the page shows its lines and subtotal.
  "checkout.submit:path.contextId": "shopping_session",
  // An order line's delivery message names the order line (`path.itemId`), not a menu item.
  "orders.line_message_set:path.itemId": "order_item", "orders.line_message_reveal:path.itemId": "order_item",
};

/** What an id-like input is to the approval page: a record of a kind, a part of one, a typed value, or unknown. */
export type ApprovalIdRole = { role: "record"; kind: ApprovalRecordKind } | { role: "part" } | { role: "value" } | { role: "unknown" };

function reviewed(set: ReadonlySet<string>, operationId: string, field: string): boolean {
  if (set.has(field) || set.has(`${operationId.split(".").slice(-2).join(".")}:${field}`)) return true;
  // A list's entry (`options.*.id`), and a nested one at any depth (`body.x.options.*.id`).
  return [...set].some((entry) => !entry.includes(":") && !entry.startsWith("path.") && (field.endsWith(`.${entry}`)));
}

/**
 * The role of an input the approval page shows: `field` as an approval row
 * names it (`items.*.productId`, `variants.*.id`, `path.rateId`). A record's
 * kind comes from its key, else (for `id` and `ids`) from the list it sits in
 * or the path's resource segment.
 */
export function approvalIdRole(operation: { operationId: string; pathTemplate: string }, input: string): ApprovalIdRole {
  // A list of ids (`selectedOptionValueIds.*`) is its key's.
  const field = input.replace(/(?:\.\*)+$/, "");
  // One operation's own reading of a key comes before the general ones.
  const scoped = RECORD_KEYS_BY_OPERATION[`${operation.operationId.split(".").slice(-2).join(".")}:${field}`];
  if (scoped) return { role: "record", kind: scoped };
  if (reviewed(APPROVAL_VALUE_IDS, operation.operationId, field)) return { role: "value" };
  if (reviewed(APPROVAL_PART_IDS, operation.operationId, field)) return { role: "part" };
  const segments = field.replace(/^path\./, "").split(".").filter((segment) => segment !== "*");
  const key = segments.at(-1) ?? field;
  const byKey = RECORD_KEYS[key];
  if (byKey) return { role: "record", kind: byKey };
  const pathSegments = operation.pathTemplate.split("/").filter(Boolean);
  if (field.startsWith("path.")) {
    const at = pathSegments.indexOf(`{${key}}`);
    const before = at > 0 ? pathSegments[at - 1]! : "";
    // `taxes/rates/{id}` is a tax rate; `shipping-methods/{id}/rates/{rateId}` a shipping method.
    if (before === "rates" && pathSegments.includes("taxes")) return { role: "record", kind: "tax_rate" };
    const kind = RECORD_SEGMENTS[before];
    return kind ? { role: "record", kind } : { role: "unknown" };
  }
  if (key === "id" || key === "ids") {
    const parent = segments.at(-2);
    if (parent) {
      if (parent === "rates" && pathSegments.includes("taxes")) return { role: "record", kind: "tax_rate" };
      const kind = RECORD_SEGMENTS[parent];
      return kind ? { role: "record", kind } : { role: "unknown" };
    }
    // A top-level body id names the path's own resource.
    const resource = [...pathSegments].reverse().map((segment) => RECORD_SEGMENTS[segment]).find(Boolean);
    return resource ? { role: "record", kind: resource } : { role: "unknown" };
  }
  return byKey ? { role: "record", kind: byKey } : { role: "unknown" };
}

/** Whether an input is id-like: a path parameter, a key ending in `Id`/`Ids`, or a place picked from the store's places. */
export function isApprovalIdField(field: string): boolean {
  if (field.startsWith("path.")) return true;
  const key = approvalFieldKey(field);
  return /^(?:id|ids)$|Ids?$/.test(key) || key === "city" || key === "zone" || key === "area";
}

/**
 * Fields of a money or stock write that cover everything when they are left
 * out (each entry: the inputs of which none was sent). The approval page says
 * so in words, since it can only list what a request carries. A census over
 * the contract (left-out-means.test.ts) fails a new one that is neither here
 * nor reviewed as harmless; giving money back is never one: it names its amount.
 */
const DISCOUNT_PRODUCTS = ["effects.*.config.productIds", "effects.*.config.collectionIds"] as const;
export const APPROVAL_LEFT_OUT_MEANS_ALL: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  "dashboard.discounts.create": [DISCOUNT_PRODUCTS, ["customerSegmentIds"]],
  // An edit's other fields stay as they are when left out.
  "dashboard.discounts.update": [DISCOUNT_PRODUCTS],
  "dashboard.resources.fulfillments.create": [["lines"]],
  "dashboard.resources.payments.charge": [["amountMinor"]],
};

/** The dashboard languages the approval vocabulary is written in (the dashboard's `Locale`). */
export type ApprovalLocale = "en" | "bn";
