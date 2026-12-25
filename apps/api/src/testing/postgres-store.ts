/**
 * A store on a real PostgreSQL server, driven through the real `ApiWorker` (fetch and scheduled) with the
 * production adapter: the owner signed in at the dashboard, buyers at the storefront's own checkout sequence.
 * Test-only; used by the money flows (`src/postgres-flows/*.postgres-native.test.ts`).
 *
 * A failure the Worker answers calmly still counts: what it logs as an error, and what its after-response
 * work throws, is kept in `problems`, and `settled()` expects none.
 */
import { eq } from "drizzle-orm";
import { expect, vi } from "vitest";
import { getDb, type Database } from "@scalius/database/client";
import { user as userTable } from "@scalius/database/schema";
import { createNativePostgres } from "@scalius/database/testing/postgres-native";
import { createAuth } from "@scalius/core/auth";
import { autoSeedRbacIfNeeded } from "@scalius/core/auth/rbac/auto-seed";
import { savePlatformSettings } from "@scalius/core/modules/platform";
import { runStorefrontContextCheckout, type StorefrontContextSession } from "@scalius/shared/storefront-context-checkout";
import { composeApiRuntimeEnv } from "../runtime/runtime-env";
import { STORE } from "./capacity-store";

interface TestWorker {
  env: Env;
  ctx: ExecutionContext;
  fetch(request: Request): Promise<Response>;
  scheduled(controller: ScheduledController): Promise<void>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- route JSON, read loosely by the assertions
type Json = any;
export interface Answer { status: number; data: Json; error: { code?: string; message: string; details?: unknown } | undefined; text: string }

/** What every flow sells and where it goes: two products, a service, a courier and a counter to collect at, in taka. */
const SEED = `
  INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES
    ('city_1', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('zone_1', 'Gulshan', 'BD', 2, 'city_1', '{}', '{}', 1);
  INSERT INTO delivery_zones (id, name) VALUES ('dz_bd', 'Bangladesh');
  INSERT INTO delivery_zone_regions (country_code, zone_id) VALUES ('BD', 'dz_bd');
  INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id) VALUES ('m_std', 'Courier', 6000, 'delivery', 'dz_bd');
  INSERT INTO shipping_methods (id, name, fee_minor, kind, pickup_address) VALUES ('m_pick', 'Gulshan shop', 0, 'pickup', 'Shop 4, Gulshan 1');
  INSERT INTO categories (id, name, slug, status) VALUES ('cat_1', 'Shop', 'shop', 'published');
  INSERT INTO products (id, name, slug, price_minor, category_id, is_active) VALUES
    ('p_tea', 'Tea', 'tea', 50000, 'cat_1', 1), ('p_mug', 'Mug', 'mug', 30000, 'cat_1', 1), ('p_fit', 'Fitting', 'fitting', 20000, 'cat_1', 1);
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind) VALUES
    ('v_tea', 'p_tea', 'TEA-1', 50000, 50, 1, 1, 'physical'), ('v_mug', 'p_mug', 'MUG-1', 30000, 50, 1, 1, 'physical'),
    ('v_fit', 'p_fit', 'FIT-1', 20000, 0, 1, 0, 'service');
  INSERT INTO settings (id, key, value, type, category) VALUES
    ('s_currency', 'document', '{"currencyCode":"BDT","currencySymbol":"৳","usdExchangeRate":"1"}', 'json', 'currency'),
    ('s_email', 'document', '{"provider":"cloudflare","sender":"shop@shop.test","resendApiKey":""}', 'json', 'email'),
    ('s_auth', 'document', '{"email":"optional","whatsapp":"off","channels":["email"]}', 'json', 'customer_auth');
`;
const PRICE: Record<string, { productId: string; price: number }> = {
  v_tea: { productId: "p_tea", price: 500 }, v_mug: { productId: "p_mug", price: 300 }, v_fit: { productId: "p_fit", price: 200 },
};

/** `v_tea: 2` as the lines the storefront and the dashboard send. */
export const lines = (cart: Record<string, number>) =>
  Object.entries(cart).map(([variantId, quantity]) => ({ productId: PRICE[variantId]!.productId, variantId, quantity }));

export async function createPostgresStore(label: string) {
  const { client, url } = await createNativePostgres({ label });
  await client.query(SEED);
  const problems: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    problems.push(parts.map((part) => part instanceof Error ? `${part.stack}\n  cause: ${String(part.cause)}` : typeof part === "string" ? part : JSON.stringify(part)).join(" "));
  });
  const work: Promise<unknown>[] = [];
  const emails: Json[] = [];
  const env = {
    DATABASE_PROVIDER: "postgres",
    POSTGRES_DATABASE_URL: url,
    RL_STANDARD: { limit: async () => ({ success: true }) },
    RL_STRICT: { limit: async () => ({ success: true }) },
    EMAIL: { send: async (message: unknown) => { emails.push(message); return { messageId: `m_${emails.length}` }; } },
    // Files live outside the database: a bucket that holds none.
    BUCKET: { get: async () => null, head: async () => null, put: async () => null, delete: async () => undefined, list: async () => ({ objects: [], truncated: false }) },
    SCALIUS_SECRET: STORE.masterSecret,
    CREDENTIAL_ENCRYPTION_KEY: btoa("0123456789abcdef0123456789abcdef"),
    CF_VERSION_METADATA: { id: "postgres-flows", tag: "", timestamp: "" },
  } as unknown as Env;
  const db: Database = getDb(env);
  await savePlatformSettings(db, { storefrontUrl: STORE.storefront, apiUrl: STORE.api, dashboardUrl: STORE.dashboard });

  const { default: ApiWorker } = await import("../worker");
  const worker = new (ApiWorker as unknown as new () => TestWorker)();
  worker.env = env;
  worker.ctx = {
    waitUntil: (promise: Promise<unknown>) => { work.push(promise.catch((error: unknown) => { problems.push(`after the response: ${error instanceof Error ? error.stack : String(error)}`); })); },
    passThroughOnException: () => undefined,
    props: {},
    exports: {},
  } as unknown as ExecutionContext;

  const settle = async () => { while (work.length > 0) await Promise.all(work.splice(0)); };
  async function answer(request: Request): Promise<Answer> {
    const response = await worker.fetch(request);
    const text = await response.text();
    await settle();
    let json: Json = null;
    try { json = JSON.parse(text); } catch { /* a page or a file */ }
    if (response.status >= 500) problems.push(`${request.method} ${new URL(request.url).pathname}: ${response.status} ${text.slice(0, 400)}`);
    return { status: response.status, data: json?.data, error: json?.error, text };
  }

  // First-admin setup, as a merchant's store has it.
  const auth = createAuth(await composeApiRuntimeEnv(env));
  const owner = await auth.api.signUpEmail({ body: { email: STORE.ownerEmail, password: STORE.ownerPassword, name: "Owner" } });
  await db.update(userTable).set({ isSuperAdmin: true, role: "admin" }).where(eq(userTable.id, owner.user.id));
  await autoSeedRbacIfNeeded(db);
  const signedIn = await worker.fetch(new Request(`${STORE.dashboard}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: STORE.dashboard },
    body: JSON.stringify({ email: STORE.ownerEmail, password: STORE.ownerPassword }),
  }));
  const cookie = signedIn.headers.getSetCookie().find((value) => value.includes("session_token="))?.split(";")[0];
  if (!cookie) throw new Error(`Sign-in did not set a session cookie (${signedIn.status})`);

  /** A dashboard request as the owner: `admin("POST /orders", body)`, under /api/v1/admin. */
  function admin(route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const [method, path] = route.split(" ") as [string, string];
    return answer(new Request(`${STORE.dashboard}/api/v1/admin${path}`, {
      method,
      headers: { Cookie: cookie!, Origin: STORE.dashboard, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  }

  /** The same, expected to succeed: its data. */
  async function done(route: string, body?: unknown, headers?: Record<string, string>): Promise<Json> {
    const result = await admin(route, body, headers);
    expect(result.status, `${route}: ${result.text.slice(0, 1_500)}`).toBeLessThan(300);
    return result.data;
  }

  let buyers = 0;
  /** A new browser's checkout: quoted, then placed at that quote. */
  async function place(cart: Record<string, number>, choice: Record<string, unknown> = {}): Promise<{ orderId: string; checkoutToken?: string; quote: Json; data: Json }> {
    const { shippingMethodId = "m_std", paymentMethod = "cod", ...rest } = choice;
    const headers = { "CF-Connecting-IP": "192.0.2.44" };
    const fetchApi = (path: string, init: RequestInit) => worker.fetch(new Request(`${STORE.api}${path}`, init));
    // The buyer's phone is in the quote, as the storefront sends it: a per-customer discount needs it.
    const customerPhone = `+88017${String(10_000_000 + buyers++)}`;
    const request = {
      customerPhone,
      items: lines(cart).map((line, index) => ({ ...line, cartKey: `line:${index}`, price: PRICE[line.variantId]!.price })),
      city: "city_1", zone: "zone_1", shippingMethodId, discountCodes: [], ...rest,
    };
    let session: StorefrontContextSession | null = null;
    const quoted = await runStorefrontContextCheckout(fetchApi, session, "quote", request, { headers });
    session = quoted.session;
    const quote = await quoted.response.json() as Json;
    expect(quoted.response.status, JSON.stringify(quote)).toBe(200);
    const placed = await runStorefrontContextCheckout(fetchApi, session, "submit", {
      checkoutRequestId: `flow_${crypto.randomUUID()}`,
      expectedQuoteFingerprint: quote.data.quoteFingerprint,
      ...(quote.data.amountDueMinor === undefined ? {} : { expectedAmountDueMinor: quote.data.amountDueMinor }),
      customerName: "Rahim Uddin", customerPhone, customerEmail: "rahim@shop.test",
      shippingAddress: shippingMethodId === "m_pick" ? null : "House 1, Road 2, Gulshan", notes: null, paymentMethod, ...rest,
    }, { headers, expectedRevision: quote.data.contextRevision });
    const body = await placed.response.json() as Json;
    await settle();
    expect(placed.response.status, JSON.stringify(body)).toBe(201);
    return { ...body.data, data: body.data, quote: quote.data };
  }

  /** A staff order's body; `POST /orders` with an Idempotency-Key. */
  const staffOrder = (cart: Record<string, number>, overrides: Record<string, unknown> = {}) => ({
    customerName: "Karim Mia", customerPhone: `+88018${String(10_000_000 + buyers++)}`, customerEmail: null, notes: null, discountMinor: null,
    items: lines(cart), city: "city_1", zone: "zone_1", shippingAddress: "House 12, Road 7, Gulshan", shippingMethodId: "m_std", shippingMinor: 6_000,
    ...overrides,
  });
  const key = () => ({ "Idempotency-Key": crypto.randomUUID() });
  const rows = async <T = Json>(sql: string, params: unknown[] = []): Promise<T[]> => (await client.query(sql, params)).rows as T[];

  const items = (id: string) => rows<{ id: string; variant: string; type: string; quantity: number; fulfilled: number }>(
    "SELECT id, variant_id AS variant, fulfillment_type AS type, quantity, fulfilled_quantity AS fulfilled FROM order_items WHERE order_id = $1 ORDER BY variant_id", [id]);

  /** Signs the buyer of `place` in by the code emailed to them: the headers of their account requests. */
  async function signIn(): Promise<Record<string, string>> {
    const contact = { method: "email", identifier: "rahim@shop.test" };
    const post = (path: string, body: unknown) => worker.fetch(new Request(`${STORE.api}/api/v1/customer-auth${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.44" }, body: JSON.stringify(body),
    }));
    const sent = emails.length;
    expect((await post("/send-otp", contact)).status).toBe(200);
    await settle();
    const verified = { ...contact, code: /\b\d{6}\b/.exec(JSON.stringify(emails[sent]))![0] };
    let answered = await post("/verify-otp", verified);
    if ((await answered.clone().json() as Json).data?.status === "needs_account_details") {
      answered = await post("/verify-otp", { ...verified, account: { name: "Rahim Uddin", phone: "+8801710000000", saveOrderAddress: true } });
    }
    await settle();
    expect(answered.status, await answered.clone().text()).toBe(200);
    return { Cookie: answered.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "), Origin: STORE.storefront };
  }

  return {
    db, env, client, emails, signIn, worker, admin, done, place, staffOrder, key, rows, settle, problems, cookie,
    /** A buyer's or a gateway's request to the public API. */
    api: (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => answer(new Request(`${STORE.api}/api/v1${path}`, {
      method,
      headers: { "CF-Connecting-IP": "192.0.2.44", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    })),
    /** The order's own row: status, money and version. */
    order: async (id: string) => (await rows(`SELECT status, payment_status, fulfillment_status, version, total_amount_minor AS total, paid_amount_minor AS paid,
      balance_due_minor AS due, payment_method AS method, channel FROM orders WHERE id = $1`, [id]))[0]!,
    items,
    /** Hands over every unit of this kind still to go (or the lines named). */
    handOver: async (orderId: string, kind: "ship" | "pickup" | "service" = "ship", body: Record<string, unknown> = {}): Promise<Json> => done(`POST /orders/${orderId}/fulfillments`, {
      requestKey: crypto.randomUUID(), kind,
      lines: (await items(orderId)).filter((item) => item.type === kind && item.quantity > item.fulfilled).map((item) => ({ orderItemId: item.id, quantity: item.quantity - item.fulfilled })),
      ...body,
    }),
    stock: async (variantId: string) => (await rows<{ stock: number; reserved: number }>("SELECT stock, reserved_stock AS reserved FROM product_variants WHERE id = $1", [variantId]))[0]!,
    /** Nothing failed quietly behind the answers. */
    async settled() {
      await settle();
      spy.mockRestore();
      expect(problems).toEqual([]);
    },
  };
}
export type PostgresStore = Awaited<ReturnType<typeof createPostgresStore>>;
