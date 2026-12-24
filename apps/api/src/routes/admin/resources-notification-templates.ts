// Customer message templates in the stable app API (operation-registry/
// README.md), mounted at /admin/resources (/notification-templates): the
// wording of each customer email and SMS per message and store language, for
// a messaging or translation app. `NotificationTemplateResource` is one
// message in one language as buyers receive it (the merchant's words, else
// the default language's, else the platform's), from core `notifications`
// (the dashboard editor's own reads and writes).
//
//   - Reads: read_settings, or write_notification_templates.
//   - `notification_templates.update` (write_notification_templates, the
//     `settings.notification_templates.edit` permission) changes wording
//     only, under the templates document's revision; never the sending setup,
//     its credentials or which messages are sent (`settings.notifications.edit`).
//   - Sending a draft as a test stays the dashboard's
//     (`dashboard.notifications.template_test_send`, beta): it messages a
//     person.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
  TEMPLATED_NOTIFICATION_TYPES,
  TEMPLATE_LIMITS,
  getNotificationTemplateView,
  listNotificationTemplateViews,
  updateNotificationTemplate,
} from "@scalius/core/modules/notifications";
import { MARKET_LOCALE_PATTERN } from "@scalius/shared/markets";
import { ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
});

const TAGS = ["App API - Notifications"];
const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };
const writeResponses = { ...errorResponses, 409: conflictResponse };

/** A page of templates: every message in every store language fits in a few. */
const PAGE_BOUND = 50;

const eventSchema = z.enum(TEMPLATED_NOTIFICATION_TYPES).openapi({
  description: "The message: an order event (`order_shipped`, `order_delivered`...), digital delivery, a gift card, a review request or a reply in the inbox. The list may grow.",
});
const localeSchema = z.string().regex(MARKET_LOCALE_PATTERN).openapi({
  description: "One of the store's languages (`languages.list`); omit for the store's default language.",
});

const NotificationTemplateResource = z.object({
  event: eventSchema,
  locale: z.string().openapi({ description: "The store language it is in." }),
  email: z.object({
    subject: z.string().max(TEMPLATE_LIMITS.subject),
    body: z.string().max(TEMPLATE_LIMITS.emailBody).openapi({ description: "Plain text with `{{variables}}`; the store's email frame (logo, order summary) goes around it." }),
  }),
  sms: z.object({ body: z.string().max(TEMPLATE_LIMITS.smsBody) }),
  customized: z.object({ email: z.boolean(), sms: z.boolean() }).openapi({
    description: "Whether this language's own wording is stored; otherwise it is the platform's words (default language) or each field falls back to the default language's.",
  }),
  variables: z.array(z.string()).openapi({ description: "The `{{variables}}` this message may use; any other is refused." }),
  revision: z.number().int().nonnegative().openapi({ description: "The templates' revision: send it as `expectedRevision` to change one. Any template change advances it." }),
}).openapi("NotificationTemplateResource");

const templateEnvelope = successEnvelope(z.object({ notificationTemplate: NotificationTemplateResource }));

app.openapi(createRoute({
  operationId: "dashboard.resources.notification_templates.list",
  // The stable app API's notification templates (resources-notification-templates.ts):
  // read with the store settings (read_settings), written with the wording
  // permission (write_notification_templates); never the sending setup.
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT, PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT] },
  // Customer message wording (routes/admin/resources-notification-templates.ts,
  // write_notification_templates): what the store sends buyers from its own
  // address, so approval treats a change as security (as the dashboard's).
  when: "Use when an app reads the wording of customer emails and SMS in each store language.",
  method: "get",
  path: "/notification-templates",
  tags: TAGS,
  summary: "List customer message templates",
  description: "Every message's email and SMS wording in each of the store's languages (or `locale`'s), by language then message.",
  request: { query: z.object({ locale: localeSchema.optional(), ...boundedPageQuery(PAGE_BOUND) }) },
  responses: {
    200: jsonResponse("A page of templates", successEnvelope(z.object({ notificationTemplates: z.array(NotificationTemplateResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const views = await listNotificationTemplateViews(c.get("db"), { locale: query.locale });
  const key = (view: { locale: string; event: string }) => `${view.locale}:${view.event}`;
  const page = boundedPage([...views].sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0)), {
    name: "notification_templates",
    cursor: query.cursor,
    limit: query.limit,
    id: key,
    sort: { kind: "text", value: key },
  });
  return ok(c, { notificationTemplates: page.items.map((view) => ({ ...view, variables: [...view.variables] })), nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.notification_templates.get",
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT, PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT] },
  when: "Use when an app reads one customer message's email and SMS wording in a language.",
  method: "get",
  path: "/notification-templates/{event}",
  tags: TAGS,
  summary: "Get one customer message's template in a language",
  request: { params: z.object({ event: eventSchema }), query: z.object({ locale: localeSchema.optional() }) },
  responses: { 200: jsonResponse("The template", templateEnvelope), ...readResponses },
}), async (c) => {
  const view = await getNotificationTemplateView(c.get("db"), c.req.valid("param").event, c.req.valid("query").locale);
  return ok(c, { notificationTemplate: { ...view, variables: [...view.variables] } });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.notification_templates.update",
  permission: { anyOf: [PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT, PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT] },
  agent: { impact: "security", revision: "required", batch: "forbidden" },
  when: "Use when an app changes the wording of one customer email or SMS in a store language.",
  method: "patch",
  path: "/notification-templates/{event}",
  tags: TAGS,
  summary: "Change one customer message's wording in a language under the revision you read",
  description: "Patch semantics: a field left out keeps its wording. Wording equal to its fallback (the platform's words in the default language, the default language's in another) is not stored, so a later change of the fallback reaches it. Every text must be non-empty and use only the message's `variables` (400 names the field). Buyers receive the new wording from the next message.",
  request: {
    params: z.object({ event: eventSchema }),
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().nonnegative().openapi({ description: "The `revision` you read; a template change since is refused with 409 and nothing is saved." }),
      locale: localeSchema.optional(),
      email: z.object({
        subject: z.string().max(TEMPLATE_LIMITS.subject).optional(),
        body: z.string().max(TEMPLATE_LIMITS.emailBody).optional(),
      }).strict().optional(),
      sms: z.object({ body: z.string().max(TEMPLATE_LIMITS.smsBody).optional() }).strict().optional(),
    }).strict().refine((value) => value.email !== undefined || value.sms !== undefined, "Send email, sms or both.")),
  },
  responses: { 200: jsonResponse("The template", templateEnvelope), ...writeResponses },
}), async (c) => {
  const { event } = c.req.valid("param");
  const { expectedRevision, ...input } = c.req.valid("json");
  const view = await updateNotificationTemplate(c.get("db"), { event, ...input }, { expectedRevision });
  return ok(c, { notificationTemplate: { ...view, variables: [...view.variables] } });
});

export { app as adminResourceNotificationTemplateRoutes };
