import { z } from "@hono/zod-openapi";
import { nullableTimestampSchema } from "./timestamps";

/** One step tracker (placed, confirmed, on its way, delivered), in buyer words. */
export const buyerOrderProgressSchema = z.object({
  steps: z.array(z.object({
    key: z.enum(["placed", "confirmed", "shipped", "delivered"]),
    label: z.string(),
    done: z.boolean(),
    happenedAt: nullableTimestampSchema,
  })),
  outcome: z.object({
    key: z.string(),
    label: z.string(),
    happenedAt: nullableTimestampSchema,
  }).nullable(),
});

const buyerItemsSchema = z.array(z.object({
  name: z.string().nullable(),
  variantLabel: z.string().nullable(),
  quantity: z.number().int(),
}));

/** What a parcel carries, when it is not the whole order. */
export const parcelItemsSchema = buyerItemsSchema.openapi({ description: "What this parcel carries when the order went out in parts; empty when it carries everything" });

/** What happened to an order, newest first, in buyer words. */
export const buyerOrderTimelineSchema = z.array(z.object({
  id: z.string(),
  type: z.enum(["order", "payment", "refund", "request"]),
  requestType: z.string().optional().openapi({ description: "A request's type (cancel_pre_shipment, return, refund): with `status`, a storefront words it in its page's language; `label` is the English words." }),
  status: z.string(),
  label: z.string(),
  happenedAt: nullableTimestampSchema,
  details: z.string().nullable().optional(),
  amount: z.number().optional().openapi({ description: "A refund's amount, in `currency`" }),
  currency: z.string().optional(),
  items: buyerItemsSchema.optional().openapi({ description: "What a refund is for; empty for money given for no item" }),
}));

/** The tracked-order view: where the order is and who is delivering it. */
export const buyerOrderTrackingSchema = z.object({
  progress: buyerOrderProgressSchema,
  timeline: buyerOrderTimelineSchema,
  shipments: z.array(z.object({
    /** The shipment's state key, so a storefront words it in the page's language; `statusLabel` is the English word. */
    status: z.string().openapi({ description: "The shipment's state key (booked, in_transit, delivered and so on); a storefront words it in its page's language" }),
    statusLabel: z.string(),
    courierName: z.string().nullable(),
    trackingId: z.string().nullable(),
    trackingUrl: z.string().nullable().openapi({ description: "http(s) courier tracking link" }),
    items: parcelItemsSchema,
  })),
});
