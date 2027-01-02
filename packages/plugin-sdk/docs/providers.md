# Providers

An app can fill a **port**: the typed interface the store's own adapters implement too. Declare each provider under its port in `manifest.providers` (`sms`, `payment`, `courier`, …) with an `id`, and implement it in `definePlugin({ providers: { <id>: define<Port>Provider({ … }) } })`, keyed by that id whatever its port. In the store it is named `<plugin id>:<provider id>`. Each operation gets its port's input and `ctx` and answers its port's output; the store checks both. `harness.provider(id, operation, input)` runs one as the store does. A complete SMS gateway:

<!-- example:sms-gateway -->
```ts
// A provider: the store sends its order messages and sign-in codes through this SMS gateway.
import { defineManifest, defineSmsProvider, definePlugin, PLUGIN_API_VERSION, ProviderError } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.sms",
  name: "Acme SMS",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Sends the store's text messages through Acme SMS.",
  author: { name: "Acme" },
  // An SMS gateway receives buyers' phone numbers: it must ask for them.
  scopes: ["read_customer_phones"],
  allowedHosts: ["api.acme-sms.example"],
  settings: [{ key: "api_key", label: "API key", type: "secret", required: true }],
  providers: {
    // Declared by port; `id` names the implementation below.
    sms: [{ id: "gateway", name: "Acme SMS", dedupesOnIdempotencyKey: true }],
  },
});

export default definePlugin({
  manifest,
  // Keyed by the provider's id from the manifest, whatever its port.
  providers: {
    gateway: defineSmsProvider({
      async send({ to, text, idempotencyKey }, ctx) {
        const apiKey = ctx.settings.api_key;
        if (!apiKey) throw new ProviderError("misconfigured", "Enter the Acme SMS API key.");
        let response;
        try {
          response = await ctx.http.fetch("https://api.acme-sms.example/v1/messages", {
            method: "POST",
            // The gateway applies a repeat of one key once: what `dedupesOnIdempotencyKey` promises.
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
            body: JSON.stringify({ to, text }),
          });
        } catch {
          // The message may have gone: the platform resends it under the same key.
          throw new ProviderError("retryable", "Acme SMS could not be reached.", { uncertain: true });
        }
        const body = JSON.parse(await response.text()) as { id?: string; error?: string };
        // Answer only when the gateway took the message.
        if (response.ok && body.id) return { providerRef: body.id };
        const reason = body.error ?? `Acme SMS answered HTTP ${response.status}.`;
        // The key or an unpaid account: the store's messages wait until the merchant acts.
        if (response.status === 401 || response.status === 402) throw new ProviderError("misconfigured", reason);
        // Nothing went, and the same message can pass later.
        if (response.status === 429 || response.status >= 500) throw new ProviderError("retryable", reason);
        // This one message: an invalid number.
        throw new ProviderError("declined", reason);
      },
    }),
  },
});
```
<!-- /example:sms-gateway -->

The [`chat` example](../examples/chat) implements the messaging port, inbound messages included.

## Ports

| Port | Tier | Required operations | Optional operations |
| --- | --- | --- | --- |
| `payment` | stable | `createSession`, `verifyWebhook` | `verifyReturn`, `queryPayment`, `refund`, `refundStatus`, `listRefunds`, `cancelSession`, `chargeSavedMethod`, `findCharge`, `deleteSavedMethod`, `capture`, `void` |
| `courier` | stable | `createShipment`, `trackShipment` | `rates`, `findShipment`, `cancelShipment`, `verifyWebhook` |
| `sms` | stable | `send` | |
| `courier_history` | stable | `check` | |
| `email`, `push` | beta | `send` | |
| `messaging` | beta | `send` | `verifyWebhook` |
| `tax` | beta | `calculate` | `commit`, `void`, `refund` |
| `payout` | beta | `createPayout`, `payoutStatus` | `verifyWebhook`, `reversePayout`, `reversalStatus` |
| `translation` | beta | `translate` | |
| `ai` | beta | `generate` | |
| `search` | beta | `search` | |
| `address` | beta | `suggest`, `resolve` | |
| `fx` | beta | `rates` | |
| `identity` | beta | `authorize`, `exchange` | |

Every port also takes the optional `testConnection`. List the optional operations you implement in the provider's `operations`: the store calls the required ones and those, and no others. `PROVIDER_OPERATIONS` and `PROVIDER_PORT_TIERS` in `@scalius/plugin-sdk/manifest` hold this table.

A **stable** port has a real provider behind it and changes only additively within the contract version. A **beta** port may be implemented by any app, but its schemas may still change, and the consent screen labels it Beta. A port moves from beta to stable, never back.

The merchant picks a provider in Settings > Payments, Shipping and delivery, Notifications (SMS and email) or Integrations (fraud, search). For SMS and email they choose twice: who sends the store's own messages, and who sends its marketing.

