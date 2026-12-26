# Bangladesh pack (`scalius.bangladesh`)

A first-party app with what a store in Bangladesh needs and a store elsewhere does not. It is for merchants who set it up and for contributors who change it. The app uses only the public plugin contract (`packages/plugin-sdk/README.md`). Core has no Bangladesh payment gateway, courier, SMS gateway, fraud checker or place list of its own.

Every service is a **feature** (`manifest.features`, `packages/plugin-sdk/docs/apps.md`). Each starts off. A merchant turns on only the services the store uses, and each one asks for its own access when it is turned on.

| Part | What it gives | Features | Code |
|------|---------------|----------|------|
| Payments | bKash (Tokenized Checkout V2: execute on return, status query, refunds) and SSLCommerz (cards, mobile wallets such as Nagad, internet banking: sessions, IPN and return validation, transaction query, refunds) as hosted payment providers | `bkash`, `sslcommerz` | `src/bkash/`, `src/sslcommerz.ts` |
| Couriers | Pathao and Steadfast as courier providers: booking, tracking, Steadfast's lookup by order number, tracking pushes | `pathao`, `steadfast` | `src/couriers.ts` |
| SMS | SMS.net.bd, BDBulkSMS (GreenWeb) and MIM SMS as SMS providers | `smsnetbd`, `bdbulksms`, `mimsms` | `src/sms.ts` |
| Fraud checks | FraudBD, eCourier Fraud Alert and the fraudchecker.link API as courier-history providers (`courier_history`), for Bangladesh buyers only | `fraudbd`, `ecourier`, `fraudchecker` | `src/fraud.ts` |
| Places | The City, Thana and Area list: 66 cities, 1,258 thanas, 10,226 areas from Pathao's delivery places (recommended during setup); Refresh from Pathao is part of the `pathao` feature | `places` | `src/places.ts`, `src/pathao-places.ts`, `places/` |

A provider is in the pack only while its own API documentation can be read by anybody: the code and its tests follow that document. RedX joins when it publishes one (its developer page renders none). Nagad has none, so the pack has no direct Nagad: take it through SSLCommerz, whose page offers it.

## Install

- **Bundled (small capacity, and the demo).** `pnpm plugin add plugins/bangladesh`, then deploy. The pack shows in Apps as installed. `scalius.plugins.json` lists it, so a deployment of this repository has it.
- **Sandboxed (standard capacity).** `pnpm plugin build` writes `dist/plugin.js` (about 2.4 MiB with the places) and `dist/assets/`. A standard capacity store can install it from the dashboard by uploading the built package ZIP (Apps > upload), or from a registry the merchant adds. The official registry is not configured yet (`OFFICIAL_PLUGIN_REGISTRY` has no index URL or keys), so the pack is not listed there.

A store that picks Bangladesh in the new-store setup (`/admin/welcome`) sees the pack next. It offers **Activate** when the pack is in this deployment, and the `pnpm plugin add` command when it is not. Once the pack is active the same step lists its features with **Places** ticked, then the store's **Delivery charges**: Inside Dhaka ৳70 and Outside Dhaka ৳130, shown and editable before **Add delivery charges** adds them (Settings → Shipping's Inside and Outside Dhaka setup, in the store's language). The button waits until the places' first cities and thanas are in, because Inside Dhaka is the Dhaka city. With cash on delivery on by default, the store then takes an order. Every other feature stays off until the merchant turns it on and enters its keys. `docs/STORE-DEFAULTS.md` lists the whole starting state; `node scripts/dev-admin.mjs create` takes the same step for a local store.

## Activate and turn on features

1. A Super Admin selects **Review and activate** in Apps. The pack asks for nothing at this step: no scope, no host, no provider port. Nothing runs yet.
2. On the app's page, **Features** lists every service with a switch, all off. **Places** is marked recommended.
3. Turning a feature on opens a consent dialog with that feature's access only, for example:
   - `places`: the `write_places` scope (add and update places through the place import; it cannot delete one);
   - `bkash`: payments, and the bKash hosts `tokenized.pay.bka.sh` and `tokenized.sandbox.bka.sh`;
   - `pathao`: deliveries, the Pathao hosts, and `write_places` for Refresh from Pathao.

   A Super Admin approves it. The feature's provider, settings, routes and jobs start with the same write. Turning a feature off needs no approval: its access is revoked and its provider, routes and jobs stop at once. Its saved keys stay for when it is turned on again.
