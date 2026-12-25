// Webhook subscriptions (COMMERCE-HOOKS H3): merchant endpoints that receive
// signed event deliveries. The signing secret is generated here, shown once,
// and stored only as AES-GCM ciphertext under CREDENTIAL_ENCRYPTION_KEY.
// `customerData` (H5) lists the protected customer data categories an
// endpoint's deliveries carry; the rest read null. None by default.
//
// An app may own subscriptions (`pluginId`): every read and write here takes
// the owner, so an app sees and changes only its own, and its endpoints must
// stay inside what its grant approved (hosts, topics, customer data; checked
// again at each delivery, so a narrowed grant narrows them at once).

import { bytesToBase64Url } from "@scalius/shared/base64url";
import type { Database } from "@scalius/database/client";
import {
  webhookSubscriptions,
  type WebhookSubscription,
  type WebhookDisabledReason,
} from "@scalius/database/schema";
import {
  EVENTS_API_VERSION,
  EVENT_TOPIC_RESOURCE,
  WEBHOOK_SECRET_PREFIX,
  isEventTopicFilter,
  normalizeEventTopicFilters,
  type EventResourceType,
  type EventTopic,
  type EventTopicFilter,
} from "@scalius/shared/events";
import { goneEventSentence, isGoneEvent, type GoneEvent } from "@scalius/shared/gone";
import { checkOutboundUrl, describeOutboundUrlIssue } from "@scalius/shared/outbound-url";
import { eventFilterCovered, isPluginHostAllowed } from "@scalius/shared/plugins/manifest";
import {
  PROTECTED_CUSTOMER_DATA,
  isProtectedCustomerData,
  type ProtectedCustomerData,
} from "@scalius/shared/plugins/protected-data";
import { and, asc, eq, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from "../../errors";
import { encryptCredential, readStoredCredentialStrict, type CredentialOwner } from "../../utils/credential-encryption";
import { captureEventStartExclusions } from "./event-start-fence";

export const WEBHOOK_VERSION_CONFLICT = "webhook_version_conflict";

/** A webhook edit raced another: 409 with the versions so the dashboard can rebase. */
export class WebhookVersionConflictError extends AppError {
  constructor(webhookId: string, expectedVersion: number, currentVersion: number | null) {
    super(
      409,
      WEBHOOK_VERSION_CONFLICT,
      "This webhook changed since you opened it. Reload it and try again.",
      { webhookId, expectedVersion, currentVersion },
    );
    this.name = "WebhookVersionConflictError";
  }
}

/** Endpoints per store: keeps every event's fan-out one small batch. */
export const MAX_WEBHOOK_SUBSCRIPTIONS = 20;
/** Endpoints one app may own, within the store's limit. */
export const MAX_APP_WEBHOOK_SUBSCRIPTIONS = 5;

/**
 * What an app's grant lets its subscriptions do: its approved hosts
 * (`allowedHosts`), event topics, protected customer data and what it may read. Null when the
 * app is not active.
 */
export interface AppWebhookAccess {
  allowedHosts: readonly string[];
  topics: readonly EventTopicFilter[];
  customerData: readonly ProtectedCustomerData[];
  /** The permissions the grant confers: whose object records the app may hear of (event-readers.ts). */
  permissions: ReadonlySet<string>;
  /** The resources the app may read through the stable API: a delivery carries the whole resource. */
  reads: ReadonlySet<EventResourceType>;
}

/**
 * Whether an app's endpoint may carry a topic's records whole: only what the
 * app may read through the API. An object record is judged one by one
 * (event-readers.ts): the app's own types need no scope. That a customer was
 * erased also reaches an app that sees buyers' contact data by any scope: it
 * must erase its copies, and the record carries none any more.
 */
function appReceivesTopic(access: AppWebhookAccess, topic: EventTopic): boolean {
  if (topic === "customer.erased" && access.customerData.length > 0) return true;
  const resource = EVENT_TOPIC_RESOURCE[topic];
  return resource === "object" || access.reads.has(resource);
}

const topicsOf = (filters: readonly EventTopicFilter[]) =>
  (Object.keys(EVENT_TOPIC_RESOURCE) as EventTopic[]).filter((topic) => eventFilterCovered(topic, filters));

/** Why an app's endpoint gets nothing of a topic, as its cancelled deliveries record it. */
export const APP_TOPIC_REFUSALS = ["app_topic_not_granted", "app_read_not_granted", "app_host_not_granted"] as const;
export type AppTopicRefusal = (typeof APP_TOPIC_REFUSALS)[number];

/** Why an app's endpoint may not send a topic under the app's live grant, or null when it may. */
export function appTopicRefusal(access: AppWebhookAccess, url: string, topic: EventTopic): AppTopicRefusal | null {
  if (!eventFilterCovered(topic, access.topics)) return "app_topic_not_granted";
  if (!appReceivesTopic(access, topic)) return "app_read_not_granted";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "app_host_not_granted";
  }
  return isPluginHostAllowed(parsed.hostname, access.allowedHosts, parsed.port) ? null : "app_host_not_granted";
}

