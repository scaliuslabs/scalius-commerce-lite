# Providers

An app can fill a **port**, the typed interface the platform's own adapters implement (each `define<Port>Provider` types it). A provider's store id is `<plugin id>:<provider id>`. Declare providers in the manifest by port and implement each with the matching `define*Provider`.

Declare each provider under its port in `manifest.providers` (`sms`, `payment`, `courier`, …) with an `id`, and implement it in `definePlugin({ providers: { <id>: define<Port>Provider({ … }) } })`, keyed by that id whatever its port. Each operation gets its port's input and `ctx`, and answers its port's output; `harness.provider(id, operation, input)` runs one as the store does. A complete SMS gateway:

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

The [`chat` example](../examples/chat) implements the messaging port, inbound pushes included.

Ports have a tier (`PROVIDER_PORT_TIERS`). `payment`, `courier`, `sms` and `courier_history` are **stable**: real providers implement them, and their schemas change only additively within the plugin API version. `email`, `tax`, `translation`, `ai`, `messaging`, `push`, `search`, `address`, `fx`, `identity` and `payout` are **beta** until a real provider proves them: you may implement them, the consent screen labels them Beta, and their schemas may still change. A port is promoted by changing its tier, never demoted.

Each port has required operations, and optional ones that you list in `operations` (`PROVIDER_OPERATIONS` in `@scalius/plugin-sdk/manifest`). Required: `payment` needs `createSession` and `verifyWebhook`, `courier` needs `createShipment` and `trackShipment`, `sms`, `email`, `messaging` and `push` need `send`, `courier_history` needs `check`, `tax` needs `calculate`, `translation` needs `translate`, `ai` needs `generate`, `search` needs `search`, `address` needs `suggest` and `resolve`, `fx` needs `rates`, `identity` needs `authorize` and `exchange`, and `payout` needs `createPayout` and `payoutStatus`. The host dispatches only operations supported and declared by that port. Checkout calls courier `rates` for calculated shipping methods and tax `calculate` when configured; a provider failure follows its explicit fallback policy or fails checkout closed. The merchant picks a provider in Settings > Payments, Shipping and delivery, Notifications (SMS and email) or Integrations (fraud).

The host validates every input and output on both sides. A provider runs only when it is ready: the app is active, approved for the port and runnable here, with complete settings and readable secrets. If you declare `testConnection`, the platform calls it before buyers meet your payment, SMS, e-mail or WhatsApp service and before new keys replace the ones in use, and refuses with your message when it answers `ok: false`: make one real call that sends and charges nothing. Throw a `retryable` `ProviderError` when your service is down or silent, which says nothing about the keys. Without `testConnection` nothing is tried, and Settings > Payments tells the merchant to place a test order. A setting named `environment` with the values `sandbox` or `live` marks the provider as test or live.

An app with several providers names each provider's own settings: `{ id, name, settings: ["gateway_token", "gateway_sender"] }`. Those keys need not be `required` for the whole app. The provider is ready only when each one is set, readable and not an obvious placeholder ("test", "your api key"), and a save refuses such a placeholder. Only the provider's own unreadable secrets block it, so one gateway's broken key never stops another ([`bangladesh`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/bangladesh)).

A provider operation's `ctx.http` calls to its provider do not count against the app's outbound limit: the platform paces the operations it calls.

