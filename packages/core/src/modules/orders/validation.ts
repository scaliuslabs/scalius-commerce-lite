// src/modules/orders/validation.ts
// Zod schemas for order create/update operations.
// Imported by admin API routes and OrderService.

import { isSalesChannelId, SALES_CHANNEL_ID_MAX_LENGTH } from "@scalius/shared/sales-channels";
import { APP_SCOPED_KEY_MAX_LENGTH, PURCHASE_OPTION_ID_MAX_LENGTH, PURCHASE_OPTION_ID_PATTERN } from "@scalius/shared/plugins/ids";
import { LINE_PURCHASE_OPTIONS_MAX } from "@scalius/shared/line-properties";
import { z } from "zod";
import { phoneNumberSchema } from "@scalius/shared/customer-utils";
import { LINE_PROPERTY_INPUT_LIMITS, LINE_PROPERTY_REVISION_PATTERN } from "@scalius/shared/line-properties";
import { ORDER_CHANNEL_SOURCE_MAX_LENGTH } from "@scalius/shared/order-channel";
import { normalizeOrderChannelSource } from "@scalius/shared/order-channel-source";
import { ADDRESS_FIELD_MAX_LENGTH, usesDeliveryHierarchy } from "@scalius/shared/address";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { POINT_OF_SALE_TENDER_VIAS, POINT_OF_SALE_TENDERS_MAX, RECORDED_PAYMENT_VIAS } from "@scalius/shared/payment-terms";
import { PAYMENT_TERMS_MAX_DAYS } from "@scalius/shared/payment-terms";
import { minorMoney } from "@scalius/shared/money-field";
import { courierBookingOptionKeySchema, courierBookingOptionValueSchema } from "@scalius/shared/plugins/providers/courier";

/** The one order line limit (`@scalius/shared/order-limits`). */
export const MAX_ORDER_LINE_ITEMS = MAX_ORDER_LINES;

/** A storefront checkout session id (`chk_session_<nanoid>`): an abandoned-checkout snapshot's `checkout_id`. */
export const ABANDONED_CHECKOUT_SESSION_ID_PATTERN = /^chk_session_[A-Za-z0-9_-]{16,64}$/;

const addressText = (max: number) => z.string().trim().max(max).nullable().optional();

/**
 * Bangladesh's delivery line keeps its 10-character minimum (its City/Thana
 * form's rule); another country's first line follows that country's rules.
 * Applied to the final schemas, which are not extended further.
 */
export function refineDeliveryLine(
    value: { shippingCountryCode?: string | null; shippingAddress?: string | null },
    context: z.RefinementCtx,
): void {
    const line = value.shippingAddress;
    if (line && line.length < 10 && usesDeliveryHierarchy(value.shippingCountryCode)) {
        context.addIssue({ code: "custom", path: ["shippingAddress"], message: "Address must be at least 10 characters" });
    }
}

const orderBaseContentSchema = z.object({
    customerName: z
        .string()
        .trim()
        .min(1, "Customer name is required")
        .max(100, "Customer name must be less than 100 characters"),
    customerPhone: phoneNumberSchema,
    customerEmail: z.email().nullable(),
    /**
     * The shipping address (MARKETS-DESIGN D7), required only when something
     * ships (a physical line with a delivery method); pickup, service-only
     * and digital orders carry none. `shippingCountryCode` absent means
     * Bangladesh, whose City/Thana/Area ids (`city`, `zone`, `area`) stand in
     * for the locality; another country sends what its rules require.
     */
    shippingCountryCode: z.string().trim().min(2).max(2).nullable().optional(),
    /** The first street line. */
    shippingAddress: z
        .string()
        .max(500, "Address must be less than 500 characters")
        .nullable()
        .optional(),
    shippingAddressLine2: addressText(ADDRESS_FIELD_MAX_LENGTH.line2),
    shippingDependentLocality: addressText(ADDRESS_FIELD_MAX_LENGTH.dependentLocality),
    shippingLocality: addressText(ADDRESS_FIELD_MAX_LENGTH.locality),
    shippingAdminArea: addressText(ADDRESS_FIELD_MAX_LENGTH.adminArea),
    shippingPostalCode: addressText(ADDRESS_FIELD_MAX_LENGTH.postalCode),
    shippingCompany: addressText(ADDRESS_FIELD_MAX_LENGTH.company),
    /** Staff only: keep an address that breaks its country's rules (stored marked). */
    skipAddressValidation: z.boolean().optional(),
    /**
     * The billing address (migration 0119). An order that ships uses its
     * shipping address unless `billingSameAsShipping` is false. Otherwise
     * optional: a billing country taxes and places an order that ships
     * nothing; without a street line only the country, region and postal
     * code are kept (checked as its rules require).
     */
    billingSameAsShipping: z.boolean().nullable().optional(),
    billingCountryCode: z.string().trim().min(2).max(2).nullable().optional(),
    billingName: addressText(ADDRESS_FIELD_MAX_LENGTH.name),
    billingCompany: addressText(ADDRESS_FIELD_MAX_LENGTH.company),
    billingAddress: addressText(ADDRESS_FIELD_MAX_LENGTH.line1),
    billingAddressLine2: addressText(ADDRESS_FIELD_MAX_LENGTH.line2),
    billingDependentLocality: addressText(ADDRESS_FIELD_MAX_LENGTH.dependentLocality),
    billingLocality: addressText(ADDRESS_FIELD_MAX_LENGTH.locality),
    billingAdminArea: addressText(ADDRESS_FIELD_MAX_LENGTH.adminArea),
    billingPostalCode: addressText(ADDRESS_FIELD_MAX_LENGTH.postalCode),
    city: z.string().min(1, "City is required").nullable().optional(),
    zone: z.string().min(1, "Zone is required").nullable().optional(),
    area: z.string().nullable().optional(),
    cityName: z.string().optional(),
    zoneName: z.string().optional(),
    areaName: z.string().nullable().optional(),
    notes: z
        .string()
        .max(500, "Notes must be less than 500 characters")
        .nullable(),
});

