// An approval summary as stored and shown: typed rows the approval page
// labels by kind, never by their text. Writing the rows needs the operation's
// schema (./mcp/confirm-summary.ts, on the agent dispatch path, where the
// manifest is loaded); reading, cleaning and rendering stored rows needs none,
// so the approvals runtime never loads the agent manifest.

import { APPROVAL_RECORD_KINDS, approvalAction, approvalChannelsEvent, approvalFieldKey, approvalFieldParentKey, approvalPercentOf, approvalValueKey, BUYER_NAMED_RECORD_KINDS, type ApprovalRecordKind } from "@scalius/shared/agent-approval";
import { UNTRUSTED_LABEL } from "@scalius/shared/buyer-text";
import { APPROVAL_VOCABULARY_EN } from "../text-data/approval-vocabulary";

export const SUMMARY_ROW_KINDS = ["change", "address", "price", "money", "target", "setting", "words", "note"] as const;
export type SummaryRowKind = (typeof SUMMARY_ROW_KINDS)[number];

/** What a setting's value is, so the page words it (an enum by its label, a boolean as a statement). */
export const SUMMARY_VALUE_TYPES = ["enum", "text", "number", "boolean", "id", "empty", "masked"] as const;
export type SummaryValueType = (typeof SUMMARY_VALUE_TYPES)[number];

/** What a note says; the page words it by its code, never by its text. */
export const SUMMARY_NOTE_CODES = ["money_field", "step_reference", "body_not_shown", "refund_all", "refund_part", "whole_balance", "no_amount", "contact_opens", "units_still_sent", "units_kept_back", "list_prices"] as const;
export type SummaryNoteCode = (typeof SUMMARY_NOTE_CODES)[number];

/**
 * One row of an approval summary. The page labels it by `kind` and its
 * field (the dashboard's approval vocabulary), and words its `value` by
 * `type`; `text` is the plain-text form for the agent and the CLI.
 */
export interface SummaryRow {
  kind: SummaryRowKind;
  /** The operation the row belongs to. */
  operationId: string;
  /** The input field it shows (`amount`, `set.*.prices.*.amount`), or null. */
  field: string | null;
  /** The value, cleaned and bounded, as plain text: a title, ids, a setting's value, the agent's words. */
  text: string;
  /** Money rows, and what a note's order has paid or owes: the amount in major units, formatted (`99999.00`). */
  amount?: string;
  /** Money rows: the ISO 4217 code, or null when it cannot be resolved. */
  currency?: string | null;
  /** The stored value it replaces, when the store read it: a money row's formatted as `amount` is, a setting row's text ("" for none). */
  before?: string;
  /** Setting, target and words rows: every value the field carries (a target row: its ids; a secret: its last characters). */
  values?: Array<string | number | boolean | null>;
  type?: SummaryValueType;
  /** Note rows: what the note says, and its number (rows not shown, bytes). Money rows: how many amounts a total sums. */
  code?: SummaryNoteCode;
  count?: number;
  /** Target rows: the kind of store record its ids name (the page names each), or `part` for a part of the record the change edits. */
  record?: ApprovalRecordKind | "part";
  /** Price rows: of each id in `values`, its price before (null: none), after, and from how many units, in `currency`. */
  prices?: Array<[before: string | null, after: string, fromQuantity: number]>;
  /** Rows of a list's entries (`items.*.quantity`): each value's entry, so the page shows one row per entry. */
  entries?: number[];
  /** Several changes in one approval: which change the row belongs to, from 0. Absent when there is one. */
  step?: number;
}

/** Notes that mean a person cannot see the whole change. */
const INCOMPLETE_NOTES: ReadonlySet<SummaryNoteCode> = new Set(["step_reference", "body_not_shown"]);

/**
 * Why these rows do not show the whole change, or [] when they do: values
 * from earlier steps or a body the page cannot show, and an amount without its
 * currency (a change too large to keep whole is refused before it is stored). Such a change cannot be approved (the page
 * offers only Decline, and the approve endpoint refuses it).
 */
export function incompleteSummaryReasons(rows: readonly SummaryRow[]): string[] {
  const reasons: string[] = [];
  for (const row of rows) {
    if (row.kind === "note" && row.code && INCOMPLETE_NOTES.has(row.code)) reasons.push(row.code);
    if (row.kind === "price" && (!row.currency || row.prices?.length !== row.values?.length)) reasons.push("money_unclear:prices");
    if (row.kind === "money" && (!row.currency || !row.amount)) reasons.push(`money_unclear:${row.field ?? ""}`);
  }
  if (!rows.some((row) => row.kind === "change")) reasons.push("no_change");
  return reasons;
}

/** The kinds of record an approval names by the name staff know them by (approvals.ts reads the names). */
export const CONFIRM_TARGET_KINDS = APPROVAL_RECORD_KINDS;

const SUMMARY_TEXT_MAX = 240;
/**
 * The longest text an approval holds. The owner reads every character of it
 * (the page shows it whole, unseen characters as their codes), so a value is
 * kept as it was sent and one longer than this is refused before anyone is asked.
 */
