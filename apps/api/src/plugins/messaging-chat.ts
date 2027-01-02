// `ctx.messaging.chat`: a message an app starts where buyers chat. Rights, the
// person, keys, consent and limits are the other messages' own (./messaging.ts);
// this file only decides which of the words may go, and on what:
//
//   - free words (`text`) go in a thread the buyer opened: the one they wrote on
//     last (or `channel`'s), through the app that carries it. WhatsApp, Messenger
//     and Instagram take them for 24 hours after the buyer's last message; the
//     thread knows when that was, so no provider is asked;
//   - else the `template` goes on WhatsApp, to their number, through the sender the
//     merchant chose (Settings, Notifications), or the app that carries the thread;
//   - else nothing goes, and the answer says which: nobody to reach there
//     (`no_contact`), or words the channel takes no more (`window_closed`).
//
// What went is filed in the buyer's thread, a pay link only as a word for it. A
// buyer who never wrote has no thread, and none is made for a template.

import { PAY_LINK_MARK, chatWindowOpen, type Buyer, type PluginMessageResult } from "@scalius/shared/plugins/messaging";
import type { AppText } from "@scalius/shared/plugins/reader-text";
import { appChatTemplateSchema, messagingChannelSchema, type MessageSent, type MessagingChannel } from "@scalius/shared/plugins/providers";
import { PluginError } from "@scalius/core/modules/plugins";
import { mayHaveGone, resolveAppProvider, sendFailureOf } from "@scalius/core/integrations/provider-port";
import type { BuyerChatThread } from "@scalius/core/modules/conversations";
import { payLinkShown } from "../notification-content/message-pay-link";
import {
  marketingPermission, messagingRuntime, payLinkWriter, contactOf, refused, requirePerson, sendMarketing, sendOnce, sentUnderKey, smsNumber, textsIn,
  type Addressed, type PluginMessagingContext,
} from "./messaging";

export type ChatInput = Addressed & {
  text?: AppText;
  template?: { name: string; language: string; parameters?: string[] };
  channel?: MessagingChannel;
};

/** How long one channel send may take before its outcome counts as unknown. */
const SEND_TIMEOUT_MS = 15_000;

const invalid = (message: string) => new PluginError("messaging_invalid", message);

