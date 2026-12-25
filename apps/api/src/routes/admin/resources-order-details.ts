// Correcting an order after it was placed, in the stable app API
// (operation-registry/README.md), mounted at /admin/resources: `orders.update`
// changes the buyer's contact and the order's shipping and billing addresses
// through the dashboard's own edit (core `updateOrderDetails`): the same
// address rules, the same states that allow it (until anything is sent), the
// same customer re-filing on a new phone, one `details_edited` timeline line
// and the `order.updated` webhook. Items and their tax stay as placed (they
// change through the dashboard's quote-backed amendment); so does the delivery
// charge unless `deliveryCharge: "update"` takes the new address's. An
// app sets a contact field only with the read_customer_* scope that reads it.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { ProtectedCustomerData } from "@scalius/shared/plugins/protected-data";
import { orderDetailsEditSchema, updateOrderDetails } from "@scalius/core/modules/orders";
import { adminRouter } from "./admin-router";
import { assertContactWriteAllowed } from "./contact-access";
import { orderDeliveryChangeSchema } from "./orders/delivery-change";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { OrderResource, readOrderResource } from "./order-resource";
import { requestActorId } from "./request-actor";
import { orderBillingAddressInputSchema, orderBillingFieldsOf, orderShippingFieldsOf, postalAddressLinesInputSchema } from "../../schemas/postal-address";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { ok } from "../../utils/api-response";
import { ValidationError } from "../../utils/api-error";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const orderUpdateBody = z.object({
  expectedRevision: z.number().int().min(1).openapi({
    description: "The order `revision` you read (orders.get, or any order write's answer); a change since is refused with 409 `order_revision_conflict` and nothing changes.",
  }),
  contact: z.object({
    name: z.string().trim().min(1).max(100).optional().openapi({ description: "Needs read_customer_names." }),
    email: z.string().trim().email().max(254).nullable().optional().openapi({ description: "Null removes it. Needs read_customer_emails." }),
    phone: z.string().trim().min(7).max(16).optional().openapi({
      description: "Needs read_customer_phones. A new phone files the order under that phone's customer (unless a storefront account owns the order).",
    }),
  }).strict().optional().openapi({ description: "The buyer's contact: only the fields sent change." }),
  shippingAddress: postalAddressLinesInputSchema.optional().openapi({
    description: "Replaces where the order ships, checked by its country's rules (the store's delivery places under `placeIds`); the recipient stays as it was. Only for an order that ships (`requiresShipping`). Needs read_customer_addresses.",
  }),
  billingAddress: orderBillingAddressInputSchema.nullable().optional().openapi({
    description: "Replaces the billing address; null makes the shipping address bill (an order that ships nothing then has none). `name` left out keeps the billing name it had. Needs read_customer_addresses, and read_customer_names to send `name`.",
  }),
  deliveryCharge: z.enum(["update", "keep"]).optional().openapi({
    description: "For a shipping address of another delivery method: `update` moves the order to that method's charge (its total, what is due and what is to give back follow), `keep` leaves the charge. Left out: kept. The answer's `deliveryChange` says what the address costs either way.",
  }),
}).strict();

type OrderUpdateBody = z.output<typeof orderUpdateBody>;

/** Where each field of the core's flat edit sits in this body, for a refusal's issue path. */
const BODY_PATH: Record<string, readonly string[]> = {
  customerName: ["contact", "name"],
  customerPhone: ["contact", "phone"],
  customerEmail: ["contact", "email"],
  shippingCountryCode: ["shippingAddress", "countryCode"],
  shippingAddress: ["shippingAddress", "line1"],
  shippingAddressLine2: ["shippingAddress", "line2"],
  shippingDependentLocality: ["shippingAddress", "dependentLocality"],
  shippingLocality: ["shippingAddress", "locality"],
  shippingAdminArea: ["shippingAddress", "adminArea"],
  shippingPostalCode: ["shippingAddress", "postalCode"],
  shippingCompany: ["shippingAddress", "company"],
  city: ["shippingAddress", "placeIds", "city"],
  zone: ["shippingAddress", "placeIds", "zone"],
  area: ["shippingAddress", "placeIds", "area"],
  billingCountryCode: ["billingAddress", "countryCode"],
  billingName: ["billingAddress", "name"],
  billingCompany: ["billingAddress", "company"],
  billingAddress: ["billingAddress", "line1"],
  billingAddressLine2: ["billingAddress", "line2"],
  billingDependentLocality: ["billingAddress", "dependentLocality"],
  billingLocality: ["billingAddress", "locality"],
  billingAdminArea: ["billingAddress", "adminArea"],
  billingPostalCode: ["billingAddress", "postalCode"],
};

/** The contact categories this body writes, each with the field that writes it. */
function contactWrites(body: OrderUpdateBody): Array<readonly [string, ProtectedCustomerData]> {
  const writes: Array<readonly [string, ProtectedCustomerData]> = [];
  if (body.contact?.name !== undefined) writes.push(["contact.name", "name"]);
  if (body.contact?.email !== undefined) writes.push(["contact.email", "email"]);
  if (body.contact?.phone !== undefined) writes.push(["contact.phone", "phone"]);
  if (body.shippingAddress !== undefined) writes.push(["shippingAddress", "address"]);
  if (body.billingAddress !== undefined) writes.push(["billingAddress", "address"]);
  if (body.billingAddress?.name !== undefined) writes.push(["billingAddress.name", "name"]);
  return writes;
}

