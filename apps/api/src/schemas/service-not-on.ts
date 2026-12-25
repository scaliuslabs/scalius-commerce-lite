import { z } from "@hono/zod-openapi";

/** A save's answer when a service was silent: its keys are kept, and it is not on. */
export const serviceNotOnSchema = z.string().max(160).optional().openapi({
  description: "The service that did not answer when its new keys were tried: they are saved, and it stays off until it is turned on again.",
});
