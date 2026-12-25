import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { isQualifiedProviderId, parseQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";

export type GatewayPresentation = {
  buyerLabel: string;
  description: string;
  providerLabel: string | null;
  markSrc: string | null;
  darkMarkSrc?: string;
  markKind: "wordmark" | "icon" | "none";
  hosted: boolean;
};

/** The checkout-language words a built-in method is named and described with. */
const GATEWAY_PRESENTATION_COPY_KEYS = [
  "creditDebitCardText",
  "paySecurelyByCardText",
  "cashOnDeliveryText",
  "payOnDeliveryText",
  "invoicePaymentText",
  "giftCardTitleText",
  "nothingToPayText",
  "nothingToPayDescriptionText",
] as const satisfies readonly (keyof CheckoutLanguageData)[];

export type GatewayPresentationCopy = Pick<CheckoutLanguageData, (typeof GATEWAY_PRESENTATION_COPY_KEYS)[number]>;
type GatewayPresentationCopyKey = keyof GatewayPresentationCopy;

type BuiltInGatewayPresentation = Omit<GatewayPresentation, "buyerLabel" | "description"> & {
  label: GatewayPresentationCopyKey;
  description: GatewayPresentationCopyKey | null;
};

/**
 * Buyer-facing payment names stay stable and familiar, in the page's language
 * (and the merchant's edits): each built-in method names its checkout-language
 * words. Provider marks are exact, locally bundled first-party assets copied
 * from the audited admin manifest; capability copy is limited to the public
 * gateway contract.
 */
const GATEWAY_PRESENTATION: Record<string, BuiltInGatewayPresentation> = {
  stripe: {
    label: "creditDebitCardText",
    description: "paySecurelyByCardText",
    providerLabel: "Stripe",
    markSrc: "/payment-marks/stripe-blurple.svg",
    markKind: "wordmark",
    hosted: false,
  },
  // Every method shows a mark in the same badge (Shopify's payment rows):
  // methods without a brand show a plain icon.
  cod: {
    label: "cashOnDeliveryText",
    description: "payOnDeliveryText",
    providerLabel: null,
    markSrc: "/payment-marks/cash.svg",
    markKind: "icon",
    hosted: false,
  },
  // The store's invoice (net terms): placed now, paid by its due date.
  net_terms: {
    label: "invoicePaymentText",
    description: null,
    providerLabel: null,
    markSrc: "/payment-marks/invoice.svg",
    markKind: "icon",
    hosted: false,
  },
  gift_card: {
    label: "giftCardTitleText",
    description: null,
    providerLabel: null,
    markSrc: "/payment-marks/gift.svg",
    markKind: "icon",
    hosted: false,
  },
  none: {
    label: "nothingToPayText",
    description: "nothingToPayDescriptionText",
    providerLabel: null,
    markSrc: "/payment-marks/gift.svg",
    markKind: "icon",
    hosted: false,
  },
};

/**
 * A neutral wallet, for an app's method whose provider declares no icon, or one
 * that may not stand at checkout (the mark's address leads here then).
 */
export const APP_GATEWAY_MARK_SRC = "/payment-marks/wallet.svg";

/** A payment method an app provides: `<plugin id>:<provider id>`. */
export function isAppGatewayId(gatewayId: string): boolean {
  return isQualifiedProviderId(gatewayId);
}

/** A method as the page reads it: an app's with its own words and mark (`gatewayInPageLanguage`, lib/api/checkout.ts). */
export interface ServedGateway {
  id: string;
  name?: string;
  /** Its name in the page's language, where the app speaks it. */
  label?: string;
  description?: string;
  /** The provider the buyer goes to, where the method's name does not say it. */
  provider?: string;
  mark?: string | null;
}

/**
 * The name buyers read for an app's method: its own, else the provider id in words ("Easy pay" for
 * `acme.wallets:easy-pay`); never the stored id. Null for other methods.
 */
export function appGatewayName(gatewayId: string, gateways?: readonly ServedGateway[] | null): string | null {
  const app = parseQualifiedProviderId(gatewayId);
  if (!app) return null;
  const configured = gateways?.find((gateway) => gateway.id === gatewayId);
  const name = (configured?.label ?? configured?.name)?.trim();
  if (name && name !== gatewayId) return name;
  const words = app.providerId.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * How a method reads to the buyer: a built-in one in the page's checkout
 * language, an app's by its own words and mark, any other by its served name.
 */
export function getGatewayPresentation(gatewayId: string, gateway: ServedGateway | undefined, copy: GatewayPresentationCopy): GatewayPresentation {
  const known = GATEWAY_PRESENTATION[gatewayId];
  if (known) {
    const { label, description, ...rest } = known;
    return { ...rest, buyerLabel: copy[label], description: description ? copy[description] : "" };
  }
  return {
    // The name doubles as the provider in "Continue to …" copy.
    buyerLabel: appGatewayName(gatewayId, gateway && [gateway]) ?? gateway?.name ?? gatewayId,
    description: gateway?.description ?? "",
    providerLabel: gateway?.provider ?? null,
    markSrc: gateway?.mark ?? APP_GATEWAY_MARK_SRC,
    markKind: gateway?.mark ? "wordmark" : "icon",
    hosted: true,
  };
}
