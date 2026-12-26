// What staff call each record an approval names: one bounded reader per kind
// (`APPROVAL_RECORD_KINDS`), by id, in chunks well inside D1's bound-parameter
// limit. A name is whatever was stored (an agent can rename a product), so it
// is cleaned, bounded and shown beside its id; a record with no name (gone, or
// not of that kind) has none, and the change cannot be approved
// (approvals.ts unnamedRecordReasons).
import { eq, inArray } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Database } from "@scalius/database/client";
import { inJsonArray } from "@scalius/core/utils/in-json-array";
import {
  abandonedCheckouts, conversationChannelContacts, agentGrants, analytics, attributeGroups, mediaFolders, orderReturns, urlRedirects, brands, categories, checkoutLanguages, collections, customFieldDefinitions, customerPaymentMethods,
  customerSegments, customers, deliveryProviders, deliveryZones, digitalAssets, digitalEntitlements, giftCards, inventoryLocations, inventoryTransfers,
  markets, media, navigationMenus, orderItems, orderPayments, orders, pages, paymentDisputes, payouts, permissions, places, pluginInstallations,
  priceLists, productAttributes, productMedia, productOptionDefinitions, productOptionValues, productVariants, products, promotions, purchaseOrders, rolePermissions, roles, salesChannels,
  shippingMethods, shippingProfiles, suppliers, taxClasses, taxRates, taxRegions, user, warrantyPolicies, webhookSubscriptions,
} from "@scalius/database/schema";
import { PICKUP_ZONE_ID } from "@scalius/core/modules/delivery";
import { variantOptionLabelSql } from "@scalius/core/modules/products";
import { cleanAgentLabel } from "@scalius/shared/agent-label";
import type { ApprovalRecordKind } from "@scalius/shared/agent-approval";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { formatOrderNumber } from "@scalius/shared/order-utils";
import { parseQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { cleanSummaryText } from "./summary-rows";
import { BUILT_IN_ROLE_NAMES, builtInRoleKey, type BuiltInRoleKey } from "@scalius/shared/built-in-roles";

/** One record the change acts on: its stored name (untrusted text); a payment or chargeback also its amount; a role what it may do. */
export interface AgentApprovalRecord {
  id: string;
  name: string | null;
  /** A payment's or chargeback's amount in major units, with its currency (the page formats it). */
  amount?: string;
  currency?: string;
  /** A role: the permissions it grants (the page words them). */
  permissions?: string[];
  /** A built-in role: its key, so the page names it in the dashboard's language as the role picker does. */
  builtInRole?: BuiltInRoleKey;
}

interface Found {
  id: string;
  name: string | null;
  builtInRole?: BuiltInRoleKey;
  amountMinor?: number | null;
  currency?: string | null;
}

/** Ids per read: D1 binds at most 100 parameters to a statement. */
const CHUNK = 90;

/** A product's image entry, as opposed to the file in the library (`med_…`). */
const PRODUCT_MEDIA_PREFIX = "pmed_";

type Reader = (db: Database, ids: string[], env: Env) => Promise<Found[]>;

/** A reader that selects an id and a name column from one table. */
const named = (table: SQLiteTable, id: SQLiteColumn, name: SQLiteColumn): Reader =>
  async (db, ids) => (await db.select({ id, name }).from(table).where(inArray(id, ids))) as Found[];

const READERS: Readonly<Record<ApprovalRecordKind, Reader>> = {
  product: named(products, products.id, products.name),
  variant: async (db, ids) => (await db.select({ id: productVariants.id, sku: productVariants.sku, productName: products.name, options: variantOptionLabelSql(productVariants.id) })
    .from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
    .where(inArray(productVariants.id, ids))).map((row) => ({ id: row.id, name: `${row.productName}${row.options ? `, ${row.options}` : ""} (${row.sku})` })),
  order: async (db, ids) => (await db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders).where(inArray(orders.id, ids)))
    .map((row) => ({ id: row.id, name: formatOrderNumber(row.orderNumber, row.id) })),
  order_item: async (db, ids) => (await db.select({ id: orderItems.id, productName: orderItems.productName, sku: orderItems.sku })
    .from(orderItems).where(inArray(orderItems.id, ids)))
    .map((row) => ({ id: row.id, name: row.productName ? `${row.productName}${row.sku ? ` (${row.sku})` : ""}` : row.sku })),
  customer: named(customers, customers.id, customers.name),
  saved_payment_method: async (db, ids) => (await db.select({
    id: customerPaymentMethods.id, brand: customerPaymentMethods.brand, last4: customerPaymentMethods.last4, label: customerPaymentMethods.label,
  }).from(customerPaymentMethods).where(inArray(customerPaymentMethods.id, ids)))
    .map((row) => ({ id: row.id, name: [row.label, row.brand, row.last4 ? `•••• ${row.last4}` : null].filter(Boolean).join(" ") || null })),
  // Staff know a discount by its name (a code discount's name is its first code).
  discount: named(promotions, promotions.id, promotions.name),
  category: named(categories, categories.id, categories.name),
  collection: named(collections, collections.id, collections.name),
  brand: named(brands, brands.id, brands.name),
  page: named(pages, pages.id, pages.title),
  menu: named(navigationMenus, navigationMenus.id, navigationMenus.name),
  staff: named(user, user.id, user.name),
  // A built-in role by its name in the one catalog the role picker reads; a custom one as typed.
  role: async (db, ids) => (await db.select({ id: roles.id, key: roles.name, name: roles.displayName }).from(roles).where(inArray(roles.id, ids)))
    .map((row) => {
      const key = builtInRoleKey(row.key);
      return key ? { id: row.id, name: BUILT_IN_ROLE_NAMES.en[key], builtInRole: key } : { id: row.id, name: row.name };
    }),
  // Staff know a payment and a chargeback by how much and how it was paid.
  payment: (db, ids) => db.select({ id: orderPayments.id, name: orderPayments.paymentMethod, amountMinor: orderPayments.amountMinor, currency: orderPayments.currency })
    .from(orderPayments).where(inArray(orderPayments.id, ids)),
  dispute: (db, ids) => db.select({ id: paymentDisputes.id, name: paymentDisputes.gateway, amountMinor: paymentDisputes.amountMinor, currency: paymentDisputes.currency })
    .from(paymentDisputes).where(inArray(paymentDisputes.id, ids)),
  // A buyer's shopping session by what it buys: its lines and its subtotal, read now
  // (the digest binds them, so a cart that changes before the click is not approved).
  shopping_session: async (db, ids) => {
    const { readAgentStorefrontCartForApproval } = await import("@scalius/core/modules/agent-storefront");
    const found: Found[] = [];
    for (const id of ids) {
      const cart = await readAgentStorefrontCartForApproval(db, id);
      if (!cart) continue;
      const lines = cart.lines.map((line) => `${line.quantity} × ${line.productName}${line.variantLabel ? ` (${line.variantLabel})` : ""}`);
      found.push({ id, name: lines.length > 0 ? lines.join(", ") : "Empty cart", amountMinor: cart.subtotalMinor, currency: cart.currencyCode });
    }
    return found;
  },
  // Local pickup is a zone without a row of its own.
  delivery_zone: async (db, ids, env) => [
    ...await named(deliveryZones, deliveryZones.id, deliveryZones.name)(db, ids, env),
    ...ids.filter((id) => id === PICKUP_ZONE_ID).map((id) => ({ id, name: "Local pickup" })),
  ],
  shipping_method: named(shippingMethods, shippingMethods.id, shippingMethods.name),
  shipping_profile: named(shippingProfiles, shippingProfiles.id, shippingProfiles.name),
  place: named(places, places.id, places.name),
  market: named(markets, markets.id, markets.name),
  location: named(inventoryLocations, inventoryLocations.id, inventoryLocations.name),
  sales_channel: named(salesChannels, salesChannels.id, salesChannels.name),
  price_list: named(priceLists, priceLists.id, priceLists.name),
  segment: named(customerSegments, customerSegments.id, customerSegments.name),
  tax_class: named(taxClasses, taxClasses.id, taxClasses.name),
  tax_region: async (db, ids) => (await db.select({ id: taxRegions.id, country: taxRegions.countryCode, area: taxRegions.adminArea, postal: taxRegions.postalPrefix })
    .from(taxRegions).where(inArray(taxRegions.id, ids)))
    .map((row) => ({ id: row.id, name: [row.country, row.area, row.postal ? `${row.postal}…` : ""].filter(Boolean).join(" ") })),
  tax_rate: named(taxRates, taxRates.id, taxRates.name),
  webhook: named(webhookSubscriptions, webhookSubscriptions.id, webhookSubscriptions.url),
  gift_card: async (db, ids) => (await db.select({ id: giftCards.id, last4: giftCards.codeLast4 }).from(giftCards).where(inArray(giftCards.id, ids)))
    .map((row) => ({ id: row.id, name: `•••• ${row.last4}` })),
  warranty_policy: named(warrantyPolicies, warrantyPolicies.id, warrantyPolicies.name),
  app: async (db, ids) => (await db.select({ id: pluginInstallations.pluginId, manifest: pluginInstallations.manifestJson })
    .from(pluginInstallations).where(inArray(pluginInstallations.pluginId, ids)))
    .map((row) => ({ id: row.id, name: manifestName(row.manifest) ?? row.id })),
  agent_connection: async (db, ids) => (await db.select({ id: agentGrants.id, label: agentGrants.label }).from(agentGrants).where(inArray(agentGrants.id, ids)))
    .map((row) => ({ id: row.id, name: cleanAgentLabel(row.label) || null })),
  supplier: named(suppliers, suppliers.id, suppliers.name),
  purchase_order: async (db, ids) => (await db.select({ id: purchaseOrders.id, number: purchaseOrders.number }).from(purchaseOrders).where(inArray(purchaseOrders.id, ids)))
    .map((row) => ({ id: row.id, name: `#${row.number}` })),
  transfer: async (db, ids) => (await db.select({ id: inventoryTransfers.id, number: inventoryTransfers.number }).from(inventoryTransfers).where(inArray(inventoryTransfers.id, ids)))
    .map((row) => ({ id: row.id, name: `#${row.number}` })),
  // A product's image entry (`pmed_…`, what a variant's `imageId` names) is known by its file.
  media: async (db, ids, env) => [
    ...await named(media, media.id, media.filename)(db, ids.filter((id) => !id.startsWith(PRODUCT_MEDIA_PREFIX)), env),
    ...await db.select({ id: productMedia.id, name: media.filename }).from(productMedia).innerJoin(media, eq(media.id, productMedia.mediaId))
      .where(inArray(productMedia.id, ids.filter((id) => id.startsWith(PRODUCT_MEDIA_PREFIX)))),
  ],
  analytics_tag: named(analytics, analytics.id, analytics.name),
  checkout_language: named(checkoutLanguages, checkoutLanguages.id, checkoutLanguages.name),
  custom_field: named(customFieldDefinitions, customFieldDefinitions.id, customFieldDefinitions.name),
  digital_asset: named(digitalAssets, digitalAssets.id, digitalAssets.displayName),
  delivery_provider: named(deliveryProviders, deliveryProviders.id, deliveryProviders.name),
  attribute: named(productAttributes, productAttributes.id, productAttributes.name),
  attribute_group: named(attributeGroups, attributeGroups.id, attributeGroups.name),
  media_folder: named(mediaFolders, mediaFolders.id, mediaFolders.name),
  url_redirect: async (db, ids) => (await db.select({ id: urlRedirects.id, from: urlRedirects.fromPath, to: urlRedirects.toPath })
    .from(urlRedirects).where(inArray(urlRedirects.id, ids)))
    .map((row) => ({ id: row.id, name: `${row.from} → ${row.to}` })),
  // A return is known by the order it belongs to.
  order_return: async (db, ids) => (await db.select({ id: orderReturns.id, orderId: orders.id, orderNumber: orders.orderNumber })
    .from(orderReturns).innerJoin(orders, eq(orders.id, orderReturns.orderId)).where(inArray(orderReturns.id, ids)))
    .map((row) => ({ id: row.id, name: formatOrderNumber(row.orderNumber, row.orderId) })),
  // An unfinished checkout by what it holds and when it began: the agent reads this
  // name too, so the buyer's name and contact stay out of it. A delete names its row,
  // an order made from it its checkout session.
  // A chat by who writes there and where: the name is the one the channel gave.
  conversation: async (db, ids) => (await db.select({ id: conversationChannelContacts.conversationId, name: conversationChannelContacts.contactName, channel: conversationChannelContacts.channel })
    .from(conversationChannelContacts).where(inArray(conversationChannelContacts.conversationId, ids)))
    .map((row) => ({ id: row.id, name: [row.name, row.channel].filter(Boolean).join(", ") })),
  abandoned_checkout: async (db, ids) => {
    const by = (key: SQLiteColumn) => db.select({
      id: abandonedCheckouts.id, checkoutId: abandonedCheckouts.checkoutId, data: abandonedCheckouts.checkoutData, createdAt: abandonedCheckouts.createdAt,
    }).from(abandonedCheckouts).where(inJsonArray(key, ids));
    // Each key by its own index: PostgreSQL reads the whole table for an OR of two sets.
    return (await by(abandonedCheckouts.id).unionAll(by(abandonedCheckouts.checkoutId))).flatMap((row) => {
      const name = [...checkoutLines(row.data), `${row.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC`].join(", ");
      return [{ id: row.id, name }, { id: row.checkoutId, name }];
    });
  },
  // What a buyer can download, by the file and the order that gave it.
  digital_access: async (db, ids) => (await db.select({ id: digitalEntitlements.id, file: digitalAssets.displayName, orderId: orders.id, orderNumber: orders.orderNumber })
    .from(digitalEntitlements).innerJoin(digitalAssets, eq(digitalAssets.id, digitalEntitlements.assetId)).innerJoin(orders, eq(orders.id, digitalEntitlements.orderId))
    .where(inArray(digitalEntitlements.id, ids)))
    .map((row) => ({ id: row.id, name: `${row.file} (${formatOrderNumber(row.orderNumber, row.orderId)})` })),
  // Its row is encrypted whole: unnamed when it cannot be read.
  fraud_provider: async (db, ids, env) => {
    const { getFraudProvider } = await import("@scalius/core/modules/fraud-checker");
    const key = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
    return (await Promise.all(ids.map((id) => getFraudProvider(db, id, key)))).filter((row) => row !== null);
  },
  payout: async (db, ids) => (await db.select({ id: payouts.id, payee: payouts.payeeRef, amountMinor: payouts.amountMinor, currency: payouts.currency })
    .from(payouts).where(inArray(payouts.id, ids)))
    .map(({ payee, ...row }) => ({ ...row, name: payee })),
  app_provider: (db, ids) => appProviderNames(db, ids),
  // An uninstalled app's kept data, by the app's name; an installed app has none.
  removed_app: async (db, ids) => {
    const { removedAppDataOf } = await import("@scalius/core/modules/plugins");
    return (await Promise.all(ids.map((id) => removedAppDataOf(db, id)))).flatMap((row) => row ? [{ id: row.pluginId, name: row.name }] : []);
  },
  product_option: async (db, ids) => (await db.select({ id: productOptionDefinitions.id, option: productOptionDefinitions.name, product: products.name })
    .from(productOptionDefinitions).innerJoin(products, eq(products.id, productOptionDefinitions.productId)).where(inArray(productOptionDefinitions.id, ids)))
    .map((row) => ({ id: row.id, name: `${row.product}: ${row.option}` })),
  product_option_value: async (db, ids) => (await db.select({ id: productOptionValues.id, value: productOptionValues.value, option: productOptionDefinitions.name, product: products.name })
    .from(productOptionValues).innerJoin(productOptionDefinitions, eq(productOptionDefinitions.id, productOptionValues.optionDefinitionId))
    .innerJoin(products, eq(products.id, productOptionDefinitions.productId)).where(inArray(productOptionValues.id, ids)))
    .map((row) => ({ id: row.id, name: `${row.product}: ${row.option} ${row.value}` })),
  // Payment methods are code: a built-in one by its label, an app's by its provider's name.
  payment_method: async (db, ids) => {
    const { paymentMethodLabel } = await import("@scalius/core/modules/payments");
    const builtIn = ids.filter((id) => !parseQualifiedProviderId(id))
      .map((id) => ({ id, name: paymentMethodLabel(id) })).filter((row) => row.name !== row.id);
    return [...builtIn, ...await appProviderNames(db, ids)];
  },
  // `<type>/<id>`: an entry's id is unique only within its type.
  custom_object: async (db, ids) => {
    const { getObjectEntry, getObjectType } = await import("@scalius/core/modules/objects");
    const found = await Promise.all(ids.map(async (id): Promise<Found | null> => {
      const slash = id.indexOf("/");
      const type = slash > 0 ? await getObjectType(db, id.slice(0, slash)) : null;
      const entry = type && type.admin !== "none" ? await getObjectEntry(db, type.id, id.slice(slash + 1)) : null;
      return type && entry ? { id, name: `${type.name}: ${entry.displayName}` } : null;
    }));
    return found.filter((row) => row !== null);
  },
};

