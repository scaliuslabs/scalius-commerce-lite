# Bangladesh pack (`scalius.bangladesh`)

A first-party app with what a store in Bangladesh needs and a store elsewhere does not, for the merchants who set it up and the contributors who change it. It uses only the public [plugin contract](../../packages/plugin-sdk/README.md); core has no Bangladesh payment gateway, courier, SMS gateway, fraud checker or place list of its own.

Every service is a [feature](../../packages/plugin-sdk/docs/apps.md) that starts off and asks for its own access when it is turned on.

| Part | What it gives | Features | Code |
|------|---------------|----------|------|
| Payments | bKash (Tokenized Checkout V2) and SSLCommerz (cards, mobile wallets such as Nagad, internet banking) as hosted payment providers | `bkash`, `sslcommerz` | `src/bkash/`, `src/sslcommerz.ts` |
| Couriers | Pathao and Steadfast: booking, tracking, tracking pushes, Steadfast's lookup by order number | `pathao`, `steadfast` | `src/couriers.ts` |
| SMS | SMS.net.bd, BDBulkSMS (GreenWeb), MIM SMS | `smsnetbd`, `bdbulksms`, `mimsms` | `src/sms.ts` |
| Fraud checks | FraudBD, eCourier Fraud Alert and the fraudchecker.link API as courier-history providers, for Bangladesh buyers only | `fraudbd`, `ecourier`, `fraudchecker` | `src/fraud.ts` |
| Places | The City, Thana and Area list: 66 cities, 1,258 thanas, 10,226 areas (recommended during setup); Refresh from Pathao belongs to `pathao` | `places` | `src/places.ts`, `src/pathao-places.ts`, [`places/`](places/README.md) |

A provider is in the pack only while anybody can read its API documentation: the code follows that document. RedX joins when it publishes one. Nagad has none, so take it through SSLCommerz, whose page offers it.

## Install

- **Bundled** (any capacity): `pnpm plugin add plugins/bangladesh`, then deploy. `scalius.plugins.json` already lists it, so a deployment of this repository has it.
- **Sandboxed** (standard capacity only): `pnpm plugin build` writes `dist/plugin.js` (about 2.4 MiB with the places) and `dist/assets/`. Upload the built package ZIP in Apps, or install it from a registry the merchant adds. There is no official registry yet.

A store that picks Bangladesh in the new-store setup sees the pack next: **Activate**, its features with **Places** ticked, then the two delivery charges. [Store setup](../../docs/STORE-DEFAULTS.md) has the whole starting state. **Add delivery charges** waits until the first cities and thanas are loaded, because Inside Dhaka is the Dhaka city.

## Turn on features

1. A Super Admin selects **Review and activate** in Apps. The pack asks for nothing at this step, and nothing runs yet.
2. On the app's page, each switch under **Features** opens a consent dialog with that feature's access only (`bkash`: payments and the two bKash hosts; `places`: `write_places`, which adds and updates places and cannot delete one). A Super Admin approves it.
3. Enter the service's keys on its page in the pack, under its switch. The **Set up** links in Settings → Payments, Shipping → Couriers, Notifications, and Apps and integrations lead there.

- Turning a feature off needs no approval. Its access, provider, routes and jobs stop at once; its saved keys stay.
- A payment feature joins checkout's payment methods, after the ones already there, and checkout offers it as soon as its keys are saved. Reorder or hide it in Settings → Payments; a hidden one comes back only when its feature is turned off and on again.
- When no SMS service is chosen, the first SMS provider whose keys are saved becomes the notification SMS service.
- A service says "Ready" only while checkout offers it or notifications send through it, and otherwise why not ("Hidden at checkout", "Not used for sending").

## Settings

Secrets are sealed with `CREDENTIAL_ENCRYPTION_KEY` and never shown again. Each provider names the settings it needs, so a missing key of one never stops another.

