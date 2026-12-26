# Examples

Complete apps built only on `@scalius/plugin-sdk`, each with its tests. They ship with the package, so an app finds them in `node_modules/@scalius/plugin-sdk/examples`. Copy the `src/` of the closest one into an app you scaffolded with `pnpm plugin create`, then rename its id.

| Example | What it shows |
| --- | --- |
| [`pos`](pos/src/index.ts) | A point of sale on the stable app API: its own sales channel and the counters it sells from (`inventory_locations.list` by `salesChannelId`), cashiers from `staff.list`, a quote before taking money (`orders.quote`), and an in-person sale with `orders.create` and `pointOfSale`, keyed by the till's sale id so a retry sells nothing twice and checked against the quoted total. Its till is a full screen (`src/screens/till.ts`): it scans, prints, and keeps ringing up sales while the connection is down; its test runs it with `createScreenTestHarness`. A seller away from the counter signs in the app's own phone (`src/device/phone.ts`) by a code a staff member allows, and sells from it as that person; its test runs it with `createDeviceTestHarness`. |
| [`reviews`](reviews/src/index.ts) | A review import (`reviews.create`, verified only on a delivered order line, idempotent by the source's own review key) and moderation under each review's revision. |
| [`cart-recovery`](cart-recovery/src/index.ts) | `checkout.abandoned`, a wait in a cron, a fresh `abandoned_checkouts.get` and one marketing email that goes only to a subscribed buyer. Its test covers a buyer who is not subscribed. |
| [`delivery-slots`](delivery-slots/src/index.ts) | Dated slots: a Buyer UI extension offers the days and windows still open (a list read from the run's clock, `now`), `cart.validate` reads the chosen slot by a composite key (day and window) and holds a place (`commit`). Its test races two checkouts for the last place with `harness.commit`. |
| [`pixel`](pixel/src/index.ts) | A pixel (`src/pixel.ts`) that sends buyer events to a collector after marketing consent. Its test runs it with `createPixelTestHarness` and `fixtures.buyerEvent`, including events whose money is null. |
| [`chat`](chat/src/index.ts) | A provider: `definePlugin({ providers: { channels: defineMessagingProvider(…) } })` carries WhatsApp, Messenger and a channel of its own (LINE, `customChannels`) into the store's inbox and sends staff replies back, with `conversations.*` on the stable app API. Its storefront part is a chat button over the page (`float.button`): a link without JavaScript, a panel in the same box with it. |
| [`marketplace`](marketplace/src/index.ts) | A multi-seller marketplace: each seller's share from the fulfilment and refund line facts, paid once per settlement round, one seller a job step, through its own payout provider (`definePayoutProvider`, `payouts.create`), and a refunded share clawed back with `payouts.reverse`. |
| [`country`](country/src/index.ts) | An app for one country (Rwanda): `countries` puts it in the setup guide of a shop there, a payment provider with its own mark and words at checkout, a courier, an SMS provider, and all of it in a second language (`translations.fr`). |
| [`cash-fee`](cash-fee/src/index.ts) | A charge of the order: a fee when cash is collected at the door (`checkout.charges`, `uses: ["paymentMethod"]`), a row of its own on every page and document. |
| [`pay-discount`](pay-discount/src/index.ts) | Less for one way to pay: `checkout.discounts` reading `cart.paymentMethod`. |

Run their tests from a Scalius checkout with `pnpm exec vitest run packages/plugin-sdk/examples`.
