// Chat inbox (`acme.chat`): a WhatsApp and Messenger channel as an app, with
// no core edit, and a channel of its own, LINE
// (`customChannels`: `acme.chat:line` on the wire). Its messaging provider
// carries all three both ways:
//
// - `verifyWebhook`: the channel's pushes, signed with a header the app
//   checks, become buyer messages and delivery receipts (the platform files
//   each message once per message id in the contact's thread). The
//   subscription check (a GET with `hub.challenge`) is echoed back.
// - `send`: a staff reply goes out once per idempotency key (its `outbox`
//   object), answering the channel's message id for receipts. It takes a photo
//   beside the words (`sendsPhotos`): an address the channel fetches.
// - `locateMedia`: where the store fetches a buyer's photo. One that came with
//   an address is there; for one that came as an id, the account's token opens
//   it. The store does the fetching, so no photo passes through the app.
//
// It also helps the store on the stable inbox operations: on
// `conversation.message_received` it reads the thread and its line
// (`read_conversations`) and, on a contact's first message, posts one
// acknowledgement through `conversations.create_message`
// (`write_conversations`), keyed by the thread so a redelivery posts nothing.
// And it sells in the chat. A seller (or their assistant) sends the items, the
// address and the name and number the buyer gave to `offer`; the app asks the store what delivery costs there and
// writes the options into the thread. The buyer answers with a number, and the
// app places the order at the store's price and sends the pay link, which it
// never sees itself (`payLink`). A day later it reminds a buyer who has not
// paid: in words while WhatsApp still takes them, else by the merchant's own
// template. Every step is keyed by the buyer's message, so a redelivery repeats
// nothing.
// Beside each chat in the inbox it shows the sale it is in (`admin.cards` on `conversation`), and its action hands the
// chat to who presses it (`conversations.update`). Its page lists the sales, each a link to its chat.
// On the store's pages it shows a chat button (`float.button`, src/storefront.tsx): a link that needs no JavaScript, and
// with it (src/islands/contact.ts) a panel in the same box.
// Deterministic and offline: a test fixture, not a shipped app.

import {
  adminContext,
  adminLocale,
  defineMessagingProvider,
  definePlugin,
  PLUGIN_API_VERSION,
  type OperationInput,
  type PluginContext,
  type PluginEvent,
  type PluginJobHandler,
  type PluginManifestInput,
  type PluginRouteRequest,
  type PluginRouteResponse,
  ProviderError,
  t,
  ui,
} from "@scalius/plugin-sdk";

export const CHAT_PROVIDER = "acme.chat:channels";
/** The app's own channel as the wire carries it. */
export const LINE_CHANNEL = "acme.chat:line";
/** The fixture channel's push signature (a test value, not a secret). */
export const CHAT_WEBHOOK_SIGNATURE = "acme-chat-test-signature";
/** Where the fixture channel keeps what buyers send, by its media id. */
export const CHAT_MEDIA_HOST = "media.acme-chat.example";
export const CHAT_ACKNOWLEDGEMENT = "Thanks for your message! A teammate will reply here shortly.";