/** A staff order's delivery charge and staff discount, in integer minor units of the store's currency at its price increment. */
const orderMoneyFields = {
    discountMinor: minorMoney(z
        .number()
        .int("Send the discount in whole minor units")
        .min(0, "Discount must be greater than or equal to 0")
        .max(MAX_MINOR_AMOUNT), "store")
        .nullable(),
    shippingMinor: minorMoney(z
        .number()
        .int("Send the delivery charge in whole minor units")
        .min(0, "Shipping charge must be greater than or equal to 0")
        .max(MAX_MINOR_AMOUNT), "store"),
};

/** Buyer inputs for one line, as checkout takes them: the product's own and the apps' `<app id>.<key>` line inputs. */
export const orderLinePropertiesInputSchema = z.array(z.object({
    key: z.string().min(1).max(APP_SCOPED_KEY_MAX_LENGTH),
    value: z.string().max(LINE_PROPERTY_INPUT_LIMITS.valueLength),
    /** The revision of the words the buyer answered (an app input's `textRevision`). */
    revision: z.string().regex(LINE_PROPERTY_REVISION_PATTERN).optional(),
})).max(LINE_PROPERTY_INPUT_LIMITS.entries);

const sellableOrderItemSchema = z.object({
    productId: z.string().min(1, "Product is required"),
    variantId: z.string().nullable(),
    quantity: z
        .number()
        .int("Quantity must be a whole number")
        .min(1, "Quantity must be at least 1")
        .max(MAX_LINE_QUANTITY, `Quantity must be at most ${MAX_LINE_QUANTITY}`),
    /** Buyer inputs the product asks for; priced from its schema. */
    properties: orderLinePropertiesInputSchema.optional(),
    /**
     * Staff or an app sets the unit price by hand (a quote, a renewal at its
     * agreed price): it replaces the catalogue price, in minor units of the
     * store currency at its price increment, and the order's timeline
     * records it (`prices_set`). Buyer-input surcharges still apply.
     */
    unitPriceMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).optional(),
    /**
     * Installed apps' purchase options for the line (`<app id>.<key>`, a
     * subscription renewal and another app's protection plan), at most one
     * per app; each is frozen on the line as `_purchase_option`. The apps
     * price them; one no active app offers is refused.
     */
    purchaseOptions: z.array(z.string().max(PURCHASE_OPTION_ID_MAX_LENGTH).regex(PURCHASE_OPTION_ID_PATTERN, "Use a purchase option id: <app id>.<key>."))
        .max(LINE_PURCHASE_OPTIONS_MAX).optional(),
});

const sellableOrderContentSchema = orderBaseContentSchema.extend({
    ...orderMoneyFields,
    items: z
        .array(sellableOrderItemSchema)
        .min(1, "Add at least one sellable item")
        .max(MAX_ORDER_LINE_ITEMS, `Add at most ${MAX_ORDER_LINE_ITEMS} sellable items`),
});