**What a message is for.** The input of an `sms` or `email` send says it in `purpose`: `code` (a sign-in code: it has to arrive within seconds), `order`, `staff`, `service` or `marketing`. When your service has a sender name, route or stream of its own for marketing, or has to be told that a message is an offer, take it from there: never from the words.

## Rules for every provider

- **Contact data.** An input carries only the contact fields your approved scopes reveal, and a port that needs one refuses a manifest without its scope ([contact data](commerce-hooks.md#scopes-and-contact-data)).
- **Ready.** A provider runs only when the app is active and approved for the port, and its settings are complete, readable and not an obvious placeholder ("test", "your api key"; a save refuses one too).
- **Several providers in one app** each name their own settings: `{ id, name, settings: ["gateway_token", "gateway_sender"] }`. Those keys need not be `required` for the whole app, and one provider's missing or unreadable key never stops another ([`bangladesh`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/bangladesh)).
- **Test or live.** A setting named `environment` with the values `sandbox` and `live` marks the provider as test or live. Where providers of one app differ, each names its own select setting in `environmentSetting`.
- **`testConnection`** is called before buyers meet your payment, SMS, e-mail or WhatsApp service and before new keys replace the ones in use. An answer of `ok: false` refuses the change with your message. The merchant may also press Test connection once the provider's secret `settings` are saved and another one is not: name it, or say what the service offers for it (Pathao's answer lists the account's stores and their IDs). Such an answer is shown and not kept. Make one real call that sends and charges nothing, and throw a `retryable` error when your service is down, which says nothing about the keys. Without it nothing is tried, and Settings > Payments tells the merchant to place a test order.
- **Outside calls** go through `ctx.http` to approved hosts. They do not count against the app's request limit. `ctx.messaging` is refused inside a provider operation.
- **Checkout waits at most 2 seconds** for one provider decision (delivery rates, tax).

### Errors

Fail with `ProviderError(category, message, { uncertain?, code? })`:

| Category | Means | The store |
| --- | --- | --- |
| `declined` | You refused, and nothing happened. | Shows it and does not retry. |
| `retryable` | It can pass later. Add `uncertain: true` if the call may have reached the provider. | Retries or reconciles, and never repeats an uncertain call blindly. |
| `misconfigured` | Credentials or settings are wrong. | Treats the provider as not ready; messages wait. |

A throw that is not a `ProviderError`, a timeout or an invalid answer counts as `retryable` and `uncertain`.

The message is at most 300 characters and safe for a merchant: no credential, raw provider body or buyer contact data. It is an [`AppText`](apps.md#a-sentence-in-several-languages): with `{ en: "Acme refused the API key.", bn: "…" }` each staff member reads their own language. The same holds for a connection test's `message` and a courier lookup's or refund probe's `error`. In your own code `error.message` is the English text with its `{marks}` unfilled. `code` is yours: lower_snake, led by your service's name (`acme_key_refused`).

## Build a payment provider

Declare it under `providers.payment`:

| Key | Meaning |
| --- | --- |
| `id`, `name`, `operations` | As every provider. A `hosted` one must have `verifyReturn` and `queryPayment`; one with `refund` must have `refundStatus`. |
| `flow` | `hosted` (default): the buyer is sent to your page. `deferred`: nothing is charged at checkout (below). |
| `chargeCurrencies` | A list such as `["BDT"]`, or `"any"`. |
| `countries` | The shipping countries it serves (default `"any"`); checkout never offers it for a delivery elsewhere. |
| `amountLimits` | `{ currency, minMinor, maxMinor }`. |
| `amountCodecs` | Your wire form per currency, such as `{ BDT: { wireExponent: 2 } }`. |
| `paymentKind` | How the method is paid, for reports: `online` for `hosted`; `invoice` (default), `cash_on_delivery` or `paid_to_store` for `deferred`. Each order keeps it, also after the app is gone. |
| `checkoutName`, `checkoutDescription`, `icon` | What the buyer sees (below). |
| `pageOpensOnce` | `true` when your page shows an error on a second visit: a buyer who pays again then gets a new attempt with a new `attemptKey`, and the attempt before takes no more money. Otherwise they return to the page they have. |
| `returnCorrelationField` | The form field in which your page posts the merchant reference back, unsigned, on a failed or cancelled return. The store then releases that attempt without calling you. A success return always goes through `verifyReturn`. |
| `capabilities` | `vault`, `manualCapture`, `disputes` (below). |

**What the buyer sees.** Your `icon` as the method's mark, `checkoutName` (else `name`) and `checkoutDescription` ("Cards and mobile wallets") under it, in their language from `translations.<language>.providers`. The mark stands on white: an SVG or PNG of at most 16 KiB that is visible there, or packing refuses it. Without one a neutral wallet shows. When `checkoutName` does not say who takes the payment ("Pay online"), the button and the receipt name your `name` too. The [`country` example](../examples/country) does all of it.

**A deferred method** declares `dueInDays` (1 to 365). The order is placed unpaid with that due date and its stock reserved. Only signed-in buyers are offered it, and only when your own `checkout.payment_methods` answers `{ op: "allow", methodId }` for that buyer; a manifest without that function is refused, and a function that fails leaves the method hidden. Payments arrive as your verified events, or are recorded with `payments.create` ([paying later](commerce-hooks.md#4-deferred-payment)).

For each session the store builds the return URLs `/api/v1/payment/<provider id>/success|fail|cancel` and the webhook URL `/api/v1/webhooks/<provider id>`; `input.urls` holds them.

### Take the payment

1. **`createSession(input, ctx)`** returns `{ providerRef, redirectUrl }` (https only).
   - `input.attemptKey` is your idempotency key: a retry of the same attempt must return the same provider session, so store it.
   - `input.correlationId` (at most 30 characters) is the merchant reference. The provider must echo it.
   - `input.wireAmount` (`{ minor, decimal }`) is the amount in your declared wire form. The store refuses a charge your codec cannot carry exactly.
2. **`verifyReturn` and `verifyWebhook(request, ctx)`** authenticate before anything changes: check a signature, or ask the provider server to server for the reference the request names. A query string is never proof. Answer one of:
   - `{ status: "event", event }`;
   - `{ status: "ignored", reason }`: authentic, nothing to apply;
   - `{ status: "invalid", reason }`: forged, nothing changes;
   - `{ status: "retry", reason }`: the provider could not be asked now.

   `reason` (1 to 300 characters, no secret or buyer data) is logged, so the merchant sees why a push changed nothing.
3. **`queryPayment`** answers "did it go through?": `{ providerStatus, event? }`, with the same `event` a notice of that payment carries when the provider took the money. A buyer or staff may ask. The store asks before it gives up on a session nobody reported paid (its order's hold ended, a newer session replaced it, or its page was left alone for 24 hours), and once more a day later. For a provider without notices this is the only way the store learns that a buyer paid and closed the browser. So ask the provider each time, and raise `retryable` when it cannot say now: never answer "not paid" for "don't know".

If your provider takes the money only when you ask (an execute or capture call), make that call in `verifyReturn`, never in `queryPayment`. The store calls `verifyReturn` only while the page may still be paid. For a page it has closed, or an order that takes no more money, it calls `queryPayment`, which must only read.

**Events.** A webhook and a return for the same capture must give the same `eventType` and `eventId`, so it is applied once.

| `kind` | Carries | Effect |
| --- | --- | --- |
| `confirmed` | The provider-authenticated `amountMinor` and `currency`, and the attempt it came from: `correlationId`, or the `providerRef` that `createSession` answered | The money is paid, and that attempt is over. An event that names no attempt pays the order too, but staff go on seeing the attempt as open. |
| `authorized` | The same; `heldUntil` when you know when the hold ends | The money is held and counts as nothing paid until a capture. |
| `processing` | No amount | The provider is still completing it (a bank debit that settles in days). The order is held for it, for at most 14 days, until `confirmed` or `failed`. |
| `failed`, `cancelled` | `correlationId`, or an authorization's `providerRef` | Releases that attempt or that hold. |
| `refund_observed` | The transaction | See `listRefunds` below. |
| `dispute` | `dispute` | See disputes below. |

- **Review.** A confirmed or authorized payment your provider flagged (a fraud or risk screen) carries `review: { reason }` in the provider's own words. The payment counts as it otherwise would, and the store holds the order: nothing ships until staff release it.
- **What it cost.** `settlement: { currency, amountMinor, feeMinor?, exchangeRate? }` on a confirmed event says what reaches the merchant and what you kept. The fee is what `order_margins.list` shows as payment fees. When you learn it later, send the `confirmed` event of the same `providerRef` again with it, under a new `eventId`. The first fee told is kept.
- **Disputes.** Declare `capabilities: ["disputes"]` when your webhooks report chargebacks; otherwise staff record them by hand. A `dispute` event names the captured payment's `providerRef` and carries the provider's whole current view: `{ ref, status, amountMinor, currency, fundsWithdrawn, fundsReinstated, reason?, evidenceDueAt?, fee?, buyerMessage?, dashboardUrl? }`. `status` is `needs_response`, `under_review`, `won` or `lost`; an inquiry that closed without a chargeback is `won`. The store's money moves only by `fundsWithdrawn` and `fundsReinstated`.

### Refund and cancel

4. **`refund`** runs at most once per `input.idempotencyKey`. Store what you sent. If the answer is lost, raise `retryable` with `uncertain`: the store then asks `refundStatus` instead of refunding twice.
   - Answer `{ refundId, outcome: "accepted" }` only when the provider reports the refund completed. One it took but has not completed is `outcome: "processing"`, and so is an answer with no `outcome`: the money still counts as paid until `refundStatus` settles it. A refund the provider says did not happen is a `declined` error.
   - `refundId` is that refund's own id at your provider, never the payment's: later news is matched by it. If the provider gives none, or the same one for every refund of a payment, leave it out. `harness.provider` refuses an id that repeats.
5. **`refundStatus`** must answer about any refund you completed for as long as your provider can still fail it: `accepted`, `rejected` (it did not reach the buyer, even after you reported it completed), `processing`, or `unknown` (`manualReview` when a person must look).
6. **`listRefunds({ sourceRef })`** lists the refunds your provider knows for the captured transaction, each with its `status` and `succeeded: true` only when completed. At most 100: with more, put the ones not completed first. Page with a bounded number of requests, because handling the whole event shares one invocation's subrequests. The store reads it once for each verified `refund_observed` event and never acts on a refund you did not list:
   - a completed refund it has no record of (one made in your dashboard) is imported;
   - for one listed as not completed that the store recorded as refunded, it asks `refundStatus` and acts on that answer alone. `rejected` ends the refund failed: its money counts as paid again, the buyer is told, and staff see it in Money to return. `processing` puts it back in flight. `accepted` changes nothing. `unknown` makes the store try the event again.

   So report a refund that fails after completing (a closed account, a returned transfer) as a `refund_observed` event for its transaction.
7. **`cancelSession({ providerRef, orderId, idempotencyKey, requestTimeoutMs })`** (optional) closes a session the buyer never paid: its order's hold ended, a newer session replaced it, staff recorded the payment by hand with "record anyway", or the buyer left a placed order's payment page untouched for 24 hours. Answer `{ status: "cancelled" }` (it can take no money now), `{ status: "paid" }` (its confirmed event follows) or `{ status: "not_cancellable", reason }`.
   - The store knows no expiry of your own. A page that must live longer (a voucher, a bank reference) reports `processing` once the buyer has it.
   - Without `cancelSession` the store asks `queryPayment` for about 45 minutes, lets the order go, and asks once more a day later. Money the page took for a closed order is refunded automatically through your `refund`. So a page that can be paid for longer than a day needs `cancelSession` or notices.

### Saved methods and authorizations

Two capabilities come with their operations: `vault` (`chargeSavedMethod`, `deleteSavedMethod`) and `manualCapture` (`capture`, `void`). The store keeps only your reference to a saved method and its display facts: never send a card number or CVC. How an app charges through them is in [Commerce hooks](commerce-hooks.md#charging-without-the-buyer).

- **Keeping a method.** A session may carry `input.savePaymentMethod: { customerId, usage: "off_session" }`: only for a signed-in buyer whose order has a purchase-option line. Your confirmed or authorized event then names `savedPaymentMethod: { ref, brand?, last4?, expiryMonth?, expiryYear?, label? }`. Checkout tells the buyer before they pay. The store keeps `ref` readable in its database, so it must be worth nothing without the merchant's credentials: if yours charges by itself, encrypt it before you answer.
- **`chargeSavedMethod({ attemptKey, correlationId, orderId, paymentType, amountMinor, currency, wireAmount, methodRef, capture, requestTimeoutMs })`** charges it without the buyer. A retry after a lost answer sends the same `attemptKey`, up to three days later, and must get the first outcome. Use the code `authentication_required` when the bank wants the buyer themselves. Answer `{ status: "event", event }` (`confirmed`, or `authorized` when `capture` is `"manual"`), `{ status: "pending" }` (a verified webhook follows) or `{ status: "declined", reason, code? }`. No answer is `retryable` with `uncertain`.
- **`findCharge({ attemptKey, correlationId, orderId, methodRef, requestTimeoutMs })`** (optional) says what became of a charge whose answer was lost: what `chargeSavedMethod` would have answered, or `{ status: "not_found" }` only when you are sure your provider has none. Never charge here; not sure is `retryable` with `uncertain`. The store asks it before it sends a charge again and before it gives one up. Declare it when your provider can list or search payments, and always when it forgets idempotency keys sooner than three days: without it the store can only send the charge again under the same key, which it does only while the order still owes exactly that.
- **`capture({ providerRef, amountMinor, idempotencyKey, … })`** takes `amountMinor`: at most what was authorized, less when goods came back since. Answer the `confirmed` event under the authorization's `providerRef` with the `amountMinor` you took. If you can capture only the whole hold, do that: the store gives the rest back.
- **`void({ providerRef, idempotencyKey, … })`** answers `{ status: "voided" }`. A hold that expires at the provider is a verified `cancelled` event naming its `providerRef`.
- **`deleteSavedMethod({ ref, idempotencyKey })`** detaches it: `{ status: "deleted" }` or `"not_found"`.

## Build a courier

Declare it under `providers.courier`. The Bangladesh pack's Pathao and Steadfast ([`couriers.ts`](https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/plugins/bangladesh/src/couriers.ts)) are complete examples.

| Key | Meaning |
| --- | --- |
| `countries` | Where it delivers (default `"any"`). |
| `trackingUrl` | An https template with `{trackingId}`, such as `https://track.acme.example/{trackingId}`. Each shipment keeps its page. |
| `statusWords` | What your status codes say to staff, by code and language: `{ in_review: { en: "Checking the booking", bn: "বুকিং যাচাই চলছে" } }` (at most 100, 120 characters each; `In-Review` finds `in_review`). The dashboard never shows a code you left out. |
| `locations` | `{ key, required, numeric }`, when you book by your own location ids. The store keeps them on its [delivery places](commerce-hooks.md#event-payloads) under `externalIds.<key>` (your app may load them with the place import), refuses a booking whose city, zone or area lacks a `required` id before it writes anything, and passes the ids as `recipient.locationIds`. |
| `bookingOptions` | At most 10 choices per booking (a delivery speed, a parcel kind), each `{ key, label, type }`: `select` with `choices: [{ value, label }]`, `number` with optional `min` and `max`, or `boolean`. An app sends them to `shipments.create` as `options.bookingOptions`; the dashboard's form does not offer them. An undeclared key or value refuses the booking. A chosen value arrives as `input.options.<key>`; one left unset is absent, so use your default. |
| `customs` | `{ required }`, when you book parcels abroad (below). |
| `icon` | Your mark in the package (SVG or PNG). Without it, the app's icon. |

**Customs.** For a parcel that leaves the country it is sent from, `createShipment` gets `input.customs`: `origin`, `shippingMinor` and its `lines`, each with `code` (the HS code), `originCountry` (where the goods were made), `description` in English, `weightGrams`, `quantity` and `valueMinor`. The values are what the buyer pays, without tax, in the booking's `currency`: over all parcels of an order they add up to its goods, and `shippingMinor` is the whole order's delivery on each. The merchant gives the facts on the product, under Shipping abroad (or an app with `variants.update`: `{ customs: { code: "610910", originCountry: "BD", description: "Cotton T-shirt" } }`). A fact nobody gave is null. Name those you cannot book without in `required` (`code`, `originCountry`, `description`, `weightGrams`): the store then refuses the booking before it writes anything and names the SKUs.

```ts fragment
customs: { required: ["code", "originCountry"] },
// in createShipment
const invoice = input.customs?.lines.map((line) => ({ hsCode: line.code, madeIn: line.originCountry, qty: line.quantity, value: line.valueMinor }));
```

### Operations

1. **`createShipment(input, ctx)`.** The store writes its shipment first and passes its id as `input.idempotencyKey`. A retry after a lost answer reuses it, so book at most once per key.
   - `orderId` is this booking's reference for machines: send it as the courier's invoice as it is. It differs for each booking of an order. `orderNumber` is the number people use: put it on the label.
   - `codAmountMinor` is the cash to collect (0 for prepaid), in minor units of `currency`.
   - `service` is the `service` of your rate the buyer paid for at checkout: book that one. Null when you did not price the order's delivery.
   - `parcel.weightGrams`, `itemCount` and `itemDescription` describe the units still to ship. An item without a weight counts with its shipping profile's default; the weight is null when the store knows none.
   - Return `externalId`, `trackingId`, a normalized `status`, your `rawStatus` (100 characters: a sentence for staff, or a code with its `statusWords`), `chargeMinor` (what you charge the store, shown to staff), an optional `label` and flat `details` for staff.
   - `label` is `{ url }`, an https page you host (at most 2048 characters, no user name or password), or `{ pdfBase64 }`, a PDF of at most 1 MiB before base64. The store keeps the PDF privately: only staff download it, and no app reads it back. A label that does not fit is dropped: the parcel stays booked, and staff are told to get the label from your page.
   - Ask the courier for the booking and for the label in two requests, the booking first, and answer `label: null` when only the label failed. `ctx.http` reads at most 1 MiB of an answer, as text: a larger label inside the booking answer fails the whole request, and a label served as a PDF file cannot be read (answer its `url`).
   - Whatever you raise after the courier booked the parcel locks the order: nobody can send, book or cancel it until staff ask your `findShipment`, or look into the courier's account and say what they found.
2. **`findShipment({ orderId })`** (optional) finds a booking whose answer was lost, so the store does not book twice. Raise `retryable` with `uncertain` when `createShipment` may have reached the courier; then repeat here what it would have answered (`trackingId`, `chargeMinor`, `label`), or the parcel stays without it. When you have no such booking, `message` is what staff read.
3. **`trackShipment`** maps your courier's status onto one of the states below, with an ISO timestamp. Put why a delivery failed into `rawStatus` ("Customer did not answer the phone"): staff read it on the parcel and the order's timeline.
4. **`cancelShipment({ externalId, idempotencyKey, reason })`** (optional) asks you to stop a parcel. Answer `{ outcome, message? }`: `cancelled` (you will not carry it: its units go back on sale at once, so never guess), `refused` (it is still on its way and its cash is still collected) or `requested` (you decide later and say so by a push or in `trackShipment`). Without it staff are told to cancel in your account.
5. **`rates(input)`** (optional) prices a parcel at checkout: `{ destination, origin, parcel, currency, decimalPlaces, cod }` in, with the region and the parcel's lines and weights, never contact or street. Answer at most 10 `rates`: `{ service, name, amountMinor, estimatedDays }`.
   - Rates of one checkout share 2 seconds, and at most three calls are made (one per provider and parcel).
   - An option without a usable rate costs its `fallbackFeeMinor`. Where the merchant set none, that option is left out.
6. **`verifyWebhook`** authenticates a tracking push to `POST /api/v1/webhooks/couriers/<plugin id>:<provider id>`, the URL the merchant copies into the courier's settings. You get every header (with `authorization`) and the exact body. Answer:
   - `{ status: "update", externalId, tracking, eventId?, orderId? }`: a new state. With `orderId` (the reference the courier echoes) the store refuses a booking of another order, and binds a booking `findShipment` confirmed without its id.
   - `{ status: "note", externalId, eventId, details, orderId? }`: facts without a state change.
   - `{ status: "ignored", reason }` (authentic, about no shipment) or `{ status: "invalid", reason, rejectStatus? }` (401; with `rejectStatus`, a 4xx for an authentic but malformed push).
   - Any accepted answer may carry `reply: { status (2xx), headers?, body? }`, what your courier expects back (Pathao checks a 202 and a secret header). It stays JSON, uncached and without cookies.
   - Raise `misconfigured` when your secret is not set: the store answers 503 and the courier sends again later.

   A push is applied once, by `eventId` when you send one, and only when exactly one active delivery provider uses your courier. Your courier never gets an error for a state of the store's own (a cancelled order, units already sold): the push is recorded, held for staff and answered as accepted. Say what is true of the parcel, and leave the rest to the store.

**States:** `pending`, `pickup_assigned`, `picked_up`, `pickup_failed`, `in_transit`, `out_for_delivery`, `delivered`, `partial_delivered`, `delivery_failed`, `on_hold`, `returning`, `failed`, `cancelled`, `returned` and `unknown`. When a parcel turns back, say `returning` with the reason as soon as you know, and `returned` once you handed it over; staff put its units back on sale when they have it. `cancelled` calls a booking off before you picked the parcel up; after that it means that the parcel comes back.

**Answers that do not fit.** The test harness refuses them and names the field. A live store cannot undo what your courier did, so from `createShipment`, `findShipment`, `trackShipment` and a push it leaves out the fields it cannot use (a charge with decimals, words that are too long, a state not in the list) and names them in your app's log, at most once an hour. Without a usable `externalId`, or when a push names an order it cannot read, the answer counts as none.

## SMS, email and courier history

- **SMS and email.** `send({ to, text, idempotencyKey? })`; email adds `subject` and `html`, and `replyTo` where the store has a contact address: set it as the Reply-To, or a buyer's answer reaches nobody. Never send twice for one `idempotencyKey`. Answer `{ providerRef?, rawStatus? }` only when the provider took the message, else throw:
  - `declined`: this one message (its number or text); final;
  - `misconfigured`: the store's account (its key, its sender). The channel is paused, the merchant told, and buyers' messages wait;
  - `retryable`: nothing went, and it can pass later.

  With `uncertain: true` (a timeout: the message may have gone) it is sent again only if the provider declares `dedupesOnIdempotencyKey: true`, your promise that a repeat under the same key is applied once. Left out, such a failure is final.
- **Courier history.** `check({ phone, orderId? })`: the parcels courier networks booked, delivered and cancelled for the phone. The merchant reads the answer on the order page as advice. It never blocks an order: an app that must stop one handles `order.created` and calls `ctx.orders.hold`, or records its own view with `ctx.orders.assessRisk` ([risk](apps.md#order-timeline-and-risk)).

## Service ports

### Messaging

- Declare at least one channel: the built-in `channels` you carry (`whatsapp`, `messenger`, `instagram`, `telegram`, `viber`) and your own in `customChannels` (`[{ key: "line", name: "LINE" }]`, at most 5). One of your own is `<app id>:<key>` on the wire (`acme.chat:line`): only your providers use it, and its contact address is the channel's own id.
- `send({ channel, to, text | template, idempotencyKey? })` answers like SMS, `dedupesOnIdempotencyKey` included. A WhatsApp app replaces the built-in Meta sender when the merchant chooses it. Its `template` is `{ name, language, parameters, buttonParameter? }`; a sign-in code comes in `parameters` and again in `buttonParameter`, because Meta refuses an authentication template without it in the button (`sub_type: "url"`, `index: "0"`).
- With `verifyWebhook` the channel's messages reach the store's inbox. It pushes to `/api/v1/webhooks/messaging/{app id}:{provider id}` (GET for the subscription check, POST for pushes). Authenticate the push first, then answer one of:
  - `{ status: "events", events }` with buyer messages, `{ type: "message", channel, messageId, from: { address, name? }, text?, attachments? }`, and receipts, `{ type: "status", providerRef, status }`. A message is filed once per provider and `messageId`, in the thread of its channel and contact. An attachment is a reference: `kind` (`image`, `video`, `audio`, `file`, `sticker` or `location`) with the channel's media id as `ref`, an https `url`, or both. A receipt's `providerRef` is what `send` answered, and its status only moves forward. A message on a channel you do not declare is ignored.
  - `{ status: "ignored", reason, reply? }` for a subscription check: echo `hub.challenge` with `reply: { status: 200, text }`.
  - `{ status: "invalid", reason, rejectStatus? }`: 401, or your 4xx for an authentic but malformed push.
- Staff and app replies in a chat thread go out through `send` once, as text, keyed by the message id.

**A buyer's photo.** Staff see an `image` in the thread as they see one from the store's own pages; every other kind is named in words, with the channel to open it in. The store fetches the photo itself, after your webhook has answered, so its bytes never pass through your app. It keeps at most 90 photos from one chat in any 24 hours; past that the message is filed as usual and staff are told to open the photo in the channel.

- An attachment with a `url` is fetched from there. For one with only a `ref`, or a `url` that needs the merchant's token or does not last, declare the operation `locateMedia({ channel, messageId, attachment })` and answer `{ url, headers? }`: `{ url: "https://lookaside.example/…", headers: { authorization: "Bearer …" } }`. It is asked again before every try and for every image, so answer a fresh address, and `{ url: attachment.url }` for one that is fine as it came. `attachment` is what your `verifyWebhook` answered.
- The address, and every one it redirects to (5 at most), must be https, public and on your `allowedHosts`: list the channel's file hosts (`"*.fbcdn.net"`). `authorization` and `cookie` headers do not follow a redirect to another origin. A refused address is final, and your app's log names its host.
- It keeps a still JPEG, PNG or WebP of at most 5 MB, whatever type the channel says, without its place and date. Anything else is final, and staff read why.
- A 5xx, a timeout or a `retryable` or `misconfigured` error of yours is tried again for about a day and a half; throw `declined` when the photo is gone. Without `locateMedia` a 4xx is final.
- Hand on as `image` only what the channel lets a store keep: Instagram, for one, does not allow it for a story mention.

**A photo in a reply.** With `sendsPhotos: true` in the provider's declaration staff can add one photo to a chat reply, and `send` gets `photo: { url, expiresAt, mediaType: "image/jpeg", sizeBytes, width, height }` beside `text`. Without it you never get one, and staff are not offered it. The flag covers every channel the provider carries: declare a channel that takes no photos in a provider of its own.

- `url` is a signed https address of the store for the channel to fetch (WhatsApp's `image.link`, Messenger's and Instagram's `attachment.payload.url`). It opens without a key for 15 minutes: pass it on, and never store or log it. It is always a JPEG of at most 5 MB and 2560 px a side, which all three take.
- The words are the photo's caption where the channel has one. WhatsApp takes a caption of at most 1,024 characters, and Messenger and Instagram send words and photo as two messages: send what does not fit as a second message, and answer the `providerRef` of the photo's.
- One idempotency key covers the whole reply. When the second message fails after the first went, throw `retryable` with `uncertain`, or repeat only the missing one if you declare `dedupesOnIdempotencyKey`.

### Payout

Money from the store to a payee, such as a marketplace's seller. Apps start one with `payouts.create` ([Payouts](commerce-hooks.md#what-the-stable-tier-covers)).

- `createPayout({ payoutId, payee: { ref, accountRef? }, amountMinor, currency, description? })` answers `{ status: "processing" | "paid" | "failed", providerRef, failureCode?, reason? }`. The store records the payout before it calls you and sends the same `payoutId` on every retry: apply a payout once per id. When the answer is lost raise `retryable` with `uncertain`: the payout stays pending and is asked about.
- `payoutStatus({ payoutId, providerRef? })` answers the same shape, or `{ status: "unknown" }` when it never arrived.
- `reversePayout({ reversalId, payoutId, providerRef?, amountMinor, currency, reason? })` with `reversalStatus` (both optional) takes money back from a paid payout, in part or whole; apply it once per `reversalId`. They answer `processing`, `reversed` or `failed` in the shape above. Without them `payouts.reverse` is refused (`payout_reversal_unsupported`).
- `verifyWebhook` (optional) at `/api/v1/webhooks/payouts/{app id}:{provider id}` authenticates the push and answers `{ status: "updates", updates?, reversals? }`, 1 to 50 in all. Each carries `providerRef`, `status`, `failureCode?` and `reason?`, and the `payoutId?` or `reversalId?` when the push echoes it.
- Statuses only move forward.

### Tax

`calculate` gets the discounted taxable lines, the shipping charge, `pricesIncludeTax`, the destination and origin, and the `customer` (`exempt` buyers must be charged no tax). Answer `{ calculationId, lines: [{ lineId, taxes }], shipping }`, each tax `{ taxMinor, rateBps, jurisdiction, name?, rateRef? }`; `taxMinor` is what counts. The store rounds each amount to the market's price increment. `commit` follows the order, `void` a cancellation and `refund` a refund, each idempotent on its `idempotencyKey`. A `calculationId` names one calculation: make a new one for each new `idempotencyKey` of `calculate`, even for the same items. When staff change an order, you get a `void` of its old `calculationId` and a `commit` of the new one. A provider that cannot answer refuses checkout with `tax_unavailable`.

### Search

Your app ranks every search of the store: the results page, a category's, brand's or collection's own search, the suggestions while a buyer types, and agents. The [`search` example](../examples/search) is a complete one.

- `search({ query, locale, marketId, limit })` answers `{ productIds, hasMore?, correctedQuery? }`: product ids, best first, the whole answer and not a page of it. `query` is lower case with single spaces; `limit` is 1,000, or 300 at small capacity.
- **You rank, the store does the rest.** It reads the products itself: the market's prices, stock, what is published, filters, facets with their counts, other sorts and pages. An id it does not sell is skipped. So keep no price or stock in your index unless you rank by it.
- `hasMore: true`, or an answer of `limit` ids, says that more products match. The count then reads "300+", and a filter works on the ids you named: name as many as you can.
- `correctedQuery` is what you searched for instead of the buyer's words: "Showing results for …".
- **You are asked once** for some words in one market and language, for five minutes, whatever pages, sorts and filters buyers open. A search keeps the order it began in for half an hour, also when your index changes.
- **Answer within 800 ms**: the store's own search answers after that, for all pages of that search. Make one request, never retry, and throw at once when your service is down. Once you have failed five different buyers over different words within two minutes, with no good answer between, the store leaves you alone for five minutes. When you name nothing the store sells its own search answers too, so an index still being filled empties no page. Your log says so.
- **Words you cannot search** (too long for you, a language you do not know) are no failure: throw `ProviderError("declined", …)`. The store's own search answers them and does not ask about them again for five minutes. A throw of any other kind counts as your service being down.
- **The merchant decides** which search app answers and how many questions a day the store may ask it (10,000 by default). A tenth is there at midnight (UTC) and the rest is released through the day; when it is used up the store's own search answers.

**Keep your index right.**

- Fill it in a job your `lifecycle.activate` starts: `products.list` with `updatedSince` from 1970, then `translations.list` (`resourceType: "product"`) for each other language of `languages.list`. `categories.list`, `brands.list` and `product_specs.list` give the words around a product, and each takes `updatedSince`.
- `product.created`, `product.updated`, `product.deleted` and `product.translation_changed` say which product to read again. `product.publication_changed` and `variant.sellable_changed` matter only if you rank by them.
- Catch up every night with `updatedSince`: events wait while your app is off, up to a bound.
- Build again under a new generation and drop the old one at the end, so searches never meet half an index.

### Others

- **Push.** `send({ audience, to, notification, idempotencyKey? })`: `to` lists staff or customer ids; map them to your own subscribers. `dedupesOnIdempotencyKey` works as for SMS. Web Push is built in; your app replaces it for buyers when chosen.
- **Address.** `suggest({ query, country, locale, sessionToken })` answers up to 8 suggestions; `resolve({ id, … })` the address fields. Declare `countries`. The form still validates the address.
- **FX.** `rates({ base, quotes })` answers exact decimal rates (`"0.0084"`). A scheduled job asks, never a buyer's request; a failure keeps the last rate.
- **Identity.** `authorize({ state, nonce, codeChallenge, redirectUri, locale })` answers the provider's https sign-in URL. `exchange({ code, codeVerifier, nonce, redirectUri })` checks the ID token and answers `{ subject, email?, emailVerified, phone?, phoneVerified, name? }`. Set `emailVerified` only when the provider verified it: only verified facts link to an existing account.
- **Translation.** `translate({ sourceLocale, targetLocale, texts: [{ key, text, format }] })` (at most 100 texts) answers `{ texts: [{ key, text }] }`. With `format: "html"` keep the markup. A text you leave out keeps no translation. Nothing is saved until the merchant saves.
- **AI.** `generate({ version, purpose, instructions, prompt, locale, schema, maxOutputTokens? })` answers `{ value }`, one JSON value that matches `schema`. The store validates it, and nothing is saved until the merchant saves.
