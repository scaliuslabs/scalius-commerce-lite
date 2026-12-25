// What a person reads before approving an AI assistant's change, in the
// dashboard's language: one sentence for what it wants to do, then each fact
// under a label the dashboard words (never the input's field name), money in
// its currency with its symbol, percentages as percentages, yes/no as words
// and listed values by their labels. Anything this cannot put in words is
// listed in `undescribed`, and the page does not offer Approve for it
// (approval-census.test.ts holds every operation that can ask to the
// vocabulary, in English and Bangla).
import { approvalAction, approvalChannelsEvent, approvalFieldKey, approvalFieldParentKey, approvalPercentOf, approvalValueKey } from "@scalius/shared/agent-approval";
import { BUILT_IN_ROLE_NAMES } from "@scalius/shared/built-in-roles";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { isSharedHost } from "@scalius/shared/outside-address";
import { foreignHosts, visibleText, type ForeignHost } from "@scalius/shared/visible-text";
import { dateLocale, formatDateTime as formatDateTimeIn, formatNumber as formatNumberIn, numberLocale } from "@scalius/shared/locale-format";
import type { PermissionName } from "@scalius/core/auth/rbac/types";
import { formatList } from "@scalius/shared/locale-words";
import { hasMessage, type Locale, translate } from "~/i18n";
import { APPROVAL_ACTIONS } from "~/i18n/agent-approval-actions";
import { APPROVAL_FIELDS } from "~/i18n/agent-approval-fields";
import { APPROVAL_VALUES } from "~/i18n/agent-approval-values";
import { notificationEventMessages } from "~/i18n/notification-events";
import { aiAccessMessages } from "~/i18n/settings-ai-access";
import { permissionMessages } from "~/i18n/settings-users";
import { webhookTopicMessages } from "~/i18n/settings-webhooks";
import { formatSavedMajorAmount } from "~/lib/order-money-format";
import { getStoreRegion, getStoreTimeZone } from "~/lib/store-time-zone";
import { orderNumberText } from "~/lib/order-number";
import { orderMessages, paymentMethodLabel } from "~/i18n/orders";
import type { ChangeTarget } from "./ChangeApprovalDetails";

/** Every digit of a value: what a person approves is what is stored (ten decimals hide only a computer's own noise). */
const UNROUNDED: Intl.NumberFormatOptions = { maximumFractionDigits: 10 };

/** An amount in its currency; one with more decimals than the currency has is shown as it was sent, never rounded. */
function exactAmount(amount: number, currencyCode: string, locale: string): string {
  const numbers = numberLocale(locale, getStoreRegion());
  const decimalPlaces = safeDecimals(currencyCode);
  const minor = amount * 10 ** decimalPlaces;
  return Math.abs(minor - Math.round(minor)) > 1e-6 ? `${formatNumberIn(amount, numbers, UNROUNDED)} ${currencyCode}` : formatSavedMajorAmount(amount, { currencyCode, decimalPlaces }, numbers);
}

/** One row of what the change does, as the platform wrote it from the operation's schema. */
export interface ChangeRow {
  kind: "change" | "address" | "price" | "money" | "target" | "setting" | "words" | "note";
  operationId: string;
  field: string | null;
  text: string;
  amount?: string;
  currency?: string | null;
  /** The stored value it replaces, when the store read it: a money row's (same units as `amount`), a setting row's text ("" for none). */
  before?: string;
  /** Every value the field carries: strings, numbers, booleans or null (the API's contract types them loosely). */
  values?: unknown[];
  type?: "enum" | "text" | "number" | "boolean" | "id" | "empty" | "masked";
  code?: "money_field" | "step_reference" | "body_not_shown" | "refund_all" | "refund_part" | "whole_balance" | "no_amount" | "contact_opens" | "units_still_sent" | "units_kept_back" | "list_prices";
  count?: number;
  /** A target row: the kind of record its ids name (named in `targets`), or `part` for a part of the record the change edits. */
  record?: string;
  /** A list's rows (an order's items): each value's entry, so the page shows one line per entry. */
  entries?: number[];
  /** A price row: of each id in `values`, its price before (null: none), after, and from how many units. */
  prices?: Array<readonly [before: string | null, after: string, fromQuantity: number] | readonly unknown[]>;
  /** Several changes in one approval: which change the row belongs to, from 0. */
  step?: number;
}

/** One price the change sets, beside the price now. */
export interface PriceLine {
  name: string;
  before: string | null;
  after: string;
  /** "−99.8%"; null for a price where there was none. */
  change: string | null;
  /** Halved or worse, doubled or more, or new: looks like a mistake until it is read. */
  large: boolean;
}

