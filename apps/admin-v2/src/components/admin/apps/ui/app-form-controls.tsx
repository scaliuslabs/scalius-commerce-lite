// The controls of an app form's newer inputs (ui.ts): several choices, an
// amount of money, a colour and records picked through the dashboard's own
// search. Each is the dashboard's own control (DESIGN.md "Fields"): its
// value is the form's draft (`PluginUiInputDraft`, ui-form.ts), money in
// minor units, a list of chosen values or ids.
import { useMemo, useState, type CSSProperties } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { PluginUiInput, PluginUiPickerResource } from "@scalius/shared/plugins/ui";
import type { PluginUiInputDraft } from "@scalius/shared/plugins/ui-form";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { SEARCH_MIN_OPTIONS, SearchableSelect, type SearchableSelectOption } from "~/components/ui/searchable-select";
import { usePermissions } from "~/contexts/PermissionContext";
import { useCurrency } from "~/hooks/use-currency";
import { useMessages } from "~/i18n";
import { appUiMessages } from "~/i18n/app-ui";
import { categoryOptions, PICKER_LOADERS, PICKER_PERMISSION, pickerNames } from "./app-resource-search";

/** What `Field` gives a control: its id, its note and its state. */
export interface ControlField {
  id: string;
  disabled: boolean;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
  "aria-required"?: true;
}

interface ControlProps<T extends PluginUiInput["type"]> {
  node: Extract<PluginUiInput, { type: T }>;
  value: PluginUiInputDraft;
  set: (value: PluginUiInputDraft) => void;
  field: ControlField;
}

const list = (value: PluginUiInputDraft): readonly string[] => (Array.isArray(value) ? value : []);

