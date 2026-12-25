// What the owner reads before approving an agent's change: written by the
// platform from the operation's declared schema, never ordered or worded by
// the caller, and kept as DATA: a list of typed rows, each rendered by the
// approval page under its own fixed label, so no value can make a row.
// - `change`: the operation (its registry summary and id);
// - `money`: every money field the input carries (x-scalius-money), as a
//   formatted amount with its ISO currency code, first and never dropped (a
//   long list is summed, not cut);
// - `target`: the records the change names, by id (filters are refused for
//   gated changes: ./confirm.ts filterSelectionOf);
// - `setting`: the change's other numbers, flags and codes;
// - `words`: free text the agent supplied, labelled as its own words;
// - `note`: the platform's own remarks (parts not shown, money fields changed).
// Every text value has control, line-break and Unicode format (direction
// override, zero-width) characters removed and is bounded, visibly cut.
import { AGENT_COMPONENT_SCHEMAS, AGENT_OPERATIONS_BY_ID } from "../../generated/agent-operations.gen";
import { moneyFieldsOf } from "../../openapi/operation-registry/money-fields";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { moneyMarkerOf, type MoneyFieldMarker } from "@scalius/shared/money-field";
import type { ConfirmStep } from "./confirm";
import { approvalClassOf, countedNoun, isStepGated } from "./confirm";
import { containsStepReference } from "./references";
import { cleanSummaryText, summaryText, type SummaryNoteCode, type SummaryRow, type SummaryRowKind, type SummaryValueType } from "../summary-rows";
import { approvalFieldDisposition, approvalIdRole, approvalInputFields, isApprovalIdField, secretTail, type ApprovalIdRole, type ApprovalInputField } from "@scalius/shared/agent-approval";

/** What one step's own record says about its money. */
export interface StepMoney {
  /** The order's or market's currency the change is in. */
  currency: string | null;
  /** What the order it changes still has paid, less what was refunded, in minor units. */
  paidMinor?: number;
  /** What that order still owes, in minor units. */
  balanceMinor?: number;
}

/**
 * The currencies an approval needs that the input alone does not name. Kept
 * per step: one request can change two price lists in two currencies with the
 * same operation.
 */
export interface SummaryCurrencies {
  store?: string;
  byStep?: ReadonlyMap<ConfirmStep, StepMoney>;
}

/** The writes that give an order's money back: the page says whether it is all of it. */
const ORDER_REFUNDS: ReadonlySet<string> = new Set(["dashboard.orders.refund", "dashboard.resources.refunds.create"]);

const LIST_SHOWN = 6;
const CURRENCY_KEY = /^(?:currency|currencyCode|[a-z]+Currency|[a-z]+CurrencyCode)$/;

interface Leaf {
  /** `body.items.*.unitPriceMinor`: array positions as `*`. */
  path: string;
  value: unknown;
  /** The object holding the value, for a currency named beside it. */
  parent: Record<string, unknown> | null;
  /** In a list of entries (an order's items): the entry, so the page shows one row per entry. */
  entry?: number;
}

function leaves(value: unknown, path: string, parent: Record<string, unknown> | null, out: Leaf[], entry?: number): void {
  if (Array.isArray(value)) {
    if (value.every((item) => item === null || typeof item !== "object")) {
      out.push({ path, value, parent, ...(entry !== undefined ? { entry } : {}) });
      return;
    }
    // The outermost list of objects numbers its entries.
    value.forEach((item, index) => leaves(item, `${path}.*`, parent, out, entry ?? index));
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      if (item && typeof item === "object") leaves(item, `${path}.${key}`, record, out, entry);
      else out.push({ path: `${path}.${key}`, value: item, parent: record, ...(entry !== undefined ? { entry } : {}) });
    }
    return;
  }
  out.push({ path, value, parent, ...(entry !== undefined ? { entry } : {}) });
}

/** Each value's entry in its list, when the values sit in a list of entries. */
function entriesOf(found: readonly Leaf[]): { entries: number[] } | Record<string, never> {
  if (found.length === 0 || found.some((leaf) => leaf.entry === undefined)) return {};
  return { entries: found.flatMap((leaf) => Array.isArray(leaf.value) ? leaf.value.map(() => leaf.entry!) : [leaf.entry!]) };
}

function keyOf(path: string): string {
  return path.split(".").filter((segment) => segment !== "*").at(-1) ?? path;
}