/** One fact the page shows: its label and its value, in words. */
interface ApprovalLine {
  /** `change` heads one of several changes: its facts follow it, up to the next. */
  kind: "change" | "address" | "money" | "setting" | "words" | "target" | "note" | "entry";
  label: string;
  value: string;
  /** Too long to take in at a glance: shown whole, and opened before Approve is offered. */
  long?: true;
}

/** From here a text is opened before it can be approved. */
const LONG_TEXT = 240;

export interface ApprovalDescription {
  /** What the assistant wants to do, one phrase per operation ("refund money on an order"). */
  actions: string[];
  lines: ApprovalLine[];
  /** The one amount it moves, with its currency; null when it states none, or several. */
  amount: string | null;
  /** What approving allows from now on: whole sites, and on a site anyone can have a page on, the one address. */
  allows: { hosts: string[]; addresses: string[] };
  /** Every price it changes, the largest change first. */
  prices: PriceLine[];
  /** Web addresses in it that are not the plain letters they look like. */
  hosts: ForeignHost[];
  /** What could not be put in words or shown in full (fields, values, operations, rows): the change cannot be approved. */
  undescribed: string[];
  /** Why, in words, once per reason. */
  reasons: string[];
}

const CURRENCY_FIELDS = new Set(["currency", "currencyCode", "budgetCurrency"]);
const COUNTRY_FIELDS = new Set(["countryCode", "countries", "shippingCountryCode", "billingCountryCode"]);
const LANGUAGE_FIELDS = new Set(["language", "locale"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function hasOwn(record: Readonly<Record<string, string>>, key: string): key is keyof typeof record {
  return Object.hasOwn(record, key);
}

function displayName(locale: Locale, type: "currency" | "region" | "language", code: string): string | null {
  try {
    return new Intl.DisplayNames([locale], { type, fallback: "none" }).of(code) ?? null;
  } catch {
    return null;
  }
}

/** The label of a field path, or null when the vocabulary has none. */
export function approvalFieldLabel(field: string, locale: Locale): string | null {
  const labels = APPROVAL_FIELDS[locale];
  const event = approvalChannelsEvent(field);
  if (event) return hasMessage(notificationEventMessages, event) ? translate(notificationEventMessages, event as keyof typeof notificationEventMessages.en, undefined, locale) : null;
  const parent = approvalFieldParentKey(field);
  if (parent && hasOwn(labels, parent)) return labels[parent]!;
  const key = approvalFieldKey(field);
  return hasOwn(labels, key) ? labels[key]! : null;
}

/** A listed value in words, or null when the vocabulary has none. */
export function approvalValueLabel(field: string, value: string, locale: Locale): string | null {
  const key = approvalValueKey(field);
  switch (key) {
    case "event":
      return hasMessage(notificationEventMessages, value) ? translate(notificationEventMessages, value as keyof typeof notificationEventMessages.en, undefined, locale) : null;
    case "topics":
      return hasMessage(webhookTopicMessages, value) ? translate(webhookTopicMessages, value as keyof typeof webhookTopicMessages.en, undefined, locale) : null;
    case "permission":
    case "permissions":
      return hasMessage(permissionMessages, value) ? translate(permissionMessages, value as PermissionName, undefined, locale) : null;
    case "preset":
      return hasMessage(aiAccessMessages, `preset_${value}`) ? translate(aiAccessMessages, `preset_${value}` as keyof typeof aiAccessMessages.en, undefined, locale) : null;
  }
  // A code the language has no name for (XDR) is shown as the code staff know it by.
  if (CURRENCY_FIELDS.has(key) && /^[A-Z]{3}$/.test(value)) return displayName(locale, "currency", value) ?? value;
  if (COUNTRY_FIELDS.has(key) && /^[A-Z]{2}$/.test(value)) return displayName(locale, "region", value) ?? value;
  if (LANGUAGE_FIELDS.has(key) && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value)) return displayName(locale, "language", value) ?? value;
  const values = APPROVAL_VALUES[locale];
  const parent = approvalFieldParentKey(field);
  if (parent && hasOwn(values, `${parent}=${value}`)) return values[`${parent}=${value}`]!;
  return hasOwn(values, `${key}=${value}`) ? values[`${key}=${value}`]! : null;
}

/** What a role may do, in words: "can View products, Adjust stock and Process refunds". */
export function rolePermissionsText(permissions: readonly string[], locale: Locale): string {
  const t = (key: keyof typeof aiAccessMessages.en, vars?: Record<string, string | number>) => translate(aiAccessMessages, key, vars, locale);
  if (permissions.length === 0) return t("changeRoleNothing");
  const words = permissions.map((permission) => hasMessage(permissionMessages, permission)
    ? translate(permissionMessages, permission as PermissionName, undefined, locale)
    : permission);
  return t("changeRoleCan", { permissions: formatList(words, locale) });
}

/** Records whose name is the text staff typed when it names no record (a place typed, not picked). */
const TYPED_WHEN_UNKNOWN = new Set(["place"]);

/** A record named on the page: its stored name, else its id; with its id beside a name so two alike can be told apart. */
function recordText(name: string | null, id: string): string {
  return name ? `${name} (${id})` : id;
}

/**
 * A record as staff know it, or null when it has no name: an order by its
 * number, a payment by its amount and method, a chargeback by its amount,
 * anything else by its stored name.
 */
export function targetRecordName(kind: ChangeTarget["kind"], record: ChangeTarget["records"][number], locale: Locale): string | null {
  const t = (key: keyof typeof aiAccessMessages.en, vars?: Record<string, string | number>) => translate(aiAccessMessages, key, vars, locale);
  const number = (value: number, options: Intl.NumberFormatOptions = UNROUNDED) => formatNumberIn(value, numberLocale(locale, getStoreRegion()), options);
  const amount = record.amount && record.currency && Number.isFinite(Number(record.amount))
    ? exactAmount(Number(record.amount), record.currency, locale)
    : null;
  if (kind === "payment" && amount) {
    const method = record.name ? paymentMethodLabel((key, vars) => translate(orderMessages, key, vars, locale), record.name, null) : "";
    return t("targetPaymentName", { amount, method });
  }
  if (kind === "dispute" && amount) return t("targetDisputeName", { amount });
  if (kind === "payout" && record.name !== null && amount) return t("targetPayoutName", { amount, payee: record.name });
  // A buyer's cart: its lines, then the subtotal it is priced at.
  if (kind === "shopping_session" && record.name !== null && amount) return t("targetShoppingSessionName", { lines: record.name, amount });
  // A built-in role by the name the role picker gives it, in the dashboard's language.
  if (kind === "role" && record.builtInRole) return BUILT_IN_ROLE_NAMES[locale][record.builtInRole];
  if (record.name === null) return null;
  return kind === "order" ? orderNumberText(record.name) : record.name;
}

/**
 * "Changes" a person reads: every row of the change, worded, and what could
 * not be. `targets` are the records the change acts on, named: a row of ids
 * all named there is shown there; any other id is shown in its row, by name
 * when it is named, else as the id itself.
 */
export function describeApproval(rows: readonly ChangeRow[], locale: Locale, targets: readonly ChangeTarget[]): ApprovalDescription {
  const t = (key: keyof typeof aiAccessMessages.en, vars?: Record<string, string | number>) => translate(aiAccessMessages, key, vars, locale);
  const number = (value: number, options: Intl.NumberFormatOptions = UNROUNDED) => formatNumberIn(value, numberLocale(locale, getStoreRegion()), options);
  const list = (items: readonly string[]) => formatList(items, locale);
  const actions: string[] = [];
  const lines: ApprovalLine[] = [];
  const undescribed: string[] = [];
  const reasons = new Set<string>();
  const cannot = (what: string, why: keyof typeof aiAccessMessages.en) => {
    undescribed.push(what);
    reasons.add(t(why));
  };
  const recordsOf = new Map(targets.map((target) => [target.kind as string, new Map(target.records.map((record) => [record.id, record]))]));
  const named = new Map(targets.flatMap((target) => target.records.map((record) => [record.id, targetRecordName(target.kind, record, locale)] as const)));
  /** An id as the page shows it: a listed value's label, a record's name with its id, or the id (a part's, or one it cannot name). */
  const idWords = (row: ChangeRow, id: string): string => {
    const worded = row.field ? approvalValueLabel(row.field, id, locale) : null;
    if (worded) return worded;
    const name = row.record && row.record !== "part" ? named.get(id) ?? null : null;
    return recordText(name, id);
  };
  const label = (field: string | null): string => {
    if (!field) return t("changeRowNote");
    const found = approvalFieldLabel(field, locale);
    if (found === null) cannot(`field ${field}`, "changeWhyNoWords");
    return found ?? t("changeFieldUnknown");
  };

  /** The row each line was made from, so a list's rows can give way to its entries' lines. */
  const madeFrom: ChangeRow[] = [];
  for (const row of rows) {
    const values = row.values ?? [];
    const before = lines.length;
    describeRow(row, values);
    for (let index = before; index < lines.length; index += 1) madeFrom[index] = row;
  }
  // Every value the owner reads: what it says a browser would open, by its real name.
  const hosts = new Map(rows.flatMap((row) => [...(row.values ?? []), row.before]).flatMap((value) => typeof value === "string" ? foreignHosts(value) : []).map((host) => [host.shown, host]));
  return { actions, lines: withEntryLines(rows, lines), amount: theAmount(), prices: priceLines(), hosts: [...hosts.values()], allows: allowed(), undescribed, reasons: [...reasons] };

  function theAmount(): string | null {
    const stated = rows.filter((row) => row.kind === "money");
    const moved = stated.length > 0 ? stated : rows.filter((row) => row.kind === "note" && (row.code === "refund_all" || row.code === "whole_balance"));
    const [only] = moved;
    return moved.length === 1 && only!.amount && only!.currency && only!.before === undefined ? savedMoney(only!.amount, only!.currency) : null;
  }

  /** Every price, the one that moves most first: a wrong one is seen before the ordinary ones. */
  function priceLines(): PriceLine[] {
    return rows.filter((row) => row.kind === "price").flatMap((row) => (row.prices ?? []).map((price, index) => {
      const [before, after, from] = price as readonly [string | null, string, number];
      const id = String((row.values ?? [])[index] ?? "");
      const name = recordText(named.get(id) ?? null, id);
      const moved = before === null || Number(before) === 0 ? null : Number(after) / Number(before) - 1;
      return {
        name: from > 1 ? t("changePriceFrom", { name, count: from }) : name,
        before: before === null || !row.currency ? null : savedMoney(before, row.currency),
        after: row.currency ? savedMoney(after, row.currency) : after,
        change: moved === null ? null : number(moved, { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" }),
        large: moved === null || moved <= -0.5 || moved >= 1,
        size: moved === null ? Number.POSITIVE_INFINITY : Math.abs(Math.log(Math.max(1 + moved, 1e-9))),
      };
    })).sort((left, right) => right.size - left.size).map(({ size: _size, ...line }) => line);
  }

  function allowed(): ApprovalDescription["allows"] {
    const asked = rows.filter((row) => row.kind === "address");
    return {
      hosts: [...new Set(asked.filter((row) => !isSharedHost(row.text)).map((row) => row.text))],
      addresses: [...new Set(asked.filter((row) => isSharedHost(row.text)).flatMap((row) => (row.values ?? []).map(String)))],
    };
  }

  function describeRow(row: ChangeRow, values: readonly unknown[]): void {
    switch (row.kind) {
      case "change": {
        // A change that asks only for an address: the addresses below are what it asks for.
        const outside = rows.some((each) => each.kind === "address" && each.operationId === row.operationId && each.step === row.step);
        const action = approvalAction(APPROVAL_ACTIONS[locale], row.operationId, rows) ?? (outside ? t("changeOutsideAction") : undefined);
        if (action) actions.push(action);
        else cannot(`operation ${row.operationId}`, "changeWhyNoWords");
        if (row.step !== undefined) lines.push({ kind: "change", label: t("changeStep", { n: number(row.step + 1) }), value: action ?? t("changeFieldUnknown") });
        break;
      }
      case "address":
        // Each address whole and as it is: what it carries out of the shop is in it.
        for (const address of values) lines.push({ kind: "address", label: t("changeOutsideAddress", { host: row.text }), value: String(address) });
        if (values.length === 0) cannot("address", "changeWhyNoWords");
        break;
      case "money": {
        const amount = Number(row.amount);
        const code = row.currency ?? null;
        if (!row.amount || !Number.isFinite(amount) || !code) {
          // An amount without its currency, or not an amount at all, cannot be read for what it is.
          cannot(`amount ${row.field ?? ""}`, "changeWhyMoney");
          lines.push({ kind: "money", label: label(row.field), value: row.amount && Number.isFinite(amount) ? `${number(amount)} ${t("changeCurrencyUnknown")}` : t("changeFieldUnknown") });
          break;
        }
        const money = exactAmount(amount, code, locale);
        const before = row.before !== undefined && !row.count && Number.isFinite(Number(row.before))
          ? exactAmount(Number(row.before), code, locale)
          : null;
        lines.push({
          kind: "money",
          label: label(row.field),
          // What it was, then what it becomes: "৳150.00 → ৳130.00".
          value: row.count ? t("changeMoneyTotal", { amount: money, count: row.count }) : before !== null ? `${before} → ${money}` : money,
        });
        break;
      }
      case "target": {
        const ids = values.map((value) => String(value));
        if (ids.length === 0) {
          cannot(`records ${row.field ?? ""}`, "changeWhyNoWords");
          break;
        }
        const records = row.record && row.record !== "part" ? recordsOf.get(row.record) : undefined;
        if (row.record === "role") {
          for (const id of ids) if (records?.get(id)?.name && !records.get(id)!.permissions) cannot(`role ${id}`, "changeWhyRole");
        }
        const unnamed = row.record === "part" ? [] : ids.filter((id) => !records?.get(id)?.name);
        // A record of a kind the page cannot name, or one with no name (gone, or not of that kind):
        // the change cannot be approved as named (the approve call refuses it too).
        if (unnamed.length > 0 && !TYPED_WHEN_UNKNOWN.has(row.record ?? "")) cannot(`records ${row.field ?? ""}`, "changeWhyUnnamed");
        // Every id named in "Affects" below: shown there, once (a list's entries show in their lines).
        // One of several changes names its records itself: "Affects" does not say which change acts on which.
        if (row.record !== "part" && unnamed.length === 0 && !row.entries && row.step === undefined) break;
        lines.push({ kind: "target", label: label(row.field), value: list(ids.map((id) => idWords(row, id))) });
        break;
      }
      case "price":
        // Its table is shown whole below; a price without its currency cannot be read.
        if (!row.currency || row.prices?.length !== values.length) cannot("prices", "changeWhyMoney");
        break;
      case "words": {
        const value = typeof values[0] === "string" ? values[0] : row.text;
        lines.push({ kind: "words", label: label(row.field), value, ...(value.length > LONG_TEXT || value.includes("\n") ? { long: true as const } : {}) });
        break;
      }
      case "setting": {
        const value = row.before !== undefined ? `${oneValue(row.field ?? "", row.before, row.type)} → ${settingValue(row, values)}` : settingValue(row, values);
        lines.push({ kind: "setting", label: label(row.field), value, ...(value.length > LONG_TEXT ? { long: true as const } : {}) });
        break;
      }
      case "note":
        lines.push({ kind: "note", label: t("changeRowNote"), value: noteValue(row) });
        break;
    }
  }

  /**
   * A list's rows (an order's items: product, SKU, quantity, price) as one
   * line per entry, never parallel lists joined with "and": the lines made
   * from rows with `entries` give way to an entry's line, in the first one's
   * place. Each list keeps to itself: two orders' items, or one change's two
   * lists, are never read as one.
   */
  function withEntryLines(source: readonly ChangeRow[], made: ApprovalLine[]): ApprovalLine[] {
    const lists = new Map<string, ChangeRow[]>();
    const listOf = new Map<ChangeRow, string>();
    for (const row of source) {
      if (!row.entries || row.entries.length !== (row.kind === "money" && !row.values ? 1 : (row.values ?? []).length)) continue;
      const key = `${row.step ?? ""}:${(row.field ?? "").split(".*")[0]}`;
      lists.set(key, [...(lists.get(key) ?? []), row]);
      listOf.set(row, key);
    }
    const shown = new Set<string>();
    return made.flatMap((line, index) => {
      const key = listOf.get(madeFrom[index]!);
      if (key === undefined) return [line];
      if (shown.has(key)) return [];
      shown.add(key);
      return entryLines(lists.get(key)!);
    });
  }

  /** One line per entry of one list: every field the list's rows carry for it. */
  function entryLines(grouped: readonly ChangeRow[]): ApprovalLine[] {
    const entryNumbers = [...new Set(grouped.flatMap((row) => row.entries!))].sort((a, b) => a - b);
    return entryNumbers.map((entry) => ({
      kind: "entry",
      label: t("changeEntry", { n: number(entry + 1) }),
      value: grouped.flatMap((row) => {
        const at = row.entries!.flatMap((value, index) => value === entry ? [index] : []);
        if (at.length === 0) return [];
        const fieldLabel = row.field ? approvalFieldLabel(row.field, locale) ?? t("changeFieldUnknown") : t("changeRowNote");
        if (row.kind === "money") {
          const amount = Number(row.values ? row.values[at[0]!] : row.amount);
          const code = row.currency ?? null;
          if (row.values && code) return [`${fieldLabel}: ${list(at.map((index) => savedMoney(String(row.values![index]), code)))}`];
          return [`${fieldLabel}: ${code && Number.isFinite(amount) ? exactAmount(amount, code, locale) : t("changeFieldUnknown")}`];
        }
        const values = at.map((index) => (row.values ?? [])[index]);
        const shown = row.kind === "target"
          ? values.map((value) => idWords(row, String(value)))
          : values.map((value) => oneValue(row.field ?? "", value, row.type));
        return [`${fieldLabel}: ${list(shown)}`];
      }).join(" · "),
    }));
  }

  function oneValue(field: string, value: unknown, type: ChangeRow["type"]): string {
    if (value === null || value === undefined || value === "") return t("changeValueNone");
    if (type === "masked") return typeof value === "string" && value ? t("changeSecretEnding", { tail: value }) : t("changeSecret");
    if (typeof value === "boolean") return t(value ? "changeYes" : "changeNo");
    if (typeof value === "number") {
      const percent = approvalPercentOf(field, value);
      if (percent !== null) return number(percent / 100, { style: "percent", ...UNROUNDED });
      return number(value);
    }
    if (typeof value !== "string") {
      cannot(`value ${field}`, "changeWhyNoWords");
      return t("changeFieldUnknown");
    }
    const worded = approvalValueLabel(field, value, locale);
    if (worded !== null) return worded;
    // A date or an instant, in the dashboard's language and the store's time zone.
    if (ISO_DATE.test(value) && Number.isFinite(Date.parse(value))) {
      return formatDateTimeIn(new Date(value), dateLocale(locale, getStoreRegion()), {
        timeZone: getStoreTimeZone(),
        dateStyle: "medium",
        ...(value.length > 10 ? { timeStyle: "short", ...(locale === "bn" ? { hourCycle: "h23" as const } : {}) } : {}),
      });
    }
    if (type === "enum") {
      cannot(`value ${field}=${value}`, "changeWhyNoWords");
      return t("changeFieldUnknown");
    }
    // Nothing unseen in it: a character that draws nothing stands as its code.
    return visibleText(value);
  }

  function settingValue(row: ChangeRow, values: readonly unknown[]): string {
    const field = row.field ?? "";
    if (values.length === 0 || row.type === "empty") return t("changeValueNone");
    return list(values.map((value) => oneValue(field, value, row.type)));
  }

  function savedMoney(amount: string, currencyCode: string): string {
    return exactAmount(Number(amount), currencyCode, locale);
  }

  function noteValue(row: ChangeRow): string {
    switch (row.code) {
      case "money_field": return t("changeNoteMoneyField", { field: row.field ? label(row.field) : "" });
      case "refund_all":
      case "refund_part":
        if (!row.amount || !row.currency) {
          cannot("refund", "changeWhyMoney");
          return t("changeFieldUnknown");
        }
        return t(row.code === "refund_all" ? "changeNoteRefundAll" : "changeNoteRefundPart", {
          paid: savedMoney(row.amount, row.currency),
        });
      case "no_amount": return t("changeNoteNoAmount");
      case "contact_opens": return t("changeNoteContactOpens");
      case "units_still_sent": return t("changeNoteUnitsStillSent");
      case "units_kept_back": return t("changeNoteUnitsKeptBack");
      case "list_prices": {
        const [earlier, converted, day] = row.values ?? [];
        const words = { count: row.count ?? 0, currency: row.currency ?? "", converted: Number(converted) };
        return typeof day === "string"
          ? t("changeNoteListPricesBack", { ...words, earlier: Number(earlier), date: formatDateTimeIn(new Date(day), dateLocale(locale, getStoreRegion()), { dateStyle: "long", timeZone: getStoreTimeZone() }) })
          : t("changeNoteListPrices", words);
      }
      case "whole_balance":
        return row.amount && row.currency
          ? t("changeNoteWholeBalanceNow", { balance: savedMoney(row.amount, row.currency) })
          : t("changeNoteWholeBalance");
      case "step_reference":
        cannot("step", "changeWhyLater");
        return t("changeNoteStepReference");
      case "body_not_shown":
        // Data a person cannot read cannot be approved.
        cannot("body", "changeWhyBody");
        return t("changeNoteBodyNotShown");
      default:
        cannot("note", "changeWhyNoWords");
        return t("changeFieldUnknown");
    }
  }
}

function safeDecimals(code: string): number {
  try {
    return getDecimalPlaces(code);
  } catch {
    return 2;
  }
}
