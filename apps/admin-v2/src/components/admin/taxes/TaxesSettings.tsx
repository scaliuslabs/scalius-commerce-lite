// Settings → Taxes (MARKETS-DESIGN step 3c), Shopify's "Taxes and duties":
// how tax is collected and by which service, the countries the store
// collects tax in (each opens its own page with its rates and regions),
// tax groups and product overrides. Whether prices include tax is each
// market's (Settings → Markets).
import { Suspense, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminResourcesTaxClassesById,
  postApiV1AdminResourcesTaxClasses,
  postApiV1AdminResourcesTaxRegions,
  patchApiV1AdminResourcesTaxClassesById,
  putApiV1AdminResourcesTaxClassifications,
  patchApiV1AdminResourcesTaxSettings,
} from "@scalius/api-client/sdk";
import { SYSTEM_TAX_PROVIDER_ID } from "@scalius/shared/plugins/providers/kinds";
import { LINE_NAME_LINK } from "~/components/ui/link";
import { LINE_NAME_WIDTH, LineTable } from "~/components/admin/shared/LineTable";
import { Button } from "~/components/ui/button";
import { Dialog, DialogTrigger } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { AdminApiResponseError, isAdminApiConflictError } from "~/lib/admin-api-error";
import { apiData } from "~/lib/api";
import { countryName } from "~/lib/country-name";
import {
  fetchTaxSettings,
  taxClassificationsQueryOptions,
  taxConfigurationQueryOptions,
  taxSettingsQueryOptions,
  type TaxClassificationItem,
  type TaxClassificationKind,
  type TaxClassRecord,
  type TaxConfigurationPayload,
  type TaxSettingsRecord,
} from "~/lib/api-query-options/taxes";
import { appProvidersQuery } from "~/lib/api-query-options/app-providers";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { queryKeys } from "~/lib/query-keys";
import { cn } from "@scalius/shared/utils";
import { formatNumber, useMessages } from "~/i18n";
import { fieldErrorMessages, saveBarMessages } from "~/i18n/save-bar";
import { settingsMessages } from "~/i18n/settings";
import { taxesMessages } from "~/i18n/settings-taxes";
import { appProvidersMessages } from "~/i18n/settings-app-providers";
import { AppProviderStatus, appProviderOption } from "../settings/AppProviderStatus";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar, useSaveScope, problemsAt } from "../shared/SaveBar";
import { SettingsLoadFailure } from "../settings/SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsDialog, SettingsField, SettingsRow } from "../settings/SettingsPage";
import { taxSettingsIssue } from "./tax-form";
import {
  NONE,
  CheckRow,
  useCanManageTaxes,
  useCountryOptions,
  useGroupName,
  useRefreshTaxes,
  useSaveFailure,
  useWriteFailure,
} from "./tax-shared";
import { useCommand } from "~/lib/use-command";
import { MerchantError } from "~/lib/merchant-error";
import { lazy } from "~/lib/lazy";

const configurationQuery = taxConfigurationQueryOptions();
const taxSettingsQuery = taxSettingsQueryOptions();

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
    mutationFn: () => apiData(postApiV1AdminResourcesTaxClasses({ body: { name: t("standardGroupName"), isExempt: false } })),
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

/** The control each check of the tax settings is about. */
const ISSUE_FIELDS = { label: "tax-label", default: "tax-default-group", delivery: "tax-delivery-group" } as const;

