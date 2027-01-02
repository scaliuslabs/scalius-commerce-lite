// Settings → Notifications → Email: who sends the store's own email and who
// its marketing. Two cards on one page, because a key typed for one serves
// both and one save bar saves it. Each card says first how its sender stands:
// "Ready" only once a test was taken since the last change, for a service that
// accepts a key may still not deliver. A choice shows only its own fields,
// each with where to find it, and the test stands beside it.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { postApiV1AdminSettingsEmail, postApiV1AdminSettingsEmailTest } from "@scalius/api-client/sdk";
import { Alert } from "~/components/ui/alert";
import { Badge, type BadgeVariant } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ReadOnlyValue } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Segmented } from "~/components/ui/segmented";
import { usePermissions } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { useMessages } from "~/i18n";
import { emailStateMessages } from "~/i18n/email-state";
import { emailSenderMessages } from "~/i18n/settings-email";
import { appProvidersMessages } from "~/i18n/settings-app-providers";
import { readAdminApiError } from "~/lib/admin-api-error";
import { apiData } from "~/lib/api";
import { getServerFnError } from "~/lib/api-helpers";
import { appProvidersQuery, type AppProvider } from "~/lib/api-query-options/app-providers";
import { authQuery, customerRulesQuery, emailQuery } from "~/lib/api-query-options/settings-screens";
import { MerchantError } from "~/lib/merchant-error";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { useCommand } from "~/lib/use-command";
import { problemsAt } from "~/components/admin/shared/SaveBar";
import { AppProviderStatus } from "./AppProviderStatus";
import {
  fieldId,
  formatWhen,
  isBuiltIn,
  ROW_FIELDS,
  rowProblems,
  SERVICE_FIELDS,
  servicesFor,
  SES_REGIONS,
  troubleText,
  trialText,
  type EmailRow,
  type EmailSettings,
  type EmailTest,
  type SenderTrouble,
} from "./email-senders";
import { emailStateOf, emailStateWord, type EmailState } from "./email-state";
import { settingsMessages } from "~/i18n/settings";
import { SecretField } from "./SecretField";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsCardLoading, SettingsField } from "./SettingsPage";
import { SwitchedOffServices } from "./SwitchedOffServices";

const ROWS = ["store", "marketing"] as const;
const SAVED = [
  ...ROWS.flatMap((row) => [ROW_FIELDS[row].provider, ROW_FIELDS[row].sender]),
  ...Object.values(SERVICE_FIELDS).flatMap((fields) => fields.map(({ name }) => name)),
] as const;
type Form = ReturnType<typeof useSettingsForm<EmailSettings>>;

/** A choice's name inside a sentence: a built-in service's, an app's, or the sender that comes with the store. */
function useServiceName(apps: readonly AppProvider[]) {
  const t = useMessages(emailSenderMessages);
  return (id: string) => (id === "" ? t("includedSubject") : isBuiltIn(id) ? t(id) : apps.find((app) => app.id === id)?.name ?? id);
}

export function EmailSenders() {
  const t = useMessages(emailSenderMessages);
  const isOwner = usePermissions().isSuperAdmin;
  const apps = useQuery({ ...appProvidersQuery("email"), enabled: useProviderPortAccess("email").canView }).data ?? [];
  const nameOf = useServiceName(apps);
  const form = useSettingsForm<EmailSettings>({
    label: t("load"),
    queryKey: emailQuery.queryKey,
    fetchFn: emailQuery.queryFn,
    saveFn: async (draft, expectedRevision, changed) => {
      try {
        return await apiData(postApiV1AdminSettingsEmail({
          body: {
            expectedRevision,
            ...changed((values) => Object.fromEntries(SAVED.map((name) => [name, typeof values[name] === "string" ? values[name].trim() : values[name]])) as Partial<EmailSettings>),
          },
        }));
      } catch (error) {
        const api = readAdminApiError(error);
        if (api?.code !== "email_sender_refused") throw error;
        const { row, provider, problem } = api.details as { row: EmailRow } & { provider: string; problem: SenderTrouble["problem"] };
        const address = draft[ROW_FIELDS[row].sender].trim() || draft.sender.trim();
        throw new MerchantError(`${t("nothingSaved")} ${troubleText({ problem }, { id: provider, service: nameOf(provider), address })}`, { cause: error });
      }
    },
    invalidateQueryKeys: [customerRulesQuery.queryKey, authQuery.queryKey],
    defaultValues: {} as EmailSettings,
    canEdit: isOwner,
    problems: (values) => (values.rows ? problemsAt(Object.assign({}, ...ROWS.map((row) => rowProblems(row, values)))) : []),
    fields: (path) => (SAVED as readonly string[]).includes(path) ? fieldId(path) : undefined,
  });
  if (form.isLoadError) return <SettingsLoadFailure title={t("load")} onRetry={form.refetch} />;
  if (!form.values.rows) return <SettingsCardLoading />;
  return ROWS.map((row) => {
    const byHost = form.values.fixed.includes(ROW_FIELDS[row].provider);
    return isOwner && !byHost
      ? <SenderCard key={row} row={row} form={form} apps={apps} nameOf={nameOf} />
      : <SenderSummary key={row} row={row} settings={form.values} nameOf={nameOf} byHost={byHost} canTest={isOwner} />;
  });
}

