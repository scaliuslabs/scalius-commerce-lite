import { Fragment, useMemo, useState, type ReactNode } from "react";
import { seededName, savedSeededName } from "~/lib/seeded-names";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Plus } from "lucide-react";
import { BangladeshPlacesNotice, useBangladeshPlacesMissing } from "./BangladeshPlacesNotice";
import { UndeliveredCountries } from "./UndeliveredCountries";
import { toast } from "~/lib/toast";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { NumberTextInput } from "~/components/ui/number-input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { LateTagField } from "~/components/ui/late-tag-field";
import { TagList } from "~/components/ui/tag-list";
import { WORD_SEPARATOR } from "~/components/ui/tag-values";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { Textarea } from "~/components/ui/textarea";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useCurrency } from "~/hooks/use-currency";
import { byKey, rowsOf, useRecordDraft } from "~/hooks/use-record-draft";
import { changedFields, hasChanges, type ChangedBody } from "~/lib/form-values";
import { useWholeUnitPrices } from "~/components/admin/shared/MoneyInput";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { apiData, type ApiBody } from "~/lib/api";
import {
  deleteApiV1AdminResourcesShippingZonesById,
  patchApiV1AdminResourcesShippingZonesById,
  postApiV1AdminResourcesShippingZones,
  putApiV1AdminSettingsShippingMethodsTemplate,
} from "@scalius/api-client/sdk";
import {
  addressPlaceQuery,
  allDeliveryLocationsQueryOptions,
  deliveryLocationLoader,
  deliveryLocationsQueryOptions,
  type DeliveryLocation,
} from "~/lib/api-query-options/delivery";
import { draftAmount } from "~/lib/money-input";
import { minorText, textMinor } from "~/lib/typed-money";
import { appProvidersQuery } from "~/lib/api-query-options/app-providers";
import { areaCountsQuery } from "~/lib/api-query-options/settings-screens";
import { deliveryZonesQuery, type ShippingRate as Rate, type ShippingZone as Zone } from "~/lib/api-query-options/shipping";
import { queryKeys } from "~/lib/query-keys";
import { addressCountriesQueryOptions, addressRulesQueryOptions } from "~/lib/api-query-options/address-rules";
import { countryName } from "~/lib/country-name";
import { CHECK_ROW, CountryChecklist } from "~/components/admin/shared/CountryChecklist";
import { formatNumber, getLocale, useMessages } from "~/i18n";
import { getStoreRegion, getStoreTimeZone, useStoreDefaultsVersion } from "~/lib/store-time-zone";
import { locationMessages } from "~/i18n/location";
import { settingsMessages } from "~/i18n/settings";
import { shippingMessages } from "~/i18n/settings-shipping";
import { cn } from "@scalius/shared/utils";
import { deliveryPromise, deliveryPromiseText, MAX_DELIVERY_DAYS, suggestDeliveryDays } from "@scalius/shared/delivery-promise";
import { numberLocale } from "@scalius/shared/locale-format";
import { formatUnitRange } from "@scalius/shared/locale-words";
import { PLACE_ADDRESS_COUNTRY, deliveryHierarchyField } from "@scalius/shared/places";
import { DELIVERY_ZONE_TEMPLATE_FEES } from "@scalius/shared/delivery-zone-templates";
import type { TreeRowLines } from "~/lib/tree-lines";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { TreeNode } from "../shared/TreeNode";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { InlineError } from "~/components/admin/states/InlineError";
import { SettingsCard, SettingsCardLoading, SettingsDialog, SettingsField, SettingsRow } from "./SettingsPage";
import { settingsSheet } from "./SettingsSheet";
import { useCommand } from "~/lib/use-command";

type Place = Zone["places"][number];
type RateInput = NonNullable<ApiBody<typeof postApiV1AdminResourcesShippingZones>["rates"]>[number];
type Kind = Rate["kind"];

/** Bangladesh: served whole, or by its City → Thana → Area delivery areas. */
const BD = "BD";

function useRefreshZones() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.shippingMethods() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutReadiness() }),
    ]);
}

// ── Charges (rates) editor ─────────────────────────────────────────────

interface RateDraft {
  key: string;
  id: string | null;
  kind: Kind;
  name: string;
  fee: string;
  freeOver: string;
  rateSource: string;
  rateService: string;
  fallbackFee: string;
  description: string;
  pickupAddress: string;
  pickupHours: string;
  /** Days after the order it arrives, at the earliest and at the latest. */
  daysFrom: string;
  daysTo: string;
  isActive: boolean;
}

const MAX_AMOUNT = 100_000;

function toDraft(rate: Rate, currency: string): RateDraft {
  return {
    key: rate.id,
    id: rate.id,
    kind: rate.kind,
    name: rate.name,
    fee: minorText(rate.feeMinor, currency),
    freeOver: minorText(rate.freeOverMinor, currency),
    rateSource: rate.rateSource,
    rateService: rate.rateService ?? "",
    fallbackFee: minorText(rate.fallbackFeeMinor, currency),
    description: rate.description ?? "",
    pickupAddress: rate.pickupAddress ?? "",
    pickupHours: rate.pickupHours ?? "",
    daysFrom: rate.deliveryDays?.from.toString() ?? "",
    daysTo: rate.deliveryDays?.to.toString() ?? "",
    isActive: rate.isActive,
  };
}

function emptyDraft(kind: Kind = "delivery"): RateDraft {
  return {
    key: crypto.randomUUID(),
    id: null,
    kind,
    name: "",
    // Pickup is usually free: a new pickup charge starts at 0.
    fee: kind === "pickup" ? "0" : "",
    freeOver: "",
    rateSource: "flat",
    rateService: "",
    fallbackFee: "",
    description: "",
    pickupAddress: "",
    pickupHours: "",
    daysFrom: "",
    daysTo: "",
    isActive: true,
  };
}

type RateErrorKey = "rateNameRequired" | "feeInvalid" | "feeTooHigh" | "freeOverTooHigh" | "pickupAddressRequired" | "wholeTaka" | "daysInvalid" | "daysBoth" | "daysOrder";

/** A charge as typed; an empty pickup charge means free pickup. */
function feeOf(rate: RateDraft): number | null {
  if (rate.kind === "delivery" && rate.rateSource !== "flat") return 0;
  return rate.kind === "pickup" && !rate.fee.trim() ? 0 : draftAmount(rate.fee);
}

/** Whole days as typed; null for anything else. */
const wholeDays = (text: string): number | null => /^\d{1,3}$/.test(text) && Number(text) <= MAX_DELIVERY_DAYS ? Number(text) : null;

