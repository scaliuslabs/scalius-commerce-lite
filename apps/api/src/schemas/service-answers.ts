import { z } from "@hono/zod-openapi";

/** What became of a service the store uses that did not accept its keys (plugins/service-answers.ts). */
export const serviceAnswerSchema = z.object({
  id: z.string().openapi({ description: "<plugin id>:<provider id>." }),
  name: z.string(),
  kind: z.enum(["payment", "sms", "email", "messaging"]),
  silent: z.boolean().openapi({ description: "true: it gave no answer; false: it refused its keys." }),
  reason: z.string().openapi({ description: "The service's own words when it refused; empty when it was silent." }),
  state: z.enum(["off", "replaced", "accepted_before", "only_code_sender"]).openapi({
    description: "off: buyers do not meet it until it is turned on again. replaced: `standIn` sends in its place. accepted_before: it stays on, with keys it accepted earlier. only_code_sender: it stays on, because nothing else can send the codes buyers sign in with; those codes fail until it answers.",
  }),
  standIn: z.string().nullable().openapi({ description: "The sender that took its place." }),
  signInCodes: z.boolean().openapi({ description: "Buyers get their sign-in codes through this kind of sender." }),
}).openapi("ServiceAnswer");

export type ServiceAnswer = z.infer<typeof serviceAnswerSchema>;

/** The services that did not accept their keys, in an answer of the app routes; none: an empty list. */
export const serviceAnswersSchema = z.array(serviceAnswerSchema).openapi({
  description: "The services the store uses that did not accept their keys when they were asked, and what became of each.",
});