/**
 * Where a staff-created order came in: a preset
 * (`facebook`, `instagram`, `whatsapp`, `phone`, `walk_in`) or the merchant's
 * own words, stored as the slug `normalizeOrderChannelSource` makes of them.
 * Empty means none; text with nothing readable in it is refused.
 */
const orderChannelSourceInputSchema = z
    .string()
    .max(ORDER_CHANNEL_SOURCE_MAX_LENGTH, `Source must be at most ${ORDER_CHANNEL_SOURCE_MAX_LENGTH} characters`)
    .refine(
        (value) => value.trim() === "" || normalizeOrderChannelSource(value) !== null,
        "Source needs letters or numbers",
    )
    .nullable()
    .optional()
    .describe("Where the order came in: facebook, instagram, whatsapp, phone, walk_in, or free text (stored as a lowercase slug of at most 64 characters).");

/**
 * A new order's fields without the Bangladesh line rule, for a route that
 * extends them (and applies `refineDeliveryLine` again): zod refuses to
 * extend a refined object.
 */
/** How a staff or app order is paid: cash on delivery, or an invoice paid later by its due date. */
export const manualOrderPaymentMethodSchema = z.enum(["cod", "net_terms"]);
/**
 * What a manual-order quote prices: also an order paid as it is placed
 * (`manual`: marked paid, an in-person sale), which, like an invoice, need
 * not be a cash amount and may hold downloads and gift cards.
 */
export const manualOrderQuotePaymentMethodSchema = z.enum(["cod", "net_terms", "manual"]);

/**
 * An in-person sale (a point of sale): the location the goods leave from at
 * the counter, the staff member who rang it up, and how the buyer paid. The
 * whole total is tendered; only cash may exceed it, and the excess is the
 * change given back.
 */
const pointOfSaleTenderSchema = z.object({
    via: z.enum(POINT_OF_SALE_TENDER_VIAS),
    amountMinor: minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT)),
    reference: z.string().trim().max(120).nullable().optional(),
}).strict();
const pointOfSaleFields = {
    locationId: z.string().trim().min(1).max(128),
    staffMemberId: z.string().trim().min(1).max(128).nullable().optional(),
};
export const pointOfSaleInputSchema = z.object({
    ...pointOfSaleFields,
    tenders: z.array(pointOfSaleTenderSchema).min(1).max(POINT_OF_SALE_TENDERS_MAX),
}).strict();
/** A sale as its quote takes it: the tenders taken so far, none yet included. */
export const pointOfSaleQuoteInputSchema = z.object({
    ...pointOfSaleFields,
    tenders: z.array(pointOfSaleTenderSchema).max(POINT_OF_SALE_TENDERS_MAX).default([]),
}).strict();
export type PointOfSaleInput = z.infer<typeof pointOfSaleInputSchema>;

export const createOrderObjectSchema = sellableOrderContentSchema.extend({
    requestKey: z.uuid("A valid manual-order request key is required"),
    /**
     * The delivery method picked: a pickup method needs no address, a
     * delivery method needs one. Required when a line is physical. The charge
     * may still be edited.
     */
    shippingMethodId: z.string().trim().min(1).max(180).nullable().optional(),
    channelSource: orderChannelSourceInputSchema,
    /**
     * The sales channel the order sells from (MARKETS-DESIGN D6): an active
     * channel; omitted, the online store. Staff may sell any product.
     */
    salesChannelId: z.string().max(SALES_CHANNEL_ID_MAX_LENGTH).refine(isSalesChannelId, "Use a sales channel id.").nullable().optional(),
    /** File the order under this customer instead of the guest record of its phone. */
    customerId: z.string().trim().min(1).max(128).nullable().optional(),
    /** Validated app checkout attributes (the route checks them against the apps' declarations). */
    attributes: z.record(z.string(), z.string()).optional(),
    /** Who placed it: staff ("admin", the default), an app ("app"), or a point of sale ("pos", with `pointOfSale`). */
    channel: z.enum(["admin", "app", "pos"]).optional(),
    /**
     * An in-person sale: handed over at the counter of `locationId` and paid
     * by its tenders as it is placed (orders.channel `pos`).
     */
    pointOfSale: pointOfSaleInputSchema.optional(),
    /** Cash on delivery (the default), or an invoice paid later (`net_terms`). */
    paymentMethod: manualOrderPaymentMethodSchema.optional(),
    /** An invoice's terms in days; omitted: the store's net days (Settings → Payments). */
    paymentTermsDays: z.number().int().min(1).max(PAYMENT_TERMS_MAX_DAYS).optional(),
    /**
     * Mark as paid: the whole amount was already received (cash at the
     * counter, a bank transfer, a mobile wallet). The order is placed with the
     * payment method `manual` (no invoice, no terms) and the payment of its
     * `via` is recorded right after, so it is paid and its downloads and gift
     * cards are handed over.
     */
    paid: z.object({
        via: z.enum(RECORDED_PAYMENT_VIAS),
        reference: z.string().trim().max(120).nullable().optional(),
    }).strict().optional(),
    /**
     * The total staff reviewed (the quote's `totalMinor`), in integer minor
     * units. When the order would total anything else (a price, a rate, a
     * discount or tax changed since), it is refused with 409
     * `manual_order_total_changed` and nothing is created. Omitted: the order
     * is placed at its current total.
     */
    expectedTotalMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).optional(),
    /**
     * The abandoned checkout this order completes (its "Create order"): its
     * snapshot is deleted in the order's own batch.
     */
    abandonedCheckoutId: z.string().regex(ABANDONED_CHECKOUT_SESSION_ID_PATTERN, "Use a checkout session id.").nullable().optional(),
    /** A past order a store brings along: when it was placed (`pastOrderPlacedAt`, admin/create.ts). Omitted: now. */
    placedAt: z.string().datetime({ offset: true }).optional(),
// A field it does not know is refused, never dropped: a money field sent under
// another name (a major-unit `shippingCharge`) must not pass as no amount at all.
}).strict();