/** The core's flat edit of this body, checked by the dashboard edit's own rules. */
function orderDetailsEditOf(body: OrderUpdateBody) {
  const { billingName, ...billing } = body.billingAddress === undefined ? {} : orderBillingFieldsOf(body.billingAddress);
  const parsed = orderDetailsEditSchema.safeParse({
    expectedVersion: body.expectedRevision,
    ...(body.contact?.name !== undefined ? { customerName: body.contact.name } : {}),
    ...(body.contact?.phone !== undefined ? { customerPhone: body.contact.phone } : {}),
    ...(body.contact?.email !== undefined ? { customerEmail: body.contact.email } : {}),
    ...(body.shippingAddress ? orderShippingFieldsOf(body.shippingAddress) : {}),
    ...billing,
    // A billing name left out keeps the stored one (the core reads undefined as keep).
    ...(body.billingAddress?.name !== undefined ? { billingName } : {}),
    ...(body.deliveryCharge !== undefined ? { deliveryCharge: body.deliveryCharge } : {}),
  });
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 20).map((issue) => {
    const [field, ...rest] = issue.path.filter((key) => typeof key !== "symbol");
    const at = field === undefined ? [] : BODY_PATH[String(field)] ?? [field];
    return { path: [...at, ...rest], message: issue.message };
  });
  throw new ValidationError(issues[0]?.message ?? "Check the order.", { issues });
}

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.update",
  permission: PERMISSIONS.ORDERS_EDIT,
  // The dashboard's details edit (core updateOrderDetails) under the order's
  // required revision. Like dashboard.orders.update_details, a new phone or
  // delivery address changes who receives the goods and pays on delivery, and
  // whoever proves the order's phone or email sees the order: an agent's
  // change of one waits for the owner.
  agent: {
    revision: "required",
    batch: "forbidden",
    moneyFields: {
      read: "dashboard.resources.orders.get",
      preconditions: [{ input: "/body/expectedRevision", read: "/data/order/revision" }],
      fields: {
        "/body/contact/phone": "/data/order/contact/phone",
        "/body/contact/email": "/data/order/contact/email",
        "/body/shippingAddress/countryCode": "/data/order/shippingAddress/countryCode",
        "/body/shippingAddress/line1": "/data/order/shippingAddress/line1",
        "/body/shippingAddress/line2": "/data/order/shippingAddress/line2",
        "/body/shippingAddress/dependentLocality": "/data/order/shippingAddress/dependentLocality",
        "/body/shippingAddress/locality": "/data/order/shippingAddress/locality",
        "/body/shippingAddress/adminArea": "/data/order/shippingAddress/adminArea",
        "/body/shippingAddress/postalCode": "/data/order/shippingAddress/postalCode",
        "/body/shippingAddress/company": "/data/order/shippingAddress/company",
        "/body/shippingAddress/placeIds": "/data/order/shippingAddress/placeIds",
        "/body/deliveryCharge": null,
      },
    },
  },
  when: "Use when an app corrects an unshipped order's customer name, phone, email, delivery or billing address (an address check, a confirmation call).",
  method: "patch",
  path: "/orders/{id}",
  tags: ["App API - Orders"],
  summary: "Correct an order's contact and addresses",
  description: "Changes the buyer's contact and the order's shipping and billing addresses under the order's revision, as staff do on the order page: only the fields sent change, and a request that changes nothing answers the order as it is. Allowed until anything is sent (no shipment, hand-over or courier booking; not archived, cancelled or completed); otherwise 409 `conflict` naming why. Lines, their tax and the market stay as placed (they change through the order page's amendment). So does the delivery charge, unless the new shipping address belongs to another delivery method and `deliveryCharge` is `update`; `deliveryChange` answers what the address costs, and 409 `conflict` with a `delivery_charge_*` `reason` says why the total can't change. A refused address answers 400 `validation_error` with `reason` `address_invalid` (shipping) or `billing_address_invalid`, each issue naming the field within that address. Each contact field needs the read_customer_* scope that reads it, refused before the order is read with 403 `contact_scope_required` naming every field and scope missing. A new phone files a guest order under that phone's customer. The order's timeline records the edit (by the app) and `order.updated` follows. Answers the order.",
  request: { params: z.object({ id: z.string().min(1).max(128) }), headers: idempotencyKeyHeaderSchema, body: jsonBody(orderUpdateBody) },
  responses: { 200: jsonResponse("The order", successEnvelope(z.object({ order: OrderResource, deliveryChange: orderDeliveryChangeSchema.nullable() }))) },
  errors: [409],
}), async (c) => {
  const body = c.req.valid("json");
  assertContactWriteAllowed(c, contactWrites(body));
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const { deliveryChange } = await updateOrderDetails(db, orderId, orderDetailsEditOf(body), requestActorId(c));
  return ok(c, { order: await readOrderResource(db, orderId), deliveryChange });
});

export { app as adminResourceOrderDetailsRoutes };
