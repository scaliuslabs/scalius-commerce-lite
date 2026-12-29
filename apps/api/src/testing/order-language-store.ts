// A store with one deliverable product behind the real checkout routes, and
// the buyer's email of an order placed on it: the API's half of the
// storefront's language test (route-tests/bn-order-language.test.ts).
import { getDb } from "@scalius/database/client";
import { createSqliteD1Database } from "@scalius/database/testing/sqlite-d1";
import { sendOrderNotificationEmail } from "@scalius/core/modules/notifications";
import { paymentMethodsDocument } from "@scalius/core/modules/settings";
import { settleTestBackground, trackBackground } from "../../../../scripts/test-background.mjs";
import { storefrontCheckoutApp } from "./storefront-checkout";

export async function createOrderLanguageStore(storefrontUrl: string) {
  const { sqlite, binding } = createSqliteD1Database();
  sqlite.exec(`
    INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active)
    VALUES ('city_1', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('zone_1', 'Gulshan', 'BD', 2, 'city_1', '{}', '{}', 1);
    INSERT INTO delivery_zones (id, name) VALUES ('dz_bd', 'Bangladesh');
    INSERT INTO delivery_zone_regions (country_code, zone_id) VALUES ('BD', 'dz_bd');
    INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id) VALUES ('m_std', 'Standard delivery', 6000, 'delivery', 'dz_bd');
    INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_case', 'Phone case', 'phone-case', 50000, 1);
    INSERT INTO product_variants (id, product_id, sku, price_minor, stock, reserved_stock, stock_version, is_default, track_inventory, fulfillment_kind)
    VALUES ('v_case', 'p_case', 'CASE-1', 50000, 50, 0, 0, 1, 1, 'physical');
  `);
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    DB: binding, RL_STANDARD: limiter, RL_STRICT: limiter,
    JWT_SECRET: "order-language-secret-0123456789abcdef",
    SCALIUS_SECRET: "order-language-master-secret-0123456789abcdefghijk",
    CREDENTIAL_ENCRYPTION_KEY: "order-language-credential-0123456789abcdef",
    CUSTOMER_SESSION_HASH_KEY: "order-language-session-0123456789abcdef",
    PUBLIC_API_BASE_URL: "https://api.shop.test", STOREFRONT_URL: storefrontUrl,
  } as unknown as Env;
  await paymentMethodsDocument.write(getDb(env), { enabledMethods: ["cod"], defaultMethod: "cod" });
  const app = storefrontCheckoutApp(env);
  const ctx = { waitUntil: trackBackground, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
  return {
    fetch: async (request: Request) => app.fetch(request, env, ctx),
    presenceOf: (orderId: string) => (sqlite.prepare("SELECT presence FROM orders WHERE id = ?").get(orderId) as { presence: string | null }).presence,
    async sendOrderEmail(orderId: string, to: string, name: string) {
      const outbox = sqlite.prepare("SELECT id FROM notification_outbox WHERE order_id = ? AND audience = 'customer' LIMIT 1").get(orderId) as { id: string } | undefined;
      await sendOrderNotificationEmail(to, name, orderId, "order_created", undefined, getDb(env), { ...(outbox ? { outboxId: outbox.id } : {}), env: env as never });
    },
    async close() {
      await settleTestBackground();
      sqlite.close();
    },
  };
}
