// Marketing consent an app collected (`customer_consents.create`), in the stable app API (operation-registry/README.md),
// mounted at /admin/resources: a pop-up's phone number, a yes given in a chat or at the till. An app only says that
// somebody agreed, so nothing here is stronger than the newsletter form: e-mail waits for the person's confirmation when
// the store asks for one, and whoever said no stays out (core `recordAppMarketingConsent`). Only an app writes one: staff
// record consent on the customer's page, with a note.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { recordAppMarketingConsent } from "@scalius/core/modules/customer-marketing";
import { MARKETING_CONSENT_STATUSES, MARKETING_CONSENT_TEXT_MAX, MARKETING_CONTACT_CHANNELS } from "@scalius/shared/customer-marketing";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { AppError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import { characterText } from "../../schemas/text";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { notificationSender } from "../../background/notification-sender";
import { adminRouter } from "./admin-router";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { requestAppId } from "./request-actor";

const app = adminRouter();

app.openapi(createRoute({
  operationId: "dashboard.resources.customer_consents.create",
  permission: PERMISSIONS.MARKETING_SEND,
  agent: { principals: ["app"], batch: "forbidden" },
  when: "Use when an app collected somebody's yes to marketing messages, with the words they saw.",
  method: "post",
  path: "/customer-consents",
  tags: ["App API - Customers"],
  summary: "Record a marketing consent an app collected",
  description: "Records that a person agreed to marketing on one channel, with the exact words they saw (kept on the customer's page with the app and the page). Name a customer the store knows (`customerId`), or one `contact` (a phone for sms and whatsapp, an email for email): an unknown one becomes a guest customer, as a newsletter sign-up does. Who said no before stays out: only the person can change that, on the store's own pages. For a `customerId` whose account proved the contact the answer's `status` says how the consent now stands: `subscribed`, `pending` while the store waits for the person to confirm their e-mail, or `unsubscribed`. For any other contact, sent here or only typed on that customer, it is the same for everybody, `received` or, where the store confirms by e-mail, `pending`, and it is filed under whoever the contact belongs to: nobody hears whether a number is known or once said no. The same consent again changes nothing. Only an app records one here (403 `app_principal_required` otherwise).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      customerId: z.string().min(1).max(128).optional().openapi({ description: "A customer the store knows: their own e-mail or phone gets the consent. Leave out when you send a contact." }),
      contact: z.object({
        phone: z.string().min(1).max(40).optional().openapi({ description: "For sms and whatsapp, as the person typed it." }),
        email: z.string().min(3).max(254).optional().openapi({ description: "For email, as the person typed it." }),
      }).strict().refine((contact) => (contact.phone === undefined) !== (contact.email === undefined), "Send phone or email: exactly one.").optional()
        .openapi({ description: "Somebody the store may not know yet: one phone number or one e-mail address." }),
      name: characterText(120).optional().openapi({ description: "What to call a customer the store does not know yet. Never changes the name of one it knows." }),
      channel: z.enum(MARKETING_CONTACT_CHANNELS),
      words: characterText(MARKETING_CONSENT_TEXT_MAX).openapi({ description: `The sentence the person agreed to, as they read it (at most ${MARKETING_CONSENT_TEXT_MAX} characters). The box beside it starts empty.` }),
      page: characterText(300).optional().openapi({ description: "Where they saw it: a path of the store (`/products/tee`), or a place (\"Till 2\")." }),
    }).strict().refine((body) => (body.customerId === undefined) !== (body.contact === undefined), "Send customerId or contact: exactly one.")),
  },
  errors: [429],
  responses: { 200: jsonResponse("The consent as it now stands", successEnvelope(z.object({
    consent: z.object({
      customerId: z.string().nullable().openapi({ description: "The customer you named; null for a `contact`." }),
      channel: z.enum(MARKETING_CONTACT_CHANNELS),
      status: z.enum([...MARKETING_CONSENT_STATUSES, "received"]).openapi({ description: "How the consent of a customer you named now stands, when their account proved the contact. For any other contact the same for everybody: `received`, or `pending` when the store confirms by e-mail." }),
    }),
  }))) },
}), async (c) => {
  const appId = requestAppId(c);
  if (!appId) throw new AppError(403, "app_principal_required", "Only an app records a consent here; staff do it on the customer's page.");
  const { customerId, contact, name, channel, words, page } = c.req.valid("json");
  const who = customerId !== undefined ? { customerId } : contact!.phone !== undefined ? { phone: contact!.phone, name } : { email: contact!.email!, name };
  const consent = await recordAppMarketingConsent(c.get("db"), { appId, channel, words, page, ...who }, {
    env: c.env as never,
    send: notificationSender(c),
    rateLimitKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
  });
  return ok(c, { consent: { customerId: consent.customerId, channel, status: consent.status } });
});

export { app as adminResourceCustomerConsentRoutes };
