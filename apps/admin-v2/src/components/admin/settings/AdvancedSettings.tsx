import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { toast } from "~/lib/toast";
import {
  getApiV1AdminSettingsPlatform,
  postApiV1AdminSettingsMedia,
  postApiV1AdminSettingsSecurity,
  postApiV1CacheClear,
  putApiV1AdminSettingsPlatform,
} from "@scalius/api-client/sdk";
import {
  PLATFORM_CORS_ORIGINS_MAX_COUNT,
  normalizeCookieDomain,
  normalizeIdentityHandoffConfig,
  normalizeJwksUrl,
  normalizePlatformOriginUrl,
} from "@scalius/shared/platform-config";
import {
  cspSourcesAllowOrigin,
  normalizeMerchantCspSource,
  serializeMerchantCspSources,
  type CspSourceProblem,
} from "@scalius/shared/security-csp";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { useHasPermission, usePermissions } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData, type ApiBody, type ApiResult } from "~/lib/api";
import type { ChangedBody } from "~/lib/form-values";
import {
  catalogueImageHostsQuery,
  mediaQuery,
  platformQuery,
  trustedWebsitesQuery,
  type MediaValues,
} from "~/lib/api-query-options/settings-screens";
import { useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { advancedSettingsMessages } from "~/i18n/settings-advanced";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsDialog, SettingsField, SettingsRow, SettingsCardLoading } from "./SettingsPage";
import { SettingsCheckbox } from "./SettingsCheckbox";
import { queryKeys } from "~/lib/query-keys";
import { useCommand } from "~/lib/use-command";
import { problemsAt, type SaveProblem } from "~/components/admin/shared/SaveBar";

type Platform = Omit<ApiResult<typeof getApiV1AdminSettingsPlatform>, "revision">;
type Handoff = Platform["identityHandoff"];

function useCanEdit() {
  return useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
}

/** Add/remove list of website origins, with inline validation. */
function OriginList({
  id,
  label,
  origins,
  onChange,
  normalize,
  max,
  disabled,
}: {
  id: string;
  label: string;
  origins: string[];
  onChange: (next: string[]) => void;
  /** The canonical origin, or what's wrong with the entry. */
  normalize: (raw: string) => { value: string | null; error?: CspSourceProblem | null };
  max?: number;
  disabled?: boolean;
}) {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  function add() {
    const { value: origin, error: problem } = normalize(draft);
    if (!origin) return setError(t(problem === "https" ? "trustedHttps" : problem === "path" ? "trustedPath" : "trustedInvalid"));
    if (origins.includes(origin)) return setError(t("trustedDuplicate"));
    if (max !== undefined && origins.length >= max) return setError(t("corsLimit", { count: max }));
    onChange([...origins, origin]);
    setDraft("");
    setError(null);
  }

  return (
    <div className="space-y-3">
      <SettingsField id={id} label={label}>
        <div className="flex gap-2">
          <Input
            id={id}
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={draft}
            disabled={disabled}
            placeholder={t("trustedPlaceholder")}
            aria-invalid={Boolean(error)}
            aria-describedby={`${id}-note`}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                add();
              }
            }}
          />
          <Button type="button" variant="outline" disabled={disabled || !draft.trim()} onClick={add}>
            {common("add")}
          </Button>
        </div>
        {/* Add is an explicit action, so its verdict shows at once (Enter or the button). */}
        {error ? <p id={`${id}-note`} role="alert" className="text-body text-destructive">{error}</p> : null}
      </SettingsField>
      {origins.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {origins.map((origin) => (
            <li key={origin} className="flex min-h-11 items-center justify-between gap-3">
              <span className="min-w-0 truncate text-body">{origin}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={disabled}
                aria-label={`${common("remove")} ${origin}`}
                onClick={() => onChange(origins.filter((item) => item !== origin))}
              >
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-body text-muted-foreground">{t("trustedEmpty")}</p>
      )}
    </div>
  );
}

// ── Trusted websites (storefront content security policy) ───────────────