/** Schema for creating a new order (POST /api/orders). */
export const createOrderSchema = createOrderObjectSchema.superRefine(refineDeliveryLine);

/** A delivery charge: an amount, or `"store"`, what the store itself asks for the chosen option at the order's address. */
export const deliveryChargeInputSchema = z.union([sellableOrderContentSchema.shape.shippingMinor, z.literal("store")]);
/** An order placed through the app API (`orders.create`): its delivery charge may be the store's own, and it may name the chat it was placed in. */
export const placeOrderSchema = createOrderObjectSchema.extend({ shippingMinor: deliveryChargeInputSchema, conversationId: z.string().min(1).max(128).nullable().optional() }).superRefine(refineDeliveryLine);
export type CreateOrderInput = z.infer<typeof placeOrderSchema>;

/**
 * What an order's quote prices (`quoteManualOrderPlacement`): the create's
 * fields without a request key or contact, a sale's tenders optional.
 */
export const quoteManualOrderPlacementSchema = createOrderObjectSchema.omit({
    requestKey: true,
    customerName: true,
    customerPhone: true,
    customerEmail: true,
    placedAt: true,
}).extend({ shippingMinor: deliveryChargeInputSchema, pointOfSale: pointOfSaleQuoteInputSchema.optional() }).superRefine(refineDeliveryLine);
export type ManualOrderPlacementQuoteInput = z.infer<typeof quoteManualOrderPlacementSchema>;

/**
 * Read-only authoritative preview used by the manual-order form. Contact facts
 * are intentionally excluded: tax and money depend only on the sellable lines,
 * destination, shipping, and order-level discount.
 */
export const quoteManualOrderSchema = sellableOrderContentSchema.pick({
    shippingCountryCode: true,
    city: true,
    zone: true,
    area: true,
    // Shipping zones outside Bangladesh match on them (apps' delivery options).
    shippingAdminArea: true,
    shippingPostalCode: true,
    // An order that ships nothing is taxed at its billing address.
    billingCountryCode: true,
    billingAdminArea: true,
    billingPostalCode: true,
    items: true,
    discountMinor: true,
    shippingMinor: true,
}).extend({
    /** Decides pickup vs delivery (and so whether the address is taxed). */
    shippingMethodId: z.string().trim().min(1).max(180).nullable().optional(),
    /** Cash on delivery (the default) must collect the total exactly; an invoice or an order already paid need not. */
    paymentMethod: manualOrderQuotePaymentMethodSchema.optional(),
    /** The customer the order is for: a tax-exempt customer's order pays no tax. */
    customerId: z.string().trim().min(1).max(128).nullable().optional(),
    /** The apps' checkout answers (`<app id>.<key>`; the route checks them against the apps' declarations). */
    attributes: z.record(z.string(), z.string()).optional(),
}).strict();

