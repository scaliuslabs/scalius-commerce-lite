// Test-only: random writes of everything that decides what a SKU sells, and an app that keeps two numbers from
// `variant.sellable_changed` alone: the store's (the event says it) and the online store's (it reads
// `variants.get?salesChannelId=` when the event comes). After every write and drain both are what the product page
// sells. Run on SQLite (sellable-changes.d1.test.ts) and PostgreSQL (sellable-changes.postgres-native.test.ts).
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { AppError } from "@scalius/core/errors";
import { safeBatch, type Database } from "@scalius/database/client";
import { products, productVariants } from "@scalius/database/schema";
import { ONLINE_STORE_CHANNEL_ID } from "@scalius/shared/sales-channels";
import { getDigitalAsset, updateDigitalAsset } from "../digital";
import { setStock } from "../inventory";
import { buildProductKitReplaceStatements } from "../product-admin/kits";
import { updateSalesChannel } from "../sales-channels";
import { buyerStockColumns } from "./kits";
import { refreshQueuedKitItems } from "./kit-refresh-queue";
import { sellableNowSql, tellSellableChanges } from "./sellable-changes";

const SKUS = ["v_book", "v_cap", "v_kit", "v_mug"] as const;

export const SELLABLE_PAGE_STORE = `
  INSERT INTO event_demand (filter) VALUES ('variant.sellable_changed');
  INSERT INTO inventory_locations (id, name, code, country_code, is_default, status, position) VALUES ('loc_shop', 'Shop', 'SHOP', 'BD', 0, 'active', 1);
  INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_cap', 'Cap', 'cap', 1000, 1), ('p_mug', 'Mug', 'mug', 1000, 1), ('p_book', 'Book', 'book', 1000, 1), ('p_kit', 'Set', 'set', 2000, 1);
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind) VALUES
    ('v_cap', 'p_cap', 'CAP', 1000, 10, 1, 1, 'physical'), ('v_mug', 'p_mug', 'MUG', 1000, 10, 1, 1, 'physical'),
    ('v_book', 'p_book', 'BOOK', 1000, 0, 1, 0, 'digital'), ('v_kit', 'p_kit', 'SET', 2000, 0, 1, 0, 'physical');
  INSERT INTO digital_assets (id, product_id, kind, status, display_name, filename, media_type, size_bytes, current_r2_key) VALUES ('dga_book0000000000000000', 'p_book', 'file', 'ready', 'Book', 'b.pdf', 'application/pdf', 1, 'private/digital/k');
  INSERT INTO variant_components (kit_variant_id, component_variant_id, quantity, position) VALUES ('v_kit', 'v_cap', 1, 0), ('v_kit', 'v_book', 1, 1);
`;

/** One of the writes, by name, so a failure says which came before it. */
type Write = [name: string, run: () => Promise<unknown>];

