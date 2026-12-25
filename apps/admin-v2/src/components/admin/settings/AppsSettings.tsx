import { useEffect, useState, type ReactNode } from "react";
import { snippetProblems } from "@scalius/shared/store-scripts";
import { analyticsScriptConsentCategory, SCRIPT_CONSENT_TYPES, scriptNeedsConsentType, type ScriptConsentType } from "@scalius/shared/tracking-consent";
import { providerLabel } from "~/i18n/provider-copy";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { Code2, Loader2, ShieldCheck } from "lucide-react";
import {
  deleteApiV1AdminAnalyticsById,
  deleteApiV1AdminAnalyticsByIdPermanent,
  deleteApiV1AdminFraudCheckerById,
  getApiV1AdminAnalytics,
  getApiV1AdminAnalyticsByIdSource,
  getApiV1AdminSettingsMetaConversionsLogs,
  postApiV1AdminAnalytics,
  postApiV1AdminAnalyticsByIdToggle,
  postApiV1AdminAuthScannerLink,
  postApiV1AdminFraudChecker,
  postApiV1AdminSettingsMetaConversions,
  putApiV1AdminAnalyticsById,
  putApiV1AdminFraudChecker,
} from "@scalius/api-client/sdk";
import { readQuotedHtmlAttribute } from "@scalius/shared/html-attributes";
import { SCANNER_TOKEN_TTL_SECONDS } from "@scalius/shared/scanner-auth";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField, ReadOnlyValue } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { SecretInput } from "~/components/admin/shared/SecretInput";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Textarea } from "~/components/ui/textarea";
import { usePermissions } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { analyticsScriptTypes, type AnalyticsScriptType } from "~/lib/analytics-script-types";
import { apiData, type ApiResult } from "~/lib/api";
import {
  fraudCheckerProvidersQueryOptions,
  type FraudCheckerProvider,
} from "~/lib/api-query-options/fraud-checker";
import {
  appProvidersQuery,
  metaQuery,
  trackingQuery,
  type AppProvider,
} from "~/lib/api-query-options/settings-screens";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { analyticsFormSchema } from "~/lib/form-schemas";
import { queryKeys } from "~/lib/query-keys";
import { formatDateTime, useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { appsMessages } from "~/i18n/settings-apps";
import { appProvidersMessages } from "~/i18n/settings-app-providers";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { AppProviderStatus } from "./AppProviderStatus";
import { useSaveBar } from "../shared/SaveBar";
import { OfficialProviderMark, type ProviderMarkId } from "./provider-marks";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsDialog, SettingsField, SettingsRow } from "./SettingsPage";
import { SwitchedOffServices, useSwitchedOffServices } from "./SwitchedOffServices";
import { sameFormValue } from "~/lib/form-values";
import { useCommand } from "~/lib/use-command";

/** Saved secrets come back masked; sending the mask back keeps them. */
const MASKED_VALUE = "••••••••••••";

function Mark({ provider, fallback }: { provider?: ProviderMarkId; fallback: ReactNode }) {
  return provider ? (
    <OfficialProviderMark provider={provider} size="sm" />
  ) : (
    <span className="grid size-6 shrink-0 place-items-center text-muted-foreground" aria-hidden="true">
      {fallback}
    </span>
  );
}

function MarkLabel({ mark, children }: { mark: ReactNode; children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      {mark}
      <span className="truncate">{children}</span>
    </span>
  );
}

/** Clears a masked secret on focus so the merchant types a new one. */
function secretInputProps(value: string, onChange: (value: string) => void) {
  return {
    value,
    onFocus: () => value === MASKED_VALUE && onChange(""),
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
  };
}

// ── Tracking ─────────────────────────────────────────────────────────────

export type ScriptSummary = ApiResult<typeof getApiV1AdminAnalytics>["scripts"][number];
type ScriptSource = ApiResult<typeof getApiV1AdminAnalyticsByIdSource>;
type Placement = "head" | "body_start" | "body_end";

const SCRIPT_MARKS: Partial<Record<string, ProviderMarkId>> = {
  google_analytics: "google-analytics",
  google_tag_manager: "google-tag-manager",
  facebook_pixel: "meta",
  tiktok_pixel: "tiktok",
  cloudflare_web_analytics: "cloudflare",
};
const PLACEMENTS: readonly Placement[] = ["head", "body_start", "body_end"];

/** The tags no destination card owns (`DESTINATION_SCRIPT_TYPES`): your own code and Cloudflare Web Analytics. */
const OTHER_SCRIPT_TYPES: readonly AnalyticsScriptType[] = ["custom", "cloudflare_web_analytics"];

