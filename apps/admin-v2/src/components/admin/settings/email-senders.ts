// What the Email page asks of each built-in service, and what it says of one
// that does not work. Data and words only; the page is EmailSenders.tsx.
import type { getApiV1AdminSettingsEmail, postApiV1AdminSettingsEmailTest } from "@scalius/api-client/sdk";
import { publicServerName } from "@scalius/shared/server-name";
import { isEmailAddress } from "@scalius/shared/text-scan";
import { wordsIn, type AppWords } from "@scalius/shared/plugins/reader-text";
import { formatDateTime, getLocale, hasMessage, translate } from "~/i18n";
import { emailSenderMessages } from "~/i18n/settings-email";
import type { ApiResult } from "~/lib/api";

export type EmailSettings = ApiResult<typeof getApiV1AdminSettingsEmail>;
export type EmailTest = ApiResult<typeof postApiV1AdminSettingsEmailTest>;
export type EmailRow = keyof EmailSettings["rows"];
type Word = keyof (typeof emailSenderMessages)["en"];

/** The choice and the address of each row, by their names in the settings. */
export const ROW_FIELDS = {
  store: { provider: "provider", sender: "sender" },
  marketing: { provider: "marketingProvider", sender: "marketingSender" },
} as const;

/** Every key of a built-in service, in the order its own pages give them. */
export const SERVICE_FIELDS = {
  resend: [{ name: "resendApiKey", label: "resendKey", help: "resendKeyHelp", secret: true, placeholder: "re_…" }],
  ses: [
    { name: "sesRegion", label: "sesRegion", help: "sesRegionHelp" },
    { name: "sesAccessKeyId", label: "sesKeyId", help: "sesKeyIdHelp", placeholder: "AKIA…" },
    { name: "sesSecretAccessKey", label: "sesSecret", help: "sesSecretHelp", secret: true },
  ],
  smtp: [
    { name: "smtpHost", label: "smtpHost", help: "smtpHostHelp", placeholder: "smtp.gmail.com" },
    { name: "smtpPort", label: "smtpPort", help: "smtpPortHelp" },
    { name: "smtpUser", label: "smtpUser", help: "smtpUserHelp", placeholder: "orders@yourshop.com" },
    { name: "smtpPassword", label: "smtpPassword", help: "smtpPasswordHelp", secret: true },
  ],
  cloudflare: [
    { name: "cloudflareAccountId", label: "cloudflareAccount", help: "cloudflareAccountHelp" },
    { name: "cloudflareApiToken", label: "cloudflareToken", help: "cloudflareTokenHelp", secret: true },
  ],
} as const satisfies Record<string, ReadonlyArray<{ name: keyof EmailSettings; label: Word; help: Word; secret?: boolean; placeholder?: string }>>;
export type BuiltInService = keyof typeof SERVICE_FIELDS;
const BUILT_IN_SERVICES = Object.keys(SERVICE_FIELDS) as BuiltInService[];

/** Cloudflare's terms allow no marketing. */
export const servicesFor = (row: EmailRow) => BUILT_IN_SERVICES.filter((id) => row === "store" || id !== "cloudflare");

export const isBuiltIn = (id: string): id is BuiltInService => id in SERVICE_FIELDS;

/** The names Amazon gives the regions where SES sends. */
export const SES_REGIONS: ReadonlyArray<readonly [id: string, name: string]> = [
  ["us-east-1", "US East (N. Virginia)"], ["us-east-2", "US East (Ohio)"], ["us-west-1", "US West (N. California)"], ["us-west-2", "US West (Oregon)"],
  ["af-south-1", "Africa (Cape Town)"],
  ["ap-east-2", "Asia Pacific (Taipei)"], ["ap-south-1", "Asia Pacific (Mumbai)"], ["ap-south-2", "Asia Pacific (Hyderabad)"],
  ["ap-southeast-1", "Asia Pacific (Singapore)"], ["ap-southeast-2", "Asia Pacific (Sydney)"], ["ap-southeast-3", "Asia Pacific (Jakarta)"],
  ["ap-southeast-4", "Asia Pacific (Melbourne)"], ["ap-southeast-5", "Asia Pacific (Malaysia)"], ["ap-southeast-7", "Asia Pacific (Thailand)"],
  ["ap-northeast-1", "Asia Pacific (Tokyo)"], ["ap-northeast-2", "Asia Pacific (Seoul)"], ["ap-northeast-3", "Asia Pacific (Osaka)"],
  ["ca-central-1", "Canada (Central)"], ["ca-west-1", "Canada West (Calgary)"],
  ["eu-central-1", "Europe (Frankfurt)"], ["eu-central-2", "Europe (Zurich)"], ["eu-west-1", "Europe (Ireland)"], ["eu-west-2", "Europe (London)"],
  ["eu-west-3", "Europe (Paris)"], ["eu-south-1", "Europe (Milan)"], ["eu-south-2", "Europe (Spain)"], ["eu-north-1", "Europe (Stockholm)"],
  ["il-central-1", "Israel (Tel Aviv)"], ["me-south-1", "Middle East (Bahrain)"], ["me-central-1", "Middle East (UAE)"],
  ["mx-central-1", "Mexico (Central)"], ["sa-east-1", "South America (São Paulo)"],
];

const say = (key: Word, values?: Record<string, string>) => translate(emailSenderMessages, key, values);

/** "Jan 2, 6:00 AM", in the reader's own digits. */
export const formatWhen = (iso: string) => formatDateTime(new Date(iso), { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** The control of a service's field, or of a row's address. */
export const fieldId = (name: string) => `email-${name}`;

/** What a row still needs before it can be saved, by control. */
export function rowProblems(row: EmailRow, values: EmailSettings): Record<string, string | false> {
  const id = values[ROW_FIELDS[row].provider];
  if (!id && (row === "marketing" || !values.included)) return {};
  const address = values[ROW_FIELDS[row].sender].trim();
  const needsAddress = row === "store" ? Boolean(id) || !values.included?.from : !values.sender.trim();
  const problems: Record<string, string | false> = {
    [fieldId(ROW_FIELDS[row].sender)]: address ? !isEmailAddress(address) && say("invalidAddress") : needsAddress && say("required"),
  };
  if (!isBuiltIn(id)) return problems;
  for (const { name } of SERVICE_FIELDS[id]) problems[fieldId(name)] = !String(values[name]).trim() && say("required");
  if (id === "smtp" && values.smtpHost.trim() && !publicServerName(values.smtpHost)) problems[fieldId("smtpHost")] = say("invalidServer");
  return problems;
}

export interface SenderTrouble { problem: NonNullable<EmailTest["problem"]>; until?: string | null; line?: EmailTest["line"] }

/** Why a service does not send, in one or two sentences, its own line for the merchant last. */
export function troubleText({ problem, until, line }: SenderTrouble, { id, service, address }: { id: string; service: string; address: string }): string {
  const own = `problem.${problem}.${id}`;
  const key = until && (problem === "limit" || problem === "busy") ? `problem.${problem}.until` as const : hasMessage(emailSenderMessages, own) ? own : `problem.${problem}` as Word;
  return [
    say(key, { service, address, time: until ? formatWhen(until) : "" }),
    line ? wordsIn(line as AppWords, getLocale()) : "",
  ].filter(Boolean).join(" ");
}

/** What to do about a trial mode there. */
export function trialText(id: string): string {
  const own = `trial.${id}`;
  return [say("trial.any"), hasMessage(emailSenderMessages, own) ? say(own) : ""].filter(Boolean).join(" ");
}