/** The products in a stored checkout's cart ("2 × Shirt"), the first few. */
function checkoutLines(json: string): string[] {
  try {
    const items = (JSON.parse(json) as { cart?: { items?: unknown } } | null)?.cart?.items;
    return (Array.isArray(items) ? items : []).slice(0, 5)
      .flatMap((item: { name?: unknown; quantity?: unknown } | null) => typeof item?.name === "string" ? [`${Number(item.quantity) || 1} × ${item.name}`] : []);
  } catch {
    return [];
  }
}

/** Installed apps' providers (`<plugin id>:<provider id>`), each by its name with its app's, a turned-off feature's too. */
async function appProviderNames(db: Database, ids: readonly string[]): Promise<Found[]> {
  const wanted = ids.flatMap((id) => {
    const parsed = parseQualifiedProviderId(id);
    return parsed ? [{ id, ...parsed }] : [];
  });
  if (wanted.length === 0) return [];
  const { listPluginInstallations } = await import("@scalius/core/modules/plugins");
  const installed = new Map((await listPluginInstallations(db)).map((app) => [app.pluginId, app.declaredManifest]));
  return wanted.flatMap(({ id, pluginId, providerId }) => {
    const manifest = installed.get(pluginId);
    const provider = manifest?.providers.find((each) => each.id === providerId);
    return manifest && provider ? [{ id, name: `${provider.name} (${manifest.name})` }] : [];
  });
}