function scriptType(type: string): AnalyticsScriptType {
  return analyticsScriptTypes.includes(type as AnalyticsScriptType) ? (type as AnalyticsScriptType) : "custom";
}

function ScriptMark({ type }: { type: string }) {
  return <Mark provider={SCRIPT_MARKS[type]} fallback={<Code2 className="size-4" />} />;
}

/** Cloudflare scripts are stored as the beacon tag; the merchant edits the token. */
function editableConfig(type: AnalyticsScriptType, config: string): string {
  if (type !== "cloudflare_web_analytics") return config;
  const beacon = readQuotedHtmlAttribute(config, "data-cf-beacon");
  try {
    const token = beacon ? (JSON.parse(beacon) as { token?: unknown }).token : undefined;
    return typeof token === "string" ? token : config;
  } catch {
    return config;
  }
}

interface ScriptDraft {
  name: string;
  type: AnalyticsScriptType;
  config: string;
  location: Placement;
  /** Custom code: what it is for; empty until the merchant says. */
  consentType: ScriptConsentType | "";
  isActive: boolean;
  allowDuplicateProvider: boolean;
}

/** What custom code can be for, in the merchant's words. */
const CONSENT_TYPE_LABELS = { necessary: "codeForStore", analytics: "codeForVisits", marketing: "codeForAds" } as const;

