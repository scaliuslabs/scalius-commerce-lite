import type { ProductFormValues } from "./types";
import type { CreateProductInput, UpdateProductInput } from "@/lib/api-query-options/products";
import { customizationInput } from "./buyer-inputs";
import { translate } from "~/i18n";
import { productMessages, type ProductMessageKey } from "~/i18n/products";
import { richTextOrNull } from "~/lib/rich-text-value";

/** What the merchant calls each product field (save banner, conflict dialog). */
const FIELD_LABELS: Record<keyof ProductFormValues, ProductMessageKey> = {
  id: "product",
  name: "title",
  description: "description",
  price: "price",
  categoryId: "category",
  isActive: "status",
  discountType: "discount",
  discountPercentage: "discount",
  discountAmount: "discount",
  compareAtProblem: "compareAtName",
  shippingProfileId: "shippingProfile",
  metaTitle: "searchListing",
  metaDescription: "searchListing",
  canonicalPath: "searchListing",
  noIndex: "searchListing",
  excludeFromSitemap: "searchListing",
  salesChannelIds: "publishing",
  productCondition: "condition",
  slug: "webAddress",
  media: "media",
  attributes: "attributes",
  additionalInfo: "additionalSections",
  slugEdited: "webAddress",
  keepOldAddress: "webAddress",
  variantPriced: "price",
  fulfillmentKind: "fulfilment",
  isGiftCard: "giftCardProduct",
  warrantyPolicyId: "warranty",
  brandId: "brand",
  customizationSchema: "buyerInputs",
};

/** Product fields the API keeps when an edit leaves them out: sent only when the merchant changed them. */
const KEPT_FIELDS = [
  "customizationSchema", "fulfillmentKind", "isGiftCard", "warrantyPolicyId", "brandId",
  "shippingProfileId", "noIndex", "excludeFromSitemap", "attributes", "additionalInfo",
] as const satisfies ReadonlyArray<keyof ProductFormValues>;
export type ProductSubmitChanges = Partial<Record<(typeof KEPT_FIELDS)[number], boolean>>;

/** The "omit to keep" fields the merchant changed, from the form's dirty state. */
export function productSubmitChanges(dirty: Partial<Record<keyof ProductFormValues, unknown>>): ProductSubmitChanges {
  return Object.fromEntries(KEPT_FIELDS.map((field) => [field, Boolean(dirty[field])]));
}

export function productFieldLabel(field: keyof ProductFormValues): string {
  return translate(productMessages, FIELD_LABELS[field] ?? "product");
}

/**
 * A banner line for a field's problem: "Title: Use at least 3 characters."
 * A message that already names the field ("Title can't be blank.") stands
 * alone instead of repeating the name.
 */
export function problemLine(label: string, message: string): string {
  return message.toLowerCase().startsWith(label.toLowerCase()) ? message : `${label}: ${message}`;
}

/**
 * Convert the editor form into the stable product metadata contract. A new
 * product sends `slug` only when the merchant typed it (see useProductSubmit).
 */
export function formatFormValuesForSubmission(
  values: ProductFormValues,
  /** Fields the merchant changed; an edit sends these only then ("omit to keep"). Omit for a new product. */
  changed?: ProductSubmitChanges,
): Omit<CreateProductInput, "optionMatrix" | "defaultSku" | "media"> & { slug: string; media: UpdateProductInput["media"] } {
  // The form always names every attachment in full, as an edit must (a new product may send files alone).
  // Buyer inputs fence checkouts in flight: only a real change is sent ("omit to keep").
  const sendInputs = changed ? changed.customizationSchema === true : values.customizationSchema.length > 0;
  // One kind for every SKU; "set per variant" leaves the kinds to the variant table.
  const sendKind = values.fulfillmentKind !== "mixed" && (changed ? changed.fulfillmentKind === true : true);
  // Wave B extras: a new product sends them only when set; an edit only when changed.
  const sendGiftCard = changed ? changed.isGiftCard === true : values.isGiftCard;
  const sendWarranty = changed ? changed.warrantyPolicyId === true : values.warrantyPolicyId !== null;
  // The brand is "omit to keep" too: an edit sends it only when changed.
  const sendBrand = changed ? changed.brandId === true : values.brandId !== null;
  const send = (field: keyof ProductSubmitChanges) => !changed || changed[field] === true;
  return {
    ...(sendInputs ? { customizationSchema: customizationInput(values.customizationSchema) } : {}),
    ...(sendKind && values.fulfillmentKind !== "mixed" ? { fulfillmentKind: values.fulfillmentKind } : {}),
    ...(sendGiftCard ? { isGiftCard: values.isGiftCard } : {}),
    ...(sendWarranty ? { warrantyPolicyId: values.warrantyPolicyId } : {}),
    ...(sendBrand ? { brandId: values.brandId } : {}),
    name: values.name,
    description: richTextOrNull(values.description),
    price: values.price ?? 0,
    categoryId: values.categoryId || null,
    isActive: values.isActive,
    // With options each variant carries its own compare-at price: the product keeps no discount.
    discountType: values.variantPriced ? "percentage" : values.discountType,
    discountPercentage:
      !values.variantPriced && values.discountType === "percentage" ? values.discountPercentage : 0,
    discountAmount: !values.variantPriced && values.discountType === "flat" ? values.discountAmount : 0,
    ...(send("shippingProfileId") ? { shippingProfileId: values.shippingProfileId } : {}),
    metaTitle: values.metaTitle,
    metaDescription: values.metaDescription?.trim() || null,
    canonicalPath: values.canonicalPath,
    ...(send("noIndex") ? { noIndex: values.noIndex } : {}),
    ...(send("excludeFromSitemap") ? { excludeFromSitemap: values.excludeFromSitemap } : {}),
    productCondition: values.productCondition,
    slug: values.slug,
    // A new handle keeps the old address working unless the merchant unticked it.
    ...(values.keepOldAddress === false ? { redirectOldUrl: false } : {}),
    media: values.media.map((item) => ({
      id: item.id,
      mediaId: item.mediaId,
      altText: item.altText.trim() || null,
      isPrimary: item.isPrimary,
    })),
    ...(send("attributes") ? { attributes: values.attributes?.map(({ attributeId, value }) => ({ attributeId, value })) ?? [] } : {}),
    ...(send("additionalInfo") ? { additionalInfo: values.additionalInfo?.map((item, sortOrder) => ({ ...item, sortOrder })) ?? [] } : {}),
  };
}
