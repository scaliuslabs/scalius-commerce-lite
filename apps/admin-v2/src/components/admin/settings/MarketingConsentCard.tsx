import { putApiV1AdminSettingsMarketingConsent } from "@scalius/api-client/sdk";
import {
  MARKETING_CONTACT_CHANNELS,
  MARKETING_CONSENT_LABEL_MAX,
  MARKETING_WEEKLY_LIMIT_MAX,
  type MarketingConsentSettings,
} from "@scalius/shared/customer-marketing";
import { Input } from "~/components/ui/input";
import { NumberInput } from "~/components/ui/number-input";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData } from "~/lib/api";
import { marketingConsentQuery } from "~/lib/api-query-options/settings-screens";
import { useMessages } from "~/i18n";
import { customerMarketingMessages } from "~/i18n/customer-marketing";
import { customersMessages } from "~/i18n/customers";
import { settingsMessages } from "~/i18n/settings";
import { MarketingEmailOff } from "./MarketingEmailOff";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsField } from "./SettingsPage";
import { SettingsCheckbox } from "./SettingsCheckbox";
import { problemsAt } from "~/components/admin/shared/SaveBar";

type MarketingChannel = MarketingConsentSettings["checkout"]["channels"][number];
type Values = { settings: MarketingConsentSettings };
type Language = "en" | "bn";

/** Field ids of the card's controls, by API body path. */
const LABEL_ID: Record<Language, string> = { en: "marketing-label-en", bn: "marketing-label-bn" };

/** What apps' marketing messages keep to: each number with its range (the schema's). */
const SENDING = [
  { key: "weeklyLimit", id: "marketing-weekly-limit", min: 1, max: MARKETING_WEEKLY_LIMIT_MAX },
  { key: "quietFrom", id: "marketing-quiet-from", min: 0, max: 23 },
  { key: "quietTo", id: "marketing-quiet-to", min: 0, max: 23 },
] as const;
const inRange = (value: number, { min, max }: { min: number; max: number }) => Number.isInteger(value) && value >= min && value <= max;

/** The text problem of one checkbox label, or null. */
function marketingLabelProblem(text: string): "required" | "too_long" | null {
  const value = text.trim();
  if (!value) return "required";
  return value.length > MARKETING_CONSENT_LABEL_MAX ? "too_long" : null;
}

function toggleChannel(channels: readonly MarketingChannel[], channel: MarketingChannel): MarketingChannel[] {
  const on = new Set(channels);
  if (on.has(channel)) on.delete(channel);
  else on.add(channel);
  return MARKETING_CONTACT_CHANNELS.filter((item) => on.has(item));
}

/**
 * Settings → Customer accounts → Marketing: the checkout's marketing checkbox
 * (on or off, the channels it subscribes, its text in English and Bangla; it
 * is never ticked in advance and never required), e-mail double opt-in, and the
 * weekly limit and quiet hours of every app's marketing messages.
 * One settings document, saved at the revision it was loaded at.
 */