function daysErrors({ kind, daysFrom, daysTo }: RateDraft): Partial<Record<"daysFrom" | "daysTo", RateErrorKey>> {
  if (kind === "pickup" || (!daysFrom && !daysTo)) return {};
  const [from, to] = [wholeDays(daysFrom), wholeDays(daysTo)];
  return {
    ...(!daysFrom ? { daysFrom: "daysBoth" as const } : from === null ? { daysFrom: "daysInvalid" as const } : to !== null && from > to ? { daysFrom: "daysOrder" as const } : {}),
    ...(!daysTo ? { daysTo: "daysBoth" as const } : to === null ? { daysTo: "daysInvalid" as const } : {}),
  };
}

/**
 * What's wrong with each field of a charge, or nothing. `wholeTaka`: the
 * store prices in whole units (Settings → Store details; a BDT store's
 * default), so a charge or threshold has no paisa.
 */
export function rateErrors(
  rate: RateDraft,
  wholeTaka = false,
): Partial<Record<"name" | "fee" | "freeOver" | "fallbackFee" | "pickupAddress" | "daysFrom" | "daysTo", RateErrorKey>> {
  const fee = feeOf(rate);
  const freeOver = rate.freeOver.trim() ? draftAmount(rate.freeOver) : null;
  const hasFallback = rate.kind === "delivery" && rate.rateSource !== "flat" && Boolean(rate.fallbackFee.trim());
  const fallbackFee = hasFallback ? draftAmount(rate.fallbackFee) : null;
  const fractional = (amount: number) => wholeTaka && !Number.isInteger(amount);
  return {
    ...(rate.name.trim() ? {} : { name: "rateNameRequired" as const }),
    ...(fee === null
      ? { fee: "feeInvalid" as const }
      : fee > MAX_AMOUNT ? { fee: "feeTooHigh" as const } : fractional(fee) ? { fee: "wholeTaka" as const } : {}),
    ...(rate.freeOver.trim() && freeOver === null
      ? { freeOver: "feeInvalid" as const }
      : freeOver !== null && freeOver > MAX_AMOUNT
        ? { freeOver: "freeOverTooHigh" as const }
        : freeOver !== null && fractional(freeOver) ? { freeOver: "wholeTaka" as const } : {}),
    ...(hasFallback && fallbackFee === null
      ? { fallbackFee: "feeInvalid" as const }
      : fallbackFee !== null && fallbackFee > MAX_AMOUNT
        ? { fallbackFee: "feeTooHigh" as const }
        : fallbackFee !== null && fractional(fallbackFee) ? { fallbackFee: "wholeTaka" as const } : {}),
    ...(rate.kind === "pickup" && !rate.pickupAddress.trim() ? { pickupAddress: "pickupAddressRequired" as const } : {}),
    ...daysErrors(rate),
  };
}

/** What to fix in a list of charges, each at its own control. */
function rateProblems(rates: readonly RateDraft[], wholeTaka: boolean, t: ReturnType<typeof useMessages<keyof typeof shippingMessages.en>>): Record<string, string> {
  return Object.fromEntries(rates.flatMap((rate, index) => Object.entries(rateErrors(rate, wholeTaka))
    .map(([field, error]) => [`rate-${index}-${field}`, t(error, { max: formatNumber(error === "daysInvalid" ? MAX_DELIVERY_DAYS : MAX_AMOUNT) })])));
}

/** A charge as the API takes it; its zone says whether it is a delivery or a pickup point. */
export function toRateInput(rate: RateDraft, currency: string): RateInput {
  const pickup = rate.kind === "pickup";
  const calculated = !pickup && rate.rateSource !== "flat";
  return {
    ...(rate.id ? { id: rate.id } : {}),
    name: rate.name.trim(),
    // A courier's quote needs no charge of its own; an empty pickup charge means free pickup.
    feeMinor: calculated ? 0 : textMinor(rate.fee, currency) ?? 0,
    freeOverMinor: textMinor(rate.freeOver, currency),
    rateSource: calculated ? rate.rateSource : "flat",
    rateService: calculated ? rate.rateService.trim() || null : null,
    fallbackFeeMinor: calculated ? textMinor(rate.fallbackFee, currency) : null,
    description: rate.description.trim() || null,
    ...(pickup ? { pickupAddress: rate.pickupAddress.trim(), pickupHours: rate.pickupHours.trim() || null } : { deliveryDays: rate.daysTo ? { from: Number(rate.daysFrom), to: Number(rate.daysTo) } : null }),
    isActive: rate.isActive,
  };
}

/** A zone's whole rate list, as the API takes it. */
const ratesBody = (currency: string) => ({ rates }: { rates: Record<string, RateDraft> }) =>
  ({ rates: rowsOf(rates).map((rate) => toRateInput(rate, currency)) });

/** The rate list when it changed: a rate the zone has is named, with the fields that changed; the API keeps the rest. */
function changedRates(changed: ChangedBody<{ rates: Record<string, RateDraft> }>, zone: Zone, currency: string): { rates?: RateInput[] } {
  const saved = ratesBody(currency)({ rates: byKey(zone.rates.map((rate) => toDraft(rate, zone.currency))) }).rates;
  const { rates } = changed(ratesBody(currency));
  return rates ? {
    rates: rates.map((rate) => {
      const before = saved.find(({ id }) => id !== undefined && id === rate.id);
      return before ? { id: before.id, ...changedFields(rate, before) } : rate;
    }),
  } : {};
}

/** API body paths (`rates.0.feeMinor`) and draft paths (`rates.<key>.fee`) to the controls showing them. */
const fieldId = (path: string, { rates }: { rates: Record<string, RateDraft> }): string | undefined => {
  if (path === "name") return "zone-name";
  if (path === "placeIds" || path === "places") return "zone-places";
  if (path === "countries" || path === "regions" || path.startsWith("regions.")) return "zone-regions";
  const [list, row, field, part] = path.split(".");
  if (list !== "rates" || !row || !field) return undefined;
  const control = field === "deliveryDays" ? part === "from" ? "daysFrom" : "daysTo" : field.replace(/Minor$/, "");
  return `rate-${rates[row] ? rowsOf(rates).indexOf(rates[row]) : row}-${control}`;
};

/** Which charge a draft path belongs to. */
const chargeName = (path: string, { rates }: { rates: Record<string, RateDraft> }): string | undefined => {
  const [list, row] = path.split(".");
  return list === "rates" && row ? rates[row]?.name : undefined;
};

