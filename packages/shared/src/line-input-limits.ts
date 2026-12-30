// What a product's buyer inputs may hold (./line-properties, ./line-date-input). Apart from the rules that read an answer,
// price it and judge its day: the form that declares the inputs needs the numbers alone.

export const CUSTOMIZATION_SCHEMA_VERSION = 1 as const;

export const CUSTOMIZATION_LIMITS = {
  fields: 10,
  keyPattern: /^[a-z0-9_]{1,40}$/,
  labelLength: 60,
  helpLength: 200,
  textMaxLength: 200,
  textareaMaxLength: 1_000,
  selectOptions: 20,
  optionValueLength: 60,
  optionLabelLength: 60,
  /** Largest surcharge per field or option, in minor units. */
  priceMinor: 10_000_000_000,
  /** Serialized schema bound; the `products` CHECK enforces the same number. */
  serializedLength: 4_096,
} as const;

/** Keys with this prefix carry gift-card recipient details (Wave B) and are reserved. */
export const RESERVED_PROPERTY_KEY_PREFIX = "_gc_";

export const DATE_INPUT_LIMITS = { noticeDays: 365, noticeHours: 720, maxDays: 730, times: 48 } as const;
