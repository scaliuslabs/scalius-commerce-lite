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
import type { PhoneCountryMeta } from "@scalius/shared/phone-example";
import { compactPhone, toLatinDigits } from "@scalius/shared/phone-input";
import type { SeveralCountries } from "./phone-several-countries";
import { phoneHints, type PhoneHintCopy } from "./phone-hint";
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
function lazyPart<Part>(load: () => Promise<Part>) {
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
/** Only a page whose market sells to several countries loads it. */
const severalCountries = lazyPart(() => import("./phone-several-countries"));

let activeResult: (() => CheckoutPhoneResult) | null = null;
let activeSeveral: (() => Promise<unknown>) | undefined;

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
  await Promise.all([activeSeveral?.(), intl.load()]);
}

export interface CheckoutPhoneFieldOptions {
  /**
   * The words the field says per country (the page's checkout language).
   * Without them the hint and placeholder stay as the server rendered them.
   */
  copy?: PhoneHintCopy;
}

/** The calling code and example of each country the store sells abroad, as the server wrote them. */
function readSoldCountries(value: string | undefined): Record<string, PhoneCountryMeta> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, PhoneCountryMeta>)
      : {};
  } catch {
    return {};
  }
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
  const soldCountries = readSoldCountries(data.phoneCountries);
  const several = data.askCountry !== undefined;
  // With several countries nobody knows the number's until their own rules arrive (./phone-several-countries.ts).
  let country = several ? "" : data.defaultCountry || "BD";
  let severalRules: SeveralCountries | undefined;
  let buyerHasEdited = false;
  // Set when the buyer opens the country picker: their choice then sticks.
  let pickedCountry = false;
  let addressCountryChosen = false;
  /** The digits were typed before the buyer chose a country in the form. */
  let typedUndecided = false;
  const shippingSelect = document.querySelector<HTMLSelectElement>("select[data-shipping-country]");

  /** What the typed digits are in a country, once the rules that can say are loaded. */
  const readIn = (from: string): CheckoutPhoneResult => {
    const quick = quickValidatePhone(input.value, policy, from);
    if (quick) return quick;
    const undecided = several && !severalRules && !compactPhone(input.value).startsWith("+") ? severalCountries : intl;
    if (undecided === intl && intl.module) return intl.module.validateInternationalPhone(input.value, policy, from);
    return undecided.failed
      ? { ok: false, value: "", message: "invalid" }
      : { ok: false, value: "", pending: true };
  };
  /** The number the field holds, once known: whole, and as it is shown after its code. */
  let known: { value: string; shown: string } | null = null;
  const holdsKnown = () => known !== null && input.value === known.shown;
  const result = (): CheckoutPhoneResult => holdsKnown() ? { ok: true, value: known!.value } : readIn(country);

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

  /** Writes the hint (its delivery, pickup and no-delivery sentences) and the placeholder for a country. */
  const showCountryWords = (next: string, meta: PhoneCountryMeta | null) => {
    if (!options.copy) return;
    const words = phoneHints(next, options.copy, meta);
    const help = document.getElementById("customerPhone-help");
    if (help) {
      const sentences = Array.from(help.children).filter((child) => child.tagName === "SPAN");
      if (sentences.length === 3) {
        sentences[0]!.textContent = words.hints.delivery;
        sentences[1]!.textContent = words.hints.pickup;
        sentences[2]!.textContent = words.hints.none;
      } else {
        help.textContent = words.hints.delivery;
      }
    }
    input.placeholder = words.placeholder;
  };

  /** Shows and reads in `next`; "" while the number's country is not known ("+": it names its own). */
  const showCountry = (next: string) => {
    country = next;
    const meta = next === "BD" ? null : soldCountries[next] ?? null;
    const code = root.querySelector("[data-phone-code]");
    // Bangladesh is typed locally (01…), so it shows the country, not +880.
    if (code) code.textContent = next === "BD" ? "BD" : meta?.code ?? "+";
    showCountryWords(next, meta);
    const current = syncCanonical();
    if (input.value.trim()) persist(current.ok ? current.value : "");
  };

  /** The address's country as the buyer, his draft or his account decided it, never the page's own beginning. */
  const decided = () => addressCountryChosen || shippingSelect?.dataset.decided !== undefined;
  /** In the form, now or on his last visit; the market selector alone is no choice of an address. */
  const chosenInForm = () => !shippingSelect || addressCountryChosen || shippingSelect.dataset.decided === "form";
  /** The country a new number is read in; "" where an order without an address names none. */
  const newNumberCountry = (): string | undefined => {
    const next = several ? severalRules?.begins() : shippingSelect?.value;
    if (next === undefined || next === "") return next;
    return phoneCountryAllowed(next, policy) && (next === "BD" || soldCountries[next]) ? next : undefined;
  };

  /** The first choice of a country, the number typed before it: whose is it? */
  const settleTyped = (next: string) => {
    const typed = toLatinDigits(input.value);
    if (typed.trim().startsWith("+")) return;
    void loadLazyScript(() => import("@scalius/shared/mobile-number"), { needed: false }).then(({ isMobileNumber }) => {
      if (signal?.aborted || !typedUndecided || pickedCountry || toLatinDigits(input.value) !== typed || newNumberCountry() !== next) return;
      typedUndecided = false;
      if (isMobileNumber(typed, next) && !isMobileNumber(typed, country)) showCountry(next);
    }, () => undefined);
  };

  // The country a new number is read in changed. The number in the field stays as it was typed; only one typed while
  // nobody had chosen a country goes along with the first choice, where it is a number there too.
  const followAddress = () => {
    const next = newNumberCountry();
    if (pickedCountry || next === undefined || next === country || holdsKnown()) return;
    const typed = result();
    // Under no country yet ("") the digits are nobody's: the first one known takes them.
    if (country && input.value.trim() && (typed.ok || typed.pending)) {
      if (typedUndecided && chosenInForm()) settleTyped(next);
      return;
    }
    if (chosenInForm()) typedUndecided = false;
    showCountry(next);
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

  /** The country a whole number names, `preferred` where several share its code ("+1"); null: none the store takes. */
  const codeOf = (each: string) => each === "BD" ? "+880" : soldCountries[each]?.code;
  const numberCountry = (value: string, preferred: string): string | null => {
    const named = ["BD", ...Object.keys(soldCountries)].filter((each) => phoneCountryAllowed(each, policy) && value.startsWith(codeOf(each)!));
    return named.includes(preferred) ? preferred : named[0] ?? null;
  };

  /** Holds a number as known: under its own country's code, short where it reads back so ("+32" and "470 12 34 56"). */
  const hold = (value: string) => {
    known = null;
    const own = value.startsWith(codeOf(country) ?? " ") ? null : numberCountry(value, newNumberCountry() ?? "");
    if (own && !pickedCountry) {
      input.value = "";
      showCountry(own);
    }
    const whole = displayPhone(value, country);
    const code = soldCountries[country]?.code;
    input.value = code && whole.startsWith(code) ? whole.slice(code.length).trim() : whole;
    const short = quickValidatePhone(input.value, policy, country) ?? intl.module?.validateInternationalPhone(input.value, policy, country);
    if (!short?.ok || short.value !== value) input.value = whole;
    known = { value, shown: input.value };
    typedUndecided = false;
  };

  // Shows a prefilled or saved phone only when it validates for this store.
  const applyValue = (phone: string | undefined) => {
    const value = phone?.trim() ?? "";
    known = null;
    input.value = value;
    const settle = () => {
      const read = result();
      if (read.ok) hold(read.value);
      else {
        input.value = "";
        followAddress();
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
      const goesAlong = typedUndecided && !compactPhone(input.value).startsWith("+");
      if (goesAlong && country === "BD") input.value = displayPhone(current.value, country);
      // Bangla digits, spaces and +880 become the familiar 01XXXXXXXXX.
      if (!holdsKnown() && !goesAlong) hold(current.value);
      syncCanonical();
      persist(current.value);
    }
  };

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
    typedUndecided = true;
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
      if (!holdsKnown()) known = null;
      if (isNew) {
        typedUndecided = !chosenInForm();
        const next = newNumberCountry();
        if (!pickedCountry && next !== undefined && next !== country) showCountry(next);
      }
      const current = syncCanonical();
      persist(current.ok ? current.value : "");
      const compact = compactPhone(input.value);
      if (current.pending && !(country === "BD" && BD_MOBILE_PREFIX.test(compact))) {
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
    if (known && !buyerHasEdited) input.value = known.shown;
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

  document.addEventListener(
    "change",
    (event) => {
      if (!(event.target as Element | null)?.matches?.("select[data-shipping-country]")) return;
      addressCountryChosen = true;
      followAddress();
    },
    { signal },
  );
  if (several) {
    const load = async () => {
      const part = await severalCountries.load();
      if (!part || severalRules || signal?.aborted) return;
      severalRules = part.severalCountries({
        root, input, signal, decided,
        first: data.defaultCountry || "BD",
        address: () => shippingSelect?.value,
        follow: followAddress,
      });
      followAddress();
      if (!country) showCountry("");
    };
    activeSeveral = load;
    void load();
  } else followAddress();
  if (typedBefore) validate();

  const button = root.querySelector<HTMLButtonElement>("[data-phone-country]");
  button?.addEventListener(
    "click",
    () => void (async () => {
      const rules = await intl.load();
      if (!rules || signal?.aborted || root.querySelector("[data-phone-country-select]")) return;
      const select = rules.createCountrySelect({
        policy,
        selected: country,
        label: data.countryLabel ?? "",
      });
      select.addEventListener(
        "change",
        () => {
          country = select.value;
          pickedCountry = true;
          // The digits are read under the code he picked.
          known = null;
          typedUndecided = false;
          const code = button.querySelector("[data-phone-code]");
          // Bangladesh is typed locally (01…), so it shows the country, not +880.
          if (code) code.textContent = country === "BD" ? "BD" : rules.callingCode(country);
          showCountryWords(country, country === "BD" ? null : soldCountries[country] ?? rules.phoneCountryMeta(country));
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
    activeSeveral = undefined;
  });
}
