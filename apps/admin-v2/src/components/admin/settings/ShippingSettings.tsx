import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminSettingsDeliveryProvidersById,
  putApiV1AdminSettingsDeliveryProviders,
} from "@scalius/api-client/sdk";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useHasPermission } from "~/contexts/PermissionContext";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { apiData } from "~/lib/api";
import type { DeliveryProviderRecord } from "~/lib/api-query-options/delivery";
import type { DeliveryProviderReadiness } from "../delivery-providers/provider-readiness";
import { appProvidersQuery, type AppProvider } from "~/lib/api-query-options/app-providers";
import { areaCountsQuery, couriersQuery, platformQuery } from "~/lib/api-query-options/settings-screens";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { getStoreRegion, useStoreDefaultsVersion } from "~/lib/store-time-zone";
import { settingsMessages } from "~/i18n/settings";
import { shippingMessages } from "~/i18n/settings-shipping";
import { resolveProviderReadiness } from "../delivery-providers/provider-readiness";
import { AppIcon } from "../apps/AppIcon";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import { AppProviderStatus } from "./AppProviderStatus";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsDialog, SettingsField, SettingsRow, SettingsCardLoading } from "./SettingsPage";
import { SwitchedOffServices } from "./SwitchedOffServices";
import { SettingsCheckbox } from "./SettingsCheckbox";
import { FieldRow } from "~/components/ui/field";
import { sameFormValue } from "~/lib/form-values";
import { useCommand } from "~/lib/use-command";
import { copyText } from "~/lib/copy-text";

function refreshCheckout(queryClient: ReturnType<typeof useQueryClient>, key: readonly unknown[]) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: key }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutReadiness() }),
  ]);
}

// ── Delivery areas summary ─────────────────────────────────────────────

export function DeliveryAreasCard() {
  const t = useMessages(shippingMessages);
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW);
  const { data, isError, refetch } = useQuery({ ...areaCountsQuery, enabled: canView });
  useStoreDefaultsVersion();
  if (!canView) return null;
  if (isError) return <SettingsLoadFailure title={t("loadAreas")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  // Cities, thanas and areas are Bangladesh's: another country's store has none to manage.
  const bangladesh = getStoreRegion() === "BD";
  if (!bangladesh && data.cities + data.zones + data.areas === 0) return null;
  return (
    <SettingsCard id="deliveryAreas"
      title={t("areasTitle")}
      description={t(bangladesh ? "areasDescription" : "areasDescriptionGlobal")}
      action={
        <Button asChild variant="outline" size="sm">
          <Link to="/admin/settings/shipping/areas">{t("manage")}</Link>
        </Button>
      }
    >
      <p className="text-body">{t(bangladesh ? "areasSummary" : "areasSummaryGlobal", data)}</p>
    </SettingsCard>
  );
}

// ── Couriers (delivery providers) ──────────────────────────────────────
// Every courier is an app's (`<plugin id>:<provider id>`: Pathao and
// Steadfast are the Bangladesh pack's). Its keys live in the app's settings;
// its readiness, mark and connection test come from GET/POST
// /admin/settings/providers. A row saved before the pack (`pathao`) shows the
// pack's reason until the pack is activated, which repoints it.

type ShippingCopy = ReturnType<typeof useMessages<keyof typeof shippingMessages.en>>;

/** Why an app courier can't book, in the merchant's language. */
function appCourierBlockedReason(t: ShippingCopy, app: AppProvider): string {
  const vars = { app: app.appName };
  if (app.readiness.credentialErrors.length > 0) return t("appCourierUnreadable", vars);
  // What is missing is listed by its label under the courier's own setup.
  if (app.readiness.missingFields.length > 0) return t("appCourierMissing", vars);
  return t("appCourierInactive", vars);
}

function CopyField({ id, label, value }: { id: string; label: string; value: string }) {
  const t = useMessages(shippingMessages);
  const [copied, setCopied] = useState(false);
  return (
    <SettingsField id={id} label={label}>
      <div className="flex gap-2">
        <Input id={id} readOnly value={value} />
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            void copyText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }, () => toast.error(t("copyFailed")))}
        >
          {copied ? t("copied") : t("copy")}
        </Button>
      </div>
    </SettingsField>
  );
}

