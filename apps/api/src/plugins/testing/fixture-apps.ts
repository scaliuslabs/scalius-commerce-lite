// Test-only apps (testing/apps/*): the platform's tests run them through the
// bundled loader, the sandbox loader and checkout. They never ship: no
// lockfile bundles them and the catalog does not list them (they are not in
// plugins/). A test adds them to the bundled registry with:
//
//   vi.mock("./bundled.gen", async (importOriginal) =>
//     (await import("./testing/fixture-apps")).withFixtureApps(await importOriginal()));
//
// - acme.hello: every surface (settings with secrets, objects, KV, events,
//   admin pages, cards, actions and widgets, public routes and the proxy,
//   cron, a signed webhook, a checkout function and head tags).
// - acme.wishlist: a proxy page, a product.updated handler and a dashboard
//   page.
// - acme.loyalty: checkout.discounts with a declared read and a commit.
// - acme.wholesale: B2B on declared reads (a hop, per-line records, custom
//   fields) at four points, and a commit of the hop's record.
// - acme.risk-guard: order risk as an order.created handler (ctx.orders).
// - acme.bulk-discount: checkout.discounts and cart.validate by quantity.
// - acme.order-tagger: an order card and actions through `ctx.api`.
// - acme.notes: checkout and customer-account blocks.
// - acme.builder: a store setup on the stable app API: batch creates, a
//   collection by handle, the theme template and section settings, a
//   published menu, a customer role and a background job with progress.
// - acme.members: customer roles (ctx.customers.roles, cart.customer.roles)
//   and a background job with a live progress page (ctx.jobs).
// - acme.marketplace: a multi-seller split kept from fulfilment and refund line facts.
// - acme.chat: a WhatsApp and Messenger channel (inbound pushes into the
//   inbox, staff replies out through `send`) and an acknowledgement posted
//   through the stable inbox operations.
// - acme.subscriptions: a purchase option, contracts from order.created, a
//   renewal cron (orders.create + payments.charge of the saved method) and a
//   test payment provider that vaults, charges off-session, captures and voids.
// - acme.delivery-slots: a checkout attribute picks a slot; cart.validate holds
//   a place in it with the order (a commit), so the last place goes to one order.
// - acme.fraud-screen: cart.validate reads the buyer's phone and email (its
//   contact scopes) and blocks flagged ones.
// - acme.personalise: a `file` line input (buyer uploads) and a printing fee
//   by cart.line_prices; reads its own files back with order_uploads.list.
// - acme.qa: product questions as public Objects, read per product by a
//   product.below component bound to the page's product.
// - acme.cart-recovery: checkout.abandoned, a wait, a fresh read of the
//   checkout and one consent-checked reminder with its recovery link.
// - acme.reviews: a reviews app on the stable app API: an idempotent import
//   (verified only on a delivered order line) and moderation under revision.
// - acme.affiliates: an affiliate app on the stable app API: a code discount
//   per affiliate, and a commission on the orders that redeemed it
//   (orders.list by discountCode).
// - acme.pos: a point of sale on the stable app API: its own sales channel,
//   cashiers from staff.list, and in-person sales (orders.create with
//   pointOfSale) paid by tenders and handed over at a shop's counter.
// - acme.rwanda: a pack for a country the store does not know (a wallet, a
//   courier, messages), to prove any country's app gets what ours gets.
// - acme.vouchers: one-use codes for a store discount (`claims`), marked used
//   in the order's own write and given back when the order ends.
//
// - acme.charges: checkout.charges as its settings name them (the charge tests).
// - acme.rentals: rent by date, a deposit now, dates that still move (orders.update_line_inputs).
// - acme.deposits, acme.deposits-strict: checkout.deposit as their settings name it (the deposit tests).
// - acme.cash-fee, acme.pay-discount: the examples that price by the payment method.
//
// - acme.returns, acme.sellers: the examples whose pages take files from a proven person.
//
// Each fingerprint is a fixed test value: an installation made from an entry
// matches the "deployed" code, and a test that changes it sees an update.