Fail with `ProviderError(category, message, { uncertain?, code? })`. The message is an [`AppText`](apps.md#a-sentence-in-several-languages): write `{ en: "Acme refused the API key.", bn: "…" }` and each staff member reads their own language, its values written by the store (in your own code `error.message` is the English words, `{marks}` unfilled); so may a connection test's `message`, a courier lookup's and a refund probe's `error`. `code` is yours, lower_snake and led by your service's name (`acme_key_refused`).

- `declined`: the provider refused and nothing happened. The platform shows it and does not retry.
- `retryable`: try again later. Add `uncertain: true` if the call may have reached the provider. The platform retries or reconciles, and never repeats an uncertain call blindly.
- `misconfigured`: credentials or settings are wrong. The provider is not ready and the platform fails closed; messages wait.

A throw that is not a `ProviderError`, a timeout or an invalid answer counts as `retryable` and `uncertain`. A message is at most 300 characters and must be safe for a merchant: never a credential, a raw provider body or buyer contact data. `ctx.messaging` is refused inside a provider operation: reach your provider with `ctx.http`.

## Build a payment provider

Declare `{ id, name, icon?, checkoutName?, checkoutDescription?, flow: "hosted", chargeCurrencies, operations }` under `providers.payment`, plus optional `amountLimits: { currency, minMinor, maxMinor }` and `amountCodecs: { BDT: { wireExponent: 2 } }`. `hosted` redirects to the provider. `deferred` charges nothing at checkout: declare `dueInDays` (1 to 365) and the order is placed unpaid with that due date, its stock reserved; it is offered only to signed-in buyers, and only when your own `checkout.payment_methods` answers `{ op: "allow", methodId }` for that buyer (declare the function: a manifest with a deferred provider and none is refused). If your function fails or times out, the method stays hidden. Its payments arrive as your provider's verified events or are recorded with `payments.create` (scope `write_payments`). `chargeCurrencies` is a list such as `["BDT"]`, or `"any"`. Optional `countries` (default `"any"`) lists the shipping countries the method serves; checkout never offers it for a delivery to another country. Optional `paymentKind` says how the method is paid, for the merchant's reports: `online` for `hosted` (the default); `invoice` (the default), `cash_on_delivery` or `paid_to_store` for `deferred`. It is recorded on each order the method takes, so the order keeps its kind after the app is gone.

At checkout a buyer sees your `icon` as the method's mark, `checkoutName` (else `name`) and, under it, `checkoutDescription` ("Cards and mobile wallets"), in their language from `translations.<language>.providers`. The mark stands on white: an SVG or PNG of at most 16 KiB that is visible there, or packing refuses it. Without an icon a neutral wallet shows. When `checkoutName` does not say who takes the payment ("Pay online"), the button and the receipt name your `name` too. The [`country` example](../examples/country) does all of it.

A hosted provider must declare `verifyReturn` and `queryPayment`. A provider that declares `refund` must declare `refundStatus`, and may add `listRefunds` (see the refund steps below). For each session the platform builds the return URLs `/api/v1/payment/<provider id>/success|fail|cancel` and the webhook URL `/api/v1/webhooks/<provider id>`. `input.urls` holds them.

1. **`createSession(input, ctx)`** returns `{ providerRef, redirectUrl }` (https only).
   - `input.attemptKey` is your idempotency key. A retry of the same attempt must return the same provider session, so store it.
   - A buyer who goes back and chooses to pay again is sent to the page they already have. If your provider's page opens only once (a reload shows an error), declare `pageOpensOnce: true`: they then get a new attempt, with a new `attemptKey`, and the attempt before takes no more money.
   - `input.correlationId` (at most 30 characters) is the merchant reference. The provider must echo it.
   - `input.wireAmount` (`{ minor, decimal }`) is the amount in your declared wire form. The platform refuses a charge your codec cannot carry exactly.
2. **`verifyReturn` and `verifyWebhook(request, ctx)`** authenticate before anything changes: check a signature, or ask the provider server to server for the reference the request names. A query string is never authority. Answer `{ status: "event", event }`, `{ status: "ignored", reason }` (authentic, nothing to apply), `{ status: "invalid", reason }` (forged: nothing changes) or `{ status: "retry", reason }` (the provider could not be asked now). Every answer that applies nothing carries `reason` (1 to 300 characters, safe for a merchant: never a secret or buyer data): the store logs it, so the merchant can see why a push changed nothing.
   - If your provider takes the money only when you ask it to (an execute or capture call), make that call in `verifyReturn` and never in `queryPayment`. The platform calls `verifyReturn` only while the page may still be paid. For a page it has closed, or an order that takes no more money, it calls `queryPayment`, which must only read.
   - A confirmed event carries the provider-authenticated `amountMinor` and `currency`.
   - A webhook and a return for the same capture must give the same `eventType` and `eventId`, so the platform applies it once.
   - Failed and cancelled events carry `correlationId`, so the platform releases the right attempt.
   - A confirmed or authorized payment your provider flagged (a fraud or risk screen) carries `review: { reason }`, in the provider's own words. A confirmed payment still counts as paid; an authorized one records the held funds and credits nothing until it is captured. Either way the store holds the order for staff review and shows them the reason.
3. **`queryPayment`** answers "did it go through?": `{ providerStatus, event? }`, with the same `event` a notice of that payment carries when the provider took the money. A buyer or staff may ask, and the store asks before it gives up on any session nobody reported paid (its order's hold ended, a newer session replaced it, or its page was left alone for 24 hours) and once more a day later. For a provider that sends no notices this is the only way the store learns that a buyer paid and closed the browser. So ask the provider each time, and raise `retryable` when it cannot say now: never answer "not paid" for "don't know".
4. **`refund`** runs at most once per `input.idempotencyKey`. Store what you sent. If the answer is lost, raise `retryable` with `uncertain`: the platform then asks `refundStatus` instead of refunding twice.
   - Answer `{ refundId, outcome: "accepted" }` only when your provider reports the refund completed. A refund it took but has not completed (initiated, pending, waiting on the buyer's bank details) is `outcome: "processing"`; an answer with no `outcome` counts as `processing` too. The store keeps such a refund pending, with the money still counted as paid, until `refundStatus` says `accepted` or `rejected`. A refund your provider says did not happen is a `declined` error.
   - `refundId` is that refund's own id at your provider, never the payment's: the store matches later news of the refund by it. If your provider gives none, or the same one for every refund of a payment, leave it out. `harness.provider` refuses an id that repeats.
   - **`refundStatus`** must answer about any refund you completed for as long as your provider can still fail it: `accepted`, `rejected` (it did not reach the buyer, even after you reported it completed), `processing`, or `unknown` (`manualReview` when a person must look).
   - **`listRefunds({ sourceRef })`** lists every refund your provider knows for the captured transaction, each with its own `status` and `succeeded: true` only when completed. Page through your provider's list within a bounded number of requests (the event's whole handling shares one invocation's subrequests); when there are more than 100, put the ones not completed first. The store reads it once per event and never acts on a refund you did not list. The store reads it on each verified `refund_observed` event of yours: a completed refund it has no record of is imported (one made in your dashboard); for each refund you list as not completed that the store recorded as refunded, it asks `refundStatus` about that refund and acts on that answer alone. `rejected` ends the refund failed: its money counts as paid again, the buyer is told, and staff see it in Money to return. `processing` puts it back in flight until a later `refundStatus` settles it. `accepted` changes nothing; `unknown` makes the store try the event again. So report a refund your provider fails after completing it (a closed account, a returned transfer) as a `refund_observed` event for its transaction.
   - A payment your provider is still completing (a bank debit that settles in days) may first be reported as a verified `processing` event (no amount): the store holds its order for it, for at most 14 days, until the `confirmed` or `failed` event.
   - Optional **`cancelSession({ providerRef, orderId, idempotencyKey, requestTimeoutMs })`** closes a session the buyer never paid: when its order's hold ends, a newer session replaces it, staff record the payment by hand with "record anyway", or the buyer leaves a placed order's payment page untouched for 24 hours (the platform knows no expiry of your own; a page that must live longer, a voucher or a bank reference, reports `processing` once the buyer has it, which holds for up to 14 days): answer `{ status: "cancelled" }` (it can take no money now), `{ status: "paid" }` (the buyer already paid it; its confirmed event follows) or `{ status: "not_cancellable", reason }`. Without it the store asks `queryPayment` for about 45 minutes, then lets the order go and asks once more a day later; money the page took for a closed order is refunded automatically through your `refund`. A page that can be paid for longer than a day therefore needs `cancelSession`, or notices.

Saved methods and authorizations (subscriptions, "authorize at order, capture at ship") are two optional capabilities, each declared with its operations: `capabilities: ["vault"]` with `chargeSavedMethod` and `deleteSavedMethod`, `capabilities: ["manualCapture"]` with `capture` and `void`. The store keeps only your reference to a saved method and its display facts; never send a card number or CVC.

5. **Keeping a method.** A session for a signed-in account customer may carry `input.savePaymentMethod: { customerId, usage: "off_session" }`. Your confirmed (or authorized) event then names the kept method: `savedPaymentMethod: { ref, brand?, last4?, expiryMonth?, expiryYear?, label? }`. The store saves it for that customer with the payment.
6. **`chargeSavedMethod({ attemptKey, correlationId, orderId, paymentType, amountMinor, currency, wireAmount, methodRef, capture, requestTimeoutMs })`** charges a kept method without the buyer. `attemptKey` is your provider idempotency key: a retry after a lost answer sends the same key and must get the first outcome. Answer `{ status: "event", event }` (`confirmed`, or `authorized` when `capture` is `"manual"`), `{ status: "pending" }` (a verified webhook follows) or `{ status: "declined", reason, code? }`. No answer is `retryable` with `uncertain`.
7. **`capture({ providerRef, amountMinor, … })`** captures `amountMinor`, at most what was authorized and less when goods came back since, and answers the `confirmed` event under the authorization's `providerRef` with the `amountMinor` you took. If you can capture only the whole hold, do that: the store gives the rest back. **`void({ providerRef, … })`** answers `{ status: "voided" }`. Both take an `idempotencyKey`. A provider-side expiry of a hold is a verified `cancelled` event naming its `providerRef`.
8. **`deleteSavedMethod({ ref, idempotencyKey })`** detaches the method at the provider: `{ status: "deleted" }` or `"not_found"`.

## Build a courier

Declare `{ id, name, countries?, trackingUrl?, statusWords?, locations?, bookingOptions?, customs?, icon?, settings?, operations }` under `providers.courier`. The Bangladesh pack's Pathao and Steadfast ([`couriers.ts`](https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/plugins/bangladesh/src/couriers.ts)) are complete examples.

- `trackingUrl` is an https template that contains `{trackingId}`, such as `https://track.acme.example/{trackingId}`. The platform saves the page with each shipment.
- `statusWords`: what your courier's own status codes say to staff, by code and language: `{ in_review: { en: "Checking the booking", bn: "বুকিং যাচাই চলছে" } }` (at most 100, 120 characters each; `In-Review` finds `in_review`). The dashboard shows them wherever it would show your `rawStatus`, and never shows a code you left out.
- `locations: { key, required, numeric }`: your courier books by its own location ids, kept on the store's delivery places ([Delivery places](commerce-hooks.md#event-payloads)) under `externalIds.<key>` (your app may load them with the place import). The platform refuses a booking whose city, zone or area lacks a `required` id before it writes anything, and passes the ids as `recipient.locationIds`.
- `bookingOptions`: at most 10 of your courier's own choices per booking (a delivery speed, a parcel kind), each `{ key, label, type }`: `select` with `choices: [{ value, label }]`, `number` with optional `min` and `max`, or `boolean`. An app passes them to `shipments.create` as `options.bookingOptions` by your keys; the dashboard's booking form does not offer them, so a booking made there uses your defaults. A key you do not declare, or a value outside your declaration, refuses the booking before anything is written. The chosen values reach `createShipment` as `input.options.<key>`; an option left unset is absent, so use your own default.
- `customs: { required }`: you book parcels abroad with their customs facts. For a parcel that leaves the country it is sent from, `createShipment` then gets `input.customs`: the place it leaves from (`origin`), its lines with `code` (the HS code), `originCountry` (where the goods were made), `description` in English, `weightGrams` and `valueMinor`, and `shippingMinor`. The values are what the buyer pays, without tax, in the booking's `currency`: over all parcels of an order they add up to its goods, and `shippingMinor` is the whole order's delivery on each. A parcel at home has no `customs`. The merchant gives the facts on the product, under Shipping abroad (or an app with `variants.update`: `{ customs: { code: "610910", originCountry: "BD", description: "Cotton T-shirt" } }`). A fact the merchant did not give is null; name the ones you cannot book without in `required` (`code`, `originCountry`, `description`, `weightGrams`), and the platform refuses the booking before anything is written, naming the SKUs.

  ```ts
  customs: { required: ["code", "originCountry"] },
  // in createShipment
  const invoice = input.customs?.lines.map((line) => ({ hsCode: line.code, madeIn: line.originCountry, qty: line.quantity, value: line.valueMinor }));
  ```
- `icon` is your courier's own mark in the package (SVG or PNG, the app icon's checks). The dashboard shows it beside the courier; without it, the app's icon.

1. **`createShipment(input, ctx)`.** The platform inserts its own shipment row first and passes its id as `input.idempotencyKey`. A retry after a lost answer reuses it, so book at most once per key.
   - `codAmountMinor` is the cash to collect (0 for prepaid), in minor units of `currency`.
   - `service` is the `service` of your rate the buyer chose and paid at checkout: book that one. Null when another courier, or a fixed charge, priced the order's delivery.
   - `parcel.weightGrams`, `itemCount` and `itemDescription` are what this parcel holds: the units still to ship, weighed as `rates` was asked about them (an item without a weight counts with its shipping profile's default). The weight is null when the store knows none.
   - Return `externalId`, `trackingId`, a normalized `status`, your `rawStatus` (100 characters: a sentence staff read beside the state, or a code with its `statusWords`), what you charge the store for it (`chargeMinor`, shown to staff), an optional `label` and flat `details` for staff.
   - `label` is `{ url }`, an https page you host (at most 2048 characters, no user name or password in it), or `{ pdfBase64 }`, a PDF of at most 1 MiB before base64 (line breaks in it are fine). The store keeps the PDF privately and only staff download it; your app and the shipment your app reads do not get it back. A label that is larger, is no PDF, has no usable link or is of another shape is not kept: the parcel stays booked, and staff are told to get the label from your own page.
   - The test harness refuses an answer that does not fit and names the field. A store cannot undo what your courier did: from `createShipment`, `findShipment`, `trackShipment` and a push it leaves out the fields it cannot use (a charge with decimals, words that are too long, a state that is not on the list) and names them in your app's log, at most once an hour. Without a usable `externalId`, or when a push names an order it cannot read, the answer counts as none.
   - Ask the courier for the booking and for the label in two requests, the booking first, and answer the booking with `label: null` when only the label's request fails. `ctx.http` reads at most 1 MiB of an answer, as text: a courier that puts a larger label into its booking answer makes that request fail although the parcel is booked, and a label served as a PDF file cannot be read (answer its `url` instead). Whatever your app raises after the courier booked the parcel locks the order: nobody can send, book or cancel it until staff ask your `findShipment`, or look into the courier's account and say what they found.
   - If the call may have reached the courier but you got no answer, raise `retryable` with `uncertain`. `orderId` differs for each booking of an order (a later one adds a code), so send it as the courier's invoice as it is. With `findShipment` (by that ID) the platform then finds the booking instead of booking twice: repeat there what `createShipment` would have answered (`trackingId`, `chargeMinor`, `label`), or the parcel stays without it. When you have no such booking, `message` is what staff read.
2. **`trackShipment`** maps your courier's status onto `COURIER_SHIPMENT_STATUSES` with an ISO timestamp. The platform moves the order from it. Put why a delivery failed into `rawStatus` ("Customer did not answer the phone"): staff read it on the parcel and on the order's timeline. When a parcel turns back, say `returning` with the reason as soon as you know, and `returned` once you handed it over. Neither puts the units back on sale: staff do, once they have the parcel. `cancelled` calls a booking off while you have not picked the parcel up; after that it means that the parcel comes back.
3. **`verifyWebhook`** authenticates a tracking push to `POST /api/v1/webhooks/couriers/<plugin id>:<provider id>`, the URL the merchant copies into the courier's settings. You get every header (with `authorization`) and the exact body. Answer:
   - `{ status: "update", externalId, tracking, eventId?, orderId? }`: a new state. With `orderId` (the order number the courier echoes) the platform refuses a booking of another order and binds a booking `findShipment` confirmed without its id.
   - `{ status: "note", externalId, eventId, details, orderId? }`: facts (a tracking message) without a state change.
   - `{ status: "ignored", reason }` (authentic, about no shipment: an integration check) or `{ status: "invalid", reason, rejectStatus? }` (401; with `rejectStatus` 4xx for an authentic but malformed push). `reason` (1 to 300 characters) is what the store logs.
   - Any accepted answer may carry `reply: { status (2xx), headers?, body? }`, what your courier expects back (Pathao checks a 202 and a secret header). The platform keeps it JSON, uncached and without cookies.
   - Raise `misconfigured` when your secret is not set: the platform answers 503 and the courier sends again later.

   Your courier never gets an error for a state of the store's own: an order that was cancelled, units already sold, a booking staff still have to settle. The push is recorded, held for staff and answered as accepted. Say what is true of the parcel, and leave what the store makes of it to the store.

   The platform applies each push once (by `eventId` when you send one). It accepts a push only when exactly one active delivery provider uses your courier.

## SMS, email and courier history

- **SMS and email.** Implement `send`. Every send port uses the same names: `to` (the recipient), `text` (plain text) and `idempotencyKey`; SMS is `send({ to, text, idempotencyKey? })`, email adds `subject` and `html`. Never send twice for one `idempotencyKey`. Answer `{ providerRef?, rawStatus? }` only when the provider took the message, and throw a `ProviderError` when it did not: `declined` for this one message (its number or text; final), `misconfigured` for the store's account (its key, its sender: the platform pauses the channel, tells the merchant, and buyers' messages wait), `retryable` when nothing went and it can pass later. When a send fails after the message may already have gone (`ProviderError("retryable", …, { uncertain: true })`, e.g. a timeout), the platform sends it again only if the provider's declaration sets `dedupesOnIdempotencyKey: true`, your promise that a repeat under the same `idempotencyKey` is applied once (the gateway dedupes on it, or you do). Left out, such a failure is final and the message is not repeated.
- **Courier history.** Implement `check({ phone, orderId? })`: the parcels courier networks booked, delivered and cancelled for the phone. The merchant reads the answer on the order page as advice. It never blocks automatically. An app that must stop fulfilment handles `order.created` and calls `ctx.orders.hold`. A general order-risk port (`risk`) is planned as beta; until then `ctx.orders.assessRisk` records an app's risk assessment.

## Service ports

- **Messaging.** Declare the built-in `channels` you carry (`whatsapp`, `messenger`, `instagram`, `telegram`, `viber`) and your own in `customChannels` (`[{ key: "line", name: "LINE" }]`, at most 5): one of your own is `<app id>:<key>` on the wire (`acme.chat:line`), only your providers send or deliver on it, and its contact address is the channel's own id. Declare at least one channel in all. `send({ channel, to, text | template, idempotencyKey? })` answers like SMS, including `dedupesOnIdempotencyKey` (declare it only if a repeat under the same key is applied once; left out, a send that may already have gone is never repeated). A WhatsApp app replaces the built-in Meta sender when the merchant chooses it: `template` is `{ name, language, parameters, buttonParameter? }`, and a sign-in code comes with the code in `parameters` and again in `buttonParameter`, because Meta refuses an authentication template that lacks it in the button (`sub_type: "url"`, `index: "0"`). With `verifyWebhook` (list it in `operations`) the channel's pushes reach the store's inbox at `/api/v1/webhooks/messaging/{app id}:{provider id}`: answer `{ status: "events", events }` with buyer messages (`{ type: "message", channel, messageId, from: { address, name? }, text?, attachments? }`, filed once per provider and `messageId`) and receipts (`{ type: "status", providerRef, status }`), `{ status: "ignored", reason, reply? }` for a subscription check (echo `hub.challenge` with `reply: { status: 200, text }`), or `{ status: "invalid", reason, rejectStatus? }` (401, or your 4xx for an authentic but malformed push). As on every port, an answer that applies nothing carries `reason`. Staff and app replies in a chat thread go out through `send`, keyed by the message id.
- **Payout.** `createPayout({ payoutId, payee: { ref, accountRef? }, amountMinor, currency, description? })` answers `{ status: "processing" | "paid" | "failed", providerRef, failureCode?, reason? }`; apply it once per `payoutId` (a retry of an unanswered payout sends the same id). `payoutStatus({ payoutId, providerRef? })` answers the same shape or `{ status: "unknown" }`. Optional `verifyWebhook` at `/api/v1/webhooks/payouts/{app id}:{provider id}` answers `{ status: "updates", updates: [{ payoutId?, providerRef, status, failureCode?, reason? }] }`; statuses only move forward. A marketplace app pays sellers with `payouts.create` (`write_payouts`).
- **Push.** `send({ audience, to, notification, idempotencyKey? })`: `to` lists Scalius staff or customer ids; map them to your own subscribers. `dedupesOnIdempotencyKey` works as for SMS: left out, a push that may already have gone is not sent again. Web Push is built in; your app replaces it for buyers when chosen.
- **Search.** `search({ query, locale, marketId, limit })` answers `{ productIds, correctedQuery? }`, best first. The platform reads, prices and filters the products itself and uses built-in search when you fail or take more than 1.5 s. Keep your index current from `product.*` events.
- **Address.** `suggest({ query, country, locale, sessionToken })` answers up to 8 suggestions; `resolve({ id, … })` answers the canonical address fields. Declare `countries`. The form still validates the address.
- **FX.** `rates({ base, quotes })` answers exact decimal rates (`"0.0084"`). The scheduled tick asks; buyers never wait on you; a failure keeps the last rate.
- **Identity.** `authorize({ state, nonce, codeChallenge, redirectUri, locale })` answers the provider's https sign-in URL; `exchange({ code, codeVerifier, nonce, redirectUri })` checks the ID token and answers `{ subject, email?, emailVerified, phone?, phoneVerified, name? }`. Set `emailVerified` only when the provider verified it: only verified facts link to an existing account.