const STATE_VARIANT: Record<EmailState, BadgeVariant> = { off: "secondary", incomplete: "warning", problem: "destructive", untested: "attention", trial: "warning", ready: "success" };

function StateBadge({ row, state }: { row: EmailRow; state: EmailState }) {
  const t = useMessages(emailStateMessages);
  return <Badge variant={STATE_VARIANT[state]} data-email-state={state}>{t(emailStateWord(row, state))}</Badge>;
}

/** What the merchant should know of this sender now, and what to do about it. */
function StateLine({ row, settings, nameOf }: { row: EmailRow; settings: EmailSettings; nameOf: (id: string) => string }) {
  const t = useMessages(emailSenderMessages);
  const status = settings.rows[row];
  const state = emailStateOf(status);
  const id = settings[ROW_FIELDS[row].provider];
  if (state === "problem") {
    return (
      <Alert variant="destructive">
        <p>{troubleText({ problem: status.problem!, until: status.until, line: status.line }, { id, service: nameOf(id), address: status.from })}</p>
        {status.problem === "limit" || row === "marketing" ? null : <p>{t("waiting")}</p>}
      </Alert>
    );
  }
  if (state === "trial") return <Alert variant="warning">{trialText(id)}</Alert>;
  // The choice "Nobody" says it.
  if (state === "off" && row === "marketing") return null;
  return (
    <p className="text-body text-muted-foreground">
      {state === "off" ? t("offStore") : state === "ready" ? t("ready", { time: formatWhen(status.testedAt!) }) : t(state)}
    </p>
  );
}

function CardTitle({ row, settings }: { row: EmailRow; settings: EmailSettings }) {
  const t = useMessages(emailSenderMessages);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-heading-sm">{t(`row.${row}`)}</h2>
        <StateBadge row={row} state={emailStateOf(settings.rows[row])} />
      </div>
      <p className="text-body text-muted-foreground">{t(`row.${row}.about`)}</p>
    </div>
  );
}

const CARD_ID = { store: "storeEmail", marketing: "marketingEmail" } as const;

/** For staff who may look but not change it, and for everybody where the store's host chose the service. */
function SenderSummary({ row, settings, nameOf, byHost, canTest }: { row: EmailRow; settings: EmailSettings; nameOf: (id: string) => string; byHost: boolean; canTest: boolean }) {
  const t = useMessages(emailSenderMessages);
  const common = useMessages(settingsMessages);
  const id = settings[ROW_FIELDS[row].provider];
  const status = settings.rows[row];
  return (
    <SettingsCard id={CARD_ID[row]} header={<CardTitle row={row} settings={settings} />}>
      <StateLine row={row} settings={settings} nameOf={nameOf} />
      {status.state === "off" ? null : (
        <>
          <ReadOnlyValue label={t("sendWith")} value={id === "" ? t("included") : nameOf(id)} />
          <ReadOnlyValue label={t("address")} value={status.from} />
        </>
      )}
      {byHost ? <p className="text-body text-muted-foreground">{common("fixedByHost")}</p> : row === "store" ? <p className="text-body text-muted-foreground">{t("ownerOnly")}</p> : null}
      {canTest && status.state !== "off" && status.state !== "incomplete" ? <TestButtons row={row} settings={settings} nameOf={nameOf} /> : null}
    </SettingsCard>
  );
}