import { manifest as bulkDiscountManifest } from "./apps/bulk-discount/src/index";
import { manifest as helloManifest } from "./apps/hello/src/index";
import { manifest as loyaltyManifest } from "./apps/loyalty/src/index";
import { manifest as notesManifest } from "./apps/notes/src/index";
import { manifest as orderTaggerManifest } from "./apps/order-tagger/src/index";
import { manifest as wishlistManifest } from "./apps/wishlist/src/index";
import { manifest as wholesaleManifest } from "./apps/wholesale/src/index";
import { manifest as riskGuardManifest } from "./apps/risk-guard/src/index";
import { manifest as membersManifest } from "./apps/members/src/index";
import { manifest as builderManifest } from "./apps/builder/src/index";
import { manifest as marketplaceManifest } from "../../../../../packages/plugin-sdk/examples/marketplace/src/index";
import { manifest as subscriptionsManifest } from "./apps/subscriptions/src/index";
import { manifest as deliverySlotsManifest } from "../../../../../packages/plugin-sdk/examples/delivery-slots/src/index";
import { manifest as fraudScreenManifest } from "./apps/fraud-screen/src/index";
import { manifest as personaliseManifest } from "./apps/personalise/src/index";
import { manifest as chatManifest } from "../../../../../packages/plugin-sdk/examples/chat/src/index";
import { manifest as qaManifest } from "./apps/qa/src/index";
import { manifest as cartRecoveryManifest } from "../../../../../packages/plugin-sdk/examples/cart-recovery/src/index";
import { manifest as reviewsManifest } from "../../../../../packages/plugin-sdk/examples/reviews/src/index";
import { manifest as affiliatesManifest } from "./apps/affiliates/src/index";
import { manifest as posManifest } from "../../../../../packages/plugin-sdk/examples/pos/src/index";
import { manifest as rwandaManifest } from "../../../../../packages/plugin-sdk/examples/country/src/index";
import { manifest as vouchersManifest } from "./apps/vouchers/src/index";
import { manifest as chargesManifest } from "./apps/charges/src/index";
import { manifest as depositsManifest } from "./apps/deposits/src/index";
import { manifest as cashFeeManifest } from "../../../../../packages/plugin-sdk/examples/cash-fee/src/index";
import { manifest as rentalsManifest } from "../../../../../packages/plugin-sdk/examples/rentals/src/index";
import { manifest as payDiscountManifest } from "../../../../../packages/plugin-sdk/examples/pay-discount/src/index";
import { manifest as returnsManifest } from "../../../../../packages/plugin-sdk/examples/returns/src/index";
import { manifest as sellersManifest } from "../../../../../packages/plugin-sdk/examples/seller-portal/src/index";
import type { BundledPluginEntry } from "../loaders/bundled";

export const HELLO_BUNDLED: BundledPluginEntry = {
  version: helloManifest.version,
  sha256: "5a1e".repeat(16),
  load: () => import("./apps/hello/src/index"),
};

