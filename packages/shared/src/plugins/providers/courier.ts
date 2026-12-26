// The courier port. A courier books a parcel for an order, reports where it
// is, and (optionally) quotes, cancels, finds a booking by the order number,
// pushes tracking through a webhook and reconciles cash on delivery.
//
// The platform inserts the local shipment row (status `creating`) before it
// calls `createShipment`, and passes that row's id as `idempotencyKey`: a
// retry after a lost answer reuses it, and a booking the courier made but
// never confirmed is found again with `findShipment` instead of booking
// twice. A call that may have reached the courier but gave no answer raises
// `ProviderError("retryable", …, { uncertain: true })`.
//
// The recipient is a postal address in the webhook representations' shape
// (`events-representations.ts`), with the store's place ids beside it. A
// courier that books by its own location ids (Pathao's city, zone and area)
// declares `locations` in its manifest entry: the platform reads those ids
// from the store's places (`externalIds.<key>`), refuses a booking that lacks
// a required one before anything is written, and passes them as
// `recipient.locationIds`. A courier's own booking choices (Pathao's delivery
// and item type) are options it declares (`bookingOptions`), passed in
// `options` by key; the parcel's weight and size are the platform's.

import { z } from "zod";
import {
  providerCountrySchema,
  providerCurrencySchema,
  providerDetailsSchema,
  providerHttpRequestSchema,
  providerIdempotencyKeySchema,
  providerMessageSchema,
  providerMinorSchema,
  providerReasonSchema,
  providerRefSchema,
  providerTextSchema,
} from "./common";
// The states themselves live beside the shipment machine (zod-free), so an
// app's code that reads them never carries this port's schemas.
import { COURIER_SHIPMENT_STATUSES } from "../../shipment-state";
import { SHIPMENT_DOCUMENT_MAX_BYTES } from "../../shipment-documents";

export const courierShipmentStatusSchema = z.enum(COURIER_SHIPMENT_STATUSES);
export type CourierShipmentStatus = z.infer<typeof courierShipmentStatusSchema>;

const text = (max: number) => z.string().max(max);

const places = (max: number) => z.object({ city: text(max).nullable(), zone: text(max).nullable(), area: text(max).nullable() }).strict();

/**
 * Where the parcel goes: the order's shipping address with the fields and
 * names of a webhook representation's postal address, plus the store's own
 * delivery places by id and by name: up to three levels whose meaning a
 * regional pack defines, each null where the store has none.
 */
export const courierRecipientSchema = z.object({
  name: text(200),
  phone: text(40),
  company: text(200).nullable(),
  line1: text(1000).nullable(),
  line2: text(1000).nullable(),
  dependentLocality: text(200).nullable(),
  locality: text(200).nullable(),
  adminArea: text(200).nullable(),
  postalCode: text(40).nullable(),
  /** ISO 3166-1 alpha-2. */
  countryCode: providerCountrySchema.nullable(),
  /** The store's delivery place ids. */
  placeIds: places(128),
  /** The same places by name, for couriers that take text. */
  placeNames: places(200),
  /**
   * The courier's own ids of the recipient's city, zone and area, read from
   * the store's places (`externalIds.<key>` of the courier's declared
   * `locations`). Present only for a courier that declares `locations`.
   */
  locationIds: places(128).optional(),
}).strict();
export type CourierRecipient = z.infer<typeof courierRecipientSchema>;

/** A booking option's key, as the courier declares it (`bookingOptions`). */
export const courierBookingOptionKeySchema = z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/, "Use camelCase: a lowercase letter, then at most 31 letters or digits.");
export const courierBookingOptionValueSchema = z.union([z.string().max(200), z.number().finite(), z.boolean()]);
export type CourierBookingOptionValue = z.infer<typeof courierBookingOptionValueSchema>;

/** The parcel: weight and outer size, null when the store does not know them. */
export const courierParcelSchema = z.object({
  weightGrams: z.number().min(0).max(1_000_000_000).nullable(),
  dimensionsCm: z.object({
    length: z.number().min(0).max(10_000),
    width: z.number().min(0).max(10_000),
    height: z.number().min(0).max(10_000),
  }).strict().nullable(),
}).strict();
export type CourierParcel = z.infer<typeof courierParcelSchema>;

/** The store's place a parcel leaves from. */
const courierOriginSchema = z.object({ locationId: text(128), country: providerCountrySchema, postalCode: text(40).nullable() }).strict();

/** The facts of a line a courier may not do without for a parcel abroad (`customs.required` in its manifest entry). */
export const COURIER_CUSTOMS_FACTS = ["code", "originCountry", "description", "weightGrams"] as const;

