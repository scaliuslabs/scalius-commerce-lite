// The cart page's own script (pages/cart.astro): the lines, the checkout's information step and its press.
import { readBuyerAttributes } from "@/lib/buyer-ui/state";
import { checkTermsAgreement } from "@/lib/checkout/terms-text";
import { onTextEdit } from "@/lib/text-edits";
import { buyerUiDrawn, buyerUiPending } from "@/lib/buyer-ui/lazy";
import { pagePath } from "@/lib/presence-url";
import { loadLazyScript } from "@/scripts/lazy-script";
import {
  initCartFunctionality,
  emitCheckoutFormSubmitted,
  isDiscountValidationPending,
  decideUndecidedCartLines,
  hasUndecidedCartLines,
  holdCheckoutButtonWhile,
  refreshCartBlockingState,
  resumeCartPageFromHistory,
  setCartPaymentMethod,
  updateCheckoutButtonState,
  updateTotals,
} from "@/lib/cart/client";
import { getCustomerSession } from "@/lib/api/customer-session-later";
import {
  cartShipsAllFree,
  cartShippedSubtotal,
  cartNeedsDeliveryMethod,
  cartStore,
  getEffectiveCartShippingFee,
} from "@/store/cart";
import { enhanceShippingMethods, fetchDeliveryRates } from "@/lib/checkout/shipping-methods";
import {
  applyCheckoutDeliveryMode,
  checkoutTransferPath,
  readCheckoutDeliveryMode,
} from "@/lib/checkout/delivery-mode";
import { BILLING_ADDRESS_FIELDS, checkoutBillingFields, formBillingAsked } from "@/lib/checkout/billing-address";
import { formatMoney } from "@/lib/currency";
import { formatCount } from "@/lib/store-time-zone";
import { browserApiUrl } from "@/lib/api/browser-url";
import {
  enhanceLocationSelects,
  fetchLocationOptions,
  type LocationSelectsController,
} from "@/lib/checkout/location-select";
import {
  checkoutPhoneResult,
  initCheckoutPhoneField,
  loadCheckoutPhoneValidator,
} from "@/lib/checkout/phone-field";
import {
  applyCheckoutContactNeeds,
  checkoutContactNeeds,
  offersDeferredPayment,
  readCheckoutPhoneNeed,
} from "@/lib/checkout/contact-need";
import type { CheckoutConfig } from "@/lib/checkout/types";
import {
  clearCheckoutFormDraft,
  discardCheckoutFormDraftOfOtherOwner,
  readCheckoutFormDraft,
  readHostedPaymentRecoverySession,
  syncCheckoutTransferSession,
  writeCheckoutPaymentSelection,
  writeCheckoutFormDraft,
  writeCheckoutTransferSession,
} from "@/lib/checkout/session-state";
import { keepPress, pressEnded } from "@/lib/press-end";
import { rememberSubmittedCart } from "@/lib/checkout/submitted-cart";
import { readStoredGiftCards } from "@/lib/checkout/gift-card-storage";
import { codPaymentStep } from "@/lib/checkout/payment-step";
import { cartPaymentChoice } from "@/lib/cart/payment-choice";
import { openFoldOf } from "@/lib/checkout/fold-field";
import { checkoutText } from "@/lib/checkout-text";
import { findNamedCheckoutControl } from "@/lib/checkout/form-controls";

import { ADDRESS_FIELDS, checkoutAddressForm } from "@/lib/checkout/address-form";
import { ADDRESS_RULES_EVENT } from "@/lib/checkout/address-checks";
import { addressAutocompleteService, pageLocale } from "@/lib/app-services";
import {
  checkoutInformationFields,
  enhanceCheckoutFields,
  setFieldError,
  typedWhatsapp,
} from "@/lib/checkout/field-validation";
import { createSubmit, onHistoryRestore, submitBusy, SubmitStepTimeout, withinStepLimit, type SubmitStep } from "@/lib/checkout/submit-machine";
import type { CheckoutLanguageData as CheckoutLanguageStrings } from "@scalius/shared/checkout-language";
import type { QuotedShippingRate } from "@/lib/checkout/tax-quote-contract";
import type { ItemsDeliveryRefusal } from "@/lib/checkout/tax-quote-error-contract";

/** What a store that sells beyond Bangladesh needs besides (components/cart/CartScriptAbroad.astro hands it over). */
type Abroad = typeof import("@/lib/checkout/abroad");

