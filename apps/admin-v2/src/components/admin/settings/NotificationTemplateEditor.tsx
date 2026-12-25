import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Braces } from "lucide-react";
import { toast } from "~/lib/toast";
import {
  type TemplatedNotificationType,
  TEMPLATE_LIMITS,
  customerChannelsForType,
  defaultNotificationTemplates,
  findUnknownVariables,
  isOrderNotificationType,
  renderSmsTemplate,
  sampleOrderEmail,
  sampleVariables,
  variablesForEvent,
  type EmailTemplate,
  type NotificationTemplates,
} from "@scalius/core/modules/notifications/browser";
import { normalizeBdMobile } from "@scalius/shared/phone-input";
import { isReady } from "@scalius/shared/readiness";
import { countSmsSegments } from "@scalius/shared/sms-segments";
import { AdminPhoneInput } from "~/components/admin/shared/AdminPhoneInput";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiClient, apiData } from "~/lib/api";
import { getServerFnError } from "~/lib/api-helpers";
import {
  TEMPLATES_URL,
  customerRulesQuery,
  templatesInLanguageQuery,
  type TemplatesData,
} from "~/lib/api-query-options/settings-screens";
import { useLocale, useMessages } from "~/i18n";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { languageName } from "~/lib/language-name";
import { getStoreRegion } from "~/lib/store-time-zone";
import { settingsMessages } from "~/i18n/settings";
import { notificationEventMessages } from "~/i18n/notification-events";
import { notificationTemplateMessages, notificationsMessages } from "~/i18n/settings-notifications";
import { SettingsCard, SettingsCardLoading, SettingsField } from "./SettingsPage";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { Field } from "~/components/ui/field";
import { SENDING_DIALOG } from "./sending-dialogs";
import { useCommand } from "~/lib/use-command";
import { problemsAt } from "~/components/admin/shared/SaveBar";

const JSON_HEADERS = { "Content-Type": "application/json" };

const sendTest = (body: Record<string, string>) =>
  apiData(apiClient.post({ url: `${TEMPLATES_URL}/test`, headers: JSON_HEADERS, body }));

type Problem =
  | { key: "required" }
  | { key: "tooLong"; max: number }
  | { key: "unknownVariables"; names: string };

/** What's wrong with one template field, as the server would say it. */
function templateProblem(text: string, max: number, event: TemplatedNotificationType): Problem | null {
  if (!text.trim()) return { key: "required" };
  if (text.length > max) return { key: "tooLong", max };
  const unknown = findUnknownVariables(text, event);
  return unknown.length > 0 ? { key: "unknownVariables", names: unknown.map((name) => `{{${name}}}`).join(", ") } : null;
}

/** Puts `token` at the caret of the field with `id` and keeps typing there. */
function insertAtCaret(id: string, current: string, token: string, apply: (next: string) => void) {
  const field = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
  const start = field?.selectionStart ?? current.length;
  const end = field?.selectionEnd ?? current.length;
  apply(current.slice(0, start) + token + current.slice(end));
  requestAnimationFrame(() => {
    field?.focus();
    field?.setSelectionRange(start + token.length, start + token.length);
  });
}

