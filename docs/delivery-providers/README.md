# Delivery providers

Every courier is an app's provider (`<plugin id>:<provider id>`); core has no courier of its own. Pathao and Steadfast are providers of the Bangladesh pack (`plugins/bangladesh/src/couriers.ts`; status maps `mapPathaoStatus` and `mapSteadfastStatus`). A merchant adds a courier under Settings > Shipping > Couriers and enters its keys on the app's page. Readiness, the connection test and the booking form come from the app. To build one, see "Build a courier" in the [provider guide](../../packages/plugin-sdk/docs/providers.md).

| Courier | Auth | Webhook URL and proof | Lookup by order id |
|---------|------|------------------|--------------------|
| Pathao (`scalius.bangladesh:pathao`) | API V2.0 key: an API token the app renews with its refresh token. Production `courier-api.pathao.com`, sandbox `courier-api-sandbox.pathao.com` | `/api/v1/webhooks/couriers/scalius.bangladesh:pathao`, `X-PATHAO-Signature` | none |
| Steadfast (`scalius.bangladesh:steadfast`) | `Api-Key` and `Secret-Key` headers. Production only, no sandbox | `/api/v1/webhooks/couriers/scalius.bangladesh:steadfast`, `Authorization: Bearer` | by invoice |
| Another courier app | the app's own settings | `/api/v1/webhooks/couriers/{id}` when the app implements `verifyWebhook` | when the app implements `findShipment` |

## Rules

- Courier keys are dashboard data, never environment variables. The app's settings seal secrets with `CREDENTIAL_ENCRYPTION_KEY`; after rotating it, every key must be entered again.
- Pathao's webhook secret is not its API token. Without one, a Pathao push is refused with 503, so Pathao sends it again after the secret is saved. Steadfast's webhook token may stay empty: its secret key is then the bearer token.
- A courier books only when its row is on and its app is active, approved for the courier port and set up: every key set, readable and not a placeholder.
- Book again only after the courier plainly refused. An unknown outcome keeps the order locked until the courier confirms or staff attest with evidence. Never read "not booked" from a 404, a failed lookup or an unknown status. Never attach a booking id without evidence that binds it to the provider and the order.
- Never log credentials, courier answers, buyer contact data, addresses or webhook bodies.

## Webhooks

`apps/api/src/routes/webhooks/couriers.ts` serves every push and gives the answer the app names.

1. Exactly one active provider row may use the courier, otherwise 401.
2. The app's `verifyWebhook` is the authentication: 401 when it refuses, 503 when its secret or settings are missing.
3. The shipment is found by its booking id within that row. A booking of another order is acknowledged and ignored.
4. The push is claimed once in `webhook_events`. A resend while the first is still being applied gets 503 with `Retry-After`.
5. The shipment machine applies the report and never drops it. Over a settled shipment, a late or vague report only keeps its words; one that contradicts it holds the shipment for staff, with the report.
