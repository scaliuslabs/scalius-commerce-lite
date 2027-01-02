// The SMS port as core calls it: the shared port
// (`@scalius/shared/plugins/providers/messaging`) bound to the merchant's saved
// choice for what the message is for. Every SMS gateway is an app's
// (`<plugin id>:<provider id>`), reached through the request's AppProviders.
// Senders call `send` and never ask which gateway it is.

import type { MessageSent, SmsSendInput } from "@scalius/shared/plugins/providers";

/** The SMS provider a send goes through; it tells the gateway what the message is for. */
export interface SmsSender {
  readonly id: string;
  /** Merchant-facing name. */
  readonly label: string;
  send(message: Omit<SmsSendInput, "purpose">): Promise<MessageSent>;
}
