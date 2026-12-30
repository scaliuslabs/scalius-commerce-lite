// When each event topic is sent, in the words of the event reference
// (packages/plugin-sdk/docs/events.md, rendered by scripts/plugin-contract.mjs).
// A file of its own: events.ts is bundled by the dashboard, the API and every
// app that reads the manifest, and none of them needs these words.
//
// Each sentence says what the topic's triggers do today
// (packages/database/scripts/event-outbox-triggers.ts), odd cases included:
// change a trigger's condition and its sentence in the same commit. A topic
// without a sentence does not compile.
import type { EventTopic } from "./events";

export const EVENT_WHEN = {
  "order.created": "Sent when an order is placed: at once for cash on delivery, an invoice, staff and counter orders; for an online payment when it is paid or authorized. Never for an online checkout that ended unpaid.",
  "order.updated": "Sent when something you can see on a placed order changes: a status, an amount, the payment method, the contact, an address, the delivery method, the note, the invoice number, archiving; also when a line is exchanged at the same total. Sent beside `order.paid` and `order.cancelled`. `status` can go from `cancelled` or `refunded` to `delivered`: its parcel reached the buyer after all, and the order asks for its price again. If your app undid something for the cancel, ask `orders.get` what the order is worth now and write the difference. Tags send `order.tags_changed`; holds and custom fields send nothing. An order that ended unpaid can still send it when money comes late.",
  "order.paid": "Sent when the payment status becomes `paid`, also for an order placed already paid. It can come again for one order that owed more after a change. Never for a cancelled order: money that comes too late goes back by itself.",
  "order.cancelled": "Sent when a placed order is cancelled. It can still come back as delivered: `order.updated` says so. An online checkout that ended unpaid sends `order.expired` instead.",
  "order.expired": "Sent when an online checkout ends before its order was placed: by time, by staff, or by its buyer to pay another way or change the cart. Give back what your function committed with it. No `order.created` came before it.",
  "order.refunded": "Sent for each payment whose money went back, so a refund over two payments sends two. Also for refunds made at the provider, outside the store, and for late money of an order that ended unpaid.",
  "return.updated": "Sent when a return is opened and whenever its status changes. Units received while it stays in one status send nothing: read `returns.get`.",
  "product.created": "Sent when a product is created, drafts included.",
  "product.updated": "Sent once for every saved change of a product or its SKUs, its tax class, and when it comes back from the bin. Stock sends `variant.inventory_changed` instead.",
  "product.deleted": "Sent when a product goes to the bin (`deletion: \"trashed\"`), and again if it is later deleted for good (`\"permanent\"`).",
  "product.publication_changed": "Sent when a product is put on a sales channel or taken off it.",
  "variant.inventory_changed": "Sent for every change of the units on hand at a location. Units reserved for an order or let go again send nothing, though they change what can be sold: `variant.sellable_changed` tells that.",
  "purchase_order.updated": "Sent when a purchase order is created, at every saved change, and when a draft is deleted (`status: \"deleted\"`).",
  "inventory_transfer.updated": "Sent when a transfer is created, at every saved change, and when a draft is deleted (`status: \"deleted\"`).",
  "customer.created": "Sent when a customer record is created: by staff, a sign-up, an import, or a guest's first order.",
  "customer.updated": "Sent when a customer's name, e-mail, phone, account, tax exemption or an address changes, when it is merged into another (read `mergedIntoCustomerId` with `customers.get`), and when it goes to the bin or comes back. Tags send `customer.tags_changed`; custom fields send nothing.",
  "customer.consent_changed": "Sent when a customer first answers about marketing on a channel, and whenever that answer changes.",
  "customer.erased": "Sent once when a customer's personal data is erased. No `customer.updated` comes with it. Delete what you keep about them.",
  "fulfillment.created": "Sent at every hand-over, a part of an order included: a parcel sent, a pickup collected, a service done, a counter sale. `lines` are its units. Whether the whole order is sent says its `fulfillmentStatus`.",
  "fulfillment.voided": "Sent when a hand-over is taken back; `lines` are the units it had.",
  "refund.created": "Sent when staff, an app or an agent starts a refund, before the money has gone back. Refunds made at the provider have none: `order.refunded` tells of them.",
  "refund.updated": "Sent when a refund settles or changes state: `refunded`, `partial` or `failed`. Act on money here, not on `refund.created`.",
  "shipment.updated": "Sent when a parcel's status changes, by the courier's report or by staff. The row's first status sends nothing.",
  "payment.updated": "Sent when a payment is recorded and whenever its status changes. A refund's own payment rows send it too.",
  "checkout.abandoned": "Sent once when a buyer's checkout has been idle for an hour. If the buyer comes back, the same checkout is not announced again.",
  "discount.created": "Sent when a discount is created, drafts included.",
  "discount.updated": "Sent at every saved change of a discount and when its status changes.",
  "discount.deleted": "Sent when a discount is deleted.",
  "discount.redeemed": "Sent when an order uses a discount code, also while that order still waits for its payment. Automatic discounts send nothing. A cancelled order keeps its use. When a checkout ends unpaid its use is given back, and `order.expired` is the only event that tells you.",
  "review.created": "Sent when a review is written or imported, usually before it is approved: look at `status`.",
  "review.updated": "Sent when a review's status changes. An edited text or a reply sends nothing.",
  "gift_card.created": "Sent when a gift card is issued.",
  "gift_card.updated": "Sent when a gift card is disabled or enabled. A new owner or expiry date sends nothing; a changed balance sends `gift_card_transaction.created`.",
  "gift_card_transaction.created": "Sent for every movement of a gift card's balance; `kind` says which.",
  "object.created": "Sent when a record is created, for object types declared with `events: true`. An app hears of its own types, and of the merchant's (`custom.*`) while it holds `read_objects`; of another app's only in a handler, for types it names in `readAppObjects` and the merchant agreed to.",
  "object.updated": "Sent at every write of such a record.",
  "object.deleted": "Sent when such a record is deleted.",
  "conversation.message_received": "Sent for every message a buyer writes, in the store or on a chat channel. Replies of staff and apps send nothing.",
  "payout.created": "Sent when your app starts a payout. Only the app that sent it hears of it.",
  "payout.updated": "Sent when the status of your app's payout changes.",
  "payout.reversal_updated": "Sent when a reversal of your app's payout is started and whenever its status changes.",
  "warranty.issued": "Sent when units of an order line get a warranty: the store's own at hand-over, or an app's.",
  "warranty.voided": "Sent when a warranty is ended before its time.",
  "order.delivered": "Sent when an order becomes `delivered`: the courier or staff say so, a pickup is collected, a counter sale is made. Also for an order that was cancelled or refunded and reached the buyer after all, so one order can send it twice: `previousStatus` says where it came from. A parcel of an order that is delivered already sends nothing.",
  "order.tags_changed": "Sent once for each tag put on an order or taken off it. A tag it has already sends nothing.",
  "customer.tags_changed": "Sent once for each tag put on a customer or taken off, also when two customers are merged. A tag the customer has already sends nothing.",
  "variant.sellable_changed": "Sent a minute or two after the units a buyer could order changed: an order, a cancel, a hand-over, a return, a count, tracking switched on or off, a product put on sale or taken off, a kit's items or a download changed, the SKU retired. It also comes when only what one sales channel sells moved (units at a place it does not sell from, a place added or taken away): read `variants.get` with its `salesChannelId` then. A minute's orders of one SKU are one event with the last number, and a number that came back to where it was sends nothing. A kit is told when one of its items moved, now and then with the number it had. Read `variants.get` before you act on an old one.",
  "product.translation_changed": "Sent when a product's name, description or search fields in another language are saved, changed or deleted, once a language and market. Its source text sends `product.updated`; the words of its options and SKUs in another language send nothing.",
} as const satisfies Record<EventTopic, string>;
