// Checkout phone field controller for the server-rendered markup in
// components/CheckoutPhoneField.astro.
//
// A number belongs to the country it was typed (or saved) under, until the field
// is emptied or the whole number is replaced, the buyer picks another code, or a
// number starts with "+". No change of the address's country reads it again: it is
// kept whole and shown short, after its own code. Any other edit is a correction
// under that code. A new number is read in the country the address form shows
// (its badge, hint and placeholder), or in the code the buyer picked. Without a
// shipping country select the field stays where the server put it. While the buyer
// has not chosen a country in the form himself, digits typed without a code go with
// his first choice where they are a mobile number there and none where they were typed:
// 0664 1234567 on a German page is Austria's, 0470 12 34 56 on a Belgian one stays.
// What is typed and no number yet stays as typed, over a change of page too.
//
// Bangladesh numbers are decided by a tiny fast path: only mobile numbers
// (01[3-9] + 8 digits) are accepted, landlines and 012… are refused. Numbers
// from other countries (and the country picker) lazy-load
// ./phone-intl, which runs the same libphonenumber validation the server
// applies. The fast path only accepts numbers libphonenumber also accepts, and
// the server re-validates every order, so the fast path never widens what an
// order can carry. The canonical E.164 value lives in the hidden
// `customerPhone` input (also exposed as `data-e164-value`); it stays empty
// until the visible number validates.
import type { PhoneCountryPolicy } from "@scalius/shared/customer-utils";
import { whenPressEnds } from "../press-end";
import { compactPhone } from "@scalius/shared/phone-input";
import type { PhoneHintLanguage } from "./phone-hint";
import type { PhoneAbroad, PhoneState } from "./phone-abroad";
import { loadLazyScript } from "@/scripts/lazy-script";
import {
  readCheckoutFormDraft,
  syncCheckoutTransferSession,
  writeCheckoutFormDraft,
} from "./session-state";
import { onTextEdit } from "@/lib/text-edits";

export interface CheckoutPhoneResult {
  ok: boolean;
  /** Canonical E.164 value; empty unless `ok`. */
  value: string;
  /** "mobile": a Bangladesh number that is not a mobile number. */
  message?: "required" | "invalid" | "mobile" | "country";
  /** Only the lazily loaded international validator can decide. */
  pending?: boolean;
}

// 01XXXXXXXXX, +8801XXXXXXXXX, 8801XXXXXXXXX, or 1XXXXXXXXX after separators are removed.
const BD_MOBILE = /^(?:\+?880|0)?(1[3-9]\d{8})$/;
// Every partial spelling that can still grow into BD_MOBILE. Typing one never
// loads the international validator.
const BD_MOBILE_PREFIX =
  /^(?:\+(?:8(?:8(?:0(?:1(?:[3-9]\d{0,8})?)?)?)?)?|8(?:8(?:0(?:1(?:[3-9]\d{0,8})?)?)?)?|0(?:1(?:[3-9]\d{0,8})?)?|1(?:[3-9]\d{0,8})?)$/;

export function normalizePhonePolicy(
  policy: PhoneCountryPolicy | undefined,
): Required<PhoneCountryPolicy> {
  const countries = [
    ...new Set(
      (policy?.countries ?? [])
        .map((country) => country.trim().toUpperCase())
        .filter((country) => /^[A-Z]{2}$/.test(country)),
    ),
  ];
  return { countries, mode: policy?.mode === "exclude" ? "exclude" : "include" };
}

export function phoneCountryAllowed(
  country: string,
  policy: Required<PhoneCountryPolicy>,
): boolean {
  if (policy.countries.length === 0) return true;
  const listed = policy.countries.includes(country);
  return policy.mode === "exclude" ? !listed : listed;
}

/**
 * The Bangladesh fast path. Returns null when only the international
 * validator can decide (a number from another country).
 */
export function quickValidatePhone(
  raw: string,
  policy: Required<PhoneCountryPolicy>,
  country: string,
): CheckoutPhoneResult | null {
  const compact = compactPhone(raw);
  if (!compact) return { ok: false, value: "", message: "required" };
  const bangladesh = compact.startsWith("+")
    ? compact.startsWith("+880")
    : country === "BD";
  if (!bangladesh) return null;
  const match = BD_MOBILE.exec(compact);
  if (!match) return { ok: false, value: "", message: "mobile" };
  return phoneCountryAllowed("BD", policy)
    ? { ok: true, value: `+880${match[1]}` }
    : { ok: false, value: "", message: "country" };
}