export const FIXTURE_APPS: Readonly<Record<string, BundledPluginEntry>> = {
  "acme.hello": HELLO_BUNDLED,
  "acme.wishlist": { version: wishlistManifest.version, sha256: "a15e".repeat(16), load: () => import("./apps/wishlist/src/index") },
  "acme.loyalty": { version: loyaltyManifest.version, sha256: "10a1".repeat(16), load: () => import("./apps/loyalty/src/index") },
  "acme.bulk-discount": { version: bulkDiscountManifest.version, sha256: "b01c".repeat(16), load: () => import("./apps/bulk-discount/src/index") },
  "acme.order-tagger": { version: orderTaggerManifest.version, sha256: "0da9".repeat(16), load: () => import("./apps/order-tagger/src/index") },
  "acme.notes": { version: notesManifest.version, sha256: "4073".repeat(16), load: () => import("./apps/notes/src/index") },
  "acme.wholesale": { version: wholesaleManifest.version, sha256: "b2b0".repeat(16), load: () => import("./apps/wholesale/src/index") },
  "acme.risk-guard": { version: riskGuardManifest.version, sha256: "715c".repeat(16), load: () => import("./apps/risk-guard/src/index") },
  "acme.members": { version: membersManifest.version, sha256: "3e3b".repeat(16), load: () => import("./apps/members/src/index") },
  "acme.builder": { version: builderManifest.version, sha256: "b11d".repeat(16), load: () => import("./apps/builder/src/index") },
  "acme.marketplace": { version: marketplaceManifest.version, sha256: "5e11".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/marketplace/src/index") },
  "acme.subscriptions": { version: subscriptionsManifest.version, sha256: "50b5".repeat(16), load: () => import("./apps/subscriptions/src/index") },
  "acme.delivery-slots": { version: deliverySlotsManifest.version, sha256: "d51a".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/delivery-slots/src/index") },
  "acme.fraud-screen": { version: fraudScreenManifest.version, sha256: "f7a0".repeat(16), load: () => import("./apps/fraud-screen/src/index") },
  "acme.personalise": { version: personaliseManifest.version, sha256: "f070".repeat(16), load: () => import("./apps/personalise/src/index") },
  "acme.chat": { version: chatManifest.version, sha256: "c4a7".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/chat/src/index") },
  "acme.qa": { version: qaManifest.version, sha256: "0a0a".repeat(16), load: () => import("./apps/qa/src/index") },
  "acme.cart-recovery": { version: cartRecoveryManifest.version, sha256: "ca27".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/cart-recovery/src/index") },
  "acme.reviews": { version: reviewsManifest.version, sha256: "4e71".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/reviews/src/index") },
  "acme.affiliates": { version: affiliatesManifest.version, sha256: "af11".repeat(16), load: () => import("./apps/affiliates/src/index") },
  "acme.pos": { version: posManifest.version, sha256: "9050".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/pos/src/index") },
  "acme.rwanda": { version: rwandaManifest.version, sha256: "42a0".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/country/src/index") },
  "acme.vouchers": { version: vouchersManifest.version, sha256: "70c4".repeat(16), load: () => import("./apps/vouchers/src/index") },
  "acme.charges": { version: chargesManifest.version, sha256: "c4a9".repeat(16), load: () => import("./apps/charges/src/index") },
  "acme.deposits": { version: depositsManifest.version, sha256: "de90".repeat(16), load: () => import("./apps/deposits/src/index") },
  "acme.deposits-strict": {
    version: depositsManifest.version, sha256: "de91".repeat(16),
    load: async () => { const { strict, strictManifest } = await import("./apps/deposits/src/index"); return { default: strict, manifest: strictManifest }; },
  },
  "acme.cash-fee": { version: cashFeeManifest.version, sha256: "ca5f".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/cash-fee/src/index") },
  "acme.rentals": { version: rentalsManifest.version, sha256: "4e47".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/rentals/src/index") },
  "acme.pay-discount": { version: payDiscountManifest.version, sha256: "9a7d".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/pay-discount/src/index") },
  "acme.returns": { version: returnsManifest.version, sha256: "4e70".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/returns/src/index") },
  "acme.sellers": { version: sellersManifest.version, sha256: "5e77".repeat(16), load: () => import("../../../../../packages/plugin-sdk/examples/seller-portal/src/index") },
};

/** The bundled registry with every fixture app added. */
export function withFixtureApps<T extends { BUNDLED_PLUGINS: Readonly<Record<string, BundledPluginEntry>> }>(module: T): T {
  return { ...module, BUNDLED_PLUGINS: { ...module.BUNDLED_PLUGINS, ...FIXTURE_APPS } };
}

/** The bundled registry with the reference app only (tests that count what is bundled). */
export function withHelloBundled<T extends { BUNDLED_PLUGINS: Readonly<Record<string, BundledPluginEntry>> }>(module: T): T {
  return { ...module, BUNDLED_PLUGINS: { ...module.BUNDLED_PLUGINS, "acme.hello": HELLO_BUNDLED } };
}
