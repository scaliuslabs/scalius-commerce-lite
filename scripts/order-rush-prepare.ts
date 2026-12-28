/**
 * What an empty database needs before order-rush.mjs can sell from it, written with the product's own code: the
 * schema this checkout compiles, the rows its migrations seed, and the settings a shop saves on its first day.
 * Loaded through tsx, because the schema compiler reads the migrations beside itself.
 */
import type { Client } from "pg";
import { compileCanonicalPostgresSchema } from "../packages/database/scripts/postgres-schema";
import { getDb } from "../packages/database/src/client";
import { loadMigrationSeed } from "../packages/database/src/testing/postgres-native";
import { createWebhookSubscription } from "../packages/core/src/modules/events/webhook-subscriptions";
import { savePlatformSettings } from "../packages/core/src/modules/platform";
import { ADDRESSES, CREDENTIAL_ENCRYPTION_KEY, LISTENER_URL, markPrepared } from "./order-rush-shop.mjs";

/** The digest of the schema this checkout compiles: a database prepared by another version has another. */
export async function schemaDigest(): Promise<string> {
  return (await compileCanonicalPostgresSchema()).sha256;
}

/** Creates the schema and the migrations' rows in an empty database, whole or not at all. */
export async function createSchema(client: Client): Promise<void> {
  const schema = await compileCanonicalPostgresSchema();
  await client.query("BEGIN");
  await client.query(schema.preDataSql);
  await loadMigrationSeed(client);
  await client.query(schema.postDataSql);
  await markPrepared(client, "unfinished");
  await client.query("COMMIT");
}

/** Its own shop's addresses. In every store, one listener to the orders: without one no order event is written at all. */
export async function openShop(url: string, { own, listening }: { own: boolean; listening: boolean }): Promise<void> {
  const db = getDb({ DATABASE_PROVIDER: "postgres", HYPERDRIVE: { connectionString: url } });
  if (own) await savePlatformSettings(db, ADDRESSES);
  if (!listening) await createWebhookSubscription(db, { url: LISTENER_URL, topics: ["order.created"] }, { actorId: null, encryptionKey: CREDENTIAL_ENCRYPTION_KEY });
}