export function MarketingConsentCard() {
  const t = useMessages(customerMarketingMessages);
  const c = useMessages(customersMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
  const labelError = (label: string) => {
    const problem = marketingLabelProblem(label);
    return problem === "required"
      ? t("checkboxTextRequired")
      : problem === "too_long" && t("checkboxTextTooLong", { count: MARKETING_CONSENT_LABEL_MAX });
  };
  const { values, setValue, isLoadError, refetch } = useSettingsForm<Values, Values & { revision: number }, number>({
    label: t("marketingSettingsTitle"),
    queryKey: marketingConsentQuery.queryKey,
    fetchFn: marketingConsentQuery.queryFn,
    saveFn: ({ settings }, expectedRevision) =>
      apiData(putApiV1AdminSettingsMarketingConsent({ body: { settings, expectedRevision } })),
    resolveSavedValues: (result) => ({ settings: result.settings }),
    defaultValues: { settings: undefined as unknown as MarketingConsentSettings },
    errorMessage: common("saveFailed"),
    canEdit,
    fields: (path) => {
      if (path.startsWith("settings.checkout.label.en")) return LABEL_ID.en;
      if (path.startsWith("settings.checkout.label.bn")) return LABEL_ID.bn;
      if (path.startsWith("settings.checkout.channels")) return "marketing-channels";
      return SENDING.find(({ key }) => path.startsWith(`settings.sending.${key}`))?.id;
    },
    // The first render after the read can still hold the empty default.
    problems: ({ settings }) => !settings ? [] : problemsAt({
      "marketing-channels": settings.checkout.channels.length === 0 && t("channelsRequired"),
      [LABEL_ID.en]: labelError(settings.checkout.label.en),
      [LABEL_ID.bn]: labelError(settings.checkout.label.bn),
      ...Object.fromEntries(SENDING.map((field) =>
        [field.id, !inRange(settings.sending[field.key], field) && t("sendingRange", { min: field.min, max: field.max })])),
    }),
  });
  if (isLoadError) return <SettingsLoadFailure title={t("loadMarketingSettings")} onRetry={refetch} />;
  if (!values.settings) return <SettingsCardLoading />;
  const settings = values.settings;
  const set = (next: MarketingConsentSettings) => setValue("settings", next);
  const checkout = settings.checkout;

  return (
    <SettingsCard id="marketingConsent" title={t("marketingSettingsTitle")} description={t("marketingSettingsDescription")}>
      <MarketingEmailOff />
      <SettingsCheckbox
        id="marketing-checkout"
        label={t("checkoutCheckbox")}
        help={t("checkoutCheckboxHelp")}
        checked={checkout.enabled}
        disabled={!canEdit}
        onCheckedChange={(enabled) => set({ ...settings, checkout: { ...checkout, enabled } })}
      />

      <div className="space-y-4 border-t border-border pt-4">
        <fieldset id="marketing-channels" className="flex flex-col gap-4" aria-describedby="marketing-channels-note">
          <legend className="text-body font-medium">{t("checkboxChannels")}</legend>
          {MARKETING_CONTACT_CHANNELS.map((channel) => {
            const on = checkout.channels.includes(channel);
            return (
              <SettingsCheckbox
                key={channel}
                id={`marketing-channel-${channel}`}
                label={c(`channel.${channel}`)}
                checked={on}
                // The last channel stays: the checkbox has to subscribe to something.
                disabled={!canEdit || (on && checkout.channels.length === 1)}
                onCheckedChange={() => set({ ...settings, checkout: { ...checkout, channels: toggleChannel(checkout.channels, channel) } })}
              />
            );
          })}
          <p id="marketing-channels-note" className={checkout.channels.length ? "text-body text-muted-foreground" : "text-body text-destructive"}>
            {checkout.channels.length ? t("checkboxChannelsHelp") : t("channelsRequired")}
          </p>
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-2 text-body font-medium">{t("checkboxText")}</legend>
          {(["en", "bn"] as const).map((language) => (
            <SettingsField
              key={language}
              id={LABEL_ID[language]}
              label={t(language === "en" ? "checkboxTextEn" : "checkboxTextBn")}
            >
              <Input
                id={LABEL_ID[language]}
                lang={language}
                value={checkout.label[language]}
                maxLength={MARKETING_CONSENT_LABEL_MAX + 50}
                disabled={!canEdit}
                onChange={(event) => set({
                  ...settings,
                  checkout: { ...checkout, label: { ...checkout.label, [language]: event.target.value } },
                })}
              />
            </SettingsField>
          ))}
        </fieldset>
      </div>

      <div className="border-t border-border pt-4">
        <SettingsCheckbox
          id="marketing-double-opt-in"
          label={t("doubleOptIn")}
          help={t("doubleOptInHelp")}
          checked={settings.emailDoubleOptIn}
          disabled={!canEdit}
          onCheckedChange={(emailDoubleOptIn) => set({ ...settings, emailDoubleOptIn })}
        />
      </div>

      <div className="grid gap-4 border-t border-border pt-4 sm:grid-cols-3">
        {SENDING.map((field) => (
          <SettingsField
            key={field.key}
            id={field.id}
            label={t(field.key)}
            help={t(`${field.key}Help`)}
          >
            <NumberInput
              id={field.id}
              integer
              value={settings.sending[field.key]}
              disabled={!canEdit}
              onValueChange={(value) => set({ ...settings, sending: { ...settings.sending, [field.key]: value ?? Number.NaN } })}
            />
          </SettingsField>
        ))}
      </div>
    </SettingsCard>
  );
}
