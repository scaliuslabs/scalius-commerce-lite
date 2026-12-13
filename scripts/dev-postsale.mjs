#!/usr/bin/env node
/**
 * Local post-sale smoke helper.
 *
 * This script is intentionally local-only. It seeds a tiny checkout-ready
 * catalog in disposable Wrangler D1 state, then exercises the real public
 * cart/order/receipt routes without mutating production data.
 */

import { execFileSync, spawn } from "child_process";
import { readFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { devOrigins, exportDevPorts, readStackPorts } from "./dev-ports.mjs";
import { runStorefrontContextCheckout } from "../packages/shared/src/storefront-context-checkout.ts";
import {
  assertSafeLocalMutationUrl,
  assertStringOptions,
  parseOptions,
  resolveLocalStatePath,
  resolvePnpmExecutable,
  trimTrailingSlash,
} from "./dev-local-utils.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const apiDir = resolve(root, "apps", "api");
const pnpmExecutable = resolvePnpmExecutable();
const validCommands = new Set(["seed", "checkout-smoke", "load", "otp-smoke", "payment-readiness", "help"]);

/**
 * The smoke's delivery places come from the Bangladesh dataset
 * (plugins/bangladesh/places), loaded through the place import: Dhaka, Mirpur 10 and
 * Sector 10. The ids are the dataset's legacy ids, which a fresh store gets;
 * `resolveFixturePlaces()` reads the real ids by key after the import.
 */
export const FIXTURE_PLACE_KEYS = {
  cityId: "pathao:city:1",
  zoneId: "pathao:zone:19",
  areaId: "pathao:area:23973",
};

const fixture = {
  cityId: "nntq06qxtlwr8g6a5bjzdxc2",
  zoneId: "rjof19xr3o3p09gnb3pz0uwm",
  areaId: "hunpbkhnihodlxlar9tatoip",
  shippingMethodId: "ops006_shipping_standard",
  categoryId: "ops006_category",
  productId: "ops006_product",
  variantId: "ops006_variant_default",
  productName: "OPS006 Local Smoke Product",
  variantSku: "OPS006-SMOKE-SIMPLE",
  price: 1200,
  shippingCharge: 80,
  partialPaymentAmount: 150,
};

// SSLCommerz is a provider of the Bangladesh pack (`scalius.bangladesh`), so
// its session route takes the qualified id. With the pack not installed in the
// local store, the qualified id is an unknown gateway (400); with it installed
// but unset up, 503.
const bangladeshSslcommerzId = "scalius.bangladesh:sslcommerz";
export const paymentReadinessGateways = [
  {
    gateway: "stripe",
    slug: "stripe",
    orderId: "ops006_order_stripe",
    token: "chk_ops006_stripe",
    path: "/api/v1/payment/stripe/session",
    expectedStatuses: [503],
  },
  {
    gateway: bangladeshSslcommerzId,
    slug: "bd_sslcommerz",
    orderId: "ops006_order_bd_sslcommerz",
    token: "chk_ops006_bd_sslcommerz",
    path: `/api/v1/payment/${encodeURIComponent(bangladeshSslcommerzId)}/session`,
    expectedStatuses: [400, 503],
  },
];

const defaults = {
  apiBaseUrl: process.env.LOCAL_API_BASE_URL || devOrigins(readStackPorts()).apiUrl,
  wranglerState: resolveLocalStatePath(root, process.env.SCALIUS_WRANGLER_STATE),
  orders: 25,
  concurrency: 5,
};

const receiptTokenHeader = "X-Receipt-Token";
const quoteFingerprintPattern = /^taxq_[A-Za-z0-9_-]{22}$/;
const mailpitMessagesUrl = "http://127.0.0.1:8025/api/v1/messages";

let migrationsApplied = false;

export function getPostsaleConfig(rawArgs = process.argv.slice(2), env = process.env) {
  if (rawArgs[0] === "help" || rawArgs.includes("--help") || rawArgs.includes("-h")) {
    return { command: "help" };
  }

  const positionalCommand = rawArgs[0] && !rawArgs[0].startsWith("--") ? rawArgs[0] : undefined;
  const command = positionalCommand || "checkout-smoke";
  const options = parseOptions(positionalCommand ? rawArgs.slice(1) : rawArgs);

  if (!validCommands.has(command)) {
    throw new Error(`Unknown command: ${command}`);
  }

  assertStringOptions(options, [
    "api",
    "state",
    "orders",
    "concurrency",
    "payment",
    "target",
  ]);

  const wranglerState = resolveLocalStatePath(root, options.state || env.SCALIUS_WRANGLER_STATE || defaults.wranglerState);
  // The stack on that state: its recorded ports unless SCALIUS_DEV_*_PORT says otherwise.
  const ports = readStackPorts({ env, state: wranglerState });
  const origins = devOrigins(ports);
  const apiBaseUrl = trimTrailingSlash(options.api || env.LOCAL_API_BASE_URL || origins.apiUrl);
  const target = options.target || "local";
  if (target !== "local") {
    throw new Error("Post-sale mutation smokes are local-only until an explicit staging test-store policy is wired.");
  }

  assertSafeLocalMutationUrl(apiBaseUrl);

  const orders = parsePositiveInteger(options.orders, defaults.orders, "--orders");
  const concurrency = parsePositiveInteger(options.concurrency, defaults.concurrency, "--concurrency");
  const paymentMethod = options.payment || "cod";
  if (paymentMethod !== "cod") {
    throw new Error("Local post-sale mutation smokes support COD only. Online gateways require staging sandbox policy.");
  }

  return {
    command,
    apiBaseUrl,
    wranglerState,
    ports,
    storefrontUrl: origins.storefrontUrl,
    noStart: Boolean(options["no-start"]),
    skipMigrations: Boolean(options["skip-migrations"] || options["no-migrate"]),
    skipSeed: Boolean(options["skip-seed"]),
    skipSupport: Boolean(options["skip-support"]),
    json: Boolean(options.json),
    orders,
    concurrency,
    paymentMethod,
  };
}

export function buildFixtureSql({ storefrontUrl = devOrigins().storefrontUrl } = {}) {
  return [
    ...otpFixtureStatements({ storefrontUrl }),
    patchSettingsDocument("currency", { currencyCode: "BDT", currencySymbol: "৳" }),
    patchSettingsDocument("payment_methods", { enabledMethods: ["cod"], defaultMethod: "cod" }),
    // A delivery rate belongs to a shipping zone (0114): the fixture city's.
    `INSERT INTO delivery_zones (id, name) VALUES ('dz_ops006', 'OPS006 smoke zone') ON CONFLICT(id) DO NOTHING`,
    `INSERT INTO delivery_zone_locations (location_id, zone_id) VALUES (${sqlString(fixture.cityId)}, 'dz_ops006')
    ON CONFLICT(location_id) DO UPDATE SET zone_id = excluded.zone_id`,
    `INSERT INTO shipping_methods (
      id, name, fee_minor, description, is_active, sort_order, zone_id, created_at, updated_at, deleted_at
    ) VALUES (
      ${sqlString(fixture.shippingMethodId)}, 'OPS006 Standard Delivery', ${fixture.shippingCharge * 100},
      'Disposable local smoke shipping method', 1, 1, 'dz_ops006', unixepoch(), unixepoch(), NULL
    )
    ON CONFLICT(id) DO UPDATE SET
      fee_minor = excluded.fee_minor,
      description = excluded.description,
      is_active = 1,
      sort_order = excluded.sort_order,
      zone_id = excluded.zone_id,
      deleted_at = NULL,
      updated_at = unixepoch()`,
    `INSERT INTO categories (
      id, name, slug, description, created_at, updated_at, deleted_at
    ) VALUES (
      ${sqlString(fixture.categoryId)}, 'OPS006 Smoke Category', 'ops006-smoke-category',
      'Disposable local smoke category', unixepoch(), unixepoch(), NULL
    )
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      slug = excluded.slug,
      description = excluded.description,
      deleted_at = NULL,
      updated_at = unixepoch()`,
    `INSERT INTO products (
      id, name, description, price_minor, category_id, slug, meta_title, meta_description,
      created_at, updated_at, deleted_at, is_active, discount_bps,
      discount_type, discount_amount_minor, free_delivery
    ) VALUES (
      ${sqlString(fixture.productId)}, ${sqlString(fixture.productName)},
      'Disposable local smoke product. Safe to recreate.', ${fixture.price * 100},
      ${sqlString(fixture.categoryId)}, 'ops006-smoke-product',
      'OPS006 Smoke Product', 'Disposable local smoke product',
      unixepoch(), unixepoch(), NULL, 1, 0, 'percentage', 0, 0
    )
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      price_minor = excluded.price_minor,
      category_id = excluded.category_id,
      slug = excluded.slug,
      meta_title = excluded.meta_title,
      meta_description = excluded.meta_description,
      deleted_at = NULL,
      is_active = 1,
      discount_bps = 0,
      discount_type = 'percentage',
      discount_amount_minor = 0,
      free_delivery = 0,
      updated_at = unixepoch()`,
    `INSERT INTO product_variants (
      id, product_id, option_combination_key, weight, sku, price_minor, stock, reserved_stock,
      preorder_stock, is_default, track_inventory, version, stock_version,
      low_stock_threshold, allow_preorder, preorder_date, preorder_message,
      allow_backorder, backorder_limit, discount_bps, discount_type,
      discount_amount_minor, barcode, barcode_type, created_at, updated_at, deleted_at
    ) VALUES (
      ${sqlString(fixture.variantId)}, ${sqlString(fixture.productId)}, NULL, NULL,
      ${sqlString(fixture.variantSku)}, ${fixture.price * 100}, 0, 0, 0, 1, 0, 1, 1,
      NULL, 0, NULL, NULL, 0, 0, 0, 'percentage', 0, NULL, NULL,
      unixepoch(), unixepoch(), NULL
    )
    ON CONFLICT(id) DO UPDATE SET
      product_id = excluded.product_id,
      option_combination_key = NULL,
      weight = NULL,
      sku = excluded.sku,
      price_minor = excluded.price_minor,
      stock = 0,
      reserved_stock = 0,
      preorder_stock = 0,
      is_default = 1,
      track_inventory = 0,
      deleted_at = NULL,
      discount_bps = 0,
      discount_type = 'percentage',
      discount_amount_minor = 0,
      updated_at = unixepoch()`,
  ].map((statement) => compactSql(statement)).join("; ");
}

export function buildOtpFixtureSql({ storefrontUrl = devOrigins().storefrontUrl } = {}) {
  return otpFixtureStatements({ storefrontUrl }).map((statement) => compactSql(statement)).join("; ");
}

function otpFixtureStatements({ storefrontUrl }) {
  const customerAuthPolicy = {
    otpChannels: ["email"],
    requiredContactFields: ["phone"],
    optionalContactFields: [],
    defaultOtpChannel: "email",
  };

  return [
    // Background mail links need a stored storefront URL; a stack's own (scripts/dev.sh) stays.
    fillUnsetSettingsFields("platform", { storefrontUrl }),
    patchSettingsDocument("checkout", {
      guestCheckoutEnabled: true,
      checkoutMode: "all",
      partialPaymentEnabled: false,
      partialPaymentAmount: 0,
    }),
    patchSettingsDocument("customer_auth", { authVerificationMethod: "email", policy: customerAuthPolicy }),
    patchSettingsDocument("email", { provider: "cloudflare", sender: "noreply@local.scalius.test" }),
    patchSettingsDocument("customer_countries", { allowedCountries: ["BD"], allowedCountriesMode: "include" }),
  ];
}

export function buildCheckoutPayload({ sequence = 1, checkoutRequestId } = {}) {
  const suffix = String(sequence).padStart(6, "0");
  const phone = `+88017${String(10000000 + sequence).slice(-8)}`;
  return {
    checkoutRequestId: checkoutRequestId || `ops006_${Date.now()}_${suffix}`,
    customerName: `OPS006 Buyer ${suffix}`,
    customerPhone: phone,
    customerEmail: `ops006+${suffix}@example.com`,
    shippingAddress: `House ${sequence}, Road 10, Mirpur DOHS, Dhaka`,
    city: fixture.cityId,
    zone: fixture.zoneId,
    area: fixture.areaId,
    notes: "Disposable local post-sale smoke order.",
    items: [
      {
        cartKey: `ops006:${sequence}`,
        productId: fixture.productId,
        variantId: fixture.variantId,
        quantity: 1,
        price: fixture.price,
        productName: fixture.productName,
        variantLabel: null,
      },
    ],
    discountCodes: [],
    shippingCharge: fixture.shippingCharge,
    shippingMethodId: fixture.shippingMethodId,
    paymentMethod: "cod",
    inventoryPool: "regular",
  };
}

export function buildCartValidationPayload(orderPayload) {
  return {
    items: orderPayload.items,
    inventoryPool: orderPayload.inventoryPool,
    city: orderPayload.city,
    zone: orderPayload.zone,
    area: orderPayload.area,
    shippingMethodId: orderPayload.shippingMethodId,
  };
}

export function buildTaxQuotePayload(orderPayload) {
  return {
    ...buildCartValidationPayload(orderPayload),
    discountCodes: orderPayload.discountCodes,
    customerPhone: orderPayload.customerPhone,
  };
}

export function attachAuthoritativeQuote(orderPayload, responseBody) {
  const quoteFingerprint = unwrapData(responseBody)?.quoteFingerprint;
  assertCondition(
    quoteFingerprintPattern.test(quoteFingerprint ?? ""),
    "Tax quote did not return a valid quote fingerprint.",
  );
  return { ...orderPayload, expectedQuoteFingerprint: quoteFingerprint };
}

export function readMailpitMessageCount(responseBody) {
  const count = responseBody?.total;
  assertCondition(
    Number.isSafeInteger(count) && count >= 0,
    "Mailpit did not return a valid message count.",
  );
  return count;
}

export function buildReceiptLookupRequest(orderId, receiptToken) {
  return {
    path: `/api/v1/orders/receipt/${encodeURIComponent(orderId)}`,
    headers: { [receiptTokenHeader]: receiptToken },
  };
}

export async function runCommand(config) {
  if (config.command === "help") {
    printHelp();
    return null;
  }
  if (config.command === "seed") {
    return seedFixture(config);
  }
  if (!config.skipSeed) {
    if (config.command === "otp-smoke") seedOtpFixture(config);
    else seedFixture(config);
  } else if (config.command !== "otp-smoke") {
    resolveFixturePlaces(config);
  }
  return withApi(config, async () => {
    if (config.command === "checkout-smoke") return runCheckoutSmoke(config);
    if (config.command === "load") return runLoadSmoke(config);
    if (config.command === "otp-smoke") return runOtpSmoke(config);
    if (config.command === "payment-readiness") return runPaymentReadinessSmoke(config);
    throw new Error(`Unknown command: ${config.command}`);
  });
}

function printHelp() {
  console.log(`
Local post-sale smoke helper

Commands:
  help             Show this help without touching local state
  seed             Seed the local D1 checkout fixture only
  checkout-smoke   Seed, create a COD order, replay it, verify receipt, submit support request
  load             Seed, create bounded concurrent COD orders, print latency/status summary
  otp-smoke        Seed only auth settings, then prove queued email delivery in Mailpit
  payment-readiness
                   Seed committed local online orders and verify unconfigured gateways fail closed

Options:
  --help, -h           Show this help without touching local state
  --api <url>          Local API origin (default: ${defaults.apiBaseUrl})
  --state <path>       Wrangler local state path; relative paths resolve from repo root
  --orders <n>         Number of disposable orders for load mode (default: ${defaults.orders})
  --concurrency <n>    Load-mode concurrency (default: ${defaults.concurrency})
  --payment cod        COD only for local mutation smokes
  --skip-seed          Do not refresh the local fixture before smoke requests
  --skip-support       Do not submit receipt support request in checkout-smoke
  --no-start           Require API to already be running
  --skip-migrations    Do not apply local D1 migrations before seeding/starting
  --json               Print JSON result for smoke commands

Safety:
  Mutating smokes are loopback-local only. Production smokes must stay read-only.
`);
}

function seedFixture(config) {
  ensureLocalMigrations(config);
  importDevPlaces(config);
  resolveFixturePlaces(config);
  runD1Execute(config, buildFixtureSql(config));
  const row = readD1FirstRow(config, fixtureStatusSql());
  const result = {
    seeded: true,
    productId: fixture.productId,
    variantId: fixture.variantId,
    shippingMethodId: fixture.shippingMethodId,
    cityId: fixture.cityId,
    zoneId: fixture.zoneId,
    areaId: fixture.areaId,
    fixtureCounts: row,
  };
  printResult(config, result, "Local post-sale fixture seeded.");
  return result;
}

function seedOtpFixture(config) {
  ensureLocalMigrations(config);
  runD1Execute(config, buildOtpFixtureSql(config));
}

export function buildPaymentReadinessFixtureSql() {
  const orderIds = paymentReadinessGateways.map((item) => sqlString(item.orderId)).join(", ");
  const onlineMethods = ["stripe", bangladeshSslcommerzId, "cod"];

  return [
    `DELETE FROM payment_session_attempts WHERE order_id IN (${orderIds})`,
    `DELETE FROM payment_plans WHERE order_id IN (${orderIds})`,
    `DELETE FROM order_payments WHERE order_id IN (${orderIds})`,
    `DELETE FROM order_items WHERE order_id IN (${orderIds})`,
    `DELETE FROM checkout_attempts WHERE order_id IN (${orderIds})`,
    `DELETE FROM orders WHERE id IN (${orderIds})`,
    `DELETE FROM settings WHERE category = 'stripe'`,
    patchSettingsDocument("checkout", {
      checkoutMode: "all",
      partialPaymentEnabled: true,
      partialPaymentAmount: fixture.partialPaymentAmount,
    }),
    patchSettingsDocument("payment_methods", { enabledMethods: onlineMethods, defaultMethod: "cod" }),
    ...paymentReadinessGateways.flatMap((gateway, index) => {
      const totalAmount = fixture.price + fixture.shippingCharge;
      const subtotalAmountMinor = fixture.price * 100;
      const shippingAmountMinor = fixture.shippingCharge * 100;
      const totalAmountMinor = totalAmount * 100;
      const requestKey = `ops006_payment_readiness:${gateway.slug}`;
      const responsePayload = JSON.stringify({
        success: true,
        data: {
          id: gateway.orderId,
          orderId: gateway.orderId,
          checkoutToken: gateway.token,
          receiptToken: gateway.token,
        },
      });
      return [
        `INSERT INTO orders (
          id, customer_name, customer_phone, customer_email, shipping_address,
          city, zone, area, city_name, zone_name, area_name,
          currency_code, currency_decimal_places, subtotal_amount_minor,
          shipping_amount_minor, discount_amount_minor, tax_amount_minor,
          total_amount_minor, shop_currency, subtotal_shop_minor, shipping_shop_minor,
          total_shop_minor, status, notes,
          payment_method, payment_status, paid_amount_minor, balance_due_minor,
          fulfillment_status, inventory_pool, inventory_action, version,
          created_at, updated_at, deleted_at
        ) VALUES (
          ${sqlString(gateway.orderId)}, ${sqlString(`OPS006 ${gateway.slug} Buyer`)},
          ${sqlString(`+88017${String(20000000 + index).slice(-8)}`)},
          ${sqlString(`ops006-${gateway.slug}@example.com`)},
          'House 1, Road 10, Mirpur DOHS, Dhaka',
          ${sqlString(fixture.cityId)}, ${sqlString(fixture.zoneId)}, ${sqlString(fixture.areaId)},
          'Dhaka', 'Mirpur 10', 'Sector 10',
          'BDT', 2, ${subtotalAmountMinor}, ${shippingAmountMinor}, 0, 0,
          ${totalAmountMinor}, 'BDT', ${subtotalAmountMinor}, ${shippingAmountMinor},
          ${totalAmountMinor}, 'incomplete',
          'Disposable local payment readiness smoke order.',
          ${sqlString(gateway.gateway)}, 'unpaid', 0, ${totalAmountMinor},
          'pending', 'regular', 'none', 1, unixepoch(), unixepoch(), NULL
        )`,
        `INSERT INTO order_items (
          id, order_id, product_id, variant_id, quantity, unit_price_minor, line_subtotal_minor,
          taxable_amount_minor, product_name, variant_label, inventory_tracked, fulfillment_status, created_at
        ) VALUES (
          ${sqlString(`ops006_item_${gateway.slug}`)}, ${sqlString(gateway.orderId)},
          ${sqlString(fixture.productId)}, ${sqlString(fixture.variantId)},
          1, ${subtotalAmountMinor}, ${subtotalAmountMinor}, ${subtotalAmountMinor},
          ${sqlString(fixture.productName)}, NULL, 0, 'pending', unixepoch()
        )`,
        `INSERT INTO checkout_attempts (
          id, request_key, request_hash, checkout_token, order_id, status,
          payment_method, total_amount_minor, response_payload, attempts,
          claim_id, claim_expires_at, last_error, created_at, updated_at
        ) VALUES (
          ${sqlString(`ops006_attempt_${gateway.slug}`)}, ${sqlString(requestKey)},
          ${sqlString(`${requestKey}:hash`)}, ${sqlString(gateway.token)},
          ${sqlString(gateway.orderId)}, 'committed', ${sqlString(gateway.gateway)},
          ${totalAmountMinor}, ${sqlString(responsePayload)}, 1,
          NULL, NULL, NULL, unixepoch(), unixepoch()
        )`,
      ];
    }),
  ].map((statement) => compactSql(statement)).join("; ");
}

async function runCheckoutSmoke(config) {
  let payload = buildCheckoutPayload({ sequence: 1 });
  // One buyer's browser: its context carries the cart from the check to the quote, the order and its replay.
  const browser = { session: null };
  const cart = await requestCheckoutStep(config, browser, "validate", buildCartValidationPayload(payload));
  const cartData = unwrapData(cart.body);
  assertCondition(cartData?.valid === true, "Cart validation did not return valid=true.");
  payload = await attachReviewedQuote(config, payload, browser);

  const order = await requestCheckoutStep(config, browser, "submit", payload, [201]);
  const orderData = unwrapData(order.body);
  assertCondition(orderData?.orderId, "Order create did not return orderId.");
  assertCondition(orderData?.receiptToken, "Order create did not return receiptToken.");

  const replay = await requestCheckoutStep(config, browser, "submit", payload, [201]);
  const replayData = unwrapData(replay.body);
  assertCondition(replayData?.orderId === orderData.orderId, "Committed checkout replay returned a different orderId.");

  const receiptRequest = buildReceiptLookupRequest(orderData.orderId, orderData.receiptToken);
  const receipt = await requestJson(config, "GET", receiptRequest.path, undefined, [200], receiptRequest.headers);
  const receiptOrder = unwrapData(receipt.body)?.order;
  assertCondition(receiptOrder?.id === orderData.orderId, "Receipt token lookup did not return the created order.");
  assertCondition(Array.isArray(receiptOrder?.items) && receiptOrder.items.length === 1, "Receipt did not include the order item.");

  let supportRequest = null;
  if (!config.skipSupport) {
    const support = await requestJson(
      config,
      "POST",
      `/api/v1/orders/receipt/${encodeURIComponent(orderData.orderId)}/support-requests`,
      {
        token: orderData.receiptToken,
        type: "cancel_pre_shipment",
        reason: "Local smoke support request",
        message: "Disposable local support request created by OPS-006 smoke.",
      },
      [201],
    );
    supportRequest = unwrapData(support.body)?.request ?? unwrapData(support.body);
    assertCondition(supportRequest?.id, "Support request smoke did not return a request id.");
  }

  const result = {
    cartValid: true,
    orderId: orderData.orderId,
    receiptProof: "received",
    replayedOrderId: replayData.orderId,
    receiptItems: receiptOrder.items.length,
    supportRequestId: supportRequest?.id ?? null,
  };
  printResult(config, result, "Checkout, receipt, replay, and support smoke passed.");
  return result;
}

async function runLoadSmoke(config) {
  const total = config.orders;
  const concurrency = Math.min(config.concurrency, total);
  const statusCounts = new Map();
  const durations = [];
  const failures = [];
  let next = 1;

  async function worker() {
    while (next <= total) {
      const sequence = next++;
      const startedAt = performance.now();
      try {
        // Each buyer is their own browser: its context holds the cart its quote priced, and its order places that quote.
        const browser = { session: null };
        const payload = await attachReviewedQuote(config, buildCheckoutPayload({ sequence }), browser);
        const response = await requestCheckoutStep(config, browser, "submit", payload, [201, 202, 409, 429, 500, 503]);
        const elapsed = performance.now() - startedAt;
        durations.push(elapsed);
        increment(statusCounts, response.status);
        if (response.status !== 201) {
          failures.push({ sequence, status: response.status, message: response.errorMessage });
        }
      } catch (error) {
        const elapsed = performance.now() - startedAt;
        durations.push(elapsed);
        increment(statusCounts, "error");
        failures.push({ sequence, status: "error", message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const summary = summarizeDurations(durations);
  const result = {
    requested: total,
    concurrency,
    statusCounts: Object.fromEntries(statusCounts),
    latencyMs: summary,
    failureCount: failures.length,
    failures: failures.slice(0, 10),
  };

  if (failures.length > 0) {
    printResult(config, result, "Load smoke completed with failures.");
    throw new Error(`Load smoke had ${failures.length} non-201/error responses.`);
  }

  printResult(config, result, "Load smoke passed.");
  return result;
}

async function attachReviewedQuote(config, payload, browser = { session: null }) {
  const quote = await requestCheckoutStep(config, browser, "quote", buildTaxQuotePayload(payload));
  return attachAuthoritativeQuote(payload, quote.body);
}

async function runOtpSmoke(config) {
  const payload = {
    method: "email",
    channel: "email",
    intent: "sign_up",
    identifier: "ops006-otp@example.com",
    name: "OPS006 OTP Buyer",
    phone: "+8801712345678",
    email: "ops006-otp@example.com",
  };

  const messagesBefore = await readMailpitMessages();
  const response = await requestJson(
    config,
    "POST",
    "/api/v1/customer-auth/send-otp",
    payload,
  );
  const messagesAfter = await waitForMailpitMessage(messagesBefore);

  const challengeRow = readD1FirstRow(config, `
    SELECT COUNT(*) AS pending_challenges
    FROM customer_auth_otp_challenges
    WHERE status = 'pending'
      AND created_at >= unixepoch() - 300
  `);

  const result = {
    status: response.status,
    deliveredToMailpit: true,
    messagesAdded: messagesAfter - messagesBefore,
    message: unwrapData(response.body)?.message || null,
    pendingChallengesLastFiveMinutes: Number(challengeRow?.pending_challenges ?? 0),
  };

  printResult(config, result, "OTP queue and local Mailpit delivery smoke passed.");
  return result;
}

async function readMailpitMessages() {
  let response;
  try {
    response = await fetch(mailpitMessagesUrl, { signal: AbortSignal.timeout(1200) });
  } catch {
    throw new Error("Mailpit is not ready on http://127.0.0.1:8025. Start the API with pnpm dev:api.");
  }
  if (!response.ok) throw new Error(`Mailpit messages API returned ${response.status}.`);
  return readMailpitMessageCount(await response.json());
}

async function waitForMailpitMessage(previousCount) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const count = await readMailpitMessages();
    if (count > previousCount) return count;
    await sleep(250);
  }
  throw new Error("OTP was accepted but no new Mailpit message arrived within 10 seconds.");
}

async function runPaymentReadinessSmoke(config) {
  runD1Execute(config, buildPaymentReadinessFixtureSql());
  const results = [];

  for (const gateway of paymentReadinessGateways) {
    const response = await requestJson(
      config,
      "POST",
      gateway.path,
      {
        orderId: gateway.orderId,
        receiptToken: gateway.token,
        paymentType: "deposit",
        depositAmount: fixture.partialPaymentAmount,
      },
      gateway.expectedStatuses,
    );
    results.push({
      gateway: gateway.gateway,
      orderId: gateway.orderId,
      status: response.status,
      message: response.errorMessage,
    });
  }

  const sideEffects = readD1FirstRow(config, `
    SELECT
      (SELECT COUNT(*) FROM payment_plans WHERE order_id IN (${paymentReadinessGateways.map((item) => sqlString(item.orderId)).join(", ")})) AS payment_plans,
      (SELECT COUNT(*) FROM payment_session_attempts WHERE order_id IN (${paymentReadinessGateways.map((item) => sqlString(item.orderId)).join(", ")})) AS payment_session_attempts
  `);
  const paymentPlanCount = Number(sideEffects?.payment_plans ?? 0);
  const attemptCount = Number(sideEffects?.payment_session_attempts ?? 0);
  assertCondition(paymentPlanCount === 0, `Expected zero payment plans, found ${paymentPlanCount}.`);
  assertCondition(attemptCount === 0, `Expected zero payment session attempts, found ${attemptCount}.`);

  const result = {
    gateways: results,
    paymentRecoveryPath: `/payment-recovery?orderId=${paymentReadinessGateways[1].orderId}`,
    sideEffects: {
      paymentPlans: paymentPlanCount,
      paymentSessionAttempts: attemptCount,
    },
  };
  printResult(config, result, "Payment gateway readiness smoke passed: unconfigured local gateways failed closed without payment side effects.");
  return result;
}

async function withApi(config, work) {
  const alreadyRunning = await isApiReady(config);
  let child = null;

  if (!alreadyRunning) {
    if (config.noStart) {
      throw new Error(`API is not running at ${config.apiBaseUrl}. Start it with pnpm dev:api.`);
    }
    const stackApiUrl = devOrigins(config.ports).apiUrl;
    if (config.apiBaseUrl !== stackApiUrl) {
      throw new Error(
        `Custom --api ${config.apiBaseUrl} requires --no-start with an already running API worker. ` +
        `The bundled API dev script starts on ${stackApiUrl}.`,
      );
    }

    ensureLocalMigrations(config);
    console.log(`Starting temporary API worker and local mailbox at ${config.apiBaseUrl}...`);
    const childEnv = { ...process.env, SCALIUS_WRANGLER_STATE: config.wranglerState, SCALIUS_SKIP_DEV_MIGRATIONS: "1" };
    exportDevPorts(config.ports, childEnv);
    child = spawn(pnpmExecutable, ["dev:api"], {
      cwd: root,
      stdio: "inherit",
      env: childEnv,
    });

    let childStatus = null;
    child.once("exit", (code, signal) => {
      childStatus = { code, signal };
    });
    const stop = () => {
      if (child && !child.killed) child.kill("SIGTERM");
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);

    try {
      await waitForApi(config, () => childStatus);
    } catch (error) {
      stop();
      throw error;
    }
  }

  try {
    return await work();
  } finally {
    if (child && !child.killed) {
      console.log("Stopping temporary API worker and local mailbox...");
      child.kill("SIGTERM");
    }
  }
}

async function isApiReady(config) {
  try {
    const response = await fetch(`${config.apiBaseUrl}/api/v1/health`, {
      signal: AbortSignal.timeout(1200),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForApi(config, getChildStatus = () => null) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await isApiReady(config)) return;
    const childStatus = getChildStatus();
    if (childStatus) {
      const reason = childStatus.signal ? `signal ${childStatus.signal}` : `exit code ${childStatus.code}`;
      throw new Error(`Temporary API worker exited before it was ready (${reason}).`);
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for API at ${config.apiBaseUrl}.`);
}

function ensureLocalMigrations(config) {
  if (config.skipMigrations || migrationsApplied) return;
  console.log("Ensuring local D1 migrations are applied...");
  execFileSync("node", ["scripts/deploy.mjs", "--migrate-only", "--local"], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      SCALIUS_WRANGLER_STATE: config.wranglerState,
    },
  });
  migrationsApplied = true;
}

function runD1Execute(config, sql, { json = false } = {}) {
  const args = [
    "exec",
    "wrangler",
    "d1",
    "execute",
    readLocalD1DatabaseName(),
    "--local",
    "--persist-to",
    config.wranglerState,
    "--command",
    compactSql(sql),
  ];
  if (json) args.push("--json");

  const output = execFileSync(pnpmExecutable, args, {
    cwd: apiDir,
    stdio: json ? ["ignore", "pipe", "inherit"] : ["ignore", "ignore", "inherit"],
    encoding: json ? "utf8" : undefined,
  });
  return json ? output : "";
}

function readD1FirstRow(config, sql) {
  const output = runD1Execute(config, sql, { json: true });
  const parsed = JSON.parse(output);
  const result = Array.isArray(parsed) ? parsed[0] : parsed?.result?.[0];
  const rows = result?.results || result?.rows || result?.result || [];
  return Array.isArray(rows) ? rows[0] ?? null : null;
}

function readLocalD1DatabaseName() {
  const raw = readFileSync(resolve(apiDir, "wrangler.jsonc"), "utf8");
  const stripped = raw.replace(/(?<!https?:)\/\/[^\n]*/g, "");
  const configJson = JSON.parse(stripped);
  const dbName = configJson.d1_databases?.[0]?.database_name;
  if (!dbName) {
    throw new Error("Could not find d1_databases[0].database_name in apps/api/wrangler.jsonc.");
  }
  return dbName;
}

async function requestJson(config, method, path, body, expectedStatuses = [200], headers = {}) {
  const response = await fetch(`${config.apiBaseUrl}${path}`, {
    method,
    headers: body
      ? { "content-type": "application/json", accept: "application/json", ...headers }
      : { accept: "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  return readJsonResponse(method, path, response, expectedStatuses);
}

/**
 * One step of a buyer's checkout on the server-owned storefront context, as
 * the storefront runs it: the cart goes into the browser's context, then the
 * context's own step (`validate`, `quote` or `submit`) answers. `browser`
 * holds the context between steps (a replay runs in the context that placed
 * the order).
 */
async function requestCheckoutStep(config, browser, step, request, expectedStatuses = [200]) {
  const fetchApi = (path, init) => fetch(`${config.apiBaseUrl}${path}`, {
    ...init,
    headers: { accept: "application/json", ...init.headers },
    signal: AbortSignal.timeout(30_000),
  });
  const result = await runStorefrontContextCheckout(fetchApi, browser.session, step, request);
  if (result.session.contextId) browser.session = result.session;
  return readJsonResponse("POST", `storefront context ${step}`, result.response, expectedStatuses);
}

async function readJsonResponse(method, path, response, expectedStatuses) {
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  const errorMessage = parsed?.error?.message || parsed?.message || text || response.statusText;
  if (!expectedStatuses.includes(response.status)) {
    throw new Error(`${method} ${path} failed (${response.status}): ${errorMessage}`);
  }
  return {
    status: response.status,
    body: parsed,
    errorMessage: response.ok ? null : errorMessage,
  };
}

function unwrapData(body) {
  return body?.data ?? body;
}

/**
 * Merges `patch` into one settings document (RFC 7396 merge, so arrays are
 * replaced) and advances its revision so open admin editors see the change.
 */
function patchSettingsDocument(category, patch) {
  const id = `ops006_${category}`;
  return `INSERT INTO settings (id, key, value, type, category, revision, updated_at)
    VALUES (${sqlString(id)}, 'document', ${sqlString(JSON.stringify(patch))}, 'json', ${sqlString(category)}, 1, unixepoch())
    ON CONFLICT(key, category) DO UPDATE SET
      value = json_patch(CASE WHEN json_valid(settings.value) THEN settings.value ELSE '{}' END, excluded.value),
      revision = settings.revision + 1,
      updated_at = unixepoch()`;
}

/**
 * Sets the document's fields that are unset (missing or empty) and keeps every
 * other value, so a fixture never repoints what the running stack saved.
 */
export function fillUnsetSettingsFields(category, fields) {
  const current = "CASE WHEN json_valid(settings.value) THEN settings.value ELSE '{}' END";
  const next = `json_set(${current}, ${Object.entries(fields).map(([field, value]) => {
    const stored = `json_extract(${current}, '$.${field}')`;
    return `'$.${field}', CASE WHEN coalesce(${stored}, '') = '' THEN ${sqlString(value)} ELSE ${stored} END`;
  }).join(", ")})`;
  return `INSERT INTO settings (id, key, value, type, category, revision, updated_at)
    VALUES (${sqlString(`ops006_${category}`)}, 'document', ${sqlString(JSON.stringify(fields))}, 'json', ${sqlString(category)}, 1, unixepoch())
    ON CONFLICT(key, category) DO UPDATE SET
      value = ${next},
      revision = settings.revision + 1,
      updated_at = unixepoch()
    WHERE ${next} IS NOT json(${current})`;
}

/** Loads plugins/bangladesh/places through the place import (idempotent; apps/api/scripts/places-import.ts). */
function importDevPlaces(config) {
  console.log("Importing the Bangladesh places (plugins/bangladesh/places)...");
  execFileSync(pnpmExecutable, [
    "--dir", "apps/api", "exec", "tsx", "scripts/places-import.ts",
    "--dataset", resolve(root, "plugins", "bangladesh", "places"),
    "--state", config.wranglerState,
  ], { cwd: root, stdio: "inherit" });
}

/** The fixture places' ids in this store (a store set up earlier may keep its own ids). */
function resolveFixturePlaces(config) {
  const row = readD1FirstRow(config, `SELECT ${Object.entries(FIXTURE_PLACE_KEYS).map(([field, key]) =>
    `(SELECT id FROM places WHERE country_code = 'BD' AND source_key = ${sqlString(key)}) AS ${field}`).join(", ")}`);
  for (const field of Object.keys(FIXTURE_PLACE_KEYS)) {
    if (!row?.[field]) throw new Error(`The place ${FIXTURE_PLACE_KEYS[field]} is missing after the import.`);
    fixture[field] = row[field];
  }
}

function fixtureStatusSql() {
  return `
    SELECT
      (SELECT COUNT(*) FROM products WHERE id = ${sqlString(fixture.productId)} AND is_active = 1 AND deleted_at IS NULL) AS products,
      (SELECT COUNT(*) FROM product_variants WHERE id = ${sqlString(fixture.variantId)} AND product_id = ${sqlString(fixture.productId)} AND is_default = 1 AND track_inventory = 0 AND deleted_at IS NULL) AS variants,
      (SELECT COUNT(*) FROM shipping_methods WHERE id = ${sqlString(fixture.shippingMethodId)} AND is_active = 1 AND deleted_at IS NULL) AS shipping_methods,
      (SELECT COUNT(*) FROM places WHERE id IN (${sqlString(fixture.cityId)}, ${sqlString(fixture.zoneId)}, ${sqlString(fixture.areaId)}) AND is_active = 1 AND deleted_at IS NULL) AS places
  `;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function compactSql(sql) {
  return sql.replace(/\s+/g, " ").trim();
}

function parsePositiveInteger(value, fallback, flagName) {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer.`);
  }
  return parsed;
}

function summarizeDurations(values) {
  if (values.length === 0) return { min: 0, p50: 0, p95: 0, max: 0, avg: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    min: roundMs(sorted[0]),
    p50: roundMs(percentile(sorted, 0.5)),
    p95: roundMs(percentile(sorted, 0.95)),
    max: roundMs(sorted[sorted.length - 1]),
    avg: roundMs(avg),
  };
}

function percentile(sortedValues, ratio) {
  const index = Math.min(sortedValues.length - 1, Math.ceil(sortedValues.length * ratio) - 1);
  return sortedValues[index] ?? 0;
}

function roundMs(value) {
  return Math.round(value * 10) / 10;
}

function increment(map, key) {
  map.set(String(key), (map.get(String(key)) ?? 0) + 1);
}

function assertCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function printResult(config, result, message) {
  if (config.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(message);
  console.log(JSON.stringify(result, null, 2));
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function main() {
  let config;
  try {
    config = getPostsaleConfig();
    await runCommand(config);
  } catch (error) {
    console.error("\nLocal post-sale smoke failed.");
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