function ScriptForm({ script, scripts, types }: {
  script: ScriptSource | null;
  scripts: readonly ScriptSummary[];
  /** The services a new tag can be; the first is chosen. */
  types: readonly AnalyticsScriptType[];
}) {
  const t = useMessages(appsMessages);
  const common = useMessages(settingsMessages);
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const canSave = hasPermission(script ? ADMIN_PERMISSIONS.ANALYTICS_EDIT : ADMIN_PERMISSIONS.ANALYTICS_CREATE);
  const canToggle = hasPermission(ADMIN_PERMISSIONS.ANALYTICS_TOGGLE);
  const [saved] = useState<ScriptDraft>(() => {
    if (!script) {
      const type = types[0] ?? "custom";
      return {
        name: t(type),
        type,
        config: "",
        location: type === "cloudflare_web_analytics" ? "body_end" : "head",
        consentType: "",
        isActive: false,
        allowDuplicateProvider: false,
      };
    }
    const type = scriptType(script.type);
    return {
      name: script.name,
      type,
      config: editableConfig(type, script.config),
      location: PLACEMENTS.includes(script.location as Placement) ? (script.location as Placement) : "head",
      consentType: script.consentType ?? "",
      isActive: script.isActive,
      allowDuplicateProvider: false,
    };
  });
  const [draft, setDraft] = useState(saved);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const dirty = !sameFormValue(draft, saved);
  const set = <K extends keyof ScriptDraft>(key: K, value: ScriptDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const isCloudflare = draft.type === "cloudflare_web_analytics";
  const isCustom = draft.type === "custom";
  // A Meta or TikTok pixel waits as marketing whatever it is called, so there is nothing to choose.
  const isPixel = isCustom && analyticsScriptConsentCategory({ ...draft, consentType: "necessary" }) !== null;
  const consentType = isPixel ? "marketing" : draft.consentType;
  const consentTypeMissing = isCustom && consentType === "";
  // Custom code keeps its saved choice; the API decides for every named service.
  const usePartytown = isCloudflare ? false : isCustom ? (script?.usePartytown ?? true) : true;
  const parsed = analyticsFormSchema.safeParse({ ...draft, usePartytown });
  // What the storefront's page policy could not run (the API refuses it too).
  const policyProblem = isCloudflare ? undefined : snippetProblems(draft.config)[0];
  const policyError = !policyProblem
    ? null
    : policyProblem.kind === "address"
      ? t("scriptAddress", { address: policyProblem.value })
      : policyProblem.kind === "too_many_hosts"
        ? t("scriptTooManyHosts", { limit: policyProblem.limit })
        : policyProblem.kind === "too_many_scripts"
          ? t("scriptTooManyScripts", { limit: policyProblem.limit })
          : null;
  const issue = (field: "name" | "config") =>
    !parsed.success && parsed.error.issues.some((entry) => entry.path[0] === field);
  const duplicate = !script && draft.isActive && !isCustom &&
    scripts.some((other) => other.type === draft.type && other.isActive);
  const service = t(draft.type);

  const save = useCommand({
    mutationFn: (): Promise<unknown> => {
      const body = {
        name: draft.name.trim(),
        type: draft.type,
        config: draft.config.trim(),
        location: draft.location,
        consentType: isCustom && consentType ? consentType : null,
        isActive: draft.isActive,
        usePartytown,
        allowDuplicateProvider: duplicate && draft.allowDuplicateProvider,
      };
      return script
        ? apiData(putApiV1AdminAnalyticsById({
            path: { id: script.id },
            body: { ...body, id: script.id, expectedRevision: script.revision },
          }))
        : apiData(postApiV1AdminAnalytics({ body }));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all }),
  });
  const remove = useCommand({
    mutationFn: async () => {
      // Trash, then delete for good: nothing on this page restores from trash.
      const trashed = await apiData(deleteApiV1AdminAnalyticsById({
        path: { id: script!.id },
        body: { expectedRevision: script!.revision },
      }));
      await apiData(deleteApiV1AdminAnalyticsByIdPermanent({
        path: { id: script!.id },
        body: { expectedRevision: trashed.revision },
      }));
    },
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: queryKeys.analytics.detail(script!.id) });
      toast.success(t("trackingDeleted"));
      await queryClient.invalidateQueries({ queryKey: queryKeys.analytics.list() });
    },
    onError: () => {
      toast.error(t("deleteFailed"));
      void queryClient.invalidateQueries({ queryKey: queryKeys.analytics.list() });
    },
  });
  useSaveBar({
    dirty,
    saving: save.isPending,
    invalid: !canSave || !parsed.success || consentTypeMissing || policyError !== null || (duplicate && !draft.allowDuplicateProvider),
    save: () => save.mutateAsync(),
    discard: () => setDraft(saved),
  });

  const changeType = (type: AnalyticsScriptType) =>
    setDraft((current) => ({
      ...current,
      type,
      name: !current.name.trim() || current.name === t(current.type) ? t(type) : current.name,
      location: type === "cloudflare_web_analytics" ? "body_end" : "head",
    }));

  return (
    <>
      {script || types.length < 2 ? null : (
        <SettingsField id="tracking-service" label={t("service")}>
          <SearchableSelect
            id="tracking-service"
            value={draft.type}
            onValueChange={(value) => changeType(value as AnalyticsScriptType)}
            triggerClassName="w-full"
            options={types.map((type) => ({ value: type, label: t(type) }))}
          />
        </SettingsField>
      )}
      <SettingsField
        id="tracking-name"
        label={t("name")}
        help={t("nameHelp")}
        error={dirty && issue("name") ? t("nameTooShort") : null}
      >
        <Input
          id="tracking-name"
          value={draft.name}
          aria-invalid={dirty && issue("name")}
          aria-describedby="tracking-name-note"
          onChange={(event) => set("name", event.target.value)}
        />
      </SettingsField>
      <SettingsField
        id="tracking-code"
        label={isCloudflare ? t("cloudflareToken") : t("trackingCode")}
        help={isCloudflare ? t("cloudflareHelp") : isCustom ? t("customHelp") : t("codeHelp", { service })}
        error={dirty && issue("config") ? (draft.config.trim() ? t("codeSample") : t("codeRequired")) : dirty ? policyError : null}
      >
        {isCloudflare ? (
          <Input
            id="tracking-code"
            autoComplete="off"
            spellCheck={false}
            value={draft.config}
            aria-invalid={dirty && issue("config")}
            aria-describedby="tracking-code-note"
            onChange={(event) => set("config", event.target.value)}
          />
        ) : (
          <Textarea
            id="tracking-code"
            rows={8}
            spellCheck={false}
            value={draft.config}
            aria-invalid={dirty && issue("config")}
            aria-describedby="tracking-code-note"
            onChange={(event) => set("config", event.target.value)}
          />
        )}
      </SettingsField>
      {isCustom ? (
        <SettingsField
          id="tracking-consent-type"
          label={t("codeFor")}
          help={isPixel ? t("codeForPixel") : t("codeForHelp")}
          error={dirty && consentTypeMissing ? t("codeForRequired") : null}
        >
          <SearchableSelect
            id="tracking-consent-type"
            value={consentType}
            disabled={isPixel}
            placeholder={t("codeForChoose")}
            onValueChange={(value) => set("consentType", value as ScriptConsentType)}
            triggerClassName="w-full"
            options={SCRIPT_CONSENT_TYPES.map((type) => ({ value: type, label: t(CONSENT_TYPE_LABELS[type]) }))}
          />
        </SettingsField>
      ) : null}
      {isCustom ? (
        <SettingsField id="tracking-placement" label={t("placement")}>
          <SearchableSelect
            id="tracking-placement"
            value={draft.location}
            onValueChange={(value) => set("location", value as Placement)}
            triggerClassName="w-full"
            options={PLACEMENTS.map((placement) => ({ value: placement, label: t(placement) }))}
          />
        </SettingsField>
      ) : null}
      {!script && canToggle ? (
        // Saved with the dialog's Save: a checkbox (DESIGN F9).
        <ChoiceField
          id="tracking-turn-on"
          label={t("turnOnNow")}
          control={<Checkbox id="tracking-turn-on" checked={draft.isActive} onCheckedChange={(checked) => set("isActive", checked === true)} />}
        />
      ) : null}
      {duplicate ? (
        <SettingsField id="tracking-keep-both" label={t("keepBoth", { service })} help={t("keepOne")}>
          <Checkbox
            id="tracking-keep-both"
            checked={draft.allowDuplicateProvider}
            aria-describedby="tracking-keep-both-note"
            onCheckedChange={(checked) => set("allowDuplicateProvider", checked === true)}
          />
        </SettingsField>
      ) : null}
      {script && canSave ? (
        <>
          <div>
            <Button type="button" variant="ghost" onClick={() => setConfirmDelete(true)}>
              {t("deleteTracking")}
            </Button>
          </div>
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={common("deleteNamed", { name: script.name })}
            description={t("deleteTrackingConfirm", { name: script.name })}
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

/** Reading a script's code needs edit access, so it loads when the dialog opens. */
function EditScript({ id, scripts }: { id: string; scripts: readonly ScriptSummary[] }) {
  const t = useMessages(appsMessages);
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.analytics.detail(id),
    queryFn: () => apiData(getApiV1AdminAnalyticsByIdSource({ path: { id } })),
    staleTime: 0,
  });
  if (isError) return <SettingsLoadFailure title={t("trackingTitle")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  return <ScriptForm key={data.revision} script={data} scripts={scripts} types={[scriptType(data.type)]} />;
}

/**
 * Tags of some services, one row each: the row opens the tag, its checkbox
 * turns it on or off with the page's Save (DESIGN F9). Without one, an add
 * button for the first service. The Tracking card and each destination card
 * draw their own.
 */
export function ScriptList({ types, emptyLabel, addLabel }: {
  types: readonly AnalyticsScriptType[];
  /** Shown when there is no tag yet; without it the list draws nothing then. */
  emptyLabel?: string;
  /** The add button's words; "Add tracking" by default. */
  addLabel?: string;
}) {
  const t = useMessages(appsMessages);
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const canCreate = hasPermission(ADMIN_PERMISSIONS.ANALYTICS_CREATE);
  const canEdit = hasPermission(ADMIN_PERMISSIONS.ANALYTICS_EDIT);
  const canToggle = hasPermission(ADMIN_PERMISSIONS.ANALYTICS_TOGGLE);
  const { data, isError, refetch } = useQuery(trackingQuery);
  const all = data?.scripts ?? [];
  const scripts = all.filter((script) => (types as readonly string[]).includes(scriptType(script.type)));

  // Row checkboxes are page drafts, saved by the page save bar.
  const [switched, setSwitched] = useState<Record<string, boolean>>({});
  const [keepBoth, setKeepBoth] = useState(false);
  const isOn = (script: ScriptSummary) => switched[script.id] ?? script.isActive;
  const changed = scripts.filter((script) => isOn(script) !== script.isActive);
  const duplicateTypes = [
    ...new Set(
      changed
        .filter((script) =>
          isOn(script) &&
          script.type !== "custom" &&
          all.some((other) => other.id !== script.id && other.type === script.type && isOn(other)))
        .map((script) => script.type),
    ),
  ];
  const discard = () => {
    setSwitched({});
    setKeepBoth(false);
  };
  const toggle = useCommand({
    mutationFn: async () => {
      // Turn scripts off first so swapping one for another never overlaps.
      const ordered = [...changed].sort((a, b) => Number(isOn(a)) - Number(isOn(b)));
      for (const script of ordered) {
        try {
          await apiData(postApiV1AdminAnalyticsByIdToggle({
            path: { id: script.id },
            body: { isActive: isOn(script), expectedRevision: script.revision, allowDuplicateProvider: keepBoth },
          }));
        } catch (error) {
          toast.error(t("switchFailed", { name: script.name }));
          throw error;
        }
      }
    },
    onSuccess: discard,
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all }),
  });
  useSaveBar({
    dirty: changed.length > 0,
    saving: toggle.isPending,
    invalid: !canToggle || (duplicateTypes.length > 0 && !keepBoth),
    save: () => toggle.mutateAsync(),
    discard,
  });

  if (isError) return <SettingsLoadFailure title={t("trackingTitle")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  const add = (
    <SettingsDialog
      title={addLabel ?? t("addTracking")}
      trigger={<Button type="button" variant="outline" size="sm" disabled={!canCreate}>{addLabel ?? t("addTracking")}</Button>}
    >
      <ScriptForm script={null} scripts={all} types={types} />
    </SettingsDialog>
  );
  // Custom code saved before the question was asked: it waits as marketing until the merchant answers.
  const unanswered = scripts.filter(scriptNeedsConsentType);
  return (
    <div className="flex flex-col">
      {unanswered.length > 0 ? (
        <div className="px-4 py-3">
          <Alert variant="warning">
            <AlertTitle>{t("sayWhatCodeIsFor")}</AlertTitle>
            <AlertDescription>
              {t("codeWaits", { names: unanswered.map((script) => script.name).join(", ") })}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      {scripts.map((script) => (
        <div key={script.id} className="flex items-center border-t border-border first:border-t-0">
          <SettingsDialog
            title={t("editTracking", { name: script.name })}
            trigger={
              <SettingsRow
                disabled={!canEdit}
                label={<MarkLabel mark={<ScriptMark type={script.type} />}>{script.name}</MarkLabel>}
                value={script.configIssue
                  ? `${t(scriptType(script.type))} · ${t("needsRealId")}`
                  : [t(scriptType(script.type)), script.identifier, scriptNeedsConsentType(script) ? t("needsCodeFor") : null].filter(Boolean).join(" · ")}
              />
            }
          >
            <EditScript id={script.id} scripts={all} />
          </SettingsDialog>
          <label className="me-4 flex size-11 shrink-0 items-center justify-center">
            <Checkbox
              checked={isOn(script)}
              disabled={!canToggle || (!script.isActive && Boolean(script.configIssue))}
              aria-label={t("switchLabel", { name: script.name })}
              onCheckedChange={(checked) => setSwitched((current) => ({ ...current, [script.id]: checked === true }))}
            />
          </label>
        </div>
      ))}
      {duplicateTypes.length ? (
        <div className="px-4 py-3">
          <SettingsField
            id={`tracking-keep-both-${types[0]}`}
            label={t("keepBoth", { service: duplicateTypes.map((type) => t(scriptType(type))).join(", ") })}
            help={t("keepOne")}
          >
            <Checkbox
              id={`tracking-keep-both-${types[0]}`}
              checked={keepBoth}
              aria-describedby={`tracking-keep-both-${types[0]}-note`}
              onCheckedChange={(checked) => setKeepBoth(checked === true)}
            />
          </SettingsField>
        </div>
      ) : null}
      {scripts.length === 0 && emptyLabel ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <p className="text-body text-muted-foreground">{emptyLabel}</p>
          {add}
        </div>
      ) : (
        <div className="px-4 py-3 empty:hidden">{scripts.length > 0 && types.length > 1 ? add : null}</div>
      )}
    </div>
  );
}

function TrackingCardBody() {
  const t = useMessages(appsMessages);
  return (
    <SettingsCard id="tracking"
      title={t("trackingTitle")}
      description={t("trackingDescription")}
      rows={<ScriptList types={OTHER_SCRIPT_TYPES} emptyLabel={t("noOtherTracking")} />}
    />
  );
}

export function TrackingCard() {
  const { hasPermission } = usePermissions();
  return hasPermission(ADMIN_PERMISSIONS.ANALYTICS_VIEW) ? <TrackingCardBody /> : null;
}

// ── Facebook & Instagram ────────────────────────────────────────────────

type MetaLog = ApiResult<typeof getApiV1AdminSettingsMetaConversionsLogs>["logs"][number];

const EVENTS_PARAMS = { page: 1, limit: 20 } as const;

interface MetaDraft {
  pixelId: string;
  accessToken: string;
  testEventCode: string;
  isEnabled: boolean;
}

/** The connection form's copy of the Meta settings, with the revision a save sends back. */
const metaConnectionQuery = {
  queryKey: [...metaQuery.queryKey, "connection"],
  queryFn: async () => {
    const { settings, revision } = await metaQuery.queryFn();
    return {
      pixelId: settings?.pixelId ?? "",
      accessToken: settings?.accessToken ?? "",
      testEventCode: settings?.testEventCode ?? "",
      isEnabled: settings?.isEnabled ?? false,
      revision,
    };
  },
};

/**
 * Sales sent to Meta from the store's server (the Conversions API). With a
 * Meta pixel tag saved, its pixel ID is reused: the merchant types it once.
 */
export function MetaConnectionFields({ canEdit, tagPixelId }: { canEdit: boolean; tagPixelId?: string }) {
  const t = useMessages(appsMessages);
  const common = useMessages(settingsMessages);
  const { values: draft, setValue: set, isLoaded } = useSettingsForm<MetaDraft>({
    queryKey: metaConnectionQuery.queryKey,
    fetchFn: metaConnectionQuery.queryFn,
    // A secret still showing its mask is left out, so the saved one stays.
    saveFn: (values, expectedRevision) =>
      apiData(postApiV1AdminSettingsMetaConversions({
        body: {
          pixelId: values.pixelId.trim() || tagPixelId || "",
          isEnabled: values.isEnabled,
          ...(values.accessToken !== MASKED_VALUE ? { accessToken: values.accessToken.trim() } : {}),
          ...(values.testEventCode !== MASKED_VALUE ? { testEventCode: values.testEventCode.trim() } : {}),
          expectedRevision,
        },
      })),
    invalidateQueryKeys: [metaQuery.queryKey],
    defaultValues: { pixelId: "", accessToken: "", testEventCode: "", isEnabled: false },
    errorMessage: common("saveFailed"),
    canEdit,
    isValid: (values) => !values.isEnabled || Boolean((values.pixelId.trim() || tagPixelId) && values.accessToken.trim()),
    problems: (values) => values.isEnabled && !((values.pixelId.trim() || tagPixelId) && values.accessToken.trim())
      ? [{ message: t("needsPixelAndToken"), target: "meta-enabled" }]
      : [],
    fields: { pixelId: "meta-pixel", accessToken: "meta-token", testEventCode: "meta-test-code" },
  });
  if (!isLoaded) return <Loader2 className="mx-auto size-5 animate-spin text-muted-foreground" aria-hidden="true" />;
  const missing = draft.isEnabled && (!(draft.pixelId.trim() || tagPixelId) || !draft.accessToken.trim());
  // The tag's pixel ID stands in for an empty or equal one; a different saved ID stays editable.
  const reusesTag = Boolean(tagPixelId) && (!draft.pixelId.trim() || draft.pixelId.trim() === tagPixelId);
  return (
    <>
      {/* Saved with the form: a checkbox (DESIGN F9). */}
      <ChoiceField
        id="meta-enabled"
        label={t("sendToMeta")}
        help={missing ? undefined : t("sendToMetaHelp")}
        error={missing ? t("needsPixelAndToken") : undefined}
        control={
          <Checkbox
            id="meta-enabled"
            checked={draft.isEnabled}
            disabled={!canEdit}
            aria-invalid={missing}
            aria-describedby={missing ? "meta-enabled-error" : "meta-enabled-help"}
            onCheckedChange={(checked) => set("isEnabled", checked === true)}
          />
        }
      />
      {reusesTag ? (
        <ReadOnlyValue label={t("pixelId")} value={tagPixelId} help={t("pixelFromTag")} mono />
      ) : (
        <SettingsField id="meta-pixel" label={t("pixelId")} help={t("pixelHelp")}>
          <Input
            id="meta-pixel"
            inputMode="numeric"
            autoComplete="off"
            value={draft.pixelId}
            disabled={!canEdit}
            aria-describedby="meta-pixel-note"
            onChange={(event) => set("pixelId", event.target.value)}
          />
        </SettingsField>
      )}
      <SettingsField
        id="meta-token"
        label={t("accessToken")}
        help={draft.accessToken === MASKED_VALUE ? t("secretSaved") : undefined}
      >
        <SecretInput
          id="meta-token"
          aria-describedby="meta-token-note"
          {...secretInputProps(draft.accessToken, (value) => set("accessToken", value))}
        />
      </SettingsField>
      <SettingsField
        id="meta-test-code"
        label={t("testCode")}
        optional
        help={draft.testEventCode === MASKED_VALUE ? t("secretSaved") : t("testCodeHelp")}
      >
        <Input
          id="meta-test-code"
          aria-describedby="meta-test-code-note"
          {...secretInputProps(draft.testEventCode, (value) => set("testEventCode", value))}
        />
      </SettingsField>
    </>
  );
}

function toDate(value: MetaLog["createdAt"]): Date | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function RecentEvents() {
  const t = useMessages(appsMessages);
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.settings.metaConversionsLogs(EVENTS_PARAMS),
    queryFn: () => apiData(getApiV1AdminSettingsMetaConversionsLogs({ query: EVENTS_PARAMS })),
    staleTime: 0,
  });
  if (isError) return <SettingsLoadFailure title={t("recentEvents")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  if (!data.logs.length) return <p className="text-body text-muted-foreground">{t("noEvents")}</p>;
  return (
    <ul className="max-h-96 divide-y divide-border overflow-y-auto">
      {data.logs.map((log) => {
        const time = toDate(log.createdAt);
        return (
          <li key={log.id} className="flex min-h-11 items-center gap-3 py-2 text-body">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{log.eventName ?? t("event")}</span>
              {time ? (
                <span className="block text-muted-foreground">
                  {formatDateTime(time, { dateStyle: "medium", timeStyle: "short" })}
                </span>
              ) : null}
            </span>
            <Badge variant={log.status === "success" ? "secondary" : "destructive"}>
              {log.status === "success" ? t("sent") : t("failed")}
            </Badge>
          </li>
        );
      })}
    </ul>
  );
}

// ── Courier fraud check ─────────────────────────────────────────────────

/**
 * An app's fraud provider: whether lookups on the order page use it, its
 * readiness and connection test. Saving keeps only the choice; the app's own
 * settings hold its keys.
 */
function AppFraudProviderForm({
  appProvider,
  provider,
  providerType,
  name,
}: {
  appProvider: AppProvider | null;
  provider: FraudCheckerProvider | null;
  providerType: string;
  name: string;
}) {
  const t = useMessages(appsMessages);
  const common = useMessages(settingsMessages);
  const queryClient = useQueryClient();
  const canEdit = usePermissions().hasPermission(ADMIN_PERMISSIONS.SETTINGS_FRAUD_CHECKER_EDIT);
  // An app not saved yet is off: switching it on is the change Save keeps.
  const [saved] = useState(() => ({ isActive: provider?.isActive ?? false }));
  const [draft, setDraft] = useState(saved);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.fraudChecker.all });
  const save = useCommand({
    mutationFn: () => {
      const body = { name: provider?.name || name, providerType, isActive: draft.isActive };
      return provider
        ? apiData(putApiV1AdminFraudChecker({ body: { ...body, id: provider.id } }))
        : apiData(postApiV1AdminFraudChecker({ body }));
    },
    onSuccess: refresh,
  });
  const remove = useCommand({
    mutationFn: () => apiData(deleteApiV1AdminFraudCheckerById({ path: { id: provider!.id } })),
    onSuccess: async () => {
      toast.success(t("providerRemoved", { name }));
      await refresh();
    },
    onError: () => toast.error(t("removeFailed")),
  });
  useSaveBar({
    dirty: draft.isActive !== saved.isActive,
    saving: save.isPending,
    invalid: !canEdit,
    save: () => save.mutateAsync(),
    discard: () => setDraft(saved),
  });

  return (
    <>
      {appProvider ? <AppProviderStatus provider={appProvider} /> : null}
      {/* Saved with the dialog's Save: a checkbox (DESIGN F9). */}
      <ChoiceField
        id="fraud-use-on-orders"
        label={t("useOnOrders")}
        control={<Checkbox id="fraud-use-on-orders" checked={draft.isActive} onCheckedChange={(checked) => setDraft({ isActive: checked === true })} />}
      />
      {provider && canEdit ? (
        <>
          <div>
            <Button type="button" variant="ghost" onClick={() => setConfirmRemove(true)}>
              {t("removeProvider", { name })}
            </Button>
          </div>
          <ConfirmDialog
            open={confirmRemove}
            onOpenChange={setConfirmRemove}
            title={t("removeProvider", { name })}
            description={t("removeConfirm", { name })}
            confirmLabel={common("remove")}
            cancelLabel={common("cancel")}
            isLoading={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        </>
      ) : null}
    </>
  );
}