/** What customs asks about a parcel that leaves the country it is sent from. */
export const courierCustomsSchema = z.object({
  origin: courierOriginSchema,
  /** What this parcel holds, a line of the order each. A fact is null when the merchant gave none. */
  lines: z.array(z.object({
    orderItemId: text(128),
    sku: text(200).nullable(),
    /** The line's name as the buyer saw it, in the order's language. */
    title: text(500),
    /** The SKU's own words for customs, in English. */
    description: text(100).nullable(),
    /** The customs tariff (HS) code: 6 to 14 digits. */
    code: z.string().regex(/^\d{6,14}$/).nullable(),
    /** Where the goods were made (ISO 3166-1 alpha-2), which may not be where the parcel leaves from. */
    originCountry: providerCountrySchema.nullable(),
    quantity: z.number().int().min(1).max(1_000_000),
    /** One unit's weight. */
    weightGrams: z.number().min(0).max(10_000_000).nullable(),
    /** What the buyer pays for all these units, after discounts and without tax, in minor units of the booking's `currency`. */
    valueMinor: providerMinorSchema,
  }).strict()).max(500),
  /** What the buyer pays for the order's delivery, without tax, in minor units of the booking's `currency`: the same on every parcel of the order. */
  shippingMinor: providerMinorSchema,
}).strict();
/** A courier's `customs` in its manifest entry. */
export interface CourierCustomsRequirement { required: ReadonlyArray<(typeof COURIER_CUSTOMS_FACTS)[number]> }
export type CourierCustoms = z.infer<typeof courierCustomsSchema>;

export const courierShipmentInputSchema = z.object({
  /** The local shipment id: stable across retries of this booking. */
  idempotencyKey: providerIdempotencyKeySchema,
  /**
   * This booking's reference, for machines: record it as your merchant order id
   * or invoice, as it is. It is the order's id, unique per booking (a later one
   * of the order adds a code), and what `findShipment` asks for and a push echoes.
   */
  orderId: providerRefSchema,
  /** The number staff and the buyer call the order by (1001 is read "#1001"): put it where a person reads it, a label or the rider's note. */
  orderNumber: z.number().int().positive().nullable().optional(),
  recipient: courierRecipientSchema,
  /** Cash the courier collects on delivery, in minor units of `currency` (0 for prepaid). */
  codAmountMinor: providerMinorSchema,
  currency: providerCurrencySchema,
  /** The currency's decimal places, for couriers that take major units. */
  decimalPlaces: z.number().int().min(0).max(4),
  note: text(1000).nullable(),
  itemCount: z.number().int().min(1).max(1_000_000).nullable(),
  itemDescription: text(500).nullable(),
  /** What this parcel holds: the units of the order still to ship. */
  parcel: courierParcelSchema,
  /** Only for a courier whose manifest entry declares `customs`, and only for a parcel that leaves the country it is sent from. */
  customs: courierCustomsSchema.optional(),
  /** The `service` of your rate the buyer chose at checkout (`rates`); null when the order's delivery option was not priced by you. */
  service: text(128).nullable().optional(),
  /**
   * Staff choices for the courier's own booking options, by the keys its
   * manifest entry declares (`bookingOptions`): only declared keys, each with
   * a value of its declared kind. Empty when staff chose none; the courier
   * then uses its own defaults.
   */
  options: z.record(courierBookingOptionKeySchema, courierBookingOptionValueSchema)
    .refine((options) => Object.keys(options).length <= 10, "At most 10 options."),
}).strict();
export type CourierShipmentInput = z.infer<typeof courierShipmentInputSchema>;

