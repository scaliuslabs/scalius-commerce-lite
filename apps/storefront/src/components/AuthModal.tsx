// src/components/AuthModal.tsx
// The one sign-in dialog (Shopify-style): enter an email or phone, get a
// code, and you're in. A new buyer adds their name (and phone) after the code
// proves their contact; nobody is asked whether they "have an account".

import { pageOrderNumber, fieldPhone, pagePhone } from "@/lib/checkout-text";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import {
  getCustomerSession,
  sendCustomerOtp,
  verifyCustomerOtp,
  type AuthState,
  type CustomerInfo,
  type NewCustomerAccountDetails,
  type NewCustomerSuggestion,
} from "@/lib/api/customer-auth";
import { signOutCustomer } from "@/lib/customer-sign-out";
import { focusMainHeading } from "@/lib/focus-main-heading";
import type { CheckoutConfig } from "@/lib/api/checkout";
import { marketApiUrl } from "@/lib/api/browser-url";
import { CODE_MAX_ATTEMPTS, type CustomerAuthOtpChannel, type CustomerIdentitySettings } from "@scalius/shared/customer-auth-policy";

import { toLatinDigits } from "@scalius/shared/phone-input";
import type { PhoneCountryPolicy, PhoneReading } from "@scalius/shared/customer-utils";
import {
  checkContact,
  checkNewAccount,
  resolveCustomerAuthUi,
} from "@/lib/customer-auth-ui";
import { pageWait } from "@/lib/rate-limit-wait";
import { pagePath } from "@/lib/presence-url";
import { whenPressEnds } from "@/lib/press-end";
import { isSecondPress, keepKeyboard, openedNow, type Opening } from "@/lib/double-press";
import { pageLocale } from "@/lib/app-services";
import { signInApps } from "@/lib/page-sign-in-apps";
import { continueWithLabel, signInAppHref, signInLanguage } from "@/lib/sign-in-apps";
import { signInCopy } from "@/lib/sign-in-copy";
import { pagePhoneCountry, phoneCountryChoices, phoneCountryOption, phoneCountryWords, visitorCountry } from "@/lib/phone-countries";
import { formatCount, pageLanguage } from "@/lib/store-time-zone";

export interface AuthModalPrefill {
  name?: string;
  email?: string;
  phone?: string;
}

/** The `open-auth-modal` event detail. A receipt opens it for that order's buyer. */
export interface AuthModalOpenDetail {
  prefill?: AuthModalPrefill;
  source?: "receipt";
}

type Field = "contact" | "code" | "name" | "phone" | "email";

type Step = "contact" | "code" | "details" | "signed_in";

interface AuthSettings {
  /** Customer accounts, as published: only chosen channels that can send. */
  identity: CustomerIdentitySettings | null;
  phonePolicy: PhoneCountryPolicy;
  ready: boolean;
}

function settingsFromConfig(config: CheckoutConfig | null | undefined): AuthSettings {
  if (!config) {
    return { identity: null, phonePolicy: { countries: [], mode: "include" }, ready: false };
  }
  return {
    identity: config.customerIdentity ?? null,
    phonePolicy: {
      countries: Array.isArray(config.allowedCountries) ? config.allowedCountries : [],
      mode: config.allowedCountriesMode ?? "include",
    },
    ready: true,
  };
}

async function fetchCheckoutConfig(): Promise<CheckoutConfig | null> {
  try {
    const res = await fetch(marketApiUrl("/checkout/config"));
    if (!res.ok) return null;
    const json = await res.json() as { success: boolean; data: CheckoutConfig };
    return json.data ?? null;
  } catch {
    return null;
  }
}

function hasCustomerAuthMirrorCookie(): boolean {
  return typeof document !== "undefined"
    && document.cookie.split(";").some((cookie) => cookie.trim() === "cs_auth=1");
}

const inputClass =
  "h-11 w-full rounded-control border border-input bg-background px-inside text-base focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60 aria-[invalid=true]:border-destructive";
const linkButtonClass =
  "min-h-control text-sm link text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:text-muted-foreground disabled:no-underline";

