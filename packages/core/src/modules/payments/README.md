# Payments

A gateway adapter speaks one provider's protocol. Everything else (session orchestration, webhook claim-once, payment application, refunds, reconciliation) is written once and never branches on a gateway id, or on whether a gateway is built in or an app's.

Payments act on orders through `order-kernel`, which holds the state machine, the shipment claim and the two locks this module's work takes on an order (hosted-payment setup and refund in flight). The order views that show payment and refund facts are `../orders`'.

## Gateways

Every gateway implements the shared payment port (`PAYMENT_PORT` in `@scalius/shared/plugins/providers`) through `PaymentGateway` in `gateways/port.ts`. The built-in gateway (Stripe) is an adapter file listed in `BUILT_IN_GATEWAYS`; app payment providers (`<plugin id>:<provider id>`) are built per request by the API (`apps/api/src/plugins/providers/payment.ts`) and run through the plugin host. Cash on delivery and the invoice (`net_terms`) are not gateways. How to add a built-in one: [ARCHITECTURE.md](../../../../../docs/ARCHITECTURE.md).

- `PaymentProviders` (`gateways/registry.ts`) is one request's catalog: lookups, labels, currency eligibility and the pre-commit amount checks. `BUILT_IN_PAYMENT_PROVIDERS` serves code that never meets an app id. `PaymentProvidersSource` loads app gateways only when a row or a saved method names one, so work on built-in gateways never reads the plugin tables.
- `gateways/identity.ts` says what a stored id means without loading any adapter. An app id stays online after the app is removed, so recovery and refunds fail closed instead of misclassifying.
- `gateways/testing.ts` is a complete test-only app gateway.

## Port rules

- Money crosses the port as integer minor units plus an ISO 4217 code.
- `readiness()` fails closed: missing, unreadable or placeholder credentials are not configured.
- `verifyWebhook` and `verifyReturn` authenticate before any state change. Callback fields are expectations, never authority.
- A hosted provider whose failed or cancelled return posts the merchant reference unsigned declares the form field (`returnCorrelationField`: SSLCommerz's `tran_id`); the platform releases the attempt it names without calling the app. A success return always goes through `verifyReturn`.
- A provider whose hosted page opens only once declares `pageOpensOnce` (bKash): each time the buyer chooses to pay, a new session opens and the one before takes no more money.
- A provider fact reached through a webhook and a buyer return yields the same `eventType` + `eventId`, so `webhook_events` claims it once.
- `refund()` validates inputs before any network call (a `ValidationError` is a terminal pre-dispatch failure). A `ProviderError` certain that the provider did nothing ends the attempt; any other error is an unknown outcome that reconciliation must resolve.
- **Amounts are never rounded.** `PaymentProviders.encodeAmount(methodId, amountMinor, currency)` is the one codec: it returns the wire amount and the rounding it would drop, and `amountIssue()` turns a non-zero rounding into a refusal before the order commits or the provider is called. A gateway declares its wire forms (`amountCodecs`; Stripe: ISK and UGX two-decimal; BHD, JOD, KWD, OMR and TND in tens; MGA whole units); cash on delivery uses its cash increment (whole taka in BDT). An adapter decodes what a provider reports with `decodeProviderAmount`; a value it cannot decode becomes `NaN`, which the kernel refuses.
- **Limits.** `gatewayAmountLimits(gateway, currency)` is the one source of a gateway's charge limits (Stripe's published minimums and eight-digit maximum; a currency without a published minimum has none), so a charge the provider would refuse is refused before the order commits.
- **Countries.** A method states the countries it serves (`countries`: `"any"`, the default, or ISO codes). Cash on delivery serves `["BD"]` (`COD_COUNTRIES`). `countryIssue()` judges the country the order is handed over in: the delivery country, or the store's own for a pickup or an order that ships nothing; an unknown store country fits only `"any"` methods. Staff orders skip it.

## Storage