/** The topics an app's endpoint lists and does not get today, each with why. */
export function silentTopicsOf(subscription: Pick<WebhookSubscriptionView, "url" | "topics">, access: AppWebhookAccess): Array<{ topic: EventTopic; reason: AppTopicRefusal }> {
  return topicsOf(subscription.topics).flatMap((topic) => {
    const reason = appTopicRefusal(access, subscription.url, topic);
    return reason ? [{ topic, reason }] : [];
  });
}

/** Whose subscriptions a call reaches: an app's own, or (omitted) every one, for staff. */
export interface WebhookOwner {
  pluginId: string;
  access: AppWebhookAccess;
}
export const WEBHOOK_DESCRIPTION_MAX_LENGTH = 200;

export interface WebhookSubscriptionView {
  id: string;
  url: string;
  topics: EventTopicFilter[];
  /** Topics it lists that left the platform (`@scalius/shared/gone`): they never come. */
  goneTopics: GoneEvent[];
  apiVersion: string;
  /** The protected customer data its deliveries include (`name`, `email`, `phone`, `address`). */
  customerData: ProtectedCustomerData[];
  description: string | null;
  status: "active" | "disabled";
  disabledReason: WebhookDisabledReason | null;
  disabledAt: number | null;
  failureStreak: number;
  failingSince: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  secretHint: string;
  version: number;
  /** The app that owns it; null for the store's own. */
  appId: string | null;
  createdAt: number;
  updatedAt: number;
}

