// src/modules/collections/collections.validation.ts
import { nameSchema } from "@scalius/shared/name";
import { z } from "zod";
import {
    isValidResourceCanonicalPath,
    normalizeCanonicalPathInput,
} from "@scalius/shared/seo-canonical";
import { templateAssignmentSchema } from "@scalius/shared/catalog-tree";
import { COLLECTION_CONFIG_ID_LIMIT } from "./collection-config";
import { HANDLE_MAX_LENGTH, HANDLE_MIN_LENGTH, HANDLE_PATTERN } from "@scalius/shared/handle-rules";

const nullableText = (max: number) =>
    z.string().trim().max(max).nullable().transform((value) => value || null).optional();

const optionalNullableText = (max: number) =>
    z.string().trim().max(max).nullable().transform((value) => value || null).optional();

const canonicalPathSchema = z
    .string()
    .nullable()
    .optional()
    .transform((value) => normalizeCanonicalPathInput(value))
    .refine((value) => value === null || isValidResourceCanonicalPath("collection", value), {
        message: "Canonical path must be a collection route such as /collections/col_1.",
    });
const canonicalPathUpdateSchema = z
    .string()
    .nullable()
    .optional()
    .transform((value) => value === undefined ? undefined : normalizeCanonicalPathInput(value))
    .refine(
        (value) =>
            value === undefined ||
            value === null ||
            isValidResourceCanonicalPath("collection", value),
        {
            message:
                "Canonical path must be a collection route such as /collections/col_1.",
        },
    );

/**
 * A collection's handle (migration 0170): what templates and apps name it by
 * (`@collection:<handle>`). Omitted on create: derived from the name.
 */
const collectionHandleSchema = z.string().trim().min(HANDLE_MIN_LENGTH).max(HANDLE_MAX_LENGTH)
    .regex(HANDLE_PATTERN, "Use lower-case letters, digits and single dashes.")
    .describe("The collection's handle: lower-case letters, digits and single dashes, unique in the store (trash included). Omit on create to derive it from the name.");

/** Omitted keeps the current value (the theme's default listing on create). */
const listingTemplateSchema = templateAssignmentSchema.optional()
    .describe("A listing template id from the theme, or null for the theme's default collection listing.");

// Ids are opaque; an active collection's products must exist (collections.service).
const productIdSchema = z.string().trim().min(1).max(180);

const collectionConfigSchema = z.object({
    source: z.enum(["manual", "dynamic"]),
    categoryIds: z.array(z.string().trim().min(1).max(180)).max(COLLECTION_CONFIG_ID_LIMIT).optional().default([]),
    productIds: z.array(productIdSchema).max(COLLECTION_CONFIG_ID_LIMIT).optional().default([]),
    featuredProductId: z.string().trim().max(180).optional(),
    maxProducts: z.number().int().min(1).max(24).optional().default(8),
    title: z.string().trim().max(120).optional(),
    subtitle: z.string().trim().max(240).optional(),
});
const collectionConfigUpdateSchema = z.object({
    source: z.enum(["manual", "dynamic"]).optional(),
    categoryIds: z.array(z.string().trim().min(1).max(180)).max(COLLECTION_CONFIG_ID_LIMIT).optional(),
    productIds: z.array(productIdSchema).max(COLLECTION_CONFIG_ID_LIMIT).optional(),
    featuredProductId: z.string().trim().max(180).optional(),
    maxProducts: z.number().int().min(1).max(24).optional(),
    title: z.string().trim().max(120).optional(),
    subtitle: z.string().trim().max(240).optional(),
});

function validatePublishReadiness(
    value: { isActive?: boolean; config?: z.infer<typeof collectionConfigSchema> },
    ctx: z.RefinementCtx,
) {
    if (!value.isActive || !value.config) return;
    if (value.config.source === "manual" && value.config.productIds.length === 0) {
        ctx.addIssue({
            code: "custom",
            path: ["config", "productIds"],
            message: "Add at least one product before publishing a manual collection.",
        });
    }
    if (value.config.source === "dynamic" && value.config.categoryIds.length === 0) {
        ctx.addIssue({
            code: "custom",
            path: ["config", "categoryIds"],
            message: "Select at least one category before publishing a dynamic collection.",
        });
    }
}

export const createCollectionSchema = z.object({
    name: nameSchema,
    slug: collectionHandleSchema.optional(),
    description: nullableText(100_000),
    content: nullableText(100_000),
    presentation: z.enum(["grid", "carousel"]),
    isActive: z.boolean(),
    canonicalPath: canonicalPathSchema,
    noIndex: z.boolean().optional().default(false),
    excludeFromSitemap: z.boolean().optional().default(false),
    metaTitle: nullableText(70),
    metaDescription: nullableText(200),
    config: collectionConfigSchema,
    listingTemplate: listingTemplateSchema,
}).superRefine(validatePublishReadiness);

export const updateCollectionSchema = z.object({
    expectedVersion: z.number().int().min(1),
    name: nameSchema.optional(),
    slug: collectionHandleSchema.optional(),
    description: optionalNullableText(100_000),
    content: optionalNullableText(100_000),
    presentation: z.enum(["grid", "carousel"]).optional(),
    isActive: z.boolean().optional(),
    canonicalPath: canonicalPathUpdateSchema,
    noIndex: z.boolean().optional(),
    excludeFromSitemap: z.boolean().optional(),
    metaTitle: optionalNullableText(70),
    metaDescription: optionalNullableText(200),
    config: collectionConfigUpdateSchema.optional(),
    listingTemplate: listingTemplateSchema,
});

const productIdListSchema = z.array(productIdSchema).max(COLLECTION_CONFIG_ID_LIMIT);

/** Add or remove products in a manual collection without resending the whole collection. */
export const updateCollectionProductsSchema = z.object({
    expectedVersion: z.number().int().min(1),
    add: productIdListSchema.optional().default([]),
    remove: productIdListSchema.optional().default([]),
});

export type CreateCollectionInput = z.infer<typeof createCollectionSchema>;
export type UpdateCollectionProductsInput = z.infer<typeof updateCollectionProductsSchema>;
export type UpdateCollectionInput = z.infer<typeof updateCollectionSchema>;
