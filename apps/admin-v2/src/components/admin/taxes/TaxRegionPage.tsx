// One country's tax (MARKETS-DESIGN step 3c), Shopify's country page under
// "Taxes and duties": which service calculates it, its rates and the rates of
// its regions (a state, a postal-code prefix, or a Bangladesh city, thana or
// area), the regions themselves, and stopping tax there. The most specific
// region with rates of a product's group applies; a rate added to the larger
// area's rates is charged with them.
import { useEditBase } from "~/hooks/use-edit-base";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminResourcesTaxRatesById,
  deleteApiV1AdminResourcesTaxRegionsById,
  patchApiV1AdminResourcesTaxRatesById,
  patchApiV1AdminResourcesTaxRegionsById,
  postApiV1AdminResourcesTaxRates,
  postApiV1AdminResourcesTaxRegions,
} from "@scalius/api-client/sdk";
import { SYSTEM_TAX_PROVIDER_ID } from "@scalius/shared/plugins/providers/kinds";
import { StatusBadge } from "~/components/admin/resource/StatusBadge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { NumberTextInput } from "~/components/ui/number-input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { settingsMessages, settingsNavMessages } from "~/i18n/settings";
import { taxesMessages } from "~/i18n/settings-taxes";
import { apiData } from "~/lib/api";
import { addressRulesQueryOptions } from "~/lib/api-query-options/address-rules";
import { deliveryLocationLoader } from "~/lib/api-query-options/delivery";
import {
  taxConfigurationQueryOptions,
  type TaxConfigurationPayload,
  type TaxRateRecord,
  type TaxRegionRecord,
} from "~/lib/api-query-options/taxes";
import { countryName } from "~/lib/country-name";
import { queryKeys } from "~/lib/query-keys";
import { cn } from "@scalius/shared/utils";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import { SettingsLoadFailure } from "../settings/SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsDialog, SettingsField, SettingsPage, SettingsRow } from "../settings/SettingsPage";
import { useTaxServices } from "./TaxesSettings";
import {
  basisPointsToPercent,
  getRequiredTaxRateRoles,
  normalizePostalPrefix,
  percentToBasisPoints,
  taxRegionName,
  taxSettingsIssue,
} from "./tax-form";
import { NONE, CheckRow, useCanManageTaxes, useGroupName, useRefreshTaxes, useSaveFailure, useWriteFailure } from "./tax-shared";
import { FieldRow } from "~/components/ui/field";
import { useCommand } from "~/lib/use-command";

const BD = "BD";

function useRegionName() {
  const t = useMessages(taxesMessages);
  return (region: TaxRegionRecord) => taxRegionName(region, countryName, (prefix) => t("postalSummary", { prefix }));
}

// ── Service ─────────────────────────────────────────────────────────────

function ServiceCard({ region, config }: { region: TaxRegionRecord; config: TaxConfigurationPayload }) {
  const t = useMessages(taxesMessages);
  const canEdit = useCanManageTaxes();
  const services = useTaxServices();
  const refresh = useRefreshTaxes();
  const saveFailure = useSaveFailure();
  const saved = region.providerId ?? NONE;
  // Null: untouched, so the card follows a live refresh; a choice keeps the version it was made against.
  const [chosen, setDraft] = useState<string | null>(null);
  const draft = chosen ?? saved;
  const version = useEditBase(region.revision, chosen !== null && chosen !== saved).base;
  const issue = taxSettingsIssue(config.settings, {
    ...config,
    regions: config.regions.map((candidate) => candidate.id === region.id
      ? { ...candidate, providerId: draft === NONE ? null : draft }
      : candidate),
  });
  const issueText = issue?.key === "groupNeedsRate" ? t("groupNeedsRate", { name: issue.name }) : issue ? t(issue.key) : undefined;
  const save = useCommand({
    mutationFn: () => apiData(patchApiV1AdminResourcesTaxRegionsById({
      path: { id: region.id },
      body: { expectedRevision: version, providerId: draft === NONE ? null : draft },
    })),
    onSuccess: async () => { await refresh(); setDraft(null); },
  });
  useSaveBar({
    fields: { service: "tax-region-service" },
    dirty: draft !== saved,
    problems: problemsAt({ "tax-region-service": issueText }),
    saving: save.isPending,
    save: () => save.mutateAsync().catch(saveFailure),
    discard: () => setDraft(null),
  });
  if (!services.hasApps && !region.providerId) return null;
  return (
    <SettingsCard title={t("service")}>
      <SettingsField id="tax-region-service" label={t("service")} help={t("serviceRegionHelp", { country: countryName(region.countryCode) })}>
        <SearchableSelect
          id="tax-region-service"
          aria-describedby="tax-region-service-note"
          value={draft}
          disabled={!canEdit}
          onValueChange={setDraft}
          options={[{ value: NONE, label: t("storeDefault", { name: services.name(config.settings.providerId) }) }, ...services.options]}
          ariaLabel={t("service")}
          triggerClassName="w-full"
        />
      </SettingsField>
    </SettingsCard>
  );
}

