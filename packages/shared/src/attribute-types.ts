// What an attribute can be, without the schemas that check one (catalog-attributes.ts):
// the attribute screens read these, and load no validator.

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
