import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import type { CustomerIdentitySettings } from "@scalius/shared/customer-auth-policy";
import type { Readiness } from "@scalius/shared/readiness";
import type { OrderDue } from "@scalius/shared/checkout-payment";
import type { CartValidationIssue } from "../api/orders";
import type { CheckoutOrderRefusal } from "./tax-quote-error-contract";

/** What a payment asks the API for: the type the quote or the order said, and the advance's amount. */
export interface CheckoutPaymentRequest {
  paymentType: OrderDue["type"];
  depositAmount?: number;
}

export interface PaymentContext {
  checkoutData: Record<string, unknown>;
  config: CheckoutConfig;
  /** The page's checkout language (the merchant's edits included): every word a handler gives the buyer. */
  copy: CheckoutLanguageData;
  orderId: string;
  totalAmount: number;
  /** What the button asks for now; a payment starts only for this amount. */
  advanceAmount: number;
  currency: string;
  /** What this payment is, as the quote or the order said it. */
  paymentType?: OrderDue["type"];
  depositAmount?: number;
  replaceExistingAttempt?: boolean;
  onOrderCreated?: (orderId: string, gateway: string) => void;
}

export interface PaymentResult {
  success: boolean;
  redirectUrl?: string;
  /** What the buyer reads, in the page's language: never a developer's or a provider's message. */
  error?: string;
  errorCode?: string;
  details?: unknown;
  status?: number;
  cartIssues?: CartValidationIssue[];
  /** A refusal the checkout repairs itself (a store app's rule, method or delivery option). */
  refusal?: CheckoutOrderRefusal | null;
  hostedPaymentRecoveryUrl?: string;
}

/**
 * A payment method's checkout behaviour. Its name, description and button
 * text are the page's (gateway-presentation.ts and the checkout language),
 * never the handler's.
 */
export interface GatewayHandler {
  readonly id: string;
  /** Called when user selects this gateway. For Stripe: mount card element. A failure is a `CheckoutCopyError`. */
  onSelect?(container: HTMLElement, copy: CheckoutLanguageData): Promise<void>;
  /** Whether gateway-specific buyer input is complete enough to submit. */
  isReady?(): boolean;
  /** Called when user clicks pay. Handles the full payment flow. */
  processPayment(ctx: PaymentContext): Promise<PaymentResult>;
}

interface CheckoutGateway {
    id: string;
    flow?: "card" | "hosted" | "cod" | "deferred";
    /** How its money reaches the store (`cash_on_delivery` never pays for a key, a download or a gift card). */
    name?: string;
    /** An app's method: its own words and mark (gateway-presentation.ts). */
    label?: string;
    description?: string;
    provider?: string;
    mark?: string | null;
    paymentKind?: "cash_on_delivery" | "invoice" | "paid_to_store" | "gift_card" | "online";
    /** A deferred method's terms (days). */
    dueInDays?: number;
    testMode?: boolean;
    amountLimits?: {
      currency: string;
      min: number;
      max: number;
    };
    [key: string]: unknown;
}

export interface CheckoutConfig {
  /** The methods that pay in this page's currency. */
  gateways: CheckoutGateway[];
  /** Every method the store takes, in any currency (`storeMethods`): a quote names the ones that pay its order. */
  storeGateways?: CheckoutGateway[];
  activeDefaultMethod?: string;
  guestCheckoutEnabled: boolean;
  /** Settings → Customer accounts; `channels` are only chosen ones that can send. */
  customerIdentity?: CustomerIdentitySettings;
  checkoutMode: string;
  partialPaymentEnabled: boolean;
  partialPaymentAmount: number;
  /** Settings → Checkout: every order asks for a full billing address (absent: off). */
  requireFullBillingAddress?: boolean;
  allowedCountries?: string[];
  allowedCountriesMode?: "include" | "exclude";
  checkoutReadiness?: Readiness & {
    hasActiveShippingMethod: boolean;
    hasActiveDeliveryHierarchy: boolean;
  };
  unavailable?: boolean;
  unavailableMessage?: string;
  /** The store holds a live gift card (one can pay what cash can't); absent: not known to. */
  giftCardsLive?: boolean;
  /** A buyer could use some discount code now; absent: not known to. */
  discountCodesLive?: boolean;
}
