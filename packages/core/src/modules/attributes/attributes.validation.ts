// src/modules/attributes/attributes.validation.ts
// Zod schemas of the attribute page's own operations (browser-safe).

import { z } from "zod";
import {
    ATTRIBUTE_FACET_DISPLAYS,
    ATTRIBUTE_UNIT_MAX_LENGTH,
    ATTRIBUTE_VALUE_TYPES,
    isAttributeFacetDisplayAllowed,
} from "@scalius/shared/catalog-attributes";

/**
 * Listing query keys the storefront owns. An attribute slug is its facet's
 * query key, so these can never be attribute slugs (`brand` is the brand
 * entity's facet). A derived handle skips them (`brand-2`).
 */
export const RESERVED_ATTRIBUTE_SLUGS = [
    "brand",
    "category",
    "search",
    "q",
    "page",
    "limit",
    "sort",
    "ids",
] as const;

export function isReservedAttributeSlug(slug: string): boolean {
    return (RESERVED_ATTRIBUTE_SLUGS as readonly string[]).includes(slug.trim().toLowerCase());
}

/** Ids per request body (the D1 enrichment bound). */
export const MAX_ATTRIBUTE_REQUEST_IDS = 90;
export const ATTRIBUTE_SORT_ORDER_MAX = 10_000;

const existingAttributeValueSchema = z.string().refine(
    (value) => value.trim().length > 0 && value.trim().length <= 100,
    "Value must be between 1 and 100 characters",
);

const attributeValueSchema = z
    .string()
    .trim()
    .min(1, "Value is required")
    .max(100, "Value must be at most 100 characters long");

const sortOrderSchema = z.number().int().min(0).max(ATTRIBUTE_SORT_ORDER_MAX);
const attributeUnitInputSchema = z.string().trim().min(1).max(ATTRIBUTE_UNIT_MAX_LENGTH).nullable();
const valueTypeSchema = z.enum(ATTRIBUTE_VALUE_TYPES);
const facetDisplaySchema = z.enum(ATTRIBUTE_FACET_DISPLAYS);

export const bulkActionSchema = z.object({
    ids: z.array(z.string().trim().min(1)).min(1, "No IDs provided").max(90, "Select at most 90 attributes"),
    permanent: z.boolean().default(false)
});

export const bulkRestoreSchema = bulkActionSchema.omit({ permanent: true });

export const updateValueSchema = z.object({
    oldValue: existingAttributeValueSchema,
    newValue: attributeValueSchema,
});

export const deleteValueSchema = z.object({
    value: existingAttributeValueSchema
});

// ── Attribute groups ──

export const reorderAttributeGroupsSchema = z.object({
    items: z.array(z.object({
        groupId: z.string().trim().min(1).max(80),
        sortOrder: sortOrderSchema,
    }).strict()).min(1).max(MAX_ATTRIBUTE_REQUEST_IDS),
}).strict();

// ── Type conversion ──

export const convertAttributeTypeSchema = z.object({
    valueType: valueTypeSchema,
    facetDisplay: facetDisplaySchema.optional(),
    unit: attributeUnitInputSchema.optional(),
    dryRun: z.boolean().default(false),
}).strict().superRefine((input, context) => {
    if (input.facetDisplay && !isAttributeFacetDisplayAllowed(input.valueType, input.facetDisplay)) {
        context.addIssue({
            code: "custom",
            path: ["facetDisplay"],
            message: `A ${input.facetDisplay} filter does not suit ${input.valueType} values.`,
        });
    }
    if (input.unit && input.valueType !== "number") {
        context.addIssue({ code: "custom", path: ["unit"], message: "Only number attributes have a unit." });
    }
});