| Provider | Settings it needs |
|----------|-------------------|
| SMS.net.bd | API key (sender ID is optional) |
| BDBulkSMS | Token |
| MIM SMS | Username (email), API key, sender name |
| FraudBD | API URL, API key |
| eCourier Fraud Alert | API URL, API key, API secret, user ID |
| FraudChecker (custom API) | API URL, API key |
| SSLCommerz | Environment, store ID, store password |
| bKash | Environment, app key, app secret, username, password |
| Pathao | API address, API token, store ID; a live key also needs its refresh token, and tracking pushes a webhook secret. Booking defaults: delivery type, item type, weight in kg |
| Steadfast | API address, API key, secret key; optionally a webhook token (empty: the secret key) |

- bKash and SSLCommerz start on their sandbox, Pathao on `https://courier-api-sandbox.pathao.com` (live: `https://courier-api.pathao.com`). FraudBD has a sandbox at `https://fraudbd.com/api/sandbox/check-courier-info`, with a key on its document page. The others publish no test system. A URL must be https on the service's own host.
- SSLCommerz, bKash, Pathao and Steadfast read "Set up (not tested)" until **Test connection** passes with the current keys; saving a key resets it. A test runs only when the merchant asks.
- A save refuses an obvious placeholder ("test", "your api key", "123456").
- One account per service and store.

## Sending SMS