4. Turning **Places** on starts the `load_places` background job, which loads the places in calls of 500, parents first, at most eight calls and three seconds a step, so every step fits small capacity's 10 seconds a run. It resumes where a failed or cut-off step stopped, and the hourly `places_sync` starts a new load if one failed. The **Bangladesh places** page (Settings) shows a live progress bar, and **Load places now** when no load runs.
5. Each service's keys are entered on its page in the pack, under its switch (the Set up links in Settings → Payments, Shipping → Couriers, Notifications and Apps and integrations land there).
6. One switch puts a payment or SMS service to use. A payment feature that is turned on joins checkout's payment methods, after the ones already there, and checkout offers it as soon as its keys are saved; Settings → Payments stays the place to reorder or hide it, and a hidden one is not added back until its feature is turned off and on again. When no SMS service is chosen, the first SMS provider whose keys are saved becomes the notification SMS service. The service's status says "Ready" only while checkout offers it or notifications send through it, and otherwise why not ("Hidden at checkout", "Not used for sending").

An off feature's provider is not offered anywhere; a saved choice of it reads "Turn on <feature> in Bangladesh pack's features to use it."

## Settings

Every key is in the pack's settings. Secrets are sealed with `CREDENTIAL_ENCRYPTION_KEY` and never shown again. Each field belongs to one provider (`group: <provider id>`), so the dashboard shows it only on that service's page in the pack (`/admin/apps/scalius.bangladesh/<feature>`, where the Set up links on Payments, Shipping, Notifications and Apps and integrations land), under the feature's switch; the pack's Overview lists the services that are on with their status. Each provider names the settings it needs (`providers.<kind>[].settings`), so each one is ready or not on its own. A missing key of one gateway never stops another.

| Provider | Settings it needs |
|----------|-------------------|
| SMS.net.bd | API key (sender ID is optional) |
| BDBulkSMS | Token |
| MIM SMS | Username (email), API key, sender name |
| FraudBD | API URL, API key |
| eCourier Fraud Alert | API URL, API key, API secret, user ID |
| FraudChecker (custom API) | API URL, API key |
| SSLCommerz | Environment (sandbox by default), store ID, store password |
| bKash | Environment (sandbox by default), app key, app secret, username, password |
| Pathao | API address (the sandbox by default), API token, store ID (and the refresh token, which a live key needs; for updates, a webhook secret; booking defaults: delivery type, item type, weight in kg) |
| Steadfast | API address, API key, secret key (and, for updates, a webhook token; empty: the secret key) |

