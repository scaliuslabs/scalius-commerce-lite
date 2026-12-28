// Settings → Shipping → Shipping profiles.
// Each profile shows its products and what they pay behind each delivery
// option: the zone's charge (General, which has no charges of its own),
// General's (a profile without its own), its own charges with weight and
// order-value bands, or free on every option.
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { toast } from "~/lib/toast";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { NumberTextInput } from "~/components/ui/number-input";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useCurrency } from "~/hooks/use-currency";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { hasChanges } from "~/lib/form-values";
import { useWholeUnitPrices } from "~/components/admin/shared/MoneyInput";
import { WeightInput, useWeightUnit } from "~/components/admin/product-form/variants/WeightInput";
import { formatWeight } from "~/components/admin/product-form/variants/weight-format";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { apiData, type ApiBody } from "~/lib/api";
import {
  deleteApiV1AdminResourcesShippingProfilesById,
  patchApiV1AdminResourcesShippingProfilesById,
  postApiV1AdminResourcesShippingProfiles,
} from "@scalius/api-client/sdk";
import { minorText, textMinor } from "~/lib/typed-money";
import { draftAmount } from "~/lib/money-input";
import {
  deliveryZonesQuery,
  shippingProfilesQuery,
  type DeliveryZones,
  type ShippingProfile,
  type ShippingProfileRate,
  type ShippingRate,
  type ShippingZone,
} from "~/lib/api-query-options/shipping";
import { seededName, savedSeededName } from "~/lib/seeded-names";
import { queryKeys } from "~/lib/query-keys";
import { formatNumber, useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { shippingMessages } from "~/i18n/settings-shipping";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsDialog, SettingsField, SettingsRow } from "./SettingsPage";
import { settingsSheet } from "./SettingsSheet";
import { useCommand } from "~/lib/use-command";

type Messages = ReturnType<typeof useMessages<keyof typeof shippingMessages.en>>;

const MAX_AMOUNT = 100_000;
/** A delivery option a profile can price: a zone's rate or a pickup point. */
type DeliveryOption = ShippingRate & { label: string };

function deliveryOptions({ zones, pickup }: DeliveryZones, t: Messages): DeliveryOption[] {
  const options = (zone: ShippingZone, zoneName: string) =>
    zone.rates.map((rate) => ({ ...rate, label: t("profileOptionZone", { zone: zoneName, option: rate.name }) }));
  return [...zones.flatMap((zone) => options(zone, zone.name)), ...options(pickup, t("pickupTitle"))];
}

/** An option's own charge, General's price: "৳60 · free when General's products total ৳3,000". */
function useZoneChargeWords() {
  const t = useMessages(shippingMessages);
  const { fmtMinor } = useCurrency();
  return (option: DeliveryOption) => option.rateSource !== "flat" ? t("calculatedCharge") : [
    option.feeMinor === 0 ? t("free") : fmtMinor(option.feeMinor),
    option.freeOverMinor === null ? null : t("profileZoneFreeOver", { amount: fmtMinor(option.freeOverMinor) }),
  ].filter(Boolean).join(" · ");
}

function useRefreshProfiles() {
  const queryClient = useQueryClient();
  return () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.shippingProfiles() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutReadiness() }),
  ]);
}

/** One charge in plain words: "৳120 for 2 kg to 5 kg, orders ৳1,000–৳5,000 · free over ৳1,500 of these items". */
function useRateWords() {
  const t = useMessages(shippingMessages);
  const { fmtMinor } = useCurrency();
  const unit = useWeightUnit();
  return (rate: ShippingProfileRate) => {
    const weight = (grams: number) => formatWeight(grams, unit);
    const band = (from: string | null, to: string | null) => from && to
      ? t("profileRateWeight", { from, to })
      : to ? t("profileRateUpTo", { to }) : from ? t("profileRateFrom", { from }) : null;
    const conditions = [
      band(rate.minWeightGrams === null ? null : weight(rate.minWeightGrams), rate.maxWeightGrams === null ? null : weight(rate.maxWeightGrams)),
      (() => {
        const range = band(rate.minSubtotalMinor === null ? null : fmtMinor(rate.minSubtotalMinor), rate.maxSubtotalMinor === null ? null : fmtMinor(rate.maxSubtotalMinor));
        return range ? t("profileRateOrders", { range }) : null;
      })(),
    ].filter((part): part is string => Boolean(part));
    const fee = rate.feeMinor === 0 ? t("free") : fmtMinor(rate.feeMinor);
    return [
      conditions.length ? t("profileRateFor", { fee, condition: conditions.join(", ") }) : t("profileRateAny", { fee }),
      rate.freeOverMinor === null ? null : t("profileRateFreeOver", { amount: fmtMinor(rate.freeOverMinor) }),
    ].filter(Boolean).join(" · ");
  };
}