function SenderCard({ row, form, apps, nameOf }: { row: EmailRow; form: Form; apps: readonly AppProvider[]; nameOf: (id: string) => string }) {
  const t = useMessages(emailSenderMessages);
  const { values, savedValues, setValue } = form;
  const { provider: choiceField, sender: senderField } = ROW_FIELDS[row];
  const id = values[choiceField];
  const choose = (next: string) => setValue(choiceField, next as EmailSettings[typeof choiceField]);
  const app = apps.find((candidate) => candidate.id === id);
  const chosen = id !== "" || (row === "store" && values.included !== null);
  // The keys are typed once: in the store's card where that uses the same service.
  const sharesKeys = row === "marketing" && isBuiltIn(id) && values.provider === id;
  const own = [choiceField, ...(chosen ? [senderField] : []), ...(isBuiltIn(id) ? SERVICE_FIELDS[id].map(({ name }) => name) : []), ...(row === "marketing" && chosen ? ["sender" as const] : [])];
  const edited = own.some((name) => values[name] !== savedValues[name]);
  return (
    <SettingsCard id={CARD_ID[row]} header={<CardTitle row={row} settings={savedValues} />}>
      {edited ? <p className="text-body text-muted-foreground">{t("saveToCheck")}</p> : <StateLine row={row} settings={savedValues} nameOf={nameOf} />}
      <SettingsField id={fieldId(choiceField)} label={t("sendWith")}>
        <RadioGroup value={id || (chosen || row === "marketing" ? "none" : "")} onValueChange={(next) => choose(next === "none" ? "" : next)}>
          {row === "marketing" ? <Choice value="none" label={t("nobody")} help={t("nobodyHelp")} /> : values.included ? <Choice value="none" label={t("included")} help={t("includedHelp")} /> : null}
          {servicesFor(row).map((service) => <Choice key={service} value={service} label={t(service)} help={t(`${service}Help`)} />)}
          {apps.map((candidate) => <AppChoice key={candidate.id} app={candidate} />)}
        </RadioGroup>
      </SettingsField>
      <SwitchedOffServices kind="email" onTurnedOn={choose} />
      {app ? <AppProviderStatus provider={app} /> : null}
      {sharesKeys ? <p className="text-body text-muted-foreground">{t("sameKeys", { service: nameOf(id) })}</p> : isBuiltIn(id) ? <ServiceFields id={id} form={form} /> : null}
      {chosen ? <Address row={row} form={form} nameOf={nameOf} /> : null}
      {chosen && !edited && savedValues.rows[row].state !== "off" && savedValues.rows[row].state !== "incomplete"
        ? <TestButtons row={row} settings={savedValues} nameOf={nameOf} />
        : null}
    </SettingsCard>
  );
}

function Choice({ value, label, help }: { value: string; label: string; help: string }) {
  return (
    <label className="flex min-h-11 items-start gap-2 py-1 text-body">
      <span className="flex h-lh items-center"><RadioGroupItem value={value} /></span>
      <span>
        {label}
        <span className="block text-muted-foreground">{help}</span>
      </span>
    </label>
  );
}

function AppChoice({ app }: { app: AppProvider }) {
  const t = useMessages(appProvidersMessages);
  return <Choice value={app.id} label={app.name} help={t("byApp", { app: app.appName })} />;
}

function ServiceFields({ id, form: { values, savedValues, setValue } }: { id: keyof typeof SERVICE_FIELDS; form: Form }) {
  const t = useMessages(emailSenderMessages);
  return SERVICE_FIELDS[id].map((field) => {
    const { name, label, help } = field;
    const control = fieldId(name);
    const shared = { id: control, label: t(label), help: t(help) };
    if ("secret" in field) {
      return (
        <SecretField
          key={name}
          {...shared}
          value={values[name] as string}
          saved={savedValues[name] as string}
          placeholder={"placeholder" in field ? field.placeholder : undefined}
          // Another service's key may go; the one in use is replaced, not removed.
          removable={false}
          onChange={(value) => setValue(name, value)}
        />
      );
    }
    return (
      <SettingsField key={name} {...shared}>
        {name === "sesRegion" ? (
          <SearchableSelect
            id={control}
            value={values.sesRegion}
            placeholder={t("chooseRegion")}
            triggerClassName="w-full"
            onValueChange={(value) => setValue("sesRegion", value)}
            options={SES_REGIONS.map(([region, place]) => ({ value: region, label: place, description: region }))}
          />
        ) : name === "smtpPort" ? (
          <Segmented
            aria-label={t("smtpPort")}
            value={String(values.smtpPort)}
            onValueChange={(port) => setValue("smtpPort", Number(port) as EmailSettings["smtpPort"])}
            options={[{ value: "587", label: "587", id: control }, { value: "465", label: "465" }]}
          />
        ) : (
          <Input
            id={control}
            value={values[name] as string}
            placeholder={"placeholder" in field ? field.placeholder : undefined}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setValue(name, event.target.value)}
          />
        )}
      </SettingsField>
    );
  });
}

