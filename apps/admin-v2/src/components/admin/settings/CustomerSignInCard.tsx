import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { postApiV1AdminSettingsAuth } from "@scalius/api-client/sdk";
import {
  CUSTOMER_AUTH_OTP_CHANNELS,
  EMAIL_COLLECTION_MODES,
  WHATSAPP_COLLECTION_MODES,
  customerIdentityProblem,
  isChannelCollected,
  type CustomerAuthOtpChannel,
  type CustomerIdentitySettings,
  type EmailCollectionMode,
  type WhatsAppCollectionMode,
} from "@scalius/shared/customer-auth-policy";
import { isReady } from "@scalius/shared/readiness";
import { Checkbox } from "~/components/ui/checkbox";
import { standaloneLinkTarget } from "~/components/ui/link";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData } from "~/lib/api";
import { authQuery, customerRulesQuery, signInPolicyQuery } from "~/lib/api-query-options/settings-screens";
import { useMessages } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { settingsMessages } from "~/i18n/settings";
import { notificationsMessages } from "~/i18n/settings-notifications";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading } from "./SettingsPage";
import { SENDING_DIALOG } from "./sending-dialogs";
import { problemsAt } from "~/components/admin/shared/SaveBar";

const CHANNEL_LABEL = { email: "codeEmail", sms: "codeSms", whatsapp: "codeWhatsapp" } as const;
const EMAIL_LABEL = { required: "emailRequired", optional: "emailOptional", hidden: "emailNone" } as const;
const WHATSAPP_LABEL = { off: "whatsappOff", same_as_phone: "whatsappSame", separate: "whatsappSeparate" } as const;

/** A buyer without a phone is reached by email: it must be asked, with email codes on. */
const reachableWithoutPhone = (identity: CustomerIdentitySettings) => identity.email !== "hidden" && identity.channels.includes("email");

function toggleChannel(identity: CustomerIdentitySettings, channel: CustomerAuthOtpChannel): CustomerIdentitySettings {
  const on = new Set(identity.channels);
  if (on.has(channel)) on.delete(channel);
  else on.add(channel);
  return { ...identity, channels: CUSTOMER_AUTH_OTP_CHANNELS.filter((item) => on.has(item)) };
}

/**
 * Settings → Customer accounts: the one place that decides what checkout
 * collects and which channels send verification codes (sign-in, full order
 * details, payment recovery). A channel is selectable only when its contact
 * is collected and its provider can send (fail closed).
 */
