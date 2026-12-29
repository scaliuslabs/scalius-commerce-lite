import { z } from "@hono/zod-openapi";

/** A delivery method's days (`DeliveryDays`). */
export const deliveryDaysSchema = z.object({
  from: z.number().int().min(0).openapi({ description: "Calendar days after the day of the order it arrives at the earliest." }),
  to: z.number().int().min(0).openapi({ description: "Calendar days after the day of the order it arrives at the latest (0 is the same day)." }),
});

/** The dates they make (`DeliveryPromise`), worded by `deliveryPromiseText` in `@scalius/shared/delivery-promise`: days (`YYYY-MM-DD`), never `from` alone. */
export const deliveryPromiseSchema = z.object({
  from: z.string(),
  by: z.string(),
});