const https = (value: string) => value.startsWith("https://") && !/^https:\/\/[^/?#]*@/.test(value);
/** Base64 of what begins with `%PDF-`; its lines may be broken. */
const PDF_BASE64 = /^\s*JVBERi[0-3][A-Za-z0-9+/\s]*(?:=\s*){0,2}$/;
const withinPaperLimit = (value: string) => Math.floor(value.replace(/[\s=]+/g, "").length * 3 / 4) <= SHIPMENT_DOCUMENT_MAX_BYTES;

const LABEL_RULE = "Answer { url }, an https address of at most 2048 characters without a user name or password, { pdfBase64 }, the base64 of a PDF of at most 1 MiB, or null.";

/** What a label must be for the store to use it. A store books the parcel whatever its label is, and says that it is missing (`salvage.ts`). */
const courierLabelSchema = z.union([
  z.object({ url: z.string().url(LABEL_RULE).max(2048, LABEL_RULE).refine(https, LABEL_RULE) }).strict(),
  z.object({ pdfBase64: z.string().min(8, LABEL_RULE).max(1_450_000, LABEL_RULE).regex(PDF_BASE64, LABEL_RULE).refine(withinPaperLimit, LABEL_RULE) }).strict(),
], { error: LABEL_RULE });

/** A booking as the courier confirmed it. */
export const courierShipmentSchema = z.object({
  /** The courier's booking id (consignment id): what tracking asks about. */
  externalId: providerRefSchema,
  /** What the buyer tracks with, when it differs from `externalId`. */
  trackingId: providerRefSchema.nullable(),
  status: courierShipmentStatusSchema,
  /** The courier's own status text, kept for staff. */
  rawStatus: text(100),
  /** The delivery charge the courier quoted for this booking, in minor units of the order currency. */
  chargeMinor: providerMinorSchema.nullable(),
  /**
   * A printable label: an https URL the courier hosts, or a PDF of at most
   * 1 MiB (base64; line breaks are fine) the store keeps privately. One it
   * cannot keep is missing, and the parcel is booked. Ask the courier for it
   * in a request of its own, after the booking, and answer null when only the
   * label failed: raise here and staff must look for a parcel that is booked.
   */
  label: courierLabelSchema.nullable(),
  /** The courier's own booking facts kept with the shipment for staff (fee, invoice): never contact data or secrets. */
  details: providerDetailsSchema.optional(),
}).strict();
export type CourierShipment = z.infer<typeof courierShipmentSchema>;

export const courierTrackInputSchema = z.object({ externalId: providerRefSchema }).strict();
export type CourierTrackInput = z.infer<typeof courierTrackInputSchema>;

export const courierTrackingSchema = z.object({
  status: courierShipmentStatusSchema,
  /** The courier's own words, shown to staff beside the state (why a delivery failed). */
  rawStatus: text(100),
  /** When the courier recorded this state (ISO 8601). */
  updatedAt: z.string().datetime({ offset: true }),
  /** The courier's own tracking facts kept with the shipment for staff: never contact data or secrets. */
  details: providerDetailsSchema.optional(),
}).strict();
export type CourierTracking = z.infer<typeof courierTrackingSchema>;

export const courierFindInputSchema = z.object({ orderId: providerRefSchema }).strict();
/** Positive-only: `found: false` never means "not booked", only "not confirmed". */
export const courierFindSchema = z.discriminatedUnion("found", [
  z.object({
    found: z.literal(true),
    externalId: providerRefSchema.nullable(),
    tracking: courierTrackingSchema,
    /** What `createShipment` would have answered, so a booking whose answer was lost ends as complete as any other. */
    trackingId: providerRefSchema.nullable().optional(),
    chargeMinor: providerMinorSchema.nullable().optional(),
    label: courierLabelSchema.nullable().optional(),
  }).strict(),
  z.object({ found: z.literal(false), message: providerTextSchema }).strict(),
]);
export type CourierFind = z.infer<typeof courierFindSchema>;

export const courierCancelInputSchema = z.object({
  externalId: providerRefSchema,
  idempotencyKey: providerIdempotencyKeySchema,
  reason: text(300).nullable(),
}).strict();
/** The answer of an app built before `outcome`. */
const outcomeOf = (answer: unknown): unknown => answer !== null && typeof answer === "object" && "cancelled" in answer && !("outcome" in answer)
  ? (({ cancelled, ...rest }) => ({ outcome: cancelled === true ? "cancelled" : "refused", ...rest }))(answer as { cancelled: unknown })
  : answer;
export const courierCancelSchema = z.preprocess(outcomeOf, z.object({
  /**
   * `cancelled`: you will not carry it (already cancelled counts). The store
   * puts its units back on sale at once, so never answer it on a guess.
   * `refused`: it is still on its way, and its cash is still collected.
   * `requested`: you decide later, and say so by a push or in `trackShipment`.
   */
  outcome: z.enum(["cancelled", "refused", "requested"]),
  /** Your own words for staff: why not, or what happens next. */
  message: providerMessageSchema.optional(),
}).strict());
export type CourierCancel = z.infer<typeof courierCancelSchema>;

const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
/** Headers a courier's answer may carry (an integration secret it echoes): never cookies, a redirect or the content type. */
const REPLY_HEADER = z.string().regex(HEADER_NAME).refine(
  (name) => !/^(?:set-cookie|location|refresh|content-type|content-length|cache-control|content-security-policy|access-control-.*|transfer-encoding|connection)$/i.test(name),
  "The platform sets this header.",
);
type ReplyJson = string | number | boolean | null | ReplyJson[] | { [key: string]: ReplyJson };
// The lazy returns one union built once (a getter that builds a new one per
// call makes the sealed JSON Schema depend on what resolved it first: ui.ts).
const replyJsonUnion = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.lazy(() => replyJson)).max(20),
  z.record(z.string().max(64), z.lazy(() => replyJson)),
]);
const replyJson: z.ZodType<ReplyJson> = z.lazy(() => replyJsonUnion);