function namedCurrency(parent: Record<string, unknown> | null): string | null {
  if (!parent) return null;
  for (const [key, value] of Object.entries(parent)) {
    if (CURRENCY_KEY.test(key) && typeof value === "string" && /^[A-Z]{3}$/.test(value)) return value;
  }
  return null;
}

function decimalsOf(code: string | null): number {
  if (!code) return 2;
  try {
    return getDecimalPlaces(code);
  } catch {
    return 2;
  }
}

function currencyOf(marker: MoneyFieldMarker, parent: Record<string, unknown> | null, step: ConfirmStep, currencies: SummaryCurrencies): string | null {
  if (marker.currency === "named") return namedCurrency(parent);
  if (marker.currency === "store") return currencies.store ?? null;
  return currencies.byStep?.get(step)?.currency ?? null;
}

/** An amount in major units, formatted at its currency's decimals; one with more decimals than that as it was sent, never rounded. */
export function majorText(value: number, unit: MoneyFieldMarker["unit"], code: string | null): string {
  const decimals = decimalsOf(code);
  const major = unit === "minor" ? value / 10 ** decimals : value;
  const minor = major * 10 ** decimals;
  return Math.abs(minor - Math.round(minor)) > 1e-6 ? String(major) : major.toFixed(decimals);
}

/** A target row's record: the kind of record its ids name, `part` for a part of the record the change edits, nothing when unknown. */
function recordOf(role: ApprovalIdRole): Pick<SummaryRow, "record"> {
  if (role.role === "record") return { record: role.kind };
  return role.role === "part" ? { record: "part" } : {};
}

function fieldLabel(path: string): string {
  return cleanSummaryText(path.replace(/^(?:body|query)\./, ""), 120);
}

function isWords(value: unknown): value is string {
  return typeof value === "string" && (/\s/.test(value) || value.length > 40 || /[^A-Za-z0-9_.:@+-]/.test(value));
}