export function CustomerSignInCard() {
  const t = useMessages(notificationsMessages);
  const common = useMessages(settingsMessages);
  const fieldErrors = useMessages(fieldErrorMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
  const readiness = useQuery(customerRulesQuery);
  const channelReady = (channel: CustomerAuthOtpChannel) => isReady(readiness.data?.[channel]);
  /** Why codes can't go out this way, or null. */
  const channelHint = (identity: CustomerIdentitySettings, channel: CustomerAuthOtpChannel) =>
    !isChannelCollected(identity, channel)
      ? t(channel === "email" ? "needEmailField" : "needWhatsappField")
      : channelReady(channel) ? null : t(channel === "whatsapp" ? "whatsappNotConnected" : "channelNotReady", { channel: t(channel) });
  const { values, setValue, isLoadError, refetch } = useSettingsForm<
    { identity: CustomerIdentitySettings },
    unknown,
    { customerAuth: number; whatsapp: number }
  >({
    label: t("signInTitle"),
    queryKey: signInPolicyQuery.queryKey,
    fetchFn: signInPolicyQuery.queryFn,
    saveFn: ({ identity }, expectedRevision) =>
      apiData(postApiV1AdminSettingsAuth({
        body: {
          expectedRevision: { customerAuth: expectedRevision.customerAuth },
          customerIdentity: {
            email: identity.email,
            whatsapp: identity.whatsapp,
            channels: [...identity.channels],
            phoneOptionalForDigital: identity.phoneOptionalForDigital,
          },
        },
      })),
    invalidateQueryKeys: [authQuery.queryKey],
    defaultValues: { identity: undefined as unknown as CustomerIdentitySettings },
    errorMessage: common("saveFailed"),
    canEdit,
    // The first render after the read can still hold the empty default.
    problems: ({ identity }) => !identity ? [] : problemsAt({
      "customer-sign-in-channels": identity.channels.length === 0 && fieldErrors("pickOne"),
      ...Object.fromEntries(identity.channels.map((channel) => [`customer-code-${channel}`, channelHint(identity, channel)])),
      "customer-phone-optional": identity.phoneOptionalForDigital && !reachableWithoutPhone(identity) && t("phoneOptionalNeedsEmail"),
    }),
  });
  if (isLoadError) return <SettingsLoadFailure title={t("loadSignIn")} onRetry={refetch} />;
  if (!values.identity) return <SettingsCardLoading />;
  const identity = values.identity;
  const set = (next: CustomerIdentitySettings) => setValue("identity", next);
  const emailCodes = identity.channels.includes("email");
  const whatsappCodes = identity.channels.includes("whatsapp");
  const phoneless = identity.phoneOptionalForDigital;
  const phonelessAllowed = reachableWithoutPhone(identity);

  return (
    <>
      <SettingsCard id="customerFields" title={t("contactTitle")} description={t("contactDescription")}>
        <div className="space-y-1">
          <div className="flex min-h-11 items-center justify-between gap-4 text-body">
            <span className="font-medium">{t("phoneField")}</span>
            <span className="text-muted-foreground">{t(phoneless ? "phoneDigitalOptional" : "phoneLocked")}</span>
          </div>
          <label className="flex min-h-11 items-start gap-2 py-3 text-body">
            <span className="flex h-lh items-center">
            <Checkbox
              id="customer-phone-optional"
              checked={phoneless}
              disabled={!canEdit || (!phoneless && !phonelessAllowed)}
              onCheckedChange={(checked) => set({ ...identity, phoneOptionalForDigital: checked === true })}
            />
            </span>
            <span className="space-y-1">
              <span className="block">{t("phoneOptionalDigital")}</span>
              <span className="block text-muted-foreground">{t("phoneOptionalDigitalHelp")}</span>
            </span>
          </label>
          {!phonelessAllowed ? (
            <p role={phoneless ? "alert" : undefined} className={`pb-1 ps-7 text-body ${phoneless ? "text-destructive" : "text-muted-foreground"}`}>
              {t("phoneOptionalNeedsEmail")}
            </p>
          ) : null}
        </div>
        <div className="border-t border-border pt-3">
        <fieldset className="space-y-1">
          <legend className="text-body font-medium">{t("askEmail")}</legend>
          <RadioGroup
            value={identity.email}
            disabled={!canEdit}
            onValueChange={(mode) => set({ ...identity, email: mode as EmailCollectionMode })}
          >
            {EMAIL_COLLECTION_MODES.map((mode) => (
              <label key={mode} className="flex min-h-11 items-start gap-2 py-3 text-body">
                <span className="flex h-lh items-center"><RadioGroupItem value={mode} disabled={mode === "hidden" && (emailCodes || phoneless)} /></span>
                {t(EMAIL_LABEL[mode])}
              </label>
            ))}
          </RadioGroup>
          {emailCodes ? <p className="text-body text-muted-foreground">{t("emailInUse")}</p> : null}
          {phoneless ? <p className="text-body text-muted-foreground">{t("emailNeededForPhoneless")}</p> : null}
        </fieldset>
        </div>
        <div className="border-t border-border pt-3">
        <fieldset className="space-y-1">
          <legend className="text-body font-medium">{t("askWhatsapp")}</legend>
          <RadioGroup
            value={identity.whatsapp}
            disabled={!canEdit}
            onValueChange={(mode) => set({ ...identity, whatsapp: mode as WhatsAppCollectionMode })}
          >
            {WHATSAPP_COLLECTION_MODES.map((mode) => (
              <label key={mode} className="flex min-h-11 items-start gap-2 py-3 text-body">
                <span className="flex h-lh items-center"><RadioGroupItem value={mode} disabled={mode === "off" && whatsappCodes} /></span>
                {t(WHATSAPP_LABEL[mode])}
              </label>
            ))}
          </RadioGroup>
          {whatsappCodes ? <p className="text-body text-muted-foreground">{t("whatsappInUse")}</p> : null}
        </fieldset>
        </div>
      </SettingsCard>

      <SettingsCard id="customerSignIn" title={t("signInTitle")} description={t("signInDescription")}>
        <fieldset id="customer-sign-in-channels" className="space-y-1">
          <legend className="text-body font-medium">{t("codeChannels")}</legend>
          {CUSTOMER_AUTH_OTP_CHANNELS.map((channel) => {
            const on = identity.channels.includes(channel);
            const collected = isChannelCollected(identity, channel);
            const ready = channelReady(channel);
            // Off channels can be turned on only when they could send; the last one can't be
            // turned off, nor email codes while orders may have no phone.
            const disabled = !canEdit || (on
              ? identity.channels.length === 1 || (channel === "email" && phoneless)
              : !collected || !ready);
            const hint = channelHint(identity, channel);
            return (
              <div key={channel}>
                <label className="flex min-h-11 items-start gap-2 py-3 text-body">
                  <span className="flex h-lh items-center">
                  <Checkbox
                    id={`customer-code-${channel}`}
                    checked={on}
                    disabled={disabled}
                    onCheckedChange={() => set(toggleChannel(identity, channel))}
                  />
                  </span>
                  {t(CHANNEL_LABEL[channel])}
                </label>
                {hint ? (
                  <p role={on ? "alert" : undefined} className={`pb-1 ps-7 text-body ${on ? "text-destructive" : "text-muted-foreground"}`}>
                    {collected ? (
                      <Link to="/admin/settings/notifications" search={{ part: "sending" }} hash={SENDING_DIALOG[channel]} className={`${standaloneLinkTarget} underline underline-offset-2`}>{hint}</Link>
                    ) : hint}
                  </p>
                ) : null}
              </div>
            );
          })}
        </fieldset>
        {identity.email === "optional" && identity.channels.length === 1 && emailCodes ? (
          <p className="text-body text-muted-foreground">{t("emailOptionalOnly")}</p>
        ) : null}
      </SettingsCard>
    </>
  );
}