/** The app couriers this screen can offer, readable only with the courier permissions. */
function useAppCouriers(): AppProvider[] {
  const { canView } = useProviderPortAccess("courier");
  return useQuery({ ...appProvidersQuery("courier"), enabled: canView }).data ?? [];
}

function CourierForm({ courier }: { courier: DeliveryProviderRecord | null }) {
  const t = useMessages(shippingMessages);
  const common = useMessages(settingsMessages);
  const queryClient = useQueryClient();
  const apiUrl = useQuery(platformQuery).data?.apiUrl ?? "";
  const appCouriers = useAppCouriers();
  const [id] = useState(() => courier?.id ?? crypto.randomUUID());
  const saved = { name: courier?.name ?? null, type: courier?.type ?? null, isActive: courier?.isActive ?? false };
  const [edits, setEdits] = useState(saved);
  const type = edits.type ?? appCouriers[0]?.id ?? "";
  // Until the merchant names it, a courier carries its own name.
  const draft = { id, type, name: edits.name ?? appCouriers.find((provider) => provider.id === type)?.name ?? "", isActive: edits.isActive };
  const setDraft = (patch: Partial<typeof edits>) => setEdits((current) => ({ ...current, ...patch }));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const app = appCouriers.find((provider) => provider.id === draft.type) ?? null;
  // A courier app is ready when the app says so; a saved one without the app's answer keeps the server's verdict.
  const blocked = app
    ? !app.readiness.usable
    : (courier?.type === draft.type ? courier.readiness?.activationBlockers?.length ?? 0 : 1) > 0;
  const courierLabel = app?.name ?? courier?.courierName ?? draft.type;
  // With no courier chosen there is nothing to name; the ones to turn on are listed above.
  const blockedReason = blocked && draft.type ? (app ? appCourierBlockedReason(t, app) : t("appCourierInactive", { app: courierLabel })) : undefined;
  const refresh = () => refreshCheckout(queryClient, queryKeys.settings.deliveryProviders());
  const save = useCommand({
    // A courier's row carries no keys: the app's settings hold them.
    mutationFn: () => apiData(putApiV1AdminSettingsDeliveryProviders({
      body: { id: draft.id, name: draft.name.trim(), type: draft.type, isActive: draft.isActive },
    })),
    onSuccess: refresh,
  });
  const remove = useCommand({
    mutationFn: () => apiData(deleteApiV1AdminSettingsDeliveryProvidersById({ path: { id: draft.id } })),
    onSuccess: async () => {
      toast.success(t("courierDeleted"));
      await refresh();
    },
    onError: () => toast.error(common("saveFailed")),
  });
  useSaveBar({
    fields: { name: "courier-name", type: "courier-type", isActive: "courier-active" },
    dirty: !sameFormValue(edits, saved),
    ready: !courier && draft.type !== "",
    saving: save.isPending,
    problems: problemsAt({
      "courier-type": !draft.type && t("courierTypeRequired"),
      // Before a courier is chosen there is no name to ask for.
      "courier-name": draft.type && !draft.name.trim() && t("courierNameRequired"),
      // Fail closed: a courier can't be switched on until its app can book.
      "courier-active": draft.isActive && blockedReason,
    }),
    save: () => save.mutateAsync(),
    discard: () => setEdits(saved),
  });
  const typeOptions = [
    ...appCouriers.map((provider) => ({ value: provider.id, label: provider.name, description: provider.appName })),
    // A saved courier whose app this screen can't list still names itself.
    ...(courier && !appCouriers.some((provider) => provider.id === courier.type) ? [{ value: courier.type, label: courier.courierName }] : []),
  ];

  return (
    <>
      <FieldRow>
        <SettingsField id="courier-name" label={t("courierName")}>
          <Input id="courier-name" value={draft.name} placeholder={courierLabel} onChange={(event) => setDraft({ name: event.target.value })} />
        </SettingsField>
        <SettingsField id="courier-type" label={t("courierType")} help={typeOptions.length === 0 ? t("noCourierApps") : undefined}>
          <SearchableSelect
            id="courier-type"
            value={draft.type}
            disabled={Boolean(courier)}
            onValueChange={(type) => setDraft({ type })}
            triggerClassName="w-full"
            options={typeOptions}
          />
        </SettingsField>
      </FieldRow>
      {courier ? null : <SwitchedOffServices kind="courier" onTurnedOn={(type) => setDraft({ type })} />}
      <SettingsCheckbox
        id="courier-active"
        label={t("courierOn")}
        help={blockedReason}
        checked={draft.isActive}
        disabled={!draft.isActive && blocked}
        onCheckedChange={(isActive) => setDraft({ isActive })}
      />
      {app ? <AppCourierFields app={app} apiUrl={apiUrl} courierLabel={courierLabel} onTested={refresh} /> : null}
      {courier ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
          <>
            <Button type="button" variant="ghost" onClick={() => setConfirmDelete(true)}>
              {t("deleteCourier")}
            </Button>
            <ConfirmDialog
              open={confirmDelete}
              onOpenChange={setConfirmDelete}
              title={common("deleteNamed", { name: courier.name })}
              description={t("deleteCourierConfirm", { name: courier.name })}
              confirmLabel={common("delete")}
              cancelLabel={common("cancel")}
              isLoading={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          </>
        </div>
      ) : null}
    </>
  );
}