export const manifest = {
  id: "acme.chat",
  name: "Chat inbox",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Brings WhatsApp and Messenger chats into the store's inbox and sends staff replies back on the channel.",
  author: { name: "Acme" },
  // The contact's name and number are protected customer data.
  scopes: ["read_conversations", "write_conversations", "read_customers", "read_customer_names", "read_customer_phones", "read_orders", "write_orders"],
  events: ["conversation.message_received"],
  // Where the store may fetch buyers' photos: the channel's own hosts, and the ones it redirects to.
  allowedHosts: [CHAT_MEDIA_HOST, "*.cdn.acme-chat.example"],
  routes: {
    admin: [
      { name: "offer", methods: ["POST"] },
      { name: "sale", methods: ["GET"] },
      { name: "take", methods: ["POST"] },
      { name: "sales", methods: ["GET"] },
    ],
  },
  admin: {
    pages: [{ id: "sales", title: "Sales in chats", route: "sales" }],
    cards: [{ id: "sale", target: "conversation", title: "Sale in this chat", route: "sale" }],
    actions: [{ id: "take", target: "conversation", label: "Take this chat", route: "take" }],
  },
  jobs: [{ name: "remind", title: "Remind a buyer to pay" }],
  settings: [
    { key: "token", label: "Access token", type: "secret", help: "From your chat account. It opens the photos buyers send." },
    { key: "sales_topic", label: "Topic for sales", type: "text", help: "The key of one of your conversation topics: a chat someone takes is filed under it." },
    { key: "reminder_template", label: "Reminder template", type: "text", help: "The name of a template approved in your WhatsApp account, with the pay link as its one value." },
    { key: "reminder_language", label: "Its language", type: "text", default: "en", help: "As WhatsApp lists it: en, en_US or bn." },
    // The number is the storefront's to know (`public`): the button links to it.
    { key: "whatsapp", label: "WhatsApp number", type: "text", default: "", maxLength: 20, public: true, help: "With its country code. The store's pages then show a chat button." },
  ],
  objects: {
    sales: {
      name: "Sales in a chat",
      fields: [
        { key: "offer", name: "Items and address", type: "json" },
        // The buyer is erased with the record: it holds whom the order is for.
        { key: "phone", name: "Phone", type: "single_line_text", contact: { onErase: "delete" } },
        { key: "name", name: "Name", type: "single_line_text" },
        { key: "options", name: "Delivery options", type: "json" },
        { key: "chosen_by", name: "The buyer's answer", type: "single_line_text" },
      ],
    },
    // These two hold whom a line went to or came from, so they go with the buyer as well.
    outbox: {
      name: "Sent replies",
      fields: [
        { key: "to", name: "To", type: "single_line_text", contact: { onErase: "delete" } },
        { key: "channel", name: "Channel", type: "single_line_text" },
        { key: "calls", name: "Calls", type: "integer" },
        { key: "photo", name: "With a photo", type: "boolean" },
      ],
    },
    seen: {
      name: "Received lines",
      fields: [
        { key: "conversation_id", name: "Conversation", type: "single_line_text" },
        { key: "body", name: "Body", type: "multi_line_text" },
        { key: "contact", name: "Contact", type: "single_line_text", contact: { onErase: "delete" } },
      ],
    },
  },
  storefront: {
    components: [{ type: "contact", name: "Chat button", targets: ["float.button"], settings: [] }],
    islands: [{ name: "contact" }],
    stylesheet: true,
  },
  providers: {
    messaging: [{
      id: "channels",
      name: "Acme Chat",
      channels: ["whatsapp", "messenger"],
      customChannels: [{ key: "line", name: "LINE" }],
      operations: ["verifyWebhook", "locateMedia"],
      // The outbox object applies a send once per key.
      dedupesOnIdempotencyKey: true,
      sendsPhotos: true,
    }],
  },
} satisfies PluginManifestInput;

// The words are the buyer's, and may carry a pay link; a photo's address opens it to anybody: both are handed on and never kept.
interface OutboxRecord extends Record<string, unknown> { to: string; channel: string; calls: number; photo: boolean }

