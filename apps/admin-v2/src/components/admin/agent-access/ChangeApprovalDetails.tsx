import { formatList } from "@scalius/shared/locale-words";
import { useLocale, useMessages } from "~/i18n";
import { aiAccessMessages } from "~/i18n/settings-ai-access";
import type { BuiltInRoleKey } from "@scalius/shared/built-in-roles";
import type { ApprovalRecordKind } from "@scalius/shared/agent-approval";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { visibleParts } from "@scalius/shared/visible-text";
import { rolePermissionsText, targetRecordName, type ApprovalDescription, type PriceLine } from "./approval-describe";

// What the owner reads before approving an agent's change (black-box M7): who
// asks, by the connection's name and client, what it wants to do in a
// sentence, each fact under a label in the dashboard's language
// (approval-describe.ts), and which records it acts on, by product title, SKU,
// order number, customer, discount, category, collection, page or staff name.

type Messages = ReturnType<typeof useMessages<keyof typeof aiAccessMessages.en>>;

export interface ChangeRequester {
  name: string;
  client: string | null;
  kind: "oauth" | "pat" | "cli";
}

export interface ChangeTarget {
  kind: ApprovalRecordKind;
  total: number;
  /** Each record by its id, with the name stored for it (text anyone with edit rights wrote, null when it has none); a payment or chargeback with its amount, a role with what it may do. */
  records: Array<{ id: string; name: string | null; amount?: string; currency?: string; permissions?: string[]; builtInRole?: BuiltInRoleKey }>;
}

/** Records shown per kind before "Show all": a longer list is opened before Approve is offered. */
const AFFECTS_SHOWN = 10;

/**
 * What the change does, in the dashboard's language: the sentence (who asks
 * and what it wants to do), then each fact under its label. A label comes
 * from the dashboard's vocabulary and a row's kind, never from its text, so
 * nothing an agent or a record name says can pose as an amount or a target;
 * the agent's own words are quoted and marked as unchecked.
 */
