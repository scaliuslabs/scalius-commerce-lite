// What an agent's write would reach outside the shop, so its owner is asked
// first. An assistant reads what strangers wrote (a note, a cart, a review)
// and a stranger can write an instruction; whatever it then does inside the
// shop stays there, but an address carries data out in its path and query,
// whoever opens it, and a message goes to whoever holds the number.
//
// One rule for every write of the dashboard, by the values it sends and not by
// a list of fields, so a new field or operation is held to it unasked:
// - an address on a host that is not the shop's own, that no owner allowed
//   (`@scalius/core/modules/agent-access` allowed hosts) and that the record
//   does not already carry, word for word;
// - a message to a contact that is not the one the agent acts for.
import type { Database } from "@scalius/database/client";
import { getDb } from "@scalius/database/client";
import { inventoryLocations, user } from "@scalius/database/schema";
import { addressesIn, callable, hostOfAddress, isSharedHost, type FoundAddress } from "@scalius/shared/outside-address";
import { eq } from "drizzle-orm";
import type { AgentOperationPolicy } from "../openapi/agent-operation-manifest";
import type { AgentOperationInput } from "./dispatch-error";
import { UNTRUSTED_LABEL } from "./mcp/untrusted";
import type { AgentPrincipal } from "./types";

export interface OutsideReach {
  /** The addresses that ask, each once. */
  addresses: FoundAddress[];
  /** The contacts that ask: the input field and the number or email as sent. */
  recipients: Array<{ field: string; value: string }>;
}

type ReachingOperation = Pick<AgentOperationPolicy, "operationId" | "risk" | "surface">;

/**
 * Operations that send the agent's own words at once to a contact the request
 * names, and that no other rule makes wait. outside.census.test.ts holds every
 * write that takes a contact to this list or to why it needs none.
 */
export const SENDS_TO: Readonly<Record<string, readonly string[]>> = {
  "dashboard.notifications.template_test_send": ["phone", "email"],
};

/**
 * Operations whose words a buyer reads on a phone, which offers to call every
 * number and write to every email address in them: those that are not the
 * shop's ask too.
 */
export const READ_BY_BUYERS: ReadonlySet<string> = new Set([
  "dashboard.conversations.post",
  "dashboard.conversations.order_post",
  "dashboard.conversations.saved_replies.create",
  "dashboard.conversations.saved_replies.update",
  "dashboard.resources.conversations.messages_create",
  "dashboard.reviews.reply",
  "dashboard.resources.reviews.reply",
]);

/** The read whose answer holds what a write replaces, where it is not the resource's own `.get`. */
export const STORED_BY: Readonly<Record<string, string>> = {
  "dashboard.theme.page_draft_update": "dashboard.theme.page_draft_get",
  "dashboard.theme.draft_save": "dashboard.theme.document_get",
  "dashboard.theme.draft_patch": "dashboard.theme.document_get",
  "dashboard.navigation.items_update": "dashboard.navigation.menus_get",
  "dashboard.settings.business_update": "dashboard.settings.business_get",
  "dashboard.seo.settings_update": "dashboard.seo.settings_get",
};

/** The addresses and contacts this request names outside the shop, or null when it asks nothing. */
export async function outsideReach(
  operation: ReachingOperation,
  input: AgentOperationInput,
  principal: AgentPrincipal,
  env: Env,
  ctx: ExecutionContext,
): Promise<OutsideReach | null> {
  if (operation.risk === "read" || operation.surface !== "dashboard") return null;
  const db = getDb(env);
  const [addresses, recipients] = await Promise.all([
    unknownAddresses(db, operation, input, principal, env, ctx),
    otherRecipients(db, operation, input, principal),
  ]);
  return addresses.length > 0 || recipients.length > 0 ? { addresses, recipients } : null;
}

async function unknownAddresses(
  db: Database,
  operation: ReachingOperation,
  input: AgentOperationInput,
  principal: AgentPrincipal,
  env: Env,
  ctx: ExecutionContext,
): Promise<FoundAddress[]> {
  const contacts = READ_BY_BUYERS.has(operation.operationId);
  const named = [...addressesIn(input.body, "body", contacts), ...addressesIn(input.query, "query")];
  // Most writes name none: they cost this scan and nothing else.
  if (named.length === 0) return [];
  const known = await knownNames(db, env, contacts);
  const unknown = named.filter(({ host, address }) => !known.has(address) && (isSharedHost(host) || address.startsWith("mailto:") || !known.has(host)));
  if (unknown.length === 0) return [];
  const stored = await storedAddresses(operation, input, principal, env, ctx);
  const asking = new Map<string, FoundAddress>();
  for (const found of unknown) if (!stored.has(found.address)) asking.set(`${found.field}\n${found.address}`, asking.get(`${found.field}\n${found.address}`) ?? found);
  return [...asking.values()];
}

