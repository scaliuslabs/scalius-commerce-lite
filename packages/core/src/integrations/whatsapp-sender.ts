// The store's WhatsApp sender: the built-in Meta WhatsApp Cloud API, or an app
// messaging provider (`<plugin id>:<provider id>`) that carries the `whatsapp`
// channel, as the merchant saved it (`whatsappDocument.provider`, "" = built in).
//
// Order notifications, customer-login codes and every readiness check go
// through `resolveWhatsAppSender`, so they never ask which kind they got. Both
// answer once the message was taken and throw a `ProviderError` otherwise.

import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { messagingTemplateSchema, ProviderError, type MessageSent } from "@scalius/shared/plugins/providers";
import type { Database } from "@scalius/database/client";
import { DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE } from "../modules/settings";
import { isAppProviderId, resolveAppProvider, type AppProviders } from "./provider-port";
import {
  getWhatsAppCloudApiSettings,
  sendWhatsAppTemplateMessage,
} from "./whatsapp";

/** The provider name of the built-in sender in receipts and provider blocks. */
export const BUILT_IN_WHATSAPP_PROVIDER = "whatsapp";

export const WHATSAPP_NOT_CONFIGURED_REASON =
  "Configure Meta WhatsApp Cloud API credentials before enabling WhatsApp order notifications.";

export interface WhatsAppTemplateSend {
  /** The buyer's phone (E.164 or a national number the platform can normalize). */
  to: string;
  templateName: string;
  languageCode?: string;
  /** The template body values in order. */
  bodyParameters?: string[];
  /** The value of the template's button (a sign-in code's: the code again). */
  buttonParameter?: string;
  /** Deterministic per message; an app provider dedupes on it. */
  idempotencyKey?: string;
}

export type WhatsAppSender =
  | {
    ready: true;
    /** `whatsapp` for the built-in sender, else the app provider id. */
    provider: string;
    /** The store's template for customer-login codes ("" when its name looks like a placeholder). */
    authTemplateName: string;
    /** The language that template was approved in. */
    authTemplateLanguage: string;
    sendTemplate(input: WhatsAppTemplateSend): Promise<MessageSent>;
  }
  | {
    ready: false;
    provider: string;
    /** Merchant-facing. */
    reason: string;
    /** Its saved key cannot be opened any more. */
    unreadableKey?: boolean;
  };

const MAX_TEMPLATE_PARAMETERS = 10;
const MAX_TEMPLATE_PARAMETER_LENGTH = 1024;

function appTemplateParameters(values: readonly string[] | undefined): string[] {
  return (values ?? [])
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0)
    .slice(0, MAX_TEMPLATE_PARAMETERS)
    .map((value) => value.slice(0, MAX_TEMPLATE_PARAMETER_LENGTH));
}

/**
 * The sender the store's WhatsApp settings name, and whether it can send now.
 * A paused provider is not checked here: callers key their provider block by
 * the returned `provider`.
 */
export async function resolveWhatsAppSender(
  db: Database,
  options: { encryptionKey?: string; appProviders?: AppProviders } = {},
): Promise<WhatsAppSender> {
  const config = await getWhatsAppCloudApiSettings(db, options.encryptionKey);
  const chosen = typeof config.provider === "string" ? config.provider.trim() : "";

  if (!chosen) {
    const { accessToken, phoneNumberId } = config;
    if (!accessToken || !phoneNumberId) {
      return { ready: false, provider: BUILT_IN_WHATSAPP_PROVIDER, reason: WHATSAPP_NOT_CONFIGURED_REASON, unreadableKey: config.accessTokenUnreadable };
    }
    return {
      ready: true,
      provider: BUILT_IN_WHATSAPP_PROVIDER,
      authTemplateName: config.authTemplateName,
      authTemplateLanguage: config.authTemplateLanguage,
      sendTemplate: (input) => sendWhatsAppTemplateMessage({
        accessToken,
        phoneNumberId,
        to: input.to,
        templateName: input.templateName,
        languageCode: input.languageCode,
        bodyParameters: input.bodyParameters,
        buttonParameter: input.buttonParameter,
      }),
    };
  }

  if (!isAppProviderId(chosen)) {
    return { ready: false, provider: chosen, reason: "The WhatsApp provider you chose is not an installed app. Choose another provider." };
  }
  const choice = await resolveAppProvider(options.appProviders, "messaging", chosen);
  if (!choice.provider) return { ready: false, provider: chosen, reason: choice.issue, unreadableKey: choice.unreadableKey };
  const provider = choice.provider;
  if (!provider.channels?.includes("whatsapp")) {
    return { ready: false, provider: chosen, reason: `${provider.label} does not send on WhatsApp. Choose another WhatsApp provider.` };
  }

  return {
    ready: true,
    provider: chosen,
    authTemplateName: config.authTemplateName,
    authTemplateLanguage: config.authTemplateLanguage,
    async sendTemplate(input): Promise<MessageSent> {
      const template = messagingTemplateSchema.safeParse({
        name: input.templateName.trim(),
        language: input.languageCode?.trim() || DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE,
        parameters: appTemplateParameters(input.bodyParameters),
        ...(input.buttonParameter ? { buttonParameter: input.buttonParameter } : {}),
      });
      if (!template.success) {
        throw new ProviderError("declined", "The WhatsApp template's name or language is not valid.", { code: "invalid_whatsapp_template" });
      }
      return provider.send({
        channel: "whatsapp",
        to: validateAndFormatPhone(input.to, { country: null }),
        template: template.data,
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      }, {});
    },
  };
}
