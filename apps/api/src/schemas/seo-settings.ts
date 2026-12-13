// The store's SEO settings on the wire: the dashboard's editor
// (`dashboard.seo.settings_*`, routes/admin/settings/site.ts) and the stable
// app API's `seo_settings.*` (routes/admin/resources-seo.ts) share these
// shapes and bounds, so both surfaces read and write one document.
import { z } from "@hono/zod-openapi";
import type { getSeoSettings } from "@scalius/core/modules/settings";
import {
  SEO_RETURN_POLICY_CATEGORIES,
  SEO_RETURN_POLICY_FEES,
  SEO_RETURN_POLICY_METHODS,
  isValidSeoReturnPolicyUrl,
} from "@scalius/shared/seo-return-policy";
import { isPublicMediaUrl } from "@scalius/shared/platform-config";

const revisionSchema = z.number().int().nonnegative();

export const SEO_HOMEPAGE_TITLE_MAX_LENGTH = 200;
export const SEO_META_DESCRIPTION_MAX_LENGTH = 1_000;
export const SEO_SOCIAL_IMAGE_MAX_LENGTH = 2_048;
export const SEO_FEED_TITLE_MAX_LENGTH = 200;
export const SEO_FEED_DESCRIPTION_MAX_LENGTH = 2_000;
export const SEO_POLICY_URL_MAX_LENGTH = 2_048;

export function projectSeoSettings(
  settings: Awaited<ReturnType<typeof getSeoSettings>>,
): Awaited<ReturnType<typeof getSeoSettings>> {
  return {
    ...settings,
    homepageTitle: settings.homepageTitle.slice(0, SEO_HOMEPAGE_TITLE_MAX_LENGTH),
    homepageMetaDescription: settings.homepageMetaDescription.slice(
      0,
      SEO_META_DESCRIPTION_MAX_LENGTH,
    ),
    discovery: {
      feeds: {
        ...settings.discovery.feeds,
        title: settings.discovery.feeds.title.slice(0, SEO_FEED_TITLE_MAX_LENGTH),
        description: settings.discovery.feeds.description.slice(
          0,
          SEO_FEED_DESCRIPTION_MAX_LENGTH,
        ),
      },
    },
    returnPolicy: {
      ...settings.returnPolicy,
      policyUrl: settings.returnPolicy.policyUrl.slice(
        0,
        SEO_POLICY_URL_MAX_LENGTH,
      ),
    },
  };
}

export const seoSettingsSchema = z.object({
  revision: revisionSchema,
  homepageTitle: z.string().max(SEO_HOMEPAGE_TITLE_MAX_LENGTH),
  homepageMetaDescription: z.string().max(SEO_META_DESCRIPTION_MAX_LENGTH),
  socialImage: z.string().max(SEO_SOCIAL_IMAGE_MAX_LENGTH),
  discovery: z.object({
    feeds: z.object({
      productCatalogEnabled: z.boolean(),
      includeUnavailableProducts: z.boolean(),
      variantStrategy: z.enum(["products", "variants"]),
      title: z.string().max(SEO_FEED_TITLE_MAX_LENGTH),
      description: z.string().max(SEO_FEED_DESCRIPTION_MAX_LENGTH),
    }),
  }),
  returnPolicy: z.object({
    enabled: z.boolean(),
    country: z.string(),
    category: z.enum(SEO_RETURN_POLICY_CATEGORIES),
    returnWindowDays: z.number().int().min(1).max(365).nullable(),
    returnFees: z.enum(SEO_RETURN_POLICY_FEES),
    returnMethod: z.enum(SEO_RETURN_POLICY_METHODS),
    policyUrl: z.string().max(SEO_POLICY_URL_MAX_LENGTH),
  }),
});

export const saveSeoDiscoverySchema = z.object({
  feeds: seoSettingsSchema.shape.discovery.shape.feeds.partial().optional(),
});

/** Blank, or an absolute https URL without credentials (the media library's CDN URL). */
function isValidSocialImageUrl(value: string): boolean {
  if (value === "") return true;
  return value.trim() === value && isPublicMediaUrl(value);
}

export const saveSeoReturnPolicySchema = z.object({
  enabled: z.boolean().optional(),
  country: z
    .string()
    .regex(/^[A-Za-z]{2}$/, "Use a two-letter ISO country code")
    .optional(),
  category: z.enum(SEO_RETURN_POLICY_CATEGORIES).optional(),
  returnWindowDays: z.number().int().min(1).max(365).nullable().optional(),
  returnFees: z.enum(SEO_RETURN_POLICY_FEES).optional(),
  returnMethod: z.enum(SEO_RETURN_POLICY_METHODS).optional(),
  policyUrl: z
    .string()
    .max(SEO_POLICY_URL_MAX_LENGTH)
    .refine(
      (value) => isValidSeoReturnPolicyUrl(value),
      "Choose one of your store's pages.",
    )
    .optional(),
});

export const saveSeoSchema = z.object({
  expectedRevision: revisionSchema,
  homepageTitle: z.string().max(SEO_HOMEPAGE_TITLE_MAX_LENGTH).optional(),
  homepageMetaDescription: z
    .string()
    .max(SEO_META_DESCRIPTION_MAX_LENGTH)
    .optional(),
  socialImage: z
    .string()
    .max(SEO_SOCIAL_IMAGE_MAX_LENGTH)
    .refine(
      isValidSocialImageUrl,
      "Choose the social sharing image from Files.",
    )
    .optional(),
  discovery: saveSeoDiscoverySchema.optional(),
  returnPolicy: saveSeoReturnPolicySchema.optional(),
});