export type QuoteManualOrderInput = z.infer<typeof quoteManualOrderSchema>;
/** What prices a manual order: a quote's fields, or a placed order's, whose delivery charge may be the store's own. */
export type ManualOrderPricingInput = Omit<QuoteManualOrderInput, "shippingMinor"> & { shippingMinor: z.infer<typeof deliveryChargeInputSchema> };

/** An item an edit adds to a placed order: as a staff order takes one, by its SKU. */
export const addedOrderItemSchema = sellableOrderItemSchema.extend({ variantId: z.string().min(1, "Select a product SKU") }).strict();

/** What an edit of a placed order changes; whatever is left out stays. */
export const orderEditFields = z.object({
    expectedVersion: z.number().int().min(1),
    /** Lines of the order whose units change: 0 takes the line off. */
    lines: z.array(z.object({ orderItemId: z.string().min(1).max(128), quantity: z.number().int().min(0).max(MAX_LINE_QUANTITY) }).strict()).max(MAX_ORDER_LINE_ITEMS).optional(),
    add: z.array(addedOrderItemSchema).max(MAX_ORDER_LINE_ITEMS).optional(),
    /** The staff's whole discount on the items, codes and apps' discounts apart. */
    staffDiscountMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT), "order").optional(),
    /** The delivery charge, and the method it is of: null for a charge set by hand, left out for the one the order has. */
    delivery: z.object({
        amountMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT), "order"),
        shippingMethodId: z.string().trim().min(1).max(180).nullable().optional(),
    }).strict().optional(),
    note: z.string().max(500, "Notes must be less than 500 characters").nullable().optional(),
}).strict();
/** Each line of the order is named once. */
export function refineOrderEdit(edit: { lines?: ReadonlyArray<{ orderItemId: string }> | undefined }, ctx: z.RefinementCtx): void {
    const seen = new Set<string>();
    edit.lines?.forEach((line, index) => {
        if (seen.has(line.orderItemId)) ctx.addIssue({ code: "custom", path: ["lines", index, "orderItemId"], message: "Name each line once." });
        seen.add(line.orderItemId);
    });
}
export const orderEditSchema = orderEditFields.superRefine(refineOrderEdit);
export type OrderEditInput = z.infer<typeof orderEditSchema>;
export type OrderEditConfirmation = OrderEditInput & {
    /** One key per edit staff mean to make. */
    requestKey: string;
    /** The preview they confirmed, and the total it showed: what an owner who approves an assistant's edit reads. */
    quoteFingerprint: string;
    expectedTotalMinor: number;
};

/** Customer and delivery details of an order that has not shipped yet, without the Bangladesh line rule. */
const orderDetailsObjectSchema = orderBaseContentSchema.pick({
    customerName: true,
    customerPhone: true,
    customerEmail: true,
    shippingCountryCode: true,
    shippingAddress: true,
    shippingAddressLine2: true,
    shippingDependentLocality: true,
    shippingLocality: true,
    shippingAdminArea: true,
    shippingPostalCode: true,
    shippingCompany: true,
    skipAddressValidation: true,
    city: true,
    zone: true,
    area: true,
    billingSameAsShipping: true,
    billingCountryCode: true,
    billingName: true,
    billingCompany: true,
    billingAddress: true,
    billingAddressLine2: true,
    billingDependentLocality: true,
    billingLocality: true,
    billingAdminArea: true,
    billingPostalCode: true,
}).extend({
    expectedVersion: z.number().int().min(1),
    /**
     * An address of another delivery method: `update` moves the order to that
     * method's charge, `keep` leaves the charge. Left out: kept, and the
     * answer says what the new address costs.
     */
    deliveryCharge: z.enum(["update", "keep"]).optional(),
    /** With `update`: the charge shown when it was chosen; another one now is refused. */
    expectedDeliveryMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT), "order").optional(),
    /** Checks everything, says what the delivery would cost, and saves nothing. */
    dryRun: z.boolean().optional(),
});

/** The dashboard's edit: the whole contact, and the address its form shows. */
export const updateOrderDetailsSchema = orderDetailsObjectSchema.superRefine(refineDeliveryLine);

export type UpdateOrderDetailsInput = z.infer<typeof updateOrderDetailsSchema>;

/**
 * A correction that names only what changes (the stable `orders.update`): an
 * omitted contact field keeps the order's, and an edit that sends no shipping
 * field (or no billing field) keeps that address as stored.
 */
export const orderDetailsEditSchema = orderDetailsObjectSchema
    .partial({ customerName: true, customerPhone: true, customerEmail: true })
    .superRefine(refineDeliveryLine);