`order_payments.payment_method` is the provider id. `provider_ref` is the provider's unique payment reference (Stripe PaymentIntent, SSLCommerz `val_id`); `UNIQUE(payment_method, provider_ref)` makes a replayed or racing confirmation credit an order at most once. `provider_secondary_ref` is the captured-transaction reference refunds use (Stripe charge, SSLCommerz `bank_tran_id`). Refund rows never carry a `provider_ref`.

**Settlement.** Every row records what reached the store: `settlement_currency`, `settlement_amount_minor`, `settlement_rate` (a decimal string), `exchange_adjustment_minor` and `settlement_provenance`.

- A confirmed payment whose event carries `settlement` is `reported` (`paymentSettlement()` in `@scalius/shared/money-chain`); the adjustment is the gain or loss against the order's locked `fx_rate` when it settled in the shop currency, else 0.
- Every other payment is `assumed`, a gift card in the order's currency included: it settles as presented (`presentedSettlement()`: same currency and amount, rate "1"). Equal numbers do not establish what a provider paid out. The built-in adapter reports none.
- A gift-card tender in another store currency is `reported` in the card's currency: its debit, at the locked rate. Refunds stay in the presentment currency.
- `settlement_fee_minor` is what the provider said it kept, in the settlement currency; null when it has not said. A later `confirmed` event of a payment already counted may bring it, once (`recordLateFee`).

## Flow