/** When it arrives, in days after the order; a note that names days offers them for these fields. */
function DeliveryDaysFields({ id, rate, onChange }: { id: (field: string) => string; rate: RateDraft; onChange: (patch: Partial<RateDraft>) => void }) {
  const t = useMessages(shippingMessages);
  const language = getLocale();
  const said = rate.daysFrom || rate.daysTo ? null : suggestDeliveryDays(rate.description);
  const example = rate.daysTo && Object.keys(daysErrors(rate)).length === 0
    ? deliveryPromise({ from: Number(rate.daysFrom), to: Number(rate.daysTo) }, { at: new Date(), timeZone: getStoreTimeZone() })
    : null;
  return (
    <div className="space-y-2">
      <div className="grid gap-4 sm:grid-cols-2">
        <SettingsField id={id("daysFrom")} label={t("daysFrom")}>
          <NumberTextInput id={id("daysFrom")} integer suffix={t("daysUnit")} value={rate.daysFrom} aria-describedby={id("days-note")} onValueChange={(daysFrom) => onChange({ daysFrom })} />
        </SettingsField>
        <SettingsField id={id("daysTo")} label={t("daysTo")}>
          <NumberTextInput id={id("daysTo")} integer suffix={t("daysUnit")} value={rate.daysTo} aria-describedby={id("days-note")} onValueChange={(daysTo) => onChange({ daysTo })} />
        </SettingsField>
      </div>
      <p id={id("days-note")} className="text-muted-foreground">
        {example
          ? t("daysExample", { day: deliveryPromiseText(example, { language, region: getStoreRegion() }) })
          : t("daysHelp")}
      </p>
      {said ? (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange({ daysFrom: said.from.toString(), daysTo: said.to.toString() })}>
          {t("daysFromNote", { days: formatUnitRange(said.from, said.to, "day", numberLocale(language, getStoreRegion()), { unitDisplay: "long" }) })}
        </Button>
      ) : null}
    </div>
  );
}

function RatesEditor({
  rates,
  onChange,
  pickupOnly = false,
}: {
  rates: RateDraft[];
  onChange: (rates: RateDraft[]) => void;
  /** Local pickup's charges (pickup points); a zone's charges are deliveries. */
  pickupOnly?: boolean;
}) {
  const t = useMessages(shippingMessages);
  const { symbol } = useCurrency();
  const { canView: canViewCouriers } = useProviderPortAccess("courier");
  const providers = useQuery({ ...appProvidersQuery("courier"), enabled: canViewCouriers && !pickupOnly });
  const rateProviders = (providers.data ?? []).filter((provider) => provider.operations.includes("rates"));
  const wholeTaka = useWholeUnitPrices();
  const update = (index: number, patch: Partial<RateDraft>) =>
    onChange(rates.map((rate, i) => (i === index ? { ...rate, ...patch } : rate)));
  // Local pickup's charges are its pickup points: the editor says so, with a shop's examples.
  const words = pickupOnly
    ? { title: "pickupPoints", add: "addPickupPoint", remove: "removePickupPoint", name: "pickupNamePlaceholder", note: "pickupDescriptionPlaceholder" } as const
    : { title: "charges", add: "addCharge", remove: "removeCharge", name: "rateNamePlaceholder", note: "rateDescriptionPlaceholder" } as const;
  return (
    <section className="space-y-4 border-t border-border pt-4">
      <h3 className="text-heading-sm">{t(words.title)}</h3>
      {providers.isError && !pickupOnly ? <InlineError title={t("loadRateProviders")} error={providers.error} onRetry={() => void providers.refetch()} /> : null}
      {rates.map((rate, index) => {
        const id = (field: string) => `rate-${index}-${field}`;
        const calculated = rate.kind === "delivery" && rate.rateSource !== "flat";
        return (
          <fieldset key={rate.key} className="space-y-4 border-t border-border pt-4 first-of-type:border-t-0 first-of-type:pt-0">
            <div className="grid gap-4 sm:grid-cols-3">
              <div className={calculated ? "sm:col-span-3" : "sm:col-span-2"}>
                <SettingsField id={id("name")} label={t("rateName")}>
                  <Input id={id("name")} value={rate.name} placeholder={t(words.name)} onChange={(event) => update(index, { name: event.target.value })} />
                </SettingsField>
              </div>
              {!calculated ? <SettingsField
                id={id("fee")}
                label={t("fee")}
                help={rate.kind === "pickup" ? t("pickupFeeHelp") : undefined}
              >
                <NumberTextInput
                  id={id("fee")}
                  prefix={symbol}
                  inputMode={wholeTaka ? "numeric" : "decimal"}
                  value={rate.fee}
                  aria-describedby={rate.kind === "pickup" ? `${id("fee")}-note` : undefined}
                  onValueChange={(fee) => update(index, { fee })}
                />
              </SettingsField> : null}
            </div>
            {rate.kind === "delivery" ? (
              <SettingsField id={id("rateSource")} label={t("calculatedBy")} help={t("calculatedByHelp")}>
                <SearchableSelect
                  id={id("rateSource")}
                  value={rate.rateSource}
                  ariaLabel={t("calculatedBy")}
                  busy={canViewCouriers && providers.isPending}
                  options={[
                    { value: "flat", label: t("fixedCharge") },
                    ...rateProviders.map((provider) => ({ value: provider.id, label: provider.name, description: provider.readiness.usable ? provider.appName : `${provider.appName} · ${t("courierNeedsSetup")}`, disabled: !provider.readiness.usable })),
                    ...(calculated && !rateProviders.some((provider) => provider.id === rate.rateSource)
                      ? [{ value: rate.rateSource, label: t("unavailableCourier"), disabled: true }] : []),
                  ]}
                  onValueChange={(rateSource) => update(index, { rateSource })}
                />
              </SettingsField>
            ) : null}
            {calculated ? (
              <>
                <SettingsField id={id("rateService")} label={t("rateService")} help={t("rateServiceHelp")}>
                  <Input id={id("rateService")} maxLength={128} value={rate.rateService} onChange={(event) => update(index, { rateService: event.target.value })} />
                </SettingsField>
                <SettingsField id={id("fallbackFee")} label={t("fallbackFee")} help={t("fallbackFeeHelp")}>
                  <NumberTextInput
                    id={id("fallbackFee")}
                    prefix={symbol}
                    inputMode={wholeTaka ? "numeric" : "decimal"}
                    value={rate.fallbackFee}
                    onValueChange={(fallbackFee) => update(index, { fallbackFee })}
                  />
                </SettingsField>
              </>
            ) : null}
            <SettingsField
              id={id("freeOver")}
              label={t("freeOver")}
              help={t("freeOverHelp")}
            >
              <NumberTextInput
                id={id("freeOver")}
                prefix={symbol}
                inputMode={wholeTaka ? "numeric" : "decimal"}
                className="sm:max-w-48"
                value={rate.freeOver}
                aria-describedby={`${id("freeOver")}-note`}
                onValueChange={(freeOver) => update(index, { freeOver })}
              />
            </SettingsField>
            {rate.kind === "pickup" ? (
              <>
                <SettingsField id={id("pickupAddress")} label={t("pickupAddress")}>
                  <Textarea id={id("pickupAddress")} rows={2} maxLength={500} value={rate.pickupAddress} onChange={(event) => update(index, { pickupAddress: event.target.value })} />
                </SettingsField>
                <SettingsField id={id("pickupHours")} label={t("pickupHours")}>
                  <Input id={id("pickupHours")} maxLength={120} value={rate.pickupHours} placeholder={t("pickupHoursPlaceholder")} onChange={(event) => update(index, { pickupHours: event.target.value })} />
                </SettingsField>
              </>
            ) : null}
            {rate.kind === "delivery" ? (
              <DeliveryDaysFields id={id} rate={rate} onChange={(patch) => update(index, patch)} />
            ) : null}
            <SettingsField id={id("description")} label={t("rateDescription")}>
              <Input id={id("description")} maxLength={255} value={rate.description} placeholder={t(words.note)} onChange={(event) => update(index, { description: event.target.value })} />
            </SettingsField>
            <div className="flex flex-wrap items-center justify-between gap-2">
              {/* Saved with the zone's Save: a checkbox (DESIGN F9). */}
              <ChoiceField
                id={id("isActive")}
                label={t("showAtCheckout")}
                control={<Checkbox id={id("isActive")} checked={rate.isActive} onCheckedChange={(checked) => update(index, { isActive: checked === true })} />}
              />
              <Button type="button" variant="ghost" onClick={() => onChange(rates.filter((_, i) => i !== index))}>
                {t(words.remove)}
              </Button>
            </div>
          </fieldset>
        );
      })}
      <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rates, emptyDraft(pickupOnly ? "pickup" : "delivery")])}>
        <Plus aria-hidden="true" />
        {t(words.add)}
      </Button>
    </section>
  );
}

