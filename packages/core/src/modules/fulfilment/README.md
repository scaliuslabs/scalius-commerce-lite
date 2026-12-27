# Fulfilment

The `fulfilment` domain records the actions that hand an order's units to the buyer: own-rider parcels, courier bookings and their repair, pickup at the counter, services performed, automatic digital and gift-card delivery, and delivery outcomes (delivered, COD collected, failed, returned). Every action writes the fulfilment ledger. This document is for contributors who change handover actions.

## Owns

| Table | Purpose |
|-------|---------|
| `order_fulfillments` | One row per handover action: `kind` (`ship`, `pickup`, `digital`, `gift_card`, `service`), `status` (`active`, `voided`), `request_key`, `shipment_id`, `actor_type`, `cash_collected_minor`, `location_id`. |
| `order_fulfillment_lines` | The units one action covers: `order_item_id`, `quantity`. |
| `order_line_messages` | A line's delivery message (a sign-in, an instruction, an https link), sealed like a licence key: `body_ciphertext` (null once removed), `has_link`, `revision`. One per buyer row; `line-messages.ts` is its only writer (rules/orders/buyer-line-delivery-message.md). |

- `ledger.ts` is the only writer of both tables. `order_items.fulfilled_quantity` is a trigger projection of the active lines. Never write it.
- `(order_id, request_key)` is unique, so a retry returns the first result. `shipment_id` is unique. A fulfilment only moves `active` to `voided`, and its lines never change. A row linked to a parcel cannot be deleted. Triggers refuse a line beyond what is left to send.
- The tables are private to staff (no DVC dependency).

## Actions

Routes mount under `/api/v1/admin/orders` (`apps/api/src/routes/admin/orders/fulfilments.ts`, `bulk.ts`, `orders-status.ts`). Every route needs `orders.manage_shipments`, except `POST /{id}/cod` (`orders.edit`).

| Action | Function | Route |
|--------|----------|-------|
| Hand over lines: own rider (`ship`), buyer collected (`pickup`), service done (`service`) | `recordOrderFulfilment()` | `POST /{id}/fulfillments` |
| Void a parcel that came back | `voidOrderFulfilment()` | `POST /{id}/fulfillments/{fulfillmentId}/void` |
| Mark a pickup order ready | `markOrderReadyForPickup()` | `POST /{id}/pickup-ready` |
| Mark confirmed orders as sent (own courier) | `bulkFulfillOrders()` | `POST /bulk-fulfill` |
| Book a courier parcel | `bulkShipOrders()` (one order) | `POST /{id}/shipments` |
| Book couriers in bulk | `bulkShipOrders()` | `POST /bulk-ship` |
| Repair a booking | `reconcileOrderShipment()` | `POST /{id}/shipments/{shipmentId}/reconcile` |
| Resolve an unknown booking by courier lookup | `lookupUnknownOrderShipment()` | `POST /{id}/shipments/{shipmentId}/resolve-unknown/lookup` |
| Resolve an unknown booking by merchant attestation | `resolveUnknownOrderShipment()` | `POST /{id}/shipments/{shipmentId}/resolve-unknown` |
| Mark delivered (paid order, own rider, all sent) | `markOrderDelivered()` | `POST /{id}/mark-delivered` |
| COD collected or failed | `processCodAction()` | `POST /{id}/cod` |
| Delete a parcel | `assertShipmentDeletable()` guards it | `DELETE /{id}/shipments/{shipmentId}` |
| Write, replace or remove a line's delivery message (`orders.manage_digital_access`) | `setOrderLineMessage()` | `PUT /{id}/items/{itemId}/delivery-message` |
| Read it back to edit it (`orders.manage_digital_access`) | `revealStaffOrderLineMessage()` | `POST /{id}/items/{itemId}/delivery-message/reveal` |

Courier status checks (`POST /{id}/shipments/{shipmentId}/refresh`, and the scheduled ask of silent parcels in `apps/api/src/background/courier-checks.ts`) live in the API layer. They call `followParcel()`, as the courier's push does. Staff's "Cancel booking" (`POST /{id}/shipments/{shipmentId}/cancel`, `cancelCourierParcel()`) asks the courier first and writes only its "cancelled".

### Hand over (`recordOrderFulfilment`)

