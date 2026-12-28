// One tracking tag's form: added or edited from the tags' list (`ScriptList`).
import { useState } from "react";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteApiV1AdminAnalyticsById,
  deleteApiV1AdminAnalyticsByIdPermanent,
  getApiV1AdminAnalyticsByIdSource,
  postApiV1AdminAnalytics,
  putApiV1AdminAnalyticsById,
} from "@scalius/api-client/sdk";
import { readQuotedHtmlAttribute } from "@scalius/shared/html-attributes";
import { snippetProblems } from "@scalius/shared/store-scripts";
import { analyticsScriptConsentCategory } from "@scalius/shared/tracking-consent";
import { SCRIPT_CONSENT_TYPES, type ScriptConsentType } from "@scalius/shared/script-consent-type";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Textarea } from "~/components/ui/textarea";
import { usePermissions } from "~/contexts/PermissionContext";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { useMessages } from "~/i18n";
import { scriptFormMessages } from "~/i18n/settings-script-form";
import { settingsMessages } from "~/i18n/settings";
import { appsMessages } from "~/i18n/settings-apps";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { scriptType, type AnalyticsScriptType } from "~/lib/analytics-script-types";
import { apiData, type ApiResult } from "~/lib/api";
import { analyticsFormSchema } from "~/lib/form-schemas";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import type { ScriptSummary } from "./AppsSettings";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCardLoading, SettingsField } from "./SettingsPage";

type ScriptSource = ApiResult<typeof getApiV1AdminAnalyticsByIdSource>;
type Placement = "head" | "body_start" | "body_end";
const PLACEMENTS: readonly Placement[] = ["head", "body_start", "body_end"];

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

/** A Meta or TikTok pixel waits as marketing whatever it is called, so there is nothing to choose. */
const isPixelCode = (draft: ScriptDraft) =>
  draft.type === "custom" && analyticsScriptConsentCategory({ ...draft, consentType: "necessary" }) !== null;

/** What custom code is for, as it is saved: empty until the merchant says; null for a named service, which decides itself. */
const consentTypeOf = (draft: ScriptDraft) =>
  draft.type !== "custom" ? null : isPixelCode(draft) ? "marketing" : draft.consentType;

const scriptSourceQuery = (id: string) => queryOptions({
  queryKey: queryKeys.analytics.detail(id),
  queryFn: () => apiData(getApiV1AdminAnalyticsByIdSource({ path: { id } })),
});

/** Custom code keeps its saved choice; the API decides for every named service. */
const runsInPartytown = (type: AnalyticsScriptType, saved: ScriptSource | null) =>
  type === "custom" ? saved?.usePartytown ?? true : type !== "cloudflare_web_analytics";