// ── The editor ─────────────────────────────────────────────────────────

interface RateDraft {
  key: string;
  shippingRateId: string;
  fee: string;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  minSubtotal: string;
  maxSubtotal: string;
  freeOver: string;
}

interface ProfileDraft {
  name: string;
  freeShipping: boolean;
  defaultWeightGrams: number | null;
  rates: RateDraft[];
}

let draftKey = 0;
const newKey = () => `rate-${(draftKey += 1)}`;

/**
 * Charges by delivery option: an option's charges are one choice when two saves meet. Its bands
 * work together (checkout takes the lowest one that fits), so half of one save's bands beside half
 * of the other's would price a parcel nobody priced.
 */
type OptionCharges = Record<string, RateDraft[]>;
const chargesOf = (options: OptionCharges): RateDraft[] => Object.values(options).filter(Boolean).flat();
function byOption(rates: readonly RateDraft[]): OptionCharges {
  const options: OptionCharges = {};
  for (const rate of rates) (options[rate.shippingRateId] ??= []).push(rate);
  return options;
}

function toDraft(profile: ShippingProfile | null): ProfileDraft {
  const placed = new Map<string, number>();
  // By its place among its option's charges: a save writes every charge anew, so an id names nothing afterwards.
  const keyOf = ({ shippingRateId }: ShippingProfileRate) => {
    const place = placed.get(shippingRateId) ?? 0;
    placed.set(shippingRateId, place + 1);
    return `${shippingRateId}-${place}`;
  };
  const text = (minor: number | null) => minorText(minor, profile!.currency);
  return {
    name: profile ? seededName(profile) : "",
    freeShipping: profile?.freeShipping ?? false,
    defaultWeightGrams: profile?.defaultWeightGrams ?? null,
    rates: (profile?.rates ?? []).map((rate) => ({
      key: keyOf(rate),
      shippingRateId: rate.shippingRateId,
      fee: text(rate.feeMinor),
      minWeightGrams: rate.minWeightGrams,
      maxWeightGrams: rate.maxWeightGrams,
      minSubtotal: text(rate.minSubtotalMinor),
      maxSubtotal: text(rate.maxSubtotalMinor),
      freeOver: text(rate.freeOverMinor),
    })),
  };
}

type RateError = "feeInvalid" | "feeTooHigh" | "wholeTaka" | "profileBandInverted";

function amountError(raw: string, wholeTaka: boolean, required: boolean): RateError | null {
  if (!raw.trim()) return required ? "feeInvalid" : null;
  const amount = draftAmount(raw);
  if (amount === null) return "feeInvalid";
  if (amount > MAX_AMOUNT) return "feeTooHigh";
  return wholeTaka && !Number.isInteger(amount) ? "wholeTaka" : null;
}

export function profileRateErrors(rate: RateDraft, wholeTaka = false): Partial<Record<"fee" | "maxWeightGrams" | "minSubtotal" | "maxSubtotal" | "freeOver", RateError>> {
  const errors: Partial<Record<"fee" | "maxWeightGrams" | "minSubtotal" | "maxSubtotal" | "freeOver", RateError>> = {};
  const fee = amountError(rate.fee, wholeTaka, true);
  if (fee) errors.fee = fee;
  for (const field of ["minSubtotal", "maxSubtotal", "freeOver"] as const) {
    const error = amountError(rate[field], wholeTaka, false);
    if (error) errors[field] = error;
  }
  const weightsOk = [rate.minWeightGrams, rate.maxWeightGrams].every((grams) => grams === null || Number.isFinite(grams));
  if (!weightsOk) errors.maxWeightGrams = "feeInvalid";
  else if (rate.minWeightGrams !== null && rate.maxWeightGrams !== null && rate.minWeightGrams > rate.maxWeightGrams) errors.maxWeightGrams = "profileBandInverted";
  const minValue = draftAmount(rate.minSubtotal);
  const maxValue = draftAmount(rate.maxSubtotal);
  if (!errors.maxSubtotal && minValue !== null && maxValue !== null && minValue > maxValue) errors.maxSubtotal = "profileBandInverted";
  return errors;
}

const grams = (value: number | null) => (value === null ? null : Math.round(value));