function scalarText(value: unknown): string {
  if (Array.isArray(value)) {
    const shown = value.slice(0, LIST_SHOWN).map((item) => JSON.stringify(item)).join(", ");
    return value.length > LIST_SHOWN ? `[${shown}, and ${value.length - LIST_SHOWN} more]` : `[${shown}]`;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

type RowValue = string | number | boolean | null;

/** A value as the page words it: as it was sent, never cut or cleaned; anything but a scalar as JSON text. */
function rowValue(value: unknown): RowValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "number") return value;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** What the values are, by what the schema says the field holds. */
function valueType(values: readonly unknown[], field: ApprovalInputField | undefined): SummaryValueType {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (present.length === 0) return "empty";
  if (present.every((value) => typeof value === "boolean")) return "boolean";
  if (present.every((value) => typeof value === "number")) return "number";
  return field?.enumValues ? "enum" : "text";
}

function noteText(code: SummaryNoteCode, field: string | null, count?: number): string {
  switch (code) {
    case "money_field": return `Changes money fields: ${field}`;
    case "step_reference": return "Some values come from earlier steps and are not known yet";
    case "refund_all": return "This is everything the customer has paid on the order and not been refunded";
    case "refund_part": return "This is part of what the customer has paid on the order";
    case "units_still_sent": return "This is less than what the customer paid for the items it names: they are still sent";
    case "units_kept_back": return "The items it names stay in the store and are not sent";
    case "list_prices": return `The prices of this market's price lists change with its currency: ${count} in all`;
    case "no_amount": return "The request names no amount of money, so this page cannot say how much it comes to";
    case "contact_opens": return "Whoever has the new phone or email may be able to sign in with a code and see this as their own";
    case "whole_balance": return "This takes the whole balance the order owes when it runs";
    case "body_not_shown": return `The request carries a ${count}-byte body this page cannot show`;
  }
}

/** A note row: the platform's own remark, worded by its code. */
export function noteRow(operationId: string, code: SummaryNoteCode, field: string | null = null, count?: number): SummaryRow {
  return { kind: "note", operationId, field, text: noteText(code, field, count), code, ...(count !== undefined ? { count } : {}) };
}

/** A customer's or an order's own phone or email: a buyer who proves it gets what is filed under it. */
const CONTACT_POINTER = /\/(?:customer)?(?:phone|email)$/i;

function changeRow({ operation }: ConfirmStep): SummaryRow {
  return { kind: "change", operationId: operation.operationId, field: null, text: cleanSummaryText(operation.summary || operation.operationId) };
}

/** Every address outside the shop, whole, under its host: what an owner allows by approving. */
function outsideRows({ operation, outside }: ConfirmStep): SummaryRow[] {
  const byHost = new Map<string, Set<string>>();
  for (const { host, address } of outside?.addresses ?? []) byHost.set(host, (byHost.get(host) ?? new Set()).add(address));
  return [...byHost].map(([host, addresses]) => ({ kind: "address", operationId: operation.operationId, field: null, text: host, values: [...addresses], type: "text" }));
}

function stepRows(step: ConfirmStep, currencies: SummaryCurrencies): SummaryRow[] {
  const { operation, input } = step;
  const operationId = operation.operationId;
  const row = (kind: SummaryRowKind, field: string | null, text: string, extra: Partial<SummaryRow> = {}): SummaryRow =>
    ({ kind, operationId, field, text: cleanSummaryText(text), ...extra });
  const entry = AGENT_OPERATIONS_BY_ID[operationId];
  const schemaFields = entry ? approvalInputFields(entry.inputSchema, AGENT_COMPONENT_SCHEMAS) : [];
  const fields = new Map(schemaFields.map((field) => [field.path, field]));
  // Rows follow the schema's order, never the order the agent wrote its body in.
  const order = new Map(schemaFields.map((field, index) => [field.path, index]));
  const fieldOf = (path: string) => fields.get(path) ?? fields.get(`${path}.*`);
  const disposition = (path: string) => fieldOf(path)?.disposition ?? approvalFieldDisposition(path);
  /** A word the field lists beside an amount or ids ("balance", "all"): neither an amount nor a record's id. */
  const isListed = (path: string, value: unknown) => typeof value === "string" && (fieldOf(path)?.enumValues?.includes(value) ?? false);
  const all: Leaf[] = [];
  if (input.body !== undefined) leaves(input.body, "body", null, all);
  if (input.query) leaves(input.query, "query", null, all);

  const rows: SummaryRow[] = [changeRow(step), ...outsideRows(step)];
  const contacts = (step.changedMoneyFields ?? []).filter((pointer) => CONTACT_POINTER.test(pointer));
  if (contacts.length > 0) rows.push(noteRow(operationId, "contact_opens"));
  for (const pointer of step.changedMoneyFields ?? []) {
    if (contacts.includes(pointer)) continue;
    rows.push(noteRow(operationId, "money_field", pointer.replace(/^\/(?:body|query|path)\//, "").replace(/\//g, ".")));
  }

  const moneyRows = (path: string, label: string, marker: MoneyFieldMarker, code: string | null, found: readonly Leaf[], alone: boolean) => {
    const numbers = found.map((leaf) => leaf.value).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    if (numbers.length !== found.length) {
      // Not an amount: shown as such, and the change cannot be approved (no amount to read).
      rows.push(row("money", label, `not a number: ${found.map((leaf) => scalarText(leaf.value)).join(", ")}`, { currency: code }));
      return;
    }
    if (found.length <= LIST_SHOWN) {
      // The stored amount it replaces, read by the money-field comparison: shown "from → to".
      const stored = step.storedMoney?.[`/${path.replace(/\./g, "/")}`];
      found.forEach((leaf, index) => rows.push(row("money", label, "", {
        amount: majorText(numbers[index]!, marker.unit, code),
        currency: code,
        ...(alone && leaf.entry === undefined && typeof stored === "number" && Number.isFinite(stored)
          ? { before: majorText(stored, marker.unit, code) }
          : {}),
        ...(leaf.entry !== undefined ? { entries: [leaf.entry] } : {}),
      })));
      return;
    }
    const total = numbers.reduce((sum, value) => sum + value, 0);
    if (found.every((leaf) => leaf.entry !== undefined)) {
      // Each entry's own amount: a total would hide the one that is wrong.
      rows.push(row("money", label, "", { amount: majorText(total, marker.unit, code), currency: code, count: numbers.length, values: numbers.map((value) => majorText(value, marker.unit, code)), entries: found.map((leaf) => leaf.entry!) }));
      return;
    }
    const text = `${numbers.length} amounts, lowest ${majorText(Math.min(...numbers), marker.unit, code)}, highest ${majorText(Math.max(...numbers), marker.unit, code)}`;
    rows.push(row("money", label, text, { amount: majorText(total, marker.unit, code), currency: code, count: numbers.length }));
  };
  // Money first, every field the schema declares, whoever ordered the body.
  // What the price table holds is read there.
  const inPrices = new Set(step.lateCovers ?? []);
  const shown = new Set<Leaf>(all.filter((leaf) => inPrices.has(leaf.path)));
  const seen = new Set<string>();
  for (const field of entry ? moneyFieldsOf(entry.inputSchema, AGENT_COMPONENT_SCHEMAS) : []) {
    const marker = moneyMarkerOf(field.schema);
    // A field union variants share is one field.
    if (!marker || seen.has(field.path)) continue;
    seen.add(field.path);
    // "balance" in an amount's place: said in words, with what the order owes now.
    const balance = all.find((leaf) => leaf.path === field.path && leaf.value === "balance" && isListed(leaf.path, leaf.value));
    if (balance) {
      shown.add(balance);
      const due = currencies.byStep?.get(step)?.balanceMinor;
      const code = currencies.byStep?.get(step)?.currency ?? null;
      rows.push({ ...noteRow(operationId, "whole_balance"), ...(due !== undefined && code ? { amount: majorText(due, "minor", code), currency: code } : {}) });
      continue;
    }
    const found = all.filter((leaf) => leaf.path === field.path && !shown.has(leaf) && leaf.value !== undefined && leaf.value !== null && !isListed(field.path, leaf.value));
    if (found.length === 0) continue;
    found.forEach((leaf) => shown.add(leaf));
    const label = fieldLabel(field.path);
    // Amounts beside different currencies are never one total, nor all in the first one's.
    const byCurrency = new Map<string | null, Leaf[]>();
    for (const leaf of found) {
      const code = currencyOf(marker, leaf.parent, step, currencies);
      byCurrency.set(code, [...(byCurrency.get(code) ?? []), leaf]);
    }
    for (const [code, leavesIn] of byCurrency) moneyRows(field.path, label, marker, code, leavesIn, found.length === 1);
  }

  // The records its late names meant, and each price beside the price now.
  for (const late of step.lateRows ?? []) rows.push(late.kind === "note" && late.code ? noteRow(operationId, late.code) : { ...late, operationId });
  // An order names products, not prices: each unit's price now (one set by hand stands above), then the total. A
  // buyer checkout names its quote; an order staff would place carries its total itself, shown with its own fields.
  if (step.orderPrice) {
    const { amountMinor, currency, unitPricesMinor } = step.orderPrice;
    const byHand = new Set(all.filter((leaf) => leaf.path === "body.items.*.unitPriceMinor" && typeof leaf.value === "number").map((leaf) => leaf.entry));
    const units = (unitPricesMinor ?? []).flatMap((value, entry): Leaf[] => byHand.has(entry) ? [] : [{ path: "body.items.*.unitPriceMinor", value, parent: null, entry }]);
    if (units.length > 0) moneyRows("body.items.*.unitPriceMinor", "items.*.unitPriceMinor", { unit: "minor" } as MoneyFieldMarker, currency, units, false);
    if (!all.some((leaf) => leaf.path === "body.expectedTotalMinor")) rows.push(row("money", "expectedTotalMinor", "", { amount: majorText(amountMinor, "minor", currency), currency }));
  }

  // A money change is never silent about money: its amounts above, or that it names none.
  if ((operation.risk === "financial" || operation.impact === "money") && !rows.some((item) => item.kind === "money" || item.kind === "price" || item.code === "whole_balance")) rows.push(noteRow(operationId, "no_amount"));

  // Whether a refund is part of what was paid or all of it: the amount alone does not say.
  const paid = ORDER_REFUNDS.has(operationId) ? currencies.byStep?.get(step)?.paidMinor : undefined;
  const refund = all.find((leaf) => leaf.path === "body.amountMinor")?.value;
  if (paid !== undefined && typeof refund === "number") {
    const code = currencies.byStep?.get(step)?.currency ?? null;
    rows.push({ ...noteRow(operationId, refund >= paid ? "refund_all" : "refund_part"), amount: majorText(paid, "minor", code), currency: code });
  }

  // The records the change names: every id, the path's first, each with the kind of record it names.
  const settings: SummaryRow[] = [];
  for (const [key, value] of Object.entries(input.path ?? {})) {
    if (disposition(`path.${key}`) === "no_effect") continue;
    const role = approvalIdRole(operation, `path.${key}`, input.path);
    // A record's id is kept whole, since its name is read by it (an app service's runs to 150 characters);
    // one unique only within its type (a custom object's entry) is named by both.
    const text = role.role === "record"
      ? cleanSummaryText(role.within ? `${role.within}/${String(value)}` : String(value), 290)
      : cleanSummaryText(String(value), 64);
    if (role.role === "value") {
      settings.push(row("setting", `path.${key}`, text, { values: [text], type: "text" }));
      continue;
    }
    rows.push(row("target", `path.${key}`, text, { values: [text], type: "id", ...recordOf(role) }));
  }
  const byPath = new Map<string, Leaf[]>();
  for (const leaf of all) {
    if (shown.has(leaf) || disposition(leaf.path) === "no_effect") continue;
    byPath.set(leaf.path, [...(byPath.get(leaf.path) ?? []), leaf]);
  }
  const paths = [...byPath.keys()].sort((a, b) =>
    (order.get(a) ?? order.get(`${a}.*`) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? order.get(`${b}.*`) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
  const words: SummaryRow[] = [];
  const ownMedia = new Set(all.filter((leaf) => /(?:^|\.)media\.\*\.id$/.test(leaf.path)).map((leaf) => leaf.value));
  for (const path of paths) {
    const found = byPath.get(path)!;
    const key = keyOf(path);
    const label = fieldLabel(path);
    const values = found.flatMap((leaf) => Array.isArray(leaf.value) ? leaf.value : [leaf.value]);
    if (disposition(path) === "masked") {
      settings.push(row("setting", label, "(secret)", { values: values.map((value) => secretTail(String(value ?? ""))), type: "masked" }));
      continue;
    }
    const entries = entriesOf(found);
    const role = isApprovalIdField(label) && !values.every((value) => isListed(path, value)) ? approvalIdRole(operation, label) : null;
    // An empty list of ids (`segmentIds: []`) names no record: it is a setting worded "none", never an empty target.
    // An image the request itself attaches (`media[].id`, a new id) is a part of the change, not a stored record.
    const ownImages = role?.role === "record" && role.kind === "media" && values.length > 0 && values.every((value) => ownMedia.has(value));
    if (ownImages) {
      const ids = values.map((value) => cleanSummaryText(String(value), 64));
      rows.push(row("target", label, ids.join(", "), { values: ids, type: "id", record: "part", ...entries }));
      continue;
    }
    if (role && role.role !== "value" && values.length > 0 && values.every((value) => typeof value === "string" || typeof value === "number")) {
      const ids = values.map((value) => cleanSummaryText(String(value), 64));
      rows.push(row("target", label, ids.length > LIST_SHOWN ? `${countedNoun(key, ids.length)}: ${ids.join(", ")}` : ids.join(", "), { values: ids, type: "id", ...recordOf(role), ...entries }));
      continue;
    }
    const field = fieldOf(path);
    if (!field?.enumValues && values.some(isWords)) {
      for (const text of values.filter(isWords)) words.push(row("words", label, text, { values: [text], type: "text" }));
      const rest = values.filter((value) => !isWords(value));
      if (rest.length > 0) settings.push(row("setting", label, rest.map(scalarText).join(", "), { values: rest.map(rowValue), type: valueType(rest, field) }));
      continue;
    }
    // The stored value it replaces, read by the money-field comparison: shown "from → to".
    const stored = step.storedMoney?.[`/${path.replace(/\./g, "/")}`];
    const before = values.length === 1 && (typeof stored === "string" || stored === null) ? { before: stored ?? "" } : {};
    settings.push(row("setting", label, values.map(scalarText).join(", "), { values: values.map(rowValue), type: valueType(values, field), ...before, ...entries }));
  }
  if (containsStepReference(input)) rows.push(noteRow(operationId, "step_reference"));
  // Settings in the schema's order, then the agent's own words, last.
  return [...rows, ...settings, ...words];
}

/**
 * The approval summary of the gated steps as rows: per step its operation,
 * money, the records it names, its settings and the agent's words, every
 * value of every field. What the stored approval cannot hold is counted in a
 * note (approvals.ts), and then the change cannot be approved. Several
 * changes in one approval number their rows (`step`), so the page shows each
 * change's facts under it and never mixes two changes' lists.
 */
export function confirmSummaryRows(steps: readonly ConfirmStep[], currencies: SummaryCurrencies = {}): SummaryRow[] {
  const gated = steps.filter(isStepGated);
  return gated.flatMap((step, index) => {
    // One that asks only for an address outside the shop shows that address: the rest of it needs no approval.
    const rows = approvalClassOf(step.operation, step.changedMoneyFields) === null && step.outside?.recipients.length === 0
      ? [changeRow(step), ...outsideRows(step)]
      : stepRows(step, currencies);
    return gated.length > 1 ? rows.map((row) => ({ ...row, step: index })) : rows;
  });
}

/** The summary text of the gated steps (rows rendered as lines). */
export function confirmSummary(steps: readonly ConfirmStep[], currencies: SummaryCurrencies = {}): string {
  return summaryText(confirmSummaryRows(steps, currencies));
}