/** What customers see, and where their answers go. */
function Address({ row, form: { values, setValue }, nameOf }: { row: EmailRow; form: Form; nameOf: (id: string) => string }) {
  const t = useMessages(emailSenderMessages);
  const { provider, sender } = ROW_FIELDS[row];
  const id = values[provider];
  const fixed = values.fixed.includes(sender) ? values[sender] : row === "store" && id === "" ? values.included?.from : null;
  const control = fieldId(sender);
  const help = row === "marketing" && values.sender.trim()
    ? t("addressHelpMarketing", { address: values.sender.trim() })
    : id === "" ? t("addressHelpIncluded") : id === "smtp" ? t("addressHelpSmtp") : t("addressHelp", { service: nameOf(id) });
  return (
    <div className="space-y-4 border-t border-border pt-4">
      {fixed ? <p className="text-body">{t("addressFixed", { address: fixed })}</p> : (
        <SettingsField id={control} label={t("address")} help={help} optional={row === "marketing" && Boolean(values.sender.trim())}>
          <Input
            id={control}
            type="email"
            value={values[sender]}
            placeholder="orders@yourshop.com"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => setValue(sender, event.target.value)}
          />
        </SettingsField>
      )}
      <p className="text-body text-muted-foreground">
        {values.replyTo ? t("replies", { address: values.replyTo }) : t("repliesNowhere")}{" "}
        <Link to="/admin/settings/store" hash="business" className="text-link hover:underline">{t(values.replyTo ? "changeContact" : "addContact")}</Link>
      </p>
    </div>
  );
}

/** A test through this sender alone, to the merchant or to the address answers go to, and what became of it. */
function TestButtons({ row, settings, nameOf }: { row: EmailRow; settings: EmailSettings; nameOf: (id: string) => string }) {
  const t = useMessages(emailSenderMessages);
  const queryClient = useQueryClient();
  const id = settings[ROW_FIELDS[row].provider];
  const service = nameOf(id);
  /** What became of it, or why it was not even tried. */
  const [result, setResult] = useState<EmailTest | string | null>(null);
  const test = useCommand({
    mutationFn: (to: "me" | "contact") => apiData(postApiV1AdminSettingsEmailTest({ body: { row, to } })),
    onMutate: () => setResult(null),
    onSuccess: setResult,
    onError: (error) => setResult(getServerFnError(error, t("testFailed"))),
    // Taken or refused, it says how this sender stands.
    onSettled: () => Promise.all([emailQuery.queryKey, customerRulesQuery.queryKey].map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
  });
  const button = (to: "me" | "contact", label: string) => (
    <Button type="button" variant="outline" className="h-auto max-w-full whitespace-normal wrap-anywhere" loading={test.isPending && test.variables === to} disabled={test.isPending && test.variables !== to} onClick={() => test.mutate(to)}>
      {label}
    </Button>
  );
  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap gap-2">
        {button("me", t("testMe"))}
        {settings.replyTo ? button("contact", t("testContact", { address: settings.replyTo })) : null}
      </div>
      {result === null ? null : typeof result === "string" ? <Alert variant="destructive">{result}</Alert> : result.problem ? (
        <Alert variant="destructive">
          {t("testRefused")} {result.problem === "trial" ? trialText(id) : troubleText(result as SenderTrouble, { id, service, address: settings.rows[row].from })}
        </Alert>
      ) : (
        <Alert variant="success">
          <p>{t(id === "" ? "testTakenIncluded" : "testTaken", { service, address: result.to })}</p>
          {settings.rows[row].trial === null ? <p>{t("testUnknownReach")}</p> : null}
        </Alert>
      )}
    </div>
  );
}