/** One charge as the API takes it: whole grams, minor units. */
const rateInput = (rate: RateDraft, currency: string): ShippingProfileRate => ({
  shippingRateId: rate.shippingRateId,
  feeMinor: textMinor(rate.fee, currency) ?? 0,
  minWeightGrams: grams(rate.minWeightGrams),
  maxWeightGrams: grams(rate.maxWeightGrams),
  minSubtotalMinor: textMinor(rate.minSubtotal, currency),
  maxSubtotalMinor: textMinor(rate.maxSubtotal, currency),
  freeOverMinor: textMinor(rate.freeOver, currency),
});

/** The API body of a profile. */
export function profileBody(draft: ProfileDraft, currency: string): ApiBody<typeof postApiV1AdminResourcesShippingProfiles> {
  return {
    name: draft.name.trim(),
    defaultWeightGrams: grams(draft.defaultWeightGrams),
    ...(draft.freeShipping ? {} : { rates: draft.rates.map((rate) => rateInput(rate, currency)) }),
  };
}

function ProfileForm({ profile, options, storeWeightGrams }: {
  profile: ShippingProfile | null;
  options: DeliveryOption[];
  /** General's default weight: an unweighed product of another profile weighs it. */
  storeWeightGrams: number | null;
}) {
  const t = useMessages(shippingMessages);
  const common = useMessages(settingsMessages);
  const { symbol, code: currency } = useCurrency();
  const zoneCharge = useZoneChargeWords();
  const wholeTaka = useWholeUnitPrices();
  const queryClient = useQueryClient();
  const refresh = useRefreshProfiles();
  const words = useRateWords();
  const { draft: kept, setDraft: setKept, base, entry } = useRecordDraft(profile, {
    toDraft: (from) => {
      const draft = toDraft(from);
      return { ...draft, rates: byOption(draft.rates) };
    },
    revisionOf: (from) => from.revision,
    latest: async () => (await queryClient.fetchQuery({ ...shippingProfilesQuery, staleTime: 0 })).find((other) => other.id === profile?.id),
    send: async (next, from, changed) => {
      const body = (draft: typeof next) => profileBody({ ...draft, rates: chargesOf(draft.rates) }, currency);
      // The seeded name shown in this language, untouched, stays stored as it was.
      const changes = from && changed((draft) => ({ ...body(draft), name: savedSeededName(from, draft.name) }));
      if (!changes) await apiData(postApiV1AdminResourcesShippingProfiles({ body: { ...body(next), freeShipping: next.freeShipping } }));
      else if (hasChanges(changes)) await apiData(patchApiV1AdminResourcesShippingProfilesById({ path: { id: from.id }, body: { ...changes, expectedRevision: from.revision } }));
      await refresh();
    },
    fields: (path, { rates }) => {
      const [field, row, rateField] = path.split(".");
      if (field === "name") return "profile-name";
      if (field === "defaultWeightGrams") return "profile-weight";
      // The API's path; a whole option's charges (a merge choice) have no control of their own.
      if (field === "rates" && row !== undefined && rateField) return `profile-rate-${chargesOf(rates)[Number(row)]?.key}-${rateField.replace(/Minor$/, "")}`;
      return undefined;
    },
    describe: (path) => {
      const [field, rateId] = path.split(".");
      return field === "rates" ? options.find((option) => option.id === rateId)?.label ?? t("fee") : undefined;
    },
    show: (path, value) => path.startsWith("rates.") && Array.isArray(value)
      ? (value as RateDraft[]).map((rate) => words(rateInput(rate, currency))).join("; ")
      : undefined,
  });
  const draft: ProfileDraft = useMemo(() => ({ ...kept, rates: chargesOf(kept.rates) }), [kept]);
  const setDraft = (next: ProfileDraft | ((current: ProfileDraft) => ProfileDraft)) => setKept((current) => {
    const from = { ...current, rates: chargesOf(current.rates) };
    const values = typeof next === "function" ? next(from) : next;
    return { ...values, rates: byOption(values.rates) };
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isDefault = profile?.isDefault === true;
  const remove = useCommand({
    // Deletes the revision on screen: a profile someone changed since is refused and reloaded.
    mutationFn: () => apiData(deleteApiV1AdminResourcesShippingProfilesById({ path: { id: base!.id }, query: { expectedRevision: base!.revision } })),
    onSuccess: async () => {
      toast.success(t("profileDeleted"));
      await refresh();
    },
    onError: (error) => {
      toast.error(common("saveFailed"));
      if (error instanceof AdminApiResponseError && error.status === 409) void refresh();
    },
  });
  // Unweighed products weigh nothing in a weight charge when no default weight applies (QA D12).
  const weighs = draft.rates.some((rate) => rate.minWeightGrams !== null || rate.maxWeightGrams !== null);
  const unweighed = profile?.unweighedProductCount ?? 0;
  const unweighedWarning = weighs && unweighed > 0 && draft.defaultWeightGrams === null && storeWeightGrams === null
    ? t("profileUnweighedWarning", { count: unweighed })
    : null;
  const update = (key: string, patch: Partial<RateDraft>) =>
    setDraft((current) => ({ ...current, rates: current.rates.map((rate) => (rate.key === key ? { ...rate, ...patch } : rate)) }));
  useSaveBar({
    ...entry,
    problems: problemsAt({
      "profile-name": !draft.name.trim() && t("profileNameRequired"),
      ...Object.fromEntries(draft.rates.flatMap((rate) => Object.entries(profileRateErrors(rate, wholeTaka))
        .map(([field, error]) => [`profile-rate-${rate.key}-${field}`, t(error, { max: formatNumber(MAX_AMOUNT) })]))),
    }),
  });
  const amountField = (rate: RateDraft, field: "fee" | "minSubtotal" | "maxSubtotal" | "freeOver", label: string) => {
    const id = `profile-rate-${rate.key}-${field}`;
    return (
      <SettingsField id={id} label={label} optional={field !== "fee"}>
        <NumberTextInput id={id} prefix={symbol} inputMode={wholeTaka ? "numeric" : "decimal"} value={rate[field]} onValueChange={(amount) => update(rate.key, { [field]: amount })} />
      </SettingsField>
    );
  };
  const weightField = (rate: RateDraft, field: "minWeightGrams" | "maxWeightGrams", label: string) => {
    const id = `profile-rate-${rate.key}-${field}`;
    return (
      <SettingsField id={id} label={label} optional>
        <WeightInput id={id} grams={rate[field]} onGramsChange={(grams) => update(rate.key, { [field]: grams })} />
      </SettingsField>
    );
  };
  return (
    <>
      <SettingsField id="profile-name" label={t("profileName")}>
        <Input id="profile-name" value={draft.name} maxLength={80} placeholder={t("profileNamePlaceholder")} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </SettingsField>
      {profile ? (
        draft.freeShipping ? <p className="text-body text-muted-foreground">{t("profileShipsFreeFixed")}</p> : null
      ) : (
        <ChoiceField
          id="profile-free"
          label={t("profileShipsFree")}
          help={t("profileShipsFreeHelp")}
          control={<Checkbox id="profile-free" checked={draft.freeShipping} onCheckedChange={(checked) => setDraft({ ...draft, freeShipping: checked === true, rates: [] })} />}
        />
      )}
      <SettingsField
        id="profile-weight"
        label={t("profileDefaultWeight")}
        optional
        help={t(isDefault ? "profileStoreWeightHelp" : "profileDefaultWeightHelp")}
      >
        <WeightInput id="profile-weight" className="sm:max-w-48" grams={draft.defaultWeightGrams} onGramsChange={(grams) => setDraft({ ...draft, defaultWeightGrams: grams })} />
      </SettingsField>
      {isDefault ? (
        // General's price is each option's own charge, set in the zone: one place states it (QA D4).
        <section className="space-y-3 border-t border-border pt-4">
          <div className="space-y-1">
            <h3 className="text-heading-sm">{t("profileRatesTitle")}</h3>
            <p className="text-body text-muted-foreground">{t("profileGeneralRatesHelp")}</p>
          </div>
          <ul className="space-y-1 text-body">
            {options.map((option) => (
              <li key={option.id}>{t("profileOptionCharge", { option: option.label, charge: zoneCharge(option) })}</li>
            ))}
          </ul>
        </section>
      ) : draft.freeShipping ? null : (
        <section className="space-y-4 border-t border-border pt-4">
          <div className="space-y-1">
            <h3 className="text-heading-sm">{t("profileRatesTitle")}</h3>
            <p className="text-body text-muted-foreground">{t("profileRatesHelp")}</p>
          </div>
          {unweighedWarning ? (
            <Alert variant="warning" role="note">
              <AlertDescription>{unweighedWarning}</AlertDescription>
            </Alert>
          ) : null}
          {options.map((option) => {
            const rates = draft.rates.filter((rate) => rate.shippingRateId === option.id);
            return (
              <fieldset key={option.id} className="space-y-3 border-t border-border pt-4 first-of-type:border-t-0 first-of-type:pt-0">
                <legend className="text-body font-medium">{option.label}</legend>
                {rates.length === 0 ? (
                  // General's charge here has no weight limit: a cart of any weight can use the option (QA D6).
                  <p className="text-body text-muted-foreground">{t("profileOptionSame", { charge: zoneCharge(option) })}</p>
                ) : null}
                {rates.map((rate) => (
                  <div key={rate.key} className="space-y-3 rounded-lg border border-border p-3">
                    <div className="grid gap-3 sm:grid-cols-3">
                      {amountField(rate, "fee", t("fee"))}
                      {weightField(rate, "minWeightGrams", t("profileWeightFrom"))}
                      {weightField(rate, "maxWeightGrams", t("profileWeightTo"))}
                      {amountField(rate, "minSubtotal", t("profileValueFrom"))}
                      {amountField(rate, "maxSubtotal", t("profileValueTo"))}
                      {amountField(rate, "freeOver", t("profileFreeOver"))}
                    </div>
                    <Button type="button" variant="ghost" onClick={() => setDraft((current) => ({ ...current, rates: current.rates.filter((entry) => entry.key !== rate.key) }))}>
                      {t("profileRemoveRate")}
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setDraft((current) => ({
                    ...current,
                    rates: [...current.rates, { key: newKey(), shippingRateId: option.id, fee: "", minWeightGrams: null, maxWeightGrams: null, minSubtotal: "", maxSubtotal: "", freeOver: "" }],
                  }))}
                >
                  <Plus aria-hidden="true" />
                  {t("profileAddRate")}
                </Button>
              </fieldset>
            );
          })}
        </section>
      )}
      {profile && !isDefault ? (
        <>
          <Button type="button" variant="ghost" className="self-start" onClick={() => setConfirmDelete(true)}>
            {t("deleteProfile")}
          </Button>
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={common("deleteNamed", { name: seededName(profile) })}
            description={t("deleteProfileConfirm")}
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

// ── The card ───────────────────────────────────────────────────────────

export function ShippingProfilesCard() {
  const t = useMessages(shippingMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT);
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW);
  const profiles = useQuery({ ...shippingProfilesQuery, enabled: canView });
  const zones = useQuery({ ...deliveryZonesQuery, enabled: canView });
  const words = useRateWords();
  const options = useMemo(() => (zones.data ? deliveryOptions(zones.data, t) : []), [zones.data, t]);
  if (!canView) return null;
  if (profiles.isError) return <SettingsLoadFailure title={t("loadProfiles")} onRetry={profiles.refetch} />;
  if (!profiles.data || !zones.data) return <SettingsCardLoading />;
  const list = profiles.data;
  const storeWeightGrams = list.find((profile) => profile.isDefault)?.defaultWeightGrams ?? null;
  const optionLabel = (rateId: string) => options.find((option) => option.id === rateId)?.label ?? "";
  const summary = (profile: ShippingProfile) => {
    const products = profile.isDefault ? t("profileDefaultProducts") : t("profileProducts", { count: profile.productCount });
    const live = profile.rates.filter((rate) => options.some((option) => option.id === rate.shippingRateId));
    const charges = profile.freeShipping
      ? t("profileFreeSummary")
      : live.length === 0
        ? t(profile.isDefault ? "profileZoneRates" : "profileSameAsDefault")
        : live.length <= 2
          // Each charge names its delivery option (QA D11).
          ? live.map((rate) => t("profileOptionCharge", { option: optionLabel(rate.shippingRateId), charge: words(rate) })).join(" · ")
          : t("profileOwnRates", { count: new Set(live.map((rate) => rate.shippingRateId)).size });
    return `${products} · ${charges}`;
  };
  return (
    <SettingsCard
      id="shippingProfiles"
      title={t("profilesTitle")}
      description={list.length > 1 ? t("profilesDescription") : t("profilesOne")}
      action={
        <SettingsDialog layout={settingsSheet} title={t("addProfile")} trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addProfile")}</Button>}>
          <ProfileForm profile={null} options={options} storeWeightGrams={storeWeightGrams} />
        </SettingsDialog>
      }
      rows={list.map((profile) => (
        <SettingsDialog layout={settingsSheet} key={profile.id} title={t("editProfile", { name: seededName(profile) })} trigger={
          <SettingsRow disabled={!canEdit} label={seededName(profile)} value={summary(profile)} />
        }>
          <ProfileForm profile={profile} options={options} storeWeightGrams={storeWeightGrams} />
        </SettingsDialog>
      ))}
    />
  );
}