const channelProvider = defineMessagingProvider({
  async send(input, ctx) {
    const key = input.idempotencyKey ?? `${input.to}:${input.text ?? ""}`.slice(0, 120);
    const outbox = ctx.objects.outbox!;
    const sent = await outbox.get(key) as OutboxRecord | null;
    if (sent) {
      await outbox.update(key, { calls: sent.calls + 1 });
    } else {
      await outbox.put(key, { to: input.to, channel: input.channel, calls: 1, photo: input.photo !== undefined });
    }
    return { providerRef: `wamid.out.${key}` };
  },
  async verifyWebhook(request) {
    // The channel's subscription check: echo the challenge it sent.
    if (request.method === "GET") {
      if (request.query["hub.verify_token"] !== CHAT_WEBHOOK_SIGNATURE) return { status: "invalid", reason: "Bad verify token", rejectStatus: 403 };
      return { status: "ignored", reason: "Subscription check", reply: { status: 200, text: request.query["hub.challenge"] ?? "" } };
    }
    if (request.headers["x-acme-chat-signature"] !== CHAT_WEBHOOK_SIGNATURE) return { status: "invalid", reason: "Bad signature" };
    const body = JSON.parse(request.rawBody) as { events?: unknown[] };
    if (!Array.isArray(body.events) || body.events.length === 0) return { status: "ignored", reason: "Nothing for the inbox" };
    return { status: "events", events: body.events as never };
  },
  async locateMedia({ attachment }, ctx) {
    if (attachment.url) return { url: attachment.url };
    const token = ctx.settings.token;
    if (!token) throw new ProviderError("misconfigured", { en: "Enter the access token of your chat account.", bn: "আপনার চ্যাট অ্যাকাউন্টের অ্যাক্সেস টোকেন দিন।" });
    return { url: `https://${CHAT_MEDIA_HOST}/${encodeURIComponent(attachment.ref!)}`, headers: { authorization: `Bearer ${String(token)}` } };
  },
});

type Offer = Pick<OperationInput<"orders.quote">["body"], "items" | "shippingAddress">;
interface Sale extends Record<string, unknown> {
  offer: Offer;
  /** What the buyer said in the chat; on WhatsApp the number they write from. */
  name: string;
  phone: string;
  options: Array<{ shippingMethodId: string; name: string }>;
  chosen_by?: string | null;
}

/** One reply in the thread, once per key; `payLink` puts that order's link where the words say `{payLink}`. */
async function reply(ctx: PluginContext, conversationId: string, body: string, idempotencyKey: string, payLink?: string): Promise<void> {
  const posted = await ctx.api.call("conversations.create_message", { path: { id: conversationId }, body: { body, visibility: "public", ...(payLink ? { payLink } : {}) }, idempotencyKey });
  if (!posted.ok) throw new Error(`conversations.create_message failed: ${posted.error?.code ?? posted.status}`);
}

/** Staff name the items, the address and whom it is for: the buyer is asked how it should reach them, each way at the store's price. */
async function offer(request: PluginRouteRequest, ctx: PluginContext): Promise<PluginRouteResponse> {
  const { conversationId, contact, items, shippingAddress } = request.body as { conversationId: string; contact: { name: string; phone: string } } & Offer;
  const asked: Offer = { items, shippingAddress };
  const priced = await ctx.api.call("orders.quote", { body: { ...asked, shippingMinor: "store" } });
  if (!priced.ok || !priced.data) return { status: 422, body: { error: priced.error?.message } };
  const { currency, subtotalMinor, deliveryOptions } = priced.data.quote;
  if (!deliveryOptions?.length) return { status: 422, body: { error: "The store does not deliver to this address." } };
  await ctx.objects.sales!.put(conversationId, { offer: asked, ...contact, options: deliveryOptions.map(({ shippingMethodId, name }) => ({ shippingMethodId, name })), chosen_by: null });
  const amount = (amountMinor: number) => t(ctx, { words: "{amount}", values: { amount: { amountMinor, currency } } });
  await reply(ctx, conversationId, [
    `Your items come to ${amount(subtotalMinor)}. How should we send them? Answer with a number.`,
    ...deliveryOptions.map((option, index) => `${index + 1}. ${option.name}: ${amount(option.amountMinor)}`),
  ].join("\n"), `acme-chat-offer:${request.headers["idempotency-key"] ?? crypto.randomUUID()}`);
  return { body: { options: deliveryOptions.length } };
}