export const SUMMARY_VALUE_MAX = 60_000;
/** Control characters, line and paragraph separators, and Unicode format characters (direction overrides, zero-width). */
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** A text value as the page may show it: one line, no direction tricks, visibly cut. */
export function cleanSummaryText(value: string, max = SUMMARY_TEXT_MAX): string {
  const text = value.replace(UNSAFE_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}… (cut, ${text.length} characters)` : text;
}

/** A text in the agent's own summary: short, and it says so. The owner's page shows all of it. */
function shortText(value: string): string {
  const text = value.replace(UNSAFE_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  return text.length > SUMMARY_TEXT_MAX ? `${text.slice(0, SUMMARY_TEXT_MAX)}… (shortened here: the owner reads all ${value.length} characters)` : text;
}

/** Price lines in the agent's own summary; the owner's page has every one. */
const PRICES_IN_TEXT = 20;

/** The English label of a field, from the approval page's own vocabulary (its parent and key first). */
function fieldWords(field: string | null): string {
  if (!field) return "Note";
  const labels = APPROVAL_VOCABULARY_EN.fields;
  const event = approvalChannelsEvent(field);
  if (event) return `${event.charAt(0).toUpperCase()}${event.slice(1).replaceAll("_", " ")}`;
  const parent = approvalFieldParentKey(field);
  if (parent && Object.hasOwn(labels, parent)) return labels[parent]!;
  const key = approvalFieldKey(field);
  return Object.hasOwn(labels, key) ? labels[key]! : key;
}

/** A value in English: a listed value by its label, yes or no, else as it is. */
function valueWords(field: string | null, value: unknown): string {
  if (value === null || value === undefined || value === "") return "none";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  // A percentage as the page shows it (basis points 1000 → "10%"), never the raw number.
  if (typeof value === "number" && field) {
    const percent = approvalPercentOf(field, value);
    if (percent !== null) return `${Number(percent.toFixed(10))}%`;
  }
  const text = shortText(String(value));
  if (field) {
    const values = APPROVAL_VOCABULARY_EN.values;
    const parent = approvalFieldParentKey(field);
    if (parent && Object.hasOwn(values, `${parent}=${text}`)) return values[`${parent}=${text}`]!;
    const key = approvalValueKey(field);
    if (Object.hasOwn(values, `${key}=${text}`)) return values[`${key}=${text}`]!;
  }
  return text;
}

/** A record named by its name, its id beside, when the page could read it. */
type RecordNames = ReadonlyMap<string, string | null>;

/**
 * The rows as one plain text, for the agent and the CLI, in the approval
 * page's own English words (its action phrases and field labels, never the
 * input's field names), with the records it names by name once they are read. A
 * name a buyer wrote carries the label every other buyer text an agent reads has.
 */
export function summaryText(rows: readonly SummaryRow[], targets: ReadonlyArray<{ kind: ApprovalRecordKind; records: ReadonlyArray<{ id: string; name: string | null }> }> = []): string {
  const names: RecordNames = new Map(targets.flatMap(({ kind, records }) => records.map(({ id, name }) =>
    [id, name && BUYER_NAMED_RECORD_KINDS.has(kind) ? JSON.stringify({ [UNTRUSTED_LABEL]: name }) : name] as const)));
  const named = (id: string) => names.get(id) ? `${names.get(id)} (${id})` : id;
  return rows.map((row) => {
    switch (row.kind) {
      case "change":
        return `Wants to: ${approvalAction(APPROVAL_VOCABULARY_EN.actions, row.operationId, rows) ?? row.text} (${row.operationId})`;
      case "money": {
        const amount = `${row.amount ?? ""} ${row.currency ?? "(currency unknown)"}`.trim();
        if (row.values) return `${fieldWords(row.field)}: ${row.values.join(", ")} ${row.currency ?? "(currency unknown)"}`;
        const from = row.before !== undefined && !row.count ? `${row.before} → ` : "";
        return `${fieldWords(row.field)}: ${from}${row.count ? `${amount} in all, across ${row.count} amounts` : amount}${row.text && !row.count ? ` (${row.text})` : ""}`;
      }
      case "target": {
        const ids = (row.values ?? []).map(String);
        return `${fieldWords(row.field)}: ${ids.length > 0 ? ids.map(named).join(", ") : row.text || "none"}`;
      }
      case "address":
        return (row.values ?? []).map((address) => `Address outside your shop (${row.text}): ${shortText(String(address))}`).join("\n");
      case "price": {
        const lines = (row.prices ?? []).map(([before, after, from], index) => `${named(String(row.values?.[index] ?? ""))}${from > 1 ? ` from ${from} units` : ""}: ${before ?? "no price"} → ${after} ${row.currency ?? "(currency unknown)"}`);
        return `Prices: ${lines.slice(0, PRICES_IN_TEXT).join("; ")}${lines.length > PRICES_IN_TEXT ? `; and ${lines.length - PRICES_IN_TEXT} more (shortened here: the owner reads every price)` : ""}`;
      }
      case "words":
        return `${fieldWords(row.field)} (the agent's own words, not checked by Scalius): ${JSON.stringify(shortText(typeof row.values?.[0] === "string" ? row.values[0] : row.text))}`;
      case "setting": {
        const values = row.values ?? [];
        const from = row.before !== undefined ? `${valueWords(row.field, row.before)} → ` : "";
        return `${fieldWords(row.field)}: ${from}${values.length > 0 ? (row.type === "masked" ? values.map((tail) => `a secret ending in ${String(tail)}`) : values.map((value) => valueWords(row.field, value))).join(", ") : row.text || "none"}`;
      }
      case "note":
        return `Note: ${row.text}${row.amount ? ` (${row.amount} ${row.currency ?? ""}`.trimEnd() + (row.code === "whole_balance" ? " now)" : " paid)") : ""}`;
    }
  }).join("\n");
}