// ── Rates ───────────────────────────────────────────────────────────────

interface RateDraft {
  name: string;
  percent: string;
  taxClassId: string;
  taxRegionId: string;
  combinable: boolean;
  priority: string;
  isCompound: boolean;
  isActive: boolean;
}

/** Each field's control. */
const RATE_FIELDS: Record<string, string> = {
  name: "tax-rate-name",
  percent: "tax-rate-percent",
  rateBps: "tax-rate-percent",
  taxClassId: "tax-rate-group",
  taxRegionId: "tax-rate-region",
  priority: "tax-rate-order",
  combinable: "tax-rate-combinable",
  isCompound: "tax-rate-compound",
  isActive: "tax-rate-active",
};

function RateForm({ rate, country, regions, config }: {
  rate: TaxRateRecord | null;
  country: TaxRegionRecord;
  regions: TaxRegionRecord[];
  config: TaxConfigurationPayload;
}) {
  const t = useMessages(taxesMessages);
  const common = useMessages(settingsMessages);
  const fieldErrors = useMessages(fieldErrorMessages);
  const refresh = useRefreshTaxes();
  const queryClient = useQueryClient();
  const failWrite = useWriteFailure();
  const groupName = useGroupName();
  const regionName = useRegionName();
  const { draft, setDraft, base, entry } = useRecordDraft(rate, {
    toDraft: (from): RateDraft => ({
      name: from?.name ?? "",
      percent: from ? basisPointsToPercent(from.rateBps) : "",
      taxClassId: from?.taxClass.id ?? config.settings.defaultTaxClassId ?? config.classes[0]?.id ?? "",
      taxRegionId: from?.taxRegionId ?? country.id,
      combinable: from?.combinable ?? false,
      priority: String(from?.priority ?? 0),
      isCompound: from?.isCompound ?? false,
      isActive: from?.isActive ?? true,
    }),
    revisionOf: (from) => from.revision,
    latest: async () => (await queryClient.fetchQuery({ ...taxConfigurationQueryOptions(), staleTime: 0 })).rates.find((other) => other.id === rate?.id),
    send: async (next, from, changed) => {
      const body = ({ taxRegionId, name, percent, priority, isCompound, combinable, isActive }: RateDraft) => ({
        taxRegionId,
        name: name.trim(),
        rateBps: percentToBasisPoints(percent)!,
        priority: Number(priority),
        isCompound,
        // The country has nothing larger to add to.
        combinable: taxRegionId === country.id ? false : combinable,
        isActive,
      });
      await (from
        ? apiData(patchApiV1AdminResourcesTaxRatesById({
          path: { id: from.id },
          body: { ...changed((draft) => ({ ...body(draft), taxClassId: draft.taxClassId })), expectedRevision: from.revision },
        }))
        // The first rate starts the group it belongs to, in the same step.
        : apiData(postApiV1AdminResourcesTaxRates({ body: { ...body(next), ...(next.taxClassId ? { taxClassId: next.taxClassId } : { newTaxClassName: t("standardGroupName") }) } })));
      await refresh();
    },
    fields: (path) => RATE_FIELDS[path],
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const set = <K extends keyof RateDraft>(key: K, value: RateDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  const rateBps = percentToBasisPoints(draft.percent);
  const priority = /^\d{1,4}$/.test(draft.priority) && Number(draft.priority) <= 1000 ? Number(draft.priority) : null;
  const roles = getRequiredTaxRateRoles(config, rate);
  const breaksCoverage = roles.length > 0 && (!draft.isActive || draft.taxClassId !== rate?.taxClass.id);
  const onlyRateNote = roles.length === 2 ? t("onlyRateBoth") : roles[0] === "delivery" ? t("onlyRateDelivery") : t("onlyRateProducts");
  const inCountry = draft.taxRegionId === country.id;

  const remove = useCommand({
    mutationFn: () =>
      apiData(deleteApiV1AdminResourcesTaxRatesById({ path: { id: base!.id }, query: { expectedRevision: base!.revision } })),
    onSuccess: async () => {
      toast.success(t("rateDeleted"));
      await refresh();
    },
    onError: (error) => failWrite(error),
    onSettled: () => setConfirmDelete(false),
  });
  useSaveBar({
    ...entry,
    problems: problemsAt({
      "tax-rate-name": !draft.name.trim() && fieldErrors("required"),
      "tax-rate-percent": rateBps === null && t("percentInvalid"),
      "tax-rate-order": priority === null && t("orderInvalid"),
      // The one rate a taxed group has: turned off or moved, products would sell untaxed.
      [draft.isActive ? "tax-rate-group" : "tax-rate-active"]: breaksCoverage && onlyRateNote,
    }),
  });

  return (
    <>
      <FieldRow>
        <SettingsField id="tax-rate-name" label={t("rateName")}>
          <Input id="tax-rate-name" maxLength={120} value={draft.name} onChange={(event) => set("name", event.target.value)} />
        </SettingsField>
        <SettingsField
          id="tax-rate-percent"
          label={t("ratePercent")}
        >
          <NumberTextInput
            id="tax-rate-percent"
            suffix="%"
            value={draft.percent}
            placeholder="15"
            aria-describedby="tax-rate-percent-note"
            onValueChange={(percent) => set("percent", percent)}
          />
        </SettingsField>
      </FieldRow>
      {/* The first rate needs no group: it starts the Standard one, which every product then uses. */}
      {config.classes.length > 0 ? (
        <SettingsField id="tax-rate-group" label={t("rateGroup")}>
          <SearchableSelect
            id="tax-rate-group"
            value={draft.taxClassId}
            onValueChange={(value) => set("taxClassId", value)}
            options={config.classes.map((group) => ({ value: group.id, label: groupName(group) }))}
            placeholder={t("chooseGroup")}
            ariaLabel={t("rateGroup")}
            triggerClassName="w-full"
          />
        </SettingsField>
      ) : null}
      <SettingsField id="tax-rate-region" label={t("appliesIn")}>
        <SearchableSelect
          id="tax-rate-region"
          value={draft.taxRegionId}
          onValueChange={(value) => set("taxRegionId", value)}
          options={[
            { value: country.id, label: t("wholeCountry", { country: countryName(country.countryCode) }) },
            ...regions.map((region) => ({ value: region.id, label: regionName(region) })),
          ]}
          ariaLabel={t("appliesIn")}
          triggerClassName="w-full"
        />
      </SettingsField>
      {inCountry ? null : (
        <CheckRow id="tax-rate-combinable" label={t("combinable")} help={t("combinableHelp")} checked={draft.combinable} onCheckedChange={(on) => set("combinable", on)} />
      )}
      <SettingsField
        id="tax-rate-order"
        label={t("order")}
        help={t("orderHelp")}
      >
        <NumberTextInput
          id="tax-rate-order"
          integer
          className="sm:w-32"
          value={draft.priority}
          aria-describedby="tax-rate-order-note"
          onValueChange={(priority) => set("priority", priority)}
        />
      </SettingsField>
      <CheckRow id="tax-rate-compound" label={t("compound")} checked={draft.isCompound} onCheckedChange={(on) => set("isCompound", on)} />
      <CheckRow id="tax-rate-active" label={t("active")} checked={draft.isActive} onCheckedChange={(on) => set("isActive", on)} />
      {roles.length > 0 && !breaksCoverage ? <p className="text-body text-muted-foreground">{onlyRateNote}</p> : null}
      {rate ? (
        <>
          <Button type="button" variant="ghost" disabled={roles.length > 0} onClick={() => setConfirmDelete(true)}>
            {t("deleteRate")}
          </Button>
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={common("deleteNamed", { name: rate.name })}
            description={t("deleteConfirm", { name: rate.name })}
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

// ── Regions of the country ──────────────────────────────────────────────

type RegionKind = "admin_area" | "postal_prefix" | "city" | "zone" | "area";

function RegionForm({ country, regions }: { country: TaxRegionRecord; regions: TaxRegionRecord[] }) {
  const t = useMessages(taxesMessages);
  const refresh = useRefreshTaxes();
  const saveFailure = useSaveFailure();
  const bd = country.countryCode === BD;
  const rules = useQuery({ ...addressRulesQueryOptions(country.countryCode), enabled: !bd });
  const areas = (rules.data?.adminAreas ?? []).filter((area) => !regions.some((region) => region.adminArea === area.code));
  const kinds: RegionKind[] = bd ? ["city", "zone", "area"] : areas.length > 0 ? ["admin_area", "postal_prefix"] : ["postal_prefix"];
  const [kind, setKind] = useState<RegionKind>(kinds[0]!);
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const prefix = kind === "postal_prefix" ? normalizePostalPrefix(value) : null;
  const ready = kind === "postal_prefix" ? prefix !== null : value !== "";
  const create = useCommand({
    mutationFn: () => apiData(postApiV1AdminResourcesTaxRegions({
      body: {
        countryCode: country.countryCode,
        ...(kind === "admin_area" ? { adminArea: value } : kind === "postal_prefix" ? { postalPrefix: prefix } : { placeId: value }),
      },
    })),
    onSuccess: refresh,
  });
  useSaveBar({
    fields: { region: "tax-region-value" },
    dirty: value !== "",
    saving: create.isPending,
    problems: problemsAt({ "tax-region-value": !ready && t("postalInvalid") }),
    save: () => create.mutateAsync().catch(saveFailure),
    discard: () => setValue(""),
  });
  const kindLabel = (each: RegionKind) => each === "admin_area" ? t("adminArea") : each === "postal_prefix" ? t("postalCodes") : t(each);
  return (
    <>
      {kinds.length > 1 ? (
        <SettingsField id="tax-region-kind" label={t("regionKind")}>
          <SearchableSelect
            id="tax-region-kind"
            value={kind}
            onValueChange={(next) => {
              setKind(next as RegionKind);
              setValue("");
              setLabel("");
            }}
            options={kinds.map((each) => ({ value: each, label: kindLabel(each) }))}
            ariaLabel={t("regionKind")}
            triggerClassName="w-full"
          />
        </SettingsField>
      ) : null}
      {kind === "postal_prefix" ? (
        <SettingsField
          id="tax-region-value"
          label={t("postalPrefix")}
          help={t("postalPrefixHelp")}
        >
          <Input id="tax-region-value" maxLength={20} value={value} aria-describedby="tax-region-value-note" onChange={(event) => setValue(event.target.value)} />
        </SettingsField>
      ) : kind === "admin_area" ? (
        <SettingsField id="tax-region-value" label={t("adminArea")}>
          <SearchableSelect
            id="tax-region-value"
            value={value}
            onValueChange={setValue}
            options={areas.map((area) => ({ value: area.code, label: area.name, keywords: [area.code] }))}
            placeholder={t("chooseAdminArea")}
            searchPlaceholder={t("searchPlaces")}
            emptyMessage={t("noMatches")}
            ariaLabel={t("adminArea")}
            triggerClassName="w-full"
          />
        </SettingsField>
      ) : (
        <SettingsField id="tax-region-value" label={t(kind)}>
          {/* Every active place of this type, searched on the server; its parents tell same-named places apart. */}
          <SearchableSelect
            id="tax-region-value"
            value={value}
            selectedLabel={label || undefined}
            load={deliveryLocationLoader({ type: kind })}
            queryKey={[...queryKeys.settings.deliveryLocations(), "picker", kind, null, false]}
            onValueChange={(next, option) => {
              setValue(next);
              setLabel(option?.label ?? "");
            }}
            placeholder={t("choosePlace")}
            searchPlaceholder={t("searchPlaces")}
            emptyMessage={t("noMatches")}
            ariaLabel={t(kind)}
            required
            triggerClassName="w-full"
          />
        </SettingsField>
      )}
    </>
  );
}

function RemoveRegion({ region, label, onRemoved }: { region: TaxRegionRecord; label: string; onRemoved?: () => Promise<unknown> }) {
  const t = useMessages(taxesMessages);
  const common = useMessages(settingsMessages);
  const refresh = useRefreshTaxes();
  const failWrite = useWriteFailure();
  const [confirming, setConfirming] = useState(false);
  const country = region.kind === "country";
  const remove = useCommand({
    mutationFn: () => apiData(deleteApiV1AdminResourcesTaxRegionsById({ path: { id: region.id }, query: { expectedRevision: region.revision } })),
    onSuccess: async () => {
      toast.success(t("removed"));
      setConfirming(false);
      await (onRemoved ? onRemoved() : refresh());
    },
    onError: (error) => failWrite(error, t("removeFailed")),
  });
  const title = country ? t("removeCountry", { country: label }) : t("removeRegion", { name: label });
  return (
    <>
      <Button
        type="button"
        variant={country ? "destructive" : "ghost"}
        size={country ? "default" : "sm"}
        aria-label={country ? undefined : title}
        onClick={() => setConfirming(true)}
      >
        {country ? title : t("remove")}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={title}
        description={country ? t("removeCountryBody") : t("removeRegionBody")}
        confirmLabel={t("remove")}
        cancelLabel={common("cancel")}
        isLoading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </>
  );
}

// ── The page ────────────────────────────────────────────────────────────

export function TaxRegionPage({ regionId }: { regionId: string }) {
  const t = useMessages(taxesMessages);
  const nav = useMessages(settingsNavMessages);
  const canEdit = useCanManageTaxes();
  const navigate = useNavigate();
  const services = useTaxServices();
  const regionName = useRegionName();
  const groupName = useGroupName();
  const refresh = useRefreshTaxes();
  const configuration = useQuery(taxConfigurationQueryOptions());
  const back = { to: "/admin/settings/taxes" as const, label: nav("taxes") };

  if (configuration.isError) {
    return (
      <SettingsPage page="taxes" back={back} title={nav("taxes")}>
        <SettingsLoadFailure title={t("loadRegions")} onRetry={configuration.refetch} />
      </SettingsPage>
    );
  }
  if (!configuration.data) {
    return (
      <SettingsPage page="taxes" back={back} title={nav("taxes")}>
        <SettingsCardLoading />
      </SettingsPage>
    );
  }
  const config = configuration.data;
  const region = config.regions.find((each) => each.id === regionId);
  if (!region) {
    return (
      <SettingsPage page="taxes" back={back} title={nav("taxes")}>
        <SettingsCard description={t("regionNotFound")} />
      </SettingsPage>
    );
  }
  const subRegions = config.regions.filter((each) => each.countryCode === region.countryCode && each.id !== region.id);
  const rates = config.rates.filter((rate) => rate.taxRegionId === region.id || subRegions.some((each) => each.id === rate.taxRegionId));
  const country = countryName(region.countryCode);
  const providerId = region.providerId ?? config.settings.providerId;
  const appProvider = providerId !== SYSTEM_TAX_PROVIDER_ID;
  const regionOf = (id: string) => (id === region.id ? null : subRegions.find((each) => each.id === id) ?? null);
  return (
    <SettingsPage page="taxes" back={back} title={country} readOnly={!canEdit}>
      <ServiceCard key={region.id} region={region} config={config} />

      <SettingsCard
        title={t("ratesTitle")}
        description={appProvider
          ? t("appCalculates", { name: services.name(providerId), country })
          : rates.length ? t("ratesDescription", { country }) : t("noRates")}
        action={
          <SettingsDialog
            title={t("addRate")}
            trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addRate")}</Button>}
          >
            <RateForm rate={null} country={region} regions={subRegions} config={config} />
          </SettingsDialog>
        }
        rows={rates.length ? rates.map((rate) => {
          const where = regionOf(rate.taxRegionId);
          return (
            <SettingsDialog
              key={rate.id}
              title={t("editRate", { name: rate.name })}
              trigger={
                <SettingsRow
                  disabled={!canEdit}
                  label={
                    <span className="flex items-center gap-2">
                      {rate.name}
                      {rate.isActive ? null : <StatusBadge status="inactive">{t("inactive")}</StatusBadge>}
                    </span>
                  }
                  value={t("rateSummary", {
                    percent: basisPointsToPercent(rate.rateBps),
                    where: where ? regionName(where) : t("wholeCountry", { country }),
                    group: config.classes.find((group) => group.id === rate.taxClass.id)
                      ? groupName(config.classes.find((group) => group.id === rate.taxClass.id)!)
                      : t("unknownGroup"),
                  })}
                />
              }
            >
              <RateForm rate={rate} country={region} regions={subRegions} config={config} />
            </SettingsDialog>
          );
        }) : null}
      />

      <SettingsCard
        title={t("subRegionsTitle")}
        description={subRegions.length ? t(region.countryCode === BD ? "subRegionsBd" : "subRegionsOther") : t("noSubRegions")}
        action={
          <SettingsDialog
            title={t("addRegion")}
            trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addRegion")}</Button>}
          >
            <RegionForm country={region} regions={subRegions} />
          </SettingsDialog>
        }
        rows={subRegions.length ? subRegions.map((each) => (
          <div key={each.id} className="flex min-h-14 items-center gap-3 border-t border-border px-4 py-3 first:border-t-0">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium">{regionName(each)}</span>
              <span className="block text-body text-muted-foreground">{t("groupRateCount", { count: each.rates.length })}</span>
            </span>
            {canEdit ? <RemoveRegion region={each} label={regionName(each)} /> : null}
          </div>
        )) : null}
      />

      {canEdit ? (
        <div>
          <RemoveRegion
            region={region}
            label={country}
            onRemoved={async () => {
              await navigate({ to: "/admin/settings/taxes", search: {}, ignoreBlocker: true });
              await refresh();
            }}
          />
        </div>
      ) : null}
    </SettingsPage>
  );
}