function FraudCardBody() {
  const t = useMessages(appsMessages);
  const common = useMessages(settingsMessages);
  const canEdit = usePermissions().hasPermission(ADMIN_PERMISSIONS.SETTINGS_FRAUD_CHECKER_EDIT);
  const appT = useMessages(appProvidersMessages);
  const { data, isError, refetch } = useQuery(fraudCheckerProvidersQueryOptions());
  // Installed apps' fraud providers sit beside the built-in checkers.
  const apps = useQuery({ ...appProvidersQuery("courier_history"), enabled: useProviderPortAccess("courier_history").canView }).data ?? [];
  const switchedOff = useSwitchedOffServices("courier_history");
  if (isError) return <SettingsLoadFailure title={t("fraudTitle")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  // Each installed app provider, saved or not, and saved checkers whose app is gone.
  const appRows = [
    ...apps.map((appProvider) => ({ appProvider, provider: data.find((saved) => saved.providerType === appProvider.id) ?? null })),
    ...data
      .filter((saved) => !apps.some((appProvider) => appProvider.id === saved.providerType))
      .map((provider) => ({ appProvider: null, provider })),
  ];
  return (
    <SettingsCard id="fraudCheck"
      title={t("fraudTitle")}
      description={t("fraudDescription")}
      rows={appRows.length > 0 ? appRows.map(({ appProvider, provider }) => {
        const name = providerLabel(appProvider?.name ?? provider?.name ?? "");
        const providerType = appProvider?.id ?? provider!.providerType;
        const value = !provider
          ? t("notSetUp")
          : !provider.isActive
            ? common("off")
            : appProvider?.readiness.usable ? t("connected") : appT("notReady");
        return (
          <SettingsDialog
            key={providerType}
            title={name}
            description={appProvider ? appT("byApp", { app: providerLabel(appProvider.appName) }) : undefined}
            trigger={
              <SettingsRow
                disabled={!canEdit}
                label={<MarkLabel mark={<Mark fallback={<ShieldCheck className="size-4" />} />}>{name}</MarkLabel>}
                value={value}
              />
            }
          >
            <AppFraudProviderForm appProvider={appProvider} provider={provider} providerType={providerType} name={name} />
          </SettingsDialog>
        );
      }) : undefined}
    >
      {switchedOff.length > 0 ? <SwitchedOffServices kind="courier_history" />
        : appRows.length === 0 ? <p className="text-body text-muted-foreground">{t("noFraudCheckers")}</p> : null}
    </SettingsCard>
  );
}

export function FraudCheckCard() {
  const { hasPermission } = usePermissions();
  return hasPermission(ADMIN_PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW) ? <FraudCardBody /> : null;
}

// ── Warehouse scanner ───────────────────────────────────────────────────

const LINK_MINUTES = SCANNER_TOKEN_TTL_SECONDS / 60;

/**
 * The one-time link lives only in this component's state: never in the URL,
 * storage, logs or toasts. The token rides in the fragment, which browsers
 * don't send to servers.
 */
function ScannerCardBody() {
  const t = useMessages(appsMessages);
  const [link, setLink] = useState<{ url: string; expiresAt: number } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const qrFailed = t("qrFailed");
  const create = useCommand({
    mutationFn: () => apiData(postApiV1AdminAuthScannerLink()),
    onSuccess: ({ token, expiresAt }) => {
      const expiry = new Date(expiresAt).getTime();
      setQr(null);
      setNow(Date.now());
      setLink({
        url: `${window.location.origin}${withDashboardBasePath("/scanner")}#token=${encodeURIComponent(token)}`,
        expiresAt: Number.isNaN(expiry) ? Date.now() + SCANNER_TOKEN_TTL_SECONDS * 1000 : expiry,
      });
    },
    onError: () => toast.error(t("linkFailed")),
  });

  useEffect(() => {
    if (!link) return;
    let active = true;
    void import("qrcode")
      .then(({ toDataURL }) => toDataURL(link.url, { width: 280, margin: 2 }))
      .then((dataUrl) => active && setQr(dataUrl))
      .catch(() => active && toast.error(qrFailed));
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [link, qrFailed]);

  const minutesLeft = link ? Math.ceil((link.expiresAt - now) / 60_000) : 0;
  useEffect(() => {
    if (link && minutesLeft <= 0) {
      setLink(null);
      setQr(null);
    }
  }, [link, minutesLeft]);

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast.success(t("linkCopied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  return (
    <SettingsCard id="scanner"
      title={t("scannerTitle")}
      description={t("scannerDescription")}
      action={
        <Button type="button" variant="outline" size="sm" disabled={create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {link ? t("createAnother") : t("createLink")}
        </Button>
      }
    >
      {link && minutesLeft > 0 ? (
        <div className="flex flex-col items-center gap-3 text-center">
          {qr ? (
            <img src={qr} alt={t("qrAlt")} className="size-56 rounded-md" />
          ) : (
            <div className="grid size-56 place-items-center rounded-md bg-muted">
              <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
            </div>
          )}
          <p className="text-body text-muted-foreground" aria-live="polite">
            {t("linkHelp", { minutes: LINK_MINUTES })} {t("expiresIn", { minutes: minutesLeft })}
          </p>
          <Button type="button" variant="outline" onClick={() => void copy()}>
            {t("copyLink")}
          </Button>
        </div>
      ) : null}
    </SettingsCard>
  );
}

export function ScannerCard() {
  const { hasAllPermissions } = usePermissions();
  return hasAllPermissions([ADMIN_PERMISSIONS.PRODUCTS_VIEW, ADMIN_PERMISSIONS.PRODUCTS_ADJUST_STOCK])
    ? <ScannerCardBody />
    : null;
}