function VariableMenu({
  event,
  disabled,
  onInsert,
}: {
  event: TemplatedNotificationType;
  disabled: boolean;
  onInsert: (token: string) => void;
}) {
  const t = useMessages(notificationTemplateMessages);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled}>
          <Braces aria-hidden="true" />
          {t("insertVariable")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {variablesForEvent(event).map((variable) => (
          <DropdownMenuItem key={variable} onSelect={() => onInsert(`{{${variable}}}`)}>
            <span className="flex-1">{t(variable)}</span>
            <code className="text-muted-foreground">{`{{${variable}}}`}</code>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Characters and SMS parts of what the customer receives (the sample render). */
function SmsCounter({ text }: { text: string }) {
  const t = useMessages(notificationTemplateMessages);
  const count = countSmsSegments(text);
  return (
    <p aria-live="polite" className="text-body tabular-nums text-muted-foreground">
      {t("smsCount", { characters: count.characters, segments: count.segments, encoding: t(count.encoding) })}
    </p>
  );
}

/** Stands in for a test send while its channel isn't set up. */
function SetUpToTest({ label, channel }: { label: string; channel: "email" | "sms" }) {
  return (
    <Button asChild variant="outline" size="sm">
      <Link to="/admin/settings/notifications" search={{ part: "sending" }} hash={SENDING_DIALOG[channel]}>{label}</Link>
    </Button>
  );
}

/** What `{{store_name}}` becomes while the store has no name. */
function StoreNameNote({ store }: { store: TemplatesData["store"] }) {
  const t = useMessages(notificationTemplateMessages);
  if (store.name && !store.nameFromAddress) return null;
  const variable = "{{store_name}}";
  return (
    <p className="text-body text-muted-foreground">
      {store.name ? t("storeNameIsAddress", { variable, address: store.name }) : t("storeNameBlank", { variable })}{" "}
      <Link to="/admin/settings/store" hash="business" className="text-link hover:underline">{t("addStoreName")}</Link>
    </p>
  );
}

const usesStoreName = (...texts: string[]) => texts.some((text) => /\{\{\s*store_name\s*\}\}/.test(text));

function TestSmsDialog({
  open,
  onOpenChange,
  event,
  body,
  locale,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  event: TemplatedNotificationType;
  body: string;
  /** The store language the draft is in (its frame and digits); undefined: the default. */
  locale?: string;
}) {
  const t = useMessages(notificationTemplateMessages);
  const [phone, setPhone] = useState("");
  const [left, setLeft] = useState(false);
  const test = useCommand({ mutationFn: sendTest });
  const sending = test.isPending;
  const invalid = !normalizeBdMobile(phone);
  const error = (test.error ? getServerFnError(test.error) : null) ?? (invalid && left ? t("testPhoneInvalid") : null);

  function send() {
    if (invalid) {
      setLeft(true);
      return;
    }
    test.mutate({ channel: "sms", event, body, phone, ...(locale ? { locale } : {}) }, {
      onSuccess: () => {
        toast.success(t("testSent"));
        onOpenChange(false);
      },
    });
  }

  return (
    <Dialog open={open} onOpenChange={test.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("testSmsTitle")}</DialogTitle>
          <DialogDescription>{isOrderNotificationType(event) ? t("testSmsHelp") : t("testSmsHelpSample")}</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          className="space-y-4"
          onSubmit={(submitEvent) => {
            submitEvent.preventDefault();
            send();
          }}
        >
          <Field id="test-sms-phone" label={t("testPhone")} error={error ? error : undefined}>
            <AdminPhoneInput
              id="test-sms-phone"
              value={phone}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "test-sms-phone-note" : undefined}
              onChange={(value) => {
                setPhone(value);
                test.reset();
              }}
              onBlur={() => setLeft(true)}
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
            <Button type="submit" loading={sending}>{t("send")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Shopify-style editor for one customer message (an order event, or the
 * digital delivery, gift card or review request message): email and SMS copy,
 * variables, live preview, test sends.
 */
export function NotificationTemplateEditor({ event, locale }: { event: TemplatedNotificationType; locale?: string }) {
  const t = useMessages(notificationTemplateMessages);
  const channels = useMessages(notificationsMessages);
  const events = useMessages(notificationEventMessages);
  const common = useMessages(settingsMessages);
  // The whole notification setup, or the wording of customer messages alone.
  const canEditSetup = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT) || canEditSetup;
  const [emailField, setEmailField] = useState<"subject" | "body">("body");
  const [smsTestOpen, setSmsTestOpen] = useState(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailTestError, setEmailTestError] = useState<string | null>(null);
  const rules = useQuery(customerRulesQuery);
  const uiLocale = useLocale();
  const navigate = useNavigate();
  const inLanguage = templatesInLanguageQuery(locale);
  const preview = useQuery({
    ...inLanguage,
    select: ({ language, store, locale: shown, defaultLocale, locales }) => ({ language, store, shown, defaultLocale, locales }),
  });
  const describe = (problem: Problem | null) =>
    !problem ? null
      : problem.key === "tooLong" ? t("tooLong", { max: problem.max })
      : problem.key === "unknownVariables" ? t("unknownVariables", { names: problem.names })
      : t("required");
  const { values, setValues, isLoadError, refetch } = useSettingsForm<{ templates: NotificationTemplates }>({
    label: events(event),
    queryKey: inLanguage.queryKey,
    fetchFn: inLanguage.queryFn,
    saveFn: (draft, expectedRevision) =>
      apiData(apiClient.put({
        url: TEMPLATES_URL,
        headers: JSON_HEADERS,
        body: {
          event,
          email: draft.templates.email[event],
          sms: draft.templates.sms[event],
          ...(preview.data?.shown ? { locale: preview.data.shown } : {}),
          expectedRevision,
        },
      })),
    defaultValues: {} as { templates: NotificationTemplates },
    errorMessage: common("saveFailed"),
    canEdit,
    problems: ({ templates }) => !templates ? [] : problemsAt({
      "template-email-subject": describe(templateProblem(templates.email[event].subject, TEMPLATE_LIMITS.subject, event)),
      "template-email-body": describe(templateProblem(templates.email[event].body, TEMPLATE_LIMITS.emailBody, event)),
      "template-sms-body": describe(templateProblem(templates.sms[event].body, TEMPLATE_LIMITS.smsBody, event)),
    }),
    fields: { "email.subject": "template-email-subject", "email.body": "template-email-body", "sms.body": "template-sms-body" },
  });

  if (isLoadError) return <SettingsLoadFailure title={events(event)} onRetry={refetch} />;
  if (!values.templates) return <SettingsCardLoading />;

  const email = values.templates.email[event];
  const sms = values.templates.sms[event];
  // The same frame, language and store identity the real email uses, with a sample order.
  const language = preview.data?.language ?? "en";
  const reader = { language: preview.data?.shown ?? language, region: getStoreRegion() };
  const store = preview.data?.store ?? { name: null, logoUrl: null, accent: null, storefrontUrl: null, nameFromAddress: false };
  const defaultTemplates = defaultNotificationTemplates(language);
  const defaults = { email: defaultTemplates.email[event], sms: defaultTemplates.sms[event] };
  const emailPreview = sampleOrderEmail({ event, language, reader, store, template: email, origin: store.storefrontUrl });
  const smsPreview = renderSmsTemplate(event, language, sms.body, sampleVariables(store.name ?? "", language, reader));
  const saved = rules.data?.channels[event];
  // Order events render in the order summary frame with a sample order; the
  // digital, gift card and review messages in the plain message frame.
  const orderEvent = isOrderNotificationType(event);
  const whatsappAllowed = (customerChannelsForType(event) as readonly string[]).includes("whatsapp");
  // Unknown until the rules load; a test send then fails inline instead.
  const channelReady = (channel: "email" | "sms") => !rules.data || isReady(rules.data[channel]);
  const problems = {
    subject: templateProblem(email.subject, TEMPLATE_LIMITS.subject, event),
    emailBody: templateProblem(email.body, TEMPLATE_LIMITS.emailBody, event),
    smsBody: templateProblem(sms.body, TEMPLATE_LIMITS.smsBody, event),
  };

  const setEmail = (patch: Partial<EmailTemplate>) => {
    setEmailTestError(null);
    setValues((draft) => ({
      templates: {
        ...draft.templates,
        email: { ...draft.templates.email, [event]: { ...draft.templates.email[event], ...patch } },
      },
    }));
  };
  const setSmsBody = (body: string) =>
    setValues((draft) => ({
      templates: { ...draft.templates, sms: { ...draft.templates.sms, [event]: { body } } },
    }));

  async function sendTestEmail() {
    setSendingEmail(true);
    setEmailTestError(null);
    try {
      await sendTest({ channel: "email", event, subject: email.subject, body: email.body, ...(locale ? { locale } : {}) });
      toast.success(t("testSent"));
    } catch (cause) {
      setEmailTestError(getServerFnError(cause, t("testEmailFailed")));
    } finally {
      setSendingEmail(false);
    }
  }

  // The store's other languages each have their own version of this message.
  const languages = preview.data?.locales ?? [];
  const defaultLocale = preview.data?.defaultLocale ?? "en";
  const languageOptions = [
    { value: defaultLocale, label: t("templateLanguageDefault", { language: languageName(defaultLocale, uiLocale) }) },
    ...languages.filter((each) => each.locale !== defaultLocale)
      .map((each) => ({ value: each.locale, label: languageName(each.locale, uiLocale) })),
  ];

  return (
    <>
      {languageOptions.length > 1 ? (
        <SettingsCard title={t("templateLanguage")} description={t("templateLanguageHelp", { language: languageName(defaultLocale, uiLocale) })}>
          <Field id="template-language" label={t("templateLanguage")} hideLabel>
            <SearchableSelect
              id="template-language"
              value={preview.data?.shown ?? defaultLocale}
              options={languageOptions}
              onValueChange={(value) => void navigate({
                to: "/admin/settings/notifications/$event",
                params: { event },
                search: value === defaultLocale ? {} : { locale: value },
              })}
            />
          </Field>
        </SettingsCard>
      ) : null}
      <SettingsCard
        title={channels("email")}
        description={orderEvent ? t("emailHelp") : t("emailHelpMessage")}
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canEdit || (email.subject === defaults.email.subject && email.body === defaults.email.body)}
            onClick={() => setEmail(defaults.email)}
          >
            {t("resetDefault")}
          </Button>
        }
      >
        {saved && !saved.includes("email") ? (
          <p className="text-body text-muted-foreground">{t("channelOff", { channel: channels("email") })}</p>
        ) : null}
        <SettingsField
          id="template-email-subject"
          label={t("subject")}
          help={t("subjectRule")}
        >
          <Input
            id="template-email-subject"
            value={email.subject}
            disabled={!canEdit}
            aria-describedby="template-email-subject-note"
            onFocus={() => setEmailField("subject")}
            onChange={(change) => setEmail({ subject: change.target.value })}
          />
        </SettingsField>
        <SettingsField
          id="template-email-body"
          label={t("message")}
          help={t("lineRule")}
        >
          <Textarea
            id="template-email-body"
            rows={8}
            value={email.body}
            disabled={!canEdit}
            aria-describedby="template-email-body-note"
            onFocus={() => setEmailField("body")}
            onChange={(change) => setEmail({ body: change.target.value })}
          />
        </SettingsField>
        <div className="flex flex-wrap items-center gap-2">
          <VariableMenu
            event={event}
            disabled={!canEdit}
            onInsert={(token) =>
              insertAtCaret(`template-email-${emailField}`, email[emailField], token, (next) => setEmail({ [emailField]: next }))}
          />
          {channelReady("email") ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={sendingEmail}
              disabled={!canEdit || Boolean(problems.subject || problems.emailBody)}
              onClick={() => void sendTestEmail()}
            >
              {t("sendTestEmail")}
            </Button>
          ) : (
            <SetUpToTest label={t("setUpEmailToTest")} channel="email" />
          )}
        </div>
        {emailTestError ? (
          <p role="alert" className="text-body text-destructive">{emailTestError}</p>
        ) : (
          <p className="text-body text-muted-foreground">{orderEvent ? t("testEmailTo") : t("testEmailToSample")}</p>
        )}
        {usesStoreName(email.subject, email.body) ? <StoreNameNote store={store} /> : null}
        <div className="space-y-1.5">
          <p className="text-body font-medium">{t("preview")}</p>
          <p className="text-body text-muted-foreground">{orderEvent ? t("previewNote") : t("previewNoteSample")}</p>
          {/* A sandboxed document: the real email markup, no scripts, no navigation. */}
          <iframe
            title={t("emailPreview")}
            sandbox=""
            srcDoc={emailPreview.html}
            className="h-96 w-full rounded-lg border border-border bg-card"
          />
        </div>
      </SettingsCard>

      <SettingsCard
        title={channels("sms")}
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canEdit || sms.body === defaults.sms.body}
            onClick={() => setSmsBody(defaults.sms.body)}
          >
            {t("resetDefault")}
          </Button>
        }
      >
        {saved && !saved.includes("sms") ? (
          <p className="text-body text-muted-foreground">{t("channelOff", { channel: channels("sms") })}</p>
        ) : null}
        <SettingsField
          id="template-sms-body"
          label={t("message")}
          help={t("lineRule")}
        >
          <Textarea
            id="template-sms-body"
            rows={4}
            value={sms.body}
            disabled={!canEdit}
            aria-describedby="template-sms-body-note"
            onChange={(change) => setSmsBody(change.target.value)}
          />
        </SettingsField>
        <div className="flex flex-wrap items-center gap-2">
          <VariableMenu
            event={event}
            disabled={!canEdit}
            onInsert={(token) => insertAtCaret("template-sms-body", sms.body, token, setSmsBody)}
          />
          {channelReady("sms") ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canEdit || Boolean(problems.smsBody)}
              onClick={() => setSmsTestOpen(true)}
            >
              {t("sendTestSms")}
            </Button>
          ) : (
            <SetUpToTest label={t("setUpSmsToTest")} channel="sms" />
          )}
        </div>
        {usesStoreName(sms.body) ? <StoreNameNote store={store} /> : null}
        <div className="space-y-1.5">
          <p className="text-body font-medium">{t("preview")}</p>
          <p data-testid="sms-preview" className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-body">{smsPreview}</p>
          <SmsCounter text={smsPreview} />
          <p className="text-body text-muted-foreground">{orderEvent ? t("smsCountNote") : t("smsCountNoteSample")}</p>
        </div>
        <TestSmsDialog open={smsTestOpen} onOpenChange={setSmsTestOpen} event={event} body={sms.body} locale={locale} />
      </SettingsCard>

      {whatsappAllowed ? (
        <SettingsCard title={channels("whatsapp")}>
          <p className="text-body text-muted-foreground">
            {t("whatsappInfo", { template: rules.data?.whatsappTemplate.templateName ?? "order_status_update" })}
          </p>
        </SettingsCard>
      ) : null}
    </>
  );
}
