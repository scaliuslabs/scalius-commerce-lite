import type { Database } from "@scalius/database/client";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import type { Context } from "hono";
import {
  conversationTopicView,
  getBuyerThread,
  readConversationCartShare,
  readConversationTopics,
  type StaffConversationSummary,
  type StaffConversationThread,
  type ThreadRow,
} from "@scalius/core/modules/conversations";
import { translationScope, type TranslationScope } from "@scalius/core/modules/translations";
import { conversationTopicLabel, type ConversationTopic } from "@scalius/shared/conversation";
import { MARKET_PRESENCE_QUERY_PARAM } from "@scalius/shared/markets";
import { getPluginInstallation } from "@scalius/core/modules/plugins";
import { parseCustomChannelId, parseQualifiedProviderId } from "@scalius/shared/plugins/providers";
import { hydrateConversationProducts } from "./conversation-products";
import { projectConversationCartShare } from "./conversation-cart-share";

/** A buyer read's language for merchant words (topics): the page's presence (`?presence=bn-bd`), else the source words. */
export function buyerTranslation(c: Context): TranslationScope | null {
  return translationScope(new URL(c.req.url).searchParams.get(MARKET_PRESENCE_QUERY_PARAM));
}

/** The merchant's topics named in the scope's language (their own labels; the default label where a language has none). */
export async function buyerConversationTopics(db: Database, scope: TranslationScope | null): Promise<ConversationTopic[]> {
  return (await readConversationTopics(db)).map((topic) => ({ key: topic.key, label: conversationTopicLabel(topic, scope?.locale) }));
}

/** Threads' topic keys as readers see them (`{ key, label }`), labelled from one read of the merchant's list. */
export async function withTopicViews<T extends { topic: string | null }>(db: Database, items: readonly T[], scope: TranslationScope | null, topics?: readonly ConversationTopic[]) {
  const list = topics ?? (items.some((item) => item.topic) ? await buyerConversationTopics(db, scope) : []);
  return items.map((item) => ({ ...item, topic: conversationTopicView(item.topic, list) }));
}

export async function getBuyerConversationView(db: Database, thread: ThreadRow, options: { beforeSeq?: number; afterSeq?: number; scope?: TranslationScope | null } = {}) {
  const read = await getBuyerThread(db, thread, options);
  // A poll that found nothing new reads no settings: the topic keeps its key, its name is the reader's already.
  if (options.afterSeq !== undefined && read.messages.length === 0) {
    return { ...read, topic: read.topic ? { key: read.topic, label: null } : null };
  }
  const [threadView] = await withTopicViews(db, [read], options.scope ?? null);
  const view = await hydrateConversationProducts(db, threadView!);
  // Incremental polls need only newly arrived messages; sharing has its own
  // versioned endpoint and does not require repricing the whole cart each poll.
  if (options.afterSeq !== undefined) return view;
  const cartShare = await readConversationCartShare(db, thread.id);
  return { ...view, cartShare: cartShare ? await projectConversationCartShare(db, cartShare, { orderId: thread.orderId }) : null };
}

/**
 * Names the threads' channels for staff: an app's own channel (`<app id>:<key>`)
 * by the name its manifest gives it (one installation read per app on the
 * page), else its key; a built-in channel is named by the dashboard (null).
 */
async function withChannelNames<T extends Pick<StaffConversationSummary, "channel">>(db: Database, items: readonly T[]): Promise<Array<T & { channelName: string | null }>> {
  const apps = [...new Set(items.map((item) => item.channel && parseCustomChannelId(item.channel)?.appId).filter((appId): appId is string => Boolean(appId)))];
  const names = new Map<string, string>();
  for (const appId of apps) {
    const installation = await getPluginInstallation(db, appId);
    for (const provider of installation?.manifest.providers ?? []) {
      if (provider.kind !== "messaging") continue;
      for (const channel of provider.customChannels ?? []) {
        if (!names.has(`${appId}:${channel.key}`)) names.set(`${appId}:${channel.key}`, channel.name);
      }
    }
  }
  return items.map((item) => {
    const custom = item.channel ? parseCustomChannelId(item.channel) : null;
    return { ...item, channelName: custom ? names.get(item.channel!) ?? custom.key : null };
  });
}

/** The merchant's topics with every name they have: the inbox's topic filter. */
export async function staffConversationTopics(db: Database): Promise<Array<{ key: string; label: string; labels: Record<string, string> }>> {
  return (await readConversationTopics(db)).map((topic) => ({ key: topic.key, label: topic.label, labels: topic.labels ?? {} }));
}

/**
 * Staff threads as the dashboard reads them: an app channel named, and the
 * topic with every name it has (the dashboard picks its own language; a
 * removed topic keeps its key with no name). One read of the topic list.
 */
export async function presentStaffSummaries<T extends Pick<StaffConversationSummary, "channel" | "topic">>(
  db: Database,
  items: readonly T[],
  topics?: ReadonlyArray<{ key: string; label: string; labels: Record<string, string> }>,
) {
  const list = topics ?? (items.some((item) => item.topic) ? await staffConversationTopics(db) : []);
  return (await withChannelNames(db, items)).map((item) => {
    const topic = item.topic ? list.find((entry) => entry.key === item.topic) : undefined;
    return { ...item, topic: item.topic ? { key: item.topic, label: topic?.label ?? null, labels: topic?.labels ?? {} } : null };
  });
}

/** Whether the app a chat's replies go out through says it takes a photo (what the composer offers; the post asks again). */
async function takesPhotos(db: Database, providerId: string): Promise<boolean> {
  const { pluginId, providerId: id } = parseQualifiedProviderId(providerId)!;
  const installation = await getPluginInstallation(db, pluginId);
  return installation?.status === "active"
    && installation.manifest.providers.some((provider) => provider.kind === "messaging" && provider.id === id && provider.sendsPhotos === true);
}

/** One thread as this caller may read it: the order and its cases only with the caller's own right to orders. */
export async function presentStaffConversation(db: Database, permissions: ReadonlySet<string>, { channelProviderId, ...thread }: StaffConversationThread) {
  const [[named], sendsPhotos] = await Promise.all([
    presentStaffSummaries(db, [thread]),
    thread.channel ? channelProviderId !== null && takesPhotos(db, channelProviderId) : true,
  ]);
  const view = { ...named!, sendsPhotos };
  return hydrateConversationProducts(db, permissions.has(PERMISSIONS.ORDERS_VIEW) ? view : { ...view, order: null, cases: [] });
}
