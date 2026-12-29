import { z } from "@hono/zod-openapi";

/** A delivery method's days (`DeliveryDays`). */
export const deliveryDaysSchema = z.object({
  from: z.number().int().min(0).nullable().openapi({ description: "Calendar days after the day of the order it arrives at the earliest; null when only the latest day is named." }),
  to: z.number().int().min(0).openapi({ description: "Calendar days after the day of the order it arrives at the latest (0 is the same day)." }),
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The dates they make (`DeliveryPromise`), worded by `deliveryPromiseText` in `@scalius/shared/delivery-promise`. */
export const deliveryPromiseSchema = z.object({
  from: day.nullable().openapi({ description: "The earliest day (`YYYY-MM-DD`, the store's calendar); null when only the latest is named." }),
  by: day.openapi({ description: "The latest day (`YYYY-MM-DD`, the store's calendar)." }),
});