/** The shop's own hosts, its phones and emails when buyers would call or write to them, and what an owner allowed. */
async function knownNames(db: Database, env: Env, contacts: boolean): Promise<ReadonlySet<string>> {
  const [{ allowedName, listAgentHosts }, { getPlatformSettings }] = await Promise.all([
    import("@scalius/core/modules/agent-access"),
    import("@scalius/core/modules/platform"),
  ]);
  const [allowed, platform, own] = await Promise.all([listAgentHosts(db), getPlatformSettings(db), contacts ? shopContacts(db) : []]);
  const addresses = [
    platform.storefrontUrl, platform.apiUrl, platform.dashboardUrl, platform.mediaUrl,
    env.STOREFRONT_URL, env.PUBLIC_API_BASE_URL, env.BETTER_AUTH_URL,
  ];
  return new Set([...allowed.map(allowedName), ...own, ...addresses.flatMap((address) => (address && hostOfAddress(address)) || [])]);
}

/** The phones and emails the shop shows buyers itself: its own details and its branches'. */
async function shopContacts(db: Database): Promise<string[]> {
  const { getBusinessSettings } = await import("@scalius/core/modules/settings");
  const [business, branches] = await Promise.all([getBusinessSettings(db), db.select({ phone: inventoryLocations.phone }).from(inventoryLocations)]);
  const phones = [business.phone, ...branches.map(({ phone }) => phone)].flatMap((phone) => (phone && callable(phone)) || []);
  return [...phones.map((phone) => `tel:${phone}`), ...(business.email ? [`mailto:${business.email.toLowerCase()}`] : [])];
}

/** Every address the record already carries in the shop's own words: sent again as it is, it asks nothing. */
async function storedAddresses(
  operation: ReachingOperation,
  input: AgentOperationInput,
  principal: AgentPrincipal,
  env: Env,
  ctx: ExecutionContext,
): Promise<ReadonlySet<string>> {
  const none = new Set<string>();
  // A create replaces nothing.
  if (!STORED_BY[operation.operationId] && Object.keys(input.path ?? {}).length === 0) return none;
  try {
    const [{ AGENT_OPERATIONS_BY_ID }, { dispatchAgentOperation }] = await Promise.all([
      import("../generated/agent-operations.gen"),
      import("./dispatch"),
    ]);
    const read = AGENT_OPERATIONS_BY_ID[STORED_BY[operation.operationId] ?? `${operation.operationId.slice(0, operation.operationId.lastIndexOf("."))}.get`];
    if (!read || read.risk !== "read") return none;
    const path: Record<string, string | number | boolean> = {};
    for (const name of read.pathTemplate.match(/\{([^}]+)\}/g)?.map((part) => part.slice(1, -1)) ?? []) {
      const value = input.path?.[name];
      if (value === undefined) return none;
      path[name] = value;
    }
    const result = await dispatchAgentOperation({ operation: read, input: { path }, principal, env, ctx });
    if (!result.ok) return none;
    return new Set(addressesIn(withoutStrangers(result.data), "", READ_BY_BUYERS.has(operation.operationId)).map(({ address }) => address));
  } catch {
    // What cannot be compared is new.
    return none;
  }
}

/** A read without the values strangers wrote: an address in a buyer's note is not the shop's. */
function withoutStrangers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutStrangers);
  if (!value || typeof value !== "object") return value;
  if (Object.hasOwn(value, UNTRUSTED_LABEL)) return null;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutStrangers(item)]));
}

async function otherRecipients(
  db: Database,
  operation: ReachingOperation,
  input: AgentOperationInput,
  principal: AgentPrincipal,
): Promise<OutsideReach["recipients"]> {
  const fields = SENDS_TO[operation.operationId];
  const body = input.body;
  if (!fields || !body || typeof body !== "object" || Array.isArray(body)) return [];
  const sent = fields.flatMap((field) => {
    const value = (body as Record<string, unknown>)[field];
    return typeof value === "string" && value.trim() ? [{ field: `body.${field}`, value }] : [];
  });
  if (sent.length === 0) return [];
  // A staff account has a verified email and no phone, so every number asks.
  const owner = await db.select({ email: user.email }).from(user).where(eq(user.id, principal.ownerUserId)).get();
  return sent.filter(({ value }) => value.trim().toLowerCase() !== owner?.email.toLowerCase());
}