function ScriptForm({ script, scripts, types }: {
  script: ScriptSource | null;
  scripts: readonly ScriptSummary[];
  /** The services a new tag can be; the first is chosen. */
  types: readonly AnalyticsScriptType[];
}) {
  const t = useMessages(appsMessages);
  const own = useMessages(scriptFormMessages);
  const common = useMessages(settingsMessages);
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const canSave = hasPermission(script ? ADMIN_PERMISSIONS.ANALYTICS_EDIT : ADMIN_PERMISSIONS.ANALYTICS_CREATE);
  const canToggle = hasPermission(ADMIN_PERMISSIONS.ANALYTICS_TOGGLE);
  const { draft, setDraft, base, entry } = useRecordDraft(script, {
    toDraft: (from): ScriptDraft => {
      if (!from) {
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
      const type = scriptType(from.type);
      return {
        name: from.name,
        type,
        config: editableConfig(type, from.config),
        location: PLACEMENTS.includes(from.location as Placement) ? (from.location as Placement) : "head",
        consentType: from.consentType ?? "",
        isActive: from.isActive,
        allowDuplicateProvider: false,
      };
    },
    revisionOf: (from) => from.revision,
    latest: () => queryClient.fetchQuery({ ...scriptSourceQuery(script!.id), staleTime: 0 }),
    send: async (next, from, changed) => {
      const consent = (draft: ScriptDraft) => ({ consentType: consentTypeOf(draft) || null });
      // The API asks for all of these with every change.
      const body = {
        name: next.name.trim(),
        type: next.type,
        config: next.config.trim(),
        location: next.location,
        isActive: next.isActive,
        usePartytown: runsInPartytown(next.type, from),
        allowDuplicateProvider: duplicate && next.allowDuplicateProvider,
      };
      await (from
        ? apiData(putApiV1AdminAnalyticsById({ path: { id: from.id }, body: { ...body, ...changed(consent), id: from.id, expectedRevision: from.revision } }))
        : apiData(postApiV1AdminAnalytics({ body: { ...body, ...consent(next) } })));
      await queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all });
    },
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const set = <K extends keyof ScriptDraft>(key: K, value: ScriptDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const isCloudflare = draft.type === "cloudflare_web_analytics";
  const isCustom = draft.type === "custom";
  const consentType = consentTypeOf(draft);
  const parsed = analyticsFormSchema.safeParse({ ...draft, usePartytown: runsInPartytown(draft.type, script) });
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

  const remove = useCommand({
    mutationFn: async () => {
      // Trash, then delete for good: nothing on this page restores from trash.
      const trashed = await apiData(deleteApiV1AdminAnalyticsById({
        path: { id: script!.id },
        body: { expectedRevision: base!.revision },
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
    ...entry,
    locked: !canSave,
    problems: problemsAt({
      "tracking-name": issue("name") && t("nameRequired"),
      "tracking-code": issue("config") ? t(draft.config.trim() ? "codeSample" : "codeRequired") : policyError,
      "tracking-consent-type": consentType === "" && own("codeForRequired"),
      "tracking-keep-both": duplicate && !draft.allowDuplicateProvider && t("keepOne"),
    }),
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
      >
        <Input
          id="tracking-name"
          value={draft.name}
          aria-describedby="tracking-name-note"
          onChange={(event) => set("name", event.target.value)}
        />
      </SettingsField>
      <SettingsField
        id="tracking-code"
        label={isCloudflare ? t("cloudflareToken") : t("trackingCode")}
        help={isCloudflare ? t("cloudflareHelp") : isCustom ? t("customHelp") : t(draft.type === "google_analytics" ? "codeHelpGoogle" : "codeHelp", { service })}
      >
        {isCloudflare ? (
          <Input
            id="tracking-code"
            autoComplete="off"
            spellCheck={false}
            value={draft.config}
            aria-describedby="tracking-code-note"
            onChange={(event) => set("config", event.target.value)}
          />
        ) : (
          <Textarea
            id="tracking-code"
            rows={8}
            spellCheck={false}
            value={draft.config}
            aria-describedby="tracking-code-note"
            onChange={(event) => set("config", event.target.value)}
          />
        )}
      </SettingsField>
      {isCustom ? (
        <SettingsField
          id="tracking-consent-type"
          label={own("codeFor")}
          help={isPixelCode(draft) ? own("codeForPixel") : consentType === "necessary" ? own("codeForStoreMeans") : own("codeForHelp")}
        >
          <SearchableSelect
            id="tracking-consent-type"
            value={consentType ?? ""}
            disabled={isPixelCode(draft)}
            placeholder={own("codeForChoose")}
            onValueChange={(value) => set("consentType", value as ScriptConsentType)}
            triggerClassName="w-full"
            options={SCRIPT_CONSENT_TYPES.map((type) => ({ value: type, label: own(CONSENT_TYPE_LABELS[type]) }))}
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
export function EditScript({ id, scripts }: { id: string; scripts: readonly ScriptSummary[] }) {
  const t = useMessages(appsMessages);
  const { data, isError, refetch } = useQuery({ ...scriptSourceQuery(id), staleTime: 0 });
  if (isError) return <SettingsLoadFailure title={t("trackingTitle")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  return <ScriptForm script={data} scripts={scripts} types={[scriptType(data.type)]} />;
}

export function AddScript({ scripts, types }: { scripts: readonly ScriptSummary[]; types: readonly AnalyticsScriptType[] }) {
  return <ScriptForm script={null} scripts={scripts} types={types} />;
}
