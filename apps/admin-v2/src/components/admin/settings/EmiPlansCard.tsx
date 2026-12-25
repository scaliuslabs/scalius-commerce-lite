import { nanoid } from "nanoid";
import { Plus, Trash2 } from "lucide-react";
import { getApiV1AdminSettingsEmi, putApiV1AdminSettingsEmi } from "@scalius/api-client/sdk";
import { EMI_MAX_MONTHS, EMI_MAX_PLANS, EMI_MIN_MONTHS } from "@scalius/shared/emi-limits";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { SectionEmpty } from "~/components/admin/states/EmptyState";
import { NumberInput, PercentInput } from "~/components/ui/number-input";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { useCurrency } from "~/hooks/use-currency";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData, type ApiResult } from "~/lib/api";
import { emiSettingsQuery } from "~/lib/api-query-options/emi";
import { useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { emiMessages } from "~/i18n/settings-emi";
import { SettingsCard, SettingsCardLoading, SettingsField } from "./SettingsPage";
import { SettingsCheckbox } from "./SettingsCheckbox";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { problemsAt } from "~/components/admin/shared/SaveBar";

type EmiDocument = ApiResult<typeof getApiV1AdminSettingsEmi>;
type EmiValues = Omit<EmiDocument, "revision">;
type Plan = EmiValues["plans"][number];


/** Why each plan can't be saved yet, at the field to fix. */
function emiPlanProblems(values: EmiValues, t: (key: "planProvider" | "planMonths" | "planFee" | "planMin", vars: { row: number }) => string) {
  return problemsAt(Object.assign({}, ...values.plans.map((plan, index) => {
    const row = index + 1;
    return {
      [`emi-${plan.id}-provider`]: !plan.provider.trim() && t("planProvider", { row }),
      [`emi-${plan.id}-months`]: (!Number.isInteger(plan.months) || plan.months < EMI_MIN_MONTHS || plan.months > EMI_MAX_MONTHS) && t("planMonths", { row }),
      [`emi-${plan.id}-fee`]: (!Number.isFinite(plan.feePercentage) || plan.feePercentage < 0 || plan.feePercentage > 50) && t("planFee", { row }),
      [`emi-${plan.id}-min`]: (!Number.isFinite(plan.minAmount) || plan.minAmount < 0) && t("planMin", { row }),
    };
  })));
}

/**
 * "EMI on card payment": the bank plans whose lowest monthly amount product
 * pages show. Off by default and informational only; checkout takes no EMI.
 */
export function EmiPlansCard() {
  const t = useMessages(emiMessages);
  const common = useMessages(settingsMessages);
  const { code } = useCurrency();
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
  const { values, setValue, isLoaded, isLoadError, refetch } = useSettingsForm<EmiValues, EmiDocument>({
    label: t("title"),
    queryKey: emiSettingsQuery.queryKey,
    fetchFn: emiSettingsQuery.queryFn,
    saveFn: (draft, expectedRevision) => apiData(putApiV1AdminSettingsEmi({
      body: {
        enabled: draft.enabled,
        plans: draft.plans.map((plan) => ({ ...plan, provider: plan.provider.trim() })),
        expectedRevision,
      },
    })),
    resolveSavedValues: (saved) => saved,
    defaultValues: { enabled: false, plans: [] },
    errorMessage: common("saveFailed"),
    canEdit,
    problems: (draft) => emiPlanProblems(draft, t),
  });
  if (isLoadError) return <SettingsLoadFailure title={t("loadFailed")} onRetry={refetch} />;
  if (!isLoaded) return <SettingsCardLoading />;

  const update = (id: string, patch: Partial<Plan>) =>
    setValue("plans", values.plans.map((plan) => (plan.id === id ? { ...plan, ...patch } : plan)));

  return (
    <SettingsCard id="emiPlans" title={t("title")} description={t("description")}>
      <SettingsCheckbox
        id="emi-enabled"
        label={t("enabled")}
        help={t("enabledHelp")}
        checked={values.enabled}
        disabled={!canEdit}
        onCheckedChange={(on) => setValue("enabled", on)}
      />
      <div className="space-y-3 border-t border-border pt-4">
        {values.plans.length === 0 ? <SectionEmpty>{t("noPlans")}</SectionEmpty> : (
          <ul className="divide-y rounded-lg border">
            {values.plans.map((plan, index) => {
              const idFor = (field: string) => `emi-${plan.id}-${field}`;
              return (
                <li key={plan.id} className="grid gap-3 p-3 sm:grid-cols-12">
                  <div className="sm:col-span-4"><SettingsField id={idFor("provider")} label={t("provider")}>
                    <Input
                      id={idFor("provider")}
                      maxLength={60}
                      placeholder={t("providerPlaceholder")}
                      value={plan.provider}
                      disabled={!canEdit}
                      onChange={(event) => update(plan.id, { provider: event.target.value })}
                    />
                  </SettingsField></div>
                  <div className="sm:col-span-2"><SettingsField id={idFor("months")} label={t("months")}>
                    <NumberInput id={idFor("months")} integer value={plan.months} disabled={!canEdit} onValueChange={(months) => update(plan.id, { months: months ?? Number.NaN })} />
                  </SettingsField></div>
                  <div className="sm:col-span-2"><SettingsField id={idFor("fee")} label={t("fee")}>
                    <PercentInput id={idFor("fee")} value={plan.feePercentage} disabled={!canEdit} onValueChange={(fee) => update(plan.id, { feePercentage: fee ?? 0 })} />
                  </SettingsField></div>
                  <div className="sm:col-span-3"><SettingsField id={idFor("min")} label={t("minAmount")}>
                    <MoneyInput id={idFor("min")} currencyCode={code} value={plan.minAmount} disabled={!canEdit} onValueChange={(minAmount) => update(plan.id, { minAmount: minAmount ?? 0 })} />
                  </SettingsField></div>
                  <div className="flex items-end justify-end sm:col-span-1">
                    {canEdit ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("removePlan", { row: index + 1 })}
                        onClick={() => setValue("plans", values.plans.filter((item) => item.id !== plan.id))}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {canEdit && values.plans.length < EMI_MAX_PLANS ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => setValue("plans", [
              ...values.plans,
              { id: `plan-${nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, "x")}`, provider: "", months: 6, feePercentage: 0, minAmount: 5000 },
            ])}
          >
            <Plus className="h-4 w-4" />
            {t("addPlan")}
          </Button>
        ) : null}
      </div>
    </SettingsCard>
  );
}
