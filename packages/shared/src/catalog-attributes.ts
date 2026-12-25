/**
 * Typed spec attributes (migration 0090): value types, facet widgets, units,
 * normalised values and the facet-projection keys.
 *
 * Storage (`product_attribute_values`), enforced by triggers:
 * - `text`: display `value` only; its facet key is the normalised text.
 * - `enum`: `value_id` names one of the attribute's `attribute_values`.
 * - `number`: `value_number` plus the display `value` (with the unit).
 * - `boolean`: `value_number` 0 or 1.
 */
import { z } from "zod";
import { normalizeProductOptionIdentity } from "./product-options";
import { OPTION_FACET_KEY_PREFIX } from "./catalog-filter-keys";
import { DEFAULT_STORE_REGION } from "./locale-format";
import { numberStyle, readNumber, type NumberStyle } from "./number-text";

export const ATTRIBUTE_VALUE_TYPES = ["text", "number", "boolean", "enum"] as const;
export type AttributeValueType = (typeof ATTRIBUTE_VALUE_TYPES)[number];

/** Listing filter widgets: checkboxes, a numeric range, colour swatches, a searchable list. */
export const ATTRIBUTE_FACET_DISPLAYS = ["checkbox", "range", "swatch", "search_list"] as const;
export type AttributeFacetDisplay = (typeof ATTRIBUTE_FACET_DISPLAYS)[number];

export const ATTRIBUTE_UNIT_MAX_LENGTH = 16;
export const ATTRIBUTE_VALUE_MAX_LENGTH = 200;
export const ATTRIBUTE_GROUP_NAME_MAX_LENGTH = 80;

/** `range` needs numbers and `swatch` needs enum values with colours (the database CHECK). */
export function isAttributeFacetDisplayAllowed(type: AttributeValueType, display: AttributeFacetDisplay): boolean {
  if (display === "range") return type === "number";
  if (display === "swatch") return type === "enum";
  return true;
}

export function defaultAttributeFacetDisplay(type: AttributeValueType): AttributeFacetDisplay {
  return type === "number" ? "range" : "checkbox";
}

/** The identity of a text or enum value: trimmed and lowercased, like option values. */
export function normalizeAttributeValue(value: string): string {
  return normalizeProductOptionIdentity(value);
}

export const attributeUnitSchema = z.string().trim().min(1).max(ATTRIBUTE_UNIT_MAX_LENGTH).nullable();

export const attributeDefinitionSchema = z.object({
  valueType: z.enum(ATTRIBUTE_VALUE_TYPES),
  unit: attributeUnitSchema,
  facetDisplay: z.enum(ATTRIBUTE_FACET_DISPLAYS),
  keySpec: z.boolean(),
  highlight: z.boolean(),
  sortOrder: z.number().int().min(0).max(10_000),
}).strict().superRefine((definition, context) => {
  if (!isAttributeFacetDisplayAllowed(definition.valueType, definition.facetDisplay)) {
    context.addIssue({
      code: "custom",
      path: ["facetDisplay"],
      message: `A ${definition.facetDisplay} filter does not suit ${definition.valueType} values.`,
    });
  }
  if (definition.unit !== null && definition.valueType !== "number") {
    context.addIssue({ code: "custom", path: ["unit"], message: "Only number attributes have a unit." });
  }
});
export type AttributeDefinition = z.infer<typeof attributeDefinitionSchema>;

/**
 * The canonical text of a number value: no exponent, no trailing zeros, at
 * most 6 decimals, rounded half away from zero (15.60 -> "15.6", 1e3 ->
 * "1000"). Used as the facet value key and in the display text. Its SQL twin
 * (core `canonicalAttributeNumberSql`) takes the same double steps and integer
 * digits, so both agree exactly over the whole range (|value| < 1e12).
 */
export function canonicalAttributeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new RangeError("Attribute numbers must be finite.");
  // The whole part and the fraction left over are exact doubles; only the
  // fraction (below 1) is scaled, so a large number gains no stray digits.
  const absolute = Math.abs(value);
  const whole = Math.floor(absolute);
  const millionths = Math.floor((absolute - whole) * 1e6 + 0.5);
  const million = BigInt(1_000_000);
  // The magnitude in millionths, exact (up to 1e18, past 2^53, so BigInt); a fraction rounding to a million carries.
  const magnitude = BigInt(whole) * million + BigInt(millionths);
  const fraction = magnitude % million;
  const sign = value < 0 && magnitude > BigInt(0) ? "-" : "";
  const decimals = fraction === BigInt(0) ? "" : `.${String(fraction).padStart(6, "0").replace(/0+$/, "")}`;
  return `${sign}${magnitude / million}${decimals}`;
}

/**
 * What marks in a specification's number mean in a store: a point is always
 * the decimal mark, because a stored value ("1.125 kg") is shown and sent back
 * as it is; a comma means what it means in the store's country.
 */
export function attributeNumberStyle(country: string | null): NumberStyle {
  return { point: "decimal", comma: numberStyle("en", country ?? DEFAULT_STORE_REGION).comma };
}

/**
 * The number in a specification's text, or null when it is not one, or could be
 * two. `style`: the store's for what a person typed (`attributeNumberStyle`),
 * `POINT_DECIMAL` for stored text and links.
 */
export function parseAttributeNumber(input: string, style: NumberStyle): number | null {
  const value = readNumber(input, style);
  return value !== null && Math.abs(value) < 1e12 ? value : null;
}

/** The stored columns of one product attribute value. */
export type TypedAttributeValue =
  | { type: "text"; value: string; valueId: null; valueNumber: null }
  | { type: "enum"; value: string; valueId: string; valueNumber: null }
  | { type: "number"; value: string; valueId: null; valueNumber: number }
  | { type: "boolean"; value: string; valueId: null; valueNumber: 0 | 1 };

/** The facet projection key and label of a typed value (`product_facet_values`). */
export function attributeFacetValueKey(value: TypedAttributeValue): string {
  switch (value.type) {
    case "text": return normalizeAttributeValue(value.value);
    case "enum": return value.valueId;
    case "number": return canonicalAttributeNumber(value.valueNumber);
    case "boolean": return String(value.valueNumber);
  }
}

export {
  FACET_FILTER_KEY_MAX_LENGTH,
  FACET_FILTER_KEY_PATTERN,
  FACET_RANGE_KEY_PATTERN,
  LISTING_FILTER_KEY_PATTERN,
  OPTION_FACET_KEY_PREFIX,
} from "./catalog-filter-keys";

/** The facet key of a merchant option axis ("Screen size" -> "option.screen-size"). */
export function optionFacetKey(axisName: string): string {
  return `${OPTION_FACET_KEY_PREFIX}${normalizeProductOptionIdentity(axisName).replaceAll(" ", "-")}`;
}
