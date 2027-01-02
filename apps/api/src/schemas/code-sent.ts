import { z } from "@hono/zod-openapi";

/** What a request for a code answers beside its message (background/otp-sender.ts). */
export const codeSentSchema = z.boolean().openapi({ description: "A sender took the code. False: it is still on its way, or nobody can tell. One that surely did not go is a 503 `code_not_sent`." });