const ADMIN_TEXT = {
  en: { none: "No sale in this chat yet.", buyer: "Buyer", phone: "Phone", state: "State", waiting: "Waiting for the buyer's answer", ordered: "Ordered", open: "Open the chat", taken: "This chat is yours", changed: "The chat changed. Try again.", failed: "The chat could not be taken." },
  bn: { none: "এই চ্যাটে এখনও কোনো বিক্রি নেই।", buyer: "ক্রেতা", phone: "ফোন", state: "অবস্থা", waiting: "ক্রেতার উত্তরের অপেক্ষায়", ordered: "অর্ডার হয়েছে", open: "চ্যাট খুলুন", taken: "চ্যাটটি এখন আপনার", changed: "চ্যাটটি বদলে গেছে। আবার চেষ্টা করুন।", failed: "চ্যাটটি নেওয়া যায়নি।" },
} as const;

/** The card beside a chat: what is being sold in it. */
async function saleCard(request: PluginRouteRequest, ctx: PluginContext): Promise<PluginRouteResponse> {
  const { id, locale } = adminContext(request);
  const words = ADMIN_TEXT[locale];
  const sale = id ? await ctx.objects.sales!.get(id) as Sale | null : null;
  if (!sale) return { body: ui.view([ui.text(words.none)]) };
  return { body: ui.view([ui.keyValue([
    { label: words.buyer, value: sale.name },
    { label: words.phone, value: sale.phone },
    { label: words.state, value: sale.chosen_by ? words.ordered : words.waiting },
  ])]) };
}

/** Hands the chat to who pressed the button, open again and under the sales topic: as their own rights allow, and only as it was read. */
async function takeChat(request: PluginRouteRequest, ctx: PluginContext): Promise<PluginRouteResponse> {
  const { id, locale } = adminContext(request);
  const words = ADMIN_TEXT[locale];
  const read = id ? await ctx.api.call("conversations.get", { path: { id } }) : null;
  if (!id || !read?.ok || !read.data) return { body: ui.result({ toast: { message: words.failed, tone: "critical" } }) };
  const topic = ctx.settings.sales_topic;
  const taken = await ctx.api.call("conversations.update", {
    path: { id },
    body: { expectedRevision: read.data.conversation.revision, assigneeUserId: request.staffId, status: "open", ...(topic ? { topic: String(topic) } : {}) },
  });
  if (taken.ok) return { body: ui.result({ toast: words.taken, refresh: true }) };
  return { body: ui.result({ toast: { message: taken.error?.code === "conversation_revision_conflict" ? words.changed : words.failed, tone: "critical" } }) };
}

/** The app's page: its latest sales, each a link to its chat. */
async function salesPage(request: PluginRouteRequest, ctx: PluginContext): Promise<PluginRouteResponse> {
  const words = ADMIN_TEXT[adminLocale(request)];
  const { records } = await ctx.objects.sales!.query({ limit: 20 });
  return { body: ui.page(records.length === 0 ? [ui.empty(words.none)] : records.map(({ id, data }) =>
    ui.card(String(data.name), [ui.text(data.chosen_by ? words.ordered : words.waiting), ui.link(words.open, ui.to.resource("conversation", id))]))) };
}