1. A repeated `requestKey` (a UUID) returns the first fulfilment with `replayed: true`.
2. The order must be `confirmed`, `shipped` or `delivered`, with no shipment claim, refund or payment-session attempt in flight and no open hold.
3. The requested lines, or every unsent unit of that kind, must fit what is left to send (`unitsLeftSql`: never a unit whose money went back).
4. One batch: the order version CAS, the own-rider `delivery_shipments` row for `ship` (`provider_type = manual`, status `in_transit`), the fulfilment with its lines, and the order's derived `fulfillment_status` after them.
5. The units leave stock in the same batch (`prepareHandOverStock()`, `inventory`), for a part of the order too: rules/inventory/stock-leaves-with-its-parcel.md. The last `ship` line moves a `confirmed` order to `shipped`. The result carries `statusChange` for the shipped notification.
6. The last `pickup` or `service` line of an order that ships nothing delivers it through the money gate. `cashReceivedMinor` (COD only, integer minor units) is recorded with it. The hand-over, its cash, the status it brings the order to and the stock are one batch, so a repeated request key never finds a step missing. When money is still due, the result says `awaitingPayment`.
7. Before the last physical handover, `assertOrderStockCoverable()` refuses when the order's location lacks the physical units (digital units are checked where they are).

### Void and pickup

- Void is allowed for an active own-rider, pickup or service fulfilment of a `confirmed` order. `fulfilmentVoidBlockedReason()` (`orders`) is the one rule; the dashboard shows it as `canVoid`. Courier parcels follow the courier. A delivered parcel or a shipped order cannot be voided: a parcel that comes back is taken back (`takeParcelBack()`).
- Void sets the parcel `returned` and puts the units back on the unsent list and the shelf, held for the order (`prepareTakenBackStock()`), unless its money is back. How the order stands then is `onceTakenBack()`. Returns never write the ledger: a returned unit stays fulfilled.
- `markOrderReadyForPickup()` needs `shipping_method_kind = pickup`. It sets `orders.pickup_ready_at` and writes the `order_ready_for_pickup` outbox row in one batch. A repeat returns the first mark.

## Courier bookings and reconciliation