/** A phone input with its country's code in front, where the page's market sells to several countries. */
function PhoneRow({ hidden, country, onCountry, disabled, children }: { hidden: boolean; country: string; onCountry: (country: string) => void; disabled: boolean; children: ReactNode }) {
  if (hidden) return children;
  const language = pageLanguage();
  return (
    <div className="flex gap-pair">
      <select
        aria-label={phoneCountryWords(language).label}
        data-auth-phone-country
        disabled={disabled}
        value={country}
        onChange={(event) => onCountry(event.target.value)}
        className={`${inputClass} max-w-24 shrink-0`}
      >
        <option value="">+</option>
        {phoneCountryChoices().map((choice) => <option key={choice.country} value={choice.country}>{phoneCountryOption(choice, language)}</option>)}
      </select>
      {children}
    </div>
  );
}

/** Counts down once per second; `start(0)` clears it. */
function useCountdown(): [number, (seconds: number) => void] {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (seconds <= 0) return;
    const id = window.setTimeout(() => setSeconds((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(id);
  }, [seconds]);
  return [seconds, useCallback((value: number) => setSeconds(Math.max(0, Math.ceil(value))), [])];
}

export default function AuthModal() {
  const [settings, setSettings] = useState<AuthSettings>(() => settingsFromConfig(window.__CHECKOUT_CONFIG__ as CheckoutConfig | undefined));
  const [isOpen, setIsOpen] = useState(false);
  const [step, setStep] = useState<Step>("contact");
  const [channel, setChannel] = useState<CustomerAuthOtpChannel>(() => resolveCustomerAuthUi(settings.identity).otpChannel);
  const [contact, setContact] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [code, setCode] = useState("");
  /** Refusals of the code sent last; after the last try only a new code works. */
  const [refusedCodes, setRefusedCodes] = useState(0);
  const [details, setDetails] = useState({ name: "", phone: "", email: "" });
  /** The latest order's address a new buyer can save; the server copies it. */
  const [orderAddress, setOrderAddress] = useState<NewCustomerSuggestion["address"]>(null);
  const [saveOrderAddress, setSaveOrderAddress] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState("");
  /** Where the page's market sells to several countries: the one a bare number is of, the visitor's own to begin with. */
  const [phoneCountry, setPhoneCountry] = useState("");
  /** The server's rate-limit sentence, shown with the wait while it runs. */
  const [limit, setLimit] = useState("");
  const [fromReceipt, setFromReceipt] = useState(false);
  /** No sender had taken the code yet when the answer came. */
  const [onItsWay, setOnItsWay] = useState(false);
  const [loading, setLoading] = useState(false);
  const [customer, setCustomer] = useState<CustomerInfo | null>(null);
  const [resendWait, startResendWait] = useCountdown();
  const [sendWait, startSendWait] = useCountdown();
  const inFlight = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const openedAt = useRef<Opening>({ at: 0 });
  /** Set by a sign-in in this opening on a page that shows it; focus then goes to the page's heading on close. */
  const signedInRef = useRef(false);
  /** Signed in just now, on a page that shows nothing of it: the dialog stays and says so until it is pressed away. */
  const [justSignedIn, setJustSignedIn] = useState(false);
  const prefillRef = useRef<AuthModalPrefill>({});

  const ui = useMemo(() => resolveCustomerAuthUi(settings.identity, channel), [settings.identity, channel]);
  const language = pageLanguage();
  const copy = signInCopy(language);
  const digits = (value: number) => formatCount(value);
  /** A number typed without its country code is one of the page's one country, else of the one chosen. */
  const pageCountry = pagePhoneCountry();
  const phoneReading: PhoneReading = { country: pageCountry ?? (phoneCountry || null), accepted: settings.phonePolicy };
  const phonePlaceholder = pageCountry === "BD" ? "01XXXXXXXXX" : undefined;
  /** A valid example number for the phone check's message in Bangladesh, in the page's digits. */
  const phoneExample = "01712345678".replace(/\d/g, (digit) => digits(Number(digit)));
  const wait = (seconds: number) => pageWait(seconds);
  const isEmail = ui.requestMethod === "email";
  const locked = refusedCodes >= CODE_MAX_ATTEMPTS;

  const applySession = useCallback((state: AuthState) => {
    if (state.authenticated && state.customer) {
      setCustomer(state.customer);
      setStep("signed_in");
    } else if (!state.unavailable) {
      setCustomer(null);
    }
  }, []);

  const methodRef = useRef(ui.requestMethod);
  methodRef.current = ui.requestMethod;
  const customerRef = useRef(customer);
  customerRef.current = customer;
  const settingsReadyRef = useRef(settings.ready);
  settingsReadyRef.current = settings.ready;
  const stepRef = useRef(step);
  stepRef.current = step;
  const sentToRef = useRef(sentTo);
  sentToRef.current = sentTo;

  const resetFlow = useCallback((prefill: AuthModalPrefill) => {
    setStep("contact");
    setCode("");
    setRefusedCodes(0);
    setError("");
    setLimit("");
    setFieldErrors({});
    setOrderAddress(null);
    const phone = prefill.phone ? fieldPhone(prefill.phone, pagePhoneCountry()) : "";
    setContact(methodRef.current === "email" ? prefill.email ?? "" : phone);
    setDetails({ name: prefill.name ?? "", phone, email: prefill.email ?? "" });
  }, []);

  useEffect(() => {
    const open = (event?: Event) => {
      const active = document.activeElement;
      returnFocusRef.current = active instanceof HTMLElement ? active : null;
      const detail = (event as CustomEvent<AuthModalOpenDetail | undefined> | undefined)?.detail
        ?? window.__scaliusAuthModalDetailPending;
      delete window.__scaliusAuthModalOpenPending;
      delete window.__scaliusAuthModalDetailPending;
      const prefill = detail?.prefill ?? {};
      prefillRef.current = prefill;
      setFromReceipt(detail?.source === "receipt");
      setIsOpen(true);
      if (pagePhoneCountry() === null) {
        void visitorCountry().then((own) => {
          if (phoneCountryChoices().some((choice) => choice.country === own)) setPhoneCountry((chosen) => chosen || own!);
        });
      }
      // A sent or accepted code stays valid for minutes: reopening continues
      // there (no new code, no resend wait) unless it opens for someone else.
      const wanted = methodRef.current === "email" ? prefill.email : prefill.phone;
      const checked = wanted ? checkContact(methodRef.current, wanted, { country: pagePhoneCountry() }) : null;
      const continues = (stepRef.current === "code" || stepRef.current === "details")
        && (!checked || (checked.ok && checked.value === sentToRef.current));
      if (!customerRef.current && !continues) resetFlow(prefill);
      if (!settingsReadyRef.current) {
        void fetchCheckoutConfig().then((config) => {
          const next = settingsFromConfig(config);
          setSettings({ ...next, ready: true });
          setChannel(resolveCustomerAuthUi(next.identity).otpChannel);
        });
      }
      if (hasCustomerAuthMirrorCookie()) void getCustomerSession().then(applySession);
    };
    window.addEventListener("open-auth-modal", open);
    if (window.__scaliusAuthModalOpenPending) open();
    else if (hasCustomerAuthMirrorCookie()) void getCustomerSession().then(applySession);
    return () => window.removeEventListener("open-auth-modal", open);
  }, [applySession, resetFlow]);

  const close = useCallback(() => setIsOpen(false), []);

  // While open the page stands still (global.css). On close focus returns to
  // the opener, where it stands, or, after signing in (the page now shows the account or the order), to
  // the page's main heading. Once per close, never on a step change.
  useEffect(() => {
    if (!isOpen) return;
    openedAt.current = openedNow();
    return () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      const signedInHere = signedInRef.current;
      signedInRef.current = false;
      setJustSignedIn(false);
      window.requestAnimationFrame(() => {
        if (signedInHere && focusMainHeading()) return;
        if (target?.isConnected) target.focus({ preventScroll: true });
      });
    };
  }, [isOpen]);

  // Focus the first field on every step; trap Tab; Esc closes.
  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    const frame = window.requestAnimationFrame(() => {
      const first = dialog?.querySelector<HTMLElement>("[data-autofocus]");
      (first ?? dialog)?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled)',
      ));
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      const at = document.activeElement;
      // A keyboard that stands nowhere (its button was switched off, say) comes back in.
      const lost = !dialog.contains(at);
      if (event.shiftKey && (lost || at === first || at === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (lost || at === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [close, isOpen, step]);

  const run = async (task: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      await task();
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  };

  const sendCode = () => run(async () => {
    const checked = checkContact(ui.requestMethod, contact, phoneReading, copy.check, phoneExample);
    if (!checked.ok) {
      setFieldErrors({ contact: checked.message });
      return;
    }
    setFieldErrors({});
    setError("");
    setLimit("");
    const result = await sendCustomerOtp({ method: ui.requestMethod, channel: ui.otpChannel, identifier: checked.value });
    if (!result.success) {
      if (!result.retryAfterSeconds) {
        setError(result.error);
        // No sender took a new code. The last one works, else the first step offers the other ways in.
        if (result.codeStillValid) setSentTo(checked.value);
        setStep(result.codeStillValid ? "code" : "contact");
        return;
      }
      setLimit(result.error);
      startSendWait(result.retryAfterSeconds);
      startResendWait(result.retryAfterSeconds);
      // The code already sent to this contact still works (even one sent before
      // this page loaded): open its field.
      if (result.codeStillValid || checked.value === sentTo) {
        setSentTo(checked.value);
        setStep("code");
      }
      return;
    }
    setSentTo(checked.value);
    setOnItsWay(!result.sent);
    setCode("");
    setRefusedCodes(0);
    startResendWait(result.resendAfterSeconds);
    setStep("code");
  });

  const signedIn = (next: CustomerInfo) => {
    // The cart fills in what it knows and the account opens: there the page itself says that it worked.
    const pageShowsIt = document.querySelector("#cartPageRoot, [data-account-shell]") !== null;
    signedInRef.current = pageShowsIt;
    setCustomer(next);
    setStep("signed_in");
    window.dispatchEvent(new CustomEvent("customer-login", { detail: next }));
    if (pageShowsIt) window.setTimeout(() => setIsOpen(false), 1500);
    else setJustSignedIn(true);
  };

  const verifyCode = (account?: NewCustomerAccountDetails) => run(async () => {
    if (!/^\d{6}$/.test(code)) {
      setFieldErrors({ code: copy.enterCode });
      return;
    }
    setFieldErrors({});
    setError("");
    setLimit("");
    const result = await verifyCustomerOtp({
      method: ui.requestMethod,
      channel: ui.otpChannel,
      identifier: sentTo,
      code,
      ...(account ? { account } : {}),
    });
    if (!result.success) {
      setError(result.error);
      if (!result.codeRefused) return;
      setRefusedCodes(refusedCodes + 1);
      // The code's last try, or a code that was right a step ago: only a new one works, and it can be sent now.
      if (step === "details" || refusedCodes + 1 >= CODE_MAX_ATTEMPTS) startResendWait(0);
      if (step === "details") setStep("code");
      return;
    }
    if (result.status === "needs_account_details") {
      // What the store already knows from this contact's latest order; typed values win.
      const suggestion = result.suggestion;
      if (suggestion) {
        setDetails((value) => ({
          name: value.name.trim() ? value.name : suggestion.name ?? "",
          phone: value.phone.trim() ? value.phone : suggestion.phone ? fieldPhone(suggestion.phone, pagePhoneCountry()) : "",
          email: value.email.trim() ? value.email : suggestion.email ?? "",
        }));
      }
      setOrderAddress(suggestion?.address ?? null);
      setSaveOrderAddress(true);
      setStep("details");
      return;
    }
    signedIn(result.customer);
  });

  const submitDetails = () => {
    const checked = checkNewAccount(ui, details, phoneReading, copy.check, phoneExample);
    if (!checked.ok) {
      setFieldErrors(Object.fromEntries(checked.errors.map(({ field, message }) => [field, message])));
      dialogRef.current?.querySelector<HTMLInputElement>(`#auth-${checked.errors[0]!.field}`)?.focus();
      return;
    }
    void verifyCode({ ...checked.account, saveOrderAddress: Boolean(orderAddress) && saveOrderAddress });
  };

  const signOut = () => run(async () => {
    // Also empties this browser's cart and checkout state (shared devices).
    await signOutCustomer();
    signedInRef.current = false;
    setCustomer(null);
    resetFlow({});
  });

  if (!isOpen) return null;

  const title = step === "signed_in"
    ? copy.title.signedIn
    : step === "details" ? copy.title.createAccount : copy.title.signIn;
  const destinationLabel = isEmail ? copy.email : copy.phone;
  const errorFor = (field: Field) => fieldErrors[field] ?? "";
  const clearError = (field: Field) => setFieldErrors(({ [field]: _cleared, ...rest }) => rest);
  // The wait shows once: on the code step the resend button counts it down.
  // "Continue with <app>": plain links through the same-origin proxy, back to this page after.
  const signInWords = signInLanguage(document.documentElement.lang);
  const signInAppLinks = signInApps().map((app) => ({
    id: app.id,
    label: continueWithLabel(app.name, signInWords),
    href: signInAppHref(app, { returnTo: window.location.pathname, locale: pageLocale() }),
  }));
  const alertText = error || (limit && sendWait > 0
    ? step === "code" ? limit : copy.tryAgainIn(limit, wait(sendWait))
    : "");

  return (
    <div
      className="fixed inset-0 z-[var(--scalius-z-overlay,70)] flex items-end justify-center bg-black/50 text-foreground sm:items-center sm:p-inside"
      onMouseDown={(event) => {
        const beside = event.target === event.currentTarget;
        keepKeyboard(openedAt.current, event.nativeEvent, beside);
        if (beside && !isSecondPress(openedAt.current, event.nativeEvent, true)) close();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="customer-auth-title"
        className="flex max-h-[calc(100dvh-1rem)] w-full max-w-md flex-col overflow-hidden rounded-t-card border border-border bg-background shadow-float focus:outline-none sm:rounded-card"
        data-private="dialog"
        data-part="sign-in"
      >
        <div className="flex shrink-0 items-center justify-between gap-field px-inside pt-inside">
          <h2 id="customer-auth-title" className="type-section" data-part="dialog-title">{title}</h2>
          <button
            type="button"
            onClick={close}
            aria-label={copy.close}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-button text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <form
          method="post"
          noValidate
          aria-busy={loading}
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (step === "contact") void sendCode();
            else if (step === "code") void verifyCode();
            else if (step === "details") submitDetails();
          }}
        >
          <div className="min-h-0 space-y-group overflow-y-auto overscroll-contain px-inside py-inside">
            {step === "signed_in" && customer && (
              <div className="space-y-pair">
                <p className="font-normal">{customer.name}</p>
                <p className="break-words text-sm text-muted-foreground">
                  {customer.email || (customer.phone ? pagePhone(customer.phone) : "")}
                </p>
              </div>
            )}

            {step === "contact" && (
              <>
                <p className="text-sm text-muted-foreground" data-part="dialog-text">
                  {isEmail ? copy.intro.email : copy.intro.phone}
                </p>
                {ui.showMethodSwitcher && (
                  <div className="flex gap-tie rounded-card border border-border bg-muted/50 p-tie" role="group" aria-label={copy.method.group}>
                    {ui.requestOptions.map((option) => (
                      <button
                        type="button"
                        key={option.channel}
                        disabled={loading}
                        aria-pressed={channel === option.channel}
                        onClick={() => {
                          setChannel(option.channel);
                          setFieldErrors({});
                          setError("");
                          const prefill = prefillRef.current;
                          setContact(option.method === "email" ? prefill.email ?? "" : prefill.phone ? fieldPhone(prefill.phone, pagePhoneCountry()) : "");
                        }}
                        className={`min-h-control flex-1 rounded-button px-pair text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${channel === option.channel ? "inline-flex items-center justify-center gap-tie bg-background font-semibold text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                      >
                        {/* The chosen channel is marked by more than colour: its weight and a tick (its focus ring stays the ring). */}
                        {channel === option.channel && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>}
                        {option.method === "email" ? copy.method.email : option.channel === "whatsapp" ? "WhatsApp" : copy.method.phone}
                      </button>
                    ))}
                  </div>
                )}
                <div className="space-y-pair">
                  <label htmlFor="auth-contact" className="text-sm font-semibold" data-part="field-label">{destinationLabel}</label>
                  <PhoneRow hidden={isEmail || pageCountry !== null} country={phoneCountry} disabled={loading} onCountry={(next) => { setPhoneCountry(next); clearError("contact"); }}>
                  <input
                    id="auth-contact"
                    data-autofocus
                    type={isEmail ? "email" : "tel"}
                    inputMode={isEmail ? "email" : "tel"}
                    autoComplete={isEmail ? "email" : "tel-national"}
                    placeholder={isEmail ? "name@example.com" : phonePlaceholder}
                    readOnly={loading}
                    value={contact}
                    aria-invalid={Boolean(errorFor("contact"))}
                    aria-describedby={errorFor("contact") ? "auth-contact-error" : undefined}
                    onChange={(event) => {
                      setContact(event.target.value);
                      clearError("contact");
                      setError("");
                      // A limit belongs to the contact it was for; another one may send.
                      setLimit("");
                      startSendWait(0);
                    }}
                    onBlur={() => {
                      if (!contact.trim()) return;
                      const checked = checkContact(ui.requestMethod, contact, phoneReading, copy.check, phoneExample);
                      if (!checked.ok) whenPressEnds(() => setFieldErrors({ contact: checked.message }));
                      else if (!isEmail) setContact(fieldPhone(checked.value, pagePhoneCountry()));
                    }}
                    className={inputClass}
                  />
                  </PhoneRow>
                  {errorFor("contact") && <p id="auth-contact-error" className="text-sm text-destructive">{errorFor("contact")}</p>}
                  {settings.ready && !ui.available && (
                    <p data-sign-in-unavailable role="alert" className="text-sm text-destructive">
                      {copy.codesUnavailable}
                    </p>
                  )}
                  {settings.ready && ui.available && !ui.phoneSignIn && (
                    <p data-phone-sign-in-note className="text-sm text-muted-foreground">
                      {copy.phoneUnavailable}
                    </p>
                  )}
                </div>
                {signInAppLinks.length > 0 && (
                  <ul className="space-y-pair border-t border-border pt-inside" data-sign-in-apps>
                    {signInAppLinks.map((app) => (
                      <li key={app.id}>
                        <a
                          href={app.href}
                          rel="nofollow"
                          className="w-full button-line"
                        >
                          {app.label}
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}

            {step === "code" && (
              <>
                <p className="break-words text-sm text-muted-foreground" data-part="dialog-text">
                  {(onItsWay ? copy.codeOnItsWay : copy.codeSentTo)(isEmail ? sentTo : pagePhone(sentTo))}
                </p>
                <div className="space-y-pair">
                  <label htmlFor="customer-otp" className="text-sm font-semibold" data-part="field-label">{copy.code}</label>
                  <input
                    id="customer-otp"
                    data-autofocus
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    readOnly={loading}
                    disabled={locked}
                    value={code}
                    aria-invalid={Boolean(errorFor("code"))}
                    aria-describedby={errorFor("code") ? "auth-code-error" : undefined}
                    onChange={(event) => { setCode(toLatinDigits(event.target.value).replace(/\D/g, "").slice(0, 6)); clearError("code"); }}
                    className={`${inputClass}`}
                  />
                  {errorFor("code") && <p id="auth-code-error" className="text-sm text-destructive">{errorFor("code")}</p>}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-field">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => { setStep("contact"); setCode(""); setError(""); setRefusedCodes(0); }}
                    className="min-h-control text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {isEmail ? copy.otherEmail : copy.otherNumber}
                  </button>
                  <button type="button" disabled={loading || resendWait > 0} onClick={() => void sendCode()} className={linkButtonClass}>
                    {resendWait > 0 ? copy.resendIn(wait(resendWait)) : copy.resend}
                  </button>
                </div>
              </>
            )}

            {step === "details" && (
              <>
                <p className="text-sm text-muted-foreground" data-part="dialog-text">
                  {isEmail ? copy.confirmed.email : copy.confirmed.phone}
                </p>
                <div className="space-y-pair">
                  <label htmlFor="auth-name" className="text-sm font-semibold" data-part="field-label">{copy.fullName}</label>
                  <input
                    id="auth-name"
                    data-autofocus
                    type="text"
                    autoComplete="name"
                    readOnly={loading}
                    value={details.name}
                    aria-invalid={Boolean(errorFor("name"))}
                    aria-describedby={errorFor("name") ? "auth-name-error" : undefined}
                    onChange={(event) => { setDetails((value) => ({ ...value, name: event.target.value })); clearError("name"); }}
                    className={inputClass}
                  />
                  {errorFor("name") && <p id="auth-name-error" className="text-sm text-destructive">{errorFor("name")}</p>}
                </div>
                {ui.newAccount.phone !== "hidden" && (
                  <div className="space-y-pair">
                    <label htmlFor="auth-phone" className="text-sm font-semibold" data-part="field-label">
                      {ui.newAccount.phone === "optional" ? copy.optional(copy.phone) : copy.phone}
                    </label>
                    <PhoneRow hidden={pageCountry !== null} country={phoneCountry} disabled={loading} onCountry={(next) => { setPhoneCountry(next); clearError("phone"); }}>
                    <input
                      id="auth-phone"
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel-national"
                      placeholder={phonePlaceholder}
                      readOnly={loading}
                      value={details.phone}
                      aria-invalid={Boolean(errorFor("phone"))}
                      aria-describedby={errorFor("phone") ? "auth-phone-help auth-phone-error" : "auth-phone-help"}
                      onChange={(event) => { setDetails((value) => ({ ...value, phone: event.target.value })); clearError("phone"); }}
                      className={inputClass}
                    />
                    </PhoneRow>
                    <p id="auth-phone-help" className="text-sm text-muted-foreground">{copy.courierPhone}</p>
                    {errorFor("phone") && <p id="auth-phone-error" className="text-sm text-destructive">{errorFor("phone")}</p>}
                  </div>
                )}
                {ui.newAccount.email !== "hidden" && (
                  <div className="space-y-pair">
                    <label htmlFor="auth-email" className="text-sm font-semibold" data-part="field-label">
                      {ui.newAccount.email === "optional" ? copy.optional(copy.email) : copy.email}
                    </label>
                    <input
                      id="auth-email"
                      type="email"
                      autoComplete="email"
                      readOnly={loading}
                      value={details.email}
                      aria-invalid={Boolean(errorFor("email"))}
                      aria-describedby={errorFor("email") ? "auth-email-error" : undefined}
                      onChange={(event) => { setDetails((value) => ({ ...value, email: event.target.value })); clearError("email"); }}
                      className={inputClass}
                    />
                    {errorFor("email") && <p id="auth-email-error" className="text-sm text-destructive">{errorFor("email")}</p>}
                  </div>
                )}
                {orderAddress && (
                  <label htmlFor="auth-save-address" className="flex min-h-control cursor-pointer items-start gap-field rounded-card border border-border p-inside text-sm">
                    <input
                      id="auth-save-address"
                      type="checkbox"
                      disabled={loading}
                      checked={saveOrderAddress}
                      onChange={(event) => setSaveOrderAddress(event.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
                    />
                    <span className="min-w-0">
                      <span className="block font-normal">
                        {orderAddress.orderNumber != null
                          ? copy.saveAddressFromOrder(pageOrderNumber(orderAddress.orderNumber, ""))
                          : copy.saveAddressFromLastOrder}
                      </span>
                      <span className="block break-words text-muted-foreground">{orderAddress.text}</span>
                    </span>
                  </label>
                )}
              </>
            )}
          </div>

          <div className="shrink-0 space-y-field border-t border-border px-inside py-inside">
            {alertText && <p role="alert" className="text-sm font-normal text-destructive">{alertText}</p>}
            <div className="flex gap-field">
              {step === "signed_in" && justSignedIn ? (
                <>
                  <button type="button" onClick={close} data-autofocus data-part="dialog-confirm" className="flex-1 button-main">
                    {copy.continueShopping}
                  </button>
                  <a href={pagePath("/account")} data-part="dialog-back" className="button-line">
                    {copy.viewAccount}
                  </a>
                </>
              ) : step === "signed_in" ? (
                <>
                  <a
                    href={pagePath("/account")}
                    data-part="dialog-confirm"
                    className="flex-1 button-main"
                  >
                    {copy.viewAccount}
                  </a>
                  <button
                    type="button"
                    onClick={() => void signOut()}
                    disabled={loading}
                    data-part="dialog-back"
                    className="button-line"
                  >
                    {copy.signOut}
                  </button>
                </>
              ) : (
                <button
                  type="submit"
                  disabled={
                    loading
                    || (step === "contact" && (!contact.trim() || sendWait > 0))
                    || (step === "code" && (code.length !== 6 || locked))
                  }
                  data-part="dialog-confirm"
                  className="flex-1 disabled:opacity-50 button-main"
                >
                  {loading
                    ? step === "contact" ? copy.submit.sending : step === "code" ? copy.submit.verifying : copy.submit.creating
                    : step === "contact" ? copy.submit.send : step === "code" ? copy.submit.verify : copy.submit.create}
                </button>
              )}
            </div>
            {step === "contact" && !fromReceipt && (
              <p className="text-center text-sm text-muted-foreground">
                {copy.guest.question} <a href={pagePath("/track-order")} className="link text-foreground">{copy.guest.trackOrder}</a>
              </p>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
