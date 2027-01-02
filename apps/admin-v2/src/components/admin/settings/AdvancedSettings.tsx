import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
  normalizeIdentityServiceUrl,
  normalizePlatformOriginUrl,
  SIGN_IN_SERVICE_NAME_MAX_LENGTH,
} from "@scalius/shared/platform-config";
import { formatList } from "@scalius/shared/locale-words";
import {
  cspSourcesAllowOrigin,
  normalizeMerchantCspSource,
  serializeMerchantCspSources,
} from "@scalius/shared/security-csp";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { TagField } from "~/components/ui/tag-field";
import { WORD_SEPARATOR, type TagRules } from "~/components/ui/tag-values";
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
import { getLocale, useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { advancedSettingsMessages } from "~/i18n/settings-advanced";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { allFixedByHost, SettingsCard, SettingsDialog, SettingsField, SettingsRow, SettingsCardLoading } from "./SettingsPage";
import { settingsSheet } from "./SettingsSheet";
import { SettingsCheckbox } from "./SettingsCheckbox";
import { queryKeys } from "~/lib/query-keys";
import { useCommand } from "~/lib/use-command";
import { problemsAt, type SaveProblem } from "~/components/admin/shared/SaveBar";

type Platform = Omit<ApiResult<typeof getApiV1AdminSettingsPlatform>, "revision">;
type Handoff = Platform["identityHandoff"];

function useCanEdit() {
  return useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
}

/** How a phone's keyboard and the browser treat a web address. */
const ADDRESS_INPUT = { inputMode: "url", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;
const withoutScheme = (origin: string) => origin.replace(/^https:\/\//, "");
/** The most old image hosts the media settings take. */
const IMAGE_HOSTS_MAX = 24;

/** A trusted website or image host: an https origin, or a wildcard the merchant typed. */
function useWebsiteRules(): TagRules {
  const t = useMessages(advancedSettingsMessages);
  return {
    separator: WORD_SEPARATOR,
    read: (entry) => {
      const { value, error } = normalizeMerchantCspSource(entry);
      return value ? { value } : { problem: t(error === "https" ? "trustedHttps" : error === "path" ? "trustedPath" : "trustedInvalid") };
    },
    show: withoutScheme,
  };
}

// ── Trusted websites (storefront content security policy) ───────────────

export function TrustedWebsitesCard() {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useCanEdit();
  const websiteRules = useWebsiteRules();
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
      {([
        ["trusted-website", t("websiteLabel"), "sources"],
        ["image-host", t("imageHostsLabel"), "images"],
      ] as const).map(([id, label, key]) => (
        <SettingsField key={id} id={id} label={label}>
          <TagField
            id={id}
            label={label}
            value={values[key]}
            readOnly={!canEdit}
            rules={websiteRules}
            placeholder={t("trustedPlaceholder")}
            {...ADDRESS_INPUT}
            onChange={(next) => setValue(key, next)}
          />
        </SettingsField>
      ))}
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

/** A host a picture's old link came from, as the media settings keep it: the name alone. */
function useHostRules(): TagRules {
  const t = useMessages(advancedSettingsMessages);
  return {
    separator: WORD_SEPARATOR,
    read: (entry) => {
      const { value, error } = normalizeMerchantCspSource(entry.replace(/^https?:\/\//i, ""));
      if (!value || value.includes("*")) return { problem: t(error === "path" ? "trustedPath" : "imagesAliasInvalid") };
      return { value: new URL(value).hostname };
    },
  };
}

function ImageDeliveryFields() {
  const t = useMessages(advancedSettingsMessages);
  const common = useMessages(settingsMessages);
  const hostRules = useHostRules();
  const { values, setValue } = useSettingsForm<MediaValues>({
    queryKey: mediaQuery.queryKey,
    fetchFn: mediaQuery.queryFn,
    saveFn: (_draft, expectedRevision, changed) =>
      apiData(postApiV1AdminSettingsMedia({
        body: {
          expectedRevision,
          ...changed((draft) => ({ canonicalCdnUrl: draft.canonicalCdnUrl.trim(), canonicalHostAliases: draft.aliases })),
        },
      })),
    defaultValues: { canonicalCdnUrl: "", aliases: [] },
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
        <TagField
          id="media-aliases"
          label={t("imagesAliases")}
          value={values.aliases}
          rules={hostRules}
          max={IMAGE_HOSTS_MAX}
          placeholder="old.yourshop.com"
          {...ADDRESS_INPUT}
          onChange={(aliases) => setValue("aliases", aliases)}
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

type HandoffError = "ssoValueRequired" | "ssoValueInvalid" | "ssoUrlInvalid" | "ssoNameTooLong";

function handoffErrors(handoff: Handoff): Partial<Record<keyof Handoff, HandoffError>> {
  const errors: Partial<Record<keyof Handoff, HandoffError>> = {};
  for (const key of ["issuer", "audience"] as const) {
    const value = handoff[key].trim();
    if (!value && handoff.enabled) errors[key] = "ssoValueRequired";
    else if (value && !normalizeIdentityHandoffConfig({ enabled: true, issuer: value, audience: value }).issuer) {
      errors[key] = "ssoValueInvalid";
    }
  }
  for (const key of ["jwksUrl", "signInUrl"] as const) {
    if (handoff[key].trim() && !normalizeIdentityServiceUrl(handoff[key].trim())) errors[key] = "ssoUrlInvalid";
  }
  if (handoff.name.trim().length > SIGN_IN_SERVICE_NAME_MAX_LENGTH) errors.name = "ssoNameTooLong";
  return errors;
}

/** In this order: what staff meet, then what its developer gives. */
const SSO_FIELDS = [
  { key: "name", label: "ssoName", help: "ssoNameHelp", placeholder: "Example ID" },
  { key: "signInUrl", label: "ssoSignInUrl", help: "ssoSignInUrlHelp", placeholder: "https://id.example.com/sign-in" },
  { key: "issuer", label: "ssoIssuer" },
  { key: "audience", label: "ssoAudience" },
  { key: "jwksUrl", label: "ssoKeysUrl", help: "ssoKeysUrlHelp" },
] as const satisfies ReadonlyArray<{ key: keyof Handoff; label: string; help?: string; placeholder?: string }>;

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
        name: handoff.name.trim(),
        signInUrl: handoff.signInUrl.trim(),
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
      {SSO_FIELDS.map((field) => (
        <SettingsField
          key={field.key}
          id={`sso-${field.key}`}
          label={t(field.label)}
          help={"help" in field ? t(field.help) : undefined}
        >
          <Input
            id={`sso-${field.key}`}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={"placeholder" in field ? field.placeholder : undefined}
            value={handoff[field.key]}
            aria-describedby={`sso-${field.key}-note`}
            onChange={(event) => set(field.key, event.target.value)}
          />
        </SettingsField>
      ))}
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
        hostValue={values.fixed.includes("customerAuthCookieDomain") ? values.customerAuthCookieDomain || t("connectedNone") : undefined}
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
      <SettingsField id="cors-origin" label={t("corsLabel")} hostValue={values.fixed.includes("corsAllowedOrigins") ? formatList(values.corsAllowedOrigins.map(withoutScheme), getLocale()) || t("connectedNone") : undefined}>
        <TagField
          id="cors-origin"
          label={t("corsLabel")}
          value={values.corsAllowedOrigins}
          rules={{
            separator: WORD_SEPARATOR,
            read: (entry) => {
              const value = normalizePlatformOriginUrl(entry);
              return value ? { value } : { problem: t("trustedInvalid") };
            },
            show: withoutScheme,
          }}
          max={PLATFORM_CORS_ORIGINS_MAX_COUNT}
          placeholder={t("trustedPlaceholder")}
          {...ADDRESS_INPUT}
          onChange={(origins) => setValue("corsAllowedOrigins", origins)}
        />
      </SettingsField>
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
            layout={settingsSheet}
            fixedByHost={allFixedByHost(data.fixed, ["identityHandoff"])}
            trigger={
              <SettingsRow
                label={t("ssoRow")}
                value={!data.identityHandoff.enabled ? t("ssoOff") : data.identityHandoff.name ? t("ssoOnWith", { name: data.identityHandoff.name }) : t("ssoOn")}
                disabled={!canEdit}
              />
            }
          >
            <SingleSignOnFields />
          </SettingsDialog>
          <SettingsDialog
            title={t("connectedRow")}
            fixedByHost={allFixedByHost(data.fixed, ["customerAuthCookieDomain", "corsAllowedOrigins"])}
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
          {allFixedByHost(data.fixed, ["setupTokenRequired"])
            ? <SettingsRow fixedByHost label={t("setupTokenLabel")} value={common(data.setupTokenRequired ? "on" : "off")} />
            : <SetupTokenCheckbox />}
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
