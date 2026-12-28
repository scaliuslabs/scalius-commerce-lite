// What an app's admin form holds and sends (inputs in ui.ts): each input's
// draft, the checks the dashboard makes before it sends, which inputs a
// `visibleWhen` shows, and the `values` it sends. One implementation for the
// dashboard (PluginUiRenderer) and the SDK's test harness, so an app's tests
// send exactly what the dashboard would. The checks only spare a round trip:
// the app validates again and may answer `errors` by input name.
//
// Zod-free (types only from ui.ts): the dashboard and the harness import it
// beside the schema without growing either.

import { isEmailAddress } from "../text-scan";
import { merchantHostOf } from "./merchant-hosts";
import type { PluginUiCondition, PluginUiInput, PluginUiJson, PluginUiNode } from "./ui";

/**
 * A field's draft: text, colours and dates as typed, numbers and money (in
 * minor units) as numbers (NaN while not one), a choice, a tick, a file's
 * upload id, the chosen values or ids of a multi-select or a picker of many.
 */
export type PluginUiInputDraft = string | number | boolean | null | readonly string[];

/** Why a draft cannot be sent; the dashboard words each code. */
export type PluginUiInputProblemCode =
  | "required" | "tooShort" | "tooLong" | "belowMin" | "aboveMax" | "notNumber" | "notInteger" | "notEmail" | "notUrl"
  | "notDate" | "dateBefore" | "dateAfter" | "notOption" | "notColor" | "tooFew" | "tooMany" | "notPublicAddress";

export interface PluginUiInputProblem {
  code: PluginUiInputProblemCode;
  vars?: Record<string, string | number>;
  /** What the vars are: ISO dates, or minor units of the field's currency (the dashboard formats them). */
  kind?: "date" | "money";
}