export function TrustedWebsitesCard() {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useCanEdit();
  const { values, setValue, isLoadError, refetch } = useSettingsForm<{ sources: string[]; images: string[] }>({
    label: t("trustedTitle"),
    queryKey: trustedWebsitesQuery.queryKey,
    fetchFn: trustedWebsitesQuery.queryFn,
    saveFn: (_draft, expectedRevision, changed) =>
      apiData(postApiV1AdminSettingsSecurity({
        body: {
          expectedRevision,
          ...changed((draft) => ({ cspAllowedDomains: serializeMerchantCspSources(draft.sources), imageSources: serializeMerchantCspSources(draft.images) })),
        },
      })),
    defaultValues: { sources: [], images: [] },
    errorMessage: common("saveFailed"),
    canEdit,
    fields: { cspAllowedDomains: "trusted-website", imageSources: "image-host" },
  });
  // Hosts the catalogue's images come from that a buyer's private pages do not allow yet.
  // Allowing one adds it as an image host: images only, never scripts, styles, frames or requests.
  const imageHosts = useQuery(catalogueImageHostsQuery);
  const blocked = (imageHosts.data ?? []).filter((host) => !cspSourcesAllowOrigin(host, values.images));
  if (isLoadError) return <SettingsLoadFailure title={t("trustedLoad")} onRetry={refetch} />;
  return (
    <SettingsCard id="trustedWebsites" title={t("trustedTitle")} description={t("trustedDescription")}>
      <OriginList
        id="trusted-website"
        label={t("websiteLabel")}
        origins={values.sources}
        disabled={!canEdit}
        normalize={normalizeMerchantCspSource}
        onChange={(sources) => setValue("sources", sources)}
      />
      <OriginList
        id="image-host"
        label={t("imageHostsLabel")}
        origins={values.images}
        disabled={!canEdit}
        normalize={normalizeMerchantCspSource}
        onChange={(images) => setValue("images", images)}
      />
      {blocked.length > 0 ? (
        <div className="space-y-2" data-blocked-image-hosts>
          <p className="text-body font-medium">{t("imageHostsTitle")}</p>
          <p className="text-body text-muted-foreground">{t("imageHostsHelp")}</p>
          <ul className="divide-y divide-border border-y border-border">
            {blocked.map((host) => (
              <li key={host} className="flex min-h-11 items-center justify-between gap-3">
                <span className="min-w-0 truncate text-body">
                  {host}
                  {/* Trusted websites cover cart and account pages, never payment pages. */}
                  {cspSourcesAllowOrigin(host, values.sources) ? <span className="ms-2 text-muted-foreground">{t("imageHostsPaymentOnly")}</span> : null}
                </span>
                <Button type="button" variant="outline" disabled={!canEdit} aria-label={`${t("imageHostsAllow")} ${host}`} onClick={() => setValue("images", [...values.images, host])}>
                  {t("imageHostsAllow")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </SettingsCard>
  );
}

// ── Image delivery ──────────────────────────────────────────────────────

function hostsFromLines(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim().replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase())
    .filter(Boolean);
}

function ImageDeliveryFields() {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const { values, setValue } = useSettingsForm<MediaValues>({
    queryKey: mediaQuery.queryKey,
    fetchFn: mediaQuery.queryFn,
    saveFn: (_draft, expectedRevision, changed) =>
      apiData(postApiV1AdminSettingsMedia({
        body: {
          expectedRevision,
          ...changed((draft) => ({ canonicalCdnUrl: draft.canonicalCdnUrl.trim(), canonicalHostAliases: hostsFromLines(draft.aliases) })),
        },
      })),
    defaultValues: { canonicalCdnUrl: "", aliases: "" },
    errorMessage: common("saveFailed"),
    canEdit: useCanEdit(),
  });
  return (
    <>
      <SettingsField id="media-host" label={t("imagesHost")} help={t("imagesHostHelp")}>
        <Input
          id="media-host"
          value={values.canonicalCdnUrl}
          placeholder="cdn.yourshop.com"
          aria-describedby="media-host-note"
          onChange={(event) => setValue("canonicalCdnUrl", event.target.value)}
        />
      </SettingsField>
      <SettingsField id="media-aliases" label={t("imagesAliases")} help={t("imagesAliasesHelp")}>
        <Textarea
          id="media-aliases"
          rows={3}
          value={values.aliases}
          aria-describedby="media-aliases-note"
          onChange={(event) => setValue("aliases", event.target.value)}
        />
      </SettingsField>
    </>
  );
}

export function ImageDeliveryCard() {
  const t = useMessages(advancedSettingsMessages);
  const canEdit = useCanEdit();
  const { data, isError, refetch } = useQuery(mediaQuery);
  if (isError) return <SettingsLoadFailure title={t("imagesLoad")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  return (
    <SettingsCard id="imageDelivery"
      title={t("imagesTitle")}
      rows={
        <SettingsDialog
          title={t("imagesRow")}
          trigger={<SettingsRow label={t("imagesRow")} value={data.canonicalCdnUrl || t("imagesDefault")} disabled={!canEdit} />}
        >
          <ImageDeliveryFields />
        </SettingsDialog>
      }
    />
  );
}

// ── Sign-in and access (platform document) ──────────────────────────────

/** The platform PUT is a partial update: each form sends only its fields, and only the store owner's save is taken. */
function usePlatformForm(toBody: (changed: ChangedBody<Platform>) => Omit<ApiBody<typeof putApiV1AdminSettingsPlatform>, "expectedRevision">, problems?: (draft: Platform) => SaveProblem[]) {
  const common = useMessages(settingsMessages);
  return useSettingsForm<Platform, Platform>({
    queryKey: platformQuery.queryKey,
    fetchFn: platformQuery.queryFn,
    saveFn: (_draft, expectedRevision, changed) =>
      apiData(putApiV1AdminSettingsPlatform({ body: { ...toBody(changed), expectedRevision } })),
    resolveSavedValues: (payload) => payload,
    defaultValues: {} as Platform,
    // The store defaults share the platform document's revision.
    invalidateQueryKeys: [queryKeys.settings.storeDefaults()],
    errorMessage: common("saveFailed"),
    canEdit: usePermissions().isSuperAdmin,
    problems,
  });
}

type HandoffError = "ssoValueRequired" | "ssoValueInvalid" | "ssoUrlInvalid";

function handoffErrors(handoff: Handoff): Partial<Record<keyof Handoff, HandoffError>> {
  const errors: Partial<Record<keyof Handoff, HandoffError>> = {};
  for (const key of ["issuer", "audience"] as const) {
    const value = handoff[key].trim();
    if (!value && handoff.enabled) errors[key] = "ssoValueRequired";
    else if (value && !normalizeIdentityHandoffConfig({ enabled: true, issuer: value, audience: value }).issuer) {
      errors[key] = "ssoValueInvalid";
    }
  }
  if (handoff.jwksUrl.trim() && !normalizeJwksUrl(handoff.jwksUrl.trim())) errors.jwksUrl = "ssoUrlInvalid";
  return errors;
}

function SingleSignOnFields() {
  const t = useMessages(advancedSettingsMessages);
  const { values, setValues } = usePlatformForm(
    (changed) => ({
      identityHandoff: changed(({ identityHandoff: handoff }) => ({
        enabled: handoff.enabled,
        issuer: handoff.issuer.trim(),
        audience: handoff.audience.trim(),
        jwksUrl: handoff.jwksUrl.trim(),
        localLoginDisabled: handoff.enabled && handoff.localLoginDisabled,
      })),
    }),
    ({ identityHandoff }) => !identityHandoff ? [] : problemsAt(Object.fromEntries(
      Object.entries(handoffErrors(identityHandoff)).map(([key, error]) => [`sso-${key}`, t(error)]))),
  );
  const handoff = values.identityHandoff;
  if (!handoff) return null;
  const set = <K extends keyof Handoff>(key: K, value: Handoff[K]) =>
    setValues((draft) => ({ ...draft, identityHandoff: { ...draft.identityHandoff, [key]: value } }));
  return (
    <>
      <SettingsCheckbox id="sso-enabled" label={t("ssoEnabled")} checked={handoff.enabled} onCheckedChange={(enabled) => set("enabled", enabled)} />
      {(["issuer", "audience", "jwksUrl"] as const).map((key) => {
        const label = key === "issuer" ? t("ssoIssuer") : key === "audience" ? t("ssoAudience") : t("ssoKeysUrl");
        return (
          <SettingsField
            key={key}
            id={`sso-${key}`}
            label={label}
            help={key === "jwksUrl" ? t("ssoKeysUrlHelp") : undefined}
          >
            <Input
              id={`sso-${key}`}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={handoff[key]}
              aria-describedby={`sso-${key}-note`}
              onChange={(event) => set(key, event.target.value)}
            />
          </SettingsField>
        );
      })}
      <SettingsCheckbox
        id="sso-password-off"
        label={t("ssoPasswordOff")}
        help={t("ssoPasswordOffHelp")}
        checked={handoff.enabled && handoff.localLoginDisabled}
        disabled={!handoff.enabled}
        onCheckedChange={(value) => set("localLoginDisabled", value)}
      />
    </>
  );
}

function ConnectedSitesFields() {
  const t = useMessages(advancedSettingsMessages);
  const { values, setValue } = usePlatformForm(
    (changed) => changed((draft) => ({
      customerAuthCookieDomain: draft.customerAuthCookieDomain.trim(),
      corsAllowedOrigins: draft.corsAllowedOrigins,
    })),
    ({ customerAuthCookieDomain: domain = "" }) => problemsAt({
      "cookie-domain": domain.trim() && !normalizeCookieDomain(domain.trim()) && t("cookieDomainInvalid"),
    }),
  );
  if (values.corsAllowedOrigins === undefined) return null;
  return (
    <>
      <p className="text-body text-muted-foreground">{t("connectedDescription")}</p>
      <SettingsField
        id="cookie-domain"
        label={t("cookieDomain")}
        help={t("cookieDomainHelp")}
      >
        <Input
          id="cookie-domain"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={values.customerAuthCookieDomain}
          aria-describedby="cookie-domain-note"
          onChange={(event) => setValue("customerAuthCookieDomain", event.target.value)}
        />
      </SettingsField>
      <OriginList
        id="cors-origin"
        label={t("corsLabel")}
        origins={values.corsAllowedOrigins}
        max={PLATFORM_CORS_ORIGINS_MAX_COUNT}
        normalize={(raw) => ({ value: normalizePlatformOriginUrl(raw.trim()) })}
        onChange={(origins) => setValue("corsAllowedOrigins", origins)}
      />
    </>
  );
}

function SetupTokenCheckbox() {
  const t = useMessages(advancedSettingsMessages);
  const canEdit = usePermissions().isSuperAdmin;
  // The page save bar saves it, so it is a checkbox (DESIGN F9).
  const { values, setValue } = usePlatformForm((changed) => changed(({ setupTokenRequired }) => ({ setupTokenRequired })));
  return (
    <div className="border-t border-border px-4 py-3">
      <SettingsCheckbox
        id="setup-token-required"
        label={t("setupTokenLabel")}
        help={t("setupTokenHelp")}
        checked={Boolean(values.setupTokenRequired)}
        disabled={!canEdit}
        onCheckedChange={(value) => setValue("setupTokenRequired", value)}
      />
    </div>
  );
}

export function SignInAccessCard() {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const canEdit = usePermissions().isSuperAdmin;
  const { data, isError, refetch } = useQuery(platformQuery);
  if (isError) return <SettingsLoadFailure title={t("platformLoad")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  const connected = data.corsAllowedOrigins.length + (data.customerAuthCookieDomain ? 1 : 0);
  return (
    <SettingsCard id="signInAccess"
      title={t("signInTitle")}
      description={canEdit ? undefined : common("ownerOnly")}
      rows={
        <>
          <SettingsDialog
            title={t("ssoRow")}
            description={t("ssoDescription")}
            trigger={
              <SettingsRow
                label={t("ssoRow")}
                value={data.identityHandoff.enabled ? t("ssoOn") : t("ssoOff")}
                disabled={!canEdit}
              />
            }
          >
            <SingleSignOnFields />
          </SettingsDialog>
          <SettingsDialog
            title={t("connectedRow")}
            trigger={
              <SettingsRow
                label={t("connectedRow")}
                value={connected ? t("connectedCount", { count: connected }) : t("connectedNone")}
                disabled={!canEdit}
              />
            }
          >
            <ConnectedSitesFields />
          </SettingsDialog>
          <SetupTokenCheckbox />
        </>
      }
    />
  );
}

// ── Refresh store ───────────────────────────────────────────────────────

export function RefreshStoreCard() {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const canRefresh = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_CACHE_MANAGE);
  const [confirming, setConfirming] = useState(false);
  const refresh = useCommand({
    mutationFn: () => apiData(postApiV1CacheClear()),
    onSuccess: () => {
      setConfirming(false);
      toast.success(t("refreshed"));
    },
    onError: () => toast.error(t("refreshFailed")),
  });
  return (
    <>
      <SettingsCard id="refreshStore"
        title={t("refreshTitle")}
        description={t("refreshDescription")}
        action={
          canRefresh ? (
            <Button type="button" variant="outline" onClick={() => setConfirming(true)}>
              {t("refreshButton")}
            </Button>
          ) : null
        }
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("refreshConfirmTitle")}
        description={t("refreshConfirmBody")}
        confirmLabel={t("refreshConfirm")}
        cancelLabel={common("cancel")}
        loadingLabel={t("refreshing")}
        variant="default"
        isLoading={refresh.isPending}
        onConfirm={() => refresh.mutate()}
      />
    </>
  );
}
