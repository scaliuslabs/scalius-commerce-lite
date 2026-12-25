// Settings → Taxes (MARKETS-DESIGN step 3c), Shopify's "Taxes and duties":
// how tax is collected and by which service, the countries the store
// collects tax in (each opens its own page with its rates and regions),
// tax groups and product overrides. Whether prices include tax is each
// market's (Settings → Markets).
import { useRef, useState, type ReactNode } from "react";
import { fromMinor } from "@scalius/shared/money";
import { useCurrency } from "~/hooks/use-currency";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminTaxesClassesById,
  postApiV1AdminTaxesClasses,
  postApiV1AdminTaxesPreview,
  postApiV1AdminTaxesRegions,
  putApiV1AdminTaxesClassesById,
  putApiV1AdminTaxesClassificationsByKindById,
  putApiV1AdminTaxesSettings,
} from "@scalius/api-client/sdk";
import { SYSTEM_TAX_PROVIDER_ID } from "@scalius/shared/plugins/providers/kinds";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { EMPTY_LOCATION, LocationPicker, type LocationValue } from "~/components/admin/location/LocationPicker";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { AdminApiResponseError, isAdminApiConflictError } from "~/lib/admin-api-error";
import { apiData } from "~/lib/api";
import { countryName } from "~/lib/country-name";
import {
  OVERRIDES_PAGE_SIZE,
  fetchTaxSettings,
  withTaxRevision,
  taxClassificationsQueryOptions,
  taxConfigurationQueryOptions,
  taxSettingsQueryOptions,
  type TaxClassificationItem,
  type TaxClassificationKind,
  type TaxClassRecord,
  type TaxConfigurationPayload,
  type TaxSettingsRecord,
} from "~/lib/api-query-options/taxes";
import { appProvidersQuery } from "~/lib/api-query-options/settings-screens";
import { addressCountriesQueryOptions, addressRulesQueryOptions } from "~/lib/api-query-options/address-rules";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { taxesMessages } from "~/i18n/settings-taxes";
import { appProvidersMessages } from "~/i18n/settings-app-providers";
import { AppProviderStatus, appProviderOption } from "../settings/AppProviderStatus";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar } from "../shared/SaveBar";
import { SettingsLoadFailure } from "../settings/SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsDialog, SettingsField, SettingsRow } from "../settings/SettingsPage";
import { basisPointsToPercent, taxSettingsIssue } from "./tax-form";
import {
  NONE,
  CheckRow,
  useCanManageTaxes,
  useGroupName,
  useRefreshTaxes,
  useSaveFailure,
  useWriteFailure,
} from "./tax-shared";
import { Field, FieldRow } from "~/components/ui/field";
import { cn } from "@scalius/shared/utils";
import { TRY_IT_FIELDS, tryItKey, tryItProblems, type TryItField, type TryItInputs } from "./tax-try-it";
import { useCommand } from "~/lib/use-command";
import { MerchantError } from "~/lib/merchant-error";

const configurationQuery = taxConfigurationQueryOptions();
const taxSettingsQuery = taxSettingsQueryOptions();

