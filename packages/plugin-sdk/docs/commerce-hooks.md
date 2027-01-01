# Commerce hooks

How an app takes part in commerce: what it may read and write, what it is told, and where it decides inside checkout. [Apps](apps.md) covers the manifest and the lifecycle; the SDK [README](../README.md) has a first app.

| You want to | Use |
| --- | --- |
| Decide something inside a checkout request | A **function**, at one of the [checkout points](#points) |
| Provide a capability (a payment gateway, a courier) | A **port** ([Providers](providers.md)) |
| React after something was written, order risk included | An **event** handler ([Events](apps.md#events), [risk](apps.md#order-timeline-and-risk)) |
| Draw on the buyer's cart, checkout, order or account | A **storefront extension** ([Buyer UI](#buyer-ui-extensions)) |

## 1. Access, event payloads and ports

### Scopes and contact data

[Apps](apps.md#access-and-consent) has every scope and the consent rules. Buyer contact data follows one rule everywhere: you get a field only with its `read_customer_*` scope.

| Where | Without the scope |
| --- | --- |
| An operation's output (fields marked `x-scalius-protected`) | The field reads `null`. A filter or search by it, or a write of it (`orders.update`), is refused with 403 `contact_scope_required`. |
| A webhook's `data` | The field reads `null` unless the merchant chose that customer data for the endpoint (none by default). |
| A provider's input | The field is absent. A port that needs it refuses a manifest without the scope, and the store refuses a port whose stored grant lacks it (`provider_customer_data_not_approved`). |
| A function's input, an event's facts | Never there, with one exception: `contact` in `cart.validate`, whose fields follow your scopes. |

### Event payloads

- An event's `facts` carry ids, states and quantities: never contact data, credentials or money. [The event reference](events.md) lists each topic's facts. An app's handler gets facts only: read the resource with `ctx.api` (`orders.get` answers the representation a webhook carries).
- A webhook delivery adds `data`, the resource's representation (`EVENT_REPRESENTATION_SCHEMAS` in `@scalius/plugin-sdk/manifest`): ids, states, ISO 8601 times, money as integer minor units beside its currency, lines by id and quantity (at most 500 listed) and discount codes as a count.
- Representations only grow within a contract version, so tolerate fields you do not know.
- **Delivery places.** Every address carries `placeIds: { city, zone, area }`: the store's own delivery-place hierarchy, up to three levels, each null where the store has none. A regional pack defines what a level means, so read them only when your app knows that pack, and use the region fields (`countryCode`, `adminArea`, `locality`, `postalCode`) for anything general. An address you send may leave `placeIds` out only for a country whose places the store does not keep. In Bangladesh it must name `city` and `zone` (thana): page them with `delivery_locations.list`, or copy the `placeIds` of an order or a customer's address. Without them `orders.quote` and `orders.create` refuse an order that ships. The courier port adds `placeNames` and, for a courier that declares `locations`, `locationIds`.

### Provider ports

[Providers](providers.md) lists the ports, their tiers and how to build each.

## 2. The checkout-function interface

A function is pure: `(input, settings) => output`, with no I/O. The store validates the input and the output (`PLUGIN_FUNCTION_SCHEMAS` in `@scalius/plugin-sdk/manifest`) and applies the answer through its own checkout rules.

### Points

They run in the table's order, `cart.validate`, `checkout.discounts` and `checkout.shipping_rates` together. They run for the online store and for buyer agents. Staff orders run all but the first two, because staff set lines and prices, and `checkout.deposit`, because staff record what was paid.

| Point | Input beyond `cart` and `reads` | Answer |
| --- | --- | --- |
| `cart.transform` | | `{ operations: [{ op: "expand", lineId, title?, components: [{ variantId, quantity }] } \| { op: "merge", lineIds, title }] }` (50 operations; 20 components) |
| `cart.line_prices` | `lines: [{ lineId, source, storeUnitPrice?, bundle }]` | `{ prices?: [{ lineId, unitPriceMinor, currency? }], addOns? }` ([add-ons](#line-add-ons)) |
| `cart.validate` | `contact` | `{ errors: [{ code, message, lineId? }], commit? }` (20 errors) |
| `checkout.discounts` | | `{ discounts: [{ title, code?, target, value, combinesWith, maxAmountMinor? }], claims?, commit? }` (10 discounts, 10 claims) |
| `checkout.shipping_rates` | `rates: [{ rateId, name, amountMinor, kind }]` | `{ operations: [hide \| rename \| price \| reorder] }` |
| `checkout.charges` | `discountMinor`, `shippingMinor`, `dueMinor` | `{ charges: [{ key, title, amountMinor, currency?, taxable }] }` (5 charges) |
| `checkout.deposit` | `totalMinor` | `{ deposit: { amountMinor, currency? } \| { percent } \| null }` ([Deposits](#deposits)) |
| `checkout.payment_methods` | `methods: [{ methodId, name, gated? }]` | `{ operations: [hide \| allow \| rename \| reorder] }` |

From `cart.validate` on, every point reads the same `cart`, on the cart page, in the quote and at the order: the codes, the buyer, where it ships and what the store's own discounts take off each line. Two exceptions: a cart check not asked for discounts names no codes and takes nothing off, and `cart.validate` and Buyer UI get `destination: null` until a delivery is priced.

- **`cart.transform`.** A bundle's components become real order lines (stock, tax and refunds per SKU); the buyer sees one line at the summed price ([Bundles and kits](#bundles-and-kits)). A gift card line is never changed, a line whose own inputs carry a surcharge is not expanded, and an operation that would take the cart above 99 lines is skipped.
- **`cart.line_prices`.** `prices` set a line's unit price, `addOns` add to it ([Line add-ons](#line-add-ons)). The first of these prices the line: a purchase option's price (only from the app that declares it), an override, a segment's price list, a market's price list, an app's price, the market's FX price, the base price. A sale only lowers what comes after the override. So a one-time line takes an app's price only when no price list but a sale prices it; under a sale the lower of the two is charged.
  - `storeUnitPrice: { amountMinor, currency }` is the item's unit price in the store's currency, buyer-input surcharges included and add-ons not. Look up a rule written in that currency on it and answer with `currency: "store"`: checkout converts once, as it converts a product's price, the market's price adjustment, rounding step and ending included (at 0.0082, +10% and ending .99, ৳1,200 is $10.99, from your app as from the catalogue). For an `fx` or `base` line it is the catalogue price; for a list in the store's currency the list's price; for a list in the market's own currency the SKU's catalogue price.
- **`cart.validate`.** Any error blocks checkout and is shown to the buyer, on its line with `lineId`. `commit` holds capacity ([Commits](#commits)). `contact` is `{ name, email, phone, address: { line1, line2, dependentLocality } }` as the order keeps it, each field `null` without its scope. `contact` itself is `null` on quotes, cart checks and staff orders, so a fraud check decides at placement. Items added to a placed order are asked too: `cart.lines` are then only the units that join it, and `cart.addedTo` is `{ orderId, itemsMinor }`, the order and what its items cost before. A rule about the whole order (a minimum, one delivery slot) was kept when it was placed, so answer no error for it.
- **`checkout.discounts`.** A discount targets `{ kind: "order" }`, `{ kind: "lines", lineIds }` or `{ kind: "shipping" }` and is worth `{ type: "percentage", percent }` or `{ type: "fixed_amount", amountMinor }`. Size it against `cart.lines[].lineTotalMinor`. See [Discount classes](#discount-classes).
- **`checkout.shipping_rates`.** It alone sees a kit's items (weights, profiles) in the kit's place, each naming the kit in `bundle.parent`.
- **`checkout.payment_methods`.** A method marked `gated: true` is offered only if an app answers `{ op: "allow", methodId }` (for an app's own deferred method, only that app). A hide wins over an allow. An order paid as it is placed (staff mark it paid, a point-of-sale sale; method `manual`) does not run it.

### The cart

Every point gets `cart` (`FunctionCart`). All money is integer minor units of `currency`, the currency the buyer pays in.

| Field | What it holds |
| --- | --- |
| `currency`, `decimalPlaces`, `subtotalMinor` | |
| `priceIncrementMinor` | What prices and add-ons round to in this market (100 at whole taka) |
| `storeCurrency` | `{ code, decimalPlaces }`: the store's own currency, the one your settings' amounts are in |
| `channel`, `salesChannelId` | `online_store`, `admin`, `pos`, `agent` or `app` |
| `market` | `{ id, country }`; the country is null before an address is known |
| `destination` | `{ country, city, zone }`: the region only |
| `discountCodes` | The codes the buyer typed |
| `customer` | Null for guests. `id`, `tags` (at most 50), `segmentIds` (of the segment price lists that price this buyer in this market, at most 50), `orderCount` (placed orders, cancelled ones included, unfinished checkouts not), `totalSpentMinor` (paid, net of refunds and lost disputes, in `storeCurrency`) and `roles`, those **your** app gave them |
| `attributes` | **Your own app's** accepted checkout attributes, by `<app id>.<key>` |
| `paymentMethod` | Only for a function that says it uses it ([below](#charges-and-the-payment-method)) |
| `lines` (at most 250) | The table below |

| Line field | What it holds |
| --- | --- |
| `lineId`, `productId`, `variantId`, `sku`, `title`, `quantity`, `categoryIds`, `collectionIds`, `brandId`, `requiresShipping` | |
| `unitPriceMinor`, `lineTotalMinor` | The total is after the store's own discounts and before apps' discounts |
| `weightGrams` | Null when unset |
| `properties` | The product's own inputs and **your** line inputs (`<app id>.<key>`), as the order line freezes them, up to 1,000 characters each |
| `inputRevisions` | Which words of your input the buyer answered ([The merchant's words](#the-merchants-words)) |
| `purchaseOptions` | `<app id>.<key>` of each option on the line, sorted; empty for a one-time purchase |
| `addOns` | Each a [`LineAddOn`](#reading-an-add-on), once checkout has priced the line; empty in `cart.transform` and `cart.line_prices` |
| `addOnStepMinor` | What an add-on on this line rounds to ([Rounding](#rounding)) |
| `bundle` | The bundle it belongs to, or null ([Bundles and kits](#bundles-and-kits)) |

A function never sees another app's answers, attributes or roles. Everything else in the cart is the same for every app.

### Bundles and kits

A **bundle** is what an app makes with `cart.transform`. A **kit** is a SKU made of other SKUs, set in the product editor; checkout expands it itself. An operation of yours that names a kit's line, or expands into one, is skipped and logged.

A function's cart line names its bundle: `line.bundle: { id, title, kind: "expand" | "merge" | "kit", anchor, parent }`.

| | An expanded bundle | A merged bundle | A kit |
| --- | --- | --- | --- |
| Lines a function sees | Each component | Each merged line | One, the kit's, its `quantity` the kits bought and its price the kit's (`checkout.shipping_rates`: its items) |
| `parent` (`{ variantId, productId, sku }`: what the buyer chose) | The bundle's SKU | null | The kit's SKU |
| The one line with `anchor: true` | The component holding the fewest per bundle unit (the first on a tie) | The first line | The kit's line |
| Buyer inputs | On every component; frozen once, on the anchor | On each line | On the kit's line |
| Your add-on | One fee per bundle unit, charged on the anchor | Per line, as on a plain line | One fee per kit |

- A rule that counts or requires an answer once per bundle reads only the line with `anchor: true`.
- A bundle takes the inputs its own SKU's flags allow, never a component's, and a `decision` is asked once per bundle.
- A per-line read also holds the parent's records: a fee you keep on the bundle's SKU is `reads.<as>[line.bundle.parent.variantId]` (or `.productId`).
- Your price or purchase option for a kit's SKU is the kit's price, a `percent` add-on is of it, and a discount on the kit's line lands on its items. An answer for an item's SKU never reaches inside a kit. The order holds the kit's items, each charged its exact share of the kit's price; an item whose share does not divide is two lines.

**On the order**, `orders.get`, `orders.list` and order webhooks name each line's bundle as checkout froze it: `lines[].bundle: { id, title, kind, parent, anchor, units, perUnit }`, null for a plain line. Lines with the same `id` are one bought bundle.

- An expanded bundle's or a kit's line holds `perUnit` in each of `units` bundles (`quantity = units × perUnit`). Count what you sell per bundle (one warranty record, one engraving) by the anchor's `units`, never its `quantity`.
- A refund or return of `q` units of such a line gives back `floor(q / perUnit)` whole bundles. An app that covers a bundle while every anchor unit is kept writes `floor((quantity − given back) / perUnit)` records.
- `units` and `perUnit` are null on a merged bundle's lines, and on a bundle line whose quantity staff changed: count its own units there, or ask the merchant, never guess. A kit's lines change only in whole kits.

### Charges, and the payment method

What the order costs beside its goods and its delivery: a fee for cash on delivery, a gift box, a tip.

```ts fragment
functions: [{ point: "checkout.charges", uses: ["paymentMethod"] }],

"checkout.charges": (input) => ({
  charges: input.cart.paymentMethod?.cashOnDelivery
    ? [{ key: "cash_fee", title: t(input, { en: "Cash on delivery fee", bn: "ক্যাশ অন ডেলিভারি ফি" }), amountMinor: 2000, currency: "store", taxable: true }]
    : [],
}),
```

- **A charge is a row of its own** under your title wherever the order's money is shown, and "Other charges" in the store's reports. It is never an order line, so nothing is packed, stocked or returned for it. `order.charges` lists them, and `order.totalMinor` already holds them.
- **`key`** is your own name for it, once in an answer. **`amountMinor`** is in the cart's currency or, with `currency: "store"`, in the store's, converted at the rate alone, as a delivery fee is. It rounds half up to `cart.priceIncrementMinor`, never to nothing; 0 adds no row. A charge never takes money off: that is a discount.
- **`taxable`** must be said. `true` taxes it as delivery is taxed, and only where the store taxes delivery: a fee, a gift box. `false`: a tip, a donation.
- **It sees what is left**: `dueMinor` is the goods and the delivery after every discount. "2% for a card" is `Math.round(input.dueMinor * 0.02)`. No discount reaches a charge.
- **What the buyer chooses** (a gift box, a tip from a list) is a checkout attribute of yours.
- **`cart.paymentMethod`** is `{ id, kind, cashOnDelivery }`, or null while the buyer has not chosen. Only `checkout.discounts` and `checkout.charges` can have it, with `uses: ["paymentMethod"]`. `cashOnDelivery` is also true for an advance whose rest is cash: ask it for a cash fee, never the id. `kind` is `cash_on_delivery`, `invoice`, `paid_to_store`, `gift_card`, `none` or `online`.
- **The buyer never pays a total they have not seen.** With such a function checkout prices the order again each time the buyer picks another way to pay, and refuses an order sent at another total. Once placed the price stands: a cash order later paid online keeps its fee, and an unpaid online order can be paid only by the method it was priced for.
- **Gift cards that pay the whole order** leave no method: it is priced as `gift_card`.
- **Every order is charged**, staff's, an app's (`orders.create`) and a counter sale's included. Read `cart.channel` to charge online buyers alone. An order keeps its charges when staff change its items.
- **Refunds.** Refunding everything gives the charges back; refunding goods does not ([Refunds](#5-line-facts-and-refunds)).

Two whole apps: [`cash-fee`](../examples/cash-fee/src/index.ts) and [`pay-discount`](../examples/pay-discount/src/index.ts).

### Deposits

A booking's deposit now and the rest later: answer `checkout.deposit` with what is paid now.

```ts fragment
functions: [{ point: "checkout.deposit" }],

"checkout.deposit": ({ cart }) => ({ deposit: cart.lines.some((line) => line.properties["acme.rentals.from"]) ? { percent: 30 } : null }),
```

- `{ percent }` (at most two decimals) is a share of `totalMinor`, everything the order comes to with delivery, charges and tax. `{ amountMinor }` is in the cart's currency or, with `currency: "store"`, in the store's. Both round half up to `cart.priceIncrementMinor`. As much as the total, or more: all of it is paid now. `null`: you ask nothing, and the order is paid as any other.
- Read what decides it yourself: a product's own deposit is a custom field of yours (a declared [read](#declared-reads)), never a store setting.
- The buyer sees both amounts before they pay, and the order keeps them: no app is asked again. A deposit that changes before the order is placed asks the buyer to look again.
- **The rest is owed on the order and paid online later**, never in cash at the door, so it works for a service, in any currency and in any country. It is `order.balanceDueMinor`. Send the pay link (`ctx.messaging.send` with `payLink`), charge a [kept card](#charging-without-the-buyer), or record money received (`payments.create`). Core sends no reminder: that is your cron job.
- Only a method that charges online now can pay it, so cash on delivery is not offered. A buyer who may pay by invoice still may, and pays nothing now. With a gift card the card pays first and the rest is paid now. Asking at all is what counts: ask for `{ percent: 100 }`, or beside a gift card, and cash on delivery and the store's own advance stay closed.
- The amount is rounded to what a card can be charged (ten minor units in KWD, BHD, JOD, OMR and TND). When the deposit or its rest is too small for every online method, all of it is asked now.
- `order.paid` fires when nothing is due. Until then `paymentStatus` is `partial`, and a download is not handed over.
- A cancelled booking's deposit goes back with `refunds.create`, like any payment.

### The buyer's language

Every point's input carries `language`, the buyer's language as a BCP 47 tag (`bn`): the language of the storefront or page the request comes from, else the store's default. A staff, agent or direct API order runs in the store's default. Answer everything the buyer reads in it with `t` from `@scalius/plugin-sdk`:

```ts fragment
import { defineWords, t } from "@scalius/plugin-sdk";

const COPY = defineWords({ unavailable: { en: "This item can't be gift-wrapped.", bn: "এই পণ্যটি গিফট র‍্যাপ করা যায় না।" } });

"cart.validate": ({ cart, language }) => ({
  errors: cart.lines.filter(cannotWrap).map((line) => ({ code: "no_wrap", message: t(language, COPY.unavailable), lineId: line.lineId })),
}),
```

`t(language, text)` picks the exact tag, then its language (`pt-BR` → `pt`), then `en`. Your manifest's own buyer words are translated in `translations` ([Apps](apps.md#translations)).

### Checkout attributes

An app declares up to 10 questions about the whole order in `checkout.attributes` (`text`, `multiline`, `number`, `boolean`, `date`, `choice`, or `file`: [Buyer uploads](#buyer-uploads)). A Buyer UI `field` draws one; the store owns the input, validation and storage.

- Every answer is a string (a `boolean` is `"true"` or `"false"`). Undeclared keys are dropped, and all of an order's attributes hold at most 8 KiB.
- `orders.get` gives them back under the same full keys (`order.attributes["acme.slots.slot"]`), each app only its own. They are never in URLs, logs or event facts.
- A question an order cannot be placed without (a `required` attribute, or a line input with a `decision`) is approved by name on the consent screen. After an update that adds one, the store asks it as an optional question until a Super Admin approves it, so read a missing answer as no answer.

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

A key names a record; the store fills it in from what it knows for sure. A key that names nothing here (a guest, an unanswered question) reads nothing: `null` for a key, `[]` for a list, never everybody's records.

| Key | Names | In a list's `where` | Where it exists |
|---|---|---|---|
| `customer` | the signed-in buyer; nothing for a guest, or on a receipt opened by its link | yes | every function and slot |
| `order` | the order the page shows. At checkout there is none yet: the read is `null`, and what you [commit](#commits) for it is created with the order, under the order's id | yes, in order slots | order slots, `cart.validate`, `checkout.discounts` |
| `line.variantId`, `line.productId` | one record per SKU or product of the cart or order, and of the bundles they were bought as; at most `max` | no, it names several | where there are lines |
| `line.input.<key>` | one record per distinct answer to one of your line inputs: a seat, a time. An answer longer than 128 characters names nothing | no, it names several | checkout slots, every function |
| `discountCode` | one record per code the buyer typed, in upper case | no, it names several | checkout and cart slots, every function |
| `attribute.<key>` | the buyer's answer to your checkout attribute | yes | checkout, and the answers an order keeps |
| `{ join: ["attribute.day", "attribute.window"] }` | 2 to 4 of your attributes' answers, joined with `:`; nothing while one is empty | yes | as `attribute.<key>` |
| `{ from: "<as>.<field>" }` | the id in a `single_line_text` or `object_reference` field of an earlier read of one record (one hop) | no | where that read names a record |

Public pages have keys of their own: `product`, `product.brandId`, `product.categoryId`, `collection`, `category`, `brand` and `page` ([Bindings and Objects](storefront.md#bindings-and-objects)). `plugin validate` refuses a key where it can never name a record, such as `order` on `account.overview`.

**An answer names a record; it does not prove who typed it.** A slot that reads by a typed phone or number shows that record to anybody who types it. Show points, names and orders by `customer` or `order`, which the store has checked.

#### Lists and records

- A list read `{ as, object, list: { where?, orderBy?, direction?, from?: "now", limit } }` answers up to 50 of your records through one declared index: `where` names its leading fields, `orderBy` its next. A `where` value is a literal or a key: `where: { customer_id: { key: "customer" } }` is this buyer's own list. The field is a `single_line_text`, or a `customer_reference` for `customer` and an `order_reference` for `order`.
- `from: "now"` starts at the run's clock, on an `integer` (epoch ms) or `date_time` order field. Every input carries `now`, the minute the run started: read the time only from there.
- An extension may offer choices computed now, `ui.field("day", { choices })` (at most 50), over a `text` attribute (your `cart.validate` checks it), a `date` or a declared `choice` (some of its values). Label a choice with its own value and the store words it on every later surface: a day in the buyer's format, a declared choice under its translated label (example [`delivery-slots`](../examples/delivery-slots)).
- A custom-field read names up to 10 of your own fields of one owner type (`product`, `variant` or `customer`) and is keyed by that owner.
- `input.reads[as]` is `{ revision, data } | null` for a single key, or `Record<key, { revision, data }>` (existing records only) for a key that names several. `readOne(reads, as)`, `readMany(reads, as)` and `readList(reads, as)` read them typed. Custom-field records have revision 0. Data has the form `ctx.objects` reads. References are not resolved.
- **Bounds.** Each read asks for at most 200 keys (or its `max`), checked before anything is read; the bundles' SKUs count too. A function's reads total at most 256 KiB of JSON. Past a bound the function does not run and `onError` applies.
- **Cost.** Reads ride the batch checkout already sends: one statement per object type, hop, group of custom fields and list, never a round trip. A slot's reads run only on its own page.

### Commits

A `checkout.discounts` or `cart.validate` answer may carry `commit: [{ as, key?, record }]` (up to ten): the next version of records you read by key. A read of several records needs `key`: which of them, also one that does not exist yet. The store writes them in the order's own batch, guarded at the revision you saw (or "must not exist"). If a record changed meanwhile, the order fails with `app_offer_changed` and the buyer reviews it. So a balance is never spent twice and a last place never sold twice.

- **A discount's commit** is written only when one of your discounts or claims applied; a typed code's record only when that code's did. Name the code in the discount (`code`) or the claim, or the answer is refused.
- **A `cart.validate` commit is a hold.** It is written with every order placed, never on a quote, a cart check or an order that fails. Use it for capacity: a delivery slot (`key: "attribute.slot"`), a seat for each item (`key: "line.input.seat"`), a per-buyer limit (`key: "customer"`). Refuse a full slot with an error; answer one more place taken with `commit`. Release a place yourself on `order.cancelled` (a placed order) and `order.expired` (an online checkout never paid: no `order.created` came before it).
- **A record of the order itself:** read it with `key: "order"` (null at checkout, your record of the order when `cart.addedTo` names one) and commit it, so what the order took (points, a code, a place) stands under its id, ready to give back on those two events. In a test, `harness.commit(result, { orderId })` says which order it is.
- A commit the store cannot take (an undeclared or empty read, a key the read did not ask for, an invalid record) is a failed answer: your `onError` applies. A hold that must never be skipped registers `onError: "block"`.
- Committing one record from both your hold and your discount is refused (`checkout_app_unavailable`).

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

- The discount must be on, and one that applies with a code. A code the store itself has is never yours, on or off. Of two apps that claim one code, the first has it. A code nobody claims is unknown to the buyer.
- Give the code back on `order.cancelled` and `order.expired`, from the record you kept under the order, and delete that record in the same write: an event can come twice.

### Discount classes

An app discount's class follows its target: `lines` is a product discount, `order` an order discount, `shipping` a shipping discount. `combinesWith: { product, order, shipping }` says what it stacks with, all three, true or false. It applies only if it and every discount already applied, the store's own included, combine with each other's class. A skipped discount claims no code and commits nothing.

### How apps combine at a point

Several apps at one point run and merge in one order: the merchant's (Apps → Checkout order), else your manifest `priority` (0 to 1000, default 100, lower first), then app id. An app the merchant has not placed runs after the ones they placed. Do not rely on running first.

| Point | Rule | Meaning |
| --- | --- | --- |
| `cart.transform` | `first` | A line is in the first operation that names it; a later one is skipped and logged. |
| `cart.line_prices` | `first` | The first app that prices a one-time line wins it; both apps' logs say which price was used. Add-ons from every app apply. |
| `cart.validate` | `all` | Every app's errors block; every app's holds commit. |
| `checkout.charges` | `all` | Every app's charges apply, each its own row. |
| `checkout.deposit` | `largest` | The largest deposit is asked: it meets every app's. |
| `checkout.discounts` | `stack` | Each discount from what the ones before left. |
| `checkout.shipping_rates`, `checkout.payment_methods` | `sequence` | Operations in order, a later rename, price or reorder over an earlier; a hide always wins. |

### Line add-ons

`cart.line_prices` may answer `addOns`: an amount on each unit of a line (an engraving, gift wrap, a protection plan). Each is one of:

| Form | Meaning |
| --- | --- |
| `{ lineId, amountMinor, currency: "store", title }` | An amount in the store's currency, such as a fee from your settings: right in every market. Checkout converts it at its one locked rate with the market's price adjustment. It takes neither the market's rounding step nor its ending: at 0.0082, +10% and ending .99, a ৳50 wrap is $0.45, not $0.99. |
| `{ lineId, amountMinor, title }` | An amount in the cart's currency. It is not adjusted, since you may have worked it out from cart prices that already are. |
| `{ lineId, percent, title }` | A share (at most two decimals, up to 1,000) of the item's unit price as checkout charges it: after every list, sale and app price, with the buyer-input surcharges, before add-ons and discounts. |

- They apply after the whole price precedence, to lines on sale or on a price list too, and are part of `unitPriceMinor`: quote, tax, discounts, totals and refunds include them.
- Every app's add-ons apply, in the apps' order, **at most five per line**. A sixth refuses checkout (`add_on_unavailable`): an extra the buyer chose is never frozen unpaid. A gift card takes none; the answer is skipped and logged.
- Answer a free extra as `amountMinor: 0`: the order line records it, so you deliver from what checkout sold, never from today's settings.
- On an expanded bundle, answer any or every component: the same app's same-titled add-on counts once. It is one fee per bundle unit, and a `percent` is of the bundle unit's price. Refunding a bundle unit returns its fee.
- `details` holds at most 10 short text lines ("#1 · Phone"). They are frozen on the order line and open under your row in the totals.

**In the totals**, each app's add-ons are rows of their own after Subtotal, one per app and title summed over the lines, wherever a cart or an order shows its money, the emails and the invoice included. Subtotal then counts the items alone. Title an add-on as the buyer should read that row ("Protection"). At most 50 rows: past that an app's rows fold into one under its name. An order's rows stay after the app is uninstalled. [Private pages](private-pages.md#the-add-on-row) shows how a row opens to its details.

#### Rounding

Checkout rounds every add-on once, half up, to its line's step, `line.addOnStepMinor`: the market's increment on a plain or merged line, and on a bundle the increment times the units its anchor holds per bundle, so each of those units pays the same.

- The charge moves at most half a step either way, and a positive amount never becomes free: below half a step it charges one step. ৳351 over a pair of teas at whole taka is ৳352 a box; ৳5 on a 12-pack is ৳12.
- An amount that is a multiple of the step is charged exactly: answer `Math.round(fee / step) * step`, or your own rule. One exception: on a kit's line the step is read before your own price for the kit, and a price that splits the kit differently can change it.
- When the charge differs from your answer, your app's log says so once, with both amounts and the step.

#### Reading an add-on

A function's cart line, the UI slots, the order (`orders.get`, `orders.list`, webhooks) and an island's `context.cart.lines()` all carry an add-on as a `LineAddOn`: `{ appId, title, totalMinor, amountMinor, per, units }`.

| Field | Meaning |
| --- | --- |
| `totalMinor` | What it adds to the line in all, exactly. Sum it, refund against it, show it when nothing else is exact. |
| `per` | `"unit"`: on each unit of the line. `"bundle"`: once per bundle unit, on the anchor. |
| `units` | How many of those the line holds: its quantity, or its bundle units (`bundle.units`). Null when no longer known. |
| `amountMinor` | What one of them pays when that is one amount for all, else `null` (a bundle line whose quantity staff changed). When it is a number, `totalMinor = amountMinor × units`. |
| `appId` | The app that answered it |

Never work `amountMinor` out from a total, and never multiply a bundle's by the line's `quantity`. An island spells the same with `StorefrontMoney`: `{ title, total, amount, per, units }`.

### The store's words

An app may never pass for the store's own **action** (Place order, Pay ৳1,200, Pay now, Continue to bKash, Checkout, Add to cart) or its **amount row** (Total, Subtotal, Shipping, Discount, Tax, Paid, Due now, সর্বমোট and the like), in English or Bangla. Case, spacing, end punctuation and invisible characters are ignored. A Pay word's amount must be a number and a provider one word, so "Pay later", "Pay in 3", "Pay with bKash" and "Continue to read our terms" are yours. "Pay on delivery" and "Cash on delivery" are normal method names.

| Your words | Held to |
| --- | --- |
| A buyer button, a link's words and a run of a sentence's links, a line input's bulk labels, a purchase option's title, a payment method's or shipping rate's new name | the action words, and any store word that has no amount or provider in it, "Pay" and "Pay now" included (a rate may be named "Shipping") |
| An add-on's title and detail lines, a discount's or bundle's title, a buyer key-value label, badge, heading and banner title | the amount words, and the same (a discount may be titled "Discount") |
| A disclosure summary | both |
| A sentence, help, an image's description, a field's or input's labels and choices, an agreement | only when the whole text is one of the store's words ("Total" alone beside your price) |

A label of the first three rows is also refused when one of its words mixes Latin letters with Cyrillic or Greek ones ("Раy now" with a Cyrillic Р). Other look-alikes within one script are not recognised.

A hit never stops a checkout:

| Where | What happens |
| --- | --- |
| A function's answer | The title is drawn as the store's neutral word ("Add-on", "Discount", "Bundle"; numbered when several gave way). A detail line or an expanded bundle's title is left out, and a method's or rate's rename skipped. Your app's log gets one warning per change an hour. |
| A buyer block | It is not drawn: the run fails as `function_invalid_output` with reason `store_words`. |
| Your manifest | A release is refused at install, update, `validate` and build. A word added to the list later never stops an installed app; its next release must meet it. |

### Failure policy and limits

- A function that throws, times out, answers invalidly (`function_invalid_output`) or exceeds its read bounds is left out: `onError: "skip"`, the default.
- Only `cart.transform`, `cart.line_prices`, `cart.validate`, `checkout.payment_methods` and `checkout.deposit` may declare `onError: "block"`: checkout then stops with the store's buyer-safe text. The merchant approves it as access of its own ("can pause checkout"). After an update that adds it, that function runs as `"skip"` until a Super Admin approves it.

| Limit | Value |
| --- | --- |
| Wall time of one run | The smaller of `limits.wallMs` and 1.5 s |
| CPU of one run | The smaller of `limits.cpuMs` and the store's ceiling: 50 ms at small capacity, 200 ms at standard; always 50 ms for Buyer UI |
| All apps in one checkout request | 3 s, shared by the apps that may be skipped. An approved blocking app keeps its own wall time outside it; when those need more than 3 s, the shared part shrinks to what 6 s leaves. |
| Checkout requests that run apps | 60 a minute for a signed-in buyer, 600 for an address. Placing an order, Buyer UI and staff orders are not counted. |
| Added apps at once | Four per checkout |

Past the 3 s or the pace an app is left out, or an approved blocking app refuses checkout. Your app's log says when the shared time ran out before your app was called.

- **Circuit.** After five failed answers within two minutes checkout stops calling the function for five minutes and applies its policy at once. Then it tries once: a good answer closes the circuit, a failure reopens it. The store's staff are told when it opens, and your app's page shows it. From the first answer that does not fit the point's schema, staff read once a day that your app needs an update.
- **Refusing everybody.** When your `cart.validate` refuses every buyer for a while (three refusals counted five minutes apart, no accepted checkout between), the merchant's Home and your app's page quote your latest `message`: write it for both.
- **A run that never returns** stops the app at the next checkout. When it ran beside other apps, each runs alone once more, and only the one that hangs again is stopped.

### Testing

`harness.fn(point, input)` is typed by point, parses the input with the point's schema (a mismatch throws) and checks the answer as the store does: an invalid one returns `ok: false` with `function_invalid_output`. Every run hears `language: "en"` unless the harness was made with `createPluginTestHarness(app, { language: "bn" })` or the input names its own. `fixtures.checkoutDiscountsInput`, `fixtures.cart` and `fixtures.cartLine` build valid inputs. Pass `reads` as the store would resolve them.

### Buyer UI extensions

Declare `storefront.extensions: [{ target, reads }]`, one per UI slot ([the slots](storefront.md#slots)), and implement `extensions[target]` as a pure render returning `{ ui: ui.view([…]) }` or `{ ui: null }`. A bare piece without `ui.view` is refused. A failed render is omitted and never blocks checkout. Test with `harness.extension(fixtures.storefrontExtensionInput(target, overrides?))`.

**The input** carries the target, `language`, `locale`, `currency`, the `cart` (where the slot has one), the `order` (id, status, payment status, lines), the `customer` id, your `reads`, and your own checkout attributes: `attributes` by bare key and `cart.attributes` by `<app id>.<key>`. Beside them:

| Field | Where | Each entry |
| --- | --- | --- |
| `input.lines` | Cart slots | `lineKey`, product, SKU, title, quantity, unit price, `bundle`, every app's add-ons, and `inputs`, each of your line inputs: `eligible`, `value` (the answer or null), `decision` (checkout needs an answer here) and, in `cart.line.after` only, `offers` ([Drawing it yourself](#drawing-it-yourself)) |
| `input.orderLines` | Order slots | `lineKey`, `lineIds`, product, SKU, title, quantity, `unitsTotalMinor`, `bundle`, every app's add-ons as frozen, and your own answers, `inputs: [{ key, value }]` |

**Actions.** Fields are editable only in checkout slots. Buttons run cart operations in checkout slots and the cart drawer. Order and account slots are read-only.

| Action | Does |
| --- | --- |
| `ui.cart.addLine`, `ui.cart.setAttribute`, `ui.cart.applyCode` | The cart operation they name |
| `ui.cart.setLineInput(key, value, lineKeys?)`, `ui.cart.clearLineInput(key, lineKeys?)` | Sets or clears one of your own line inputs on the named lines, or on every line it applies to. The store checks that the input applies, asks for an agreement in its own dialog, and prices the line in the next cart check; checkout checks every answer again. |
| `ui.route(name)` | Calls a declared public route |
| `ui.navigate(ui.to.store(path))`, `ui.navigate(ui.to.page(name))` | Opens a page of the store, or one of your own |

A buyer button runs when pressed: a buyer tree that sets `confirm` is refused. Write money with `moneyFor(input.language, { amountMinor, currency: input.currency })` ("৳350", in Bangla "৳৩৫০").

**Pieces.** `stack`, `columns`, `heading`, `text`, `badge`, `banner`, `keyValue`, `image`, `link`, `divider`, `button`, `field`, `disclosure` and `mark`, drawn with the store's own markup in every theme:

- **A row**, `ui.stack(children, { direction: "horizontal" })`, lays its pieces side by side where its box is wide enough and wraps them where it is not. A vertical stack inside it takes the room left, and moves to a line of its own before it gets narrower than 16rem.
- **A tone** on a stack draws it on that tone's surface (an offer row, a status box). If its last piece wraps to a line of its own, it keeps to the row's end.
- **A mark**, `ui.mark(tone)`, is the tone's glyph in a circle: "!" warning, a tick for success, "i" info, "×" critical, a dot for neutral. It is hidden from screen readers, so the words beside it must say the same.
- **Text.** `ui.text(text, { tone })` colours the words; `emphasis: "mono"` sets an ID or a code in the monospace face.
- **A link inside a sentence.** Give `ui.text` pieces instead of a string: 1 to 20, 2000 characters in all. A piece holds words and an optional `to`. A plain piece keeps its spaces, so put the space between pieces there; a link's words are 1 to 120 characters with no space at either end.
- A button is at least 44px tall on a phone. A toned stack and a mark are refused in a dashboard tree.

```ts fragment
// The offer row under a cart line, one piece of `ui.view([…])`.
ui.stack([
  ui.mark("warning"),
  ui.text([{ text: "Add protection for lifetime support. " }, { text: "Learn more", to: ui.to.store("/pages/protection") }]),
  ui.text("৳350", { tone: "success", emphasis: "strong" }),
  ui.button("Add now", ui.cart.setLineInput("plan", "lifetime", [line.lineKey])),
], { direction: "horizontal", tone: "warning" })
```

A theme styles these pieces with tokens under `ui.<kind>[.<tone>]` ([private pages](private-pages.md#apps-blocks)).

**Words** follow [the store's words](#the-stores-words). Every word is read with its bidi marks removed, so a mark can never reverse "redro ecalP" into "Place order"; a label is also trimmed, and a control character becomes a space. A sentence's links are read joined across pieces that hold only spaces. Key-value values are free ("Paid" beside "Status").

**Links** open a page of the store (`ui.to.store(path)`) or one of your own (`ui.to.page(name, query?)`, by the name of a public route that answers `GET`; one that `needs` an order opens for the order the page shows, and has no link where there is none). Refused as a path, as `function_invalid_output` with reason `store_path_reserved`:

- `/api`, `/apps` (use `ui.to.page`, or a `route` action), `/_x` (your files are `{ app }` image sources) and every path whose first segment starts with `_` or `~`;
- a path with an escape it does not need (`%61`, `%2F`, `%5C`), one a second decoding would read (`%2561pps`) or a malformed one. An escape a path needs (a Bangla slug, a space, `/pages/50%25-off`) stays.

## 3. The stable app API

`ctx.api.call(name, { path?, query?, body?, idempotencyKey? })` calls an operation and answers `{ ok, status, data, error }`. It goes through the same validation, permissions, idempotency and audit as the dashboard. Past your app's calls a minute ([Limits](apps.md#limits)) it answers `rate_limited` with `error.details.retryAfterSeconds`.

[The stable app API reference](operations.md) lists every operation with its scopes, rules, parameters, body and response. It is generated from the contract your SDK release is sealed with (`stableContract.operations` in `@scalius/plugin-sdk/testing`).

A stable operation named literally is typed from that contract. `OperationInput<"orders.get">`, `OperationData<"orders.get">` and `StableSchemas["OrderResource"]` name those shapes in your own functions. An answer gains keys over time, so never build one by hand: in tests use `sample`. Name the shape yourself (`call<Mine>(name)`) only when the operation is chosen at run time.

### Tiers

An app may call only `stable` operations, whose changes are additive. The apps Scalius ships are held to the same: whatever they do, yours can do. A `beta` or `internal` operation is refused with `api_operation_not_stable`, one your approved scopes do not cover with `api_operation_forbidden`. The storefront API is not in the stable tier.

### Rules every stable operation follows

- **Names.** `<resource>.<verb>`: `orders.get`, `variants.bulk_set_stock`. A dashboard operation id is refused with `api_unknown_operation`, whose message names the app name.
- **Lists.** `cursor` and `limit` in; `{ <plural>, nextCursor }` out, in `updatedAt, id` order. `updatedSince` starts a sync ([Following a list](#following-a-list)). An unknown cursor is `invalid_cursor`.
- **Shapes.** A `*.get` or `*.list` returns the shape a webhook's `data` has; a single resource answers `{ <singular>: Resource }`. Every instant is an ISO 8601 date-time string. Money is integer `*Minor` fields with an ISO 4217 `currency` beside them, in and out. Addresses are the `PostalAddress` shape.
- **Errors.** Every code is lower_snake. `APP_ERROR_CODES` lists each with its HTTP status.
- **One retry key.** Every stable mutation takes `idempotencyKey` (sent as the `Idempotency-Key` header, 8 to 200 printable characters). Where the reference says so it is required, such as for a payment or a stock move. No request body carries a key.
  - A repeat by the same caller for the same operation within 24 hours returns the first success (`Idempotent-Replayed: true`). A refusal is not kept: once what it named is put right, the same request runs again under the same key.
  - The same key for a different request is 422 `idempotency_key_reused`. One still running is 409 `idempotency_in_progress`.
  - If the first answer was lost, a repeat after two minutes never acts twice: a keyed write answers its first result, a revision-guarded write refuses as stale, and a create with no key of its own answers 409 `idempotency_outcome_unknown` (read to check, and create with a new key only if it is missing).
- **The most is said in words.** A field you leave out never means the largest effect; a misspelled or `undefined` one reads as left out.
  - `fulfillments.create` takes `lines`: a list, or `"all"` for every unit not handed over yet. `payments.charge` takes `amountMinor`: an amount, or `"balance"`. `discounts.create` takes `customerSegmentIds`: a list, or `"all"`; a product discount (`target: "line"`) names its products or collections.
  - `discounts.update` keeps every field it leaves out; `null` or `[]` takes a limit off. `object_types.update` replaces the whole definition: send all of it.
  - A list you send replaces the stored one. Where an entry of it had a limit (a discount's `buy` or `maxRateMinor`, a rate's `maxWeightGrams`, a segment's `maxMinor`), send the limit as you read it, or `null` to take it off; without it the write is refused and names the field.
  - A bulk write needs ids, or a filter with a condition in it.
- **Revisions.** A write that is not a create takes the revision it was based on (`expectedRevision`, or `expectedStockVersion` for a SKU's stock). A stale one is 409 and changes nothing. A few writes take none.
  - It is optional, and stays so, on `orders.set_status`, `orders.mark_delivered`, `orders.mark_pickup_ready`, `fulfillments.void`, `payments.create`, `payments.charge`, `inventory.adjust` and `inventory.set_stock`: omitted, the write acts on the record as it is, and the order's own states still refuse a move they do not allow.
  - The bulk writes leave a changed record alone and list it in their failures.
- **Named refusals:**

| Code | Means |
| --- | --- |
| `order_revision_conflict`, `stock_version_conflict`, `return_revision_conflict`, `segment_revision_conflict`, `conversation_revision_conflict`, `supplier_revision_conflict`, `purchase_order_revision_conflict`, `inventory_transfer_revision_conflict` | Stale: read again, then retry with the new revision |
| `purchase_order_state_conflict`, `inventory_transfer_state_conflict` | The document is past that step |
| `quantity_exceeds_open`, `stock_committed`, `variant_retired` | More than is still open; stock already promised; a retired SKU |
| `supplier_has_open_purchase_orders`, `segment_name_taken` | As they say |
| `return_command_in_progress` | Another command on the same order is running: retry with the same key |
| `app_scope_required` | A webhook subscription to records the app may not read ([webhooks](apps.md#your-own-webhook-endpoints)) |

**When your functions refuse a checkout**, the buyer reads the store's words and you get one of these reasons:

| Reason | Means |
| --- | --- |
| `properties_invalid` | An answer your line input refuses, or a key no active app declares |
| `purchase_option_unavailable` | An option no active app offers, two of one app on a line, or more than five |
| `purchase_options_conflict` | Two option owners priced one line |
| `checkout_app_unavailable` | An option's owning app did not answer its line, or an approved blocking function failed |
| `add_on_unavailable` | An add-on the line cannot take |

### Following a list

To keep a copy of the store's records, always send `updatedSince`: the first time `1970-01-01T00:00:00Z`, and after that the last `updatedAt` you saw. Walk `nextCursor` to the end each time.

- Add no overlap of your own. The store shows a change only once nothing can be written behind it, so a change that moves `updatedAt` is not missed. Two exceptions: on PostgreSQL, a write left open longer than 10 minutes; on Turso, a write that committed after the store had given up waiting for it.
- So a change shows up a few seconds after it is made: about 20 on Turso, and later while a long write is open on PostgreSQL.
- The records of the last second you saw come again at the next sync: write by `id`, and let a repeat change nothing. A record that changes while its page is read comes on a later page or with the next sync.
- A list never says what was deleted: that is an event. For a change at once take the event ([webhooks](apps.md#your-own-webhook-endpoints)) and use the list to catch up after a gap.
- A read by `ids`, or without `updatedSince`, shows everything at once and is no place to start following from.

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

Every list of values you read may gain members in any release: a state, a kind, a source, a layout. A value is never renamed, repurposed or removed. So handle a value you do not know by the list's fallback below, never as an error, and give every `switch` over one a default branch. Every list you send (a status you ask for, a filter, a slot you declare) is closed: the store refuses a value outside it, and the list only widens. The storefront's lists are in [Storefront](storefront.md#value-lists-you-read).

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

`@scalius/plugin-sdk/manifest` exports the status lists by these names; the others are the field's enum in the resource's schema. Every other list in a representation or an event fact (a warranty's status, a discount's source, a message's author) follows the same rule: treat a value you do not know as one you do not act on. The store sends a state as stored, also one its list does not name yet.

**The order's stages.** `status` is the workflow stage: `incomplete`, `pending`, `processing`, `confirmed`, `shipped`, `delivered`, `completed`, `cancelled`, `returned` or `refunded`. All are permanent stages you may rely on. A stage is not a money or hand-over fact: `refunded` says the workflow ended in a refund, `paymentStatus` how much came back. Decide money from `paymentStatus` and hand-over from `fulfillmentStatus`.

**How states move.** Each state moves by a declared machine, exported from `@scalius/plugin-sdk`: ask `ORDER_MACHINE.reaches(order.status, "cancelled")`, never copy its table. A machine's states and moves only grow. It does not decide everything: a hold or a lock can still stop a move it allows.

| Machine | Moves |
| --- | --- |
| `ORDER_MACHINE` | The order's stages; `orders.set_status` refuses a move it does not declare. |
| `COD_MACHINE` | Cash on delivery's collection. |
| `SHIPMENT_MACHINE` | A parcel, by its courier's reports (below). |
| `PAYMENT_MACHINE` | A charge (`type` `full`, `deposit` or `balance`), by its provider's events. Captured money is never cancelled: it goes back as a refund record. A gift card's tender given back is `refunded`. |
| `REFUND_RECORD_MACHINE` | A refund record (`type` `refund`): `pending` to `refunded` or `failed`; a completed one the provider turns back is `failed` or `pending` again. |
| `WARRANTY_CLAIM_MACHINE` | Staff move a claim from any state to any other; apps only read it. |
| `OBJECT_RECORD_MACHINE` | A record's publication, not a workflow: `active`, or `draft` and `published` in a storefront-visible type, which you set at any time. Changing a type's visibility moves all its records. Keep a workflow in a field of your own, moved with `moveRecordStatus`. |
| `REVIEW_MACHINE` | A product review's moderation. |

**Shipments.** A courier may move an open shipment to any state, in any order.

- `returned`, and `cancelled` for a parcel already picked up, make it `returning` until staff have the parcel (`returned`) or it reaches the buyer after all.
- A settled shipment (`SETTLED_SHIPMENT_STATUSES`: `delivered`, `partial_delivered`, `returned`, `cancelled`, `failed`) moves only by a correction (`SHIPMENT_CORRECTIONS`): a delivered parcel comes back, or a cancelled or given-up one goes on after all.
- Any other report over a settled shipment is never dropped. A late or vague one (an open state, `unknown`, `delivered` over a partial delivery) is recorded on the order's timeline and changes nothing. One naming another settled state holds the shipment for staff (`reconcile_required`), and a held shipment takes no report until they resolve it.
- Units are back in stock only once the shipment is `returned` or `cancelled`.

### What the stable tier covers

[The reference](operations.md) has each operation's fields. These are the rules it cannot show.

**Custom fields and the timeline.** `custom_fields.*` show an app only the merchant's `custom` namespace; your own fields go through `ctx.customFields`. The order timeline is written only with `ctx.timeline.add`.

**Placing an order.** `orders.create` places a confirmed order with channel `app`.

- With a `customerId` it is filed under that customer's account, and the app needs no contact scope.
- A line's `properties` answer line inputs as `{ key, value, revision? }`. A choice that needs agreement (a decline) is taken only with `revision`, the input's current `textRevision` in the store's default language, which says your buyer agreed to those words (the harness's `lineInputs()` shows it, and `cart.validate` reads it as `line.inputRevisions[key].current`). Without it, or at an older one, `orders.create` and `orders.quote` refuse the line (`confirmation_required`).
- An input that requires a decision is not required on an app's order.

**Selling in a chat.** Ask the store for the delivery price with `shippingMinor: "store"`:

1. `orders.quote` with the items and the address, and no `shippingMethodId`: `deliveryOptions` lists what a buyer's checkout would offer there, each with its price (`[]`: the store does not deliver there). `shippingMinor` is null and the totals hold no delivery yet.
2. `orders.quote` again with the `shippingMethodId` the buyer chose, still `"store"`: the total to show them.
3. `orders.create` with the same body, the `contact` they gave you, the thread as `conversationId`, an Idempotency-Key, and that total as `expectedTotalMinor`: a price that moved since is refused (409 `manual_order_total_changed`), never charged.
4. The pay link, in your reply: `conversations.create_message` with `payLink: orderId` and `{payLink}` in the words ([A pay link](apps.md#a-pay-link)). Later, a reminder with `ctx.messaging.chat` ([In a chat](apps.md#in-a-chat)).

The `conversationId` is what lets the link go into the chat. A chat proves no phone and no email: anybody can type a number there. So a thread's `customerId` says who writes, not whose orders these are: never tell a chat about an order it did not place, and never save a typed number on the customer to find one. An option the address does not have is refused with `details.deliveryOptions`, those it has. The [`chat` example](../examples/chat) takes an order from the first word to the link.

**Stock.** `onHand` counts the units in the building, those promised to an order included, so never offer it as a free quantity elsewhere. `sellable` of `variants.get` is what a buyer could order now, and `variant.sellable_changed` tells when it moves; `variant.inventory_changed` is silent when an order promises units or lets them go.

**Point of sale.** Declare your own sales channel in the manifest (`salesChannels: [{ id: "counter", name: "Shop counter" }]`, channel id `<app id>:counter`). It sells from every active location until the merchant unlinks one (`inventory_locations.list` with `salesChannelId` lists them), and only products the merchant published to it (else 422 `sales_channel_product_unpublished`).

- `orders.create` with that `salesChannelId`, `shippingMinor: 0` and `pointOfSale: { locationId, staffMemberId?, tenders: [{ via, amountMinor, reference? }] }` rings up the sale: paid by its tenders, handed over at that counter and delivered, its stock taken there. It needs `write_payments` beside `write_orders`.
- The tenders cover the total, and only cash gives change. `via` is `cash`, `card_terminal`, `mobile_wallet` or `other`. The answer's `pointOfSale` is the receipt.
- Before taking money, `orders.quote` prices the same body (tenders optional), refuses what the sale would refuse, and writes nothing. Send its total as `expectedTotalMinor`.
- Send the till's own sale id as the Idempotency-Key. A walk-in buyer still needs a contact with a phone, or a `customerId` (a store "Walk-in" customer).
- Refusals write nothing: `pos_tender_short`, `pos_change_without_cash`, `pos_staff_unknown`, `pos_location_unavailable`, `pos_location_not_on_channel`, `inventory_location_shortfall` (that location lacks the units, whatever the store holds elsewhere) and 403 `pos_sales_channel_not_owned`.

The [`pos` example](../examples/pos) is a complete till with its tests.

**Staff.** `staff.list` and `staff.get` (`read_staff`) answer names, roles, the owner and who is active, never an email, phone, session or permission. Removed staff stay listed as inactive, so past sales keep a name.

**Affiliates.** `orders.list?discountCode=REF-NADIA` lists the orders that redeemed a code, whatever its case. Read `discountApplications` on each to confirm the code before paying commission.

**What an order earned.** `order_margins.list` (`read_orders` and `read_product_costs`, both) follows the rules of the store's own Profit by product report: build accounts on it instead of adding up orders and refunds yourself.

- `revenueMinor` is all the order brought in without tax: goods, delivery and apps' charges, after discounts, returned goods and money given back. Work a profit out from it, never from its parts, because a later version may add to them: `revenueMinor - costMinor - (courierChargeMinor ?? 0) - (paymentFeesMinor ?? 0)`.
- Null is not 0: `courierChargeMinor` and `paymentFeesMinor` are null when a courier or provider has not said what it charged. Say so in your report.
- `counted: false` means the order was cancelled or never finished: take its sale out of your books. What a courier or provider charged for it may still stand.
- No event carries a cost. Sync with `updatedSince`, or read up to 50 `ids` an event named.

**Past orders.** An import gives `orders.create` the day each order was placed (`placedAt`, at most ten years ago) and names the old order in its Idempotency-Key (`old-shop-1042`), so an import can run again. Reports and the customer's totals count it on that day. Its timeline also says when it was entered and by whom. It takes no stock (one whose goods still have to leave is placed without `placedAt`), and a message to the buyer of such an order finds no contact. Its `order.created` event comes on the day of the import: read the order's `placedAt`, not the event's `occurredAt`.

**Reviews.** `reviews.create` takes the review's id from its Idempotency-Key, for good: keep each source review's own id as its key and an import can run again. A review is a verified purchase only when it names a delivered order line (`orderItemId`) of its customer: `verified: true` without one is refused (`review_not_verifiable`), a line not yet delivered too (`review_not_eligible`). Imported history names no line, shows without "Verified purchase", keeps its `createdAt` and never blocks the buyer's own review. `status: "published"` holds only if the store's content check passes; otherwise the review waits as `pending`. The [`reviews` example](../examples/reviews) imports and moderates.

**Digital goods.** `digital_assets.*` never answer a link or a key. `digital_access.grant` gives a paid line's buyer an item the line's product delivers: an owed line is delivered as the store would, revoked access comes back, and a repeat grants nothing twice. `digital_access.revoke` stops downloads and key reveals at once and has no undo: assigned keys are never reissued. `write_orders` reaches neither. Refusals are named, such as `digital_access_order_unpaid` and `digital_keys_exhausted`.

**Reports.** `analytics.get_summary` covers at most 366 store-calendar days. It carries no sessions or visitors: the store does not record them.

**Shipping setup** (Sensitive `write_shipping`). A country, admin area, postal prefix or place belongs to one zone, and a destination takes its most specific zone; none matching means no delivery.

- A zone's `rates` is its whole list in checkout order: an entry with `id` keeps that rate (fields left out keep their value; `{ id }` alone leaves it as it is) and a rate left out is removed. A rate is flat (`feeMinor`), free over a subtotal (`freeOverMinor`), or a courier app's (`rateSource: "<app id>:<provider id>"`, with `fallbackFeeMinor` for when it does not answer).
- Local pickup is the zone `pickup`: send only its `rates`, each with a `pickupAddress`, under its own revision (0 until first saved).
- `shipping_profiles.*` group products that ship differently, with rates in weight and order-value bands. `product_shipping_profiles.set` moves up to 25 products a call, each item answering alone (`write_products` may move them too).
- Stale writes are 409 `shipping_zone_revision_conflict` or `shipping_profile_revision_conflict`.

**Tax and markets** (Sensitive `write_taxes`, `write_markets`).

- A tax region that is a country is the registration; an admin area, postal prefix or place is a region of one, and the most specific applies. A country chooses its tax provider, your app's own included. While tax is on, a write that leaves a taxable default or shipping class without an active rate is refused with 409.
- In `tax_classifications.set` (up to 25 products or SKUs a call) `variantId` names a SKU and `null` the product itself.
- A market that took orders is never deleted. The backup market's language is the store's default language, which no app scope changes.
- A stale write is 409 `tax_<record>_revision_conflict` or `market_revision_conflict`.

**Products.** `products.create` makes a product with stock 0; quantities move through `variants.bulk_set_stock` or `inventory.*` under `write_inventory`. A count of shelves sends `expectedOnHand`, the on-hand it was made against, so a sale during the count is not written over; `expectedStockVersion` is moved by every new order.

**Gift cards.** The code never reaches the app: the store delivers it to the owning customer. What one app issues and tops up a day stays within the merchant's limit (403 `app_gift_card_limit`). An answer's `transactions` are the newest 200 ledger entries.

**The inbox** (Sensitive `read_conversations`, `write_conversations`). Your app's public reply leaves the thread with the staff, so a greeting never hides a waiting buyer; when your app did answer, set `status: "pending"` with `conversations.update`. In a chat thread a reply is refused (422 `conversation_channel_unavailable`) while its messaging app is not ready. Handle `conversation.message_received` to react to buyers.

- `conversations.update` assigns a thread (`assigneeUserId`, null for nobody), sets its `status` (`open` waits on the store, `pending` on the buyer, `closed`) and its `topic`, together or not at all, under the `revision` you read as `expectedRevision`. A buyer's message moves the revision too: on 409 `conversation_revision_conflict` read the thread again and decide again.
- The assignee is active staff who may reply to conversations (`staff.list` names staff). A topic is one of the merchant's own keys: another is refused with `details.reason: "unknown_topic"` and the keys in `details.allowed`. Ask the merchant for the key in a setting.
- To put your app beside a thread, give a card or an action the target `conversation` ([Admin UI](apps.md#admin-ui)); from the action, the calls you make run with the rights of the person who pressed it. To carry a channel, with photos both ways, implement the [messaging port](providers.md#messaging). The [`chat` example](../examples/chat) does all three.

**Payouts** (Sensitive `write_payouts`). One Idempotency-Key sends one payout, for good: after its 24 hours the payout record answers it, and another request under it is refused with `details.payoutId`.

- 503 `payout_outcome_unknown` (`details.payoutId`) means the provider's answer was lost: repeat the same request with the same key.
- A provider that is not ready is 422 `payout_provider_unavailable`, with nothing recorded.
- `payouts.reverse` takes money back from a paid payout, at most what is left of it, where the provider can.
- `payout.created`, `payout.updated` and `payout.reversal_updated` reach only your app.

**Bulk runs.** `variants.bulk_set_prices`, `variants.bulk_set_stock`, `customers.bulk_tag`, `products.bulk_set_status` and `products.bulk_publish` take up to 5,000 items and support a dry run. 250 items finish inline; a larger run answers 202 and goes on in the background (`bulk_runs.get`). A failed run keeps what it changed: send its request again with `continueRunId`. Starting the same percent or amount price change beside one that stopped part way within 7 days is 409 `bulk_run_unfinished`, with `details.runId`.

**Warranties** (`write_warranties`, destructive). An app that sells protection keeps no coverage store of its own.

- `warranties.issue` makes an order line hold `quantity` of your records, one per unit, each under your plan. Plans are revisioned by `policy.key`: new terms are the next revision, and records keep theirs. Buyers see them with a `code` like `8K4-XP2-MN9`, and claim them like any warranty; staff move the claims.
- `warranties.void` makes at least `quantity` of them void, newest first.
- Both set targets, and voided units count toward issue. So send the units from the order as it is now, and a repeat, a late event, or a refund and a return of the same unit change nothing twice.
- A gift card line and a cancelled order are refused; at most 100 units a line.
- `warranties.list` without `orderId` lists only your own records. A record's update is its issue or its void.

### Testing against the contract

`createContractApi({ handlers })` answers `ctx.api.call` in tests from the operations sealed with your SDK release. It refuses what production refuses: an unknown operation, an ungranted scope, a missing or unsupported `idempotencyKey`, an undeclared body field, and a value or response that breaks the operation's schema. A repeat with the same key replays the first answer. It checks types, enums, lengths, patterns and required fields, but not `format`: a malformed date-time passes here and fails in production, so test those against a real store.

Build a handler's answer with `sample("order", { id: "ord_1", lines: [{ quantity: 2 }] })`: every field you leave out comes from the same contract, so a field a release adds never breaks your test.

## 4. Deferred payment

An order can be placed unpaid and paid later (net terms). It commits `pending` and `unpaid`, its stock reserved, with a due date: placement plus `days` (1 to 365).

- The built-in method is `net_terms`. The merchant decides who may use it: customer tags, segments, or an app's `allow` in `checkout.payment_methods` while the method is `gated`. Guests are never offered it. A method of your own is a [deferred payment provider](providers.md#build-a-payment-provider).
- `orders.create` with `paymentMethod: "net_terms"` places an invoice order.
- `payments.create` (`write_payments`) records money received. It emits `payment.updated`, and `order.paid` once paid in full. While the buyer has a payment page open that could still be paid, it is refused with 409 `payment_in_progress`; [the reference](operations.md#paymentscreate) says what `allowOpenAttempt: true` then does. An order an app marks paid keeps its gift cards and downloads on a staff review hold.
- An order is overdue once its due date passes with money still due: `orders.list` with `overdue=true`.
- A provider payment is accepted on an unpaid `net_terms` order and switches it to that provider.

### Charging without the buyer

For a renewal, or a deposit now and the rest later. Core runs no subscription logic: a renewal is your `orders.create` plus `payments.charge`. The provider needs the [`vault` or `manualCapture` capability](providers.md#saved-methods-and-authorizations); the built-in Stripe gateway has `vault`.

- **What the buyer agrees to.** Paying for a line with your purchase option keeps a signed-in buyer's method. Checkout says so beside the pay button and adds your option's `description`, and the order line keeps those words (`confirmation.text`). Law and card rules expect them to say how often you charge, how you find the amount and how to end it: "Every month, 1,200 BDT, until you cancel in your account." Charge for nothing else.
- **A decline** is 422 `payment_declined`; `details.declineCode` says why. `authentication_required`: the bank wants the buyer, so charging again without them will not help. Send them the order's pay link: `ctx.messaging.send` with `payLink: orderId` and `{payLink}` in the words. `payment_method_removed`: the provider let the card go; ask for a new one. Any other code: try later, under a new Idempotency-Key.

- `payments.charge` charges a saved method: an amount, or `"balance"` for all that is due. `capture: "manual"` only authorizes. `payments.capture` takes what the order still owes of an authorization, and releases it (`voided`) when that is nothing; `payments.void` releases it. `payment_methods.list` and `.delete` manage the methods.
- All need the Sensitive `write_payment_methods`. They reach only the methods kept for your own purchase options, and capture or void only what your own `payments.charge` holds: any other payment is 404.
- An `authorized` payment holds money without counting as paid. A held order cannot be cancelled or switched until it is captured or voided. A hold the order cannot use (it is cancelled, paid, or holds another payment) is released at once; one that cannot be is put before staff with its amount and `heldUntil`.
- An unanswered call stays uncertain (`payment_outcome_unknown`): a repeat under the same key asks again instead of charging twice. When nothing was taken and the order owes it no more (paid by link, cancelled, another amount), the repeat answers `declined` with `charge_not_sent`.

## 5. Line facts and refunds

- `fulfillment.created`, `fulfillment.voided`, `refund.created` and `refund.updated` carry `lines: [{ orderItemId, variantId, quantity }]` (at most 500, sorted by order line), so you can split stock or payouts per seller. Read prices from the representation.
- `refunds.create` (Sensitive `write_refunds`) takes `amountMinor` and optional `lines: [{ orderItemId, quantity }]`; each quantity is at most what earlier refunds that did not fail left. Money goes back through the payments it came from or as store credit, never to a destination the app names.
- `charges: [{ appId, key }]` gives back charges of the order, all that is left of each (`totalMinor - refundedMinor`): `amountMinor` holds that beside the lines', and with charges alone is exactly that. A charge is partly refunded only when a part of a refund failed; naming it again gives back the rest.
- A refund's status is `pending`, then `refunded`, `failed` or `partial`. `order.refunded` fires per completed refund payment, also for one made in the provider's own dashboard, which has no refund record.

## 6. What a buyer chooses on a line

| | Purchase option | Line input |
| --- | --- | --- |
| For | A way to buy the line that bills later: a subscription, a rental | Something the buyer fills in or picks: a message, a player ID, a protection plan paid once |
| Declared in | `checkout.purchaseOptions` (up to 10) | `checkout.lineInputs` (up to 10) |
| You must answer it in `cart.line_prices` | Yes, or checkout is refused | Only if it costs something |

### Changing your answer after the order

`orders.update_line_inputs` (scope `write_orders`) changes your own line inputs on one line of a placed order, paid or not: a booking's date, an engraving. Nothing else moves, so it is refused when the new answer would cost otherwise (`line_input_changes_price`) and once anything was sent, the order is closed or its invoice issued (`order_line_locked`, `details.reason`).

```ts fragment
await ctx.api.call("orders.update_line_inputs", {
  path: { id: orderId, lineId },
  body: { expectedRevision: order.revision, inputs: { from: "2027-01-20", to: "2027-01-23" } },
  idempotencyKey: `move:${lineId}:2027-01-20`,
});
```

- `inputs` takes your manifest's own keys. `null` clears an optional answer, which you may give again later; those you leave out stay. Only answers the line was sold with can change, never a buyer's files nor a choice the buyer must agree to.
- The answer passes the input's own checks. Your `cart.validate` does not run: check your own records first.
- The order's history names your app with both answers, `order.updated` fires, and the receipt, the account and later messages show the new one.
- **Your record and the order are two writes.** Hold the new thing in your record, then change the order, then let the old thing go. Stopped anywhere, both are held and running it again finishes; when the order refuses, give the new one back. [`rentals`](../examples/rentals/src/index.ts) does exactly this in a job, whose tries are the running again (`move_booking`).

### Changing what is in an order

`orders.quote_items` and `orders.update_items` (scope `write_orders`) change the items of any open order with something left to send, paid or not: a size, a quantity, an item more or less, your store's own discount, the delivery charge. They are what staff use on the order page, with the same rules, so quote first and send the same body with the quote:

```ts fragment
const change = {
  expectedRevision: order.revision,
  lines: [{ orderItemId: line.id, quantity: 0 }],
  add: [{ productId, variantId: sizeL, quantity: 1 }],
};
const quote = await ctx.api.call("orders.quote_items", { path: { id: order.id }, body: change });
await ctx.api.call("orders.update_items", {
  path: { id: order.id },
  body: { ...change, quoteFingerprint: quote.data.quoteFingerprint, expectedTotalMinor: quote.data.money.total.afterMinor },
  idempotencyKey: `swap:${line.id}:${sizeL}`,
});
```

- `lines` names only what changes; `add` takes items as `orders.create` does. With no change at all the quote says what may change: each line's `minQuantity` and why.
- **Money.** Units that stay keep their price, answers, tax rates and share of every discount. More of a line costs what the line costs, on a line of its own when the old one is discounted. A new item costs today's price and no old code reaches it. A code is never judged again.
- **It moves no money.** More to pay is a balance the buyer sees on the pay link and the account, or pays at the door. Paid beyond the new total is `giveBackMinor`: refund it with `refunds.create` and `goodwill: true`. No kept card is charged.
- **Refusals.** 409 `order_items_locked` (`details.reason`: an issued invoice, a payment running, all of it sent). 400 with `details.reason` `line_units_fixed` for a unit already sent, refunded or given out as a key, `kit_amended_in_part` for part of a kit. 409 `order_edit_changed` when a price or a tax rate moved since the quote.
- **`warnings`** are for whoever decides: a courier told another amount, a gift that stays though what earned it goes, an app's charge that keeps its amount.
- **Another app's change reaches you** as `order.updated`. Compare `lines[]` by `id`: a missing line is gone, a changed `quantity` is its units now, a new one has a later `addedAt`. Your answers and your charge stay as they were sold; change your record (a booking, a policy) yourself.
- The order's history names your app and what it changed.

### Purchase options

Each is `{ key, title, description? }`.

- A cart line names its options in `purchaseOptions` as `<app id>.<key>`: at most one of each app and five in all. An option no active app declares is refused (`purchase_option_unavailable`).
- The options are part of the line's identity: the same SKU one-time and under an option are two lines. The order line freezes each.
- Answer every line carrying your option with a price (it wins over every list) or an add-on. Without your answer checkout is refused (`checkout_app_unavailable`). If another app whose option the line carries prices it too, checkout refuses (`purchase_options_conflict`), so an option that adds to the price answers with an add-on.
- A method kept for a renewal belongs to the one app owning every option of its order.
- The product page's buy form lists every active app's options. A Buyer UI button (`ui.cart.addLine`) and an island's `context.addLine` may add a line under one of your own options, never another app's.
- The app needs a checkout function, a storefront extension or a payment provider; a manifest with none is refused.

### Line inputs

Each is `{ key, label, help?, type, maxLength?, digits?, options?, products?, variants?, bulk?, decision?, surfaces? }`. The buy form draws them after the product's own inputs, the cart edits them, and the order line freezes them under `<app id>.<key>`.

| Key | Meaning |
| --- | --- |
| `type` | `text` (up to 200 characters), `textarea` (up to 1,000), `select` (`options: [{ value, label, confirm? }]`, up to 20), `checkbox` (sends `"true"`) or `file` ([Buyer uploads](#buyer-uploads)) |
| `label`, `help` | A field label holds 60 characters. A checkbox's label (what the buyer agrees to) and any help hold 1,000. |
| `digits: true` | A `text` that takes numbers only (a player ID), refused under the field before the line is added. Bangla digits and spaces are taken; you read 0-9. |
| `products: { customField }` | Only on products whose flag is true: one of your own `customFields`, a `product` `boolean` with `storefrontVisible: true` |
| `variants: { customField }` | Only on SKUs whose flag is true, a `variant` `boolean` with `storefrontVisible: true`; the buy form draws it while such a SKU is chosen. With both, a SKU's own value decides and an unset SKU follows its product. |
| `surfaces` | Where the store draws its own control: `"product"` (the buy form) and `"cart"` (the cart line and the `bulk` actions). Absent: both. `[]`: you draw it ([below](#drawing-it-yourself)), and checkout, with or without JavaScript, still treats it like any other input. A `file` keeps `"product"`; `bulk` needs `"cart"`. |
| `bulk` | `{ apply?: { label, value? }, clear?: { label } }`: "Add protection to all eligible items" and "Remove all", each one cart change, shown only when it would change a line. `value` is a select choice that needs no agreement. |
| `decision` | An answer is needed before the order is placed ([below](#agreements-and-decisions)) |

- **It is never required to add a line**: a card's quick add adds a line without the product page. To need an answer declare `decision`; for anything else, a `file` input included (it takes no `decision`), answer an error in `cart.validate`.
- **Where it does not apply**, checkout, staff orders and `orders.create` refuse it (`properties_invalid`), so your function only sees it where it does.
- **Price it** with an add-on. A function that fails is left out, which sells the input without your add-on: declare `onError: "block"` when it must never sell unpaid, and read your add-on from the order line (`lines[].addOns`) before you deliver what it paid for.
- **In the cart**, the cart page and the drawer draw your inputs on each line they apply to (a select starts on "Not chosen"), and the cart is priced again after an edit. Without JavaScript the quick checkout draws them as form fields. A `file` input links to the product page.
- **What the order prints.** On a line where your app also charges an add-on, a `select` or `checkbox` you draw yourself (`surfaces: []`) shows only as that add-on's row, so name the choice in its title or `details`. With no add-on of yours the answer shows; text and file answers always show.

#### The merchant's words

`labelSetting`, `helpSetting` or an option's `labelSetting` names one of your own `text` or `textarea` settings whose value replaces the manifest's words once the merchant fills it, in the page's language when the setting is `translatable`. The setting has no `default`, because your manifest's words and their translations are it, and its `maxLength` is at most the room where the words go.

Such an input carries `textRevision`, the revision of its words as shown, and an answer records the one it was given to. Your functions read both in `line.inputRevisions[key]`, `{ answered, current }` (`answered` is null when the answer named none), and the order line freezes both. When they differ the merchant changed the words since: refuse the line in `cart.validate` if that matters to you. `harness.lineInputs(language)` draws your inputs as a buyer sees them.

Translate your own words in `translations.<tag>.checkout.lineInputs` ([Apps](apps.md#translations)), a confirmation (`confirm.<option value>: { text?, title?, agree? }`) and the bulk labels (`bulk: { apply?, clear? }`) included. The order line freezes what the buyer saw.

#### Agreements and decisions

**A choice that needs agreement** has `confirm: { text, title?, agree? }` on its select option (a "decline" that accepts a risk). The buy form leaves it out. The cart asks first in the store's dialog (the agreement, an "I agree" tick box, Go back and Confirm); the no-script checkout asks with a required tick box.

- Checkout takes the answer only with the current `textRevision`, else `confirmation_required`: changing the agreement asks every open cart again.
- The order line freezes the text and revision the buyer agreed to: `orders.get` and your order webhooks show it as `properties[].confirmation: { text, revision }`.
- `confirm.textSetting`, `titleSetting` and `agreeSetting` name settings for the merchant's own words (`maxLength` at most 1,000 for the text and 120 for the others), as above.

**A decision before checkout**, `decision: { requiredSetting?, proceedWith? }`, needs an answer on every line the input applies to. An undecided line joins the cart freely, but a buyer's order is refused (`decision_required`, on the line and the input), through the storefront API, the no-script checkout and an agent too.

- `requiredSetting` names one of your `boolean` settings that turns it on. Absent: always on.
- `proceedWith` names a choice that needs agreement (your "No protection"). Place order with undecided lines then opens the store's dialog once, for all of them: Continue sets that choice on each in one cart change; Go back and Escape record nothing. Without `proceedWith` the buyer chooses on each line. Without JavaScript the page marks each undecided line and shows the agreement once, with a tick box that answers them all.
- On a phone, a line that needs the buyer shows above the folded order summary.
- Staff orders and `orders.create` are not refused for an undecided line, because nobody there can give the buyer's agreement.
- Before its own "Proceed to checkout" an island reads `context.cart.lines()[].undecided` and calls `context.cart.decide()`: the same dialog, for your inputs only. It answers `{ ok: true, changed }`, or `cancelled`, `undecided` (an input has no `proceedWith`) or `failed`.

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

#### Drawing it yourself

Declare a `cart.line.after` extension. The store runs it once for the whole cart, on the cart page and in the drawer, and draws each block you answer under its own line: `{ ui: null, lines: [{ lineKey, ui }] }`, or for one line at a time `extensions: { "cart.line.after": perLine((line, input, settings) => …) }`. Return null (no entry) for a line that takes nothing. Buttons set and clear your input with `ui.cart.setLineInput(key, value, [line.lineKey])` and `ui.cart.clearLineInput(key)`.

**Offers** say what a choice would cost before the buyer takes it ("Add for ৳350"). `line.inputs[].offers: [{ value, addOnMinor }]` holds your own `cart.line_prices` answer for each choice that needs no agreement, per unit (per bundle unit), as checkout would charge it.

- For them the store runs your `cart.line_prices` once more, on the real cart, with `input.offers: [{ offerId, lineId, key, value }]` (at most 250; a bundle's offer names its anchor line). Answer `offers: [{ offerId, addOn }]` beside the usual answer. `priceLines((line, cart) => …)` from the SDK writes both from one function.
- That run never blocks the cart, changes a price or counts toward your circuit. It takes at most 300 ms, and a third of the time the request has left. If it fails, `offers` is empty and the store does not ask again for a minute.

**Limits:** an order's 99 lines, 10 inputs, 5 add-ons and 20 offers a line (facts that do not fit leave out your blocks alone, and your app's log says so); 128 KiB per answer; 256 KiB of blocks in a cart check, the lines' last.

If your block for a line that needs a decision does not arrive, the store draws its own control for that input there, so no buyer is stuck. An input the store does not draw in the cart may require a decision only with `proceedWith`. The cart's other slots read every line in `input.lines` (without offers) for a summary ("Protection recommended", "Remove all"); fold a list in `ui.disclosure(summary, children)`.

**From an island**, `context.addLine({ variantId, inputs: { gift_message: "…" } })` sets your own inputs by key, `context.cart.lines()` reads the lines with your inputs, answers and add-ons, and `context.cart.setLineInput({ key, value, lineKeys? })` sets one (`null` or `""` clears; without `lineKeys`, on every line it applies to). The edit is checked at once: the lines take the store's price, and an answer the store refuses is undone and returned as `{ ok: false, reason: "refused", code }`.

### Buyer uploads

A `file` line input or checkout attribute lets the buyer upload files: a photo to print, a logo to engrave, a prescription.

```ts fragment
checkout: {
  lineInputs: [{ key: "photo", label: "Your photo", type: "file", accept: ["image/jpeg", "image/png"], maxBytes: 2 * 1024 * 1024, maxFiles: 2 }],
}
```

- `accept` is any of `image/jpeg`, `image/png`, `image/webp`, `application/pdf` (default all); `maxBytes` at most 20 MB; `maxFiles` at most 10 (default 1). The store's capacity bounds both again (small: 5 MB, 3 files) and the lower value wins; the buyer sees the bounds that apply.
- The store types each file from its bytes, never its name, and keeps it private. The input's answer is the upload ids joined by commas; the order line shows "2 files". A function never receives the bytes.
- Each upload is bound to your input, its product and one order: an id copied from another buyer, product or earlier order refuses checkout (`upload_unavailable`).
- After the order, `order_uploads.list` (`read_orders`) answers your inputs' files on it. `url` streams the file for 5 minutes: fetch it when you need it, never store or log it.
- Files no order takes are deleted after 72 hours; ordered ones a year after the order, and when the store erases the customer. Keep your own copy only if your service needs one, under your own privacy terms.
- Without JavaScript a file input cannot upload. A form on [a page of yours](apps.md#files-from-a-page) can, after the purchase or from a signed-in customer.

#### Example: an engraving priced per letter

A complete app: it declares a line input, prices it with a store-currency add-on, and reads the buyer's answer back from the order. It never delivers an engraving the buyer did not pay for:

- `onError: "block"`: if its pricing fails, checkout stops. With `"skip"` the order line would freeze the engraving without its fee.
- It answers every engraved line. When a line can't take the add-on, checkout tells the buyer to remove the engraving.
- It answers a free engraving as a 0 add-on and records one only when the order line carries its add-on, so raising the price later never drops an engraving that was free when bought.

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

## 7. App writes for building a store

An app can stock and dress a store. It never publishes the shared theme.

- **Batch create.** `products.batch_create`, `categories.batch_create` and `brands.batch_create` take `{ items }`, each the single create's body plus your `key`, and answer `created`, `replayed` or `failed` per item. An item's id derives from its key, so a retry never creates twice, whatever the request's `idempotencyKey`. A call takes 6 products, 12 categories or 19 brands at small capacity, 20, 50 and 50 at standard.
- **Ownership.** Items an app creates are recorded as its own. `app_content.delete` permanently deletes only what the app created, from the trash.
- **Handles.** A collection's `slug` is its handle; omitted, it derives from the name. Templates, page presets and section settings may name content by handle: `@category:<handle>` and `@collection:<handle>` in id lists, `{ "kind": "collection", "handle": "…" }` as a product source, `/collections/@<handle>` as a link. Handles resolve when a template is applied or listed; a homepage section naming a missing one is left out and reported (`unresolved`).
- **Theme** (Sensitive `write_themes`). `theme.apply_template` (your own template only; the replaced draft is kept as a restore point), `theme.set_section_settings` (a merge into one section), `theme.create_page` and `theme.create_section` ([a landing page](apps.md#build-a-landing-page)) change the shared draft under `expectedRevision` (the draft's revision) and `basePublishedRevision`. Staff publish.
- **Menus** (Sensitive `write_navigation`). `menus.create` and `menus.update` write a menu and all its links (a flat list in tree order with `parentKey`, three levels, 150 links), and publish it with `publish: true`. A refused publish answers `published: false` with `publishError` and keeps the links. Where a menu shows stays the merchant's choice.
- **Translations** (`read_translations`, Sensitive `write_translations`). `translations.list` walks one kind of resource; a product's options, option values and SKUs are kinds of their own. `translations.set` replaces one resource's whole translation under `expectedRevision` (null: none yet); send the read's `sourceDigest` to refuse a save whose source changed.
- **SEO** (`write_seo`). `seo_settings.*`, `seo_fields.*` under the resource's own `revision`, and `url_redirects.*`: always one hop, because a target that redirects is followed. `batch_create` imports up to 500 per call, all or none; a repeat leaves them `unchanged`.
- **Customer message wording** (Sensitive `write_notification_templates`; `read_settings` reads). `notification_templates.*`: each message's email and SMS per store language, with the `{{variables}}` it may use. Test sends stay the dashboard's.
- **Customer roles** gate prices or portals, and **jobs** run long imports: see [Apps](apps.md#customer-roles).
- **Parts that do not show.** A theme keeps the parts of an app that is off, and parts your update no longer has, with the merchant's words. Buyers see the store's own design there, or nothing where a section stood; the Theme page and the publish window list them. Deactivating or uninstalling an app lists the live parts that would fall back.

## 8. The contract seal

[What we promise](promise.md) lists what is sealed, what may change and how a break is made. For your code it means:

- Branch on error `code`, never on `message`. The codes are sealed; which one an operation answers in a given case is not.
- You receive only what is declared: a `ctx.api.call` answer and a webhook body carry the fields of their schema and nothing else. Tolerate fields you do not know, in webhook bodies, representations and function inputs.
- Pin your manifest's `apiVersion` and test with `createContractApi`.