/** One input of a form with the conditions that show it: its sections' and its own, outermost first. */
export interface PluginUiFormInput {
  input: PluginUiInput;
  when: PluginUiCondition[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** A form's inputs in document order, wherever they sit in its layout, with the conditions that show each. */
export function pluginUiFormInputs(children: readonly PluginUiNode[]): PluginUiFormInput[] {
  const found: PluginUiFormInput[] = [];
  const visit = (node: PluginUiNode, when: PluginUiCondition[]) => {
    switch (node.type) {
      case "text-field":
      case "textarea":
      case "number-field":
      case "select":
      case "checkbox":
      case "date-field":
      case "file-field":
      case "multi-select":
      case "money-field":
      case "color-field":
      case "resource-picker":
      case "host-field":
        found.push({ input: node, when: node.visibleWhen ? [...when, node.visibleWhen] : when });
        return;
      case "section":
        node.children.forEach((child) => visit(child, node.visibleWhen ? [...when, node.visibleWhen] : when));
        return;
      case "card":
      case "stack":
      case "columns":
        node.children.forEach((child) => visit(child, when));
        return;
      default:
        return;
    }
  };
  children.forEach((child) => visit(child, []));
  return found;
}

/** The draft an input starts from (the app's `value`). */
export function initialInputDraft(input: PluginUiInput): PluginUiInputDraft {
  switch (input.type) {
    case "text-field":
    case "textarea":
      return input.value ?? "";
    case "number-field":
    case "money-field":
      return input.value ?? null;
    case "select":
    case "date-field":
    case "color-field":
    case "host-field":
      return input.value ?? null;
    case "checkbox":
      return input.value ?? false;
    case "file-field":
      return null;
    case "multi-select":
      return input.value ?? [];
    case "resource-picker":
      return input.multiple ? (Array.isArray(input.value) ? input.value : []) : (typeof input.value === "string" ? input.value : null);
  }
}

function isRealDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isWebAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const list = (draft: PluginUiInputDraft): readonly string[] => (Array.isArray(draft) ? draft : []);
const empty = (draft: PluginUiInputDraft) => draft === null || draft === "";

/** The first problem with an input's draft, or null. */
export function checkInputDraft(input: PluginUiInput, draft: PluginUiInputDraft): PluginUiInputProblem | null {
  switch (input.type) {
    case "text-field":
    case "textarea": {
      const text = typeof draft === "string" ? draft : "";
      if (text.trim() === "") return input.required ? { code: "required" } : null;
      if (input.type === "text-field" && input.minLength !== undefined && text.length < input.minLength) return { code: "tooShort", vars: { min: input.minLength } };
      if (input.maxLength !== undefined && text.length > input.maxLength) return { code: "tooLong", vars: { max: input.maxLength } };
      if (input.type === "text-field" && input.format === "email" && !isEmailAddress(text.trim())) return { code: "notEmail" };
      if (input.type === "text-field" && input.format === "url" && !isWebAddress(text.trim())) return { code: "notUrl" };
      return null;
    }
    case "number-field": {
      if (empty(draft)) return input.required ? { code: "required" } : null;
      if (typeof draft !== "number" || Number.isNaN(draft)) return { code: "notNumber" };
      if (input.integer && !Number.isInteger(draft)) return { code: "notInteger" };
      if (input.min !== undefined && draft < input.min) return { code: "belowMin", vars: { min: input.min } };
      if (input.max !== undefined && draft > input.max) return { code: "aboveMax", vars: { max: input.max } };
      return null;
    }
    case "money-field": {
      if (empty(draft)) return input.required ? { code: "required" } : null;
      if (typeof draft !== "number" || !Number.isSafeInteger(draft)) return { code: "notNumber" };
      const min = input.min ?? 0;
      if (draft < min) return { code: "belowMin", vars: { min }, kind: "money" };
      if (input.max !== undefined && draft > input.max) return { code: "aboveMax", vars: { max: input.max }, kind: "money" };
      return null;
    }
    case "select": {
      if (empty(draft)) return input.required ? { code: "required" } : null;
      return input.options.some((option) => option.value === draft) ? null : { code: "notOption" };
    }
    case "multi-select": {
      const chosen = list(draft);
      if (chosen.some((value) => !input.options.some((option) => option.value === value))) return { code: "notOption" };
      // A list is filled in by choosing: a required one asks for at least one (or its `min`).
      const min = Math.max(input.required ? 1 : 0, chosen.length > 0 ? input.min ?? 0 : 0, input.required ? input.min ?? 0 : 0);
      if (chosen.length < min) return { code: "tooFew", vars: { min } };
      if (input.max !== undefined && chosen.length > input.max) return { code: "tooMany", vars: { max: input.max } };
      return null;
    }
    case "resource-picker": {
      if (input.multiple) {
        const chosen = list(draft);
        if (chosen.length === 0) return input.required ? { code: "tooFew", vars: { min: 1 } } : null;
        const max = input.max ?? 50;
        return chosen.length > max ? { code: "tooMany", vars: { max } } : null;
      }
      return empty(draft) && input.required ? { code: "required" } : null;
    }
    case "checkbox":
      return input.required && draft !== true ? { code: "required" } : null;
    case "date-field": {
      if (empty(draft)) return input.required ? { code: "required" } : null;
      if (typeof draft !== "string" || !isRealDate(draft)) return { code: "notDate" };
      if (input.min !== undefined && draft < input.min) return { code: "dateBefore", vars: { min: input.min }, kind: "date" };
      if (input.max !== undefined && draft > input.max) return { code: "dateAfter", vars: { max: input.max }, kind: "date" };
      return null;
    }
    case "color-field": {
      if (empty(draft)) return input.required ? { code: "required" } : null;
      return typeof draft === "string" && HEX_COLOR.test(draft.trim()) ? null : { code: "notColor" };
    }
    case "host-field": {
      if (typeof draft !== "string" || draft.trim() === "") return input.required ? { code: "required" } : null;
      return merchantHostOf(draft) === null ? { code: "notPublicAddress" } : null;
    }
    case "file-field":
      return input.required && (typeof draft !== "string" || draft === "") ? { code: "required" } : null;
  }
}

/**
 * What an input sends under `values`: text as typed, empty choices, dates,
 * colours and files as null, money as `{ amountMinor, currency }`
 * (`storeCurrency` when the field names none), lists in their own order (a
 * multi-select in its options' order).
 */
export function inputDraftToJson(input: PluginUiInput, draft: PluginUiInputDraft, storeCurrency: string): PluginUiJson {
  switch (input.type) {
    case "text-field":
    case "textarea":
      return typeof draft === "string" ? draft : "";
    case "number-field":
      return typeof draft === "number" && Number.isFinite(draft) ? draft : null;
    case "money-field":
      return typeof draft === "number" && Number.isSafeInteger(draft) ? { amountMinor: draft, currency: input.currency ?? storeCurrency } : null;
    case "select":
    case "date-field":
    case "file-field":
      return typeof draft === "string" && draft !== "" ? draft : null;
    case "host-field":
      return typeof draft === "string" && draft.trim() !== "" ? draft.trim() : null;
    case "color-field":
      return typeof draft === "string" && HEX_COLOR.test(draft.trim()) ? draft.trim().toLowerCase() : null;
    case "checkbox":
      return draft === true;
    case "multi-select": {
      const chosen = new Set(list(draft));
      return input.options.filter((option) => chosen.has(option.value)).map((option) => option.value);
    }
    case "resource-picker":
      return input.multiple ? [...list(draft)] : typeof draft === "string" && draft !== "" ? draft : null;
  }
}

/** The scalar a condition reads from a sent value: a money value's amount, anything else as it is. */
function conditionScalar(value: PluginUiJson | undefined): PluginUiJson {
  if (value === undefined) return null;
  if (value !== null && typeof value === "object" && !Array.isArray(value) && typeof value.amountMinor === "number") return value.amountMinor;
  return value;
}

function truthy(value: PluginUiJson): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && value !== "" && value !== false && value !== 0;
}

/**
 * Whether a `visibleWhen` holds for the values the form would send so far
 * (`values` by input name; a hidden or unknown input reads as null). A list
 * value equals a value it holds and is `in` a list it shares a value with.
 */
export function pluginUiConditionHolds(condition: PluginUiCondition, values: Readonly<Record<string, PluginUiJson>>): boolean {
  const value = conditionScalar(values[condition.field]);
  const holds = (expected: PluginUiJson) => (Array.isArray(value) ? value.includes(expected) : value === expected);
  if ("equals" in condition) return holds(condition.equals);
  if ("notEquals" in condition) return !holds(condition.notEquals);
  if ("in" in condition) return condition.in.some(holds);
  return truthy(value) === condition.truthy;
}

export interface PluginUiFormSubmission {
  /** What the form sends under `values`: every shown input, by name. */
  values: Record<string, PluginUiJson>;
  /** The first problem of each shown input that has one (the form sends nothing while any is here). */
  problems: Record<string, PluginUiInputProblem>;
  /** The inputs a `visibleWhen` hides: not drawn, not checked, not sent. */
  hidden: string[];
}

/**
 * A form's submission from its inputs' drafts, as the dashboard makes it: in
 * document order, an input is shown when every condition over it holds for
 * the values of the shown inputs before it; a shown input is checked and
 * sent, a hidden one neither.
 */
export function pluginUiFormSubmission(
  inputs: readonly PluginUiFormInput[],
  drafts: Readonly<Record<string, PluginUiInputDraft>>,
  storeCurrency: string,
): PluginUiFormSubmission {
  const values: Record<string, PluginUiJson> = {};
  const problems: Record<string, PluginUiInputProblem> = {};
  const hidden: string[] = [];
  for (const { input, when } of inputs) {
    if (!when.every((condition) => pluginUiConditionHolds(condition, values))) {
      hidden.push(input.name);
      continue;
    }
    // A cleared field's draft is null: only a field without a draft starts from the app's value.
    const saved = drafts[input.name];
    const draft = saved === undefined ? initialInputDraft(input) : saved;
    const problem = checkInputDraft(input, draft);
    if (problem) problems[input.name] = problem;
    values[input.name] = inputDraftToJson(input, draft, storeCurrency);
  }
  return { values, problems, hidden };
}

/** The hosts a submission would have the app send to: those of its shown host fields, each once. */
export function pluginUiSubmissionHosts(inputs: readonly PluginUiFormInput[], submission: Pick<PluginUiFormSubmission, "values" | "hidden">): string[] {
  return [...new Set(inputs.flatMap(({ input }) => {
    const value = submission.values[input.name];
    const host = input.type === "host-field" && !submission.hidden.includes(input.name) && typeof value === "string" ? merchantHostOf(value) : null;
    return host ? [host] : [];
  }))];
}