/** Shows a canonical E.164 value the way a buyer in that country types it. */
function displayPhone(e164: string, country: string): string {
  return country === "BD" && e164.startsWith("+880") ? `0${e164.slice(4)}` : e164;
}

const ANY_COUNTRY: Required<PhoneCountryPolicy> = { countries: [], mode: "include" };

/** A part of the field that loads when it is needed. */
export function lazyPart<Part>(load: () => Promise<Part>) {
  const part = {
    module: null as Part | null,
    failed: false,
    loading: null as Promise<Part | null> | null,
    // On checkout the draft keeps the typed details across the reload a newer build needs.
    load: () => part.loading ??= loadLazyScript(load, { draftRestores: true })
      .then((module) => {
        part.failed = false;
        return part.module = module;
      })
      .catch(() => {
        // Fail closed for this attempt; a later blur or submit retries.
        part.failed = true;
        return part.loading = null;
      }),
  };
  return part;
}
const intl = lazyPart(() => import("./phone-intl"));

let activeResult: (() => CheckoutPhoneResult) | null = null;
let activeAway: PhoneAbroad | null = null;

/** The current validation result of the checkout phone field. */
export function checkoutPhoneResult(): CheckoutPhoneResult {
  return activeResult?.() ?? { ok: false, value: "", message: "required" };
}

/**
 * A second contact number (WhatsApp) as the API reads it: any country's, one
 * without its country code as `country`'s. Pending until the international validator is
 * here; a validator that can't load leaves the answer to the API.
 */
export function contactPhoneResult(raw: string, country: string): CheckoutPhoneResult {
  return quickValidatePhone(raw, ANY_COUNTRY, country)
    ?? intl.module?.validateInternationalPhone(raw, ANY_COUNTRY, country)
    ?? { ok: intl.failed, value: "", pending: !intl.failed };
}

/** Loads the international validator so `checkoutPhoneResult` can decide. */
export async function loadCheckoutPhoneValidator(): Promise<void> {
  await Promise.all([activeAway?.load(), intl.load()]);
}

export interface CheckoutPhoneFieldOptions {
  /**
   * The words the field says per country (the page's checkout language).
   * Without them the hint and placeholder stay as the server rendered them.
   */
  copy?: PhoneHintLanguage;
  /** What a store that sells beyond Bangladesh hands over (scripts/cart-page.ts). */
  abroad?: typeof import("./abroad") | null;
}