function storedTopics(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * A stored topic list, normalized. A topic that left the platform is dropped
 * on its own and the others keep delivering; a write naming one is refused
 * (`validateWebhookTopics`).
 */
export function parseStoredTopicFilters(value: string): EventTopicFilter[] {
  return normalizeEventTopicFilters(storedTopics(value).filter(isEventTopicFilter)) ?? [];
}

/** A stored category list, catalog order; anything unreadable reads as none (fail closed). */
export function parseStoredCustomerData(value: string | null | undefined): ProtectedCustomerData[] {
  try {
    const parsed = JSON.parse(value ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return PROTECTED_CUSTOMER_DATA.filter((category) => parsed.includes(category));
  } catch {
    return [];
  }
}

export function validateWebhookCustomerData(values: unknown): ProtectedCustomerData[] {
  if (!Array.isArray(values) || !values.every(isProtectedCustomerData)) {
    throw new ValidationError(`Customer data is a list of ${PROTECTED_CUSTOMER_DATA.join(", ")}.`, { field: "customerData" });
  }
  return PROTECTED_CUSTOMER_DATA.filter((category) => values.includes(category));
}

export function toWebhookSubscriptionView(row: WebhookSubscription): WebhookSubscriptionView {
  return {
    id: row.id,
    url: row.url,
    topics: parseStoredTopicFilters(row.topics),
    goneTopics: storedTopics(row.topics).filter(isGoneEvent),
    apiVersion: row.apiVersion,
    customerData: parseStoredCustomerData(row.customerData),
    description: row.description,
    status: row.status,
    disabledReason: row.disabledReason ?? null,
    disabledAt: row.disabledAt ?? null,
    failureStreak: Number(row.failureStreak),
    failingSince: row.failingSince ?? null,
    lastSuccessAt: row.lastSuccessAt ?? null,
    lastFailureAt: row.lastFailureAt ?? null,
    secretHint: row.secretHint,
    version: Number(row.version),
    appId: row.pluginId ?? null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

/** `whsec_` + 32 random bytes, base64url (43 characters). */
export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

function secretHint(secret: string): string {
  return secret.slice(-4);
}

/** A subscription's signing secret decrypts only on its own row. */
function secretOwner(id: string): CredentialOwner {
  return { table: "webhook_subscriptions", row: id, field: "secret_ciphertext" };
}

async function encryptSecret(id: string, secret: string, encryptionKey: string | undefined): Promise<string> {
  if (!encryptionKey) {
    throw new ServiceUnavailableError("CREDENTIAL_ENCRYPTION_KEY is required to store webhook signing secrets.");
  }
  return encryptCredential(secret, encryptionKey, secretOwner(id));
}

/** The plaintext secret for signing (v2, or v1 until its next rotation), or null when it cannot be read. */
export async function readWebhookSecret(
  row: Pick<WebhookSubscription, "id" | "secretCiphertext">,
  encryptionKey: string | undefined,
): Promise<string | null> {
  const read = await readStoredCredentialStrict(row.secretCiphertext, encryptionKey, "Webhook signing secret", secretOwner(row.id));
  // Only ciphertext is ever stored: a plaintext value is a corrupt row.
  if (read.error || !read.encrypted || !read.value.startsWith(WEBHOOK_SECRET_PREFIX)) return null;
  return read.value;
}

export function validateWebhookUrl(value: unknown): string {
  const check = checkOutboundUrl(value);
  if (!check.ok) {
    throw new ValidationError(describeOutboundUrlIssue(check.issue), { field: "url", issue: check.issue });
  }
  return check.url.toString();
}

export function validateWebhookTopics(values: unknown): EventTopicFilter[] {
  const gone = Array.isArray(values) ? values.find(isGoneEvent) : undefined;
  if (gone) throw new ValidationError(goneEventSentence(gone), { field: "topics" });
  const normalized = Array.isArray(values) ? normalizeEventTopicFilters(values) : null;
  if (!normalized || normalized.length === 0) {
    throw new ValidationError("Choose at least one event from the catalog.", { field: "topics" });
  }
  return normalized;
}

function validateDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ValidationError("Description must be text.", { field: "description" });
  const trimmed = value.trim();
  if (trimmed.length > WEBHOOK_DESCRIPTION_MAX_LENGTH) {
    throw new ValidationError(`Description must be at most ${WEBHOOK_DESCRIPTION_MAX_LENGTH} characters.`, { field: "description" });
  }
  return trimmed || null;
}

function newSubscriptionId(): string {
  return `whs_${crypto.randomUUID().replace(/-/g, "")}`;
}

export async function listWebhookSubscriptions(db: Database, owner?: WebhookOwner): Promise<WebhookSubscriptionView[]> {
  const rows = await db
    .select()
    .from(webhookSubscriptions)
    .where(owner ? eq(webhookSubscriptions.pluginId, owner.pluginId) : undefined)
    .orderBy(asc(webhookSubscriptions.createdAt), asc(webhookSubscriptions.id))
    .limit(MAX_WEBHOOK_SUBSCRIPTIONS)
    .all();
  return rows.map(toWebhookSubscriptionView);
}

/** Matches the subscription, and only the owner's when one is given. */
function ownedBy(id: string, owner: WebhookOwner | undefined) {
  return owner
    ? and(eq(webhookSubscriptions.id, id), eq(webhookSubscriptions.pluginId, owner.pluginId))
    : eq(webhookSubscriptions.id, id);
}

/** An app's endpoint must stay within its grant: an approved host, granted topics and customer data. */
function assertWithinAppAccess(
  owner: WebhookOwner | undefined,
  values: { url?: string; topics?: EventTopicFilter[]; customerData?: ProtectedCustomerData[] },
): void {
  if (!owner) return;
  if (values.url !== undefined) {
    const url = new URL(values.url);
    if (!isPluginHostAllowed(url.hostname, owner.access.allowedHosts, url.port)) {
      throw new ValidationError("The endpoint's host is not one of the app's approved hosts (allowedHosts).", { field: "url" });
    }
  }
  const ungranted = values.topics?.filter((topic) => !eventFilterCovered(topic, owner.access.topics)) ?? [];
  if (ungranted.length > 0) {
    throw new ValidationError(`The app's grant does not cover ${ungranted.join(", ")}: request the events in its manifest.`, { field: "topics" });
  }
  const unreadable = [...new Set(topicsOf(values.topics ?? [])
    .filter((topic) => !appReceivesTopic(owner.access, topic))
    .map((topic) => EVENT_TOPIC_RESOURCE[topic]))];
  if (unreadable.length > 0) {
    throw new AppError(403, "app_scope_required", `These events deliver ${unreadable.join(", ")} records, which the app may not read: request the scopes that read them, or name the topics it receives without them.`, { field: "topics" });
  }
  const hidden = values.customerData?.filter((category) => !owner.access.customerData.includes(category)) ?? [];
  if (hidden.length > 0) {
    throw new ValidationError(`The app may not read customer ${hidden.join(", ")} data.`, { field: "customerData" });
  }
}

export async function getWebhookSubscription(db: Database, id: string, owner?: WebhookOwner): Promise<WebhookSubscriptionView> {
  const row = await db.select().from(webhookSubscriptions).where(ownedBy(id, owner)).get();
  if (!row) throw new NotFoundError("Webhook not found");
  return toWebhookSubscriptionView(row);
}

async function assertUrlFree(db: Database, url: string, exceptId?: string): Promise<void> {
  const existing = await db
    .select({ id: webhookSubscriptions.id })
    .from(webhookSubscriptions)
    .where(eq(webhookSubscriptions.url, url))
    .get();
  if (existing && existing.id !== exceptId) {
    throw new ConflictError("A webhook for this URL already exists. Edit it instead.");
  }
}

export async function createWebhookSubscription(
  db: Database,
  input: { url: unknown; topics: unknown; description?: unknown; customerData?: unknown },
  options: { actorId: string | null; encryptionKey: string | undefined; owner?: WebhookOwner },
): Promise<{ subscription: WebhookSubscriptionView; secret: string }> {
  const url = validateWebhookUrl(input.url);
  const topics = validateWebhookTopics(input.topics);
  const customerData = input.customerData === undefined ? [] : validateWebhookCustomerData(input.customerData);
  const description = validateDescription(input.description);
  assertWithinAppAccess(options.owner, { url, topics, customerData });
  const count = await db
    .select({
      count: sql<number>`count(*)`,
      owned: options.owner ? sql<number>`sum(CASE WHEN ${webhookSubscriptions.pluginId} = ${options.owner.pluginId} THEN 1 ELSE 0 END)` : sql<number>`0`,
    })
    .from(webhookSubscriptions)
    .get();
  if (Number(count?.count ?? 0) >= MAX_WEBHOOK_SUBSCRIPTIONS) {
    throw new ConflictError(`A store can have at most ${MAX_WEBHOOK_SUBSCRIPTIONS} webhooks. Delete one first.`);
  }
  if (options.owner && Number(count?.owned ?? 0) >= MAX_APP_WEBHOOK_SUBSCRIPTIONS) {
    throw new ConflictError(`An app can have at most ${MAX_APP_WEBHOOK_SUBSCRIPTIONS} webhooks. Delete one first.`);
  }
  await assertUrlFree(db, url);

  const secret = generateWebhookSecret();
  const id = newSubscriptionId();
  const rows = await db
    .insert(webhookSubscriptions)
    .values({
      id,
      url,
      topics: JSON.stringify(topics),
      apiVersion: EVENTS_API_VERSION,
      customerData: JSON.stringify(customerData),
      description,
      secretCiphertext: await encryptSecret(id, secret, options.encryptionKey),
      secretHint: secretHint(secret),
      createdBy: options.actorId,
      pluginId: options.owner?.pluginId ?? null,
      createdAt: sql`unixepoch()`,
      eventStartExclusions: captureEventStartExclusions(),
    })
    .returning();
  return { subscription: toWebhookSubscriptionView(rows[0]!), secret };
}

type SubscriptionSet = SQLiteUpdateSetSource<typeof webhookSubscriptions>;

async function updateGuarded(
  db: Database,
  id: string,
  expectedVersion: number,
  values: SubscriptionSet,
  owner?: WebhookOwner,
): Promise<WebhookSubscriptionView> {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new ValidationError("expectedVersion must be a positive integer.", { field: "expectedVersion" });
  }
  const rows = await db
    .update(webhookSubscriptions)
    .set({ ...values, version: sql`${webhookSubscriptions.version} + 1`, updatedAt: sql`unixepoch()` })
    .where(and(ownedBy(id, owner), eq(webhookSubscriptions.version, expectedVersion)))
    .returning();
  if (rows[0]) return toWebhookSubscriptionView(rows[0]);
  const current = await db
    .select({ version: webhookSubscriptions.version })
    .from(webhookSubscriptions)
    .where(ownedBy(id, owner))
    .get();
  if (!current) throw new NotFoundError("Webhook not found");
  throw new WebhookVersionConflictError(id, expectedVersion, Number(current.version));
}

export async function updateWebhookSubscription(
  db: Database,
  id: string,
  input: {
    expectedVersion: number;
    url?: unknown;
    topics?: unknown;
    description?: unknown;
    customerData?: unknown;
    status?: "active" | "disabled";
  },
  owner?: WebhookOwner,
): Promise<WebhookSubscriptionView> {
  const values: SubscriptionSet = {};
  const url = input.url === undefined ? undefined : validateWebhookUrl(input.url);
  const topics = input.topics === undefined ? undefined : validateWebhookTopics(input.topics);
  const customerData = input.customerData === undefined ? undefined : validateWebhookCustomerData(input.customerData);
  assertWithinAppAccess(owner, { url, topics, customerData });
  if (url !== undefined) {
    await assertUrlFree(db, url, id);
    values.url = url;
  }
  if (topics !== undefined) values.topics = JSON.stringify(topics);
  if (input.description !== undefined) values.description = validateDescription(input.description);
  if (customerData !== undefined) values.customerData = JSON.stringify(customerData);
  if (input.status === "disabled") {
    Object.assign(values, {
      status: "disabled" as const,
      disabledReason: sql`COALESCE(${webhookSubscriptions.disabledReason}, 'manual')`,
      disabledAt: sql`COALESCE(${webhookSubscriptions.disabledAt}, unixepoch())`,
    });
  } else if (input.status === "active") {
    // Turning an endpoint back on starts a fresh health record.
    Object.assign(values, {
      status: "active" as const,
      disabledReason: null,
      disabledAt: null,
      failureStreak: 0,
      failingSince: null,
    });
  }
  return updateGuarded(db, id, input.expectedVersion, values, owner);
}

export async function rotateWebhookSecret(
  db: Database,
  id: string,
  options: { encryptionKey: string | undefined },
): Promise<{ subscription: WebhookSubscriptionView; secret: string }> {
  const secret = generateWebhookSecret();
  const ciphertext = await encryptSecret(id, secret, options.encryptionKey);
  const rows = await db
    .update(webhookSubscriptions)
    .set({
      secretCiphertext: ciphertext,
      secretHint: secretHint(secret),
      version: sql`${webhookSubscriptions.version} + 1`,
      updatedAt: sql`unixepoch()`,
    })
    .where(eq(webhookSubscriptions.id, id))
    .returning();
  if (!rows[0]) throw new NotFoundError("Webhook not found");
  return { subscription: toWebhookSubscriptionView(rows[0]), secret };
}

export async function deleteWebhookSubscription(
  db: Database,
  id: string,
  owner?: WebhookOwner,
  /** The version the caller read: a subscription changed since is refused (409) and kept. */
  expectedVersion?: number,
): Promise<void> {
  const rows = await db
    .delete(webhookSubscriptions)
    .where(expectedVersion === undefined ? ownedBy(id, owner) : and(ownedBy(id, owner), eq(webhookSubscriptions.version, expectedVersion)))
    .returning({ id: webhookSubscriptions.id });
  if (rows.length > 0) return;
  const current = expectedVersion === undefined
    ? undefined
    : await db.select({ version: webhookSubscriptions.version }).from(webhookSubscriptions).where(ownedBy(id, owner)).get();
  if (!current) throw new NotFoundError("Webhook not found");
  throw new WebhookVersionConflictError(id, expectedVersion!, Number(current.version));
}