// ── Place picker (city → zone → area) ──────────────────────────────────

function PlaceRow({
  place,
  label,
  lines,
  selected,
  takenBy,
  onToggle,
  expanded,
  onExpand,
}: {
  place: DeliveryLocation;
  label: string;
  lines: TreeRowLines;
  selected: boolean;
  takenBy: string | undefined;
  onToggle: (checked: boolean) => void;
  expanded?: boolean;
  onExpand?: () => void;
}) {
  const t = useMessages(shippingMessages);
  return (
    <PlaceLine
      lines={lines}
      node={onExpand ? (
        <Button type="button" variant="ghost" size="icon-sm" aria-expanded={expanded} aria-label={t("showPlaces", { name: place.name })} onClick={onExpand}>
          <ChevronRight aria-hidden="true" className={cn("transition-transform", expanded && "rotate-90")} />
        </Button>
      ) : null}
    >
      <label className="flex min-w-0 flex-1 items-center gap-3 self-stretch ps-1">
        <Checkbox checked={selected} disabled={Boolean(takenBy)} onCheckedChange={(checked) => onToggle(checked === true)} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {takenBy ? <span className="shrink-0 text-muted-foreground">{t("inZone", { zone: takenBy })}</span> : null}
      </label>
    </PlaceLine>
  );
}

type PlaceListProps = {
  places: DeliveryLocation[];
  /** For each level above this list down to the places it is under: whether another follows, so its line runs on. Empty for the cities. */
  above?: boolean[];
  /** The cities: the list starts at its edge, with no line before it. */
  top?: boolean;
  /** Read: an opened place without places of its own says so. */
  loaded: boolean;
  isSelected: (id: string) => boolean;
  takenBy: (id: string) => string | undefined;
  toggle: (place: DeliveryLocation, checked: boolean) => void;
  /** What a place opens on, given the lines that run past it. */
  children?: (place: DeliveryLocation, above: boolean[]) => { expanded: boolean; onExpand: () => void; nested: ReactNode } | null;
};

/** A thana's areas, read when it is opened. */
function AreasOf({ zoneId, ...list }: { zoneId: string } & Omit<PlaceListProps, "places" | "loaded">) {
  const areas = useQuery(deliveryLocationsQueryOptions({ ...addressPlaceQuery("area"), parentId: zoneId, isActive: "true", limit: 500 }));
  return <PlaceList {...list} places={areas.data?.locations ?? []} loaded={areas.isSuccess} />;
}

/** A row of the places tree: its lines, then what stands on it. */
function PlaceLine({ lines, node, children }: { lines: TreeRowLines; node?: ReactNode; children: ReactNode }) {
  return (
    <li className="flex min-h-11 items-center ps-1 pe-3 text-body hover:bg-muted/50 sm:pointer-fine:min-h-8">
      <div className="flex shrink-0 items-center self-stretch [--tree-node:2.75rem] [--tree-reach:-0.375rem] sm:pointer-fine:[--tree-node:1.75rem] sm:pointer-fine:[--tree-reach:0.25rem]">
        {/* What opens is 44px by touch, a level 28px: a place that does not open keeps its box under the one it is in. */}
        <TreeNode lines={lines}>{node ?? <span className="w-4 sm:pointer-fine:hidden" />}</TreeNode>
      </div>
      {children}
    </li>
  );
}

/** One level of the places tree, drawn with the navigation's lines (`TreeNode`), each open place followed by its own. */
function PlaceList({ places, above = [], top = false, loaded, isSelected, takenBy, toggle, children }: PlaceListProps) {
  const t = useMessages(shippingMessages);
  if (loaded && !top && places.length === 0) {
    return (
      <PlaceLine lines={{ open: [...above, false], hasChildren: false, underParent: true }}>
        <span className="ps-1 text-muted-foreground">{t("noPlacesInZone")}</span>
      </PlaceLine>
    );
  }
  return (
    <>
      {places.map((place, index) => {
        const open = top ? [] : [...above, index < places.length - 1];
        const nested = children?.(place, open) ?? null;
        return (
          <Fragment key={place.id}>
            <PlaceRow
              place={place}
              label={place.name}
              lines={{ open, hasChildren: nested?.expanded === true, underParent: true }}
              selected={isSelected(place.id)}
              takenBy={takenBy(place.id)}
              onToggle={(checked) => toggle(place, checked)}
              expanded={nested?.expanded}
              onExpand={nested?.onExpand}
            />
            {nested?.expanded ? nested.nested : null}
          </Fragment>
        );
      })}
    </>
  );
}

