# Commerce hooks

How an app takes part in commerce: what it may read and write, what it is told, where it decides inside checkout, and which promises do not change. [Apps](apps.md) covers the manifest and the lifecycle; the SDK [README](../README.md) has worked code for each part.

**The seam rule.** A decision inside a request is a **function** (six checkout points). A provider of a capability is a **port** (a payment gateway, a courier). A reaction after a write commits is an **event** handler. Buyer UI on private pages is a **storefront extension**, not a function. Order risk is an event: handle `order.created` (see [Apps](apps.md#order-timeline-and-risk)).

## 1. Access, event payloads and ports

### Scopes and contact data

Scopes come in three tiers: access scopes (grant store permissions), contact data scopes (reveal one kind of buyer contact data) and one capability scope (`send_messages_any`). The full table and the consent rules are in [Apps](apps.md#access-and-consent).

Contact data is protected in one place and projected everywhere:

- Operation outputs mark protected fields `x-scalius-protected`. Without the matching `read_customer_*` scope they read `null`. A filter or search by such a field, or a write of one (`orders.update`), is refused with 403 `contact_scope_required`.
- Webhook `data` is projected through the endpoint's chosen customer data (none by default).
- Provider inputs are projected from the app's grant. A port declares the contact data it needs; a manifest that declares the port without those scopes is refused, and the host refuses a port whose stored grant lacks them (`provider_customer_data_not_approved`).
- Function inputs and event facts carry no contact data, with one exception: `cart.validate`'s `contact` (below), whose fields are projected from your grant like an operation's output.

### Event payloads

- An event's `facts` carry ids, states and quantities. Never contact data, credentials or money.
- A webhook delivery adds `data`: the resource's sealed representation (`EVENT_REPRESENTATION_SCHEMAS` in `@scalius/plugin-sdk/manifest`) for one of 19 resource types: order, return, product, variant, customer, purchase order, inventory transfer, fulfillment, refund, shipment, payment, checkout, discount, review, gift card, gift card transaction, object, conversation and payout.
- A representation has ids, states, ISO 8601 times, money as integer minor units beside its currency, lines by id and quantity (at most 500 listed) and discount codes as a count.
- **Delivery places.** Every address (in a representation, a stable operation and the courier port) carries `placeIds: { city, zone, area }`: the store's own delivery-place hierarchy, up to three levels, each optional. A regional pack defines what each level means. A store with no delivery places sends `null` at every level. An address you send may leave `placeIds` out only for a country whose places the store does not keep. In Bangladesh it must name `city` and `zone` (thana), as buyers must: page them with `delivery_locations.list`, or copy the `placeIds` of an order or a customer's address. Without them `orders.quote` and `orders.create` refuse an order that ships ("Choose the delivery city and thana"). Use the region fields (`countryCode`, `adminArea`, `locality`, `postalCode`) for anything general, and read `placeIds` only when your app knows the pack that defines them. The courier port adds `placeNames` (the same places by name) and, for a courier that declares `locations`, `locationIds`.
- Representations only grow within `EVENTS_API_VERSION` (`2026-10`): a field may be added, never removed, retyped, made nullable or stripped of its protection. Published schemas never close an object, so tolerate fields you do not know.
- App event handlers get facts only. Read the resource with `ctx.api` (`orders.get` returns the same representation).

### Provider ports

Fifteen ports are typed and validated on both sides. Each has a tier (`PROVIDER_PORT_TIERS`):

| Tier | Ports | Meaning |
| --- | --- | --- |
| `stable` | `payment`, `courier`, `sms`, `courier_history` | Real providers implement them. Sealed; changes are additive only. |
| `beta` | `email`, `tax`, `messaging`, `push`, `translation`, `ai`, `search`, `address`, `fx`, `identity`, `payout` | Any app may implement them. The consent screen labels them Beta. Their schemas may still change. |

A port is promoted by changing its tier, never demoted.

- A provider runs only when it is ready: the app is active and approved for the port, its own settings are complete and readable, and no value is an obvious placeholder ("test", "your api key"). One provider's broken settings never stop its siblings.
- A provider may reach its service through `ctx.http` on approved hosts. `ctx.messaging` is refused inside a provider operation.
- Fail with `ProviderError(category, message, { uncertain?, code? })`: `declined` (nothing happened; not retried), `retryable` (add `uncertain: true` if the call may have reached the provider; the platform reconciles and never repeats an uncertain call blindly) or `misconfigured` (the provider is not ready; the platform fails closed). A throw that is not a `ProviderError`, a timeout or an invalid answer counts as retryable and uncertain. A message is at most 300 characters and safe for a merchant.
- A `messaging` provider that declares `verifyWebhook` brings its chat channels into the store's inbox. The channel pushes to `/api/v1/webhooks/messaging/{app id}:{provider id}` (GET for the subscription check, answered with your `reply`; POST for pushes). Authenticate the push, then answer its buyer messages (`messageId` is the channel's own id: each is filed once per provider and id, in the thread of its channel and contact; attachments are references, `ref` or an https `url`) and delivery receipts (`providerRef` is what `send` answered; statuses only move forward). A message on a channel you do not declare is ignored. Staff and app replies in a chat thread go out through `send` once, as text, keyed by the message id; declare `dedupesOnIdempotencyKey` if a lost answer may be sent again.
- A `payout` provider moves money to a payee (`createPayout`, `payoutStatus`, optional `verifyWebhook` at `/api/v1/webhooks/payouts/{app id}:{provider id}`). The platform commits the payout `pending` before it calls you, with the same `payoutId` on every retry: apply a payout once per `payoutId`. A lost answer: raise `ProviderError("retryable", …, { uncertain: true })`; the payout stays pending and the next `payouts.create` with the same key asks `payoutStatus` first. Statuses move forward only: `processing`, then `paid` or `failed` (with `failureCode`).
- Courier `rates` get parcel and destination facts without contact details. A missing usable rate fails checkout closed. A tax provider failure refuses checkout with `tax_unavailable`.

[Providers](providers.md) walks through building each: a payment provider, a courier, SMS, email, courier history and the service ports.

## 2. The checkout-function interface

A function is pure: `(input, settings) => output`, with no I/O. The host validates the input and the output (`PLUGIN_FUNCTION_SCHEMAS` in `@scalius/plugin-sdk/manifest`) and applies the result through the store's own checkout rules.

### Points

They run in this order: `cart.transform`, then `cart.line_prices`, then `cart.validate`, `checkout.discounts` and `checkout.shipping_rates` together, then `checkout.charges` and `checkout.payment_methods`. They run for the online store and buyer agents. Staff orders run all but `cart.transform` and `cart.line_prices` (staff set lines and prices).

From `cart.validate` on, every point reads one and the same `cart`, on the cart page, in the quote and at the order: the codes, the buyer, where it ships and what the store's own discounts take off each line (`lineTotalMinor`; a cart check not asked for discounts names no codes and takes nothing off). Until a delivery is priced `cart.validate` and Buyer UI get `destination: null`; line prices and discounts already know the country. `checkout.shipping_rates` alone sees a kit's items in its place.

| Point | Input beyond `cart` and `reads` | Answer |
| --- | --- | --- |
| `cart.transform` | | `{ operations: [{ op: "expand", lineId, title?, components: [{ variantId, quantity }] } \| { op: "merge", lineIds, title }] }` (50 operations; 20 components) |
| `cart.line_prices` | `lines: [{ lineId, source, storeUnitPrice?, bundle }]` | `{ prices?: [{ lineId, unitPriceMinor }], addOns?: [{ lineId, amountMinor, title }] }` |
| `cart.validate` | `contact` | `{ errors: [{ code, message, lineId? }], commit?: [{ as, record }] }` (20 errors) |
| `checkout.discounts` | | `{ discounts: [{ title, code?, target, value, combinesWith, maxAmountMinor? }], commit?: [{ as, record }] }` (10 discounts) |
| `checkout.shipping_rates` | `rates: [{ rateId, name, amountMinor, kind }]` | `{ operations: [hide \| rename \| price \| reorder] }` |
| `checkout.payment_methods` | `methods: [{ methodId, name, gated? }]` | `{ operations: [hide \| allow \| rename \| reorder] }` |
| `checkout.charges` | `discountMinor`, `shippingMinor`, `dueMinor` | `{ charges: [{ key, title, amountMinor, currency?, taxable }] }` (5 charges) |

- **`cart.transform`.** A bundle's components become real order lines (stock, tax and refunds per SKU); the buyer sees one line at the summed price. A line with buyer inputs keeps them on the bundle (see Bundles below), but one whose own inputs carry a surcharge is not expanded. A gift card line is never changed, and an operation that would take the cart above 99 lines is skipped.
- **Kits come first.** A store kit (a SKU made of other SKUs, set in the product editor) is expanded by checkout itself, before your `cart.transform` operations apply: your transform still sees the kit's line, but an operation that names it is skipped and logged ("names a kit"), and so is an `expand` whose components include a kit. To every function that reads what the buyer chose and pays (`cart.line_prices` and its offers, `cart.validate`, `checkout.discounts`, `checkout.payment_methods`, the per-line slot) a kit is one line: its `lineId` the buyer's kit line, the kit's SKU and product, `quantity` the kits bought, `unitPriceMinor` the kit's price, the buyer's inputs and options, and `bundle: { kind: "kit", parent: { variantId, productId, sku }, anchor: true }`. Your price or purchase option for the kit's SKU is the kit's price; an add-on or a `percent` is per kit and of its price; a discount on the kit's line lands on its items through the store's conserving split; your answer for an item's SKU never reaches inside a kit (there is no item line to name). `checkout.shipping_rates` sees the kit's item lines (weights, profiles), each naming it in `bundle.parent`. The order holds the kit's items, each line charged its exact share of the kit's price (an item whose share does not divide is two lines, some units one minor unit or price step dearer).
- **`cart.line_prices`.** Each line's facts carry `storeUnitPrice: { amountMinor, currency }`: the item's unit price (price and buyer-input surcharges, before add-ons) in the store's own currency, the amount checkout's one conversion turns into the line's `unitPriceMinor`. Look a rule written in the store's currency up on it (a price table in BDT) and answer `currency: "store"`: core converts once, at the checkout's locked rate, so a USD market pays the BDT table's price. For an `fx` or `base` line it is the catalogue price; for a list in the store's currency, the list's price; a list in the market's own currency has no store amount, so it is the SKU's catalogue price. `prices` set a line's unit price. The one price precedence (`resolvePrice()`) is: purchase-option price (only the app that declares the option) > override; otherwise a sale only lowers segment > market list > app price > FX > base. A one-time line takes an app price under a sale or when no price list prices it, and the first app in the checkout order wins. `addOns` are add-ons (below).
- **`cart.validate`.** Any error blocks checkout and is shown to the buyer (on its line with `lineId`). `commit` holds capacity with the order (Commits, below). `contact` is the buyer's contact as the order keeps it: `{ name, email, phone, address: { line1, line2, dependentLocality } }`, each field `null` unless your grant holds its scope (`read_customer_names`, `read_customer_emails`, `read_customer_phones`, `read_customer_addresses`; the region is `cart.destination`). `contact` itself is `null` on quotes and cart checks (no contact yet) and on staff orders, so a fraud check decides at placement and blocks with an error before the order exists.
- **`checkout.discounts`.** A discount targets `{ kind: "order" }`, `{ kind: "lines", lineIds }` or `{ kind: "shipping" }`, worth `{ type: "percentage", percent }` or `{ type: "fixed_amount", amountMinor }`. Size it against `cart.lines[].lineTotalMinor`.
- **`checkout.payment_methods`.** Hide, rename and reorder the methods checkout allows. A method marked `gated: true` is offered to this buyer only if an app answers `{ op: "allow", methodId }` (for an app's own deferred method, only that app). A hide wins over an allow. An order paid as it is placed (staff mark it paid, a point-of-sale sale; payment method `manual`) does not run it: the money is already in.

- **`checkout.charges`.** What the order costs beside its goods and its delivery: a fee for cash on delivery, a gift box, a tip. See [Charges](#charges-and-the-payment-method).

### Charges, and the payment method

```ts fragment
functions: [{ point: "checkout.charges", uses: ["paymentMethod"] }],

"checkout.charges": (input) => ({
  charges: input.cart.paymentMethod?.cashOnDelivery
    ? [{ key: "cash_fee", title: t(input, { en: "Cash on delivery fee", bn: "ক্যাশ অন ডেলিভারি ফি" }), amountMinor: 2000, currency: "store", taxable: true }]
    : [],
}),
```

- **A charge is a row of its own** under your title: at checkout, on the receipt, the order page, the e-mails and the invoice, on staff's order page, and as "Other charges" in the store's reports. It is never a line of the order, so nothing is packed, stocked or returned for it. `order.charges` lists them, and `order.totalMinor` already holds them.
- **`key`** is your own name for it (`cash_fee`), once in an answer. **`amountMinor`** is in the cart's currency, or with `currency: "store"` in the store's own, converted once at the rate alone, as a delivery fee is. It rounds half up to `cart.priceIncrementMinor`, never to nothing; 0 adds no row. A charge never takes money off: that is a discount.
- **`taxable`** must be said. `true` taxes it as delivery is taxed (its rate, its place, and only where the store taxes delivery): a fee, a gift box. `false`: a tip, a donation.
- **It runs last**, so a share is worked out from what is left: `dueMinor` is the goods and the delivery after every discount. "2% for a card" is `Math.round(input.dueMinor * 0.02)`. No discount reaches a charge, the store's codes included.
- **What the buyer chooses** (a gift box, a tip from a list) is a checkout attribute of yours: read `cart.attributes`.
- **`cart.paymentMethod`** is `{ id, kind, cashOnDelivery }`, or null while the buyer has not chosen. Only `checkout.discounts` and `checkout.charges` can have it, and only with `uses: ["paymentMethod"]`; no other function is given it. `cashOnDelivery` is true for cash at the door and for an advance whose rest is cash: ask it for a cash fee, never the id. `kind` is `cash_on_delivery`, `invoice`, `paid_to_store`, `gift_card`, `none` or `online`.
- **The buyer never pays a total they have not seen.** With such a function checkout prices the order again each time the buyer picks another way to pay. An order sent at another total is refused, and the new total shown. After it is placed the price stands: a cash order later paid online keeps its fee. An unpaid online order can be paid only by the method it was priced for; its buyer starts the checkout again to pay another way.
- **Gift cards that pay the whole order** leave no method: it is priced as `gift_card`, with no cash fee and no discount for another method.
- **Every order is charged**: the online store's, a buyer agent's, staff's, an app's (`orders.create`) and a counter sale's, each with how it is paid. Read `cart.channel` to charge online buyers alone. `orders.quote` lists the `charges`; send its `totalMinor` as `expectedTotalMinor`. When staff change an order's items it keeps the charges it was placed with.
- **Refunds.** Refunding everything gives the charges back. Refunding goods does not: name the charge in `refunds.create` (`charges: [{ appId, key }]`, `amountMinor` with what is left of it in it: `totalMinor - refundedMinor`). All that is left goes back at once. `refundedMinor` is between 0 and `totalMinor` only when a part of a refund failed (a card refused it): naming the charge again gives back the rest.
- **If your function fails** the order goes on without the charge, and the merchant sees it in your app's log.

Two whole apps: [`cash-fee`](../examples/cash-fee/src/index.ts) and [`pay-discount`](../examples/pay-discount/src/index.ts).

### The cart

Every point gets `cart` (`FunctionCart`):

- Money: `currency`, `decimalPlaces`, `priceIncrementMinor` (the market's price increment: what prices and add-ons round to, 100 at whole taka), `subtotalMinor`, and per line `unitPriceMinor`, `lineTotalMinor` (after the platform's own discounts, before app discounts), all integer minor units of `currency`, the currency the buyer pays in. `storeCurrency: { code, decimalPlaces }` is the store's own currency, the one your settings' amounts are in; it is `currency` unless the market sells in another.
- Who and where: `channel` (`online_store`, `admin`, `pos`, `agent`, `app`), `salesChannelId`, `market: { id, country }` (country is null before an address is known), `destination: { country, city, zone }` (region only), `discountCodes`.
- `customer` (null for guests): `id`, `tags` (at most 50), `segmentIds` (the segments of the market's live segment price lists that price this buyer, at most 50), `orderCount` (their placed orders, cancelled ones included, never an unfinished checkout), `totalSpentMinor` (what they paid, net of refunds and of money banks took back in disputes, in `storeCurrency` minor units: the same number segments and the dashboard show), and `roles`: the roles **your** app gave this customer.
- `lines` (at most 250): `lineId`, `productId`, `variantId`, `sku`, `title`, `quantity`, `categoryIds`, `collectionIds`, `brandId`, `properties` (buyer inputs: the product's own and **your** line inputs under `<app id>.<key>`, never another app's, each exactly as the order line freezes it, up to 1,000 characters), `requiresShipping`, `weightGrams` (null when unset), `purchaseOptions` (the line's options, `<app id>.<key>`, at most one per app, sorted; empty for a one-time purchase) and `addOns` (each a `LineAddOn`, [below](#line-add-ons), once checkout has priced the line; empty in `cart.line_prices` and `cart.transform`).
- `paymentMethod`: how the buyer pays, for a function that says it uses it ([above](#charges-and-the-payment-method)); no other function is given it.
- `attributes`: **only your own app's** accepted checkout attributes, keyed `<app id>.<key>`. A function never sees another app's buyer answers. Reading another app's answers is not offered; if it ever is, it will be a declared read the merchant consents to.

Core cart facts (lines, customer, market, destination, codes, channel) are the same for every app.

### The buyer's language

Every point's input carries `language`, the buyer's language as a BCP 47 tag (`bn`): the language of the storefront presence the order is placed on (`/bn/`), or the page language the quote or cart comes from, else the store's default, as the buyer's emails speak it. A staff, agent or direct API order runs in the store's default. Answer everything the buyer reads in it (an add-on's `title`, an error's `message`, a rate's or method's name) with `t` from `@scalius/plugin-sdk`:

```ts fragment
import { defineWords, t } from "@scalius/plugin-sdk";

const COPY = defineWords({ unavailable: { en: "This item can't be gift-wrapped.", bn: "এই পণ্যটি গিফট র‍্যাপ করা যায় না।" } });

"cart.validate": ({ cart, language }) => ({
  errors: cart.lines.filter(cannotWrap).map((line) => ({ code: "no_wrap", message: t(language, COPY.unavailable), lineId: line.lineId })),
}),
```

`t(language, text)` picks the exact tag, then its language (`pt-BR` → `pt`), then `en`. Your manifest's own buyer words (attributes, line inputs, purchase options) are translated in `translations` ([Apps](apps.md#translations)); a storefront extension's input already names its page's `language` and formatting `locale`.

### Checkout attributes

An app declares up to 10 typed buyer inputs in `checkout.attributes` (`text`, `multiline`, `number`, `boolean`, `date`, `choice`). A Buyer UI `field` draws one; core owns the input, validation and storage. Every answer is a string (a `boolean` is `"true"` or `"false"`). The host drops undeclared keys and caps all of an order's attributes at 8 KiB. Values travel in request bodies, never in URLs, logs or event facts. `orders.get` gives them back under the same full keys (`order.attributes["acme.slots.slot"]`), each app only its own. They are part of the quote fingerprint and are stored on the order. A question an order cannot be placed without (a `required` attribute, or a line input with a `decision`) is approved by name on the consent screen: after an update that adds one, the store asks it as an optional question until a Super Admin approves it, so read a missing answer as no answer.

### Declared reads

A function reads your app's own data through the manifest, never through I/O. Up to four `reads` per function, and four across all of an app's storefront extensions.

```ts fragment
{ point: "cart.validate", onError: "block", reads: [
  { as: "member",  object: "members",   key: "customer" },
  { as: "company", object: "companies", key: { from: "member.company_id" } },
  { as: "moq",     object: "moq",       key: "line.variantId", max: 50 },
  { as: "fields",  customFields: ["product:min_qty"], max: 48 },
] }
```

#### Keys

A key names a record; your app never passes the name itself. The store fills it in from what it knows for sure. A key that names nothing here (a guest, an unanswered question) reads nothing: `null` for a key, `[]` for a list, never everybody's records.

| Key | Names | In a list's `where` | Where it exists |
|---|---|---|---|
| `customer` | the signed-in buyer; nothing for a guest, or on a receipt opened by its link | yes | every function and slot |
| `order` | the order the page shows. At checkout there is none yet: the read is `null`, and what you [commit](#commits) for it is created with the order, under the order's id | yes, in order slots | order slots, `cart.validate`, `checkout.discounts` |
| `line.variantId`, `line.productId` | one record per SKU or product of the cart or order, and of the bundles they were bought as; at most `max` | no, it names several | where there are lines |
| `line.input.<key>` | one record per distinct answer to one of your line inputs, by the answer as given: a seat, a time. An answer longer than 128 characters names nothing | no, it names several | checkout slots, every function |
| `discountCode` | one record per code the buyer typed, by the code in upper case, as the store reads its own | no, it names several | checkout and cart slots, every function |
| `attribute.<key>` | the buyer's answer to your checkout attribute | yes | checkout, and the answers an order keeps |
| `{ join: ["attribute.day", "attribute.window"] }` | 2 to 4 of your attributes' answers, joined with `:`; nothing while one is empty | yes | as `attribute.<key>` |
| `{ from: "<as>.<field>" }` | the id in a `single_line_text` or `object_reference` field of an earlier read of one record (one hop) | no | where that read names a record |

A public page has keys of its own, for sections and product components: `product`, `product.brandId`, `product.categoryId`, `collection`, `category`, `brand` and `page` ([Bindings and Objects](storefront.md#bindings-and-objects)).

**An answer names a record; it does not prove who typed it.** A slot that reads by a typed phone or number (`attribute.<key>`) shows that record to anybody who types it. Show points, names and orders by `customer` or `order`, which the store has checked.

`plugin validate` refuses a key where it can never name a record, such as `order` on `account.overview`.

#### Lists and records

- A list read `{ as, object, list: { where?, orderBy?, direction?, from?: "now", limit } }` answers up to 50 of your records through one declared index, as `ctx.objects.query` plans it: `where` names its leading fields, `orderBy` its next. A `where` value is a literal or a key: `where: { customer_id: { key: "customer" } }` is this buyer's own list. The field is a `single_line_text`, or a `customer_reference` for `customer` and an `order_reference` for `order`.
- `from: "now"` starts at the run's clock, on an `integer` (epoch ms) or `date_time` order field. Every input carries `now`, the minute the run started: read the time only from there.
- An extension may offer choices computed now, `ui.field("day", { choices })` (at most 50), over a `text` attribute (the answer stays text your `cart.validate` checks), a `date` (valid days) or a declared `choice` (some of its values). Label a choice with its own value and the store words it on every later surface: a day in the buyer's format, a declared choice under its translated label (example [`delivery-slots`](../examples/delivery-slots)).
- Objects are your declared types. A custom-field read names up to 10 of your own fields of one owner type (`product`, `variant` or `customer`) and is keyed by that owner.
- `input.reads[as]` is `{ revision, data } | null` for a single key, or `Record<key, { revision, data }>` (existing records only) per line or typed code. `readOne(reads, as)`, `readMany(reads, as)` and, for a list read, `readList(reads, as)` read them typed. Custom-field records have revision 0. Data is in the same wire form `ctx.objects` reads (money as `{ amountMinor, currency }`). Weak references are not resolved.
- Bounds: a function declares at most four reads. Each read asks for at most 200 keys (a per-line read counts its distinct SKUs or products, the ones its bundles were bought as included, at most its `max`), checked before anything is read, so four reads of a 99-line cart all run. The resolved JSON of the function's reads may total 256 KiB, measured after the records are read and decoded. Over a bound, the function does not run and `onError` applies.
- Cost: reads ride the read batch checkout already sends: one statement per object type, hop, group of custom fields and list, never a round trip. A slot's reads run only on its own page, so a list on `account.overview` costs a checkout nothing. A store whose apps declare no reads pays nothing.

### Commits

A `checkout.discounts` or `cart.validate` answer may carry `commit: [{ as, key?, record }]` (up to ten) for object reads by key. A read of several records (per line, per typed code) needs `key`: which of them, also one that does not exist yet. Each is the next version of a record you read. The platform writes it in the order's own commit batch, guarded at the revision you saw (or "must not exist"). If the record changed meanwhile, the order fails with `app_offer_changed` and the buyer reviews it. So a spent balance is never spent twice and a last place is never sold twice.

- A discount's commit is written only when one of your discounts or claims applied; a typed code's record only when that code's did. Name the code in the discount (`code`) or the claim, or the answer is refused: the code would never be used up.
- A `cart.validate` commit is a hold: it is written with every order placed (an order is placed only when no rule error remains) and never on a quote, a cart check or an order that fails. Use it for capacity: a delivery slot the buyer picked (`key: "attribute.slot"`), a seat for each item (`key: "line.input.seat"`), a per-buyer limit (`key: "customer"`). Refuse a full slot with an error; answer one more place taken with `commit`. Release a place yourself, in handlers for `order.cancelled` (a placed order) and `order.expired` (an online checkout that was never paid: no `order.created` came before it).
- A commit the platform cannot take (an undeclared or empty read, a key the read did not ask for, an invalid record) is a failed answer: your `onError` applies. A hold that must never be skipped registers `onError: "block"`.
- A record of the order itself: read it with `key: "order"` and commit it. It is created in the order's own write, so what an order took (points, a code, a place) stands under its id, ready to give back when `order.cancelled` or `order.expired` names that order. In a test, `harness.commit(result, { orderId })` says which order it is.
- Committing one record, the order's own included, from both your hold and your discount is refused (`checkout_app_unavailable`).

```ts fragment
"cart.validate": ({ cart, reads }) => {
  const slot = readOne<{ capacity: number; taken: number }>(reads, "slot");
  if (!slot) return { errors: [{ code: "slot_unknown", message: "Choose a delivery slot." }] };
  if (slot.data.taken >= slot.data.capacity) return { errors: [{ code: "slot_full", message: "That slot is full." }] };
  return { errors: [], commit: [{ as: "slot", record: { ...slot.data, taken: slot.data.taken + 1 } }] };
},
```

### Codes for a discount of the store

Your app may give out codes for a discount the merchant made: a referral, a win-back message, printed cards. Answer a typed code that is yours with `claims`. The store applies its own discount, with its value, rules, dates, limits and use count, and keeps the code on the order.

```ts fragment
// reads: [{ as: "vouchers", object: "vouchers", key: "discountCode" }, { as: "taken", object: "taken", key: "order" }]
"checkout.discounts": ({ reads }) => {
  const [code, voucher] = Object.entries(readMany<{ discount_id: string; used?: boolean }>(reads, "vouchers")).find(([, record]) => !record.data.used) ?? [];
  if (!code || !voucher) return { discounts: [] };
  return {
    discounts: [],
    claims: [{ code, discountId: voucher.data.discount_id }],
    // Written with the order: of two buyers with one code, one order is placed.
    commit: [{ as: "vouchers", key: code, record: { ...voucher.data, used: true } }, { as: "taken", record: { code } }],
  };
},
```

- The discount must be one that applies with a code, and on. A code the store itself has is never yours, whether it is on or off. Of two apps that claim one code, the first has it.
- A code nobody claims is an unknown code to the buyer.
- Give the code back on `order.cancelled` and `order.expired`, from the record you kept under the order, and delete that record in the same write: an event can come twice.

### How apps combine at a point

Several apps at one point run and merge in one order: the merchant's (Apps → Checkout order), else your manifest `priority` (lower first), then app id. An app the merchant has not placed (installed after they ordered the point) runs after the ones they placed. Answers merge in this order whatever order they arrive in. The rule per point (`PLUGIN_FUNCTION_COMPOSITION`):

| Point | Rule | Meaning |
| --- | --- | --- |
| `cart.transform` | `first` | A line is in the first operation that names it; a later one is skipped and logged. |
| `cart.line_prices` | `first` | The first app that prices a one-time line wins it; both apps' logs say which price was used. Add-ons from every app apply. |
| `cart.validate` | `all` | Every app's errors block; every app's holds commit. |
| `checkout.charges` | `all` | Every app's charges apply, each its own row. |
| `checkout.discounts` | `stack` | Each discount from what the ones before left; one that does not combine with one already applied is skipped. |
| `checkout.shipping_rates`, `checkout.payment_methods` | `sequence` | Operations in order, a later rename, price or reorder over an earlier; a hide always wins. |

The dashboard shows the merchant, per point, which apps run, in what order, and which app wins where the first wins. Do not rely on running first: the merchant decides.

### Line add-ons

`cart.line_prices` may answer `addOns`: add-ons to each unit (an engraving, gift wrap, a protection plan). Each is one of:

- `{ lineId, amountMinor, title }`: a fixed amount in the cart's currency, or with `currency: "store"` in the store's (`cart.storeCurrency`). Core converts a store amount with the catalogue's own conversion at the checkout's one locked rate, the market's price adjustment included, and rounds the result once to the line's step (below). It takes neither the market's rounding step nor its ending: those make the item's price point, and an add-on ending again would stack a second charm price and can double a small fee (in a USD market at 0.0082, +10%, ending .99, a ৳50 wrap is $0.45, not $0.99). In the store's own currency it still takes the adjustment and rounds to the step (৳50.50 at whole taka is ৳51 on a plain line). A fee from your settings is a store amount: answer it with `currency: "store"` and it is right in every market. An amount in the cart's currency is not adjusted (only rounded to the step), since you may have computed it from cart prices that already carry the market's adjustment. Answer a free extra as `amountMinor: 0`: the order line records it ("Add-on: Gift wrap", no price), so you deliver from what checkout sold, never from today's settings.
- `{ lineId, percent, title }`: a share (at most two decimals, up to 1,000) of the item's unit price as checkout charges it: after every list, sale and app price (a subscription's), with the buyer-input surcharges, before add-ons and discounts. It is right in every market and on any app's price.

Rules:

- They apply after the whole price precedence, so sale, segment, app and price-listed lines take them too.
- Every app's add-ons apply, in priority order, at most five per line.
- **Rounding, once.** Checkout rounds every add-on exactly once, half-up, to its line's step: `line.addOnStepMinor`, the market's increment (`cart.priceIncrementMinor`) on a plain or merged line, and on a bundle's line the increment times the units the bundle's anchor holds per bundle unit (the anchor charges the fee over them, so each of its units pays the same exact amount). A store-currency amount is converted and rounded in that same one step; a share is rounded to it too. The limit, exactly: the charge is the nearest multiple of the step, half up, so it moves at most half a step either way; a positive amount never becomes free, so one below half a step charges one full step (5 on a 12-pack at whole units is 12; 10% of a ৳30 kit with 12 of its anchor a kit is ৳12). An amount that is a multiple of the step is charged exactly: read `addOnStepMinor` and answer multiples of it (one exception: on a kit's one line the step is read from the kit's split before your own price for the kit, so if that price makes an item split into lines differently, the anchor's units per kit and the final step can change, and checkout rounds once to the final step) (`Math.round(fee / step) * step`, or your own rule). Whenever the charge differs from your answer (a cart-currency amount off the step, or any add-on a bundle's step moved from what a plain line would pay), your app's log says so once, with the answered and charged amounts and the step. The per-line slot's offers are priced by the same rounding, so "Add for ৳350" is what checkout charges.
- A gift card takes none: the answer is skipped and logged. A sixth add-on refuses checkout (`add_on_unavailable`): checkout never freezes an extra the buyer chose without its price; never skip a paid extra, which freezes it unpaid.
- An add-on on any component of an expanded bundle (the `bundle` of the function's `lines` input, with its `units`: the buyer's quantity of the bundle) is the bundle's: one fee per bundle unit, never per component. Checkout charges it on the component that holds the fewest per bundle unit, at the fee over that component's units per bundle unit (a `percent` is of the bundle unit's price: every component's unit price times what it holds per unit), and counts the same app's same-titled add-on on another component once, so answering every component is safe. The fee rounds once to that line's step (above): ৳351 over a pair of teas at whole taka is ৳352 a box, ৳176 a tea; ৳350.50 is ৳350; never a refusal. The cart, the offers and the order show the fee as charged. The anchor is fixed before any app prices (the component holding the fewest per bundle unit, the first on a tie: functions see it as `bundle.anchor`, and the order freezes the bundle's inputs on it), so it never depends on a fee; when a component holds one per bundle unit it is the anchor and every whole fee is exact. Refunding a bundle unit returns its fee. Merged lines keep their own add-ons, as plain lines.
- They are part of `unitPriceMinor`: quote, tax, discounts, totals and refunds include them. The buyer sees "Add-on: <title> (+price)" in the cart, checkout, receipt and emails, and the order line keeps it in `addOns`.
- **One shape everywhere you read one.** A function's cart line, the cart's and an order's UI slots, the order (`orders.get`, `orders.list`, order webhooks) and an island's `context.cart.lines()` all carry an add-on as a `LineAddOn`: `{ appId, title, totalMinor, amountMinor, per, units }`, integer minor units of the line's currency. `totalMinor` is the number to trust: what the add-on adds to the line in all, exactly (sum it, refund against it, show it when nothing else is exact). `per` says how it is counted: `"unit"`, on each unit of the line; `"bundle"`, once per bundle unit (an expanded bundle's or a kit's add-on, on its anchor; the buyer's bundle line and a kit's one function line count their quantity in bundle units). `units` is how many of those the line holds: its quantity for `"unit"`, its bundle units for `"bundle"` (on an expanded bundle's anchor component that is `bundle.units`, never its `quantity`, which counts the anchor's own units), null when no longer known. `amountMinor` is what one unit or one bundle unit pays when one amount is exact for every one of them, else `null`: a bundle line whose quantity staff changed (its `units` read null), or a buyer row over two lines that paid different amounts. The one rule: whenever `amountMinor` is a number, `totalMinor = amountMinor × units`. Never derive it yourself from a total, and never multiply a bundle's `amountMinor` by the line's `quantity`. (An island's `context.cart.lines()` spells the same thing with `StorefrontMoney`: `{ title, total, amount, per, units }`.) A free extra (0) is listed on every one of them. `appId` is null only on an add-on frozen before apps were named on them.
- **The store's words.** An app may never pass for the store's own ACTION (Place order, Pay ৳1,200, Pay now, Continue to bKash, Checkout, Add to cart) or its AMOUNT ROW (Total, Subtotal, Shipping, Discount, Tax, Paid, Due now, সর্বমোট and the like), in English or Bangla, case, spacing, end punctuation and invisible characters (zero-width, variation selectors, tag characters; blank fillers read as a space) ignored. A Pay word's amount must be a number (with its currency sign or a short currency word: "Pay ৳1,200", "Pay Tk. 500"), and a provider one word: "Pay later", "Pay in 3", "Pay with bKash", "Pay monthly" and "Continue to read our terms" are yours. The fixed words are those without a slot plus "Pay" and "Pay now". Each word applies only where an app could pass for the store:

  | Your words | Held to |
  | --- | --- |
  | A buyer button, a link's words and a run of a sentence's links, a line input's bulk labels, a purchase option's title, a payment method's or shipping rate's new name | the action words and every fixed word (a shipping rate may be named "Shipping": it is drawn only inside "Delivery · {method}") |
  | An add-on's title and detail lines, a discount's title, a bundle's title, a buyer key-value label, badge, heading and banner title | the amount words and every fixed word; a row's own name for itself stays (a discount titled "Discount") |
  | A disclosure summary | both |
  | A sentence (a text, a banner's text), help, an image's description, a field's or input's labels and choices, an agreement | only when the whole text is one of the store's fixed words ("Total" alone beside your price); a longer phrase is yours |

  A label of the first three rows is also refused when one of its words mixes Latin letters with Cyrillic or Greek ones ("Раy now" with a Cyrillic Р, "Τotal" with a Greek Τ); a word in one script is fine. Known limit: combining marks and other look-alikes within one script (an accented letter, a Latin small capital) are not read as the store's words.
- A word never costs a checkout. In a function's answer, an add-on's title or detail line, a discount's title or a bundle's title that passes for the store's word is drawn as the store's own word for that row instead ("Add-on", "Discount", "Bundle" in the buyer's language, numbered "Add-on 1", "Add-on 2" when several add-ons gave way, so they stay separate rows; a detail line or an expanded bundle's title is left out). A payment method's or shipping rate's rename that passes for the store's words is skipped, the store's own name staying. The rest of the answer stands, and your app's log gets one warning per change an hour (written after the request, never holding a checkout). "Pay on delivery" and "Cash on delivery" are normal method names. Your manifest's checkout words are checked when a release is installed or updated (and by `scalius-plugin validate`, build and the test harness), never when a stored manifest is read, so a word rule added later never stops an installed app: its next release must meet it. A buyer block that breaks a rule is not drawn (the run fails as `function_invalid_output` with reason `store_words`): a block not drawn never stops a checkout.
- Either form may carry `details`: at most 10 short text lines (no HTML) such as "#1 · Phone". They are frozen with the add-on on the order line, and the summary row of your add-on ("Protection ৳700") opens to every line's details, in line order, on the cart page, the drawer, the payment step, quick checkout, the receipt and the account order (50 lines at most a row on the cart and checkout; on the receipt and the account order, as on the order emails and the invoice, 10 a row and 50 in all). The row starts closed, opens with no script, and keeps its amount in its bar ([private pages](private-pages.md#the-add-on-row)); the order emails and the invoice print the lines under the row as plain text.
- `prices` take `currency: "store"` too, and convert exactly as a product price does, rounding step and ending included (৳1,200 is $10.99 in that market, from your app as from the catalogue). When two apps price one one-time line, the first in the checkout order wins and both apps' logs say which price was used.

### Failure policy and limits

- A function that throws, times out, answers invalidly (`function_invalid_output`) or exceeds its read bounds is left out: `onError: "skip"` (the default).
- Only `cart.transform`, `cart.line_prices`, `cart.validate` and `checkout.payment_methods` may declare `onError: "block"`. Checkout then stops with the store's buyer-safe text. The merchant approves it as access of its own ("can pause checkout"): after an update that adds `onError: "block"` to a function, that function runs as `"skip"` until a Super Admin approves it, and the rest of the app keeps running.
- A function that keeps failing trips its circuit: five failed answers within two minutes and checkout stops calling it for five minutes, applying the same policy at once (left out, or, approved as blocking, checkout refuses without waiting on you), then tries it once; a good answer closes the circuit and a failure reopens it. The store's staff are told when it opens, and your app page shows it. An answer that does not fit the point's schema is reported from the first one: once a day staff read that your app's discounts (or prices, rates, checks) are not applied because the app needs an update, and its page says so until a good answer.
- When your `cart.validate` refuses every buyer for a while (no accepted checkout between three refusals counted five minutes apart), the merchant's Home and your app's page warn, quoting your latest `message`: write it for both.
- Wall budget: the smaller of `limits.wallMs` and 1.5 s. CPU: the smaller of your manifest `limits.cpuMs` and the store's ceiling (50 ms on the default, up to 200 ms at standard capacity), with a fixed 50 ms cap for `buyer.ui`.
- `priority` (0 to 1000, default 100): lower runs first among apps at the same point, until the merchant orders the point.
- Added apps run at once, up to four per checkout, so each added app does not add its wall time. A run that never returns (it held the thread) leaves its in-flight mark: run alone, the next checkout stops the app; run beside other apps, each of them runs alone once more, and only the one that hangs again is stopped.

### Testing

`harness.fn(point, input)` is typed by point, parses the input with the point's schema (a mismatch throws) and checks the answer exactly as the host does. Every run hears `language: "en"` unless the harness was made with `createPluginTestHarness(app, { language: "bn" })` or the input names its own. An invalid answer returns `ok: false` with `function_invalid_output`. `fixtures.checkoutDiscountsInput`, `fixtures.cart` and `fixtures.cartLine` build valid inputs. Pass `reads` as the host would resolve them.

### Buyer UI extensions

Buyer UI is a storefront extension, not a function. Declare `storefront.extensions: [{ target, reads }]`, one per UI slot, and implement `extensions[target]` as a pure render returning `{ ui: ui.view([…]) }` or `{ ui: null }`. `ui.view` makes the document; `ui.stack`, `ui.text` and the others below are the pieces inside it, and a bare piece is refused. It has no priority and no `onError`; a failed render is omitted and never blocks checkout.

- The input carries the target, `language`, `locale`, `currency`, the `cart` (where the slot has one), the `order` (id, status, payment status, lines), the `customer` id, your declared `reads`, and your own checkout attributes: `attributes` by bare key and `cart.attributes` by `<app id>.<key>`. It never carries another app's answers. It also carries, on the cart's slots every line (`input.lines`: its `lineKey`, product, SKU, title, quantity, unit price, whether it is a bundle, its add-ons, and each of your line inputs: `eligible`, the answer, whether checkout needs one and, on `cart.line.after` only, `offers`: what each choice would add to a unit, your own `cart.line_prices` answer for that offer on the real cart as it is, so "Add for ৳350" is what checkout charges for it; price lines and offers with one function through `priceLines`), on the order's slots every row (`input.orderLines`: its `lineKey`, `lineIds`, product, SKU, title, quantity, `unitsTotalMinor`, `bundle`, every app's add-ons as frozen with `per: "unit"` or `"bundle"`, and your own line answers frozen on it, `inputs: [{ key, value }]`).
- Fields are editable only in checkout slots. Buttons run cart operations in checkout slots and the cart drawer. Order and account slots are read-only.
- Buttons take one action union: `ui.cart.addLine`, `ui.cart.setAttribute`, `ui.cart.applyCode`, `ui.cart.setLineInput(key, value, lineKeys?)` and `ui.cart.clearLineInput(key, lineKeys?)` (cart and checkout slots), `ui.route(name)` (a declared public route) or `ui.navigate(ui.to.store(path))`. `setLineInput` sets one of your own `checkout.lineInputs` on the named lines (or every line it applies to) through the cart's own action, the one an island's `context.cart.setLineInput` runs: the store checks that the input applies and asks for a choice's agreement in its dialog; the page's next cart check prices the line (an island's edit is checked at once: the lines take the store's price, and an answer the store refuses is undone and returned as `{ ok: false, reason: "refused", code }`); checkout checks every answer again. Write money with `moneyFor(input.language, { amountMinor, currency: input.currency })`: `moneyFor("en", { amountMinor: 35_000, currency: "BDT" })` is "৳350", in Bangla "৳৩৫০", and 35,050 is "৳350.50".
- The buyer surface draws `stack`, `columns`, `heading`, `text`, `badge`, `banner`, `keyValue`, `image`, `link`, `divider`, `button`, `field`, `disclosure` and `mark`. The store draws each with its own markup, so the same tree looks right in every theme:
  - **A row.** `ui.stack(children, { direction: "horizontal" })` lays its pieces side by side where its box is wide enough and wraps them where it is not. A vertical stack inside the row is a column of words: it takes the room left, and it moves to a line of its own before it gets narrower than 16rem.
  - **A toned row.** Add `tone` to draw the stack on that tone's surface, such as an offer row or a status box. Its height comes from its padding, gap and pieces. If its last piece (the action) wraps to a line of its own, it keeps to the row's end.
  - **A mark.** `ui.mark(tone)` is the tone's glyph in a circle: "!" warning, a tick for success, "i" info, "×" critical, a dot for neutral. It is decoration and hidden from screen readers, so the words beside it must say the same thing.
  - **Text.** `ui.text(text, { tone })` colours the words (critical words take the error colour), and `emphasis: "mono"` sets an ID or a code in the monospace face.
  - **A link inside a sentence.** Give `ui.text` pieces instead of a string: `ui.text([{ text: "Covers accidental damage. " }, { text: "Read the terms", to: ui.to.store("/pages/protection") }])`. The store draws one paragraph with the link inside it, at the sentence's size and always underlined. A sentence holds 1 to 20 pieces and 2000 characters in all. A plain piece is 1 to 2000 characters and keeps its spaces and line breaks as written, so put the space between pieces in the plain pieces. A link's words are 1 to 120 characters with no space at either end (`" the terms "` is refused, never trimmed into "the termsnow"), with the same targets as `ui.link` (`store_path_reserved` included). A piece holds words and an optional `to`, never an action or markup. A theme's `ui.link` size styles a link on a line of its own; a link inside a sentence keeps the sentence's size.
  - **Buttons** are at least 44px tall on a phone.
  - A toned stack and a mark show only on buyer pages: a dashboard tree that uses one is refused.
- A buyer block's words are held to the store's words by the table above: a button's label, a link's words and each run of a sentence's links (joined across plain pieces that hold only spaces, so `"Place"`, `" "`, `"order"` is "Place order") to the action words; a heading, a badge, a banner title and a key-value label to the amount words; a disclosure summary to both; a text's or a banner's words, a field's choice labels and an image's description only whole. Key-value values are values ("Paid" beside "Status").
- Every word of a tree is read with its bidi embedding, override and isolate marks removed (never refused for one), so a mark can never reverse "redro ecalP" into "Place order"; a label is also trimmed and a control character becomes a space. The store isolates each link's words from the sentence around them.
- A buyer button runs when pressed: `confirm` is drawn on the dashboard only, and a buyer tree that sets one is refused.
- A buyer link (`ui.to.store(path)` on a link, a sentence's link or a `navigate` button) opens a page of the store. `/api`, `/apps` (any app's routes; reach your own with a `route` action), `/_x` (your files are `{ app }` image sources) and every path whose first segment starts with `_` or `~` are refused: the run fails as `function_invalid_output` with reason `store_path_reserved`. So is a path with an escape it never needs (a letter, digit or `-._~` written as `%61`, a separator `%2F` or `%5C`), an escape a second decoding would read (`%2561pps`) or a malformed one: `/%61pps/x` is `/apps/x` to the router. An escape a path needs (a Bangla slug, a space, a percent sign it names: `/pages/50%25-off`) stays.

  The offer row under a cart line, one piece of `ui.view([…])`:

  ```ts
  ui.stack([
    ui.mark("warning"),
    ui.text([{ text: "Add protection for lifetime support. " }, { text: "Learn more", to: ui.to.store("/pages/protection") }]),
    ui.text("৳350", { tone: "success", emphasis: "strong" }),
    ui.button("Add now", ui.cart.setLineInput("plan", "lifetime", [line.lineKey])),
  ], { direction: "horizontal", tone: "warning" })
  ```

  A theme styles these pieces with tokens under `ui.<kind>[.<tone>]`: `ui.stack.warning`, `ui.mark.warning`, `ui.text.success`, `ui.link` (a link node and a sentence's links), `ui.keyvalue`, `ui.button` (see [private pages](private-pages.md)).
- Test with `harness.extension(fixtures.storefrontExtensionInput(target, overrides?))`. The fixture builds a complete, valid input for the slot's page.

The slot list is in [Storefront](storefront.md#slots).

## 3. The stable app API

`ctx.api.call(name, { path?, query?, body?, idempotencyKey? })` calls an operation and answers `{ ok, status, data, error }`. It goes through the same validation, permissions, idempotency and audit as the dashboard. An app's calls a minute are in [Limits](apps.md#limits); past them it answers `rate_limited` with `error.details.retryAfterSeconds`.

A stable operation named literally is typed from the sealed contract: TypeScript checks its `path`, `query`, `body` and `idempotencyKey`, and `data` is what it answers. `OperationInput<"orders.get">` and `OperationData<"orders.get">` name those shapes in your own functions, and `StableSchemas["OrderResource"]` one schema. An answer gains keys over time, so read these types and never build an answer by hand: in tests, use `sample`. Name the shape yourself (`call<Mine>(name)`) only when the operation is chosen at run time.

### Tiers

| Tier | Who calls it | Change rule |
| --- | --- | --- |
| `stable` | Any app | Additive only; sealed |
| `beta` | No app | May change in any release |
| `internal` | No app | Private |

The apps Scalius ships follow the same table: whatever they do, yours can do. An app calling a beta or internal operation gets `api_operation_not_stable`. One its approved scopes do not cover gets `api_operation_forbidden`. The whole storefront API is beta or internal for now.

### Rules every stable operation follows

- **Names.** `<resource>.<verb>`: `orders.get`, `products.create`, `objects.upsert`, `variants.bulk_set_stock`. One sealed table maps each name to its operation. A dashboard operation id is refused with `api_unknown_operation`, whose message names the app name. `stableContract.operations` in `@scalius/plugin-sdk/testing` lists them all.
- **Lists.** `cursor` and `limit` in; `{ <plural>, nextCursor }` out. Lists page in `updatedAt, id` order; `updatedSince` starts a sync ([following a list](#following-a-list)). An unknown cursor is `invalid_cursor`.
- **Instants.** Every instant is an ISO 8601 date-time string, in and out.
- **Errors.** Every code is lower_snake (`price_changed`, `api_operation_not_stable`); an area prefix is `<area>_<code>`. `APP_ERROR_CODES` lists every code with its HTTP status. A code is only ever added and its status never changes.
- **Money.** Integer `*Minor` fields with an ISO 4217 `currency` beside them. No stable operation takes a decimal amount.
- **One representation.** A `*.get` or `*.list` returns the same shape as a webhook's `data`. A single resource answers `{ <singular>: Resource }`. Addresses are the `PostalAddress` shape. Decide money from `paymentStatus` and hand-over from `fulfillmentStatus`; `status` is the order's workflow stage. Every state and kind you read is an open list ([value lists](#value-lists-you-read-are-open)).
- **One retry key.** Every stable mutation takes `idempotencyKey` (sent as the `Idempotency-Key` header, 8 to 200 printable characters). Stock moves require it.
  - A repeat by the same caller for the same operation within 24 hours returns the first response (`Idempotent-Replayed: true`).
  - The same key for a different request is 422 `idempotency_key_reused`. One still running is 409 `idempotency_in_progress`.
  - If the first answer was lost, a repeat after two minutes never acts twice: a keyed write answers its first result (and refuses another request under the key with 422 `idempotency_key_reused`), a revision-guarded write refuses as stale, and a create with no key of its own answers 409 `idempotency_outcome_unknown` (read to check, and create with a new key only if it is missing).
  - No request body carries a key.
- **The most is said in words.** A field you leave out never means the largest effect; a misspelled or `undefined` one reads as left out. `fulfillments.create` takes `lines`: a list, or `"all"` for every unit not handed over yet. `payments.charge` takes `amountMinor`: an amount, or `"balance"`. `discounts.create` takes `customerSegmentIds`: a list, or `"all"` for every customer; a product discount (`target: "line"`) names its products or collections; and `discounts.update` keeps every field it leaves out (`null` or `[]` takes a limit off). A list you send replaces the stored one: where an entry of it had a limit (a discount's `buy` or `maxRateMinor`, a rate's `maxWeightGrams`, a segment's `maxMinor`), send the limit as you read it, or `null` to take it off; without it the write is refused and names the field. A bulk write needs ids or a filter with a condition in it.
- **Revision preconditions.** A write that is not a create takes the revision it was based on (`expectedRevision`, or `expectedStockVersion` for a SKU's stock). A stale value is 409 and changes nothing. On the order's commands (`orders.set_status`, `orders.mark_delivered`, `orders.mark_pickup_ready`, `fulfillments.void`, `payments.create`, `payments.charge`) and the stock writes (`inventory.adjust`, `inventory.set_stock`) it is optional, and stays so: given and stale, it is refused with `order_revision_conflict` or `stock_version_conflict`; omitted, the write acts on the record as it is (the order's own states still refuse a move they do not allow). The bulk writes leave a changed record alone and list it in their failures. A few writes take none yet; adding one later is additive.
- **Contact data.** Protected fields read `null` without their scope; filtering by them or setting them is refused (`contact_scope_required`).
- **Named refusals.** A refusal names what happened, so an app can tell a stale read from a lost race from a mistake:
  - a stale revision: `order_revision_conflict`, `stock_version_conflict`, `return_revision_conflict`, `segment_revision_conflict`, `supplier_revision_conflict`, `purchase_order_revision_conflict`, `inventory_transfer_revision_conflict` (read again, then retry with the new revision);
  - a document past that step: `purchase_order_state_conflict`, `inventory_transfer_state_conflict`; more than is still open: `quantity_exceeds_open`; stock already promised: `stock_committed`; a retired SKU: `variant_retired`; a supplier with open purchase orders: `supplier_has_open_purchase_orders`;
  - another command on the same order still running: `return_command_in_progress` (retry with the same key); a segment name in use: `segment_name_taken`;
  - a webhook subscription to records the app may not read: `app_scope_required` ([your own webhook endpoints](apps.md#your-own-webhook-endpoints)).
- **Checkout refusals.** What your functions answer can refuse a buyer's checkout, with the store's words for the buyer and these reasons for you: `properties_invalid` (an answer your line input refuses, or a key no active app declares), `purchase_option_unavailable` (an option no active app offers, or two of one app on a line), `checkout_app_unavailable` (an option's owning app did not answer its line), `purchase_options_conflict` (two owners priced one line) and `add_on_unavailable` (an add-on the line cannot take).

### Following a list

To keep a copy of the store's records, always send `updatedSince`: the first time `1970-01-01T00:00:00Z`, and after that the last `updatedAt` you saw. Walk `nextCursor` to the end each time. Add no overlap of your own: the store shows a change only once nothing can be written behind it any more, so none that moves `updatedAt` is missed. A change therefore shows up a few seconds after it is made (about 20 on a store whose database is Turso, and later while a long write is open on PostgreSQL). The records of the last second you saw come again at the next sync, so write by `id` and let a repeat change nothing. A record that changes while its page is read is left out and comes on a later page or with the next sync, so the last `updatedAt` you saw never passes a change you were not shown. A list says what changed, never what was deleted: that is an event. For a change at once, take the event ([webhooks](apps.md#your-own-webhook-endpoints)) and use the list to catch up after a gap. A read by `ids`, or without `updatedSince`, shows everything at once and is no place to start following from.

A list tells what moves the record's `updatedAt`. For orders, their margins, products and their shipping profiles that is everything they show. These show something that changes without it:

| List | Not told |
| --- | --- |
| `customers.list` | `totalOrders` and `lastOrderAt`: follow the orders |
| `inventory_levels.list` | `stockVersion`: a refused stock write answers the one of now |
| `abandoned_checkouts.list` | that a checkout was abandoned or became an order: take `checkout.abandoned` |
| `warranties.list` | the latest claim: read the record again |
| `product_specs.list` | a value renamed or merged into another: follow `attribute_values.list` |

Every other list promises the record's own fields and no more: what it shows of another record (a name, a count) may change unseen, so read it whole now and then.

### Value lists you read are open

Every list of values you read may gain members in any release: a state, a kind, a source, a layout. A value is never renamed, repurposed or removed; that would be a break. So handle a value you do not know by the list's fallback below, never as an error, and give every `switch` over one a default branch (at runtime a status can carry a value outside the list you compiled against). Every list you send (a status you ask for, a filter, a slot or a part you declare) is closed: the platform refuses a value outside it, and the list only widens. The storefront's lists are in [Storefront](storefront.md#value-lists-you-read).

| List | What it is | A value you do not know |
| --- | --- | --- |
| `ORDER_STATUSES` | The order's workflow stage (`status`) | treat an unknown status as a stage you do not act on |
| `PAYMENT_STATUSES` | The order's money (`paymentStatus`) | treat an unknown value as not paid |
| `FULFILLMENT_STATUSES` | The order's hand-over (`fulfillmentStatus`) | treat an unknown value as not handed over |
| `ORDER_CHANNELS` | Where the order came in | treat an unknown channel as one with no handling of its own |
| `FULFILLMENT_TYPES` | How a line reaches the buyer | treat an unknown type as a line you do not hand over |
| `FULFILLMENT_RECORD_STATUSES` | A fulfilment record's state | treat an unknown value as not counting, like `voided` |
| `PAYMENT_RECORD_STATUSES` | A payment record's state | treat an unknown status as money not taken, like `pending` |
| `PAYMENT_RECORD_TYPES` | What a payment record is | treat an unknown type as a record you do not count |
| `REFUND_STATUSES` | A refund's state | treat an unknown status as not refunded yet, like `pending` |
| `REFUND_SETTLEMENTS` | Where a refund's money goes | treat an unknown settlement as one you do not act on |
| `RETURN_STATUSES` | A return's state | treat an unknown status as a return still open |
| `RETURN_SOURCES` | Who opened a return | treat an unknown source as one with no handling of its own |
| `SHIPMENT_STATUSES` | A shipment's state | treat an unknown status as a parcel still open |
| `GIFT_CARD_STATUSES` | A gift card's state | treat an unknown status as not usable, like `disabled` |
| `GIFT_CARD_SOURCES` | How a gift card came to be | treat an unknown source as one with no handling of its own |
| `GIFT_CARD_TRANSACTION_KINDS` | A gift card ledger entry's kind | count an entry of an unknown kind by its amount, as the balance does |
| `GIFT_CARD_ACTOR_TYPES` | Who wrote a ledger entry | treat an unknown actor as one with no handling of its own |

Every other list in a representation or an event fact (a warranty's or a claim's status, an object record's status, a discount's source, a conversation message's author) follows the same rule: treat a value you do not know as one you do not act on. The store never refuses to send a body for a state it does not list yet: it sends the state as stored.

**The order's stages.** `status` holds the workflow stages `incomplete`, `pending`, `processing`, `confirmed`, `shipped`, `delivered`, `completed`, `cancelled`, `returned` and `refunded`. All of them are permanent stages: the store's own rules move orders through them (cash on delivery is collected only on a `shipped` or `delivered` order), and you may rely on them as stages. A stage is not a money or hand-over fact: `refunded` says the order's workflow ended in a refund, `paymentStatus` says how much came back.

**How states move.** Each state you can see moves by a declared machine, exported from `@scalius/plugin-sdk` so you never copy its table. The machines are sealed with the contract: a machine's states and moves only grow, so a move the platform makes today it keeps making. A machine does not decide everything about a record (a hold or a lock can still stop a move it allows), but no move it declares today is ever taken away.

- `ORDER_MACHINE`: the order's stages; `orders.set_status` refuses a move it does not declare. `COD_MACHINE`: cash on delivery's collection.
- `SHIPMENT_MACHINE`: a courier's report (its answer to a booking, a tracking answer, a push) may move an open shipment to any state it reports, in any order. The store decides where a word lands: `cancelled` for a parcel the courier already picked up, and `returned`, make it `returning`, and it stays so until staff have the parcel (`returned`) or it reaches the buyer after all. A settled shipment (`delivered`, `partial_delivered`, `returned`, `cancelled`, `failed`, listed as `SETTLED_SHIPMENT_STATUSES`) moves only by a courier's correction (`SHIPMENT_CORRECTIONS`): a delivered parcel comes back, and a cancelled booking or a parcel given up goes on once a rider has it after all. Any other report over a settled shipment is never dropped: a late or vague one (an open state, `unknown`, or `delivered` over a partial delivery) is recorded on the order's timeline and changes nothing; one naming another settled state holds the shipment for staff (`reconcile_required`), who apply the report or keep the shipment as it was. A held shipment takes no report until staff resolve it. Units of a shipment are back in stock only once it is `returned`, or `cancelled`.
- `PAYMENT_MACHINE`: a charge (`type` `full`, `deposit` or `balance`), moved by its provider's events: `confirmed` (also a capture) to `succeeded`, `authorized`, `failed`, and `cancelled` (a released authorization, a void, or a switch to another gateway); a gift card's tender given back is `refunded`. Captured money is never cancelled: it goes back as a refund record. `REFUND_RECORD_MACHINE`: a refund record (`type` `refund`), moved with its refund: `pending` to `refunded` or `failed`; a completed refund the provider turns back is `failed` or `pending` again.
- `WARRANTY_CLAIM_MACHINE`: staff move a claim from any state to any other (start work, resolve, decline, reopen); apps read a claim's status and never move it.
- `OBJECT_RECORD_MACHINE`: an object record's `status` is publication, not a workflow. A type that is not storefront-visible keeps every record `active`; a storefront-visible type's record is `draft` or `published`, and you set either at any time. Changing a type's visibility moves all its records at once. Keep your own workflow in a field of your own, moved by your own machine with `moveRecordStatus`.
- `REVIEW_MACHINE`: a product review's moderation.

### What the stable tier covers

[The stable app API reference](operations.md) lists every stable operation by area, each with its method and path, the scopes that cover it, its idempotency and revision rules, its parameters, body and response, and the resources it answers. It is generated from the contract this SDK release is sealed with (`stableContract.operations` in `@scalius/plugin-sdk/testing`, the same contract `createContractApi` checks your calls against), so it never lists an operation the platform lacks or misses one it has. [The event reference](events.md) does the same for every event topic and its facts.

`custom_fields.*` operations show an app only the merchant's `custom` namespace; your own fields go through `ctx.customFields`. The order timeline is written only with `ctx.timeline.add`.

**Apps place orders.** `orders.create` places a confirmed order for a `customerId` with channel `app`, filed under that customer's account; the app needs no contact scope. A line's `properties` answer line inputs as `{ key, value, revision? }`. A choice that needs agreement (a decline) is taken only when your buyer agreed to its agreement as the store shows it now, and the answer says so with `revision`: the input's current `textRevision` in the store's default language (what the staff order form sends, what the harness's `lineInputs()` shows, and what your `cart.validate` reads as `line.inputRevisions[key].current`). Without it, or at an older one, `orders.create` and `orders.quote` refuse the line (`confirmation_required`). An input that requires a decision (`decision`) is not required on an app's order. `paymentMethod` is `cod` (default) or `net_terms` (see [Deferred payment](#4-deferred-payment)).

**Selling in a chat.** The store knows what delivery costs, so your app never carries a price of its own. Ask with `shippingMinor: "store"`:

1. `orders.quote` with the items and the address, and no `shippingMethodId`: `deliveryOptions` lists what a buyer's checkout would offer there, each with its price for these items (`[]`: the store does not deliver there). `shippingMinor` is null and the totals hold no delivery yet.
2. `orders.quote` again with the `shippingMethodId` the buyer chose, still `"store"`: the total to show them.
3. `orders.create` with the same body, the `contact` they gave you in the chat, the thread as `conversationId`, an Idempotency-Key, and that total as `expectedTotalMinor`: a price that moved since is refused (409 `manual_order_total_changed`), never charged.
4. The pay link, in your reply: `conversations.create_message` with `payLink: orderId` and `{payLink}` in the words ([A pay link](apps.md#a-pay-link)). Later, a reminder with `ctx.messaging.chat` ([In a chat](apps.md#in-a-chat)).

The `conversationId` is what lets the link go into the chat. A chat on Messenger proves no phone and no email: anybody can type a number there. So a thread's `customerId` says who writes, not whose orders these are: never tell a chat about an order it did not place, and never save a typed number on the customer to find one.

An option the address does not have is refused with `details.deliveryOptions`, those it has. An address in Bangladesh needs `placeIds.city` and `.zone`. The [`chat` example](../examples/chat) takes an order from the first word to the link.

**Stock.** `onHand` counts the units in the building, those already promised to an order included, so it is not what a shop can still sell, and `variant.inventory_changed` is silent when an order promises units or lets them go. Never offer `onHand` as a free quantity elsewhere: keep some back. A figure of the units still sellable is planned; it will be a field of its own, and `onHand` keeps its meaning.

**Point of sale.** Declare your own sales channel in the manifest (`salesChannels: [{ id: "counter", name: "Shop counter" }]`, channel id `<app id>:counter`); it sells from every active location until the merchant unlinks one. `orders.create` with `salesChannelId` set to that channel, `shippingMinor: 0` and `pointOfSale: { locationId, staffMemberId?, tenders: [{ via, amountMinor, reference? }] }` rings up an in-person sale (channel `pos`); taking its money needs `write_payments` beside `write_orders`. `via` is `cash`, `card_terminal`, `mobile_wallet` or `other` (a card your terminal charged names its transaction in `reference`). The tenders cover the total and only cash gives change. The order is paid (each tender less the change is a payment of its `via`), handed over at that location's counter and delivered, and its stock leaves that location. It answers `{ order }` whose `pointOfSale` is the receipt: the location, the cashier, each tender, `tenderedMinor` and `changeMinor`. It sells only products the merchant published to your channel (its publications are its catalogue): any other line is refused with 422 `sales_channel_product_unpublished`, on the sale and its quote alike. Refusals write nothing: `pos_tender_short`, `pos_change_without_cash`, `pos_staff_unknown`, `pos_location_unavailable`, `pos_location_not_on_channel`, `inventory_location_shortfall` (the location lacks the units, whatever the store holds elsewhere) and 403 `pos_sales_channel_not_owned`. Send the till's own sale id as the Idempotency-Key: a retry returns the same order and repeats nothing. A walk-in buyer still needs a contact with a phone, or a `customerId` (a store "Walk-in" customer). Before taking money, `orders.quote` prices the same body (tenders optional) through the same path and writes nothing: `{ quote }` with the lines, discounts, tax, `totalMinor` and `pointOfSale: { tenderedMinor, changeMinor, dueMinor }`, refusing what the sale would refuse. Send the quoted total as `expectedTotalMinor` on the sale: a total that moved since is 409 `manual_order_total_changed`. `inventory_locations.list` with `salesChannelId` lists the counters your channel sells from. The [`pos` example](../examples/pos) is a complete till, quote included, with its tests.

**Staff.** `staff.list` and `staff.get` (`read_staff`) read the directory to attribute work: each member's id, name, roles, whether they are the owner and whether they are active. Removed staff stay listed as inactive, so past sales keep a name. Nothing to sign in with ever appears: no email, phone, session or permissions.

**Affiliates and referrals.** `orders.list?discountCode=REF-NADIA` lists the orders that redeemed a code at checkout, matched without regard to case or surrounding spaces, read from the code's indexes and paged like any order list. Read `discountApplications` on each order to confirm the code before paying commission.

**What an order earned.** `order_margins.list` (`read_orders` and `read_product_costs`, both): each order's net sales, delivery, apps' charges (`chargesMinor`), tax, product costs, courier charges and payment fees in the store's currency, with its lines, by the rules of the store's own Profit by product report. Build accounts on it instead of adding up orders, returns and refunds yourself. `revenueMinor` is all the order brought in, without tax: goods, delivery and the apps' charges, after discounts, returned goods and money given back. Work out a profit from this, never from its parts, for a later version may add to them: `revenueMinor - costMinor - (courierChargeMinor ?? 0) - (paymentFeesMinor ?? 0)`, and say so where one of the two is null. Sync with `updatedSince` and `cursor`, or read up to 50 `ids` an event named; no event carries a cost. An order that answers `counted: false` was cancelled or never finished: it sold nothing, so take its sale out of your books. What a courier or a provider charged for it may still stand. Null is not 0: `courierChargeMinor` and `paymentFeesMinor` are null when a courier or a payment provider has not said what it charged, and 0 when none did.

**Reviews.** `reviews.list` (by product, status or customer; `updatedSince`), `reviews.get`, `reviews.create`, `reviews.set_status` and `reviews.reply`: `read_reviews` reads, `write_reviews` imports and moderates; the reviewer's name needs `read_customer_names`. `reviews.create` requires an Idempotency-Key and takes the review's id from it, so re-running an import writes nothing twice. A review is a verified purchase only when it names a delivered order line (`orderItemId`) of its customer: `verified: true` without one is refused with `review_not_verifiable`, a line not yet delivered with `review_not_eligible`. Imported history names no line, shows without "Verified purchase", keeps its `createdAt`, and never blocks the buyer's own review. `status: "published"` holds only if the store's content check passes; otherwise the review waits as `pending`. `reviews.set_status` publishes, or rejects with a content reason, at `expectedRevision` (`review_revision_conflict` when stale). `reviews.reply` sets the store's public reply ("Response from <store>", at most 2,000 characters; `body: null` takes it down) at `expectedRevision` the same way; the review reads it back as `reply`, and it shows with the review while it is published. Truncated `review.*` webhooks point at `reviews.get`. Because the review's id derives from the key, running an import again after the 24-hour replay window still finds each review and writes nothing: keep each source review's own id as its key. A review's title is at most 120 characters, its body 5,000 and its display name 60 (characters, as the contract's `maxLength` counts them). The [`reviews` example](../examples/reviews) imports and moderates.

**Digital goods.** `digital_assets.list`/`get` (`read_products`) return files and licence-key pools with limits, sizes and key counts, never a link or a key. `digital_access.list` (`read_orders`) lists an order's or a customer's access with a sealed `status`. `digital_access.grant` (`write_digital_access`, Idempotency-Key required) gives a paid line's buyer an item the line's product delivers: an owed line is delivered exactly as the store would, revoked access comes back, and a repeat grants nothing twice. `digital_access.revoke` (`write_digital_access`) stops downloads and key reveals at once; assigned keys are never reissued. Revoking has no undo, so the consent screen shows `write_digital_access` as destructive; `write_orders` reaches neither. Refusals are named codes such as `digital_access_order_unpaid` and `digital_keys_exhausted`.

**Store settings and sales.** `read_settings` reads `markets.list`/`get`, `shipping_zones.list`/`get` and `tax_regions.list`/`get`: amounts in integer minor units beside a `currency`, rates in basis points. Local pickup is the zone `pickup`. A destination takes its most specific zone or region; none matching means no delivery and no tax. `read_analytics` reads `analytics.get_summary({ from, to, granularity? })` over at most 366 store-calendar days with day, week or month buckets: orders, gross sales, discounts, refunds, net sales, shipping, taxes, units and average order value. It carries no sessions or visitors: the store does not record them.

**Shipping setup** (Sensitive `write_shipping`). A shipping, courier or shipping-rules app sets up delivery with no core change. `shipping_zones.create`, `.update` and `.delete` write a delivery zone with its countries, admin areas, postal prefixes and places (`placeIds`, from `delivery_locations.list`), each in one zone only, and its `rates`: flat (`feeMinor`), free over an items subtotal (`freeOverMinor`), or a courier app's rate provider (`rateSource: "<app id>:<provider id>"`) that quotes at checkout and falls back to `fallbackFeeMinor`. Rates live inside their zone under the zone's `revision`: `rates` is the whole list in checkout order, an entry with `id` keeps that rate (fields left out keep their value; `{ id }` alone leaves it as it is) and a rate left out is removed. Local pickup is the zone `pickup`: send only its `rates`, each with a `pickupAddress`, under its own revision (0 until first saved). `shipping_profiles.list`/`get`/`create`/`update`/`delete` group products that ship differently, with rates behind delivery options in weight (grams) and order-value bands; `product_shipping_profiles.list` reads which profile each product ships under and `product_shipping_profiles.set` moves up to 25 products per call, each item answering alone (`write_products` may move them too). Stale writes are 409 `shipping_zone_revision_conflict` or `shipping_profile_revision_conflict`. `read_settings` reads zones, profiles and places.

**Tax and markets.** Sensitive `write_taxes` sets the store's tax up as the Taxes settings do: `tax_regions.create`/`update`/`delete` (a country is the registration; an admin area, postal prefix or Bangladesh place is a region of one; a country chooses its tax provider, your app's own included), `tax_rates.get`/`create`/`update`/`delete` (a rate of one class in one region, in basis points, with its own `revision`), `tax_classes.*`, `tax_classifications.list` and `.set` (up to 25 products or SKUs per call: `variantId` names a SKU, `null` says the product itself; each with an optional `expectedRevision`, the product's; each item answers `updated`, `unchanged` or `failed`) and `tax_settings.get`/`update` (collect tax, tax shipping, the default and shipping classes, the label, the store-wide provider). While tax is on, a write that leaves a taxable default or shipping class without an active rate is refused with 409. Sensitive `write_markets` runs `markets.create`, `markets.update` (countries, currency, `fxRate` as an exact decimal string and its source, price adjustment in basis points, rounding and ending in minor units) and `markets.delete` (never one that took orders); the backup market's language is the store's default language, which no app scope changes. Every write that is not a create names the record's `revision` as `expectedRevision` (stale: 409 `tax_<record>_revision_conflict` or `market_revision_conflict`).

**Apps sync products.** `products.create` makes a product with options and SKUs, with minor-unit prices and stock 0. Quantities move through `variants.bulk_set_stock` or `inventory.*` under `write_inventory`. `products.update` patches under `expectedRevision`.

**Gift cards** (`read_gift_cards`, Sensitive `write_gift_cards`) issue, adjust and update under `expectedRevision`. Each answers `{ giftCard, transactions }`: the card as a `gift_card` webhook carries it and its newest 200 ledger entries, each as a `gift_card_transaction` webhook carries it; `gift_cards.list` lists the same cards. The code never reaches the app; the store delivers it to the owning customer. What one app issues and tops up a day stays within the merchant's limit (403 `app_gift_card_limit`).

**The inbox** (Sensitive `read_conversations`, `write_conversations`). Threads are order, store and chat-channel threads (`channel`: whatsapp, messenger, …), synced by `updatedAt`. `conversations.create_message` posts a public reply (the thread then waits on the buyer) or an internal note; the line names your app. A public reply in a chat thread is refused (422 `conversation_channel_unavailable`) while its messaging app is not ready. `payLink: orderId` puts an order's private pay link where a chat reply says `{payLink}`. Handle `conversation.message_received` (facts: `conversationId`, `messageId`, `seq`, `channel`) to react to buyers.

**Payouts** (Sensitive `write_payouts`). `payouts.create` takes `providerId`, `payeeRef` (your seller id), `payeeAccountRef`, `amountMinor`, `currency` and a required Idempotency-Key: one key sends one payout. It answers 201 with the payout (`processing`, `paid`, or `failed` with `failureCode`); 503 `payout_outcome_unknown` (`details.payoutId`) means the provider's answer was lost: repeat the same request with the same key and it is resubmitted, never sent twice. The key with another request is refused for good (422 `idempotency_key_reused`; after the key's 24 hours the payout record answers it, with `details.payoutId`); a provider that is not ready is 422 `payout_provider_unavailable` with nothing recorded. `payout.created` and `payout.updated` reach only your app.

**Bulk runs.** `variants.bulk_set_prices`, `variants.bulk_set_stock`, `customers.bulk_tag`, `products.bulk_set_status` and `products.bulk_publish` take up to 5,000 items and support a dry run. 250 items finish inline; a larger run answers 202 and drains in the background (`bulk_runs.get`). A failed run keeps what it changed: send its request again with `continueRunId` to finish it. Starting the same percent or amount price change beside one that stopped part way within 7 days is 409 `bulk_run_unfinished`, with `details.runId`.

**Warranties** (`read_orders`; `write_warranties`, destructive). An app that sells protection keeps no coverage store: `warranties.issue` (`{ orderItemId, quantity, policy: { key, name, durationUnit: "days" | "months" | "years" | "lifetime", durationValue?, terms? } }`, Idempotency-Key required) makes the line hold `quantity` of your records, one per unit, each the store's own warranty under your plan (revisioned by `policy.key`: new terms are the plan's next revision; records keep theirs), with a buyer-facing `code` like `8K4-XP2-MN9`. Buyers see them in their account and on the order and claim them like any warranty (guests by receipt proof); staff move the claims. `warranties.void` (`{ orderItemId, quantity }`) makes at least `quantity` of them void, newest first. Both set targets (voided units count toward issue), so send the units from the order as it is now: a repeat, a late event, or a refund and a return of the same unit change nothing twice. `warranties.get` and `warranties.list` answer `WarrantyResource` (with its order's number, the line's item, the unit, the code, `startsAt` and `expiresAt`, null for lifetime), as `warranty.issued` and `warranty.voided` deliveries carry it. `warranties.list?orderId=` lists an order's records; without `orderId` it lists your own records across the store (never another app's), filtered by `status` (`active`, `expired`, `voided`), `policyKey` and `updatedSince`, 50 a page in (`updatedAt`, `id`) order, a record's update being its issue or its void: build a staff Protection list or a sync on it. A gift card line and a cancelled order are refused; at most 100 units a line.

### Testing against the contract

`createContractApi({ handlers })` answers `ctx.api.call` in tests from the stable operations sealed with your SDK release. It refuses what production refuses: an unknown operation, an ungranted scope, a missing or unsupported `idempotencyKey`, an undeclared body field, and a value or response that breaks the operation's schema. The checker covers a JSON Schema subset (types, enums, lengths, patterns, required fields) and ignores `format` and other keywords it does not know, so it is weaker than the production routes: a malformed date-time that production rejects can pass here. Test production refinements and format checks against a host. A repeat with the same key replays the first answer. Build a handler's answer with `sample("order", { id: "ord_1", lines: [{ quantity: 2 }] })`: every field you leave out comes from the same contract, so a field the platform adds never breaks your test.

## 4. Deferred payment

An order can be placed unpaid and paid later (net terms).

- A deferred order commits `pending` and `unpaid`, with stock reserved as for cash on delivery, and a due date: placement plus `days` (1 to 365).
- The built-in method is `net_terms`. The merchant decides who may use it (customer tags, segments, or an app's `checkout.payment_methods` `allow` while the method is `gated`). Guests are never offered it.
- `orders.create` with `paymentMethod: "net_terms"` and `paymentTerms: { kind: "net", days }` places an invoice order (omit `paymentTerms` for the store's default days).
- An app's own deferred method is a payment provider with `flow: "deferred"` and `dueInDays` (1 to 365). It is offered only to signed-in buyers, and only when your own `checkout.payment_methods` answers `allow` for that buyer; a manifest with a deferred provider and no such function is refused. If your function fails, the method stays hidden.
- Money received is recorded with `payments.create` (`write_payments`; `amountMinor`, `via`: `bank_transfer`, `cash`, `cheque`, `card_terminal`, `mobile_wallet` or `other`; optional `reference`; Idempotency-Key required). It emits `payment.updated`, and `order.paid` once paid in full. While the buyer has a payment page open for the order that could still be paid (touched within the last 24 hours, or with a payment still processing at its provider), or a payment is being set up or charged, it is refused with 409 `payment_in_progress` (`details.paymentAttemptId`, `details.status`). To record it anyway send `allowOpenAttempt: true` (for the amount you received): the order's open pages are cancelled at their provider in the same write. If the buyer still pays on one, the payment is applied when it is exactly what the order then owes; on an order already paid in full it is refunded automatically (a late payment, shown as received until the refund lands); any other amount is left on the order for staff to reconcile and is never counted toward what was paid. An order an app marks paid keeps its gift cards and downloads on a staff review hold.
- An order is overdue once its due date passes with money still due: `orders.list` with `overdue=true`.
- A provider payment is accepted on an unpaid `net_terms` order and switches it to that provider.

## 5. Line facts and refunds

Reactions that move units (splitting stock or payouts per seller) need to know which order lines an event covers.

- `fulfillment.created`, `fulfillment.voided`, `refund.created` and `refund.updated` carry `lines: [{ orderItemId, variantId, quantity }]` (at most 500, sorted by order line). Quantities only; read prices from the representation.
- A refund is a record. Its status is `pending`, then `refunded`, `failed` or `partial`.
- `refunds.create` (Sensitive `write_refunds`) takes `amountMinor` and optional `lines: [{ orderItemId, quantity }]`; each line's quantity is at most what earlier refunds that did not fail left. `charges: [{ appId, key }]` names charges of the order it gives back, all that is left of each (`totalMinor - refundedMinor`): `amountMinor` holds that beside the lines', and with charges alone is exactly that. An amount-only refund has no lines. Money goes back through the payments it came from or as store credit, never to a destination the app names.
- `order.refunded` still fires per completed refund payment, including refunds made at a provider outside Scalius, which have no refund record.

## 6. Payment port optional parts, purchase options, discount classes

### Saved methods and authorizations

A payment provider may declare two optional capabilities, each with its operations:

- `vault`: `chargeSavedMethod` and `deleteSavedMethod`.
- `manualCapture`: `capture` and `void`.

How they work:

- A session for a signed-in customer may carry `savePaymentMethod: { customerId, usage: "off_session" }`. The provider's confirmed or `authorized` event then names `savedPaymentMethod: { ref, brand?, last4?, expiryMonth?, expiryYear?, label? }`: an opaque reference plus display facts, never card data. The store keeps it for that customer. Checkout asks to save only for a signed-in buyer whose order has a purchase-option line and a vaulting gateway.
- A confirmed or `authorized` event may carry `review: { reason }` when the provider flagged the payment (its fraud or risk screen). A confirmed payment still counts as paid; an `authorized` one records held funds and credits nothing until it is captured. Either way the store holds the order for staff review in the same write, so nothing ships or is handed over until staff release the hold.
- An `authorized` payment holds money without counting as paid. A held order cannot be cancelled or switched until it is captured or voided. Send `heldUntil` (ISO 8601) with it when you know when the hold ends by itself. A hold the order cannot use (it is cancelled, paid, or holds another payment) is let go at once through your `void`; one you cannot let go is put before staff with its amount and `heldUntil`.
- `payments.charge` charges a saved method without the buyer: `amountMinor` is an amount, or `"balance"` for all that is due (`capture: "manual"` only authorizes); `payments.capture` takes what the order still owes of an authorization (and releases it, answering `voided`, when that is nothing) and `payments.void` releases it; `payment_methods.list` and `payment_methods.delete` manage saved methods. All need the Sensitive `write_payment_methods`, reach only the methods kept for your own purchase options, and capture or void only what your own `payments.charge` holds: any other payment is 404. The mutations need an Idempotency-Key.
- Each command claims a payment attempt before any provider call, keyed from the caller's Idempotency-Key. An unanswered call stays uncertain; a repeat under the same key asks again instead of charging twice (`payment_outcome_unknown`).

Core runs no subscription logic. A renewal is your `orders.create` plus `payments.charge`.

### Purchase options

An app declares `checkout.purchaseOptions` (up to 10, `{ key, title, description? }`): ways to buy a line, such as a subscription or a rental.

- A cart line names its options in `purchaseOptions` as `<app id>.<key>`, at most one of each app: your subscription and another app's protection plan can share a line. An option no active app declares, or two of one app, is refused (`purchase_option_unavailable`).
- The options are part of the line's identity: the same SKU one-time and under an option are two lines. Functions see `line.purchaseOptions` (test with `includes`). The order line freezes each, and the order representation carries `purchaseOptions`.
- Core prices nothing for it. Answer every line carrying your option in `cart.line_prices`: a price (it wins over every list) or an add-on. Without your answer checkout is refused; if another app whose option the line carries prices it too, checkout refuses (`purchase_options_conflict`), so an option that adds to the price answers with an add-on. An add-on the line cannot take (a gift card, a line already holding five add-ons) refuses it as `purchase_option_unavailable`; on an expanded bundle's components it is the bundle's, one fee per bundle unit. `checkout.discounts` and `cart.validate` handle the rest.
- A method kept for a renewal belongs to the one app owning every option of its order. An add-on that bills nothing later (a protection plan paid once) is a line input, not a purchase option.
- The product page's buy form lists every active app's options. A Buyer UI button (`ui.cart.addLine`) and an island's `context.addLine` may add a line under one of your own options, never another app's.
- The app needs a checkout function, a storefront extension or a payment provider (checkout reads the option through one); a manifest with none is refused.

### Line inputs

An app declares `checkout.lineInputs` (up to 10): inputs the buyer fills per line, such as a gift message, a device serial for a protection plan or a delivery date for a booking.

- Each is `{ key, label, help?, type, maxLength?, digits?, options?, products?, variants?, bulk?, decision?, surfaces? }`, with the product's own input types: `text` (up to 200 characters), `textarea` (up to 1,000), `select` (`options: [{ value, label }]`, up to 20) or `checkbox` (sends `"true"`), or `file` (the buyer uploads files: see below). `digits: true` on a `text` takes numbers and nothing else (a player ID): the store refuses anything else under the field before the line is added, takes Bangla digits and spaces, and your functions and the order line read 0-9.
- The buy form draws them after the product's own inputs, under `<app id>.<key>`; the cart edits them; they are part of the line, and the order line freezes them with your app's id.
- `surfaces` says where the store draws its own control: `"product"` (the buy form) and `"cart"` (the cart line's control and the `bulk` actions); absent, both. `["cart"]` is chosen in the cart only and never appears in the buy form's HTML, so no theme has to hide it. `[]` is drawn by you (below); checkout, its `decision` and the no-script checkout still treat it like any other input. A `file` keeps `"product"`; `bulk` needs `"cart"`.
- A `select` or `checkbox` you draw yourself (`[]`) is yours to state once answered: on a line where your app also charges an add-on (`cart.line_prices`), the store prints that add-on's row and not the answer, on the cart page, the drawer, the payment step, the receipt, the account's order and the order email. Name the choice in the add-on's title or `details`. With no add-on of yours on the line (a decline, say) the answer shows; text and file answers always show.
- `products: { customField }` shows an input only on products whose flag is true: one of your own `customFields`, a `product` `boolean` with `storefrontVisible: true`.
- `variants: { customField }` shows it only on SKUs whose flag is true (the staff order form draws it the same way): a `variant` `boolean` with `storefrontVisible: true`. With both, a SKU's own value (true or false) decides and an unset SKU follows its product, so one product's Account offer can take protection while its Redeem Key does not. The buy form draws the input only while a SKU it applies to is chosen, and checkout, staff orders and `orders.create` refuse it on any other line (`properties_invalid`), so your function only ever sees it where it applies.
- An app input is never required to add a line: a card's quick add, an island or an order form adds a line without the product page. To need an answer before the order is placed, declare `decision` (below); for anything else, ask in `cart.validate` with an error on the line.
- Core prices nothing for them. Add to the line with `cart.line_prices` `addOns`. A function that fails is left out (`onError: "skip"`), which sells the input without your add-on: declare `onError: "block"` when an input must never sell unpaid (a protection plan), and read your add-on from the order line (`lines[].addOns`) before you deliver what it paid for.
- Translate the label, help and option labels in `translations.<tag>.checkout.lineInputs` ([Apps](apps.md#translations)): the buy form, cart and checkout draw them in the page's language and the order line freezes what the buyer saw.
- Let the merchant write the words: `labelSetting`, `helpSetting` or an option's `labelSetting` names one of your own `text` or `textarea` settings (without a `default`: your manifest's words and their translations are the default; its `maxLength` at most the room where the words go). Once the merchant fills it, the buy form, cart, checkout and the staff order form show the merchant's words, in the page's language when the setting is `translatable`, and the order line freezes them. A field label holds 60 characters; a checkbox's label (what the buyer agrees to) and any help hold 1,000, room for a consent clause, and the longest answer a buyer may give.
- Such an input carries `textRevision`, the revision of its words as shown, and an answer records the revision it was given to (the buy form and cart send it as the answer's `revision`). Your functions see both in `line.inputRevisions[key]`, `{ answered, current }` (`answered` is null for an answer that named none, such as an order form), and the order line freezes both (`textRevision`, `revision`). When they differ the merchant changed the words since the buyer answered: refuse the line in `cart.validate` if the change matters to you. A choice that needs agreement needs no such check: checkout itself refuses it at an older revision. Test it with the harness's `lineInputs(language)`, which draws your inputs as a buyer sees them.
- Your functions see the product's inputs and your own in `line.properties`, never another app's; `orders.get` and your own webhooks show you the same. An island's `context.addLine({ variantId, inputs: { gift_message: "…" } })` sets your own by key.
- **In the cart.** The cart page and the drawer draw every one of your inputs on each line it applies to, answered or not (a select starts on "Not chosen"), and the buyer edits it in place; the cart is checked and priced again. Without JavaScript the quick checkout draws them as form fields. A `file` input links to the product page.
- **A choice that needs agreement.** Give a select option `confirm: { text, title?, agree? }` (a "decline" that accepts a risk). The buy form leaves it out; the cart asks first in the host's dialog (the agreement, an "I agree" tick box, Go back and Confirm; Escape and Go back record nothing), and the no-script checkout asks with a required tick box. The answer carries the input's `textRevision` (the revision of its words as the buyer read them); checkout takes it only with the current one (else `confirmation_required`, which the buyer reads as "The terms you agreed to for this item have changed. Read them again and agree to continue.", in their language), so changing the agreement asks again, and the order line freezes the agreement's text and `revision` beside the answer. `orders.get` and your order webhooks show it on the line as `properties[].confirmation: { text, revision }` (null for any other answer); earlier orders keep the words their buyers agreed to.
- **The merchant's agreement.** `confirm.textSetting`, `titleSetting` and `agreeSetting` name your own `text` or `textarea` settings (no `default`; `maxLength` at most 1,000 for the text and 120 for the title and tick box) whose value replaces the manifest's words once set, in the page's language when the setting is `translatable` (through the store's language chain), with your manifest's words and their translations as the default. The input's one `textRevision` covers the agreement, its title and its tick box, so editing any of them asks every open cart's decline again.
- **A decision before checkout.** `decision: { requiredSetting?, proceedWith? }` needs an answer on every line the input applies to before a buyer's order is placed: an undecided line joins the cart freely, but the storefront API, the no-script checkout and an agent's checkout refuse the order (`decision_required`, on the line and the input). `requiredSetting` names one of your `boolean` settings that turns it on (absent: always on). `proceedWith` names a choice that needs agreement (your "No protection"): Place order with undecided lines opens the host's dialog once (the agreement, the items it is for, an "I agree" tick box, Go back and Continue); Continue sets that choice on every undecided line in one cart change, checked and quoted once; Go back and Escape record nothing. Without `proceedWith` the buyer chooses on each line. Without JavaScript the page marks each undecided line and shows the agreement once with a tick box that declines them all. On a phone, a line that needs the buyer shows above the folded order summary. Staff orders and `orders.create` are not refused for an undecided line (nobody there can give the buyer's agreement); the line is placed unanswered. An island reads `context.cart.lines()[].undecided` (your inputs a line still needs) and calls `context.cart.decide()` before its own "Proceed to checkout": the same host dialog and cart change, for your inputs only (`{ ok: true, changed }`, or `cancelled`, `undecided` when an input has no `proceedWith`, or `failed`).
- **Cart-wide actions.** `bulk: { apply?: { label, value? }, clear?: { label } }` adds "Add protection to all eligible items" (`apply` sets a checkbox's tick, or `value`, a select choice that needs no agreement, on every line the input applies to) and "Remove all" (`clear`). Each is one cart change, checked once, shown only when it would change a line. An island does the same with `context.cart.setLineInput({ key, value, lineKeys? })` (`value: null` clears; without `lineKeys`, every line it applies to) and reads lines with your inputs, answers and add-ons with `context.cart.lines()`: the host's own action, no cart markup.
- Translate a confirmation (`confirm.<option value>: { text?, title?, agree? }`) and the bulk labels (`bulk: { apply?, clear? }`) under the input in `translations.<tag>.checkout.lineInputs`.
- **Bundles.** A line you expand with `cart.transform` keeps its buyer inputs on the bundle as a whole: your functions see them on each component line, an add-on for them is one fee per bundle unit (on the bundle's anchor), and the order freezes them once, on the anchor. A line whose own inputs carry a surcharge is not expanded. Which inputs a bundle takes follows the bundle SKU's own flags, never a component's, and a `decision` is asked once per bundle line. Every function cart line names its bundle, `line.bundle: { id, title, kind: "expand" | "merge" | "kit", anchor, parent }` (null for a plain line; a store kit above). `parent: { variantId, productId, sku }` is what the buyer chose, sold as these lines (an expanded bundle's or a kit's SKU; null for a merged bundle, whose lines are what the buyer chose). A per-line read holds its records too, so a fee or a flag you keep on the bundle SKU is `reads.<as>[line.bundle.parent.variantId]` (or `.productId`). A rule that counts or requires an answer once per bundle reads only the line with `anchor: true` (an expanded bundle's component holding the fewest per unit, a merged bundle's first line) and skips the rest.
- **Bundles on the order.** `orders.get`, `orders.list` and order webhooks name each line's bundle as checkout froze it: `lines[].bundle: { id, title, kind, parent, anchor, units, perUnit }` (null for a plain line). `parent: { variantId, productId }` is the SKU and product the buyer chose: a store kit's (`kind: "kit"`) or an expanded bundle's; null for a merged bundle, and for an app's bundle ordered before the store recorded it. Count a kit like an expanded bundle. Lines with the same `id` (the function cart's bundle id, unique within the order) are one bought bundle. An expanded bundle's lines are its components, each holding `perUnit` in every one of its `units` (`quantity = units × perUnit`); your answers and add-on are on the `anchor` line alone. Count what you sell per bundle (one warranty record, one engraving) as the anchor's `units`, never its `quantity`: an anchor holding two per bundle has `quantity: 2` for one bundle bought. A refund or return of `q` of a component line's units gives back `q / perUnit` of its bundle units (whole bundle units: `floor`); a protection app that keeps a bundle unit covered while every one of its anchor units is kept writes `floor((quantity − given back) / perUnit)` records (the add-on, and its refund, rides the anchor). A merged bundle's lines keep their own quantities (`units` and `perUnit` null; its `anchor` is its first line). A store kit's lines change only in whole kits and read the kits they hold now; another bundle's line whose quantity staff changed after checkout reads `units` and `perUnit` null, and a bundle line placed before checkout recorded membership reads `bundle: null`: count its own units, or ask the merchant, never guess.
- **Drawing it yourself.** Declare a `cart.line.after` extension: the store runs it once for the whole cart (never once per line), on the cart page and in the drawer, and draws each block you answer under its own line: `{ ui: null, lines: [{ lineKey, ui }] }`, or write it for one line with `extensions: { "cart.line.after": perLine((line, input, settings) => …) }`. `input.lines` carries every line (`lineKey`, product, SKU, title, quantity, unit price, `bundle`, its add-ons) and each of your inputs on it: `eligible`, `value` (the answer or null), `decision` (checkout needs an answer here) and `offers: [{ value, addOnMinor }]`. An offer is your own `cart.line_prices` answer for one choice on one line (a select's choices that need no agreement, a checkbox's `"true"`), per unit (per bundle unit), converted for the buyer's market as checkout converts it. That run reads the real cart as it is (`input.lines`, nothing added) and a separate list, `input.offers: [{ offerId, lineId, key, value }]` (at most 250, your own inputs only; a bundle's offer names its anchor line), and answers `offers: [{ offerId, addOn }]` beside its usual answer; so a price that reads the cart's count or total is the one checkout then charges. `priceLines((line, cart) => …)` from the SDK writes both from one function: it prices every line, then each offer as its line with the choice set, the cart unchanged. Only your app is asked, in one extra run, only when you declare `cart.line.after` and offer a priced choice. That run never blocks the cart, never counts toward your failure circuit and never changes a price; it takes at most 300 ms and a third of the time the request has left, so the blocks keep the rest. If it fails, `offers` is empty and the store does not ask your app again for a minute (one log line a minute). Return null (no entry) for a line that takes nothing. Limits: an order's 99 lines; your line facts within their bounds (10 inputs, 5 add-ons, 20 offers a line: facts that do not fit leave out your blocks alone, logged in your app's log); 128 KiB per answer; a cart check carries at most 256 KiB of blocks, the lines' last. Buttons set and clear your input with `ui.cart.setLineInput(key, value, [line.lineKey])` and `ui.cart.clearLineInput(key)` (every line); a choice with `confirm` opens the store's agreement dialog first; `""` clears as `null` does. The cart's other slots read every line in `input.lines` (without offers) for a summary ("Protection recommended", "Add to all", "Remove all"); fold a list in `ui.disclosure(summary, children)`. If your block for a line that needs a decision does not arrive (your app failed, timed out or ran out of budget), the store draws its own control for that input on that line, so no buyer is stuck; an input the store does not draw in the cart may require a decision only with `proceedWith`.
- **Add-ons in the totals.** The cart page, the drawer, the payment step, the receipt, the account's order page, the order emails and the invoice show each app's add-ons as their own rows after Subtotal (which then counts the items alone on every one of them), one row per app and add-on title summed over the lines' units, a bundle's once per bundle unit: Subtotal and the rows add up to the subtotal checkout charges. The cart check and the quote answer them (`addOns: { itemsSubtotal, rows }`, at most 50 rows: past that, an app's rows fold into one under its name, or "Add-ons" in the reader's language where no name is known, as on a receipt); the drawer, the cart page and quick checkout draw those rows as answered and fold nothing themselves, and an order's pages read them from what its lines froze, so they stay after the app is uninstalled. A line carries at most 5 add-ons (checkout refuses more; a bundle line shows its anchor's once per bundle unit). The rows are display: rows that cannot fit their subtotal show none and are logged, never an error. Title your add-on as the buyer should read the row ("Protection").
- **Add-ons in the cart.** Once checkout has priced a line, every function cart (and a storefront extension's cart) carries `line.addOns` (`LineAddOn`s), the add-ons in its `unitPriceMinor`, so a cart surface can show "Protection ৳350".

```ts fragment
checkout: {
  lineInputs: [{
    key: "plan", label: "Protection plan", type: "select",
    options: [
      { value: "one_year", label: "1 year" },
      {
        value: "declined", label: "No protection",
        // The merchant's own agreement (`decline_text`, translatable); these words are the default.
        confirm: { title: "Continue without protection?", text: "I am responsible for repairs outside the store's warranty.", textSetting: "decline_text", agree: "I agree and want to continue" },
      },
    ],
    bulk: { apply: { label: "Add a 1-year plan to all eligible items", value: "one_year" }, clear: { label: "Remove all protection" } },
    // With the merchant's "Buyers must choose" on, every eligible line needs a plan or the decline;
    // Place order asks once for the decline and sets it on every undecided line.
    decision: { requiredSetting: "require_decision", proceedWith: "declined" },
  }],
},
settings: [
  { key: "decline_text", label: "Decline agreement", type: "textarea", maxLength: 1000, translatable: true },
  { key: "require_decision", label: "Buyers must choose a plan or decline it", type: "boolean", default: false },
],
```

### Buyer uploads

A `file` line input or checkout attribute lets the buyer upload files: a photo to print, a logo to engrave, a prescription.

```ts fragment
checkout: {
  lineInputs: [{ key: "photo", label: "Your photo", type: "file", accept: ["image/jpeg", "image/png"], maxBytes: 2 * 1024 * 1024, maxFiles: 2 }],
}
```

- `accept` is any of `image/jpeg`, `image/png`, `image/webp`, `application/pdf` (default all); `maxBytes` at most 20 MB; `maxFiles` at most 10 (default 1). The store's plan bounds both again (small capacity: 5 MB, 3 files) and the lower value wins; the buy form and checkout show the bounds that apply.
- The store types each file from its bytes (never its name), keeps it private and answers an upload id. The answer of the input is the ids joined by commas: your functions see it in `line.properties` (or the attribute) and the order line shows "2 files". You never receive the bytes in a function; price the input with a `cart.line_prices` add-on like any other.
- Each upload is bound to your input, its product and one order: an id copied from another buyer, another product or an earlier order refuses checkout (`upload_unavailable`).
- After the order, `order_uploads.list` (`read_orders`) answers your inputs' files on an order: `{ id, key, target, orderItemId, filename, mediaType, sizeBytes, url, urlExpiresAt }`. `url` streams the file for 5 minutes: fetch it when you need it, hand it to your print partner at once, never store or log it. You never see another app's files.
- Files no order takes are deleted after 72 hours; ordered ones a year after the order, and when the store erases the customer. Keep your own copy only if your service needs one, under your own privacy terms.
- Without JavaScript a file input cannot upload; a `file` input is never required on a line.

#### Example: an engraving priced per letter

A complete app: it declares a line input, prices it with a store-currency add-on (right in every market), and reads the buyer's answer back from the order. The SDK's tests type-check it with `tsc` and run it in the strict harness.

It never delivers an engraving the buyer did not pay for:

- `onError: "block"`: if its pricing fails, checkout stops with the store's buyer-safe text. The default, `"skip"`, would leave the add-on out while the order line still freezes the engraving the buyer typed.
- It answers every engraved line, a merged bundle's line too (it keeps its own add-ons). Checkout refuses an add-on a line can't take (`add_on_unavailable`: "This item can't take one of the extras chosen for it"), so the buyer removes the engraving. Skipping the line instead would freeze the engraving without its fee.
- It answers a free engraving as a 0 add-on, so the order line records every engraving sold, and it records an engraving only when the order line carries its add-on. It decides from what checkout froze, never from today's `per_letter`: raising the price later never drops an engraving that was free when bought.

<!-- example:engraving -->
```ts
// A complete app that asks the buyer one line input, prices it and reads it back on the order.
import { defineManifest, definePlugin, PLUGIN_API_VERSION, t } from "@scalius/plugin-sdk";

const APP_ID = "acme.engraving";
const TEXT = `${APP_ID}.text`;

export const manifest = defineManifest({
  id: APP_ID,
  name: "Engraving",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Engrave a name on any item, priced per letter.",
  author: { name: "Acme" },
  scopes: ["read_orders"],
  events: ["order.created"],
  settings: [{ key: "per_letter", label: "Price per letter (store currency)", type: "number", default: 20 }],
  // "block": if pricing fails, checkout stops. The default, "skip", would sell the engraving without its fee.
  functions: [{ point: "cart.line_prices", onError: "block" }],
  checkout: {
    // Drawn on the buy form after the product's own inputs, under `acme.engraving.text`.
    lineInputs: [{ key: "text", label: "Engraving", type: "text", maxLength: 20, help: "Up to 20 letters." }],
  },
  objects: {
    engravings: {
      name: "Engravings",
      fields: [
        { key: "order_id", name: "Order", type: "order_reference", required: true },
        { key: "text", name: "Text", type: "single_line_text", required: true },
      ],
      indexes: ["order_id"],
    },
  },
  // Every word in Bangla too: a Bangla buyer's buy form, cart and order line, and a Bangla dashboard.
  translations: {
    bn: {
      name: "খোদাই",
      description: "যেকোনো পণ্যে নাম খোদাই করুন, দাম প্রতি অক্ষরে।",
      settings: { per_letter: { label: "প্রতি অক্ষরের দাম (স্টোরের মুদ্রায়)" } },
      checkout: { lineInputs: { text: { label: "খোদাই", help: "সর্বোচ্চ ২০টি অক্ষর।" } } },
      objects: { engravings: { name: "খোদাই", fields: { order_id: { name: "অর্ডার" }, text: { name: "লেখা" } } } },
    },
  },
});

export default definePlugin({
  manifest,
  functions: {
    // The fee is the merchant's, in the store's currency: checkout converts it for any market.
    // Every engraved line is answered, a free one as 0 and a merged bundle's line too: the
    // order line records what was sold, and checkout refuses an add-on a line can't take.
    "cart.line_prices": ({ cart, language }, settings) => {
      const perLetter = Math.max(0, Math.round(Number(settings.per_letter ?? 0) * 10 ** cart.storeCurrency.decimalPlaces) || 0);
      return {
        prices: [],
        addOns: cart.lines.flatMap((line) => {
          const letters = (line.properties[TEXT] ?? "").replace(/\s/gu, "").length;
          if (letters === 0) return [];
          // The add-on's title is the buyer's, in their language (`input.language`).
          const title = t(language, { words: { en: "Engraving, {letters} letters", bn: "খোদাই, {letters}টি অক্ষর" }, values: { letters } });
          return [{ lineId: line.lineId, amountMinor: perLetter * letters, currency: "store" as const, title }];
        }),
      };
    },
  },
  events: {
    // Read the answer back from the order line: yours and the store's, never another app's.
    "order.created": async (event, ctx) => {
      const read = await ctx.api.call("orders.get", { path: { id: event.resource.id } });
      if (!read.ok || !read.data) throw new Error(`orders.get failed: ${read.error?.code ?? read.status}`);
      const order = read.data.order;
      for (const line of order.lines) {
        const text = line.properties.find((property) => property.key === TEXT)?.value;
        // Engrave only what checkout sold: your add-on is on the line (0 when it was free).
        const sold = line.addOns.some((addOn) => addOn.appId === APP_ID);
        // Keyed by the order line: a redelivered event writes the same record again.
        if (text && sold) await ctx.objects.engravings.put(line.id, { order_id: order.id, text });
      }
    },
  },
});
```
<!-- /example:engraving -->

### Discount classes

An app discount's class follows its target: `lines` is a product discount, `order` an order discount, `shipping` a shipping discount. Its answer says what it stacks with: `combinesWith: { product, order, shipping }`, all three, true or false. It applies only if it and every discount already applied, the store's own included, combine with each other's class. A skipped discount claims no code and commits nothing.

## 7. App writes for building a store

An app can stock and dress a store. It never publishes the shared theme.

- **Batch create.** `products.batch_create`, `categories.batch_create` and `brands.batch_create` take `{ items }`, each the single create's body plus your `key`, and answer `created`, `replayed` or `failed` per item. An item's id derives from its key, so a retry never creates twice. The bound is a store limit: Small capacity 6 products, 12 categories or 19 brands a call; standard capacity 20, 50, 50.
- **Ownership.** Items an app creates are recorded as its own. `app_content.delete` permanently deletes only what the app created, from the trash.
- **Handles.** Collections have a unique handle (`slug`; omitted, it derives from the name). Templates, page presets and section settings may name content by handle: `@category:<handle>` and `@collection:<handle>` in id lists, `{ "kind": "collection", "handle": "…" }` as a product source, `/collections/@<handle>` as a link. Handles resolve when a template is applied or listed. A homepage section naming a missing handle is left out and reported.
- **Theme** (Sensitive `write_themes`). `theme.get`, `theme.apply_template` (your own template only; the replaced draft is kept as a restore point) and `theme.set_section_settings` (a merge into one section, revalidated), `theme.create_page` and `theme.create_section` ([a landing page](apps.md#build-a-landing-page)) change the shared draft under `expectedRevision` (the draft's revision) and `basePublishedRevision`. Staff publish.
- **Menus** (Sensitive `write_navigation`). `menus.get`, `menus.create` and `menus.update` write a menu and all its links (a flat list in tree order, three levels, 150 links) under `expectedRevision`, and publish it with `publish: true`. A refused publish keeps the links and says why. Where a menu shows stays the merchant's choice.
- **Translations** (`read_translations`, Sensitive `write_translations`). `translations.list` walks one kind of resource (a product's options, option values and SKUs are kinds of their own) by cursor with its source text, its translation in a store language (and a market's adaptation), the Outdated fields and an opaque `revision`. `translations.set` replaces one resource's translation under `expectedRevision` (null: none yet), with the read's `sourceDigest` to refuse a save whose source changed; `translations.delete` removes it.
- **SEO** (`write_seo`). `seo_settings.get`/`update` (the homepage title and description, social image, feed and return policy markup), `url_redirects.*` (one hop always: a target that redirects is followed; `batch_create` imports up to 500 per call atomically, a repeat leaves them `unchanged`) and `seo_fields.list`/`update` (a product's, category's, collection's, brand's or page's meta title, meta description, canonical path, noindex and sitemap flags, under the resource's own `revision`).
- **Customer message wording** (Sensitive `write_notification_templates`; `read_settings` reads). `notification_templates.list`/`get`/`update`: each message's email subject and body and SMS body per store language, with the `{{variables}}` it may use, under the templates' `revision`. Test sends stay the dashboard's.
- **Customer roles** and **jobs** let an app gate prices or portals on roles and run long imports. See [Apps](apps.md#customer-roles).
- **Parts that do not show.** A theme keeps the parts of an app that is off, and parts your update no longer has, with the merchant's words. Buyers see the store's own design there, or nothing where a section stood; the Theme page and the publish window list them. Deactivating or uninstalling an app lists the live parts that would fall back to the store's design.

## 8. The contract seal

These parts of the contract are sealed by snapshot tests ([What we promise](promise.md) has the policy and what it does not cover):

- the manifest JSON Schema;
- the SDK's declarations;
- the storefront protocol (component ABI, slots, data shapes, limits);
- the event catalogue and webhook representations;
- function and Buyer UI schemas;
- stable provider port schemas, port tiers and scopes;
- the stable app operations: their names, methods, paths, success statuses, scopes and schemas;
- the error codes (`APP_ERROR_CODES`).

What an app receives is exactly what is sealed: a `ctx.api.call` answer and a webhook body carry only the fields their schema declares. A field the platform sends without declaring it never reaches an app, so no app can come to depend on it. An operation's OpenAPI `operationId` is the name agents and REST tooling use; it is not part of the app contract, and nothing an app receives carries it.

**What may change within a version.** Only additions: a new optional manifest field, a new `ctx` method, a new event, a new function point, a new provider operation, a new stable operation, a new optional input or new output field, a new error code, a new optional field on a storefront data shape. A port may move from beta to stable.

**What may not change.** Removing, renaming or retyping a field; making an output field nullable; removing a field's contact-data protection; changing an error code's meaning or status; moving a stable port back to beta; changing a stable operation's name or the statuses it answers.

**What is not sealed.** Beta operations and beta ports may change in any release. Internal operations are private. Which code an operation answers in a given case is not sealed, only the codes themselves.

A breaking change needs a new contract version, with a host adapter for the old one, which keeps working for at least 24 months after its successor ships.

What this means for you:

- Tolerate fields you do not know, in webhook bodies, representations and function inputs.
- Branch on error `code`, never on `message`.
- Pin your manifest's `apiVersion` and test with `createContractApi`, which checks calls against the operations sealed with your SDK release.