export type OrderDetailsEditInput = z.infer<typeof orderDetailsEditSchema>;

const orderRevisionSchema = z.object({
    id: z.string().min(1, "Order is required"),
    expectedVersion: z
        .number()
        .int("Order version must be a whole number")
        .min(1, "Order version is required"),
});

/**
 * Archive is an organizational visibility change, not a commerce-state
 * mutation. Requiring every browser-loaded revision prevents a stale list from
 * hiding an order that changed while the merchant was reviewing it.
 */
export const archiveOrdersSchema = z.object({
    orders: z
        .array(orderRevisionSchema)
        .min(1, "Select at least one order")
        .max(90, "Archive at most 90 orders at a time")
        .superRefine((entries, ctx) => {
            const seen = new Set<string>();
            entries.forEach((entry, index) => {
                if (seen.has(entry.id)) {
                    ctx.addIssue({
                        code: "custom",
                        message: "Each order can appear only once",
                        path: [index, "id"],
                    });
                }
                seen.add(entry.id);
            });
        }),
});

export type ArchiveOrdersInput = z.infer<typeof archiveOrdersSchema>;

export const restoreOrderSchema = orderRevisionSchema.pick({ expectedVersion: true });

const shipmentResourceIdSchema = z.string().trim().min(1).max(180);

/**
 * Provider shipment inputs that a merchant may choose. Money, line count, and
 * item description are deliberately absent: those facts are derived from the
 * current order immediately before the provider call.
 */
/**
 * Staff choices on a booking. `bookingOptions` are the courier's own, by the
 * keys its manifest declares (`bookingOptions`: a select, a number or a
 * boolean each); a key the courier does not declare, or a value outside its
 * declaration, refuses the booking before anything is written. `itemWeight`
 * is the parcel's weight in kilograms; `note` reaches the rider.
 */
export const shipmentCreationOptionsSchema = z.object({
    bookingOptions: z.record(courierBookingOptionKeySchema, courierBookingOptionValueSchema)
        .refine((options) => Object.keys(options).length <= 10, "At most 10 booking options.")
        .meta({
            maxProperties: 10,
            propertyNames: { type: "string", pattern: "^[a-z][a-zA-Z0-9]{0,31}$" },
            description: "The courier's own booking choices, by the keys its manifest declares (`bookingOptions`): at most 10, each a string, number or boolean within the declaration. A key it does not declare, or a value outside it, refuses the booking before anything is written.",
        })
        .optional(),
    itemWeight: z.number().finite().positive().max(10_000).optional(),
    note: z.string().trim().max(500).optional(),
    sendUnpaid: z.boolean().optional().meta({
        description: "Book the courier although the order still owes money the courier will not collect (an online order not paid in full). Without it such an order is refused.",
    }),
}).strict();

export type ShipmentCreationOptionsInput = z.infer<typeof shipmentCreationOptionsSchema>;

const unknownShipmentResolutionBase = z.object({
    expectedOrderVersion: z.number().int().min(1),
    operationKey: z.string().uuid(),
    evidenceSource: z.enum(["courier_portal", "courier_support"]),
    evidenceNote: z.string().trim().min(8).max(500),
    confirmationAccepted: z.literal(true),
});

export const unknownShipmentResolutionSchema = z.discriminatedUnion("outcome", [
    unknownShipmentResolutionBase.extend({
        outcome: z.literal("confirmed_existing"),
        externalId: z.string().trim().min(1).max(180),
        trackingId: z.string().trim().min(1).max(180).optional(),
    }).strict(),
    unknownShipmentResolutionBase.extend({
        outcome: z.enum(["confirmed_not_created", "confirmed_cancelled"]),
    }).strict(),
]);

export type UnknownShipmentResolutionInput = z.infer<typeof unknownShipmentResolutionSchema>;

export const bulkShipOrderSchema = z.object({
    orderIds: z
        .array(shipmentResourceIdSchema)
        .min(1, "Select at least one order")
        .max(90, "Ship at most 90 orders at a time")
        .superRefine((orderIds, ctx) => {
            const seen = new Set<string>();
            orderIds.forEach((orderId, index) => {
                if (seen.has(orderId)) {
                    ctx.addIssue({
                        code: "custom",
                        message: "Each order can appear only once",
                        path: [index],
                    });
                }
                seen.add(orderId);
            });
        }),
    providerId: shipmentResourceIdSchema,
    options: shipmentCreationOptionsSchema.optional(),
}).strict();
