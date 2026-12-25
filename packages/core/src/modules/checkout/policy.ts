import { assertPhoneCountryAllowed } from "@scalius/shared/customer-utils";
import {
  isCheckoutGatewayUsableForFlow,
  type CheckoutPaymentMethodId,
} from "./flow";
import { ServiceUnavailableError, ValidationError } from "../../errors";
import { PAYMENT_METHOD_UNAVAILABLE_REASON } from "./app-functions";
import type { StorefrontCheckoutAuthoritySnapshot } from "./authority";
import { BUILT_IN_PAYMENT_PROVIDERS, type PaymentProviders } from "../payments";

export interface StorefrontCheckoutSettingsSnapshot {
  checkoutMode: "guest_cod_only" | "gateways_only" | "all";
  partialPaymentEnabled: boolean;
  partialPaymentAmount: number;
}

/** `details.reason` when the store takes no numbers from the phone's country. */
export const PHONE_COUNTRY_NOT_ACCEPTED_REASON = "phone_country_not_accepted";

/** Refuses an order phone from a country the store takes no numbers from. */
export function assertCheckoutPhoneCountry(
  customerPhone: string | null,
  allowed: StorefrontCheckoutAuthoritySnapshot["allowedCountries"],
): void {
  if (!customerPhone) return;
  try {
    assertPhoneCountryAllowed(customerPhone, { countries: allowed.allowedCountries, mode: allowed.allowedCountriesMode });
  } catch (error) {
    throw new ValidationError(
      error instanceof Error ? error.message : "Phone number is not accepted for checkout.",
      { field: "customerPhone", reason: PHONE_COUNTRY_NOT_ACCEPTED_REASON },
    );
  }
}

export function assertStorefrontCheckoutPolicy(
  /** Null for an order placed without a phone (the shared contact rule decides later). */
  customerPhone: string | null,
  paymentMethod: CheckoutPaymentMethodId,
  authority: Pick<
    StorefrontCheckoutAuthoritySnapshot,
    "checkoutSettings" | "allowedCountries" | "activePaymentMethods"
  >,
  /** The request's gateways, for method names in refusals. */
  providers: PaymentProviders = BUILT_IN_PAYMENT_PROVIDERS,
): StorefrontCheckoutSettingsSnapshot {
  const checkoutSettings = authority.checkoutSettings;
  const snapshot: StorefrontCheckoutSettingsSnapshot = {
    checkoutMode: checkoutSettings.checkoutMode,
    partialPaymentEnabled: checkoutSettings.partialPaymentEnabled,
    partialPaymentAmount: checkoutSettings.partialPaymentAmount,
  };

  assertCheckoutPhoneCountry(customerPhone, authority.allowedCountries);

  if (!(authority.activePaymentMethods.enabledMethods as readonly string[]).includes(paymentMethod)) {
    // Nothing is left to choose: none is set up, or the settings cannot be read. That is the store's fault, not the buyer's choice.
    if (authority.activePaymentMethods.enabledMethods.length === 0) throw new ServiceUnavailableError("The store has no payment method to offer right now.");
    // Switched off since the buyer chose it: the checkout prices again and offers what is left.
    throw new ValidationError(
      `${providers.label(paymentMethod)} is not enabled for checkout.`,
      { reason: PAYMENT_METHOD_UNAVAILABLE_REASON },
    );
  }

  if (!isCheckoutGatewayUsableForFlow({
    gatewayId: paymentMethod,
    checkoutMode: snapshot.checkoutMode,
    partialPaymentEnabled: snapshot.partialPaymentEnabled,
    partialPaymentAmount: snapshot.partialPaymentAmount,
  })) {
    throw new ValidationError(
      `${providers.label(paymentMethod)} is not available for the current checkout settings.`,
      { reason: PAYMENT_METHOD_UNAVAILABLE_REASON },
    );
  }

  return snapshot;
}
