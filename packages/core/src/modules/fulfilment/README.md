# Fulfilment

The actions that hand an order's units to the buyer: own-rider parcels, courier bookings and their repair, pickup at the counter, services performed, automatic digital and gift-card delivery, and delivery outcomes. Every action writes the fulfilment ledger.

## Owns

| Table | Purpose |
|-------|---------|
| `order_fulfillments` | One row per handover action: `kind` (`ship`, `pickup`, `digital`, `gift_card`, `service`), `status` (`active`, `voided`), `request_key`, `shipment_id`, `cash_collected_minor`, `location_id`. |
| `order_fulfillment_lines` | The units one action covers: `order_item_id`, `quantity`. |
| `order_line_messages` | A line's delivery message (a sign-in, an instruction, an https link), sealed like a licence key: `body_ciphertext` (null once removed), `revision`. One per buyer row. |

- `ledger.ts` is the only writer of the first two, `line-messages.ts` of the third. `order_items.fulfilled_quantity` is a trigger projection of the active lines: never write it.
- `(order_id, request_key)` is unique, so a retry returns the first result. `shipment_id` is unique. A fulfilment only moves `active` to `voided`, and its lines never change. A row linked to a parcel cannot be deleted. Triggers refuse a line beyond what is left to send.
- A return never writes the ledger: a returned unit stays fulfilled.

## Rules

- Move order status only through `applyOrderStatusChange()` (`orders`) or the CAS paths in this domain. The state machine and the locks live in `order-kernel`.
- Commit local state before a courier call. Never call the courier a second time to repair local state.
- Money, item count and contents come from the saved order, never from the request.
- A `/bulk-ship` request books at most the store's `bulkOrders.ship` orders (1 at small capacity, 20 at standard) and returns the rest as `remaining` for the next request.

## Actions

Routes mount under `/api/v1/admin/orders` (`apps/api/src/routes/admin/orders/fulfilments.ts`, `bulk.ts`, `orders-status.ts`) and each declares its permission. Handing over, booking a courier and moving parcels need `orders.manage_shipments`; a line's delivery message needs `orders.manage_digital_access`; recording collected cash (`POST /{id}/cod`, `POST /bulk-cod-collect`) needs `orders.record_payment`, and starting or failing cash on delivery `orders.edit`.

### Hand over (`recordOrderFulfilment`, `POST /{id}/fulfillments`)

- The order must be `confirmed`, `shipped` or `delivered`, with no shipment claim, refund or payment-session attempt in flight and no open hold.
- The requested lines, or every unsent unit of that kind, must fit what is left to send (`unitsLeftSql`: never a unit whose money went back). Before the last physical handover, `assertOrderStockCoverable()` refuses when the order's location lacks the units.
- One batch holds the order version CAS, the own-rider parcel (`provider_type = manual`, `in_transit`), the fulfilment with its lines, the stock that leaves, any cash and the status it brings the order to. So a repeated request key never finds a step missing.
- The last `ship` line moves a `confirmed` order to `shipped`. The last `pickup` or `service` line of an order that ships nothing delivers it, once its money is settled: `cashReceivedMinor` (COD only) is recorded with it, and while money is still due the result says `awaitingPayment`.

### Void, take back, pickup

- `voidOrderFulfilment()` voids an active own-rider, pickup or service fulfilment of a `confirmed` order; `fulfilmentVoidBlockedReason()` (`orders`) is the one rule, shown as `canVoid`. The units go back on the unsent list and the shelf, held for the order, unless their money is back.
- `takeParcelBack()` (`POST /{id}/shipments/{shipmentId}/back`) is the one way a parcel comes back into the shop: staff press "It is here", and one write makes a received return of what it carried. No courier's word puts a unit on sale. With `sendAgain` the units stay the order's, to be sent again.
- `markOrderReadyForPickup()` needs `shipping_method_kind = pickup`. It sets `orders.pickup_ready_at` and queues the `order_ready_for_pickup` message in one batch. A repeat returns the first mark.

### Delivery outcomes

`processCodAction()` runs under a CAS on the order version, with no shipment claim, refund or payment-session attempt in flight.