export async function walkSellablePage(
  db: Database,
  raw: { exec(sql: string): Promise<unknown>; told(): Promise<Array<{ variantId: string; sellable: number | null }>> },
  seed: number,
  steps: number,
): Promise<{ told: number; quiet: number }> {
  let state = seed * 2_654_435_761 % 4_294_967_296;
  const upTo = (n: number) => { state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296; return Math.floor(state / 4_294_967_296 * n); };
  const units = (value: number) => (value < 0 ? null : value);
  const read = async (channel: string | null) => new Map((await db.select({ id: productVariants.id, units: sellableNowSql(channel).mapWith(Number) }).from(productVariants)).map((row) => [row.id, units(row.units)]));
  /** What the online store's product page sells: its own columns, a page that is not there sells nothing. */
  const page = async () => new Map((await db.select({ id: productVariants.id, deletedAt: productVariants.deletedAt, active: products.isActive, trashed: products.deletedAt, ...buyerStockColumns() })
    .from(productVariants).innerJoin(products, eq(products.id, productVariants.productId)))
    .map((row) => [row.id, !row.active || row.trashed || row.deletedAt ? 0 : row.trackInventory ? Math.max(0, row.stock - row.reservedStock) : null]));

  const store = await read(null), online = await read(ONLINE_STORE_CHANNEL_ID);
  let toldCount = 0, quiet = 0;
  const goods = ["v_cap", "v_mug"] as const;
  for (let step = 1; step <= steps; step += 1) {
    const sku = goods[upTo(2)]!, product = ["p_cap", "p_mug", "p_book"][upTo(3)]!;
    const writes: Write[] = [
      [`promise units of ${sku}`, () => raw.exec(`UPDATE product_variants SET reserved_stock = reserved_stock + ${1 + upTo(4)} WHERE id = '${sku}' AND reserved_stock < stock - 4`)],
      [`end a hold of ${sku}`, () => raw.exec(`UPDATE product_variants SET reserved_stock = 0 WHERE id = '${sku}'`)],
      [`count ${sku} in the shop`, () => setStock(db, sku, 4 + upTo(9), `walk-${seed}-${step}-0123456789abcdef`, "count", undefined, "loc_shop")],
      [`move a unit of ${sku} to the shop`, async () => {
        await raw.exec(`INSERT INTO inventory_levels (variant_id, location_id, on_hand) SELECT id, 'loc_shop', 0 FROM product_variants WHERE id = '${sku}' ON CONFLICT DO NOTHING`);
        await raw.exec(`UPDATE inventory_levels SET on_hand = on_hand + CASE location_id WHEN 'loc_shop' THEN 1 ELSE -1 END WHERE variant_id = '${sku}' AND location_id IN ('loc_shop', 'loc_default')
          AND EXISTS (SELECT 1 FROM inventory_levels AS away WHERE away.variant_id = '${sku}' AND away.location_id = 'loc_default' AND away.on_hand > 0)`);
      }],
      ["sell online from one place or both", () => updateSalesChannel(db, ONLINE_STORE_CHANNEL_ID, { locationIds: upTo(2) ? ["loc_default"] : ["loc_default", "loc_shop"] })],
      [`take ${product} off sale or put it back`, () => raw.exec(`UPDATE products SET is_active = 1 - is_active WHERE id = '${product}'`)],
      [`trash ${product} or bring it back`, () => raw.exec(`UPDATE products SET deleted_at = CASE WHEN deleted_at IS NULL THEN 1 END WHERE id = '${product}'`)],
      [`retire ${sku} or bring it back`, () => raw.exec(`UPDATE product_variants SET deleted_at = CASE WHEN deleted_at IS NULL THEN 1 END WHERE id = '${sku}'`)],
      [`stop or start counting ${sku}`, () => raw.exec(`UPDATE product_variants SET track_inventory = 1 - track_inventory WHERE id = '${sku}'`)],
      ["make the mug a download or a thing", () => raw.exec("UPDATE product_variants SET fulfillment_kind = CASE fulfillment_kind WHEN 'digital' THEN 'physical' ELSE 'digital' END WHERE id = 'v_mug'")],
      ["archive the book's file or offer it", async () => {
        const { status, version } = await getDigitalAsset(db, "dga_book0000000000000000");
        await updateDigitalAsset(db, "dga_book0000000000000000", { status: status === "ready" ? "archived" : "ready", version });
      }],
      ["change the kit's items", async () => {
        const components = [{ variantId: "v_cap", quantity: 1 + upTo(3) }, { variantId: "v_mug", quantity: 1 + upTo(2) }, { variantId: "v_book", quantity: 1 }].filter(() => upTo(3) > 0);
        const live = await db.select({ id: productVariants.id, deletedAt: productVariants.deletedAt }).from(productVariants);
        const items = components.filter(({ variantId }) => !live.find((row) => row.id === variantId)!.deletedAt);
        await safeBatch(db, await buildProductKitReplaceStatements(db, "p_kit", { variantId: "v_kit", components: items }) as never);
      }],
      // The page sells none past the stock, whatever this says.
      [`let ${sku} be ordered past its stock`, () => raw.exec(`UPDATE product_variants SET allow_backorder = 1 - allow_backorder, backorder_limit = 5 WHERE id = '${sku}'`)],
    ];
    const done: string[] = [];
    // One to three writes between two drains.
    for (let count = 1 + upTo(3); count > 0; count -= 1) {
      const [name, run] = writes[upTo(writes.length)]!;
      // What the store refuses (a count of a retired SKU) wrote nothing.
      done.push(await run().then(() => name, (error: unknown) => {
        if (error instanceof AppError) return `${name} (refused)`;
        throw new Error(`${name}, after ${done.join("; ")}`, { cause: error });
      }));
    }
    await refreshQueuedKitItems(db, 10);
    await tellSellableChanges(db, 50);
    const told = await raw.told();
    const now = await read(ONLINE_STORE_CHANNEL_ID);
    for (const { variantId, sellable } of told) {
      store.set(variantId, sellable);
      online.set(variantId, now.get(variantId)!);
    }
    toldCount += told.length;
    if (told.length === 0) quiet += 1;
    const why = `seed ${seed}, step ${step}: ${done.join("; ")}`;
    const sells = await page();
    expect(new Set(told.map((event) => event.variantId)).size, why).toBe(told.length);
    for (const id of SKUS) expect({ id, online: online.get(id) }, why).toEqual({ id, online: sells.get(id) });
    expect(Object.fromEntries(store), why).toEqual(Object.fromEntries(await read(null)));
  }
  return { told: toldCount, quiet };
}