/** Starts the page. `abroad`: null in a store that sells to Bangladesh alone, which never downloads that part. */
export function startCartPage(abroad: Abroad | null = null): void {
  type CustomerAutofillProfile = {
    customerId?: string | null;
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    /** The address book's default address (a Bangladesh one fills City/Thana/Area). */
    defaultAddress?: {
      countryCode?: string | null;
      line1?: string | null;
      line2?: string | null;
      dependentLocality?: string | null;
      locality?: string | null;
      adminArea?: string | null;
      postalCode?: string | null;
      city?: string | null;
      cityName?: string | null;
      zone?: string | null;
      zoneName?: string | null;
      area?: string | null;
      areaName?: string | null;
    } | null;
  };

  window.__scaliusCartPageAbortController?.abort();
  const cartPageAbortController = new AbortController();
  window.__scaliusCartPageAbortController = cartPageAbortController;
  const cartPageSignal = cartPageAbortController.signal;

  const buyerEditedFields = new Set<string>();
  // The one writer of the delivery address, whichever way it comes in.
  const addressForm = checkoutAddressForm({
    abroad,
    edited: buyerEditedFields,
    locations: () => locationSelects,
    onCountry: (leaving) => {
      // In this order, here and in one go: the delivery options let go of the old country's first. A second listener of the
      // change would come too late, for a browser runs what waits (microtasks) after each one.
      tellAddress();
      // The new country's prices, before its address is whole; a page on its way out leaves them to the next, which says so.
      if (!leaving) void window.validateCartSnapshot?.();
    },
    onAddress: tellAddress,
    onPutBack: () => restoreCheckoutFormDraft(),
    signal: cartPageSignal,
  });
  const meta = document.getElementById("checkout-meta");
  // A cash-on-delivery-only store places the order from this page, unless the
  // buyer brings a gift card: then the payment step (where its field is) follows.
  let codOnly = meta?.dataset.codOnly === "true";
  // A store that takes cash among other methods (a cash-only store always places it here).
  const codPlaceable = codOnly || meta?.dataset.codPlaceable === "true";
  const checkoutUnavailable = meta?.dataset.checkoutUnavailable === "true";
  const guestCheckoutEnabled = meta?.dataset.guestCheckoutEnabled !== "false"; // default true
  // The frontmatter always serializes a fully resolved language (English
  // fallback included), so the browser never ships the default copy tables.
  const { languageData: checkoutCopy } = window.__CHECKOUT_LANGUAGE__ as { languageData: CheckoutLanguageStrings };
  const checkoutUnavailableMessage =
    meta?.dataset.checkoutUnavailableMessage ||
    checkoutCopy.checkoutUnavailableMessage;

  const runWhenDomReady = (callback: () => void | Promise<void>) => {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => void callback(), {
        once: true,
        signal: cartPageSignal,
      });
      return;
    }

    void callback();
  };

  const isSignedIn = () =>
    document.cookie.split(";").some((c) => c.trim().startsWith("cs_auth=1"));
  const ownerOf = (customer: CustomerAutofillProfile) =>
    customer.customerId || customer.email || "customer";

  // A draft written by a guest (or another account) never follows a signed-in
  // buyer, and a signed-in buyer's draft never outlives their sign-out.
  if (!isSignedIn()) discardCheckoutFormDraftOfOtherOwner("guest");
  // Before anything reads the country: the phone, the delivery options, the prices.
  addressForm.begin();

  initCheckoutPhoneField(cartPageSignal, { copy: checkoutCopy, abroad });

  void initCartFunctionality();

  // Wired after the cart runtime so its listeners receive the initial
  // delivery-method and location events. The delivery options follow the
  // address, so they are wired first and re-read on every location change.
  const shippingMethods = enhanceShippingMethods(document, {
    loadRates: (address) => fetchDeliveryRates(browserApiUrl(""), address),
    readDraftMethod: () => readCheckoutFormDraft()?.shippingLocation,
    readSubtotal: () => cartShippedSubtotal(cartStore.get().items),
    readCartKey: () => JSON.stringify(Object.entries(cartStore.get().items).map(([key, item]) => [key, item.quantity])),
    isFeeWaived: () => cartShipsAllFree(cartStore.get().items),
    formatMoney,
    readMode: () => readCheckoutDeliveryMode(),
    readNoDeliveryReason: () => abroad?.noDeliveryReason(addressForm.country(), checkoutCopy.deliveryCountryUnavailableText) ?? null,
    signal: cartPageSignal,
  });

  // The checkout path follows the cart (nothing physical: no delivery
  // section) and the buyer's Delivery/Pickup choice; the address fields are
  // left out of the form unless delivering.
  // Customer accounts' opt-in: a cart of digital or service lines may go
  // without a phone (email is then required). Off: the page stays as rendered.
  const contactConfig = window.__CHECKOUT_CONFIG__ as CheckoutConfig | undefined;
  // Settings → Checkout: every order asks for a full billing address (Shopify's option).
  const requireFullBillingAddress = contactConfig?.requireFullBillingAddress === true;
  const syncContactNeeds = () => {
    const identity = contactConfig?.customerIdentity;
    if (!identity?.phoneOptionalForDigital) return;
    // An order with nothing to ship is placed in its billing country.
    const orderCountry = findNamedCheckoutControl(document, "billingCountryCode")?.value || null;
    applyCheckoutContactNeeds(checkoutContactNeeds({
      identity,
      lines: Object.values(cartStore.get().items),
      cashEnabled: (contactConfig?.gateways ?? []).some((gateway) => gateway.flow === "cod"),
      // A pay-later method always needs a phone (the server refuses it without one).
      deferredEnabled: offersDeferredPayment(contactConfig?.gateways ?? []),
      partialPaymentEnabled: contactConfig?.partialPaymentEnabled === true,
      // A cart that ships is placed where it goes; the rule then needs a phone anyway.
      countryCode: readCheckoutDeliveryMode() === "none" ? orderCountry : null,
    }));
  };
  // The billing country's rules (full, or the minimal region and postal code) follow the country and the path. They load
  // once a billing address is asked: with nothing to ship, or when "Same as delivery address" is unticked.
  let billingRules: typeof import("@/lib/checkout/billing-address-rules") | null = null;
  let billingRulesAsked: Promise<void> | null = null;
  const needBillingRules = (): Promise<void> | null => {
    if (billingRules || !formBillingAsked(document, readCheckoutDeliveryMode()).asked) return null;
    return billingRulesAsked ??= loadLazyScript(() => import("@/lib/checkout/billing-address-rules"), { needed: false }).then((loaded) => {
      billingRules = loaded;
      loaded.enhanceBillingAddress(document, { readMode: () => (requireFullBillingAddress ? "full" : "minimal"), signal: cartPageSignal });
    }, () => { billingRulesAsked = null; });
  };
  const syncDeliveryPath = () => {
    const root = document.getElementById("cartPageRoot");
    const { items } = cartStore.get();
    const need = Object.keys(items).length === 0 || cartNeedsDeliveryMethod(items) ? "method" : "none";
    if (root && root.dataset.deliveryNeed !== need) root.dataset.deliveryNeed = need;
    void shippingMethods?.setMode(applyCheckoutDeliveryMode(document));
    addressForm.syncBilling();
    void needBillingRules();
    // An option these items couldn't take is offered again once the items change.
    void shippingMethods?.cartChanged();
    syncContactNeeds();
  };
  syncDeliveryPath();
  document.addEventListener("cart-updated", syncDeliveryPath, { signal: cartPageSignal });
  // Back: the browser unticks "Same as delivery address" after this script, without an event.
  window.addEventListener("pageshow", () => void needBillingRules(), { signal: cartPageSignal });
  document.getElementById("checkoutForm")?.addEventListener(
    "change",
    (event) => {
      const name = (event.target as HTMLInputElement | null)?.name;
      if (name === "deliveryMode") syncDeliveryPath();
      if (name === "billingSameAsShipping") void needBillingRules();
      // A cart with nothing physical is taxed at its billing country, region
      // and postal code, and placed in that country (the contact rule reads it).
      if (name === "billingCountryCode" || name === "billingAdminArea" || name === "billingPostalCode") {
        if (name === "billingCountryCode") syncContactNeeds();
        if (readCheckoutDeliveryMode() === "none") void updateTotals();
      }
    },
    { signal: cartPageSignal },
  );
  window.addEventListener(
    "delivery-rate-changed",
    () => void shippingMethods?.recheck(),
    { signal: cartPageSignal },
  );
  // The detail's `shippingRates` are the options still offered when a store
  // app hid the chosen one (null: re-read the store's own).
  window.addEventListener(
    "delivery-rate-rejected",
    (event) => {
      const detail = (event as CustomEvent<{ shippingRates?: QuotedShippingRate[] | null; forItems?: ItemsDeliveryRefusal | null } | null>).detail;
      void shippingMethods?.rejectSelected(detail?.shippingRates ?? null, detail?.forItems ?? null);
    },
    { signal: cartPageSignal },
  );
  // Whether this address and cart have a delivery option decides Place order.
  window.addEventListener("delivery-availability-change", () => updateCheckoutButtonState(), { signal: cartPageSignal });
  // Each quote says which options a store app changed for this cart (null: none).
  window.addEventListener(
    "delivery-rates-quoted",
    (event) =>
      shippingMethods?.applyQuotedRates(
        (event as CustomEvent<{ shippingRates?: QuotedShippingRate[] | null } | null>).detail?.shippingRates ?? null,
      ),
    { signal: cartPageSignal },
  );
  const locationRoot = document.querySelector<HTMLElement>("[data-location-fields]");
  const locationSelects: LocationSelectsController | null = locationRoot
    ? enhanceLocationSelects(locationRoot, {
        load: (level, parentId) =>
          fetchLocationOptions(browserApiUrl(""), level, parentId),
        onChange: (detail) => {
          window.dispatchEvent(
            new CustomEvent("checkout-location-change", { detail }),
          );
          tellAddress();
        },
        signal: cartPageSignal,
      })
    : null;
  /** The one place that tells the delivery options where the order goes. */
  function tellAddress(): void {
    void shippingMethods?.setAddress(addressForm.destination());
  }
  // An address already in the form (restored by the browser) gets its rates too.
  tellAddress();
  // A region or postal code entered: re-read the zone's options once the field is left.
  for (const name of ["shippingAdminArea", "shippingPostalCode"]) {
    const field = findNamedCheckoutControl(document, name);
    field?.addEventListener(
      "change",
      tellAddress,
      { signal: cartPageSignal },
    );
    // A place the store refused is being corrected: the button takes the press, which reads the new one.
    if (field) onTextEdit(field, () => shippingMethods?.addressEdited(), { signal: cartPageSignal });
  }
  if (document.querySelector('[name="customerWhatsapp"]')) {
    void loadLazyScript(() => import("@/lib/checkout/whatsapp-country"), { needed: false }).then(
      ({ keepWhatsappCountry }) => keepWhatsappCountry(document, readCheckoutDeliveryMode, cartPageSignal),
      () => undefined,
    );
  }
  // The merchant removed the city, thana or area the buyer chose: clear it,
  // list the level again without it, and say so once, at that field. The
  // totals follow the cleared address like any other change.
  window.addEventListener(
    "delivery-location-unavailable",
    (event) => {
      const field = (event as CustomEvent<{ field?: string }>).detail?.field;
      if (field !== "city" && field !== "zone" && field !== "area") return;
      const control = document.getElementById(`checkout-${field}`);
      const error = document.getElementById("shippingLocationError");
      if (control && error) {
        setFieldError({ control, error }, field === "city"
          ? checkoutCopy.cityUnavailableText
          : field === "zone" ? checkoutCopy.thanaUnavailableText : checkoutCopy.areaUnavailableText);
      }
      void locationSelects?.forget(field);
    },
    { signal: cartPageSignal },
  );

  // The summary's Items row (the theme's `with-items` summary) counts the cart's units as they change.
  const summaryItems = document.getElementById("summaryItems");
  const unsubscribeCart = cartStore.subscribe((cart) => {
    shippingMethods?.refreshFees();
    if (summaryItems) summaryItems.textContent = formatCount(cart.totalItems);
  });
  cartPageSignal.addEventListener("abort", unsubscribeCart, {
    once: true,
  });

  // ── Draft and account prefill ─────────────────────────────────────────────

  /** The fields of a person beside the address: restored from their draft, and emptied for the next one. */
  const personFields = ["customerName", "customerEmail", "notes"] as const;

  const setFieldValue = (name: string, value: string | null | undefined, overwrite: boolean) => {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
    if (el && (overwrite || (!el.value && value))) el.value = value ?? "";
    // An answer behind a link is shown once there is one.
    if (el?.value) openFoldOf(el);
  };

  /** The signed-in account whose billing place this browser may keep and take (last-billing.ts). */
  let billedAccount: string | null = null;
  const takeBilling = async (saved: CustomerAutofillProfile["defaultAddress"]): Promise<void> => {
    const form = document.querySelector<HTMLFormElement>("#checkoutForm");
    if (!form || !billedAccount || requireFullBillingAddress || readCheckoutDeliveryMode() !== "none") return;
    const owner = billedAccount;
    await loadLazyScript(() => import("@/lib/checkout/last-billing"), { needed: false }).then(({ takeLastBilling }) => {
      if (cartPageSignal.aborted || owner !== billedAccount) return;
      if (takeLastBilling(form, owner, saved ?? null, checkoutCopy)) void updateTotals();
    }, () => undefined);
  };

  /** Empty fields take the account's saved details; the buyer's own edits win. */
  const fillBasicCustomerFields = (customer: CustomerAutofillProfile, overwrite = false) => {
    const draft = overwrite ? null : readCheckoutFormDraft();
    const pick = (field: keyof NonNullable<typeof draft>, fallback?: string | null) =>
      draft && field in draft ? draft[field] : fallback;
    if (!buyerEditedFields.has("customerName")) setFieldValue("customerName", pick("customerName", customer.name), overwrite);
    if (!buyerEditedFields.has("customerEmail")) setFieldValue("customerEmail", pick("customerEmail", customer.email), overwrite);
    const saved = customer.defaultAddress ?? null;
    // Signing in, the account's address comes in place of what was typed.
    if (overwrite) addressForm.clear();
    if (saved) {
      void loadLazyScript(() => import("@/lib/checkout/account-address"), { needed: false }).then(
        ({ fillFromAccount }) => { if (!cartPageSignal.aborted) fillFromAccount(addressForm, saved, persistCheckoutFormDraftNow); },
        () => undefined,
      );
    }
    // Nothing ships and the tax needs a place: the last one, as one line.
    billedAccount = ownerOf(customer);
    void takeBilling(saved);
    const phone = pick("customerPhone", customer.phone);
    if (phone && !buyerEditedFields.has("customerPhone")) {
      // The field validates the profile phone against the store's policy.
      window.dispatchEvent(new CustomEvent("phone-prefill", { detail: phone }));
    }
  };

  const checkoutDraftFields = [
    "customerName",
    "customerPhone",
    "customerEmail",
    "deliveryMode",
    "shippingCountryCode",
    ...ADDRESS_FIELDS,
    "shippingLocation",
    "notes",
  ] as const;

  const readCheckoutFormValues = (captureAllFields = false) => {
    const draft = addressForm.own(readCheckoutFormDraft());
    const values: Record<string, string> = {};
    for (const field of checkoutDraftFields) {
      const input = findNamedCheckoutControl(document, field);
      const inputValue =
        field === "customerPhone" &&
        input instanceof HTMLInputElement &&
        input.dataset.e164Value !== undefined
          ? input.dataset.e164Value
          : input?.value;
      // Initialization may snapshot empty controls before account prefill.
      // Only buyer edits or an explicit submit give those blanks draft ownership.
      if (
        !inputValue &&
        !buyerEditedFields.has(field) &&
        (!captureAllFields || (
          field === "customerPhone" && draft &&
          field in draft
        ))
      ) {
        if (draft && field in draft) values[field] = draft[field] ?? "";
      } else if (input) values[field] = inputValue ?? "";
      else if (draft && field in draft) values[field] = draft[field] ?? "";
    }
    Object.assign(values, addressForm.place());
    if (addressForm.unchosen(values)) delete values.shippingCountryCode;
    if (draft?.customerPhoneTyped && !values.customerPhone) values.customerPhoneTyped = draft.customerPhoneTyped;
    const standsAt = addressForm.standsAt();
    if (standsAt) values.shippingCountryPage = standsAt;
    return values;
  };

  const syncExistingCheckoutTransfer = (values: Record<string, string>) => {
    const cartItems = (
      document.getElementById("cartItemsInput") as HTMLInputElement | null
    )?.value;
    const checkoutId = (
      document.getElementById("checkoutIdInput") as HTMLInputElement | null
    )?.value;
    const discountCodes = (
      document.getElementById("discountCodesInput") as HTMLInputElement | null
    )?.value;
    const expectedQuoteFingerprint = (
      document.getElementById("expectedQuoteFingerprint") as HTMLInputElement | null
    )?.value;
    // The path the page shows decides what the transfer carries, as on
    // submit: a cart with nothing physical keeps no address and no rate,
    // whatever a hidden Delivery radio or a saved draft still holds.
    const mode = readCheckoutDeliveryMode();
    const path = checkoutTransferPath(mode, { ...values, shippingCountryCode: addressForm.posted() });
    const shippingMethodId = window.lastShippingEventDetail?.id;
    const shippingMethodName = window.lastShippingEventDetail?.name;
    let shippingCharge = "";
    if (cartItems && window.lastShippingEventDetail) {
      try {
        shippingCharge = String(
          getEffectiveCartShippingFee(
            JSON.parse(cartItems),
            window.lastShippingEventDetail.fee,
            window.lastShippingEventDetail.freeOver,
            window.lastShippingEventDetail.quoted,
          ),
        );
      } catch {
        shippingCharge = "";
      }
    }
    syncCheckoutTransferSession({
      ...values,
      ...path,
      ...(cartItems ? { cartItems } : {}),
      ...(checkoutId ? { checkoutId } : {}),
      ...(discountCodes !== undefined ? { discountCodes } : {}),
      ...(expectedQuoteFingerprint ? { expectedQuoteFingerprint } : {}),
      ...(mode === "none"
        ? { shippingMethodId: null, shippingMethodName: null, shippingLocation: null, shippingCharge: "0" }
        : {
          ...(shippingMethodId ? { shippingMethodId } : {}),
          ...(shippingMethodName ? { shippingMethodName } : {}),
          ...(shippingCharge ? { shippingCharge } : {}),
        }),
    });
  };

  const persistCheckoutFormDraftNow = (captureAllFields = false) => {
    const values = readCheckoutFormValues(captureAllFields);
    writeCheckoutFormDraft(values);
    syncExistingCheckoutTransfer(values);
  };

  let draftWriteTimer: number | null = null;
  const persistCheckoutFormDraft = () => {
    if (draftWriteTimer !== null) window.clearTimeout(draftWriteTimer);
    draftWriteTimer = window.setTimeout(() => {
      draftWriteTimer = null;
      persistCheckoutFormDraftNow();
    }, 120);
  };

  document.addEventListener(
    "astro:before-swap",
    () => {
      if (draftWriteTimer !== null) {
        window.clearTimeout(draftWriteTimer);
        draftWriteTimer = null;
      }
      persistCheckoutFormDraftNow();
      cartPageAbortController.abort();
    },
    { once: true, signal: cartPageSignal },
  );

  // A signed-in buyer's draft is restored only once the account confirms it is theirs.
  const restoreCheckoutFormDraft = (ownerVerified = !isSignedIn()) => {
    if (!ownerVerified) return;
    // Without a draft too: from here on the form, and not the draft, says what the address is.
    addressForm.restoreDraft();
    const draft = readCheckoutFormDraft();
    if (!draft) return;
    for (const field of personFields) setFieldValue(field, draft[field], false);
    if (draft.customerPhone) {
      window.dispatchEvent(
        new CustomEvent("phone-prefill", { detail: draft.customerPhone }),
      );
    }
  };

  /** Clears every contact and address field (another person's draft, or sign-out). */
  const clearCustomerFields = () => {
    for (const field of personFields) setFieldValue(field, "", true);
    addressForm.clear();
    window.dispatchEvent(new CustomEvent("phone-clear"));
    buyerEditedFields.clear();
  };

  runWhenDomReady(() => {
    restoreCheckoutFormDraft();
    const form = document.getElementById("checkoutForm");
    const handleBuyerFieldEdit = (event: Event) => {
      const input = event.target;
      if (
        event.isTrusted &&
        (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement || input instanceof HTMLSelectElement)
      ) {
        const field = input.id === "customerPhone-input" ? "customerPhone" : input.name;
        if (checkoutDraftFields.some((name) => name === field)) {
          buyerEditedFields.add(field);
        }
      }
      persistCheckoutFormDraft();
    };
    if (form) onTextEdit(form, handleBuyerFieldEdit, { signal: cartPageSignal });
    form?.addEventListener("change", handleBuyerFieldEdit, {
      signal: cartPageSignal,
    });
    window.addEventListener(
      "checkout-location-change",
      persistCheckoutFormDraft,
      { signal: cartPageSignal },
    );
    window.addEventListener("shippingLocationChange", persistCheckoutFormDraft, {
      signal: cartPageSignal,
    });
    window.addEventListener(
      "pagehide",
      () => persistCheckoutFormDraftNow(),
      { signal: cartPageSignal },
    );
    document.addEventListener("cart-updated", persistCheckoutFormDraft, {
      signal: cartPageSignal,
    });

  });

  // The cash order was refused for a session that ended during the press:
  // sign in here, then press again on this cart (the auth modal loads on the event).
  if (meta?.dataset.signInRequired === "true") {
    const openSignIn = () => window.dispatchEvent(new CustomEvent("open-auth-modal"));
    if (document.readyState === "complete") openSignIn();
    else window.addEventListener("load", openSignIn, { once: true, signal: cartPageSignal });
  }

  const revealCheckoutFormForCustomer = () => {
    document.getElementById("checkoutSignInPrompt")?.classList.add("hidden");
    document.getElementById("checkoutFormCard")?.classList.remove("hidden");
  };

  // 1. Page load: a signed-in buyer's empty fields take their saved details.
  runWhenDomReady(async () => {
    if (!isSignedIn() && guestCheckoutEnabled) return;
    const session = await getCustomerSession();
    if (session.unavailable) {
      console.warn(
        "Customer session autofill skipped:",
        session.error || "Account status could not be read.",
      );
      return;
    }
    if (session?.authenticated && session.customer) {
      discardCheckoutFormDraftOfOtherOwner(ownerOf(session.customer));
      restoreCheckoutFormDraft(true);
      fillBasicCustomerFields(session.customer);
      revealCheckoutFormForCustomer();
    } else if (discardCheckoutFormDraftOfOtherOwner("guest")) {
      clearCustomerFields();
    }
  });

  // 2. Signing in from checkout: the account's details replace what was typed
  // before (possibly someone else's), and the cart stays.
  window.addEventListener(
    "customer-login",
    ((e: CustomEvent<CustomerAutofillProfile>) => {
      if (cartPageSignal.aborted) return;
      const customer = e.detail;
      clearCheckoutFormDraft();
      discardCheckoutFormDraftOfOtherOwner(ownerOf(customer));
      buyerEditedFields.clear();
      fillBasicCustomerFields(customer, true);
      revealCheckoutFormForCustomer();
      persistCheckoutFormDraftNow();
    }) as EventListener,
    { signal: cartPageSignal },
  );

  // 3. Signing out: the next person on this phone sees an empty form.
  window.addEventListener(
    "customer-logout",
    () => {
      clearCheckoutFormDraft();
      discardCheckoutFormDraftOfOtherOwner("guest");
      clearCustomerFields();
      billedAccount = null;
      void loadLazyScript(() => import("@/lib/checkout/last-billing"), { needed: false }).then(({ forgetBilling }) => forgetBilling(), () => undefined);
    },
    { signal: cartPageSignal },
  );

  // ── Submit ──
  // One press runs the checks below in order on the submit machine
  // (lib/checkout/submit-machine.ts). A wait is a step of the same press,
  // which then reads the page again from the top; the account and a cash
  // order's cart are checked once per press.

  runWhenDomReady(() => {
    const form = document.getElementById("checkoutForm") as HTMLFormElement;
    const submitButton = document.getElementById(
      "submitButton",
    ) as HTMLButtonElement;
    const submitButtonText = document.getElementById("submitButtonText");
    const isCartEmpty = () => {
      const input = document.getElementById(
        "cartItemsInput",
      ) as HTMLInputElement;
      return !input?.value || input.value === "{}" || input.value === "[]";
    };

    // What a press does: the server's words until the quote decides (cash here, or the payment step).
    let submitLabel = submitButtonText?.textContent?.trim() || checkoutCopy.placeOrderText;
    const checkoutFormMessage = document.getElementById("checkoutFormMessage");

    // The order total rides on the phone summary bar and beside the button's
    // label ("Place order · ৳1,500"), as the summary shows it: an amount only,
    // never "—" or "Calculating…", and not while the button says something else.
    const totalNode = document.getElementById("total");
    const submitTotal = document.getElementById("submitButtonTotal");
    const summaryBarTotal = document.getElementById("orderSummaryToggleTotal");
    const cartStepTotal = document.querySelector<HTMLElement>("[data-cart-step-total]");
    let submitShowsLabel = true;
    // The total as the buyer last saw it beside Place order (an amount, never "Calculating…").
    let lastShownTotal = "";
    const syncOrderTotal = () => {
      const text = totalNode?.textContent?.trim() ?? "";
      const amount = /\p{Nd}/u.test(text) ? text : "";
      if (amount) lastShownTotal = amount;
      for (const slot of [summaryBarTotal, cartStepTotal]) if (slot && slot.textContent !== amount) slot.textContent = amount;
      const amountSlot = submitTotal?.querySelector("[data-amount]");
      if (amountSlot && amountSlot.textContent !== amount) amountSlot.textContent = amount;
      if (submitTotal) submitTotal.hidden = !amount || !submitShowsLabel || checkoutUnavailable;
    };
    if (totalNode) {
      const totalWatch = new MutationObserver(syncOrderTotal);
      totalWatch.observe(totalNode, { childList: true, characterData: true, subtree: true });
      cartPageSignal.addEventListener("abort", () => totalWatch.disconnect(), { once: true });
    }
    syncOrderTotal();

    const stepText: Partial<Record<SubmitStep, string>> = {
      account: checkoutCopy.checkingAccountText,
      quote: checkoutCopy.calculatingText,
      cart: checkoutCopy.checkingCartText,
    };
    const submit = createSubmit({
      button: submitButton,
      label: submitButtonText,
      labelText: () => submitLabel,
      text: (state) =>
        state.status === "validating"
          ? stepText[state.step!] ?? null
          : state.status === "placing"
            ? checkoutCopy.processingText
            : state.status === "redirecting"
              ? checkoutCopy.redirectingToPaymentText
              : null,
      ready: updateCheckoutButtonState,
      rendered: (showsLabel) => {
        submitShowsLabel = showsLabel;
        syncOrderTotal();
      },
    });
    holdCheckoutButtonWhile(() => submitBusy(submit.state.status));

    // How it is paid is chosen on this page: cash on delivery is placed here,
    // any other way goes on to its own page with the choice made. Gift cards
    // are applied there too: a buyer who has one (or already applied one) is
    // sent there instead of placing cash.
    const giftCardStep = document.getElementById("giftCardCheckoutStep") as HTMLButtonElement | null;
    const paymentStepInput = form.querySelector<HTMLInputElement>('input[name="paymentStep"]');
    const nothingToPayInput = form.querySelector<HTMLInputElement>('input[name="nothingToPay"]');
    const quoteFingerprint = document.getElementById("expectedQuoteFingerprint") as HTMLInputElement | null;
    const storeCodOnly = codOnly;
    let giftCardChosen = readStoredGiftCards().length > 0;
    let quotedPaymentMethods: readonly string[] | null = null;
    let shownPaymentStep = "";
    const payment = cartPaymentChoice(document, (method) => {
      setCartPaymentMethod(method);
      refreshPaymentStep();
    }, cartPageSignal);
    setCartPaymentMethod(payment.chosen());
    const refreshPaymentStep = () => {
      const quotedMethods = /^taxq_/.test(quoteFingerprint?.value ?? "") ? quotedPaymentMethods : null;
      const placesCash = codPlaceable && codPaymentStep({ storeCodOnly, codPlaceable, giftCardChosen, chosen: payment.chosen(), quotedMethods });
      const nothingToPay = quotedMethods?.[0] === "none";
      if (nothingToPayInput) nothingToPayInput.value = nothingToPay ? "1" : "";
      const goesTo = giftCardChosen ? null : payment.goesTo();
      const step = `${placesCash} ${giftCardChosen} ${goesTo}`;
      if (step === shownPaymentStep) return;
      shownPaymentStep = step;
      codOnly = placesCash;
      if (meta) {
        meta.dataset.codOnly = placesCash ? "true" : "false";
        meta.dataset.giftCardChosen = giftCardChosen ? "true" : "false";
      }
      if (paymentStepInput) paymentStepInput.value = placesCash && !storeCodOnly ? "skipped" : "";
      const cashAgreement = document.getElementById("cashAgreement");
      cashAgreement?.toggleAttribute("hidden", !placesCash);
      cashAgreement?.querySelector("input")?.toggleAttribute("disabled", !placesCash);
      refreshCartBlockingState();
      if (!checkoutUnavailable) {
        submitLabel = placesCash
          ? checkoutCopy.placeOrderText
          : goesTo ? checkoutText(checkoutCopy.continueToProviderText, { provider: goesTo }) : checkoutCopy.continueToPaymentText;
      }
      submit.render();
    };
    giftCardStep?.addEventListener("click", () => {
      // The cart no longer needs cash to pay: the payment step takes the card.
      giftCardChosen = true;
      refreshPaymentStep();
    }, { signal: cartPageSignal });
    let checkedPaymentMethods: readonly string[] | null = null;
    const offerPaymentMethods = () => {
      // One it can't be paid with gives way to the first that can: the total is asked for that one.
      if (payment.offer(quotedPaymentMethods ?? checkedPaymentMethods)) setCartPaymentMethod(payment.chosen());
      refreshPaymentStep();
    };
    window.addEventListener("cart-check-payment-methods", (event) => {
      checkedPaymentMethods = (event as CustomEvent<readonly string[]>).detail;
      offerPaymentMethods();
    }, { signal: cartPageSignal });
    window.addEventListener("cart-quote-payment-methods", (event) => {
      // A quote's methods, or null: the totals settled on an estimate (no address yet).
      quotedPaymentMethods = (event as CustomEvent<readonly string[] | null>).detail;
      offerPaymentMethods();
    }, { signal: cartPageSignal });
    refreshPaymentStep();

    /** The words above the button are the cart's own stop: they go with the buyer's repair. */
    let saysCartStop = false;
    const showCheckoutFormError = (message: string, focusTarget?: HTMLElement | null) => {
      saysCartStop = false;
      if (!checkoutFormMessage) return;
      checkoutFormMessage.textContent = message;
      checkoutFormMessage.classList.remove("hidden");
      checkoutFormMessage.scrollIntoView?.({ behavior: "smooth", block: "center" });
      // A button that is off takes no focus: the message does, so the keyboard and a screen reader stay where the words are.
      const target = focusTarget instanceof HTMLButtonElement && focusTarget.disabled ? null : focusTarget;
      (target ?? checkoutFormMessage).focus({ preventScroll: true });
    };

    const clearCheckoutFormError = () => {
      saysCartStop = false;
      if (!checkoutFormMessage) return;
      checkoutFormMessage.textContent = "";
      checkoutFormMessage.classList.add("hidden");
    };

    updateCheckoutButtonState();
    document.addEventListener("cart-updated", () => {
      if (saysCartStop && window.hasCartValidationIssues?.() !== true) clearCheckoutFormError();
    }, { signal: cartPageSignal });
    document.addEventListener("cart-updated", updateCheckoutButtonState, {
      signal: cartPageSignal,
    });
    document.addEventListener("discount-validation-state", updateCheckoutButtonState, {
      signal: cartPageSignal,
    });

    if (!form || !submitButton) return;

    onHistoryRestore(() => {
      currentPress = null;
      form.inert = false;
      submit.move("reset");
      return resumeCartPageFromHistory();
    }, cartPageSignal);

    const fields = enhanceCheckoutFields(
      checkoutInformationFields(form, checkoutCopy, () => readCheckoutDeliveryMode()),
      cartPageSignal,
    );
    // A restored draft never blurred: say now if a typed value (an email, a postal
    // code of another country once its rules are read) is wrong.
    fields.checkFilled();
    window.addEventListener(ADDRESS_RULES_EVENT, () => {
      fields.checkFilled();
      fields.recheckMarked();
    }, { signal: cartPageSignal });
    // New delivery options (or none read): a "Choose a delivery option." from an
    // earlier attempt follows them instead of standing beside a load failure.
    window.addEventListener("shippingLocationChange", () => fields.recheckMarked(), { signal: cartPageSignal });

    /**
     * Marks every problem under its field at once, then moves to the first
     * one (the phone field reports its own message in place).
     */
    const validateInformation = (): boolean => {
      const firstField = fields.validateAll();
      const phone = checkoutPhoneResult();
      // An empty phone is fine when this cart may go without one (a typed one must still be valid).
      const phoneMessage = phone.ok || (phone.message === "required" && readCheckoutPhoneNeed() === "optional")
        ? ""
        : phone.message === "required"
          ? checkoutCopy.phoneRequiredText
          : phone.message === "country"
            ? checkoutCopy.phoneCountryNotAcceptedText
            : phone.message === "invalid"
              ? checkoutCopy.phoneIntlInvalidText
              : checkoutCopy.phoneInvalidText;
      if (phoneMessage) {
        window.dispatchEvent(new CustomEvent("phone-validation-error", {
          detail: { name: "customerPhone", message: phoneMessage, focus: false },
        }));
      }
      const phoneInput = document.getElementById("customerPhone-input");
      // The phone is the first field on screen.
      let first: HTMLElement | null = (phoneMessage && phoneInput) || firstField;
      // Delivery options that couldn't be read leave nothing to choose: their
      // note says so; the order waits on its Try again.
      if (!first && readCheckoutDeliveryMode() !== "none") {
        first = document.querySelector<HTMLElement>('[data-shipping-methods][data-rates-failed="true"] [data-shipping-note] button');
      }
      if (!first) return true;
      first.scrollIntoView?.({ behavior: "smooth", block: "center" });
      const focusable = first.matches("fieldset")
        ? first.querySelector<HTMLElement>("input:checked, input")
        : first;
      focusable?.focus({ preventScroll: true });
      return false;
    };

    /**
     * What a press confirmed: the total beside the button and what the button
     * meant (cash placed here, or on to another way to pay). A different total is shown
     * and confirmed again, never placed (shipping-profiles QA D5); a quote that
     * changes how this buyer pays stops the press, and the buyer presses again
     * on the screen that shows it.
     */
    type Press = { total: string; country: string; placesCash: boolean; method: string | null; accountChecked: boolean; cartChecked: boolean; choiceGone?: boolean; patience?: Promise<unknown> };

    // The press whose checks may still act: a later press, or Back/Forward, ends an earlier one.
    let currentPress: Press | null = null;
    // The delivery option or pickup point the press confirmed is gone and another took its place: said at the
    // options, and never ordered by this press, not even at the same price (another shop to collect from).
    window.addEventListener("delivery-rate-rejected", () => { if (currentPress) currentPress.choiceGone = true; }, { signal: cartPageSignal });
    class PressSuperseded extends Error {}
    /** A check's answer for `press`, within the step limit (`bounded` false: the buyer's own choice). */
    async function answer<T>(press: Press, work: Promise<T> | T, bounded = true): Promise<T> {
      const value = await (bounded ? withinStepLimit(Promise.resolve(work)) : work);
      if (currentPress !== press) throw new PressSuperseded();
      return value;
    }

    /** For what the press can do without: a file that hangs holds it five seconds in all, however often it reads the page. */
    const aFewSeconds = (press: Press, work: Promise<unknown>) =>
      Promise.race([work, press.patience ??= new Promise((resolve) => setTimeout(resolve, 5_000))]);

    /** The press ends here (the page says why where it belongs): false, the press is over. */
    const fail = (reason: string, message?: string, focus?: HTMLElement | null) => {
      submit.move("fail", { reason });
      if (message) showCheckoutFormError(message, focus ?? submitButton);
      return false;
    };
    const paymentChanged = (press: Press) => {
      if (codOnly === press.placesCash && payment.chosen() === press.method) return false;
      fail("payment_changed");
      submitButton.focus({ preventScroll: true });
      return true;
    };

    /** One reading of the page for the press: true when it waited and reads the page again. */
    const checkPress = async (press: Press): Promise<boolean> => {
      clearCheckoutFormError();
      if (buyerUiPending()) {
        // An app's fields are still loading: check their answers once they are drawn.
        submit.move("step", { step: "buyer_ui" });
        await answer(press, buyerUiDrawn());
        return true;
      }
      for (const control of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-buyer-attribute]")) {
        if (!control.reportValidity()) return fail("attributes");
      }
      if (isDiscountValidationPending()) return fail("discount_pending");
      if (checkoutPhoneResult().pending || typedWhatsapp(document, readCheckoutDeliveryMode()).pending) {
        // Numbers outside the Bangladesh-mobile fast path need the full validator first.
        submit.move("step", { step: "phone" });
        await answer(press, loadCheckoutPhoneValidator());
        return true;
      }
      // Another country's address and the billing address are checked by its rules
      // before the buyer types a card number. Unread after this wait: the API's check says it.
      const rulesComing = needBillingRules();
      if (rulesComing) await answer(press, aFewSeconds(press, rulesComing));
      const addressRules = (abroad ?? billingRules)?.missingAddressRules(form, readCheckoutDeliveryMode());
      if (addressRules) {
        submit.move("step", { step: "address" });
        await answer(press, aFewSeconds(press, addressRules));
      }
      if (checkoutUnavailable) return fail("unavailable", checkoutUnavailableMessage);

      const pendingCheckout = readHostedPaymentRecoverySession();
      const checkoutId = form.querySelector<HTMLInputElement>('[name="checkoutId"]')?.value;
      if (pendingCheckout?.checkoutId && pendingCheckout.checkoutId === checkoutId) {
        return fail("existing_checkout", checkoutCopy.reviewExistingCheckoutText, document.getElementById("checkoutRecoveryLink"));
      }

      // Guest checkout off: the press checks the account once.
      if (!guestCheckoutEnabled && !press.accountChecked) {
        submit.move("step", { step: "account" });
        const session = await answer(press, getCustomerSession());
        if (isDiscountValidationPending()) return fail("discount_pending");
        if (session.unavailable) return fail("account_unavailable", session.error || checkoutCopy.accountUnavailableText);
        if (!session.authenticated) {
          fail("signed_out");
          window.dispatchEvent(new CustomEvent("open-auth-modal"));
          return false;
        }
        press.accountChecked = true;
        if (codOnly) return true;
      }

      if (isCartEmpty()) return fail("cart_empty", checkoutCopy.cartEmptyErrorText);

      // The place changed a moment ago (its code, city, country or the way of delivery): its options are on
      // their way, and the form is judged with them, never without.
      submit.move("step", { step: "quote" });
      await answer(press, shippingMethods?.settled());

      // Persist the current DOM immediately so explicit empty edits replace
      // older draft values before any async validation or navigation.
      persistCheckoutFormDraftNow(true);

      if (!validateInformation()) return fail("information");
      // Cash placed here: the required terms box first (the payment step asks for every other way).
      if (codOnly && !checkTermsAgreement(form)) return fail("terms");
      const phoneValidation = checkoutPhoneResult();

      const quoted = () => /^taxq_[A-Za-z0-9_-]{22}$/.test(quoteFingerprint?.value ?? "");
      if (codOnly && !quoted()) {
        // A thana chosen a moment ago: its options and total are on their
        // way. Wait for them and place the order the buyer sees (buyer QA M6),
        // deciding on that quote (it may add a method: the payment step follows).
        submit.move("step", { step: "quote" });
        await answer(press, shippingMethods?.settled());
        await answer(press, window.cartTotalsSettled?.());
        refreshPaymentStep();
        if (paymentChanged(press)) return false;
        if (quoted()) return true;
        // Still no total: said here, on the page the buyer is on.
        return fail("total_unverified", checkoutCopy.taxVerificationFailedText);
      }

      if (!press.cartChecked) {
        submit.move("step", { step: "cart" });
        // A quote still on its way (an address changed a moment ago) decides
        // how this buyer pays, as it does before the payment step: wait for
        // it, then place cash only if that fresh quote leaves cash alone.
        await answer(press, shippingMethods?.settled());
        await answer(press, window.cartTotalsSettled?.());
        refreshPaymentStep();
        if (paymentChanged(press)) return false;
        if (codOnly && !quoted()) return fail("total_unverified", checkoutCopy.taxVerificationFailedText);
        // A delivery rate the merchant removed or repriced since the buyer chose
        // it: say what changed next to the options and let the buyer review first.
        if (await answer(press, shippingMethods?.recheck())) return fail("delivery_rate_changed");
        // One fresh quote says the cart can be ordered; the cart check names what is wrong when it can't.
        const cartIsValid = await answer(press, window.quoteCartForOrder?.() ?? false)
          || await answer(press, window.validateCartSnapshot?.() ?? true);
        if (isDiscountValidationPending()) return fail("discount_pending");
        if (!cartIsValid || window.hasCartValidationIssues?.() === true) {
          // A price moved and nothing else: the lines take it, the page says so, and the next press confirms the new total.
          const pricesMoved = await answer(press, window.takeMovedPrices?.() ?? null);
          if (pricesMoved) return fail("total_changed", pricesMoved);
          fail("cart_invalid");
          // A removed thana is asked for again at its own field.
          const locationControl = document.querySelector<HTMLElement>(
            '[data-location-fields] [aria-invalid="true"]',
          );
          if (locationControl) {
            locationControl.scrollIntoView?.({ behavior: "smooth", block: "center" });
            locationControl.focus({ preventScroll: true });
            return false;
          }
          // A store app's rule is already said above this button.
          const ruleBanner = document.getElementById("cartRuleErrors");
          if (window.hasCartRuleErrors?.() && ruleBanner && !ruleBanner.classList.contains("hidden")) {
            ruleBanner.scrollIntoView?.({ behavior: "smooth", block: "center" });
            ruleBanner.focus({ preventScroll: true });
            return false;
          }
          // A refused delivery rate is explained next to the delivery options,
          // never with the cart-items copy.
          const blocked = window.getCartBlockedMessage?.();
          if (blocked || !document.querySelector("[data-shipping-notice]:not(.hidden)")) {
            showCheckoutFormError(blocked || checkoutCopy.reviewCartItemsText, submitButton);
            saysCartStop = true;
          }
          return false;
        }

        if (paymentChanged(press)) return false;
        // Lines an app needs a decision on (a protection plan or its decline): asked once,
        // then the changed cart is checked and quoted again before the order goes.
        if (hasUndecidedCartLines()) {
          const decided = await answer(press, decideUndecidedCartLines(submitButton), false);
          return decided.decided || fail("lines_undecided", decided.message, decided.focus);
        }
        if (codOnly) {
          press.cartChecked = true;
          return true;
        }
      }

      // The payment step's handoff waits for a total still on its way (cash posts only once quoted).
      if (!codOnly) {
        // Its options first: a country or a postal code changed during the press asks for others, and no total speaks for them yet.
        await answer(press, shippingMethods?.settled());
        await answer(press, window.cartTotalsSettled?.());
      }
      // The buyer pressed for another country: he sees this one's delivery and total, and presses for them.
      if (addressForm.country() !== press.country) return fail("total_changed", checkoutCopy.totalChangedReviewText);
      if (paymentChanged(press)) return false;
      if (press.choiceGone) return fail("delivery_option_gone");
      syncOrderTotal();
      // The summary already shows the new total; the next press confirms it.
      if (lastShownTotal !== press.total) return fail("total_changed", checkoutCopy.totalChangedReviewText);

      const attributesInput = document.getElementById("attributesInput") as HTMLInputElement | null;
      if (attributesInput) attributesInput.value = JSON.stringify(readBuyerAttributes());

      const submittedCart =
        (document.getElementById("cartItemsInput") as HTMLInputElement | null)?.value ?? "{}";

      if (!codOnly) {
        // ── Multi-gateway flow: hand the checkout to /checkout ──
        submit.move("hand_off");
        const formData = new FormData(form);
        const checkoutData: Record<string, string> = {};
        formData.forEach((value, key) => {
          checkoutData[key] = value as string;
        });
        checkoutData.customerPhone = phoneValidation.value;

        // The address travels only when something ships: a pickup or
        // service order carries none (the disabled address fieldset is not
        // in the form data; the location controls are read here).
        const deliveryMode = readCheckoutDeliveryMode();
        const locationValue = (name: string) => findNamedCheckoutControl(document, name)?.value;
        Object.assign(checkoutData, checkoutTransferPath(deliveryMode, {
          shippingCountryCode: addressForm.posted(),
          shippingAddressLine2: locationValue("shippingAddressLine2"),
          shippingDependentLocality: locationValue("shippingDependentLocality"),
          shippingLocality: locationValue("shippingLocality"),
          shippingAdminArea: locationValue("shippingAdminArea"),
          shippingPostalCode: locationValue("shippingPostalCode"),
          shippingAddress: locationValue("shippingAddress"),
          city: locationValue("city"),
          zone: locationValue("zone"),
          area: locationValue("area"),
          cityName: locationValue("cityName"),
          zoneName: locationValue("zoneName"),
          areaName: locationValue("areaName"),
        }));
        // The billing address: only what checkout asked for (Shopify's rule).
        const billingFields = checkoutBillingFields(deliveryMode, requireFullBillingAddress, checkoutData);
        for (const field of ["billingSameAsShipping", "billingCountryCode", ...BILLING_ADDRESS_FIELDS]) delete checkoutData[field];
        for (const [field, value] of Object.entries(billingFields)) checkoutData[field] = String(value);
        for (const field of Object.keys(checkoutData)) {
          if (checkoutData[field] === null || checkoutData[field] === undefined) delete checkoutData[field];
        }

        // The delivery or pickup option chosen (validation required one); none without physical items.
        const chosenMethod = deliveryMode === "none" ? undefined : window.lastShippingEventDetail;
        const shippingLocation = locationValue("shippingLocation");
        if (chosenMethod && shippingLocation) checkoutData.shippingLocation = shippingLocation;
        else delete checkoutData.shippingLocation;

        checkoutData["shippingCharge"] = String(chosenMethod
          ? getEffectiveCartShippingFee(JSON.parse(submittedCart), chosenMethod.fee, chosenMethod.freeOver, chosenMethod.quoted)
          : 0);
        if (chosenMethod) {
          checkoutData["shippingMethodId"] = chosenMethod.id;
          checkoutData["shippingMethodName"] = chosenMethod.name;
          if (chosenMethod.kind === "pickup") {
            if (chosenMethod.pickupAddress) checkoutData.pickupAddress = chosenMethod.pickupAddress;
            if (chosenMethod.pickupHours) checkoutData.pickupHours = chosenMethod.pickupHours;
          }
        }

        const transferWrite = writeCheckoutTransferSession(
          checkoutData,
          meta?.dataset.gateways || "[]",
        );
        if (!transferWrite.ok) {
          fail("transfer");
          const message = checkoutCopy[transferWrite.copyKey];
          const messageEl = document.getElementById("cartValidationMessage");
          if (!messageEl) {
            showCheckoutFormError(message, submitButton);
            return false;
          }
          messageEl.textContent = message;
          messageEl.classList.remove("hidden");
          messageEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
          return false;
        }
        emitCheckoutFormSubmitted(checkoutData);
        await keepBilling();
        // The next page opens on what was chosen here.
        const method = payment.chosen();
        if (method) writeCheckoutPaymentSelection(method);
        submit.move("redirect", {
          overlay: { title: checkoutCopy.openingPaymentOptionsTitle, message: checkoutCopy.openingPaymentOptionsMessage },
        });
        // What was handed over stands: nothing is changed any more while the page leaves.
        form.inert = true;
        window.location.href = pagePath(giftCardChosen ? "/checkout#giftCardSection" : "/checkout");
        return false;
      }

      // ── Cash placed here: the form's own POST, which the submit listener lets through ──
      const postedFields: Record<string, string> = {};
      new FormData(form).forEach((value, key) => {
        if (typeof value === "string") postedFields[key] = value;
      });
      emitCheckoutFormSubmitted({ ...postedFields, customerPhone: phoneValidation.value });
      await keepBilling();
      rememberSubmittedCart(submittedCart);
      submit.move("place", {
        overlay: { title: checkoutCopy.processingOrderTitle, message: checkoutCopy.processingOrderMessage },
      });
      form.requestSubmit();
      return false;
    };

    /** A service's billing place, for this account's next order; an order that ships has none of its own. */
    const keepBilling = async (): Promise<void> => {
      if (!billedAccount || readCheckoutDeliveryMode() !== "none") return;
      await loadLazyScript(() => import("@/lib/checkout/last-billing"), { needed: false }).then(({ rememberBilling }) => rememberBilling(form, billedAccount), () => undefined);
    };

    // An answer that moved the button or switched it off under the finger loses no press.
    keepPress(submitButton, () => form.requestSubmit(), cartPageSignal);
    form.addEventListener(
      "submit",
      (e) => {
        // The cash order's own POST, sent by the press it ends.
        if (submit.state.status === "placing") return;
        e.preventDefault();
        syncOrderTotal();
        const press: Press = { total: lastShownTotal, country: addressForm.country(), placesCash: codOnly, method: payment.chosen(), accountChecked: false, cartChecked: false };
        if (!submit.move("press", { step: "start" })) return;
        currentPress = press;
        void (async () => {
          // What the press took the focus from is read first.
          await answer(press, pressEnded());
          while (await checkPress(press));
        })().catch((error: unknown) => {
          // A check that threw or never answered: the button comes back and the buyer presses again.
          if (error instanceof PressSuperseded || currentPress !== press) return;
          fail(error instanceof SubmitStepTimeout ? "timeout" : "error", checkoutCopy.genericErrorText);
          if (!(error instanceof SubmitStepTimeout)) console.error("Checkout press failed:", error);
        });
      },
      { signal: cartPageSignal },
    );
  });

  // ── Address country ──
  // The chosen country's rules hide the fields it doesn't use and mark the
  // required ones (the form already works without this).
  abroad?.enhanceShippingCountry(document, { signal: cartPageSignal });

  // ── Address autocomplete ──
  // Only when an active app completes addresses (the layout names it): the
  // code loads then and not otherwise. The street line suggests addresses for
  // the countries the app serves; the form is the same without it.
  const addressApp = addressAutocompleteService();
  const streetLine = document.getElementById("shippingAddress");
  if (addressApp && (streetLine instanceof HTMLTextAreaElement || streetLine instanceof HTMLInputElement)) {
    // Without its script the street line is a plain field, as it is without the app.
    loadLazyScript(() => import("@/lib/checkout/address-autocomplete"), { needed: false }).then(({ apiPost, enhanceAddressAutocomplete }) => {
      enhanceAddressAutocomplete({
        root: document,
        input: streetLine,
        service: addressApp,
        locale: pageLocale(),
        copy: checkoutCopy,
        post: apiPost(browserApiUrl),
        signal: cartPageSignal,
      });
    }, () => undefined);
  }
}