/**
 * A courier app's keys: the shared app-provider status (Ready only after a
 * passing test with its current keys; a failed test and its answer kept
 * across reloads), its setup and connection test, and its update link.
 */
function AppCourierFields({ app, apiUrl, courierLabel, onTested }: { app: AppProvider; apiUrl: string; courierLabel: string; onTested: () => Promise<unknown> }) {
  const t = useMessages(shippingMessages);
  return (
    <>
      <div className="space-y-3 border-t border-border pt-4">
        <p className="text-body text-muted-foreground">{t("appCourierSetup")}</p>
        <AppProviderStatus provider={app} onTested={onTested} />
      </div>
      {app.operations.includes("verifyWebhook") ? (
        <div className="space-y-3 border-t border-border pt-4">
          <p className="text-body font-medium">{t("updatesTitle")}</p>
          <p className="text-body text-muted-foreground">{t("appCourierUpdatesHelp", { courier: courierLabel, app: app.appName })}</p>
          {apiUrl ? <CopyField id="courier-webhook-url" label={t("updatesUrl")} value={`${apiUrl}/api/v1/webhooks/couriers/${app.id}`} /> : null}
        </div>
      ) : null}
    </>
  );
}

/**
 * A courier's state in one word, from the server's readiness: "Ready" only
 * when it can book and its last connection test (where its app offers one)
 * passed with the current keys. A failed test and an untested setup stay
 * distinct after a reload: the app keeps the outcome.
 */
function courierRowState(
  readiness: Pick<DeliveryProviderReadiness, "canCreateShipment" | "connection">,
  isActive: boolean,
): "courierReady" | "courierOff" | "courierNeedsSetup" | "courierTestFailed" | "courierUntested" {
  if (!readiness.canCreateShipment) return isActive ? "courierNeedsSetup" : "courierOff";
  const status = readiness.connection?.status ?? "untested";
  if (status === "failed") return "courierTestFailed";
  return status === "untested" ? "courierUntested" : "courierReady";
}

export function CouriersCard() {
  const t = useMessages(shippingMessages);
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_VIEW);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT);
  const { data, isError, refetch } = useQuery({ ...couriersQuery, enabled: canView });
  const appCouriers = useAppCouriers();
  if (!canView) return null;
  if (isError) return <SettingsLoadFailure title={t("loadCouriers")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  return (
    <SettingsCard id="couriers"
      title={t("couriersTitle")}
      description={data.length ? t("couriersDescription") : t("noCouriers")}
      action={
        <SettingsDialog title={t("addCourier")} trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addCourier")}</Button>}>
          <CourierForm courier={null} />
        </SettingsDialog>
      }
      rows={data.length === 0 ? undefined : data.map((courier) => {
        const readiness = resolveProviderReadiness(courier);
        return (
          <SettingsDialog key={courier.id} title={courier.name} trigger={
            <SettingsRow
              disabled={!canEdit}
              label={
                <span className="flex items-center gap-2">
                  {/* The courier's own mark, from its app's listing. */}
                  <AppIcon src={appCouriers.find((provider) => provider.id === courier.type)?.icon} size="sm" />
                  {courier.name}
                </span>
              }
              value={t(courierRowState(readiness, courier.isActive))}
            />
          }>
            <CourierForm courier={courier} />
          </SettingsDialog>
        );
      })}
    />
  );
}
