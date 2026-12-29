// src/modules/categories/categories.validation.ts
import { nameSchema } from "@scalius/shared/name";
import { z } from "zod";
import {
    isValidResourceCanonicalPath,
    normalizeCanonicalPathInput,
} from "@scalius/shared/seo-canonical";
import { isCatalogDiscoveryImageSource } from "@scalius/shared/catalog-discovery-media";
import { categoryStatusSchema } from "@scalius/shared/category-publication";
import { layoutChoiceSchema } from "@scalius/shared/catalog-tree";

export const CATEGORY_BATCH_LIMIT = 90;

const nullableText = (max: number) =>
    z.string().trim().max(max).nullable().transform((value) => value || null);

const canonicalPathSchema = z
    .string()
    .nullable()
    .optional()
    .transform((value) => normalizeCanonicalPathInput(value))
    .refine((value) => value === null || isValidResourceCanonicalPath("category", value), {
        message: "Canonical path must be a category route such as /categories/summer-shoes.",
    });

const imageSchema = z
    .object({
        id: z.string().trim().min(1).max(180),
        url: z.string().trim().max(2048).refine(isCatalogDiscoveryImageSource, {
            message: "Category image must be a relative path or an absolute HTTP(S) URL.",
        }),
        filename: z.string().trim().min(1).max(255),
        size: z.number().int().min(0).max(100_000_000),
        /** The file's upload time as Files returns it; not stored. */
        createdAt: z.iso.datetime({ offset: true }).optional(),
    })
    .nullable();

const categorySchema = z.object({
    name: nameSchema,
    description: nullableText(100_000),
    content: nullableText(100_000).optional(),
    slug: z
        .string()
        .trim()
        .min(3)
        .max(100)
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Invalid slug format"),
    metaTitle: nullableText(70),
    metaDescription: nullableText(200),
    canonicalPath: canonicalPathSchema,
    /** An edit that omits either keeps it; a create starts with both off. */
    noIndex: z.boolean().optional(),
    excludeFromSitemap: z.boolean().optional(),
    image: imageSchema,
});

function requireCanonicalCategoryHandle(
    value: { slug?: string; canonicalPath?: string | null },
    context: z.RefinementCtx,
): void {
    if (value.canonicalPath !== null && (value.slug === undefined || value.canonicalPath !== `/categories/${value.slug}`)) {
        context.addIssue({
            code: "custom",
            path: ["canonicalPath"],
            message: "Canonical path must use this category's current slug until URL aliases are supported.",
        });
    }
}

const expectedRevisionSchema = z.number().int().min(1);

/** The category this one sits under; null puts it at the top level. */
export const categoryParentIdSchema = z.string().trim().min(1).max(180).nullable()
    .describe("The parent category's id, or null for a top-level category. The tree has at most four levels.");

/**
 * Tree placement and layouts on create and edit. Omitted keeps the current
 * value (a top-level category and the theme's layouts on create).
 */
const categoryPlacementFields = {
    parentId: categoryParentIdSchema.optional(),
    layout: layoutChoiceSchema.optional()
        .describe("The layout its listing uses: an id from dashboard.theme.layouts_list, or null for the theme's default."),
    productLayout: layoutChoiceSchema.optional()
        .describe("The layout the products in it use, sub-categories included, unless a product or a nearer category names one: an id from dashboard.theme.layouts_list, \"default\" for the theme's own, or null for none."),
};

export const categoryRevisionClaimSchema = z.object({
    id: z.string().trim().min(1).max(180),
    expectedRevision: expectedRevisionSchema,
});

/** On create an empty field may be omitted: a category needs no image, description or search text to exist. */
const omittedAsNull = <T extends z.ZodType>(schema: T) =>
    schema.optional().transform((value) => value ?? null);

export const createCategorySchema = categorySchema.extend({
    noIndex: z.boolean().optional().default(false),
    excludeFromSitemap: z.boolean().optional().default(false),
    ...categoryPlacementFields,
    image: omittedAsNull(imageSchema),
    description: omittedAsNull(categorySchema.shape.description),
    metaTitle: omittedAsNull(categorySchema.shape.metaTitle),
    metaDescription: omittedAsNull(categorySchema.shape.metaDescription),
    slug: categorySchema.shape.slug.optional()
        .describe("Omit to derive the web address from the name; a taken one gets a -2, -3… suffix."),
    status: categoryStatusSchema.optional().default("draft"),
}).superRefine(requireCanonicalCategoryHandle);
export const updateCategorySchema = categorySchema.extend({
    ...categoryPlacementFields,
    expectedRevision: expectedRevisionSchema,
    status: categoryStatusSchema,
}).superRefine(requireCanonicalCategoryHandle);
export const updateCategoryStatusSchema = z.object({
    expectedRevision: expectedRevisionSchema,
    status: categoryStatusSchema,
});

export const moveCategorySchema = z.object({
    expectedRevision: expectedRevisionSchema,
    parentId: categoryParentIdSchema,
});

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type UpdateCategoryStatusInput = z.infer<typeof updateCategoryStatusSchema>;
export type CategoryRevisionClaim = z.infer<typeof categoryRevisionClaimSchema>;
export type MoveCategoryInput = z.infer<typeof moveCategorySchema>;
