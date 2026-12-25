import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { pageLanguage } from "../store-time-zone";
import { textByLanguage } from "@scalius/shared/plugins/reader-text";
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

/** A method as the store's checkout config serves it: an app's comes with its own words and mark. */
export interface ServedGateway {
  id: string;
  name?: unknown;
  description?: unknown;
  /** The provider the buyer goes to, where the method's name does not say it. */
  provider?: unknown;
  /** The name and description in the languages the app speaks beside English. */
  words?: unknown;
  mark?: unknown;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The app's words for its method in the page's language: the exact tag, its language, else as served. */
function ownWords(gateway: ServedGateway): { name: string; description: string } {
  const words = (typeof gateway.words === "object" && gateway.words !== null ? gateway.words : {}) as Record<string, { name?: unknown; description?: unknown }>;
  const own = textByLanguage(pageLanguage(), words);
  return { name: textOf(own?.name) || textOf(gateway.name), description: textOf(own?.description) || textOf(gateway.description) };
}

/**
 * The name buyers read for an app's method: its own word for the page's language (`GET /checkout/config`), with the
 * provider it goes through where the name does not say it ("Pay online (SSLCommerz)"); else the provider id in words
 * ("Easy pay" for `acme.wallets:easy-pay`); never the stored id. Null for other methods.
 */
export function appGatewayName(gatewayId: string, gateways?: readonly ServedGateway[] | null): string | null {
  const app = parseQualifiedProviderId(gatewayId);
  if (!app) return null;
  const configured = gateways?.find((gateway) => gateway.id === gatewayId);
  const name = configured ? ownWords(configured).name : "";
  if (name) return textOf(configured!.provider) ? `${name} (${textOf(configured!.provider)})` : name;
  const words = app.providerId.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The store's own path only: a mark never makes a buyer fetch another host. */
const markOf = (gateway: ServedGateway | undefined): string | null => {
  const mark = textOf(gateway?.mark);
  return mark.startsWith("/_x/") ? mark : null;
};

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
  const { name, description } = gateway ? ownWords(gateway) : { name: "", description: "" };
  const mark = markOf(gateway);
  return {
    // The name doubles as the provider in "Continue to …" copy.
    buyerLabel: name && name !== gatewayId ? name : appGatewayName(gatewayId) ?? gatewayId,
    description,
    providerLabel: textOf(gateway?.provider) || null,
    markSrc: mark ?? APP_GATEWAY_MARK_SRC,
    markKind: mark ? "wordmark" : "icon",
    hosted: true,
  };
}