- `bulkShipOrders()` validates 1 to 90 unique order ids and checks provider readiness once. Per order it claims the shipment (a lease in `order-kernel`), calls `createShipment()` in `delivery`, then CAS-updates the order to `shipped`, records the ledger and reconciles stock.
- `recordCourierBookingFulfilment()` records every unsent `ship` line as one system fulfilment linked to the parcel (`request_key = courier:<shipment id>`). It is idempotent. A parcel whose hand-over a cancelled booking voided, and that the courier has after all, is handed over again.
- `followParcel()` has the order, its ledger and its stock follow a parcel's new state, whoever reported it. A `cancelled` one is one write (`takeBackHandOver()`).
- `syncCourierFulfilmentFromShipment()` hands the units over with the first word only a courier who has the parcel can say (`COURIER_HAS_PARCEL_STATUSES`), before the order moves.
- `takeParcelBack()` is the one way a parcel comes back into the shop: staff press "It is here", and one write makes a received return of what it carried. No courier's word puts a unit on sale (rules/shipping/parcel-back-is-one-press.md).
- `giveOrderItsLifeBack()`: a parcel of a cancelled or refunded order reached its buyer, and staff say so. The order becomes delivered with its price due, then the courier's word is applied as any other (rules/shipping/buyer-has-it-wins.md). `readClosedOrderQuestion()` is what the order page asks.
- A courier's word the order or its stock cannot follow holds the parcel with the reason (`holdUnfollowed()`, `delivery`). The parcel goes on along its road all the same (`waitingParcel()`); only its order waits, and Repair has it follow from where the parcel is.
- An uncertain courier outcome leaves the shipment `reconcile_required` with the claim held. `reconcileOrderShipment()` finishes local work from stored evidence and never calls the courier again; a shipment status past "booked" (delivered, returned) then moves the order as a courier push would. It refuses a shipment whose provider outcome is unknown.
- A claim outlives its 15-minute lease until its attempt is resolved (`order-kernel/shipment-claim.ts`). `sweepExpiredShipmentClaims()` (with the refund reconciliation job, over the partial claim index with a cursor) releases an attempt that booked nothing, finishes a booked one as Repair does (at most `bookedClaimsPerRun` a run, less the refund attempts the job finalized or failed first: one at small capacity, none in a run that finalized a refund; a still-processing re-check takes none) and holds an unknown outcome. A booked claim past that budget waits (the cursor stops just before it) while the claims behind it are still released or held. A courier push for a booking that still claims its order finishes it and answers 503 with `Retry-After`, so the status applies on the resend. Every write that ends a claim (`clearShipmentClaim`, a staff resolution, a deleted attempt) makes the order's parked payment events due at once: a provider payment refused only because a claim locked the order waits uncounted (`requeueShipmentClaimParkedPaymentEvents`), so it is recorded once the claim goes and never runs out of retries. A finisher that lost a race writes nothing (the mark and hold require the claim it read); a leftover mark on a finished booking is restored to its courier status.
- An unknown outcome resolves only through `lookupUnknownOrderShipment()` (the courier's `findShipment`) or `resolveUnknownOrderShipment()`. The attestation needs the current order version, a UUID `operationKey`, an evidence source (`courier_portal` or `courier_support`), a note of 8 to 500 characters and `confirmationAccepted`. Outcomes: `confirmed_existing` (needs `externalId`), `confirmed_not_created`, `confirmed_cancelled`. `confirmed_not_created` and `confirmed_cancelled` release the lock only on the staff's search of the courier: the note names the order ID (the id couriers know). A courier lookup only vetoes (it is positive-only, and some couriers have none); a lookup that could not run, a courier app that is not loaded or unreadable courier settings refuse the release, except on `courier_support` evidence. A delivery provider with a shipment still being booked or reconciled cannot be deleted. Courier status maps: `delivery/tracking.ts`.

## Delivery outcomes

`processCodAction()` runs under a CAS on the order version, with no shipment claim, refund or payment-session attempt in flight.

| Action | Allowed when | Effect |
|--------|--------------|--------|
| `collected` | order `shipped`, `delivered` or `completed` (`confirmed` when nothing ships) | Records all the cash the rider brought (`prepareCODCollection()`): what the order owed pays it, the rest is money to return. Moves the order to `delivered` (a completed one stays so), takes its stock and marks provider-less parcels delivered, in one batch: all of it or none. An existing record is a retry signal, except on an already delivered order (conflict). |
| `failed` | order `shipped`, or `confirmed` with a part-sent order | Records the attempt (`not_home`, `refused`, `no_cash`, `wrong_address`, `other`) and fails every own-courier parcel still out. |

`markOrderDelivered()` serves a paid order that an own rider sent in full: it needs status `shipped` and no unsent `ship` unit.

## Automatic fulfilment

- `autoFulfilOrder()` hands over `digital` and `gift_card` lines of a settled order (`paid` or `partially_refunded`): per type, one fulfilment for the lines that can be handed over now (`request_key = auto:<type>:<hash of the units>`). A line with nothing ready, a short key pool or a gift card with no value stays owed with a staff alert, and a later run hands over only what is missing. A repeated run fails on the unique key; a concurrent run that handed the same units over under another key fails the batch's obligations guard (it snapshots each line's handed-over quantity). Either does nothing.
- `FULFILLER_REGISTRY` (`registry.ts`) maps a line type to `manual` (`ship`, `pickup`, `service`) or an automatic fulfiller (`auto/digital.ts`, `auto/gift-card.ts`). A type without a fulfiller fails closed at cart validation and checkout (`fulfilment_unavailable`).
- A fulfiller returns statements that run in the same batch as the ledger rows. The digital fulfiller creates entitlements or takes keys from the pool. When the pool is short it writes a staff alert, delivers nothing and fails the run. A digital-only order becomes `delivered` once everything is handed over.
- With `checkout.autoFulfilMode = after_confirmation` (the `checkout` settings document; Settings → Checkout → Downloads and gift cards), delivery waits until staff confirm the order. An unreadable setting also waits. A held order waits for release.
- Holds and handover serialise (`hold-window.ts`). An app's hold comes from its `order.created` handler, after the order committed, so an order also waits while an active app granted `write_orders` and `order.created` (active when the order was placed) has not finished that delivery, at most `AUTO_FULFIL_HOLD_WINDOW_SECONDS` (10 minutes) after the order was placed; the delivery's success runs the order again, and the sweep takes it after the window. Each handover batch starts with a guard that no hold is open, so a hold committed during a run stops it before anything is handed over.
- Triggers: `runOrderAutoFulfil` (`apps/api/src/background/auto-fulfil.ts`) right after the response when payment settles, checkout commits, COD is collected or cash is taken; and `sweepAutoFulfilment()`, which runs in the cron's sweep rotation (every 15 minutes on standard capacity profile, about every 20 minutes at small capacity). The sweep walks a cursor over the partial index `order_items_auto_pending_idx` (owed `digital` and `gift_card` lines), at most `storeLimits().background.autoFulfilPerRun` orders a run (1 at small capacity, 50 at standard capacity).

## Rules

- Move order status only through `applyOrderStatusChange()` (`orders`) or the CAS paths in this domain. The state machine and the locks live in `order-kernel`. Cash at the door does not deliver an order that was not shipped.
- Commit local state before a courier call. Never call the courier a second time to repair local state.
- A `/bulk-ship` request books at most the store's `bulkOrders.ship` orders (1 at small capacity, 20 at standard capacity) and returns the rest as `remaining`; the dashboard sends those in its next request. Money, item count and contents come from the saved order, never from the request.