export function PlacePicker({
  selected,
  onChange,
  taken,
}: {
  selected: Place[];
  onChange: (places: Place[]) => void;
  /** Places already in another zone → that zone's name. */
  taken: Map<string, string>;
}) {
  const t = useMessages(shippingMessages);
  const place = useMessages(locationMessages);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const cities = useQuery(allDeliveryLocationsQueryOptions({ type: "city" })).data?.locations ?? [];
  const zoneList = useQuery(allDeliveryLocationsQueryOptions({ type: "zone" }));
  const zones = zoneList.data?.locations ?? [];
  const cityName = new Map(cities.map((city) => [city.id, city.name]));
  const zoneById = new Map(zones.map((zone) => [zone.id, zone]));
  // A zone holds Bangladesh places: City (level 1), Thana (2), Area (3).
  const fieldOf = (location: DeliveryLocation) => deliveryHierarchyField(location.level) ?? "area";
  const parentName = (location: DeliveryLocation): string | null => {
    if (location.parentPath?.length) return location.parentPath.join(", ");
    if (fieldOf(location) === "zone") return cityName.get(location.parentId ?? "") ?? null;
    if (fieldOf(location) !== "area") return null;
    const zone = zoneById.get(location.parentId ?? "");
    return zone ? [zone.name, cityName.get(zone.parentId ?? "")].filter(Boolean).join(", ") : null;
  };
  const chosen = new Set(selected.map((item) => item.id));
  const add = (location: DeliveryLocation) =>
    onChange([...selected, { id: location.id, name: location.name, type: fieldOf(location), parentName: parentName(location) }]);
  const toggle = (location: DeliveryLocation, checked: boolean) =>
    checked ? add(location) : onChange(selected.filter((item) => item.id !== location.id));
  const flip = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const rowProps = {
    isSelected: (id: string) => chosen.has(id),
    takenBy: (id: string) => taken.get(id),
    toggle,
  };
  const typeName = { city: place("typeCity"), zone: place("typeZone"), area: place("typeArea") } as const;
  // Found places, remembered so a pick can be added with its parents.
  const [found] = useState(() => new Map<string, DeliveryLocation>());

  return (
    <SettingsField id="zone-places" label={t("zonePlaces")} help={t("zonePlacesHelp")}>
      <div className="space-y-2">
        <TagList
          label={t("placeCount", { count: selected.length })}
          items={selected.map((item) => ({ id: item.id, label: item.parentName ? `${item.name}, ${item.parentName}` : item.name }))}
          onRemove={(id) => onChange(selected.filter((other) => other.id !== id))}
        />
        {/* Any city, thana or area, searched on the server; picking one adds it. */}
        <SearchableSelect
          id="zone-places"
          value=""
          aria-describedby="zone-places-note"
          ariaLabel={t("searchPlaces")}
          placeholder={t("searchPlaces")}
          searchPlaceholder={t("searchPlaces")}
          emptyMessage={t("noPlaces")}
          triggerClassName="w-full"
          load={deliveryLocationLoader({
            country: PLACE_ADDRESS_COUNTRY,
            toOption: (location) => {
              found.set(location.id, location);
              const zone = taken.get(location.id);
              return {
                value: location.id,
                label: location.name,
                description: [typeName[fieldOf(location)], ...(location.parentPath ?? []), zone ? t("inZone", { zone }) : null]
                  .filter(Boolean)
                  .join(" · "),
                disabled: Boolean(zone),
              };
            },
          })}
          queryKey={[...queryKeys.settings.deliveryLocations(), "picker", "zone-places", [...taken.keys()].sort().join(",")]}
          onValueChange={(id) => {
            const location = found.get(id);
            if (location && !chosen.has(id) && !taken.has(id)) add(location);
          }}
        />
        <ul className="max-h-72 overflow-y-auto rounded-lg border border-border py-1">
          <PlaceList
            {...rowProps}
            places={cities}
            loaded
            top
            children={(city, above) => ({
              expanded: open.has(city.id),
              onExpand: () => flip(city.id),
              nested: (
                <PlaceList
                  {...rowProps}
                  places={zones.filter((zone) => zone.parentId === city.id)}
                  loaded={zoneList.isSuccess}
                  above={above}
                  children={(zone, under) => ({
                    expanded: open.has(zone.id),
                    onExpand: () => flip(zone.id),
                    nested: <AreasOf {...rowProps} zoneId={zone.id} above={under} />,
                  })}
                />
              ),
            })}
          />
        </ul>
      </div>
    </SettingsField>
  );
}

// ── Countries and regions (Shopify's zone countries) ───────────────────

/**
 * One chosen country of a zone: all of it, or part of it (some regions and
 * postal-code prefixes; Bangladesh: some delivery areas).
 */
export interface CountryDraft {
  code: string;
  whole: boolean;
  adminAreas: string[];
  postalPrefixes: string[];
}

/** A zone's countries as the editor shows them. */
export function countryDraftsOf(zone: { regions: ReadonlyArray<Pick<Zone["regions"][number], "countryCode" | "adminArea" | "postalPrefix">>; places: readonly Place[] } | null): CountryDraft[] {
  const byCode = new Map<string, CountryDraft>();
  for (const region of zone?.regions ?? []) {
    const draft = byCode.get(region.countryCode) ?? { code: region.countryCode, whole: false, adminAreas: [], postalPrefixes: [] };
    if (region.adminArea) draft.adminAreas.push(region.adminArea);
    else if (region.postalPrefix) draft.postalPrefixes.push(region.postalPrefix);
    else draft.whole = true;
    byCode.set(region.countryCode, draft);
  }
  if ((zone?.places.length ?? 0) > 0 && !byCode.has(BD)) {
    byCode.set(BD, { code: BD, whole: false, adminAreas: [], postalPrefixes: [] });
  }
  return [...byCode.values()].sort((left, right) => left.code.localeCompare(right.code));
}

/** The regions and Bangladesh delivery areas the API takes for a zone. */
export function zoneRegionsBody(countries: readonly CountryDraft[], places: readonly Place[]) {
  const regions = countries.flatMap((country): Array<{ countryCode: string; adminArea?: string | null; postalPrefix?: string | null }> => {
    if (country.whole) return [{ countryCode: country.code, adminArea: null, postalPrefix: null }];
    if (country.code === BD) return [];
    return [
      ...country.adminAreas.map((adminArea) => ({ countryCode: country.code, adminArea })),
      ...country.postalPrefixes.map((postalPrefix) => ({ countryCode: country.code, postalPrefix })),
    ];
  });
  const bangladeshPart = countries.some((country) => country.code === BD && !country.whole);
  return { regions, placeIds: bangladeshPart ? places.map((place) => place.id) : [] };
}