- Documents: SMS.net.bd [sms.bd/api](https://sms.bd/api), BDBulkSMS [bdbulksms.com](https://bdbulksms.com/bd-bulk-sms-api.php), MIM SMS API v2 [openapi.yaml](https://www.mimsms.com/files/openapi.yaml).
- MIM SMS takes calls only from an IP address and domain listed in its panel (Utility, Developer). A Worker has no fixed address, so ask MIM SMS before relying on it.
- A refusal is `declined` for that one message, `misconfigured` for the store's account (key, sender), so its messages wait, or `retryable`. SMS.net.bd documents a code for each; the others say it only in words, which `src/sms-diagnostics.ts` reads.
- After a timeout or a network failure the platform never sends that message again: none of these gateways dedupes on a key.
- Answers keep no phone number, email address or credential, and the app logs no request or response.
- Delivery receipts, balance checks and per-message status are not implemented.

## SSLCommerz

- BDT only, 10 to 500,000 taka. EMI is not offered.
- SSLCommerz signs neither its IPN nor the buyer's return, so a payment counts only after its validation API answers for the `val_id` and agrees on transaction, order and payment type. Its hash (`verify_sign`) is not checked.
- **Live refunds need a registered IP address, and a Worker has none.** This holds for the refund query too, and **Test connection** cannot show it. Refund live payments in SSLCommerz's merchant panel; the store does not see a refund made there.
- An accepted refund is only initiated: it stays pending until the refund query says `refunded`. `failed` is a certain refusal. A lost answer is kept for reconciliation and never sent again.
- `amount` is what the buyer paid. `store_amount`, after commission, is reported as the settlement, with the difference as the fee.
- Addresses: IPN `/api/v1/webhooks/scalius.bangladesh:sslcommerz`, returns `/api/v1/payment/scalius.bangladesh:sslcommerz/{success,fail,cancel}`.

## bKash

- [Tokenized Checkout V2 without agreement](https://developer.bka.sh/docs/tokenized-without-agreement). Where the documents contradict each other or the sandbox, `src/bkash/client.ts` says what was seen, and `src/bkash/mock-bkash.ts` answers as the sandbox did on 26 December 2026.
- bKash's page opens only once, so each time the buyer chooses to pay there is a new attempt, and the one before takes no money.
- On the return the pack asks bKash first, and executes the payment (the call that takes the money) only when bKash says the buyer finished it and nobody executed it: an Execute sent earlier would end the payment. One without an answer is asked about, never repeated while it may still be running; until then (35 seconds) no second page opens for the order.
- **Two sign-ins an hour.** bKash blocks a store for an hour after a third. All runs share one token (`src/bkash/token.ts`) and never ask a third time; trying another password for the same app key counts too, and the message says how many minutes to wait. Another website with the same keys spends the same two: it needs keys of its own.
- **Refunds:** at most 10 for a payment, within 60 days, and never the part a bKash coupon paid. Each is sent at most once per idempotency key. After a lost answer bKash's own list is read: a refund it does not show after ten minutes was not made, unless a row could be it; then staff compare it in the merchant portal.
- **No webhook.** bKash's notice (IPN) tells only of completed payments, and one completes only when the pack executes it, so a buyer who closes the page has paid nothing. A webhook would need the listener URL registered by bKash's support for each merchant, `sns.<region>.amazonaws.com` as an allowed host, Amazon SNS's signature check with the key read out of its X.509 certificate, and a lookup by invoice number, since the notice names no paymentId and also tells of QR, app and USSD payments to the same wallet.

## Couriers

- **Pathao's key** (API V2.0) is made in its merchant panel (Developer's API, API V2.0, API Keys) with Create orders, Check delivery prices, View stores, View orders and Find locations ticked. The API token ends within about an hour and the refresh token answers a new pair once, so the pack renews the pair itself. A key used by another store or site is spent there.
- The hourly `pathao_key` job renews an unused pair about weekly (it dies after about 30 days) and tells staff when Pathao refused the key twice. The repair is always the same: make a new key and save both tokens.
- Pathao books by its own city, zone and area ids, which the places carry, so the platform refuses a booking without a city or zone before it writes anything. Cash on delivery must be whole taka; weight is in kg. A booking Pathao marks incomplete reads "the city and zone were not found" until the parcel moves on.
- Steadfast takes the full address as text and cash in taka with paisa. It takes an invoice once, so each later booking of an order has its own ID (`<order id>-<code>`), by which a lost booking answer is found again.
- A name over 100 characters, or an address over 220 (Pathao) or 250 (Steadfast, with area and city), is refused before booking and says what to shorten. It is never cut: the end of an address is where the parcel goes.
- Only an explicit rejection (HTTP 400, 401, 403, 404, 422) is a certain refusal. Any other booking without an answer is kept for reconciliation and never booked twice. Pathao's 401 renews the key and sends the booking once more.
- Shipment details keep no buyer name, phone or address.

Enter the tracking address in the courier's portal. IP allowlists are not supported, so a push needs its secret:

| Courier | Address | Proof |
| --- | --- | --- |
| Pathao | `/api/v1/webhooks/couriers/scalius.bangladesh:pathao` | The webhook secret in `X-PATHAO-Signature`; without a saved secret the answer is 503 |
| Steadfast | `/api/v1/webhooks/couriers/scalius.bangladesh:steadfast` | `Authorization: Bearer <webhook token or secret key>` |

A push that names another order's consignment is refused.

## Fraud checks

- Documents: [FraudBD](https://fraudbd.com/api-documentation), [eCourier Merchant API v5.5, 2.5](https://ecourier.com.bd/wp-content/uploads/eCourier_Merchant_API_Document_General_v5.5.pdf); FraudChecker's is the API page of its panel. Only their documented answers are read; anything else is an error, never a clean customer.
- The risk is the worse of what the service says and what the counted parcels show: half cancelled is high, a fifth is medium. A customer the service does not know is unknown.
- FraudChecker documents one form, a GET with the API key in the address. The app never logs or quotes that address.
- An error never carries the service's body or the buyer's phone. A check has 10 seconds.

## Places

- Turning `places` on starts the `load_places` job, which loads the dataset in small resumable steps. The **Bangladesh places** page (Settings) shows its progress, and **Load places now** when none runs. The hourly `places_sync` starts a new load after a failure or when an update brings a newer dataset.
- Loading again changes nothing. [docs/PLACES.md](../../docs/PLACES.md) says how a place is matched and what a merchant's own changes keep.
- **Uninstall never deletes a place**, with or without the app's data: zones, tax regions and addresses point at them.
- **Refresh from Pathao** reads Pathao's live cities, thanas and areas with the Pathao keys and imports them; only what Pathao marks unusable turns off. It needs about 1,300 calls and makes at most 44 a step, because the app's requests share a limit of 60 a minute. The `pathao_places` job takes the next step whenever the store runs its app schedules, every 15 to 20 minutes, so a whole refresh takes hours; **Continue now** takes a step at once.