export function ChangeApprovalSummary({
  description,
  requester,
  openedTexts = new Set<number>(),
  onOpenText,
}: {
  description: ApprovalDescription;
  requester: string | null;
  /** The long texts the person has opened, by their line. */
  openedTexts?: ReadonlySet<number>;
  onOpenText?: (line: number) => void;
}) {
  const t = useMessages(aiAccessMessages);
  const locale = useLocale();
  const actions = formatList(description.actions, locale);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-body">
        {actions
          ? requester ? t("changeWants", { requester, actions }) : t("changeWantsUnnamed", { actions })
          : t("changeDescription")}{" "}
        <span className="text-muted-foreground">{t("changeRunsOnce")}</span>
      </p>
      {description.lines.length > 0 ? (
        <dl className="flex flex-col gap-2">
          {description.lines.map((line, index) => (
            <div key={`${index}-${line.kind}`} className={cn("flex flex-col gap-0.5", line.kind === "change" && index > 0 && "border-t border-border pt-3")} data-row-kind={line.kind}>
              <dt className="text-body font-medium">{line.label}</dt>
              <dd className="text-body break-words text-muted-foreground">
                {line.long ? (
                  <LongText text={line.value} open={openedTexts.has(index)} onOpen={() => onOpenText?.(index)} words={line.kind === "words"} />
                ) : line.kind === "words" ? (
                  <>
                    <q><SeenText text={line.value} /></q> <span>({t("changeWordsHint")})</span>
                  </>
                ) : line.kind === "address" ? (
                  <span className="font-mono break-all text-foreground">{line.value}</span>
                ) : (
                  <span className={line.kind === "money" ? "text-foreground" : undefined}>{line.value}</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {description.allows.hosts.length > 0 ? <p className="text-body">{t("changeOutsideRemember", { hosts: formatList(description.allows.hosts, locale) })}</p> : null}
      {description.allows.addresses.length > 0 ? <p className="text-body">{t("changeOutsideRememberExact", { addresses: formatList(description.allows.addresses, locale) })}</p> : null}
      {description.prices.length > 0 ? <PriceTable prices={description.prices} /> : null}
      {description.hosts.map((host) => (
        <p key={host.shown} role="note" className="text-body text-destructive">
          {t(host.mixed ? "changeHostMixed" : "changeHostForeign", { host: host.shown })} <span className="font-mono break-all">{host.opens}</span>
        </p>
      ))}
    </div>
  );
}

/** Text with nothing in it unseen: a character that draws nothing, or turns the direction, stands as its code. */
function SeenText({ text }: { text: string }) {
  return visibleParts(text).map((part, index) => part.hidden
    ? <mark key={index} className="rounded-sm bg-destructive/15 px-0.5 font-mono text-destructive">{part.text}</mark>
    : <bdi key={index}>{part.text}</bdi>);
}

/** Lines at each end that stay in view: what a script does is as often in its last line as in its first. */
const ENDS_SHOWN = 3;
const LOOKS_LIKE_CODE = /<\/?[a-z!]|[{};]\s*$|=>|function\s*\(|:\/\//im;

/**
 * A long text, all of it: its first and last lines are always in view, the
 * whole of it scrolls between them once opened, and the page offers Approve
 * only after that. Code is set as code.
 */
function LongText({ text, open, onOpen, words }: { text: string; open: boolean; onOpen: () => void; words: boolean }) {
  const t = useMessages(aiAccessMessages);
  const lines = text.split("\n").flatMap((line) => line.length <= 160 ? [line] : line.match(/.{1,160}/gsu) ?? [line]);
  const short = lines.length <= ENDS_SHOWN * 2;
  const font = LOOKS_LIKE_CODE.test(text) ? "font-mono" : "";
  const block = (part: readonly string[]) => <div dir="ltr" className={cn("whitespace-pre-wrap break-all text-foreground", font)}><SeenText text={part.join("\n")} /></div>;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
      {words ? <span>{t("changeWordsHint")}</span> : null}
      {short && open ? block(lines) : (
        <>
          {block(lines.slice(0, ENDS_SHOWN))}
          {open ? (
            <div role="region" aria-label={t("changeTextWhole")} tabIndex={0} className="max-h-96 overflow-y-auto rounded-md bg-muted p-2">{block(lines)}</div>
          ) : (
            <Button type="button" variant="outline" size="sm" className="w-fit" onClick={onOpen}>{t("changeTextOpen", { count: Array.from(text).length })}</Button>
          )}
          {block(lines.slice(-ENDS_SHOWN))}
        </>
      )}
    </div>
  );
}

/** Every price the change sets, none left out: what it is, what it becomes, and by how much, the largest change first. */
function PriceTable({ prices }: { prices: readonly PriceLine[] }) {
  const t = useMessages(aiAccessMessages);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-body">
        <caption className="pb-2 text-start font-medium">{t("changePrices", { count: prices.length })}</caption>
        <thead>
          <tr className="border-b border-border text-start text-muted-foreground">
            <th scope="col" className="py-2 pe-3 text-start font-medium">{t("changePriceProduct")}</th>
            <th scope="col" className="py-2 pe-3 text-end font-medium">{t("changePriceOld")}</th>
            <th scope="col" className="py-2 pe-3 text-end font-medium">{t("changePriceNew")}</th>
            <th scope="col" className="py-2 text-end font-medium">{t("changePriceChange")}</th>
          </tr>
        </thead>
        <tbody>
          {prices.map((price, index) => (
            <tr key={index} className="border-b border-border last:border-b-0">
              <th scope="row" className="py-2 pe-3 text-start font-normal break-words">{price.name}</th>
              <td className="py-2 pe-3 text-end whitespace-nowrap">{price.before ?? t("changePriceNone")}</td>
              <td className="py-2 pe-3 text-end whitespace-nowrap">{price.after}</td>
              <td className={cn("py-2 text-end whitespace-nowrap", price.large && "font-medium text-destructive")}>{price.change ?? t("changePriceFirst")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Records whose name a customer wrote: marked, since anyone can sign up as anything. */
const NAMED_BY_CUSTOMERS: ReadonlySet<ApprovalRecordKind> = new Set(["customer", "shopping_session", "dispute"]);

/** "Claude Code via Scalius CLI", or "CI (Access key)" for a key without a client. */
export function changeRequesterText(t: Messages, requester: ChangeRequester | null | undefined): string | null {
  if (!requester) return null;
  const kind = t(`kind_${requester.kind}`);
  const name = requester.name || kind;
  if (requester.client && requester.client !== requester.name) {
    return t("changeRequesterVia", { name, client: requester.client });
  }
  return t("changeRequesterKind", { name, kind });
}

/** The kinds whose list is longer than shown and not opened yet: Approve waits until each is. */
export function closedTargetLists(targets: readonly ChangeTarget[], opened: ReadonlySet<string>): string[] {
  return targets.filter((target) => target.records.length > AFFECTS_SHOWN && !opened.has(target.kind)).map((target) => target.kind);
}

/**
 * Every record a change acts on, by kind: its count, then each by the name
 * staff call it with its id beside (a role with what it may do). A long
 * list shows its first records and "Show all", and the page offers Approve
 * only once every list is open, so a person approves what they have seen.
 */
export function ChangeApprovalTargets({
  targets,
  opened = new Set<string>(),
  onOpen,
}: {
  targets: readonly ChangeTarget[];
  opened?: ReadonlySet<string>;
  onOpen?: (kind: string) => void;
}) {
  const t = useMessages(aiAccessMessages);
  const locale = useLocale();
  if (targets.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-body font-medium">{t("changeAffects")}</p>
      <ul className="flex flex-col gap-3">
        {targets.map((target) => {
          const open = opened.has(target.kind) || target.records.length <= AFFECTS_SHOWN;
          const shown = open ? target.records : target.records.slice(0, AFFECTS_SHOWN);
          return (
            <li key={target.kind} className="flex flex-col gap-1">
              <span className="text-body">{t(`target_${target.kind}`, { count: target.total })}</span>
              <ul className={cn("flex list-disc flex-col gap-0.5 ps-5 text-body text-muted-foreground", open && target.records.length > AFFECTS_SHOWN && "max-h-96 overflow-y-auto")}>
                {shown.map((record) => (
                  <li key={record.id} className="break-words">
                    {/* The id beside the name: two records alike (a rename, two namesakes) stay apart. */}
                    {targetRecordName(target.kind, record, locale) ?? t("changeNameMissing")}
                    {" "}<span className="font-mono">({record.id})</span>
                    {record.name !== null && NAMED_BY_CUSTOMERS.has(target.kind) ? <span> ({t("changeNamedByCustomer")})</span> : null}
                    {target.kind === "role" && record.permissions ? (
                      <span className="block">{rolePermissionsText(record.permissions, locale)}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
              {open ? null : (
                <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => onOpen?.(target.kind)}>
                  {t("changeShowAll", { count: target.records.length })}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