/** Wires the server-rendered phone field. Safe to call once per page run. */
export function initCheckoutPhoneField(signal?: AbortSignal, options: CheckoutPhoneFieldOptions = {}): void {
  const root = document.getElementById("customerPhone-field");
  const input = document.getElementById("customerPhone-input") as HTMLInputElement | null;
  const canonical = root?.querySelector<HTMLInputElement>('input[name="customerPhone"]');
  const errorEl = document.getElementById("customerPhone-error");
  if (!root || !input || !canonical) return;

  const data = root.dataset;
  const policy = normalizePhonePolicy({
    countries: (data.countries ?? "").split(","),
    mode: data.countryMode === "exclude" ? "exclude" : "include",
  });
  // The page's checkout language, rendered by CheckoutPhoneField.astro (every message is a required prop).
  const messages = {
    required: data.requiredMessage ?? "",
    invalid: data.invalidMessage ?? "",
    mobile: data.mobileMessage ?? "",
    country: data.countryMessage ?? "",
  };
  const state: PhoneState = {
    // With several countries it is nobody's until their own rules say which one begins (./phone-abroad.ts).
    country: data.askCountry !== undefined ? "" : data.defaultCountry || "BD",
    known: null,
    typedUndecided: false,
    picked: false,
  };
  /** The countries of a store that sells beyond Bangladesh; without them the field stays where the server put it. */
  let away: PhoneAbroad | null = null;
  let buyerHasEdited = false;

  /** What the typed digits are in a country, once the rules that can say are loaded. */
  const readIn = (from: string): CheckoutPhoneResult => {
    const quick = quickValidatePhone(input.value, policy, from);
    if (quick) return quick;
    const waits = away?.waits() ?? null;
    if (!waits && intl.module) return intl.module.validateInternationalPhone(input.value, policy, from);
    return (waits ?? intl).failed
      ? { ok: false, value: "", message: "invalid" }
      : { ok: false, value: "", pending: true };
  };
  const holdsKnown = () => state.known !== null && input.value === state.known.shown;
  const result = (): CheckoutPhoneResult => holdsKnown() ? { ok: true, value: state.known!.value } : readIn(state.country);

  const setError = (message: string) => {
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.classList.toggle("hidden", !message);
    }
    // Swap the border colour (both classes set it; only one may be present).
    const box = root.querySelector("[data-phone-box]");
    box?.classList.toggle("border-destructive", Boolean(message));
    box?.classList.toggle("border-input", !message);
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  };

  const syncCanonical = () => {
    const current = result();
    const value = current.ok ? current.value : "";
    canonical.value = value;
    canonical.dataset.e164Value = value;
    return current;
  };

  const persist = (value: string) => {
    writeCheckoutFormDraft({ ...(readCheckoutFormDraft() ?? {}), customerPhone: value, customerPhoneTyped: value ? "" : input.value });
    syncCheckoutTransferSession({ customerPhone: value });
  };

  // Resolves numbers the fast path cannot decide once the validator arrives.
  const syncWhenIntlLoads = (onReady?: () => void) => {
    if (!result().pending) return;
    void loadCheckoutPhoneValidator().then(() => {
      if (signal?.aborted) return;
      syncCanonical();
      onReady?.();
    });
  };

  /** Holds a number as known: under its own country's code, short where it reads back so ("+32" and "470 12 34 56"). */
  const hold = (value: string) => {
    state.known = null;
    away?.toOwnCountry(value);
    const whole = displayPhone(value, state.country);
    const code = away?.codeOf(state.country);
    input.value = code && whole.startsWith(code) ? whole.slice(code.length).trim() : whole;
    const short = quickValidatePhone(input.value, policy, state.country) ?? intl.module?.validateInternationalPhone(input.value, policy, state.country);
    if (!short?.ok || short.value !== value) input.value = whole;
    state.known = { value, shown: input.value };
    state.typedUndecided = false;
  };

  // Shows a prefilled or saved phone only when it validates for this store.
  const applyValue = (phone: string | undefined) => {
    const value = phone?.trim() ?? "";
    state.known = null;
    input.value = value;
    const settle = () => {
      const read = result();
      if (read.ok) hold(read.value);
      else {
        input.value = "";
        away?.follow();
      }
      syncCanonical();
    };
    if (syncCanonical().pending) syncWhenIntlLoads(settle);
    else settle();
  };

  const validate = () => {
    const current = syncCanonical();
    if (current.pending) {
      syncWhenIntlLoads(validate);
      return;
    }
    // An empty, untouched field stays quiet until the buyer submits.
    if (!input.value.trim() && current.message === "required") {
      setError("");
      return;
    }
    setError(current.ok ? "" : messages[current.message ?? "invalid"]);
    if (current.ok) {
      // Digits nobody's country was chosen for stay as typed: they go along with the first choice. Bangladesh's own way of writing them is one.
      const goesAlong = state.typedUndecided && !compactPhone(input.value).startsWith("+");
      if (goesAlong && state.country === "BD") input.value = displayPhone(current.value, state.country);
      // Bangla digits, spaces and +880 become the familiar 01XXXXXXXXX.
      if (!holdsKnown() && !goesAlong) hold(current.value);
      syncCanonical();
      persist(current.value);
    }
  };

  away = options.abroad?.phoneAbroad({
    root, input, signal, state, copy: options.copy, holdsKnown, result, syncCanonical, persist,
    allowed: (each) => phoneCountryAllowed(each, policy),
    lazyPart,
  }) ?? null;
  activeAway = away;

  const draft = readCheckoutFormDraft();
  let typedBefore = false;
  if (input.value) {
    // The buyer typed before this script ran; that beats any saved draft.
    buyerHasEdited = true;
    persist(syncCanonical().value);
    syncWhenIntlLoads(() => persist(canonical.value));
  } else if (draft?.customerPhoneTyped && !draft.customerPhone) {
    // No number where he typed it, maybe one in the country he chose since: read here, and said if it is none.
    buyerHasEdited = true;
    state.typedUndecided = true;
    input.value = draft.customerPhoneTyped;
    typedBefore = true;
  } else if (draft && Object.prototype.hasOwnProperty.call(draft, "customerPhone")) {
    applyValue(draft.customerPhone);
  }

  // Whether the edit coming replaces the whole number; null where none was announced: the browser fills the field in.
  let replacesAll: boolean | null = null;
  let lastSeen = input.value;
  input.addEventListener("beforeinput", () => {
    replacesAll ||= input.selectionStart === 0 && input.selectionEnd === input.value.length;
  }, { signal });
  onTextEdit(
    input,
    () => {
      buyerHasEdited = true;
      setError("");
      const isNew = !input.value.trim() || (input.value !== lastSeen && !holdsKnown() && (replacesAll ?? true));
      replacesAll = null;
      lastSeen = input.value;
      if (!holdsKnown()) state.known = null;
      if (isNew) away?.newNumber();
      const current = syncCanonical();
      persist(current.ok ? current.value : "");
      const compact = compactPhone(input.value);
      if (current.pending && !(state.country === "BD" && BD_MOBILE_PREFIX.test(compact))) {
        syncWhenIntlLoads(() => persist(canonical.value));
      }
    },
    { signal },
  );
  // Its error waits for the press that left the field, so the next control does not move under it.
  input.addEventListener("blur", () => whenPressEnds(validate), { signal });

  window.addEventListener(
    "phone-prefill",
    (event) => {
      if (buyerHasEdited) return;
      const saved = readCheckoutFormDraft();
      const draftOwnsPhone = Boolean(
        saved && Object.prototype.hasOwnProperty.call(saved, "customerPhone"),
      );
      applyValue(draftOwnsPhone ? saved?.customerPhone : (event as CustomEvent<string>).detail);
    },
    { signal },
  );

  // Signing in replaces what was typed before (maybe someone else's number)
  // with the account's phone, like every other contact field.
  window.addEventListener(
    "customer-login",
    (event) => {
      buyerHasEdited = false;
      setError("");
      applyValue((event as CustomEvent<{ phone?: string | null } | undefined>).detail?.phone ?? "");
    },
    { signal },
  );

  // Back and reload: a browser puts the text of last time back after this ran, without its country.
  window.addEventListener("pageshow", () => {
    if (state.known && !buyerHasEdited) input.value = state.known.shown;
  }, { signal });

  // Another person's turn at this form.
  window.addEventListener("phone-clear", () => {
    buyerHasEdited = false;
    setError("");
    applyValue("");
  }, { signal });

  window.addEventListener(
    "phone-validation-error",
    (event) => {
      const detail = (event as CustomEvent<{ name?: string; message?: string; focus?: boolean }>).detail;
      if (detail?.name !== "customerPhone") return;
      setError(detail.message || messages.invalid);
      if (detail.focus !== false) requestAnimationFrame(() => input.focus());
    },
    { signal },
  );

  away?.start();
  if (typedBefore) validate();

  const button = root.querySelector<HTMLButtonElement>("[data-phone-country]");
  button?.addEventListener(
    "click",
    () => void (async () => {
      // The list's code comes with the press: the button says at once that it works.
      const busy = (on: boolean) => {
        button.setAttribute("aria-busy", String(on));
        button.classList.toggle("text-muted-foreground", on);
        button.classList.toggle("text-foreground", !on);
      };
      busy(true);
      const rules = await intl.load().finally(() => busy(false));
      if (!rules || signal?.aborted || root.querySelector("[data-phone-country-select]")) return;
      const select = rules.createCountrySelect({
        policy,
        selected: state.country,
        label: data.countryLabel ?? "",
      });
      select.addEventListener(
        "change",
        () => {
          const country = select.value;
          state.country = country;
          state.picked = true;
          // The digits are read under the code he picked.
          state.known = null;
          state.typedUndecided = false;
          const code = button.querySelector("[data-phone-code]");
          // Bangladesh is typed locally (01…), so it shows the country, not +880.
          if (code) code.textContent = country === "BD" ? "BD" : rules.callingCode(country);
          if (options.copy) rules.showPhoneHints(input, options.copy, country, country === "BD" ? null : away?.sold(country) ?? rules.phoneCountryMeta(country));
          buyerHasEdited = true;
          const current = syncCanonical();
          persist(current.ok ? current.value : "");
          input.focus();
        },
        { signal },
      );
      button.tabIndex = -1;
      button.setAttribute("aria-hidden", "true");
      button.after(select);
      select.focus();
      try {
        select.showPicker();
      } catch {
        // Focus alone is the fallback where showPicker is unsupported.
      }
    })(),
    { signal },
  );

  activeResult = result;
  signal?.addEventListener("abort", () => {
    if (activeResult !== result) return;
    activeResult = null;
    activeAway = null;
  });
}