export async function sendPluginChat(context: PluginMessagingContext, input: ChatInput): Promise<PluginMessageResult> {
  textsIn("chat", input);
  if (input.text === undefined && input.template === undefined) throw invalid("Give text, a template, or both: text goes within 24 hours of the buyer's last message, the template after it.");
  const named = input.template === undefined ? null : appChatTemplateSchema.safeParse(input.template);
  if (named && !named.success) throw invalid(`template: ${named.error.issues[0]?.message ?? "name, language and parameters"} It takes name and language (en_US, bn) as the merchant's WhatsApp account lists them, and parameters in order.`);
  const template = named?.data ?? null;
  const only = input.channel;
  if (only !== undefined && !messagingChannelSchema.safeParse(only).success) throw invalid("channel is whatsapp, messenger, instagram, telegram, viber or <app id>:<key>.");
  if (input.text === undefined && only !== undefined && only !== "whatsapp") throw invalid("Only WhatsApp takes a template: give text for this channel.");
  const person = requirePerson(context, "chat", input) as Buyer;

  // Consent is given for WhatsApp alone: the other channels' rules know none.
  if (input.marketing === true && only !== undefined && only !== "whatsapp") return refused("no_consent");
  const allowed = input.marketing === true ? await marketingPermission(context, person, "whatsapp") : null;
  if (input.marketing === true && !allowed) return refused("no_consent");
  const buyer = await contactOf(context, person);
  // A checkout never placed: writing about it is marketing, which asks consent.
  if (!allowed && "order" in person && Number(buyer.known) !== 1) return refused("no_contact");
  const language = allowed?.permission.language ?? buyer.language;

  const { db, encryptionKey, appProviders } = await messagingRuntime(context);
  const phone = await smsNumber(context, allowed ? allowed.permission.contact : buyer.phone);
  const { buyerChatThreads, fileSentChannelMessage } = await import("@scalius/core/modules/conversations");
  const now = Math.floor(Date.now() / 1000);
  // About an order: the chat it was placed in, and WhatsApp at its number. Its customer's other chats may be somebody
  // else's, who typed a number there that its real owner bought with.
  const taken = allowed ? null : buyer.conversationId;
  const threads = (await buyerChatThreads(db, { customerId: "customer" in person ? buyer.customerId : null, phone, conversationId: taken })).filter((thread) =>
    (only === undefined ? !allowed || thread.channel === "whatsapp" : thread.channel === only)
    // On WhatsApp the number decides: an order's own, the subscribed one, never another the customer has.
    && (thread.channel !== "whatsapp" || thread.address === phone || thread.conversationId === taken || (phone === null && !allowed && "customer" in person)));
  const open = input.text === undefined ? undefined : threads.find((thread) => chatWindowOpen(thread.channel, thread.lastInboundAt, now));
  const whatsApp = only === undefined || only === "whatsapp" ? threads.find((thread) => thread.channel === "whatsapp") : undefined;
  const number = only === undefined || only === "whatsapp" ? whatsApp?.address ?? phone : null;
  if (!open && !(template && number)) {
    if (threads.length === 0 && !number) return refused("no_contact");
    // A repeat of a message that went while the window was open is that message.
    return await sentUnderKey(context, "chat", input.idempotencyKey) ?? refused("window_closed");
  }
  const thread = open ?? whatsApp;
  const to = open?.address ?? number!;

  const words = open ? textsIn("chat", input, language).text! : null;
  const footer = allowed && open ? `\n\n${allowed.permission.footer.text}\n${allowed.permission.footer.unsubscribeLabel}: ${allowed.permission.unsubscribeUrl}` : "";
  const carrier = open ? await threadCarrier(open) : await templateSender();
  const reader = { ...(open && open.channel !== "whatsapp" ? {} : { phone: to }), conversationId: thread?.conversationId };

  const send = async (providerKey: string | undefined) => {
    const link = await payLinkWriter(context, input.payLink, reader, providerKey);
    const shown = await payLinkWords();
    const file = (sent: { providerRef?: string | null; failure?: string }) => thread && fileSentChannelMessage(db, {
      conversationId: thread.conversationId, providerId: carrier.id, appId: context.pluginId, approverId: context.approverId, body: shown, ...sent,
    }).catch((error: unknown) => {
      // The message is out: a thread that could not take it never sends it again.
      console.warn("[plugins] a chat message could not be filed in its thread", { pluginId: context.pluginId, conversationId: thread.conversationId, error: error instanceof Error ? error.name : typeof error });
    });
    let sent: MessageSent;
    try {
      sent = await carrier.send({ fill: link.fill, key: providerKey });
    } catch (error) {
      const { REPLY_FAILURES } = await import("@scalius/core/modules/notifications");
      if (mayHaveGone(sendFailureOf(error))) await file({ failure: REPLY_FAILURES.unconfirmed });
      throw error;
    }
    await file({ providerRef: sent.providerRef });
    await link.went("chat");
  };
  return allowed
    ? sendMarketing(context, allowed, input.idempotencyKey, "chat", send)
    : sendOnce(context, input.idempotencyKey, send, "chat", to);

  /** The message as its thread keeps it: the pay link a word, the unsubscribe line left out. */
  async function payLinkWords(): Promise<string> {
    const link = payLinkShown(language);
    const kept = words ?? `[${template!.name}] ${template!.parameters.join(", ")}`.trim();
    return kept.replaceAll(PAY_LINK_MARK, link);
  }

  type Carrier = { id: string; send(message: { fill: (words: string) => string; key: string | undefined }): Promise<MessageSent> };

  async function threadCarrier(from: BuyerChatThread, asTemplate = false): Promise<Carrier> {
    const choice = await resolveAppProvider(appProviders, "messaging", from.providerId);
    if (!choice.provider) throw new PluginError("messaging_unavailable", "The app that carries this chat is not installed or not set up.");
    const { provider } = choice;
    return {
      id: from.providerId,
      send: ({ fill, key }) => provider.send({
        channel: from.channel, to: from.address,
        ...(asTemplate ? { template: { ...template!, parameters: template!.parameters.map((value) => fill(value)) } } : { text: `${fill(words!)}${footer}` }),
        ...(key ? { idempotencyKey: key } : {}),
      }, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }),
    };
  }

  async function templateSender(): Promise<Carrier> {
    const { resolveWhatsAppSender } = await import("@scalius/core/integrations/whatsapp-sender");
    const sender = await resolveWhatsAppSender(db, { encryptionKey, appProviders });
    if (sender.ready) {
      return {
        id: sender.provider,
        send: ({ fill, key }) => sender.sendTemplate({ to, templateName: template!.name, languageCode: template!.language, bodyParameters: template!.parameters.map((value) => fill(value)), ...(key ? { idempotencyKey: key } : {}) }),
      };
    }
    // The buyer writes to a number an app carries, and the merchant chose no other sender: it goes from there.
    if (whatsApp) return threadCarrier(whatsApp, true);
    throw new PluginError("messaging_unavailable", "No WhatsApp sender is set up.");
  }
}