export function TaxCollectionCard() {
  const t = useMessages(taxesMessages);
  const bar = useMessages(saveBarMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useCanManageTaxes();
  const groupName = useGroupName();
  const services = useTaxServices();
  const configuration = useQuery(configurationQuery);
  const config = configuration.data;
  const { values, setValue, isLoadError, refetch } = useSettingsForm<TaxSettingsRecord, TaxSettingsRecord>({
    label: t("collectionTitle"),
    fields: { label: "tax-label" },
    queryKey: taxSettingsQuery.queryKey,
    fetchFn: fetchTaxSettings,
    saveFn: async (_draft, expectedRevision, changed) => {
      try {
        const saved = await apiData(patchApiV1AdminResourcesTaxSettings({
          body: {
            expectedRevision,
            ...changed((draft) => ({
              enabled: draft.enabled,
              taxShipping: draft.taxShipping,
              defaultTaxClassId: draft.defaultTaxClassId,
              shippingTaxClassId: draft.taxShipping ? draft.shippingTaxClassId : null,
              displayLabel: draft.displayLabel.trim(),
              providerId: draft.providerId,
            })),
          },
        }));
        return saved.taxSettings;
      } catch (error) {
        if (!isAdminApiConflictError(error)) throw new MerchantError(common("saveFailed"));
        // A 409 is either the version check (someone else saved first) or a rule the
        // draft breaks (a taxed group without a rate), whose own words say what to fix.
        // Only a moved version is the settings conflict whose banner offers
        // "Reload and keep my edits" (the card's reload merges the newer version under the edits).
        const latest = await fetchTaxSettings().catch(() => null);
        if (!latest || latest.revision === expectedRevision) throw error;
        throw new AdminApiResponseError(t("conflict"), 409, "settings_revision_conflict", {
          document: "tax",
          expectedRevision,
          currentRevision: latest.revision,
        });
      }
    },
    resolveSavedValues: (saved) => saved,
    invalidateQueryKeys: [configurationQuery.queryKey],
    defaultValues: {} as TaxSettingsRecord,
    errorMessage: common("saveFailed"),
    canEdit,
    problems: (draft) => {
      // Before the settings load the draft is empty.
      if (draft.displayLabel === undefined) return [];
      // Fail closed: saving waits for the groups and rates the draft is checked against.
      if (!config) return [{ message: bar("reloadFirst") }];
      const issue = taxSettingsIssue(draft, config);
      return problemsAt(issue ? { [ISSUE_FIELDS[issue.field]]: issue.key === "groupNeedsRate" ? t("groupNeedsRate", { name: issue.name }) : t(issue.key) } : {});
    },
  });

  if (values.displayLabel === undefined && !isLoadError) return <SettingsCardLoading />;
  if (isLoadError || configuration.isError || values.displayLabel === undefined) {
    return (
      <SettingsLoadFailure
        title={t("loadSettings")}
        onRetry={() => Promise.all([refetch(), configuration.refetch()])}
      />
    );
  }
  const issue = config ? taxSettingsIssue(values, config) : null;
  const groups = config?.classes ?? [];

  const appService = services.providers.find((provider) => provider.id === values.providerId) ?? null;
  // Everything below the switch is about collecting tax: it waits, unchanged in place, until the switch is on.
  const settled = canEdit && values.enabled;
  // Turning it on now would be refused until each country has its rate, which is added on another page:
  // the switch waits for them, so nobody is left holding a change that can't be saved.
  const ratesFirst = !values.enabled && config !== undefined && taxSettingsIssue({ ...values, enabled: true }, config)?.key === "groupNeedsRate";
  return (
    <SettingsCard id="taxCollection" title={t("collectionTitle")}>
      <CheckRow
        label={t("collect")}
        help={t(ratesFirst ? "ratesFirst" : "collectHelp")}
        checked={values.enabled}
        disabled={!canEdit || ratesFirst}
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
      <SettingsField short id="tax-default-group" label={t("defaultGroup")} help={t("defaultGroupHelp")}>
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
        <SettingsField id="tax-delivery-group" label={t("deliveryGroup")}>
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
      <SettingsField id="tax-label" label={t("label")} help={t("labelHelp")}>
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
  const fieldErrors = useMessages(fieldErrorMessages);
  const refresh = useRefreshTaxes();
  const queryClient = useQueryClient();
  const failWrite = useWriteFailure();
  const { draft, setDraft, base, entry } = useRecordDraft(group, {
    toDraft: (from) => ({ name: from?.name ?? "", isExempt: from?.isExempt ?? false }),
    revisionOf: (from) => from.revision,
    latest: async () => (await queryClient.fetchQuery({ ...configurationQuery, staleTime: 0 })).classes.find((other) => other.id === group?.id),
    send: async (next, from, changed) => {
      const body = ({ name, isExempt }: typeof next) => ({ name: name.trim(), isExempt });
      await (from
        ? apiData(patchApiV1AdminResourcesTaxClassesById({ path: { id: from.id }, body: { ...changed(body), expectedRevision: from.revision } }))
        : apiData(postApiV1AdminResourcesTaxClasses({ body: body(next) })));
      await refresh();
    },
    fields: (path) => ({ name: "tax-group-name", isExempt: "tax-group-exempt" } as Record<string, string>)[path],
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { settings } = config;
  const deliveryGroupId = settings.taxShipping ? settings.shippingTaxClassId ?? settings.defaultTaxClassId : null;
  const inSettings = Boolean(group) && (settings.defaultTaxClassId === group?.id || deliveryGroupId === group?.id);
  const inUse = inSettings || config.rates.some((rate) => rate.taxClass.id === group?.id);
  const nameTaken = config.classes.some(
    (other) => other.id !== group?.id && other.name.trim().toLowerCase() === draft.name.trim().toLowerCase(),
  );
  // Collecting tax needs a rate on every taxed group in use.
  const needsRate = settings.enabled && inSettings && group?.isExempt === true && !draft.isExempt
    && !config.rates.some((rate) => rate.isActive && rate.taxClass.id === group?.id);

  const remove = useCommand({
    mutationFn: () =>
      apiData(deleteApiV1AdminResourcesTaxClassesById({ path: { id: base!.id }, query: { expectedRevision: base!.revision } })),
    onSuccess: async () => {
      toast.success(t("groupDeleted"));
      await refresh();
    },
    onError: (error) => failWrite(error, t("groupDeleteFailed")),
    onSettled: () => setConfirmDelete(false),
  });
  useSaveBar({
    ...entry,
    problems: problemsAt({
      "tax-group-name": !draft.name.trim() ? fieldErrors("required") : nameTaken && t("groupNameTaken"),
      "tax-group-exempt": needsRate && t("groupNeedsRateToTax"),
    }),
  });

  return (
    <>
      <SettingsField id="tax-group-name" label={t("groupName")}>
        <Input
          id="tax-group-name"
          maxLength={120}
          value={draft.name}
          aria-describedby="tax-group-name-note"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
      </SettingsField>
      <CheckRow
        id="tax-group-exempt"
        label={t("taxFree")}
        help={t("taxFreeHelp")}
        checked={draft.isExempt}
        onCheckedChange={(isExempt) => setDraft({ ...draft, isExempt })}
      />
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
                    value={t("groupRateCount", { count: config.rates.filter((rate) => rate.taxClass.id === group.id).length })}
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
function AddCountryForm({ taken, pageEdited }: { taken: ReadonlySet<string>; /** The page under the dialog has unsaved changes. */ pageEdited: boolean }) {
  const t = useMessages(taxesMessages);
  const navigate = useNavigate();
  const refresh = useRefreshTaxes();
  const saveFailure = useSaveFailure();
  const [country, setCountry] = useState("");
  const options = useCountryOptions(taken);
  const create = useCommand({
    mutationFn: () => apiData(postApiV1AdminResourcesTaxRegions({ body: { countryCode: country } })),
    onSuccess: async ({ taxRegion }) => {
      await refresh();
      // Its page opens for the rates, unless the settings under this dialog were edited: then the country stands in their
      // list, and nobody is asked to give those edits up right after a save.
      if (!pageEdited) void navigate({ to: "/admin/settings/taxes", search: { region: taxRegion.id } });
    },
  });
  useSaveBar({
    fields: { country: "tax-country" },
    dirty: country !== "",
    saving: create.isPending,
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

/** Its sample form loads with the first press, and keeps what was typed when it opens again. */
const TaxTryItDialog = lazy(() => import("./TaxTryItDialog").then((module) => ({ default: module.TaxTryItDialog })));

/** Runs the saved setup on a sample order at an address. */
export function TryItRow({ config }: { config: TaxConfigurationPayload }) {
  const t = useMessages(taxesMessages);
  const [open, setOpen] = useState(false);
  const [used, setUsed] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => { setOpen(next); setUsed(true); }}>
      <DialogTrigger asChild>
        <SettingsRow label={t("tryIt")} value={t("tryItValue")} />
      </DialogTrigger>
      {used ? <Suspense fallback={null}><TaxTryItDialog config={config} open={open} onOpenChange={setOpen} /></Suspense> : null}
    </Dialog>
  );
}

export function TaxRegionsCard() {
  const t = useMessages(taxesMessages);
  const canEdit = useCanManageTaxes();
  const services = useTaxServices();
  const page = useSaveScope();
  const { data: config, isError, refetch } = useQuery(configurationQuery);
  if (isError) return <SettingsLoadFailure title={t("loadRegions")} onRetry={refetch} />;
  if (!config) return <SettingsCardLoading />;
  const countries = config.regions.filter((region) => region.kind === "country");
  const ratesIn = (countryCode: string) => {
    const ids = new Set(config.regions.filter((region) => region.countryCode === countryCode).map((region) => region.id));
    return config.rates.filter((rate) => ids.has(rate.taxRegionId)).length;
  };
  type Country = (typeof countries)[number];
  const countryOf = (region: Country) => (
    <Link
      to="/admin/settings/taxes"
      search={{ region: region.id }}
      className={cn(LINE_NAME_LINK, "break-words font-medium text-foreground")}
    >
      {countryName(region.countryCode)}
    </Link>
  );
  const regionsOf = (region: Country) => config.regions.filter((other) => other.countryCode === region.countryCode && other.kind !== "country").length;
  const serviceOf = (region: Country) => services.name(region.providerId ?? config.settings.providerId);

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
          <AddCountryForm taken={new Set(countries.map((region) => region.countryCode))} pageEdited={page?.navigationDirty === true} />
        </SettingsDialog>
      }
      rows={
        <>
          {countries.length ? (
            <LineTable
              lines={countries}
              rowKey={(region) => region.id}
              columns={[
                { key: "country", head: t("country"), width: LINE_NAME_WIDTH, cell: countryOf },
                { key: "rates", head: t("rates"), width: 96, numeric: true, cell: (region) => formatNumber(ratesIn(region.countryCode)) },
                { key: "regions", head: t("regionsColumn"), width: 96, numeric: true, cell: (region) => formatNumber(regionsOf(region)) },
                { key: "service", head: t("service"), width: 160, cell: serviceOf },
              ]}
              stacked={(region) => (
                <div className="space-y-1">
                  {countryOf(region)}
                  <p className="text-body text-muted-foreground">
                    {t("rates")}: {formatNumber(ratesIn(region.countryCode))} · {t("regionsColumn")}: {formatNumber(regionsOf(region))} · {serviceOf(region)}
                  </p>
                </div>
              )}
            />
          ) : null}
          <TryItRow config={config} />
        </>
      }
    />
  );
}

// ── Overrides ───────────────────────────────────────────────────────────

/** A product, or a SKU of it by its options. */
const itemName = (item: TaxClassificationItem) => (item.variantLabel ? `${item.productName} · ${item.variantLabel}` : item.productName);

function OverrideForm({ item, groups, reread }: { item: TaxClassificationItem; groups: TaxClassRecord[]; reread: () => Promise<TaxClassificationItem | undefined> }) {
  const t = useMessages(taxesMessages);
  const queryClient = useQueryClient();
  const groupName = useGroupName();
  const { draft: { group: draft }, setDraft, entry } = useRecordDraft(item, {
    toDraft: (from) => ({ group: from?.taxClassId ?? NONE }),
    // A product's group and its SKUs' are saved under the product's revision.
    revisionOf: (from) => from.revision,
    latest: reread,
    send: async (next, from) => {
      const { items: [saved] } = await apiData(putApiV1AdminResourcesTaxClassifications({
        body: { items: [{
          productId: item.productId,
          variantId: item.kind === "variant" ? item.id : null,
          taxClassId: next.group === NONE ? null : next.group,
          expectedRevision: from!.revision,
        }] },
      }));
      // Each item answers for itself: a refusal comes with the 200 of the batch.
      if (saved?.error) throw new AdminApiResponseError(saved.error.message, saved.error.code.endsWith("_conflict") ? 409 : 400, saved.error.code);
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
  /** The cursors of the pages passed on the way here, the shown one last. */
  const [cursors, setCursors] = useState<string[]>([]);
  const config = useQuery(configurationQuery);
  const list = useQuery({
    ...taxClassificationsQueryOptions({ kind, cursor: cursors.at(-1), search }),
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
  const nextCursor = list.data?.nextCursor ?? null;
  const items = list.data?.taxClassifications ?? [];
  let rows: ReactNode = null;
  if (list.data && config.data) {
    const groups = config.data.classes;
    rows = items.length ? (
      items.map((item) => (
        <SettingsDialog
          key={`${item.kind}:${item.id}`}
          title={t("overrideFor", { name: itemName(item) })}
          trigger={
            <SettingsRow
              disabled={!canEdit}
              label={itemName(item)}
              value={groups.find((group) => group.id === item.taxClassId)?.name ?? (item.kind === "variant" ? t("sameAsProduct") : t("useDefault"))}
            />
          }
        >
          <OverrideForm
            item={item}
            groups={groups}
            reread={async () => (await list.refetch()).data?.taxClassifications.find((other) => other.kind === item.kind && other.id === item.id)}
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
          {cursors.length > 0 || nextCursor ? (
            <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3 text-body text-muted-foreground">
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t("previous")}
                disabled={cursors.length === 0 || list.isFetching}
                onClick={() => setCursors(cursors.slice(0, -1))}
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t("next")}
                disabled={!nextCursor || list.isFetching}
                onClick={() => setCursors([...cursors, nextCursor!])}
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
            setCursors([]);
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
            setCursors([]);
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