/**
 * The answer the courier expects (some check the status, a header or the
 * body). The platform sends it for a push it accepted, applied or not; it
 * stays JSON, uncached and without cookies. Absent: `200 { received: true }`.
 */
export const courierWebhookReplySchema = z.object({
  status: z.number().int().min(200).max(299),
  headers: z.record(REPLY_HEADER, z.string().max(1024)).refine((headers) => Object.keys(headers).length <= 8, "At most 8 headers.").optional(),
  body: z.record(z.string().max(64), replyJson).optional(),
}).strict();
export type CourierWebhookReply = z.infer<typeof courierWebhookReplySchema>;

/**
 * An authenticated tracking push, or why nothing applies. The platform
 * applies a push once: by the courier's own `eventId` when it sends one, else
 * by the shipment, state and time the push reports.
 *
 * - `update`: a new state of the shipment `externalId`. With `orderId` (the
 *   booking's reference, echoed), the platform refuses a push whose order
 *   differs from the shipment's, and binds the booking id to a shipment of
 *   that order whose booking the courier confirmed by lookup
 *   (`findShipment`) but whose id it never learned.
 * - `note`: facts about the shipment (a tracking message) without a state change.
 * - `ignored`: authentic but not about a shipment (an integration check).
 * - `invalid`: not authentic (401), or authentic but malformed when it
 *   carries `rejectStatus` (a 4xx the courier expects).
 */
export const courierWebhookSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("update"),
    eventId: providerRefSchema.optional(),
    externalId: providerRefSchema,
    orderId: providerRefSchema.optional(),
    tracking: courierTrackingSchema,
    reply: courierWebhookReplySchema.optional(),
  }).strict(),
  z.object({
    status: z.literal("note"),
    eventId: providerRefSchema,
    externalId: providerRefSchema,
    orderId: providerRefSchema.optional(),
    /** Merged into the shipment's details: never contact data or secrets. */
    details: providerDetailsSchema,
    reply: courierWebhookReplySchema.optional(),
  }).strict(),
  z.object({ status: z.literal("ignored"), reason: providerReasonSchema, reply: courierWebhookReplySchema.optional() }).strict(),
  z.object({
    status: z.literal("invalid"),
    reason: providerReasonSchema,
    /** A malformed push from an authenticated sender: the 4xx it gets instead of 401. */
    rejectStatus: z.number().int().min(400).max(499).optional(),
  }).strict(),
]);
export type CourierWebhook = z.infer<typeof courierWebhookSchema>;

/** Checkout rates disclose parcel and region facts only, never buyer contact or street data. */
export const courierRatesInputSchema = z.object({
  destination: z.object({
    country: providerCountrySchema,
    adminArea: text(128).nullable(),
    city: text(200).nullable(),
    postalCode: text(40).nullable(),
    placeIds: z.object({ city: text(128).nullable(), zone: text(128).nullable(), area: text(128).nullable() }).strict().optional(),
  }).strict(),
  origin: courierOriginSchema.nullable(),
  parcel: z.object({
    lines: z.array(z.object({
      variantId: text(128), quantity: z.number().int().min(1).max(1_000_000),
      weightGrams: z.number().min(0).max(10_000_000).nullable(), unitPriceMinor: providerMinorSchema,
    }).strict()).max(100),
    weightGrams: z.number().min(0).max(1_000_000_000).nullable(),
  }).strict(),
  currency: providerCurrencySchema,
  decimalPlaces: z.number().int().min(0).max(4),
  cod: z.boolean(),
}).strict();
export type CourierRatesInput = z.infer<typeof courierRatesInputSchema>;
export const courierRatesSchema = z.object({
  rates: z.array(z.object({
    service: text(128).min(1), name: text(200).min(1), amountMinor: providerMinorSchema,
    estimatedDays: z.object({ min: z.number().int().min(0).max(365), max: z.number().int().min(0).max(365) }).strict()
      .refine((days) => days.max >= days.min).nullable(),
  }).strict()).max(10),
}).strict();
export type CourierRates = z.infer<typeof courierRatesSchema>;

export const COURIER_PORT = {
  rates: { input: courierRatesInputSchema, output: courierRatesSchema },
  createShipment: { input: courierShipmentInputSchema, output: courierShipmentSchema },
  trackShipment: { input: courierTrackInputSchema, output: courierTrackingSchema },
  findShipment: { input: courierFindInputSchema, output: courierFindSchema },
  cancelShipment: { input: courierCancelInputSchema, output: courierCancelSchema },
  verifyWebhook: { input: providerHttpRequestSchema, output: courierWebhookSchema },
} as const;