/** Every country an address can be in, by name in the dashboard language. */
function useCountryOptions(except: ReadonlySet<string> = new Set()) {
  const codes = useQuery(addressCountriesQueryOptions()).data ?? [];
  return codes
    .filter((code) => !except.has(code))
    .map((code) => ({ value: code, label: countryName(code), keywords: [code] }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

/** The tax services a merchant can choose: the built-in rates, then installed apps. */
export function useTaxServices() {
  const t = useMessages(taxesMessages);
  const apps = useMessages(appProvidersMessages);
  const { canView } = useProviderPortAccess("tax");
  const providers = useQuery({ ...appProvidersQuery("tax"), enabled: canView });
  const options = [
    { value: SYSTEM_TAX_PROVIDER_ID, label: t("systemService") },
    ...(providers.data ?? []).map((provider) => appProviderOption(provider, apps)),
  ];
  const name = (id: string | null | undefined) =>
    options.find((option) => option.value === (id ?? SYSTEM_TAX_PROVIDER_ID))?.label ?? id ?? t("systemService");
  return { options, name, hasApps: (providers.data?.length ?? 0) > 0, providers: providers.data ?? [] };
}

// ── Tax collection ──────────────────────────────────────────────────────

/**
 * A store with no tax group yet: one click makes the Standard group and
 * chooses it as the default, so the first rate has a group to belong to.
 */
function StartGroup({ canEdit, onCreated }: { canEdit: boolean; onCreated: (id: string) => void }) {
  const t = useMessages(taxesMessages);
  const refresh = useRefreshTaxes();
  const create = useCommand({
    mutationFn: () => apiData(postApiV1AdminTaxesClasses({ body: { name: t("standardGroupName"), isExempt: false } })),
    onSuccess: async ({ taxClass }) => {
      await refresh();
      onCreated(taxClass.id);
    },
    onError: () => toast.error(t("startGroupFailed")),
  });
  return (
    <div className="space-y-2">
      <p className="text-body text-muted-foreground">{t("startGroupHelp")}</p>
      <Button type="button" variant="outline" size="sm" disabled={!canEdit} loading={create.isPending} onClick={() => create.mutate()}>
        {t("startGroup")}
      </Button>
    </div>
  );
}

export function TaxCollectionCard() {
  const t = useMessages(taxesMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useCanManageTaxes();
  const groupName = useGroupName();
  const services = useTaxServices();
  const configuration = useQuery(configurationQuery);
  const config = configuration.data;
  const { values, setValue, isLoadError, refetch } = useSettingsForm<TaxSettingsRecord, ReturnType<typeof withTaxRevision>>({
    label: t("collectionTitle"),
    fields: { label: "tax-label" },
    queryKey: taxSettingsQuery.queryKey,
    fetchFn: fetchTaxSettings,
    saveFn: async (draft, expectedVersion) => {
      try {
        const saved = await apiData(putApiV1AdminTaxesSettings({
          body: {
            expectedVersion,
            enabled: draft.enabled,
            taxShipping: draft.taxShipping,
            defaultTaxClassId: draft.defaultTaxClassId,
            shippingTaxClassId: draft.taxShipping ? draft.shippingTaxClassId : null,
            displayLabel: draft.displayLabel.trim(),
            providerId: draft.providerId,
          },
        }));
        return withTaxRevision(saved.settings);
      } catch (error) {
        if (!isAdminApiConflictError(error)) throw new MerchantError(common("saveFailed"));
        // A 409 is either the version check (someone else saved first) or a rule the
        // draft breaks (a taxed group without a rate), whose own words say what to fix.
        // Only a moved version is the settings conflict whose banner offers
        // "Reload and keep my edits" (the card's reload merges the newer version under the edits).
        const latest = await fetchTaxSettings().catch(() => null);
        if (!latest || latest.version === expectedVersion) throw error;
        throw new AdminApiResponseError(t("conflict"), 409, "settings_revision_conflict", {
          document: "tax",
          expectedRevision: expectedVersion,
          currentRevision: latest.version,
        });
      }
    },
    resolveSavedValues: (saved) => saved,
    invalidateQueryKeys: [configurationQuery.queryKey],
    defaultValues: {} as TaxSettingsRecord,
    errorMessage: common("saveFailed"),
    canEdit,
    // Fail closed: saving waits for the groups and rates the draft is checked against.
    // (Before the settings load the draft is empty: nothing is valid yet.)
    isValid: (draft) => Boolean(config) && draft.version !== undefined && taxSettingsIssue(draft, config!) === null,
  });

  if (values.version === undefined && !isLoadError) return <SettingsCardLoading />;
  if (isLoadError || configuration.isError || values.version === undefined) {
    return (
      <SettingsLoadFailure
        title={t("loadSettings")}
        onRetry={() => Promise.all([refetch(), configuration.refetch()])}
      />
    );
  }
  const issue = config ? taxSettingsIssue(values, config) : null;
  const errorFor = (field: "label" | "default" | "delivery") => {
    if (issue?.field !== field) return undefined;
    return issue.key === "groupNeedsRate" ? t("groupNeedsRate", { name: issue.name }) : t(issue.key);
  };
  const groups = config?.classes ?? [];

  const appService = services.providers.find((provider) => provider.id === values.providerId) ?? null;
  // Everything below the switch is about collecting tax: it waits, unchanged in place, until the switch is on.
  const settled = canEdit && values.enabled;
  return (
    <SettingsCard id="taxCollection" title={t("collectionTitle")}>
      <CheckRow
        label={t("collect")}
        help={t("collectHelp")}
        checked={values.enabled}
        disabled={!canEdit}
        onCheckedChange={(on) => setValue("enabled", on)}
      />
      {services.hasApps || values.providerId !== SYSTEM_TAX_PROVIDER_ID ? (
        <SettingsField id="tax-service" label={t("service")} help={t("serviceHelp")}>
          <SearchableSelect
            id="tax-service"
            aria-describedby="tax-service-note"
            value={values.providerId}
            disabled={!settled}
            onValueChange={(value) => {
              setValue("providerId", value);
            }}
            options={services.options}
            ariaLabel={t("service")}
            triggerClassName="w-full"
          />
        </SettingsField>
      ) : null}
      {appService ? <AppProviderStatus provider={appService} /> : null}
      {groups.length === 0 ? (
        <StartGroup canEdit={canEdit} onCreated={(id) => setValue("defaultTaxClassId", id)} />
      ) : null}
      <SettingsField id="tax-default-group" label={t("defaultGroup")} help={t("defaultGroupHelp")} error={errorFor("default")}>
        <SearchableSelect
          id="tax-default-group"
          aria-describedby="tax-default-group-note"
          value={values.defaultTaxClassId ?? NONE}
          disabled={!settled}
          onValueChange={(value) => setValue("defaultTaxClassId", value === NONE ? null : value)}
          options={[{ value: NONE, label: t("none") }, ...groups.map((group) => ({ value: group.id, label: groupName(group) }))]}
          ariaLabel={t("defaultGroup")}
          triggerClassName="w-full"
        />
      </SettingsField>
      <CheckRow
        label={t("taxDelivery")}
        checked={values.taxShipping}
        disabled={!settled}
        onCheckedChange={(on) => setValue("taxShipping", on)}
      />
      {values.taxShipping ? (
        <SettingsField id="tax-delivery-group" label={t("deliveryGroup")} error={errorFor("delivery")}>
          <SearchableSelect
            id="tax-delivery-group"
            aria-describedby="tax-delivery-group-note"
            value={values.shippingTaxClassId ?? NONE}
            disabled={!settled}
            onValueChange={(value) => setValue("shippingTaxClassId", value === NONE ? null : value)}
            options={[{ value: NONE, label: t("sameAsDefault") }, ...groups.map((group) => ({ value: group.id, label: groupName(group) }))]}
            ariaLabel={t("deliveryGroup")}
            triggerClassName="w-full"
          />
        </SettingsField>
      ) : null}
      <SettingsField id="tax-label" label={t("label")} help={t("labelHelp")} error={errorFor("label")}>
        <Input
          id="tax-label"
          maxLength={80}
          // A blank name still blocks the save, so it can always be fixed.
          disabled={!canEdit || (!values.enabled && issue?.field !== "label")}
          value={values.displayLabel}
          aria-describedby="tax-label-note"
          onChange={(event) => setValue("displayLabel", event.target.value)}
        />
      </SettingsField>
      <p className="text-body text-muted-foreground">
        {t("pricesInMarkets")}{" "}
        <Link to="/admin/settings/markets" className="text-foreground underline">{t("marketsLink")}</Link>
      </p>
    </SettingsCard>
  );
}

// ── Tax groups ──────────────────────────────────────────────────────────

function GroupForm({ group, config }: { group: TaxClassRecord | null; config: TaxConfigurationPayload }) {
  const t = useMessages(taxesMessages);
  const common = useMessages(settingsMessages);
  const refresh = useRefreshTaxes();
  const queryClient = useQueryClient();
  const failWrite = useWriteFailure();
  const { draft, setDraft, base, entry } = useRecordDraft(group, {
    toDraft: (from) => ({ name: from?.name ?? "", isExempt: from?.isExempt ?? false }),
    revisionOf: (from) => from.version,
    latest: async () => (await queryClient.fetchQuery({ ...configurationQuery, staleTime: 0 })).classes.find((other) => other.id === group?.id),
    send: async (next, from) => {
      const body = { name: next.name.trim(), isExempt: next.isExempt };
      await (from
        ? apiData(putApiV1AdminTaxesClassesById({ path: { id: from.id }, body: { ...body, expectedVersion: from.version } }))
        : apiData(postApiV1AdminTaxesClasses({ body })));
      await refresh();
    },
    fields: (path) => ({ name: "tax-group-name", isExempt: "tax-group-exempt" } as Record<string, string>)[path],
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { settings } = config;
  const deliveryGroupId = settings.taxShipping ? settings.shippingTaxClassId ?? settings.defaultTaxClassId : null;
  const inSettings = Boolean(group) && (settings.defaultTaxClassId === group?.id || deliveryGroupId === group?.id);
  const inUse = inSettings || config.rates.some((rate) => rate.taxClassId === group?.id);
  const nameTaken = config.classes.some(
    (other) => other.id !== group?.id && other.name.trim().toLowerCase() === draft.name.trim().toLowerCase(),
  );
  // Collecting tax needs a rate on every taxed group in use.
  const needsRate = settings.enabled && inSettings && group?.isExempt === true && !draft.isExempt
    && !config.rates.some((rate) => rate.isActive && rate.taxClassId === group?.id);

  const remove = useCommand({
    mutationFn: () =>
      apiData(deleteApiV1AdminTaxesClassesById({ path: { id: base!.id }, query: { expectedVersion: base!.version } })),
    onSuccess: async () => {
      toast.success(t("groupDeleted"));
      await refresh();
    },
    onError: (error) => failWrite(error, t("groupDeleteFailed")),
    onSettled: () => setConfirmDelete(false),
  });
  useSaveBar({ ...entry, invalid: !draft.name.trim() || nameTaken || needsRate });

  return (
    <>
      <SettingsField id="tax-group-name" label={t("groupName")} error={nameTaken ? t("groupNameTaken") : undefined}>
        <Input
          id="tax-group-name"
          maxLength={120}
          value={draft.name}
          aria-describedby="tax-group-name-note"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
      </SettingsField>
      <CheckRow
        label={t("taxFree")}
        help={t("taxFreeHelp")}
        checked={draft.isExempt}
        onCheckedChange={(isExempt) => setDraft({ ...draft, isExempt })}
      />
      {needsRate ? <p role="alert" className="text-body text-destructive">{t("groupNeedsRateToTax")}</p> : null}
      {group ? (
        <div className="space-y-1.5">
          <Button type="button" variant="ghost" disabled={inUse} onClick={() => setConfirmDelete(true)}>
            {t("deleteGroup")}
          </Button>
          {inUse ? <p className="text-body text-muted-foreground">{t("groupInUse")}</p> : null}
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={common("deleteNamed", { name: group.name })}
            description={t("deleteConfirm", { name: group.name })}
            confirmLabel={common("delete")}
            cancelLabel={common("cancel")}
            isLoading={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        </div>
      ) : null}
    </>
  );
}

export function TaxGroupsCard() {
  const t = useMessages(taxesMessages);
  const canEdit = useCanManageTaxes();
  const groupName = useGroupName();
  const { data: config, isError, refetch } = useQuery(configurationQuery);
  if (isError) return <SettingsLoadFailure title={t("loadRates")} onRetry={refetch} />;
  if (!config) return <SettingsCardLoading />;
  return (
    <SettingsCard id="taxGroups"
      title={t("groupsTitle")}
      description={config.classes.length ? t("groupsDescription") : t("noGroups")}
      action={
        <SettingsDialog
          title={t("addGroup")}
          trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addGroup")}</Button>}
        >
          <GroupForm group={null} config={config} />
        </SettingsDialog>
      }
      rows={
        config.classes.length
          ? config.classes.map((group) => (
              <SettingsDialog
                key={group.id}
                title={t("editGroup", { name: group.name })}
                trigger={
                  <SettingsRow
                    disabled={!canEdit}
                    label={groupName(group)}
                    value={t("groupRateCount", { count: config.rates.filter((rate) => rate.taxClassId === group.id).length })}
                  />
                }
              >
                <GroupForm group={group} config={config} />
              </SettingsDialog>
            ))
          : null
      }
    />
  );
}


// ── Regions ─────────────────────────────────────────────────────────────

/** Add a country: the store starts collecting tax there, then sets its rates on its page. */
function AddCountryForm({ taken }: { taken: ReadonlySet<string> }) {
  const t = useMessages(taxesMessages);
  const navigate = useNavigate();
  const refresh = useRefreshTaxes();
  const saveFailure = useSaveFailure();
  const [country, setCountry] = useState("");
  const options = useCountryOptions(taken);
  const create = useCommand({
    mutationFn: () => apiData(postApiV1AdminTaxesRegions({ body: { countryCode: country } })),
    onSuccess: async ({ region }) => {
      await refresh();
      await navigate({ to: "/admin/settings/taxes", search: { region: region.id } });
    },
  });
  useSaveBar({
    fields: { country: "tax-country" },
    dirty: country !== "",
    saving: create.isPending,
    invalid: !country,
    save: () => create.mutateAsync().catch(saveFailure),
    discard: () => setCountry(""),
  });
  return (
    <SettingsField id="tax-country" label={t("country")}>
      <SearchableSelect
        id="tax-country"
        value={country}
        onValueChange={setCountry}
        options={options}
        placeholder={t("chooseCountry")}
        searchPlaceholder={t("countrySearch")}
        emptyMessage={t("noMatches")}
        ariaLabel={t("country")}
        triggerClassName="w-full"
      />
    </SettingsField>
  );
}

const TRY_IT_IDS: Record<TryItField, string> = {
  price: "tax-try-price",
  delivery: "tax-try-delivery",
  city: "tax-try-city",
  zone: "tax-try-zone",
};

type TaxPreview = Awaited<ReturnType<typeof requestTaxPreview>>;

function requestTaxPreview(inputs: TryItInputs) {
  const bd = inputs.country === "BD";
  return apiData(postApiV1AdminTaxesPreview({
    body: {
      amount: Number(inputs.price),
      quantity: 1,
      shippingAmount: Number(inputs.delivery || "0"),
      discountAmount: 0,
      taxClassId: inputs.group === NONE ? null : inputs.group,
      countryCode: inputs.country,
      ...(bd
        ? { city: inputs.city, zone: inputs.zone, area: inputs.area || null }
        : { adminArea: inputs.adminArea || null, postalCode: inputs.postalCode.trim() || null }),
    },
  }));
}

/**
 * Runs the saved setup on a sample order at an address; the server does the
 * math. Calculate says what is missing beside the field instead of greying
 * out; a result belongs to the inputs it was calculated with (an edit marks
 * it out of date) and only the latest request's answer is shown.
 */
export function TryItRow({ config }: { config: TaxConfigurationPayload }) {
  const t = useMessages(taxesMessages);
  const groupName = useGroupName();
  const countries = config.regions.filter((region) => region.kind === "country").map((region) => region.countryCode);
  const [country, setCountry] = useState(countries.includes("BD") ? "BD" : countries[0] ?? "BD");
  const [price, setPrice] = useState("1000");
  const [delivery, setDelivery] = useState("0");
  const [group, setGroup] = useState(NONE);
  const [location, setLocation] = useState<LocationValue>(EMPTY_LOCATION);
  const [adminArea, setAdminArea] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<TryItField>>(new Set());
  // The latest answer, with the inputs it answers; an older request's answer is dropped.
  const [answer, setAnswer] = useState<{ key: string; result: TaxPreview } | { key: string; failed: true } | null>(null);
  const latestRequest = useRef(0);
  const rules = useQuery({ ...addressRulesQueryOptions(country), enabled: country !== "BD" });
  const countryOptions = useCountryOptions();
  const inputs: TryItInputs = {
    price,
    delivery,
    group,
    country,
    city: location.city?.id ?? "",
    zone: location.zone?.id ?? "",
    area: location.area?.id ?? "",
    adminArea,
    postalCode,
  };
  const bd = country === "BD";
  const problems = tryItProblems(inputs);
  const key = tryItKey(inputs);
  const shownProblem = (field: TryItField) => (attempted || left.has(field) ? problems[field] : undefined);
  const leave = (field: TryItField) => setLeft((current) => (current.has(field) ? current : new Set([...current, field])));
  const preview = useCommand({
    // Every preview runs; only the latest one's answer is shown.
    subject: ({ request }) => String(request),
    mutationFn: ({ inputs: sample }: { inputs: TryItInputs; key: string; request: number }) => requestTaxPreview(sample),
    onSuccess: (result, sent) => {
      if (sent.request === latestRequest.current) setAnswer({ key: sent.key, result });
    },
    onError: (_error, sent) => {
      if (sent.request === latestRequest.current) setAnswer({ key: sent.key, failed: true });
    },
  });
  const calculate = () => {
    const first = TRY_IT_FIELDS.find((field) => problems[field]);
    if (first) {
      setAttempted(true);
      // Fields are checked in order: the first one wrong takes the focus (DESIGN F8).
      requestAnimationFrame(() => document.getElementById(TRY_IT_IDS[first])?.focus());
      return;
    }
    latestRequest.current += 1;
    preview.mutate({ inputs, key, request: latestRequest.current });
  };
  const reset = () => {
    latestRequest.current += 1;
    preview.reset();
    setAnswer(null);
    setAttempted(false);
    setLeft(new Set());
  };
  const stale = answer !== null && answer.key !== key;
  const result = answer && "result" in answer ? answer.result : null;
  const areas = rules.data?.adminAreas ?? [];
  const { fmt } = useCurrency();
  return (
    <Dialog onOpenChange={reset}>
      <DialogTrigger asChild>
        <SettingsRow label={t("tryIt")} value={t("tryItValue")} />
      </DialogTrigger>
      <DialogContent className="sm:max-w-160">
        <DialogHeader>
          <DialogTitle>{t("tryIt")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <FieldRow>
            <Field id={TRY_IT_IDS.price} label={t("price")} error={shownProblem("price") ? t(shownProblem("price")!) : undefined} onBlur={() => leave("price")}>
              <Input id={TRY_IT_IDS.price} type="number" min="0" step="0.01" inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} />
            </Field>
            <Field id={TRY_IT_IDS.delivery} label={t("deliveryCharge")} error={shownProblem("delivery") ? t(shownProblem("delivery")!) : undefined} onBlur={() => leave("delivery")}>
              <Input id={TRY_IT_IDS.delivery} type="number" min="0" step="0.01" inputMode="decimal" value={delivery} onChange={(event) => setDelivery(event.target.value)} />
            </Field>
          </FieldRow>
          <SettingsField id="tax-try-group" label={t("rateGroup")}>
            <SearchableSelect
              id="tax-try-group"
              value={group}
              onValueChange={setGroup}
              options={[{ value: NONE, label: t("useDefault") }, ...config.classes.map((item) => ({ value: item.id, label: groupName(item) }))]}
              ariaLabel={t("rateGroup")}
              triggerClassName="w-full"
            />
          </SettingsField>
          <SettingsField id="tax-try-country" label={t("country")}>
            <SearchableSelect
              id="tax-try-country"
              value={country}
              onValueChange={(value) => {
                setCountry(value);
                setAdminArea("");
              }}
              options={countryOptions}
              searchPlaceholder={t("countrySearch")}
              emptyMessage={t("noMatches")}
              ariaLabel={t("country")}
              triggerClassName="w-full"
            />
          </SettingsField>
          {bd ? (
            <div className="space-y-2">
              {/* Why a Bangladesh sample needs a place before it calculates, said up front (DESIGN C5). */}
              <p className="text-body text-muted-foreground">{t("tryItBdPlaceHelp")}</p>
              <LocationPicker
                className="sm:grid-cols-3"
                ids={{ city: TRY_IT_IDS.city, zone: TRY_IT_IDS.zone, area: "tax-try-area" }}
                required={{ city: true, zone: true }}
                errors={{
                  city: shownProblem("city") ? t(shownProblem("city")!) : undefined,
                  zone: shownProblem("zone") ? t(shownProblem("zone")!) : undefined,
                }}
                value={location}
                onChange={setLocation}
              />
            </div>
          ) : (
            <FieldRow>
              {areas.length > 0 ? (
                <SettingsField id="tax-try-admin-area" label={t("adminArea")}>
                  <SearchableSelect
                    id="tax-try-admin-area"
                    value={adminArea || NONE}
                    onValueChange={(value) => setAdminArea(value === NONE ? "" : value)}
                    options={[{ value: NONE, label: t("none") }, ...areas.map((entry) => ({ value: entry.code, label: entry.name, keywords: [entry.code] }))]}
                    ariaLabel={t("adminArea")}
                    triggerClassName="w-full"
                  />
                </SettingsField>
              ) : null}
              <SettingsField id="tax-try-postal" label={t("postalCode")}>
                <Input id="tax-try-postal" maxLength={40} value={postalCode} onChange={(event) => setPostalCode(event.target.value)} />
              </SettingsField>
            </FieldRow>
          )}
          <Button type="button" loading={preview.isPending} onClick={calculate}>
            {t("calculate")}
          </Button>
          {answer && "failed" in answer && !stale ? <p role="alert" className="text-body text-destructive">{t("tryFailed")}</p> : null}
          {result && stale ? (
            <p role="status" className="text-body text-muted-foreground">{t("tryItStale")}</p>
          ) : null}
          {result && !config.settings.enabled ? <p className="text-body text-muted-foreground">{t("tryItTaxOff")}</p> : null}
          {result ? (
            <dl
              className={cn("space-y-2 border-t border-border pt-4 text-body", stale && "text-muted-foreground opacity-60")}
              aria-live="polite"
              data-stale={stale || undefined}
              aria-label={stale ? t("tryItStaleLabel") : undefined}
            >
              {result.components.map((component, index) => (
                <div key={`${component.name}:${index}`} className="flex justify-between gap-4 text-muted-foreground">
                  <dt>{component.name} · {basisPointsToPercent(component.rateBps)}%</dt>
                  <dd>{fmt(component.amountMinor / 10 ** result.decimalPlaces)}</dd>
                </div>
              ))}
              {result.components.length === 0 ? <p className="text-muted-foreground">{t("noMatchingRate")}</p> : null}
              <div className="flex justify-between gap-4 font-medium">
                <dt>{result.displayLabel}</dt>
                <dd>{fmt(fromMinor(result.taxMinor, result.decimalPlaces))}</dd>
              </div>
              <div className="flex justify-between gap-4 font-medium">
                <dt>{t("total")}</dt>
                <dd>{fmt(fromMinor(result.totalMinor, result.decimalPlaces))}</dd>
              </div>
              {result.pricesIncludeTax ? <p className="text-muted-foreground">{t("includedInPrice")}</p> : null}
            </dl>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function TaxRegionsCard() {
  const t = useMessages(taxesMessages);
  const canEdit = useCanManageTaxes();
  const services = useTaxServices();
  const { data: config, isError, refetch } = useQuery(configurationQuery);
  if (isError) return <SettingsLoadFailure title={t("loadRegions")} onRetry={refetch} />;
  if (!config) return <SettingsCardLoading />;
  const countries = config.regions.filter((region) => region.kind === "country");
  const ratesIn = (countryCode: string) => {
    const ids = new Set(config.regions.filter((region) => region.countryCode === countryCode).map((region) => region.id));
    return config.rates.filter((rate) => ids.has(rate.taxRegionId)).length;
  };
  return (
    <SettingsCard
      id="taxRegions"
      title={t("regionsTitle")}
      description={countries.length ? t("regionsDescription") : t("noRegions")}
      action={
        <SettingsDialog
          title={t("addCountry")}
          trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addCountry")}</Button>}
        >
          <AddCountryForm taken={new Set(countries.map((region) => region.countryCode))} />
        </SettingsDialog>
      }
      rows={
        <>
          {countries.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead data-pin="primary">{t("country")}</TableHead>
                  <TableHead>{t("rates")}</TableHead>
                  <TableHead>{t("regionsColumn")}</TableHead>
                  <TableHead>{t("service")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {countries.map((region) => (
                  <TableRow key={region.id}>
                    <TableCell data-pin="primary">
                      <Link
                        to="/admin/settings/taxes"
                        search={{ region: region.id }}
                        className="break-words font-medium text-foreground hover:underline"
                      >
                        {countryName(region.countryCode)}
                      </Link>
                    </TableCell>
                    <TableCell>{ratesIn(region.countryCode)}</TableCell>
                    <TableCell>
                      {config.regions.filter((other) => other.countryCode === region.countryCode && other.kind !== "country").length}
                    </TableCell>
                    <TableCell>{services.name(region.providerId ?? config.settings.providerId)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
          <TryItRow config={config} />
        </>
      }
    />
  );
}

// ── Overrides ───────────────────────────────────────────────────────────

function OverrideForm({ item, groups, reread }: { item: TaxClassificationItem; groups: TaxClassRecord[]; reread: () => Promise<TaxClassificationItem | undefined> }) {
  const t = useMessages(taxesMessages);
  const queryClient = useQueryClient();
  const groupName = useGroupName();
  const { draft: { group: draft }, setDraft, entry } = useRecordDraft(item, {
    toDraft: (from) => ({ group: from?.taxClassId ?? NONE }),
    // A product's group is saved under the product's revision, a SKU's under its own version too.
    revisionOf: (from) => from.aggregateRevision + from.version,
    latest: reread,
    send: async (next, from) => {
      await apiData(putApiV1AdminTaxesClassificationsByKindById({
        path: { kind: item.kind, id: item.id },
        body: {
          taxClassId: next.group === NONE ? null : next.group,
          expectedVersion: from!.version,
          expectedAggregateRevision: from!.aggregateRevision,
        },
      }));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.settings.taxClassifications() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.products.all }),
      ]);
    },
    fields: () => "tax-override-group",
  });
  useSaveBar(entry);
  return (
    <SettingsField id="tax-override-group" label={t("rateGroup")}>
      <SearchableSelect
        id="tax-override-group"
        value={draft}
        onValueChange={(group) => setDraft({ group })}
        options={[
          { value: NONE, label: item.kind === "variant" ? t("sameAsProduct") : t("useDefault") },
          ...groups.map((group) => ({ value: group.id, label: groupName(group) })),
        ]}
        ariaLabel={t("rateGroup")}
        triggerClassName="w-full"
      />
    </SettingsField>
  );
}

export function TaxOverridesCard() {
  const t = useMessages(taxesMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useCanManageTaxes();
  const [kind, setKind] = useState<TaxClassificationKind>("product");
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const config = useQuery(configurationQuery);
  const list = useQuery({
    ...taxClassificationsQueryOptions({ kind, page, limit: OVERRIDES_PAGE_SIZE, search }),
    placeholderData: keepPreviousData,
  });
  if (list.isError || config.isError) {
    return (
      <SettingsLoadFailure
        title={t("loadOverrides")}
        onRetry={() => Promise.all([list.refetch(), config.refetch()])}
      />
    );
  }
  const totalPages = Math.max(1, Math.ceil((list.data?.total ?? 0) / OVERRIDES_PAGE_SIZE));
  const items = list.data?.items ?? [];
  let rows: ReactNode = null;
  if (list.data && config.data) {
    const groups = config.data.classes;
    rows = items.length ? (
      items.map((item) => (
        <SettingsDialog
          key={`${item.kind}:${item.id}`}
          title={t("overrideFor", { name: item.label })}
          trigger={
            <SettingsRow
              disabled={!canEdit}
              label={item.label}
              value={item.taxClassName ?? (item.kind === "variant" ? t("sameAsProduct") : t("useDefault"))}
            />
          }
        >
          <OverrideForm
            item={item}
            groups={groups}
            reread={async () => (await list.refetch()).data?.items.find((other) => other.kind === item.kind && other.id === item.id)}
          />
        </SettingsDialog>
      ))
    ) : (
      <p className="px-4 py-4 text-body text-muted-foreground">{t("noItems")}</p>
    );
  }

  return (
    <SettingsCard id="taxOverrides"
      title={t("overridesTitle")}
      description={t("overridesDescription")}
      rows={
        <>
          {rows}
          {totalPages > 1 ? (
            <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3 text-body text-muted-foreground">
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t("previous")}
                disabled={page <= 1 || list.isFetching}
                onClick={() => setPage(page - 1)}
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </Button>
              <span>{t("pageOf", { page, total: totalPages })}</span>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t("next")}
                disabled={page >= totalPages || list.isFetching}
                onClick={() => setPage(page + 1)}
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <SearchableSelect
          triggerClassName="sm:w-40"
          ariaLabel={t("show")}
          value={kind}
          onValueChange={(value) => {
            setKind(value as TaxClassificationKind);
            setSearchDraft("");
            setSearch("");
            setPage(1);
          }}
          options={[{ value: "product", label: t("products") }, { value: "variant", label: t("variants") }]}
        />
        <form
          method="get"
          role="search"
          className="flex flex-1 gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(searchDraft.trim());
            setPage(1);
          }}
        >
          <Input
            type="search"
            value={searchDraft}
            maxLength={180}
            placeholder={kind === "product" ? t("searchProducts") : t("searchVariants")}
            aria-label={kind === "product" ? t("searchProducts") : t("searchVariants")}
            onChange={(event) => setSearchDraft(event.target.value)}
          />
          <Button type="submit" variant="outline" size="icon" aria-label={common("search")}>
            <Search className="size-4" aria-hidden="true" />
          </Button>
        </form>
      </div>
    </SettingsCard>
  );
}