| Action | Allowed when | Effect |
|--------|--------------|--------|
| `start` | An online order with money still due and no download or gift card on it | The order becomes cash on delivery |
| `collected` | Order `shipped`, `delivered` or `completed` (`confirmed` when nothing ships) | Records all the cash the rider brought: what the order owed pays it, the rest is money to return. Moves the order to `delivered` (a completed one stays so), takes its stock and marks provider-less parcels delivered, all in one batch. A repeat with the same collector and amount changes nothing; on an order already delivered it is a conflict (`cod_already_collected`) |
| `failed` | Order `shipped`, or `confirmed` with a part-sent order | Records the attempt (`not_home`, `refused`, `no_cash`, `wrong_address`, `other`) and fails every own-courier parcel still out |

`markOrderDelivered()` serves an order that is sent in full with no unsent `ship` unit. One that still owes money is refused, unless it is on payment terms or cash on delivery: `collected` then records the cash on the delivered order.

## Courier bookings

- `bulkShipOrders()` validates 1 to 90 unique order ids and checks provider readiness once. Per order it claims the shipment (a lease in `order-kernel`), calls `createShipment()` in `delivery`, then moves the order to `shipped`, records the ledger (`recordCourierBookingFulfilment()`, every unsent `ship` line) and its stock. "Cancel booking" (`cancelCourierParcel()`) asks the courier first and writes only its "cancelled".
- `followParcel()` has the order, its ledger and its stock follow a parcel's new state, whoever reported it: the courier's push, a status check, or a scheduled ask. A report the order or its stock cannot follow holds the parcel with the reason (`holdUnfollowed()`): the parcel goes on along its road, only its order waits, and Repair has it follow from where the parcel is.
- `giveOrderItsLifeBack()`: a parcel of a cancelled or refunded order reached its buyer, and staff say so. The order becomes delivered with its price due, then the courier's word is applied as any other.
- **An uncertain booking** leaves the shipment `reconcile_required` with the claim held. `reconcileOrderShipment()` ("Repair") finishes local work from stored evidence, never calls the courier again, and refuses a shipment whose provider outcome is unknown.
- **An unknown outcome** resolves only through `lookupUnknownOrderShipment()` (the courier's `findShipment`) or staff's attestation, `resolveUnknownOrderShipment()`. "Not created" and "cancelled" release the lock only on the staff's own search of the courier, whose note names the order ID. A courier lookup only vetoes; one that could not run refuses the release, except on `courier_support` evidence. A delivery provider with a shipment still being booked or reconciled cannot be deleted.
- **A claim outlives its 15-minute lease** until its attempt is resolved. `sweepExpiredShipmentClaims()` releases an attempt that booked nothing, finishes a booked one as Repair does (`bookedClaimsPerRun`: 1 a run at small capacity, 10 at standard, less the refund attempts the same job finished) and holds an unknown outcome. A courier push for a booking that still claims its order finishes it and answers 503 with `Retry-After`, so the status applies on the resend.
- A payment refused only because a claim locked its order waits uncounted, and every write that ends the claim makes it due at once (`requeueShipmentClaimParkedPaymentEvents`), so it never runs out of retries.

## Automatic fulfilment

- `autoFulfilOrder()` hands over `digital` and `gift_card` lines of a settled order (`paid` or `partially_refunded`), one fulfilment per type for the lines that can go now. A line with nothing ready, a short key pool or a gift card with no value stays owed with a staff alert, and a later run hands over only what is missing. A repeated or concurrent run fails its batch and does nothing. A digital-only order becomes `delivered` once everything is handed over.
- `FULFILLER_REGISTRY` (`registry.ts`) maps a line type to `manual` (`ship`, `pickup`, `service`) or an automatic fulfiller, whose statements run in the same batch as the ledger rows. A type without one fails closed at cart validation and checkout (`fulfilment_unavailable`).
- With `checkout.autoFulfilMode = after_confirmation` (Settings, Checkout, Downloads and gift cards), delivery waits until staff confirm the order. An unreadable setting also waits, and a held order waits for release.
- An app's hold comes from its `order.created` handler, after the order committed. So an order also waits while an active app granted `write_orders` and `order.created` has not finished that delivery, at most 10 minutes after the order was placed (`AUTO_FULFIL_HOLD_WINDOW_SECONDS`). Each handover batch starts with a guard that no hold is open.
- It runs right after the response when payment settles, checkout commits or cash is taken, and in `sweepAutoFulfilment()` (every 15 minutes at standard capacity, about every 20 at small; at most 1 order a run at small capacity, 50 at standard).
