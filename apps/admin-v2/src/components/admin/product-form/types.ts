import { z } from "zod";
import {
  isValidResourceCanonicalPath,
  normalizeCanonicalPathInput,
} from "@scalius/shared/seo-canonical";
import { DEFAULT_PRODUCT_CONDITION, PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import { MAX_MAJOR_AMOUNT } from "@scalius/shared/money";
import { CUSTOMIZATION_LIMITS } from "@scalius/shared/line-properties";
import { formatNumber, translate } from "~/i18n";
import type { BuyerInputDraft } from "./buyer-inputs";
import { productMessages, type ProductMessageKey } from "~/i18n/products";

/** Validation messages are read when validation runs, in the current language. */
const msg = (key: ProductMessageKey) => ({ error: () => translate(productMessages, key) });

const canonicalPathSchema = z
  .string()
  .nullable()
  .transform((value) => normalizeCanonicalPathInput(value))
  .refine(
    (value) => value === null || isValidResourceCanonicalPath("product", value),
    msg("canonicalInvalid"),
  );

export {
  DEFAULT_PRODUCT_CONDITION,
};

export interface Category {
  id: string;
  name: string;
  status: "draft" | "published" | "internal";
  /** The category it sits under (null: top level), to name it by its path. */
  parentId?: string | null;
  depth?: number;
  /** The layout it gives the products in it. */
  productLayout?: string | null;
}

export const productFormSchema = z.object({
  id: z.string().optional(),
  /** 1 to 255 characters, as Shopify's: "TV" is a title. */
  name: z.string().trim().min(1, msg("titleRequired")).max(255, msg("titleMax")),
  /** Any length, empty included. */
  description: z.string().nullable(),
  /** Empty until the merchant types one; a draft may be saved without it. */
  price: z.number(msg("issueNotANumber"))
    .min(0, msg("priceNegative"))
    .max(MAX_MAJOR_AMOUNT, { error: () => translate(productMessages, "issueTooLarge", { max: formatNumber(MAX_MAJOR_AMOUNT) }) })
    .nullable(),
  /** Optional, as in Shopify: "" saves the product without one. */
  categoryId: z.string(),
  isActive: z.boolean(),
  discountType: z.enum(["percentage", "flat"]),
  discountPercentage: z.number(msg("issueNotANumber")).min(0, msg("discountNegative")).nullish(),
  discountAmount: z.number(msg("issueNotANumber")).min(0, msg("discountNegative")).nullish(),
  /**
   * Set by the Pricing card while the typed compare-at price can't be stored
   * (not above the price, not an amount, or a fraction where prices are whole). Never sent: it only stops a save.
   */
  compareAtProblem: z.enum(["notHigher", "invalid", "notWhole"]).nullish(),
  /** The product's shipping profile; null: the default profile. */
  shippingProfileId: z.string().nullable(),
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonicalPath: canonicalPathSchema,
  noIndex: z.boolean(),
  excludeFromSitemap: z.boolean(),
  /**
   * The sales channels the product is published to (MARKETS-DESIGN D6). Null
   * on a new product the merchant has not changed: it is published to every
   * channel. An edit saves it on its own (it is not part of the revision).
   */
  salesChannelIds: z.array(z.string()).nullable(),
  productCondition: z.enum(PRODUCT_CONDITION_VALUES),
  /** Empty on a new product: the server makes the address from the title. */
  slug: z
    .string()
    .max(100, msg("webAddressInvalid"))
    .regex(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*)?$/, msg("webAddressInvalid"))
    .refine((value) => value === "" || value.length >= 3, msg("webAddressInvalid")),
  media: z.array(
    z.object({
      id: z.string(),
      mediaId: z.string(),
      kind: z.enum(["image", "video"]),
      url: z.string(),
      posterMediaId: z.string().nullable(),
      posterUrl: z.string().nullable(),
      effectiveAltText: z.string(),
      /** The file's original name, which tells photos apart when they share a description. */
      filename: z.string(),
      altText: z.string().max(500),
      caption: z.string().nullable(),
      width: z.number().nullable(),
      height: z.number().nullable(),
      durationMs: z.number().nullable(),
      isPrimary: z.boolean(),
      sortOrder: z.number().int().nonnegative(),
      status: z.enum(["ready", "trashed"]),
    }),
  ).max(250, msg("mediaLimit")),
  attributes: z
    .array(
      z.object({
        attributeId: z.string().min(1, msg("chooseAttribute")),
        value: z.string().min(1, msg("attributeNeedsValue")),
      }),
    )
    .optional(),
  additionalInfo: z
    .array(
      z.object({
        id: z.string(),
        title: z.string().min(1, msg("sectionTitleRequired")),
        content: z.string().min(10, msg("sectionContentShort")),
      }),
    )
    .optional(),
  slugEdited: z.boolean().optional(),
  /** A changed URL handle: false stops the old address redirecting to the new one (on by default, like Shopify). */
  keepOldAddress: z.boolean().optional(),
  /** The product has options: its variants carry the prices (and their own checks). */
  variantPriced: z.boolean().optional(),
  /** What the SKUs are: all physical, all digital, all services, or set per variant. */
  fulfillmentKind: z.enum(["physical", "digital", "service", "mixed"]),
  // Wave B product extras. Digital files and licence keys are their own
  // resources on a saved product (the Digital delivery card); the product
  // fields are the gift-card switch and the warranty policy.
  /** Gift-card product: every SKU is a denomination, delivered digitally, never discounted. */
  isGiftCard: z.boolean(),
  /** The product's warranty policy (wrp_…), or null for none. */
  warrantyPolicyId: z.string().nullable(),
  /** The product's brand (brd_…), or null for none. */
  brandId: z.string().nullable(),
  /** Buyer inputs the product page asks for, in order (each checked in its dialog). */
  customizationSchema: z.array(z.custom<BuyerInputDraft>()).max(CUSTOMIZATION_LIMITS.fields, {
    error: () => translate(productMessages, "buyerInputsFull", { max: CUSTOMIZATION_LIMITS.fields }),
  }),
}).superRefine((data, ctx) => {
  // A saved product keeps its web address: clearing it is a mistake, not "make one up".
  if (data.id && !data.slug) {
    ctx.addIssue({ code: "custom", message: translate(productMessages, "webAddressInvalid"), path: ["slug"] });
  }
  // Customers can't buy a product without a price, and feeds reject it.
  if (data.isActive && !data.variantPriced && (data.price ?? 0) <= 0) {
    const key = data.price === null ? "priceRequired" : "priceAboveZero";
    ctx.addIssue({ code: "custom", message: translate(productMessages, key), path: ["price"] });
  }
  if (data.compareAtProblem) {
    const key = ({ notHigher: "compareAtNotHigher", invalid: "issueNotANumber", notWhole: "issuePriceWhole" } as const)[data.compareAtProblem];
    ctx.addIssue({ code: "custom", message: translate(productMessages, key), path: ["compareAtProblem"] });
  }
  if (data.discountType === "flat" && (data.discountAmount ?? 0) > (data.price ?? 0)) {
    ctx.addIssue({ code: "custom", message: translate(productMessages, "issueDiscountOverPrice"), path: ["discountAmount"] });
  }
  if (data.discountType === "percentage" && (data.discountPercentage ?? 0) > 100) {
    ctx.addIssue({
      code: "custom",
      message: translate(productMessages, "issuePercentRange"),
      path: ["discountPercentage"],
    });
  }
  const associationIds = new Set<string>();
  const mediaIds = new Set<string>();
  data.media.forEach((item, index) => {
    if (associationIds.has(item.id)) {
      ctx.addIssue({ code: "custom", path: ["media", index, "id"], message: translate(productMessages, "mediaDuplicate") });
    }
    if (mediaIds.has(item.mediaId)) {
      ctx.addIssue({ code: "custom", path: ["media", index, "mediaId"], message: translate(productMessages, "mediaDuplicate") });
    }
    associationIds.add(item.id);
    mediaIds.add(item.mediaId);
  });
  if (data.media.length > 0 && data.media.filter((item) => item.isPrimary).length !== 1) {
    ctx.addIssue({ code: "custom", path: ["media"], message: translate(productMessages, "chooseMainMedia") });
  }
});

export type ProductFormValues = z.infer<typeof productFormSchema>;

export interface ProductMediaItem {
  id: string;
  mediaId: string;
  kind: "image" | "video";
  url: string;
  posterMediaId: string | null;
  posterUrl: string | null;
  effectiveAltText: string;
  filename: string;
  altText: string;
  caption: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  isPrimary: boolean;
  sortOrder: number;
  status: "ready" | "trashed";
}