- Every provider with a test system starts on it: bKash and SSLCommerz on sandbox, Pathao on `https://courier-api-sandbox.pathao.com` (live: `https://courier-api.pathao.com`). Steadfast, the SMS services and the other fraud services publish no test system; FraudBD has a sandbox at `https://fraudbd.com/api/sandbox/check-courier-info`, with a key on its document page. The other API URLs have the services' published addresses as defaults. A URL must be https on the service's own host (the app's allowed hosts).
- A provider that offers a connection test (SSLCommerz, bKash, Pathao, Steadfast) reads "Set up (not tested)" until **Test connection** passes with its current keys; saving a key resets it. Tests run only when the merchant asks, never on page load, and the outcome is kept in `system_kv` (`provider-test:<plugin id>:<provider id>`, with a hash of the stored settings it ran with).
- A save refuses an obvious placeholder ("test", "your api key", "123456") in a provider's setting. A stored placeholder makes the provider not ready.

## Sending SMS

- Documents: SMS.net.bd [sms.bd/api](https://sms.bd/api) (the service's new name; its API host is unchanged), BDBulkSMS [bdbulksms.com](https://bdbulksms.com/bd-bulk-sms-api.php), MIM SMS API v2 [openapi.yaml](https://www.mimsms.com/files/openapi.yaml).
- SMS.net.bd gets a multipart form. It and MIM SMS get the number without `+`. BDBulkSMS gets it with `+`.
- MIM SMS takes calls only from an IP address and domain listed in its panel (Utility, Developer). A Worker has no fixed address, so ask MIM SMS before relying on it.
- A refusal throws a `ProviderError`: `declined` for that one message, `misconfigured` for the store's account (key, sender), so its messages wait, and `retryable` when it can pass later. SMS.net.bd documents a code for each (`src/sms.ts`). The others say it only in words; `src/sms-diagnostics.ts` reads them.
- A timeout or a network failure throws a retryable, uncertain `ProviderError`. None of these gateways dedupes on a key, so the platform never sends that message again.
- Answers keep no phone number, e-mail address or credential. The app logs no request or response.
- Sign-in codes are sent after the response from opaque references only. The platform derives the code at send time and gives the app the number and the text.
- A provider operation's calls to its own gateway do not count against the app's outbound request limit, so a burst of sign-in codes is not throttled.

## SSLCommerz

- A session per attempt (`src/sslcommerz.ts`) (`tran_id` is the platform's reference, `value_a`/`value_b` the payment type and the order; the buyer's name, address and city cut to its 50 characters), BDT only, 10 to 500,000 taka (`amountLimits`), the amount as sent (no codec).
- SSLCommerz signs neither its IPN nor the buyer's return. A payment counts only after the validation API answers for its `val_id`, and only when that answer agrees with its transaction, order and payment type. A tampered or unfinished answer changes nothing.
- A failed or cancelled return posts `tran_id` unsigned. The pack declares the field (`returnCorrelationField`); the platform releases the attempt it names without calling the pack.
- `queryPayment` (the receipt page's "check payment") asks the transaction query by session key, then validates the payment it names, so the event is the IPN's.
- A refund goes to the merchant refund API once per refund reference (`refund_trans_id`, at most 30 characters). An accepted refund is only initiated (SSLCommerz's `success`), so it stays pending until its refund query says `refunded`. `failed` ("failed to initiate") and a call SSLCommerz did not let in are certain refusals: no money moves and the attempt ends. A lost or unreadable answer is kept for reconciliation (`refundStatus` by `refund_ref_id`), never sent again.
- **Live refunds need a registered IP address.** SSLCommerz takes a refund and a refund query on its live system only from a public IP address registered with it, and a Worker has none. **Test connection** cannot show this: the transaction query needs none. Refund live payments in SSLCommerz's merchant panel. Scalius does not see a refund made there.
- The paid amount is `amount`. `store_amount` is what the merchant gets after commission: the event reports it as the settlement, with the difference as the fee.
- New sessions use the platform's routes: IPN `/api/v1/webhooks/scalius.bangladesh:sslcommerz`, returns `/api/v1/payment/scalius.bangladesh:sslcommerz/{success,fail,cancel}`.
- **Test connection** runs one transaction query for a reference no payment has; SSLCommerz answers it only with working credentials.
- The SSLCommerz mark in Settings → Payments is the pack's (`assets/sslcommerz.png`); the storefront shows a copy.

## bKash

- Tokenized Checkout V2, without agreement (`src/bkash/`, [bKash's documents](https://developer.bka.sh/docs/tokenized-without-agreement)): `https://tokenized.sandbox.bka.sh/v2/tokenized-checkout`, live `https://tokenized.pay.bka.sh/v2/tokenized-checkout`. Where the documents contradict each other or the sandbox, `src/bkash/client.ts` and `mock-bkash.ts` say what was seen.
- `createSession` creates one bKash payment per checkout attempt. bKash's page opens only once, so each time the buyer chooses to pay there is a new attempt (`pageOpensOnce`), and the one before takes no money.
- On the return the pack asks bKash first, and executes the payment (the call that takes the money) only when bKash says the buyer finished it and nobody executed it. An Execute sent earlier would end the payment. One without an answer is asked about, never repeated while it may still be running; until then (35 seconds) no second page opens for the order. The payment's id, invoice number, currency and amount in paisa must be the ones asked for.
- bKash lets a store sign in (grant and refresh together) twice an hour, and blocks it for an hour after a third time. `src/bkash/token.ts` keeps one token for all runs, encrypted, in the pack's KV (`bkash-token:<hash of the environment and app key>`), refreshes it in its last ten minutes, and never asks a third time: another password for the same app key counts as another try, and the message says how many minutes to wait. Another website with the same keys spends the same two sign-ins: it needs keys of its own.
- A refund is sent at most once per idempotency key. bKash refunds a payment at most 10 times, within 60 days, and never the part a bKash coupon paid. bKash's list of the payment's refunds is read before (what bKash could not do is refused in words) and when an answer was lost; a refund the list does not show after ten minutes was not made, unless the list has a row that could be it: then staff compare it in the merchant portal.
- bKash's error codes are sentences in English and Bangla (`src/bkash/words.ts`), for staff and the pack's log. The storefront shows a buyer its own words for a payment that did not go through, never an app's.
- **No webhook.** bKash's notice (IPN) tells only of completed payments, and a checkout payment completes only when the pack executes it, so a buyer who closes the page has paid nothing. A lost answer is found by asking (the receipt page, and the store before it gives up on a session). A webhook would need: the listener URL registered by bKash's support for each merchant; `sns.<region>.amazonaws.com` as an allowed host, to confirm the subscription and read the signing certificate; Amazon SNS's signature check, for which a Worker must take the public key out of the X.509 certificate itself; and a lookup by invoice number, as the notice names no paymentId and also tells of QR, app and USSD payments to the same wallet.
- A payment opened with the version before (v1.2.0-beta) and not executed cannot be finished: nothing was taken, and the buyer pays again. Refund one that was paid in bKash's merchant portal if bKash does not find it.
- **Test connection** asks for a payment that does not exist, which bKash answers only with working keys; it signs in only when there is no token.
- Storage: `bkash_payments` (by attempt) and `bkash_refunds` (unique bKash refund id).

## Couriers

- The code is `src/couriers.ts`. The transport is `ctx.http`.
- Pathao is its API V2.0 (`src/pathao-client.ts`). The merchant makes a key in Pathao's merchant panel (Developer's API, API V2.0, API Keys) with Create orders, Check delivery prices, View stores, View orders and Find locations ticked. The API token ends within about an hour. The refresh token answers a new pair once, so the pack renews the pair itself and keeps the newest one encrypted in its KV (`pathao-key:<hash of the saved key>`). A key saved in the settings starts its own entry and wins at once. A key used by another store or site is spent there.
- The hourly `pathao_key` job renews an unused pair about weekly (it dies after about 30 days) and tells staff when Pathao refused the key twice (one refusal is asked again within two minutes; **Test connection** always asks at once). The repair is always the same: make a new key and save both tokens.
- A booking Pathao marks `is_incomplete` reads "the city and zone were not found" on the order until the parcel moves on.
- Pathao books by its own city, zone and area ids, which the places carry (`externalIds.pathao`). The pack declares this (`locations`), so the platform refuses a booking without a city or zone id before it writes anything and passes the ids to the pack. Cash on delivery must be whole taka; weight is in kg.
- Steadfast takes the full address as text and cash in taka (with paisa). It takes an invoice once, so the platform gives each later booking of an order its own ID (`<order id>-<code>`). A lost booking answer is found again by that ID (`findShipment`, positive answers only).
- A name over 100 characters, or an address over 220 (Pathao) or 250 (Steadfast, with area and city), is refused before booking and says what to shorten. It is never cut: the end of an address is where the parcel goes.
- A courier's answer with the parcel's id and no status word is a booking whose status is unknown.
- A booking that may have reached the courier without an answer is uncertain: the platform keeps it for reconciliation and never books twice. Only an explicit rejection (HTTP 400, 401, 403, 404, 422) is a certain refusal. Pathao's 401 renews the key and sends the booking once more.
- Shipment details keep no buyer name, phone or address.
- Tracking pushes go to the platform's courier route: `/api/v1/webhooks/couriers/scalius.bangladesh:pathao` and `…:steadfast`. The URLs from before the pack (`/api/v1/webhooks/pathao`, `/api/v1/webhooks/steadfast`) answer 404: enter the new one in the courier's portal.
  - Pathao: the secret in `X-PATHAO-Signature`; its integration check and every accepted push get 202 with `X-Pathao-Merchant-Webhook-Integration-Secret`. No secret saved: 503.
  - Steadfast: `Authorization: Bearer <webhook token or secret key>`. `delivery_status` moves the shipment; `tracking_update` keeps the message. A consignment of another order (by invoice; Pathao: `merchant_order_id`) is refused; a booking recovered by lookup is bound to its consignment.
- The courier marks in Settings → Shipping → Couriers are the pack's (`assets/pathao.svg`, `assets/steadfast.svg`), served like the app icon.

## Fraud checks

- The phone goes out in national form (`01XXXXXXXXX`).
- A check has 10 seconds. A refusal is a `ProviderError` with a merchant-safe message. It never carries the service's body or the buyer's phone.
- Documents: [FraudBD](https://fraudbd.com/api-documentation), [eCourier Merchant API v5.5, 2.5](https://ecourier.com.bd/wp-content/uploads/eCourier_Merchant_API_Document_General_v5.5.pdf); FraudChecker's is the API page of its panel. Only their documented answers are read; anything else is an error, never a clean customer.
- The risk is the worse of what the service says and what the counted parcels show: half cancelled is high, a fifth is medium. A customer the service does not know is unknown.
- `status: false` or `success: false` with HTTP 200 is a refusal, about the number or about the store's account.
- FraudChecker documents one form, GET with the API key in the address. The app never logs or quotes that address.
- Answers are cut to the port's limits (status 80 characters, message 500).
- `testConnection` looks up `+8801700000000`.

## Places

- The dataset is `places/` (`places.json`, `manifest.json`; see `places/README.md`). Its version is the SHA-256 in the manifest.
- The seed is idempotent. The import matches by key, then by the row id the place was exported from. So a store set up before the dataset keeps its rows, and zones, tax regions and addresses keep their places.
- Progress is in the app's KV (`places`). A new pack version with a new dataset loads again through the same import.
- **Uninstall never deletes a place**, with or without the app's data: zones, tax regions and addresses point at them.
- **Refresh from Pathao** (places page) reads Pathao's live cities, thanas and areas with the Pathao keys and imports them (source `bd`, no `finish`: only what Pathao marks unusable turns off). A step makes at most 44 platform calls, because the app's own requests share its 60-a-minute limit; the `pathao_places` job (every 5 minutes, idle when no refresh runs) finishes it. Progress is in the app's KV (`pathao-refresh`).

## Limits and gaps

- SSLCommerz's hash (`verify_sign`) is not checked: the validation API is the authority. EMI is not offered.
- Delivery receipts, balance checks and per-message status are not implemented.
- A courier's API address must be on its own host (`courier-api.pathao.com`, `courier-api-sandbox.pathao.com`, `portal.packzy.com`).
- One Pathao and one Steadfast account per store (the pack's settings).
- Webhook IP allowlists are not supported: a push needs its secret (Pathao's answer needs the secret; Steadfast's token falls back to the secret key).

## Testing

```sh
pnpm exec vitest run plugins/bangladesh apps/api/src/plugins/bangladesh-pack.e2e.test.ts apps/api/src/plugins/bangladesh-couriers.e2e.test.ts apps/api/src/plugins/bangladesh-couriers.outcome.d1.test.ts apps/api/src/plugins/bangladesh-sslcommerz.e2e.test.ts apps/api/src/plugins/bangladesh-bkash.e2e.test.ts
```

- `src/*.test.ts` run the app over the SDK harness with scripted gateway and service answers (bKash: `src/bkash/mock-bkash.ts`, its sandbox as seen on 26 December 2026). The cases script the gateway and service answers.
- `bangladesh-pack.e2e.test.ts` runs the bundled pack on the migrated schema. It covers activation with only the places, BDBulkSMS and FraudBD features on (only their ports and jobs are registered; an off feature's provider says which switch turns it on), the 11,550-place seed, a sign-in code sent from its references, a fraud check, a second activation and an uninstall.
- `bangladesh-couriers.e2e.test.ts` covers the couriers' fail-closed state before activation, the webhook URLs, Pathao's place ids and once-only bulk booking. `bangladesh-couriers.outcome.d1.test.ts` runs core's booking-outcome cases (lost answers, refusals, Steadfast's lookup) through the pack.
- `bangladesh-bkash.e2e.test.ts` takes an order through checkout, a bKash session, the return and the payment-event row (`webhook_events`: applied at once, retried by the scheduled drain) with only the bKash feature on.
- `bangladesh-sslcommerz.e2e.test.ts` covers SSLCommerz's fail-closed state before activation, a validated IPN credited once, a tampered IPN, a cancel return, and a refund.