/** Chosen values as chips, each with its own remove button, above the picker that adds one. */
function Chips({ items, label, disabled, onRemove }: { items: Array<{ value: string; label: string }>; label: string; disabled: boolean; onRemove: (value: string) => void }) {
  const t = useMessages(appUiMessages);
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label={label}>
      {items.map((item) => (
        <li key={item.value} className="flex min-w-0 items-center gap-1 rounded-lg bg-secondary py-0.5 ps-2 text-body">
          <span className="min-w-0 break-words">{item.label}</span>
          <Button type="button" variant="ghost" size="icon-sm" disabled={disabled} aria-label={t("removeChoice", { name: item.label })} onClick={() => onRemove(item.value)}>
            <X aria-hidden="true" />
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Several of a fixed list: a tick per option while the list is short (read,
 * not searched), chips and a searched list once it is long enough to need a
 * search (`SEARCH_MIN_OPTIONS`).
 */
export function MultiSelectControl({ node, value, set, field }: ControlProps<"multi-select">) {
  const t = useMessages(appUiMessages);
  const chosen = list(value);
  const toggle = (option: string, on: boolean) => set(on ? [...chosen.filter((entry) => entry !== option), option] : chosen.filter((entry) => entry !== option));
  if (node.options.length < SEARCH_MIN_OPTIONS) {
    return (
      <div className="space-y-2">
        {node.options.map((option, index) => {
          const id = index === 0 ? field.id : `${field.id}-${index}`;
          return (
            <ChoiceField
              key={option.value}
              id={id}
              label={option.label}
              control={(
                <Checkbox
                  id={id}
                  disabled={field.disabled}
                  aria-invalid={field["aria-invalid"]}
                  checked={chosen.includes(option.value)}
                  onCheckedChange={(checked) => toggle(option.value, checked === true)}
                />
              )}
            />
          );
        })}
      </div>
    );
  }
  const full = node.max !== undefined && chosen.length >= node.max;
  const labels = new Map(node.options.map((option) => [option.value, option.label]));
  return (
    <div className="space-y-2">
      <Chips
        items={node.options.filter((option) => chosen.includes(option.value))}
        label={node.label}
        disabled={field.disabled}
        onRemove={(option) => toggle(option, false)}
      />
      <SearchableSelect
        id={field.id}
        value=""
        disabled={field.disabled || full}
        aria-invalid={field["aria-invalid"]}
        aria-describedby={field["aria-describedby"]}
        ariaLabel={`${node.label}: ${t("addChoice")}`}
        placeholder={t("addChoice")}
        triggerClassName="w-full"
        options={node.options.map((option) => ({ value: option.value, label: labels.get(option.value) ?? option.value, disabled: chosen.includes(option.value) }))}
        onValueChange={(next) => {
          if (next && !chosen.includes(next) && !full) toggle(next, true);
        }}
      />
    </div>
  );
}

/** Money in minor units, typed as the currency's amount (`MoneyInput`: its symbol inside, its decimals, the store's whole-unit rule). */
export function MoneyFieldControl({ node, value, set, field }: ControlProps<"money-field">) {
  const store = useCurrency();
  const currency = node.currency ?? store.code;
  const digits = getDecimalPlaces(currency);
  const amount = typeof value === "number" && Number.isSafeInteger(value) ? fromMinor(value, digits) : null;
  return (
    <MoneyInput
      {...field}
      currencyCode={currency}
      value={amount}
      onValueChange={(next) => {
        if (next === null) return set(null);
        try {
          set(Math.sign(next) * toMinor(Math.abs(next), digits));
        } catch {
          // Outside the money range: not a number the form can send.
          set(Number.NaN);
        }
      }}
    />
  );
}

const HEX = /^#[0-9a-f]{6}$/i;

/** A colour: a swatch that opens the system picker, beside the `#rrggbb` it holds (as app settings draw one). */
export function ColorFieldControl({ node, value, set, field }: ControlProps<"color-field">) {
  const t = useMessages(appUiMessages);
  const text = typeof value === "string" ? value : "";
  const valid = HEX.test(text.trim());
  return (
    <div className="flex items-center gap-2">
      <label
        style={{ "--swatch": valid ? text.trim() : "transparent" } as CSSProperties}
        className="relative size-11 shrink-0 cursor-pointer rounded-lg border bg-(--swatch) sm:pointer-fine:size-9"
      >
        <span className="sr-only">{t("pickColor", { name: node.label })}</span>
        <input
          type="color"
          value={valid ? text.trim().toLowerCase() : "#000000"}
          disabled={field.disabled}
          onChange={(event) => set(event.target.value.toLowerCase())}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
        />
      </label>
      <Input
        {...field}
        value={text}
        maxLength={7}
        spellCheck={false}
        autoComplete="off"
        placeholder="#000000"
        onChange={(event) => set(event.target.value.trim() === "" ? null : event.target.value.trim())}
      />
    </div>
  );
}

const PICKER_WORDS = {
  product: { choose: "pickProduct", add: "addProduct" },
  variant: { choose: "pickVariant", add: "addVariant" },
  customer: { choose: "pickCustomer", add: "addCustomer" },
  collection: { choose: "pickCollection", add: "addCollection" },
  category: { choose: "pickCategory", add: "addCategory" },
  order: { choose: "pickOrder", add: "addOrder" },
} as const satisfies Record<PluginUiPickerResource, { choose: string; add: string }>;

/**
 * Records found through the dashboard's own search for that resource (a
 * store's categories: its one list), one or many (chips over the picker
 * that adds one). Chosen ids are named by the dashboard's own reads, never by
 * the app; without the permission to see that resource the field is read-only.
 */
export function ResourcePickerControl({ node, value, set, field }: ControlProps<"resource-picker">) {
  const t = useMessages(appUiMessages);
  const queryClient = useQueryClient();
  const canView = usePermissions().hasPermission(PICKER_PERMISSION[node.resource]);
  const ids = useMemo(() => (node.multiple ? [...list(value)] : typeof value === "string" && value !== "" ? [value] : []), [node.multiple, value]);
  // Names of records found by the search, so a new choice needs no read.
  const [found] = useState(() => new Map<string, string>());
  const unnamed = ids.filter((id) => !found.has(id));
  const names = useQuery({
    queryKey: ["app-ui", "picker-names", node.resource, unnamed],
    queryFn: ({ signal }) => pickerNames(queryClient, node.resource, unnamed, signal),
    enabled: canView && unnamed.length > 0,
    staleTime: 60_000,
  });
  const categories = useQuery({
    queryKey: ["app-ui", "picker-categories"],
    queryFn: () => categoryOptions(queryClient),
    enabled: canView && node.resource === "category",
  });
  const nameOf = (id: string) => found.get(id) ?? names.data?.get(id) ?? id;
  const words = PICKER_WORDS[node.resource];
  const remember = (option: SearchableSelectOption | null) => {
    if (option) found.set(option.value, option.label);
  };
  const full = node.multiple === true && ids.length >= (node.max ?? 50);
  const source = node.resource === "category"
    ? { options: (categories.data ?? []).map((option) => ({ ...option, disabled: node.multiple === true && ids.includes(option.value) })) }
    : { load: PICKER_LOADERS[node.resource], queryKey: ["app-ui", "picker", node.resource, node.multiple ? ids.join(",") : ""] as const };
  const sourceProps = canView ? source : { options: [] };
  const common = {
    id: field.id,
    disabled: field.disabled || !canView,
    "aria-invalid": field["aria-invalid"],
    "aria-describedby": field["aria-describedby"],
    triggerClassName: "w-full",
    searchPlaceholder: t("search"),
    emptyMessage: t("noMatches"),
  };
  const select = node.multiple ? (
    <SearchableSelect
      {...common}
      {...sourceProps}
      value=""
      disabled={common.disabled || full}
      ariaLabel={`${node.label}: ${t(words.add)}`}
      placeholder={node.placeholder ?? t(words.add)}
      onValueChange={(next, option) => {
        remember(option);
        if (next && !ids.includes(next) && !full) set([...ids, next]);
      }}
    />
  ) : (
    <SearchableSelect
      {...common}
      {...sourceProps}
      value={ids[0] ?? ""}
      selectedLabel={ids[0] ? nameOf(ids[0]) : undefined}
      clearable={!node.required}
      ariaLabel={node.label}
      placeholder={node.placeholder ?? t(words.choose)}
      onValueChange={(next, option) => {
        remember(option);
        set(next === "" ? null : next);
      }}
    />
  );
  return (
    <div className="space-y-2">
      {node.multiple ? (
        <Chips
          items={ids.map((id) => ({ value: id, label: nameOf(id) }))}
          label={node.label}
          disabled={field.disabled || !canView}
          onRemove={(id) => set(ids.filter((entry) => entry !== id))}
        />
      ) : null}
      {select}
      {canView ? null : <p className="text-body text-muted-foreground">{t("pickerNoAccess")}</p>}
    </div>
  );
}
