# Orders

The order record and everything staff and buyers do with it: lists and detail, manual orders, edits, archive, the status lifecycle, returns, invoices, receipts, account orders, order lookup and payment recovery. What other domains share (state machine, shipment, payment-session and refund locks, app facts) lives below it in `order-kernel`; storefront checkout is `checkout`; hand-over is `fulfilment`. The status table and each move's inventory effect are in [ARCHITECTURE.md](../../../../../docs/ARCHITECTURE.md#order-lifecycle). This file keeps what the code alone does not explain.

## Creating a manual order

- **The request key.** `buildAdminOrderCreateAttemptIdentity()` scopes the browser's `requestKey` to the actor and hashes the request; one key owns one order id and one stock reservation. A repeat of a committed request replays before anything is validated. A failed or stale one reclaims the same identity.
- **A key never changes meaning.** The same key with another payload is refused with the order id it already made, so the dashboard opens that order instead of risking a duplicate. While the first attempt still runs the form asks to retry shortly. A new key is allowed only once the old attempt is `failed`; an expired one is fenced to `failed` first, so an overdue worker cannot commit after it.
- **One batch.** `commitOrder()` (`commit-order.ts`) is the one commit of staff, app, agent and storefront orders: the attempt guard, stock holds, customer, order, items, tax, COD state, app facts and the replay response stand or fall together, so no compensating release exists. A batch that committed despite an error replays.
- Every item must name a live SKU of an active product, checked before anything is written.
- A past order (`placedAt`) is history: it stands on its own day and takes no stock (`pastOrderPlacedAt`).
- A new order keeps `inventoryAction = "reserved"`. Handing it over deducts the stock.

## Order money

All order money is integer minor units. `currency_code` is what the buyer sees and pays. The money chain records the conversion into the shop currency: `shop_currency`, `fx_rate` (a decimal string, shop units per presentment unit), `fx_source`, `fx_as_of`, `fx_locked_until` and the `*_shop_minor` totals. A same-currency order has rate "1", source `same_currency` and no quote times.

- Every commit writes the chain in the order insert (`orderMoneyChainColumns()`, `@scalius/shared/money-chain`), at the rate checkout locked. An edit rewrites the shop amounts at the order's own rate (`orderShopAmounts()`).
- Dashboard revenue sums `total_shop_minor`, and `customer_order_stats` counts what customers spent in the shop currency. Order lines hold presentment amounts only.
- Staff amounts arrive in minor units and are on the store's price increment (`onStoreIncrementMinor()`). For a cash on delivery order the quote, the create and an edit all refuse a total cash cannot collect exactly (`details.reason = "cash_on_delivery_amount"`).

## Editing an order

`buildOrderEditReadiness()` decides what can still change, with a reason code the dashboard words:

- **Details** (name, phone, email, delivery address) until the order ships, and again once its parcel was refused, cancelled or brought back. A changed phone links the order to that phone's customer. Money, items and tax snapshots are untouched.
- **Items** (products, quantities, discount, delivery charge) of any open order with something left to send, through `previewOrderEdit()` and `confirmOrderEdit()`. `orderItemsLockSql()` is the one lock, asked by the page, the preview and the write.

Both run `workOutEdit()` (`admin/order-edit.ts`), in this order:

1. `readEditableOrder()`: lines with the units that are fixed and why, recorded discounts, frozen tax, payments.
2. `planOrderEdit()`: pure. Units that stay keep their share of everything; what goes takes the rest (`changed-order-money.ts`).
3. `readOrderAsIf()`: what the order then owes, gives back and still sends, asked of the same SQL that says it of real rows, over the lines as they will be.
4. `prepareEditedOrderStock()`: each SKU's hold moves by the difference.

The confirm writes that plan in one batch and proves at its end that the rows say what the plan said. What an edit takes off a recorded discount is a row in `order_discount_reductions`; the placement's own rows never change (`allocationNowSql()` reads both). `order_amendments` keeps the order before and after. Where a placed order goes and how is written only by `placedDeliveryColumns()`.

## Archive

- Archive is admin-list visibility only: it sets `archivedAt` under the order version and changes nothing else. Restore clears it. A bulk archive takes 1 to 90 orders.
- Only `delivered`, `cancelled`, `completed`, `returned` and `refunded` orders are eligible. Active shipment claims, refund attempts, return receipts and hosted-payment setup block it.
- `deletedAt` puts away an online checkout that ended unpaid (`unplaced.ts`): it was never an order, so no list and no count holds it. No admin API hard-deletes an order.

## Stale unpaid checkouts

`archiveStaleIncompleteOrders()` is the only scheduled path that ends an old `incomplete` order.

- It takes online payment methods only, and only when nothing was paid but gift cards and no payment, payment session or shipment claim is in flight. Any gateway money leaves the order to payment recovery.
- The hold counts from the buyer's last payment attempt (60 minutes), not from the order.
- Provider sessions the buyer could still pay are closed first; a later run then ends the order. Three hours after the order was placed (`PAYMENT_HOLD_MAX_SECONDS`) they no longer keep it: they are closed after.
- Cancel, put away, stock, gift cards, a pending payment plan and the `abandoned_checkouts` snapshot are one batch. An order that moved since it was read is left alone.
- It runs in the maintenance rotation, at most 2 orders a run at small capacity and 25 at standard (`maintenance.staleOrdersPerRun`).

## Concurrency and authority

- **Orders** carry a `version`: details, item edits, archive and status changes compare and swap it. SKU stock has its own `stockVersion`.
- **Request keys on every dashboard write**: a repeat (double click, retry) returns the first result. A refund key with another amount is a 409. Bulk runs derive one key per order. Return commands keep their `commandKey`.
- **Fulfilment states come only from parcels and hand-overs.** `updateOrderStatus` makes only the moves of `GENERIC_ADMIN_ORDER_STATUS_TRANSITIONS`. Shipped comes from Mark as sent or Book courier, delivered from collected cash or `markOrderDelivered`, returned from a parcel taken back or a return.
- **Nothing with the courier is cancelled**: a cancel is refused while a unit is out, in a parcel on its way back too (`nothingOutCondition()`, also in the write). A shipped order with nothing actually sent can still be cancelled, which restores its stock.
- **Checkout replay**: `checkout_attempts` owns same-key replay, the in-flight `202`, reserved order ids and stale-claim recovery. An order id already committed counts as success, so a crash after the commit makes no duplicate.
- **Discounts** have one engine (`modules/promotions`), and the commit judges again what the quote answered. Code discounts write immutable `promotion_redemptions` rows, with trigger-enforced total, per-customer and spend limits; automatic discounts have no limits. Cancelling or refunding a placed order does not give its use back. An `incomplete` order that is cancelled does (`promotion_redemption_releases`).
