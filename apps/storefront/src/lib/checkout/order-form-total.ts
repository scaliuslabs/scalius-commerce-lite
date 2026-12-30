/**
 * The landing order form's total (components/checkout/OrderForm.astro). As the
 * buyer picks the place, option and quantity, `/checkout/quick` answers the
 * total as text (`intent=total`: the review page's own code, so no money is
 * computed here). One press places the order only against the total standing
 * on the form for its present inputs; anything else opens the review page.
 */
import { redraw } from "../redraw";
import type { OrderFormTotals } from "./quick-checkout-summary";

/** The fields a total depends on: nothing the buyer types about himself. */
const QUOTED_FIELDS = ["cartItems", "lineQuantity", "city", "zone", "shippingLocation"];
/** What the form carries for the press, and the places' names its ids already say: not what is being ordered. */
const PRESS_FIELDS = ["checkoutId", "expectedQuoteFingerprint", "reviewedChoices", "cityName", "zoneName"];
export const ORDER_FORM_QUOTE_DELAY_MS = 400;
/** A press whose page never came is allowed again after this. */
const PRESS_LOCK_MS = 15_000;

const newCheckoutId = () =>
  `chk_session_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/**
 * How long the same order keeps its checkout id in this tab. Long enough for a
 * buyer who comes Back, or reloads, and presses again; then it ends, because
 * one who wants the same thing again later must get a new order, not the
 * receipt of the old one.
 */
export const KEPT_CHECKOUT_ID_MS = 30 * 60_000;

/** 53 bits of the order (cyrb53): the tab keeps this, never the buyer's name, phone or address. */
function orderHash(order: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < order.length; index += 1) {
    const code = order.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36);
}

interface KeptCheckoutId {
  id: string;
  at: number;
}

/**
 * The checkout id `order` is sent with. The same order again is the same
 * checkout, which the API answers with the order it placed; another order has
 * its own. `memory` stands in for a tab that refuses storage.
 */
function checkoutIdFor(order: string, memory: Map<string, KeptCheckoutId>): string {
  const key = `scalius-order-form:${orderHash(order)}`;
  let kept = memory.get(key);
  try {
    kept = (JSON.parse(sessionStorage.getItem(key) ?? "null") as KeptCheckoutId | null) ?? kept;
  } catch {
    // Refused or unreadable: what this page remembers serves.
  }
  if (kept && typeof kept.id === "string" && Date.now() - kept.at < KEPT_CHECKOUT_ID_MS) return kept.id;
  const next = { id: newCheckoutId(), at: Date.now() };
  memory.set(key, next);
  try {
    sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    // The form orders all the same.
  }
  return next.id;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function enhanceOrderForm(form: HTMLFormElement): void {
  const button = form.querySelector<HTMLButtonElement>("[data-order-submit]");
  const summary = form.querySelector<HTMLElement>("[data-order-summary]");
  const rates = form.querySelector<HTMLFieldSetElement>("[data-order-rates]");
  const code = form.querySelector<HTMLButtonElement>("[data-order-code]");
  const field = (name: string) => form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${name}"]`);
  const idField = field("checkoutId");
  const fingerprintField = field("expectedQuoteFingerprint");
  const choicesField = field("reviewedChoices");
  if (!button || !summary || !rates || !code || !idField || !fingerprintField || !choicesField) return;
  const legend = rates.querySelector("legend");

  const value = (name: string) => String(new FormData(form).get(name) ?? "");
  const inputs = () => JSON.stringify(QUOTED_FIELDS.map(value));
  // Without the city and thana (a store that delivers to none) there is nothing to price here, for every visitor.
  const places = form.querySelector("[data-location-fields]") !== null;
  /** What is still to be chosen before there is a total: the thing itself, then where it goes; "" once both are. */
  const open = () => (!value("cartItems") ? summary.dataset.chooseOptionText ?? "" : value("city") && value("zone") ? "" : summary.dataset.chooseText ?? "");

  /** The total on the form, and the inputs it was answered for. */
  let shown: { inputs: string; totals: OrderFormTotals } | null = null;
  /** The inputs a total was last asked for. */
  let asked: string | null = null;
  let request = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborter: AbortController | undefined;
  let pressLock: ReturnType<typeof setTimeout> | undefined;
  let pressed = false;
  const memory = new Map<string, KeptCheckoutId>();

  const current = () => (shown && shown.inputs === inputs() ? shown.totals : null);

  function paintButton(): void {
    const totals = current();
    const total = totals?.rows.find((row) => row.kind === "total")?.value;
    const place = totals?.onePress === true && total !== undefined;
    button!.value = place ? "place" : "review";
    // One press skips the review page, where a discount code goes in.
    code!.hidden = !place;
    button!.textContent = place
      ? `${button!.dataset.placeLabel} · ${total}`
      : (total === undefined ? button!.dataset.totalLabel : button!.dataset.continueLabel) ?? "";
    form.toggleAttribute("data-order-stale", !totals);
  }

  function say(text: string): void {
    redraw(summary!, text ? [element("p", "scalius-order-form-note", text)] : []);
  }

  function drawTotals(totals: OrderFormTotals): void {
    if (totals.rows.length === 0) return say(totals.note);
    const list = element("dl", "scalius-order-form-rows");
    for (const row of totals.rows) {
      const line = element("div", "scalius-order-form-row");
      line.dataset.summaryRow = row.kind;
      line.append(element("dt", "", row.label), element("dd", "", row.value));
      list.append(line);
    }
    redraw(summary!, totals.due ? [list, element("p", "scalius-order-form-due", totals.due)] : [list]);
  }

  /** The address's delivery options: a choice to make only where there are several. */
  function drawRates(totals: OrderFormTotals): void {
    const list = JSON.stringify(totals.rates);
    if (rates!.dataset.list !== list) {
      const options = totals.rates.length === 1
        ? [Object.assign(element("input", ""), { type: "hidden", name: "shippingLocation", value: totals.rates[0]!.id })]
        : totals.rates.map((rate) => {
          const option = element("label", "scalius-order-form-option");
          option.dataset.rateId = rate.id;
          const radio = Object.assign(element("input", ""), { type: "radio", name: "shippingLocation", value: rate.id });
          const name = element("span", "scalius-order-form-option-label", rate.name);
          if (rate.description) name.append(element("small", "", rate.description));
          option.append(radio, name, element("span", "scalius-order-form-option-price", rate.fee));
          return option;
        });
      redraw(rates!, legend ? [legend, ...options] : options);
      rates!.dataset.list = list;
    }
    for (const radio of rates!.querySelectorAll<HTMLInputElement>('input[type="radio"]')) radio.checked = radio.value === totals.rateId;
    rates!.hidden = totals.rates.length < 2;
  }

  function noRates(): void {
    redraw(rates!, legend ? [legend] : []);
    delete rates!.dataset.list;
    rates!.hidden = true;
  }

  async function quote(): Promise<void> {
    const mine = ++request;
    const quoted = inputs();
    aborter = new AbortController();
    const body = new URLSearchParams({ intent: "total", from: "order-form" });
    for (const name of QUOTED_FIELDS) if (value(name)) body.set(name, value(name));
    let totals: OrderFormTotals | null = null;
    try {
      const response = await fetch(form.action, { method: "POST", body, headers: { Accept: "application/json" }, signal: aborter.signal });
      const answer = (await response.json()) as { success?: boolean; data?: OrderFormTotals };
      if (response.ok && answer.success === true && Array.isArray(answer.data?.rows) && Array.isArray(answer.data.rates)) totals = answer.data;
    } catch {
      totals = null;
    }
    // An answer for inputs that are no longer the form's is dropped, however late it is.
    if (mine !== request || quoted !== inputs()) return;
    if (!totals) {
      // The form still orders, in two steps; the next change asks again.
      asked = null;
      say("");
    } else {
      drawRates(totals);
      // The delivery option the answer chose is now the form's.
      asked = inputs();
      shown = { inputs: asked, totals };
      drawTotals(totals);
    }
    paintButton();
  }

  function refresh(): void {
    const next = inputs();
    if (next === asked) return paintButton();
    asked = next;
    shown = null;
    request += 1;
    clearTimeout(timer);
    aborter?.abort();
    paintButton();
    if (!places || open()) {
      noRates();
      say(places ? open() : "");
      return;
    }
    say(summary!.dataset.calculatingText ?? "");
    timer = setTimeout(() => void quote(), ORDER_FORM_QUOTE_DELAY_MS);
  }

  function unlock(): void {
    pressed = false;
    clearTimeout(pressLock);
    button!.removeAttribute("aria-disabled");
  }

  form.addEventListener("change", refresh);
  window.addEventListener("pageshow", (event) => {
    // Back to this page: the press is over, and the total may not be today's. A browser may also just have put
    // the buyer's choices back, with no change event.
    unlock();
    if (event.persisted) asked = null;
    refresh();
  });
  form.addEventListener("submit", (event) => {
    if (pressed) {
      event.preventDefault();
      return;
    }
    const totals = current();
    // Enter in a field submits by the form's first button, which only ever reviews.
    const place = event.submitter === button && button.value === "place" && totals?.onePress === true;
    button.value = place ? "place" : "review";
    fingerprintField.value = place ? totals.fingerprint : "";
    choicesField.value = place ? totals.choices : "";
    const order = [...new FormData(form)].flatMap(([name, entry]) =>
      PRESS_FIELDS.includes(name) ? [] : [[name, String(entry).trim()]]);
    idField.value = checkoutIdFor(JSON.stringify(order), memory);
    // Not `disabled`: a disabled button would drop its own intent from the post.
    pressed = true;
    button.setAttribute("aria-disabled", "true");
    pressLock = setTimeout(unlock, PRESS_LOCK_MS);
  });
  refresh();
}
