/**
 * What an empty database needs before order-rush.mjs can sell from it, written with the product's own code: the
 * schema this checkout compiles, the rows its migrations seed, and the settings a shop saves on its first day.
 * Loaded through tsx, because the schema compiler reads the migrations beside itself.
 */
import type { Client } from "pg";
import { compileCanonicalPostgresSchema } from "../packages/database/scripts/postgres-schema";
import { createPostgresDatabase, connectNativePostgres } from "../packages/database/src/postgres-adapter";
import { loadMigrationSeed } from "../packages/database/src/testing/postgres-native";
import { createWebhookSubscription } from "../packages/core/src/modules/events/webhook-subscriptions";
import { savePlatformSettings } from "../packages/core/src/modules/platform";
import { ADDRESSES, CREDENTIAL_ENCRYPTION_KEY, LISTENER_URL } from "./order-rush-shop.mjs";

/** The digest of the schema this checkout compiles: a database prepared by another version has another. */
export async function schemaDigest(): Promise<string> {
  return (await compileCanonicalPostgresSchema()).sha256;
}

/** Creates the schema and the migrations' rows in an empty database. */
export async function createSchema(client: Client): Promise<void> {
  const schema = await compileCanonicalPostgresSchema();
  await client.query(schema.preDataSql);
  await loadMigrationSeed(client);
  await client.query(schema.postDataSql);
}

/** The shop's addresses, and one listener to its orders: without a listener no order event is written at all. */
export async function openShop(url: string): Promise<void> {
  const db = createPostgresDatabase(url, { connect: connectNativePostgres });
  await savePlatformSettings(db, ADDRESSES);
  await createWebhookSubscription(db, { url: LISTENER_URL, topics: ["order.created"] }, { actorId: null, encryptionKey: CREDENTIAL_ENCRYPTION_KEY });
}