/** The buyer's number is their choice: the order is placed at the total just quoted, and its pay link goes out. */
async function takeOrder(ctx: PluginContext, sale: Sale, choice: { conversationId: string; messageId: string; number: number }): Promise<void> {
  const { conversationId, messageId } = choice;
  const option = sale.options[choice.number - 1];
  if (!option) return reply(ctx, conversationId, `Answer with a number from 1 to ${sale.options.length}.`, `acme-chat-again:${messageId}`);
  const order = { ...sale.offer, shippingMethodId: option.shippingMethodId, shippingMinor: "store" as const };
  const priced = await ctx.api.call("orders.quote", { body: order });
  if (!priced.ok || !priced.data) throw new Error(`orders.quote failed: ${priced.error?.code ?? priced.status}`);
  const placed = await ctx.api.call("orders.create", { body: { ...order, contact: { name: sale.name, phone: sale.phone }, conversationId, expectedTotalMinor: priced.data.quote.totalMinor }, idempotencyKey: `acme-chat-order:${messageId}` });
  if (!placed.ok || !placed.data) throw new Error(`orders.create failed: ${placed.error?.code ?? placed.status}`);
  await ctx.objects.sales!.put(conversationId, { ...sale, chosen_by: messageId });
  const { id, totalMinor, currency } = placed.data.order;
  const total = t(ctx, { words: "{amount}", values: { amount: { amountMinor: totalMinor, currency } } });
  await reply(ctx, conversationId, `Thank you! The total is ${total}. Pay now: {payLink}\nOr pay in cash when it arrives.`, `acme-chat-pay:${id}`, id);
  await ctx.jobs.start("remind", { key: `remind:${id}`, input: { orderId: id }, at: new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString() });
}

/** Words while the buyer's 24 hours last, else the merchant's template; an order paid since is refused, and that is the end of it. */
const remind: PluginJobHandler = async (ctx, job) => {
  const { orderId } = job.input as { orderId: string };
  const { reminder_template: name, reminder_language: language } = ctx.settings as { reminder_template?: string; reminder_language?: string };
  const answer = await ctx.messaging.chat({
    to: { order: orderId },
    text: { en: "Your order is waiting for you. You can pay here: {payLink}", bn: "আপনার অর্ডার অপেক্ষায় আছে। এখানে টাকা দিতে পারেন: {payLink}" },
    ...(name ? { template: { name, language: language || "en", parameters: ["{payLink}"] } } : {}),
    payLink: orderId,
    idempotencyKey: `acme-chat-remind:${orderId}`,
  });
  return answer.status === "later" ? { at: answer.at } : { done: true };
};

/** Mirrors the buyer's line, takes their choice when one was asked, and greets a contact on their first message. */
async function onMessage(event: PluginEvent, ctx: PluginContext): Promise<void> {
  const conversationId = typeof event.facts.conversationId === "string" ? event.facts.conversationId : "";
  const messageId = typeof event.facts.messageId === "string" ? event.facts.messageId : "";
  if (!conversationId || !messageId || typeof event.facts.channel !== "string") return;
  const thread = await ctx.api.call("conversations.get", { path: { id: conversationId } });
  if (!thread.ok || !thread.data) throw new Error(`conversations.get failed: ${thread.error?.code ?? thread.status}`);
  const lines = await ctx.api.call("conversations.list_messages", { path: { id: conversationId }, query: { limit: 50 } });
  if (!lines.ok || !lines.data) throw new Error(`conversations.list_messages failed: ${lines.error?.code ?? lines.status}`);
  const line = lines.data.messages.find((message) => message.id === messageId);
  await ctx.objects.seen!.put(messageId, {
    conversation_id: conversationId,
    body: line?.body ?? "",
    contact: thread.data.conversation.contact?.address ?? "",
  });
  const sale = await ctx.objects.sales!.get(conversationId) as Sale | null;
  if (sale && (!sale.chosen_by || sale.chosen_by === messageId)) {
    await takeOrder(ctx, sale, { conversationId, messageId, number: Number.parseInt(line?.body ?? "", 10) });
    return;
  }
  if (event.facts.seq !== 1) return;
  const ack = await ctx.api.call("conversations.create_message", {
    path: { id: conversationId },
    body: { body: CHAT_ACKNOWLEDGEMENT, visibility: "public" },
    idempotencyKey: `acme-chat-ack:${conversationId}`,
  });
  if (!ack.ok) throw new Error(`conversations.create_message failed: ${ack.error?.code ?? ack.status}`);
}

export default definePlugin({
  manifest,
  providers: { channels: channelProvider },
  routes: { admin: { offer, sale: saleCard, take: takeChat, sales: salesPage } },
  jobs: { remind },
  events: { "conversation.message_received": onMessage },
});