Entry points: `apps/api/src/routes/payment/` (session, hosted return, reconcile); the webhook route, where `claimAndApplyPaymentEvent` claims a `webhook_events` row holding the verified event; the apply after the response (retried by the cron's `payment_event_drain`); `processRefund` and the refund reconcilers.

- **A failed or cancelled event** ends one attempt and never touches stock. It applies only when its provider is the order's payment method, it names the order's newest session attempt, and the order is open and unpaid; any other is recorded as `*_ignored`. The order keeps its reservation for the buyer's retry until it is cancelled.
- **A confirmed payment** on an open order whose stock was released reserves it again first; when the units are gone the payment is still recorded and goes to manual reconciliation (`confirmed_stock_unavailable`, no automatic fulfilment).
- **A payment the provider flagged** (`review: { reason }`) still counts as paid. `payment-review.ts` holds the order in the payment's own batch, so nothing is handed over until staff release it.
- **A `refund_observed` event** first asks the provider for the transaction's refunds. An own refund it no longer lists as completed is reopened and checked at once, so its money counts as the store's again. When every refund it lists is already recorded the event is done; otherwise it waits for `reconcileExternalRefundWebhooks`, which imports refunds made in the provider's dashboard, but never while one of the order's own refunds is still settling (`local_refund_in_progress`).
- **A refund** fills the order's captures newest first, gift-card tenders last (`allocateRefundAcrossSources`). `listRefundSources()` says what each still refunds and how it settles (`provider`, `manual`, `gift_card`), so the dialog asks staff to confirm exactly the share paid back by hand. A source refunds only what the store still holds of it; a payment with an open dispute is no source.
- **Cash on delivery** is recorded in `cod.ts`; its refunds are confirmed manual settlements.
- **Turning a gateway off** stops checkout and new charges only. Refunds, captures, voids, lookups and callbacks need readable credentials (`canOperateExistingPayments`).
- **Paying a placed order online** (cash on delivery, an invoice, a deposit's rest): opening a session changes nothing. The order keeps its method until the money lands, and the landing batch switches it. A decline or an abandoned payment changes nothing.

## Disputes (chargebacks)

`disputes.ts`: one `payment_disputes` row per provider dispute on a captured payment, moved only through `DISPUTE_TRANSITIONS`. Withdrawn funds come off the order's paid amount through `deriveOrderPaymentState`. A provider that reports disputes declares the `disputes` capability and sends `dispute` events (Stripe: the five `charge.dispute.*` webhooks); staff record a chargeback by hand on any other gateway's payment. Each fact applies in one guarded batch with its timeline line and, for a new dispute, the staff notice `payment_disputed`. Stock and fulfilment are never touched.

## Saved methods, off-session charges, authorizations

Core runs no subscription logic; it gives apps the primitives (`payment_methods.*` and `payments.charge|capture|void` of the stable app API). A provider opts in with the capabilities `vault` (`chargeSavedMethod`, `deleteSavedMethod`) and `manualCapture` (`capture`, `void`). Built-in Stripe declares `vault` and `disputes`: it keeps cards, each as its Stripe customer and payment method, and looks a charge up before it repeats one.

- **Saved methods** (`customer_payment_methods`, `saved-payment-methods.ts`): the provider's opaque reference plus brand, last four digits, expiry and a label; never a card number or CVC, and the reference never leaves the store. A session asks to keep the method when the gateway vaults, the buyer is the order's account customer and a line carries a purchase option. The method is saved in the batch that applies the payment, for that customer only. Removing detaches at the provider first.
- **Ownership.** A method belongs to the app whose purchase option kept it (`owner_plugin_id`; options of two apps own nothing). `SavedMethodActor` decides reach: an app lists, charges and removes only its own (another's reads as not found), and captures or voids only what its own charges hold (`payment_session_attempts.app_id`). Staff reach every method and authorization; the buyer lists and removes their own.
- **Authorizations.** An `authorized` event records an `order_payments` row `authorized`: money held, nothing paid. An open checkout it holds is placed. The order then cannot be cancelled, switch gateway or take another charge. A capture's confirmed event (same provider reference) promotes the row; a void, or a verified `failed` or `cancelled` event naming the reference, marks it `cancelled`.
- **Commands** (`saved-method-charges.ts`) claim a `payment_session_attempts` row before the provider call; its per-order single-flight index is the hosted-payment lock. The charge key derives from the caller's Idempotency-Key and is the provider's too; a capture or void key is the authorization's own, so one hold is captured once whoever asks. Outcomes are recorded and replayed: `succeeded`, `authorized`, `pending` (a webhook follows), `declined` (422 `payment_declined`). No answer leaves the attempt `uncertain` (503 `payment_outcome_unknown`): the same request asks the provider again under the same key, and the order takes no other charge meanwhile.
- **Convergence** (`command-attempts.ts`): the batch that lands a payment closes the pending commands it names. Replays, new charges and the payment-event drain settle what the ledger already decided, look referenced payments up (`queryPayment`), and expire a command three days after its last answer.

## Deferred payment (net terms)

`@scalius/shared/payment-terms` is the vocabulary; `orders.payment_terms_days` and `orders.payment_due_at` hold placement plus days.

- The built-in invoice (`net_terms`) is enabled like cash on delivery in the `payment_methods` document, whose `netTerms` holds the merchant's net days (7, 15, 30 or 60) and who may use it: customer tags, segments, or an app's decision. An app's own deferred method is a payment provider with `flow: "deferred"` and `dueInDays`.
- Eligibility (`checkout/payment-terms.ts`): never a guest; the invoice for a signed-in customer the settings name; with "apps decide" it is `gated` in `checkout.payment_methods` until an app answers `{ op: "allow" }` (fail closed). The tax quote offers it and placement checks it again; a deferred order without terms is refused.
- A deferred order commits `pending` and `unpaid` with its stock reserved, no COD tracking, no advance deposit and no rider cash. It may be marked delivered before it is paid, and completes once paid.
- `recordOrderPayment()` (`recorded-payment.ts`) records money received by hand on any open order that owes it (`payment_method` `manual`), in one guarded batch with the cash record, deposit plan and pay links, idempotent by the caller's key. An open payment attempt refuses it (409 `payment_in_progress`) unless the caller sends `allowOpenAttempt`, which cancels those sessions in the same batch. It emits `payment.updated`, a full payment `order.paid`. Its refund is a manual settlement.
- Overdue: `overdueOrderCondition()` (orders) is the one condition of the orders list view, the stable list's `overdue=true` and Home's to-do. It repeats the WHERE of the partial index `orders_payment_due_idx`: change both together.