/** What a chosen country still needs, or null. */
export function countryIssue(country: CountryDraft, places: readonly Place[]): "partRequired" | "placesRequiredFor" | null {
  if (country.whole) return null;
  if (country.code === BD) return places.length > 0 ? null : "placesRequiredFor";
  return country.adminAreas.length > 0 || country.postalPrefixes.length > 0 ? null : "partRequired";
}

/** "Bangladesh: Dhaka, Mirpur", "United States: CA, postal codes 941", "France". */
function regionSummary(zone: Zone, t: ReturnType<typeof useMessages<keyof typeof shippingMessages.en>>): string {
  return countryDraftsOf(zone).map((country) => {
    const name = countryName(country.code);
    if (country.whole) return name;
    const parts = country.code === BD
      ? zone.places.length <= 2 ? zone.places.map((place) => place.name) : [t("placeCount", { count: zone.places.length })]
      : [...country.adminAreas, ...(country.postalPrefixes.length ? [t("postalSummary", { prefixes: country.postalPrefixes.join(", ") })] : [])];
    return `${name}: ${parts.join(", ")}`;
  }).join(" · ") || t("noPlacesInZone");
}

/** One country's admin areas to choose from (its address rules), each held by at most one zone. */
function RegionChecklist({
  country,
  selected,
  taken,
  onChange,
}: {
  country: string;
  selected: readonly string[];
  /** `${country}|${code}` → the zone that holds it. */
  taken: ReadonlyMap<string, string>;
  onChange: (adminAreas: string[]) => void;
}) {
  const t = useMessages(shippingMessages);
  const rules = useQuery(addressRulesQueryOptions(country));
  const areas = rules.data?.adminAreas ?? [];
  if (rules.isPending) return <p className="text-body text-muted-foreground">{t("loadingRegions")}</p>;
  if (areas.length === 0) return null;
  const id = `zone-regions-${country}`;
  return (
    <fieldset className="space-y-2">
      <legend className="text-body font-medium">{t("regions")}</legend>
      <div id={id} className="h-48 divide-y divide-border overflow-y-auto rounded-lg border border-border">
        {areas.map((area) => {
          const zone = taken.get(`${country}|${area.code}`);
          return (
            <label key={area.code} className={CHECK_ROW}>
              <Checkbox
                checked={selected.includes(area.code)}
                disabled={Boolean(zone)}
                onCheckedChange={(checked) =>
                  onChange(checked === true ? [...selected, area.code] : selected.filter((code) => code !== area.code))}
              />
              <span className="min-w-0 flex-1 truncate">{area.name}</span>
              {zone ? <span className="shrink-0 text-muted-foreground">{t("inZone", { zone })}</span> : null}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** How much of one chosen country the zone serves. */
function CountryScope({
  country,
  places,
  takenWhole,
  takenAreas,
  takenPlaces,
  onChange,
  onPlaces,
}: {
  country: CountryDraft;
  places: Place[];
  /** Another zone holds the whole country: this one can serve only part of it. */
  takenWhole: string | undefined;
  takenAreas: ReadonlyMap<string, string>;
  takenPlaces: Map<string, string>;
  onChange: (country: CountryDraft) => void;
  onPlaces: (places: Place[]) => void;
}) {
  const t = useMessages(shippingMessages);
  const name = countryName(country.code);
  const id = `zone-scope-${country.code}`;
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3 border-t border-border pt-4">
      <h4 id={`${id}-title`} className="text-body font-medium">{name}</h4>
      <RadioGroup
        id={id}
        value={country.whole ? "whole" : "part"}
        onValueChange={(value) => onChange({ ...country, whole: value === "whole" })}
      >
        <label className="flex min-h-11 items-center gap-2 text-body">
          <RadioGroupItem value="whole" disabled={Boolean(takenWhole) && !country.whole} />
          {t("wholeCountry", { country: name })}
          {takenWhole ? <span className="text-muted-foreground">{t("inZone", { zone: takenWhole })}</span> : null}
        </label>
        <label className="flex min-h-11 items-center gap-2 text-body">
          <RadioGroupItem value="part" />
          {country.code === BD ? t("someDeliveryAreas") : t("partOfCountry", { country: name })}
        </label>
      </RadioGroup>
      {country.whole ? null : country.code === BD ? (
        <PlacePicker
          selected={places}
          taken={takenPlaces}
          onChange={onPlaces}
        />
      ) : (
        <>
          <RegionChecklist
            country={country.code}
            selected={country.adminAreas}
            taken={takenAreas}
            onChange={(adminAreas) => onChange({ ...country, adminAreas })}
          />
          <SettingsField
            id={`${id}-postal`}
            label={t("postalPrefixes")}
            help={t("postalPrefixesHelp")}
          >
            <LateTagField
              id={`${id}-postal`}
              label={t("postalPrefixes")}
              value={country.postalPrefixes}
              rules={{
                separator: WORD_SEPARATOR,
                // As the database keeps one: letters and digits, at most 10.
                read: (entry) => {
                  const prefix = entry.toUpperCase();
                  return /^[A-Z0-9]{1,10}$/.test(prefix) ? { value: prefix } : { problem: t("postalPrefixInvalid") };
                },
              }}
              autoCapitalize="characters"
              spellCheck={false}
              onChange={(postalPrefixes) => onChange({ ...country, postalPrefixes })}
            />
          </SettingsField>
        </>
      )}
    </section>
  );
}

// ── The zone and local pickup forms ────────────────────────────────────

function ZoneForm({ zone, zones }: { zone: Zone | null; zones: Zone[] }) {
  const t = useMessages(shippingMessages);
  const common = useMessages(settingsMessages);
  const queryClient = useQueryClient();
  const refresh = useRefreshZones();
  const wholeTaka = useWholeUnitPrices();
  const { code: currency } = useCurrency();
  const countryList = useQuery(addressCountriesQueryOptions()).data;
  const { draft, setDraft, base, entry } = useRecordDraft(zone, {
    toDraft: (from) => ({
      name: from ? seededName(from) : "",
      countries: countryDraftsOf(from),
      places: from?.places ?? [],
      rates: byKey(from ? from.rates.map((rate) => toDraft(rate, from.currency)) : [emptyDraft()]),
    }),
    revisionOf: (from) => from.revision,
    latest: async () => (await queryClient.fetchQuery({ ...deliveryZonesQuery, staleTime: 0 })).zones.find((other) => other.id === zone?.id),
    send: async (next, from, changed) => {
      const body = ({ name, countries, places }: typeof next) => ({
        // The seeded name shown in this language, untouched, stays stored as it was.
        name: from ? savedSeededName(from, name) : name.trim(),
        ...zoneRegionsBody(countries, places),
      });
      const changes = from && { ...changed(body), ...changedRates(changed, from, currency) };
      if (!changes) await apiData(postApiV1AdminResourcesShippingZones({ body: { ...body(next), ...ratesBody(currency)(next) } }));
      else if (hasChanges(changes)) await apiData(patchApiV1AdminResourcesShippingZonesById({ path: { id: from.id }, body: { ...changes, expectedRevision: from.revision } }));
      await refresh();
    },
    fields: fieldId,
    describe: chargeName,
  });
  const rates = rowsOf(draft.rates);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const placesMissing = useBangladeshPlacesMissing();
  const others = zones.filter((other) => other.id !== zone?.id);
  const taken = useMemo(() => {
    const places = new Map(others.flatMap((other) => other.places.map((place) => [place.id, seededName(other)] as const)));
    const whole = new Map<string, string>();
    const areas = new Map<string, string>();
    for (const other of others) {
      for (const region of other.regions) {
        if (region.adminArea) areas.set(`${region.countryCode}|${region.adminArea}`, seededName(other));
        else if (!region.postalPrefix) whole.set(region.countryCode, seededName(other));
      }
    }
    return { places, whole, areas };
  }, [others]);
  const countryNotes = useMemo(
    () => new Map([...taken.whole].map(([code, name]) => [code, t("inZone", { zone: name })])),
    [taken.whole, t],
  );
  const remove = useCommand({
    // Deletes the revision on screen: a zone someone changed since is refused and reloaded.
    mutationFn: () => apiData(deleteApiV1AdminResourcesShippingZonesById({ path: { id: base!.id }, query: { expectedRevision: base!.revision } })),
    onSuccess: async () => {
      toast.success(t("zoneDeleted"));
      await refresh();
    },
    onError: (error) => {
      toast.error(common("saveFailed"));
      if (error instanceof AdminApiResponseError && error.status === 409) void refresh();
    },
  });
  const setCountries = (codes: string[]) =>
    setDraft((current) => ({
      ...current,
      countries: codes.map((code) => current.countries.find((country) => country.code === code)
        // A country another zone holds whole starts as part of it.
        ?? { code, whole: !taken.whole.has(code), adminAreas: [], postalPrefixes: [] }),
      places: codes.includes(BD) ? current.places : [],
    }));
  useSaveBar({
    ...entry,
    problems: problemsAt({
      "zone-name": !draft.name.trim() && t("zoneNameRequired"),
      "zone-regions": draft.countries.length === 0 && t("zoneRegionsRequired"),
      ...Object.fromEntries(draft.countries.map((country) => {
        const issue = countryIssue(country, draft.places);
        return [country.code === BD ? "zone-places" : `zone-scope-${country.code}-postal`, issue && t(issue, { country: countryName(country.code) })];
      })),
      ...rateProblems(rates, wholeTaka, t),
    }),
  });
  return (
    <>
      <SettingsField id="zone-name" label={t("zoneName")}>
        <Input id="zone-name" value={draft.name} maxLength={100} placeholder={t("zoneNamePlaceholder")} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </SettingsField>
      <SettingsField
        id="zone-regions"
        label={t("zoneRegions")}
        help={t("zoneRegionsHelp")}
      >
        <CountryChecklist
          id="zone-regions"
          countries={countryList ?? [...new Set([BD, ...draft.countries.map((country) => country.code)])]}
          selected={draft.countries.map((country) => country.code)}
          notes={countryNotes}
          describedBy="zone-regions-note"
          copy={{
            search: t("countrySearch"),
            none: t("countryNone"),
            noneSelected: t("countryNoneSelected"),
          }}
          onChange={setCountries}
        />
      </SettingsField>
      {/* Bangladesh delivers only once buyers can choose a City and Thana: say so where the zone is set. */}
      {placesMissing && draft.countries.some((country) => country.code === BD) ? <BangladeshPlacesNotice /> : null}
      {draft.countries.map((country) => (
        <CountryScope
          key={country.code}
          country={country}
          places={draft.places}
          takenWhole={taken.whole.get(country.code)}
          takenAreas={taken.areas}
          takenPlaces={taken.places}
          onChange={(next) => setDraft((current) => ({
            ...current,
            countries: current.countries.map((entry) => (entry.code === next.code ? next : entry)),
            places: next.code === BD && next.whole ? [] : current.places,
          }))}
          onPlaces={(places) => setDraft((current) => ({ ...current, places }))}
        />
      ))}
      <RatesEditor rates={rates} onChange={(next) => setDraft({ ...draft, rates: byKey(next) })} />
      {zone ? (
        <>
          <Button type="button" variant="ghost" className="self-start" onClick={() => setConfirmDelete(true)}>
            {t("deleteZone")}
          </Button>
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={common("deleteNamed", { name: seededName(zone) })}
            description={t("deleteZoneConfirm")}
            confirmLabel={common("delete")}
            cancelLabel={common("cancel")}
            isLoading={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        </>
      ) : null}
    </>
  );
}

function PickupForm({ pickup }: { pickup: Zone }) {
  const t = useMessages(shippingMessages);
  const queryClient = useQueryClient();
  const refresh = useRefreshZones();
  const wholeTaka = useWholeUnitPrices();
  const { draft, setDraft, entry } = useRecordDraft(pickup, {
    toDraft: (from) => ({ rates: byKey((from?.rates ?? []).map((rate) => toDraft(rate, pickup.currency))) }),
    revisionOf: (from) => from.revision,
    latest: async () => (await queryClient.fetchQuery({ ...deliveryZonesQuery, staleTime: 0 })).pickup,
    send: async (_draft, from, changed) => {
      const changes = changedRates(changed, from!, pickup.currency);
      if (hasChanges(changes)) await apiData(patchApiV1AdminResourcesShippingZonesById({ path: { id: pickup.id }, body: { ...changes, expectedRevision: from!.revision } }));
      await refresh();
    },
    fields: fieldId,
    describe: chargeName,
  });
  const rates = rowsOf(draft.rates);
  useSaveBar({
    ...entry,
    problems: problemsAt(rateProblems(rates, wholeTaka, t)),
  });
  // Every charge here is a pickup point.
  return <RatesEditor rates={rates} pickupOnly onChange={(next) => setDraft({ rates: byKey(next) })} />;
}

// ── The cards ──────────────────────────────────────────────────────────

const TEMPLATES = [
  { id: "dhaka_two_zone", title: "templateTwo", value: "templateTwoValue", fees: DELIVERY_ZONE_TEMPLATE_FEES.dhaka_two_zone },
  { id: "dhaka_three_zone", title: "templateThree", value: "templateThreeValue", fees: DELIVERY_ZONE_TEMPLATE_FEES.dhaka_three_zone },
] as const;

function useRateSummary() {
  const t = useMessages(shippingMessages);
  const { fmtMinor } = useCurrency();
  return (rates: Rate[]) =>
    rates.length === 0
      ? t("noCharges")
      : rates.map((rate) => [
          rate.name,
          rate.rateSource !== "flat" ? t("calculatedCharge") : rate.feeMinor === 0 ? t("free") : fmtMinor(rate.feeMinor),
          rate.freeOverMinor === null ? null : t("freeOverSummary", { amount: fmtMinor(rate.freeOverMinor) }),
          rate.deliveryDays ? formatUnitRange(rate.deliveryDays.from, rate.deliveryDays.to, "day", numberLocale(getLocale(), getStoreRegion()), { unitDisplay: "long" }) : null,
          // What buyers are promised, so a merchant sees a promise they did not write.
          rate.description ? `(${rate.description})` : null,
          rate.isActive ? null : t("off"),
        ].filter(Boolean).join(" ")).join(" · ");
}

export function DeliveryZonesCard() {
  const t = useMessages(shippingMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT);
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW);
  const { fmt } = useCurrency();
  const refresh = useRefreshZones();
  const summary = useRateSummary();
  const { data, isError, refetch } = useQuery({ ...deliveryZonesQuery, enabled: canView });
  const canViewPlaces = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW);
  const placeCounts = useQuery({ ...areaCountsQuery, enabled: canViewPlaces }).data;
  const hasPlaces = placeCounts ? placeCounts.cities > 0 : true;
  // The suggested setups are Dhaka's: a store in another country starts from its own zone.
  useStoreDefaultsVersion();
  const suggestsSetups = getStoreRegion() === "BD" || (placeCounts?.cities ?? 0) > 0;
  // A Bangladesh store, or a zone serving Bangladesh, without a thana to choose: buyers there can't order.
  const placesMissing = useBangladeshPlacesMissing();
  const [template, setTemplate] = useState<(typeof TEMPLATES)[number]["id"] | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const applyTemplate = useCommand({
    // No language: buyers read the zone names, so they are in the store's.
    mutationFn: (id: (typeof TEMPLATES)[number]["id"]) => apiData(putApiV1AdminSettingsShippingMethodsTemplate({ body: { template: id } })),
    onSuccess: async () => {
      setTemplate(null);
      toast.success(t("templateAdded"));
      await refresh();
    },
    onError: (error) => {
      setTemplate(null);
      setTemplateError(error instanceof Error ? error.message : common("saveFailed"));
    },
  });
  if (!canView) return null;
  if (isError) return <SettingsLoadFailure title={t("loadZones")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;

  return (
    <SettingsCard
      id="deliveryCharges"
      title={t("zonesTitle")}
      description={data.zones.length ? t("zonesDescription") : t(suggestsSetups ? "noZones" : "noZonesOwn")}
      children={
        <>
          {placesMissing && (getStoreRegion() === "BD" || data.zones.some((zone) => countryDraftsOf(zone).some((country) => country.code === BD)))
            ? <BangladeshPlacesNotice />
            : null}
          <UndeliveredCountries />
        </>
      }
      action={
        <SettingsDialog layout={settingsSheet} title={t("addZone")} trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addZone")}</Button>}>
          <ZoneForm zone={null} zones={data.zones} />
        </SettingsDialog>
      }
      rows={
        <>
          {data.zones.map((zone) => (
            <SettingsDialog layout={settingsSheet} key={zone.id} title={t("editZone", { name: seededName(zone) })} trigger={
              <SettingsRow disabled={!canEdit} label={seededName(zone)} value={`${regionSummary(zone, t)} · ${summary(zone.rates)}`} />
            }>
              <ZoneForm zone={zone} zones={data.zones} />
            </SettingsDialog>
          ))}
          {data.zones.length === 0 && canEdit && suggestsSetups ? (
            // Suggestions, not zones: nothing here is live until the merchant uses one.
            <section aria-labelledby="suggested-setups" className="border-t border-border first:border-t-0">
              <h3 id="suggested-setups" className="px-4 pt-3 text-heading-sm text-muted-foreground">{t("suggestedSetups")}</h3>
              {templateError ? <p role="alert" className="px-4 pt-2 text-body text-destructive">{templateError}</p> : null}
              <ul>
                {TEMPLATES.map((option) => (
                  <li key={option.id} className="flex min-h-14 items-center gap-3 px-4 py-3">
                    <span className="min-w-0 flex-1">
                      <span className="block text-body font-medium">{t(option.title)}</span>
                      <span className="block text-body text-muted-foreground">
                        {t(option.value, { inside: fmt(option.fees.inside), near: fmt(option.fees.near ?? option.fees.outside), outside: fmt(option.fees.outside) })}
                      </span>
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!hasPlaces}
                      aria-label={t("useNamed", { name: t(option.title) })}
                      onClick={() => {
                        setTemplateError(null);
                        setTemplate(option.id);
                      }}
                    >
                      {t("use")}
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <ConfirmDialog
            open={template !== null}
            onOpenChange={(open) => !open && setTemplate(null)}
            title={t("templateConfirmTitle")}
            description={t("templateConfirmBody")}
            confirmLabel={t("templateUse")}
            cancelLabel={common("cancel")}
            variant="default"
            isLoading={applyTemplate.isPending}
            onConfirm={() => template && applyTemplate.mutate(template)}
          />
        </>
      }
    />
  );
}

/** Local pickup: store-wide, offered for every address (Shopify's local pickup). */
export function LocalPickupCard() {
  const t = useMessages(shippingMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT);
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW);
  const summary = useRateSummary();
  const { data } = useQuery({ ...deliveryZonesQuery, enabled: canView });
  if (!canView || !data) return null;
  // Say what is true now: with no pickup point, nobody is offered pickup.
  const description = t(data.pickup.rates.length ? "pickupDescription" : "pickupDescriptionOff");
  return (
    <SettingsCard
      id="localPickup"
      title={t("pickupTitle")}
      description={description}
      rows={
        <SettingsDialog title={t("pickupTitle")} description={description} trigger={
          <SettingsRow
            disabled={!canEdit}
            label={t("pickupTitle")}
            value={data.pickup.rates.length ? summary(data.pickup.rates) : t("noPickup")}
          />
        }>
          <PickupForm pickup={data.pickup} />
        </SettingsDialog>
      }
    />
  );
}
