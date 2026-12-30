// Test fixtures for the plugin host: an env and context for the in-process
// runtime app, and the reference plugin installed, configured and active.
import { settleTestBackground, trackBackground } from "../../../../../scripts/test-background.mjs";
import type { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import type { Database } from "@scalius/database/client";
import {
  activatePlugin,
  installPlugin,
  writePluginSettings,
  type PluginInstallation,
} from "@scalius/core/modules/plugins";
import { createSqliteD1Database } from "@scalius/database/testing/sqlite-d1";
import { STANDARD_UNITS_PER_WINDOW } from "../../utils/rate-limit";
import { BUNDLED_PLUGINS } from "../bundled.gen";
import { manifest as helloManifest } from "./apps/hello/src/index";

export const PLUGIN_TEST_CREDENTIAL_KEY = Buffer.from("plugin-bundled-test-credential-key-0123456789").toString("base64");

export function pluginTestEnv(binding: D1Database, overrides: Record<string, unknown> = {}): Env {
  return {
    DB: binding,
    RL_STANDARD: { limit: vi.fn(async () => ({ success: true })) },
    PUBLIC_API_BASE_URL: "https://api.shop.test",
    STOREFRONT_URL: "https://shop.test",
    BETTER_AUTH_URL: "https://admin.shop.test",
    JWT_SECRET: "plugin-bundled-test-jwt-secret-0123456789abcdef",
    BETTER_AUTH_SECRET: "plugin-bundled-test-auth-secret-0123456789abcdef",
    CREDENTIAL_ENCRYPTION_KEY: PLUGIN_TEST_CREDENTIAL_KEY,
    SCALIUS_SECRET: "plugin-bundled-test-master-secret-0123456789abcdef",
    ...overrides,
  } as unknown as Env;
}

/** The native standard limiter as wrangler.jsonc sets it: units a minute per key, of which a call takes `delta`. `calls` counts them by key. */
export function countingLimiter() {
  const units = new Map<string, number>();
  const calls = new Map<string, number>();
  return {
    calls,
    limit: vi.fn(async ({ key, delta = 1 }: { key: string; delta?: number }) => {
      calls.set(key, (calls.get(key) ?? 0) + 1);
      const used = (units.get(key) ?? 0) + delta;
      if (used > STANDARD_UNITS_PER_WINDOW) return { success: false };
      units.set(key, used);
      return { success: true };
    }),
  };
}

/** A request context whose after-response work is tracked (scripts/test-background.mjs) and `settleBackground()` awaits. */
export function pluginTestCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn((promise: Promise<unknown>) => { trackBackground(promise); }),
    passThroughOnException: vi.fn(),
    props: {},
    exports: {},
  } as unknown as ExecutionContext;
}

/** Awaits every task the test contexts handed to `waitUntil`, including tasks those tasks start; throws the first that failed. */
export const settleBackground = settleTestBackground;

/**
 * Loads, before a timed app run, the code the run's stable API calls reach:
 * the bridge's dispatcher and messaging, and the route group of each named
 * operation. A test process transforms them on first use (seconds, and more
 * in a parallel run on a busy host), and that load would otherwise count
 * against the app's wall-time limit: the run times out only when the suite
 * is busy. A deployed Worker ships them built, so this is the test
 * process's cost alone. Call it in `beforeAll` of a test whose app calls the
 * stable API.
 */
export async function loadAppApi(...operationNames: string[]): Promise<void> {
  const [{ resolveAppOperation }, { fetchRuntimeApiApp }] = await Promise.all([
    import("../app-operations"),
    import("../../runtime/fetch-runtime-app"),
    import("../api-call"),
    import("../messaging"),
  ]);
  const { sqlite, binding } = createSqliteD1Database();
  try {
    for (const name of operationNames) {
      const operation = resolveAppOperation(name);
      if (!operation) throw new Error(`loadAppApi: no app operation ${name}`);
      // Unsigned, so refused at once; the family and route group load on the way.
      const path = operation.pathTemplate.replace(/\{[^}]+\}/g, "warm");
      await fetchRuntimeApiApp(new Request(`https://api.shop.test${path}`, { method: operation.method }), pluginTestEnv(binding), pluginTestCtx());
    }
  } finally {
    sqlite.close();
  }
}

export async function installHello(db: Database, sqlite: DatabaseSync): Promise<PluginInstallation> {
  sqlite.prepare("INSERT INTO user (id, name, email, email_verified, role, is_super_admin) VALUES ('owner', 'Owner', 'owner@shop.test', 1, 'admin', 1)").run();
  const bundled = BUNDLED_PLUGINS["acme.hello"]!;
  const installed = await installPlugin(db, { manifest: helloManifest, source: "bundled", bundleSha256: bundled.sha256, actorUserId: "owner" });
  const configured = await writePluginSettings(db, "acme.hello", {
    greeting: "Salam",
    discount_percent: 15,
    min_subtotal_minor: 100000,
    api_key: "hello-secret-api-key",
  }, { expectedRevision: installed.revision, credentialEncryptionKey: PLUGIN_TEST_CREDENTIAL_KEY });
  return activatePlugin(db, "acme.hello", { actorUserId: "owner", expectedRevision: configured.revision });
}

export function testCart(subtotalMinor: number) {
  return {
    currency: "BDT",
    decimalPlaces: 2,
    storeCurrency: { code: "BDT", decimalPlaces: 2 },
    channel: "online_store" as const,
    salesChannelId: "sc_online_store",
    lines: [{
      lineId: "l1", productId: "p1", variantId: "v1", sku: null, title: "Panjabi", quantity: 1,
      unitPriceMinor: subtotalMinor, lineTotalMinor: subtotalMinor, categoryIds: [], collectionIds: [], brandId: null, properties: {},
      requiresShipping: true, weightGrams: null, shippingProfileId: "shp_default", purchaseOptions: [], addOns: [],
    }],
    subtotalMinor,
    customer: null,
    destination: null,
    discountCodes: [],
    market: { id: "mkt_backup", country: null },
    attributes: {},
  };
}