function manifestName(json: string): string | null {
  try {
    const name = (JSON.parse(json) as { name?: unknown }).name;
    return typeof name === "string" && name.trim() ? name : null;
  } catch {
    return null;
  }
}

function safeDecimalPlaces(code: string): number {
  try {
    return getDecimalPlaces(code);
  } catch {
    return 2;
  }
}

/** The permissions each role grants, by role id. */
async function rolePermissionNames(db: Database, ids: string[]): Promise<Map<string, string[]>> {
  const rows = await db.select({ roleId: rolePermissions.roleId, name: permissions.name })
    .from(rolePermissions).innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(inArray(rolePermissions.roleId, ids));
  const byRole = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const row of rows) byRole.get(row.roleId)?.push(row.name);
  return byRole;
}

/** The records of one kind, in the order of `ids`, each with its name (null when there is none). */
export async function readApprovalRecords(db: Database, env: Env, kind: ApprovalRecordKind, ids: readonly string[]): Promise<AgentApprovalRecord[]> {
  const unique = [...new Set(ids)];
  const found = new Map<string, Found>();
  for (let start = 0; start < unique.length; start += CHUNK) {
    for (const row of await READERS[kind](db, unique.slice(start, start + CHUNK), env)) found.set(row.id, row);
  }
  const roles = kind === "role" && unique.length > 0 ? await rolePermissionNames(db, unique.slice(0, CHUNK)) : null;
  return unique.map((id) => {
    const row = found.get(id);
    const money = row && typeof row.amountMinor === "number" && row.currency && /^[A-Z]{3}$/.test(row.currency)
      ? { amount: (row.amountMinor / 10 ** safeDecimalPlaces(row.currency)).toFixed(safeDecimalPlaces(row.currency)), currency: row.currency }
      : {};
    const name = row?.name ? cleanSummaryText(row.name, 160) || null : null;
    return {
      id,
      name,
      ...money,
      ...(roles && name ? { permissions: [...(roles.get(id) ?? [])].sort() } : {}),
      ...(row?.builtInRole ? { builtInRole: row.builtInRole } : {}),
    };
  });
}

/** The kinds a reader exists for (the census holds every record kind to one). */
export const APPROVAL_RECORD_READERS: ReadonlySet<string> = new Set(Object.keys(READERS));
