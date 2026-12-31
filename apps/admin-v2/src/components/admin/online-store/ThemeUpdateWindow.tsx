/**
 * What an app's new release changes in the theme, for the merchant who asks
 * (most press Update and never open this): place by place, each ticked and
 * openable, named as the editor names it (theme-update-text.ts). What he
 * changed himself stands first and stays his, each with the new one a press
 * away. A place the draft would not save with says that it stays as it is
 * before he takes the rest (the server's `leftOut`); no word of its checks is
 * shown. `compare`: the installed release against his theme as it is, with
 * nothing ticked.
 */
import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { postApiV1AdminSettingsThemeTemplateUpdate } from "@scalius/api-client/sdk";
import { formatList } from "@scalius/shared/locale-words";
import { wordsIn, type AppWords } from "@scalius/shared/plugins/reader-text";
import type { StorefrontSection, StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Skeleton } from "~/components/ui/skeleton";
import { getLocale, useMessages } from "~/i18n";
import { themePageMessages } from "~/i18n/theme-page";
import { themeUpdateMessages } from "~/i18n/theme-update";
import { apiData } from "~/lib/api";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { sameFormValue } from "~/lib/form-values";
import { languageName } from "~/lib/language-name";
import { UPDATE_PLACES, themeUpdateQueryOptions, updatePlaceOf, type ThemeUpdate, type ThemeUpdateItem, type UpdatePlaceId } from "./theme-update";
import { isUnset, useUpdatePlace, type UpdatePlace } from "./theme-update-text";
import { staysText } from "./use-theme-actions";

const useCopy = () => useMessages(themeUpdateMessages);
type Copy = ReturnType<typeof useCopy>;

/** Most of his own changes listed before he asks for all of them. */
const OWN_LISTED = 4;

/** A colour the merchant sees as a colour. */
const HEX = /^#[0-9a-f]{6}$/i;

/** A colour as its swatch and code; anything else by its name. */
function Shown({ text }: { text: string }) {
  if (!HEX.test(text)) return <>{text}</>;
  return (
    <span className="inline-flex items-center gap-1">
      <span aria-hidden className="inline-block size-3 rounded-xs border border-border bg-(--swatch)" style={{ "--swatch": text } as CSSProperties} />
      <code>{text}</code>
    </span>
  );
}

/** A list member by the words in it, or by the choice it is (a tab that opens the offers); null when neither names it. */
function memberName(member: unknown, value: UpdatePlace["value"]): string | null {
  if (!member || typeof member !== "object") return value(member);
  const record = member as Record<string, unknown>;
  const words = ["label", "title", "heading", "name", "text", "question", "quote"].map((key) => record[key]).find((each): each is string => typeof each === "string" && each.trim() !== "");
  return words ?? value(record.kind);
}

/** What a list gains, loses and changes, by its members' names; null when one of them has none. */
function listDifference(mine: unknown, theirs: unknown, value: UpdatePlace["value"], t: Copy): string | null {
  const locale = getLocale();
  const [before, after] = [mine, theirs].map((list) => (Array.isArray(list) ? list : []).map((member) => [memberName(member, value), member] as const));
  if ([...before!, ...after!].some(([name]) => name === null)) return null;
  const [old, next] = [new Map(before as Array<readonly [string, unknown]>), new Map(after as Array<readonly [string, unknown]>)];
  const added = [...next.keys()].filter((name) => !old.has(name));
  const removed = [...old.keys()].filter((name) => !next.has(name));
  const changed = [...next.keys()].filter((name) => old.has(name) && !sameFormValue(old.get(name), next.get(name)));
  const parts = [
    added.length > 0 ? t("listAdded", { items: formatList(added, locale) }) : null,
    removed.length > 0 ? t("listRemoved", { items: formatList(removed, locale) }) : null,
    changed.length > 0 ? t("listChanged", { items: formatList(changed, locale) }) : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" ") : t("listOrder");
}

/** One change in words; those of a place that have no name of their own share a line, and are taken or left together. */
interface Line {
  id: string;
  place: UpdatePlaceId;
  label: string;
  items: ThemeUpdateItem[];
  help: ReactNode;
  /** His value and the new one, where he set it himself. */
  values?: readonly [mine: string, theirs: string];
}

/** His value beside the new one, the one that will stand in the ink of the page. */
function Values({ values: [mine, theirs], taken }: { values: readonly [string, string]; taken: boolean }) {
  const t = useCopy();
  return (
    <span className="flex flex-wrap gap-x-4 text-muted-foreground">
      <span className={taken ? undefined : "text-foreground"}>{t("mine")}: <Shown text={mine || t("empty")} /></span>
      <span className={taken ? "text-foreground" : undefined}>{t("theirs")}: <Shown text={theirs || t("empty")} /></span>
    </span>
  );
}

/** Places that are one part of the shop: under their name a change is said by its setting alone. */
const ONE_PART: ReadonlySet<UpdatePlaceId> = new Set(["colors", "cards", "listing", "product", "footer"]);

/** The changes as lines, in the words of the editor. `own`: his value beside the new one; `alone`: they do not stand under their place. */
function useLines(theme: StorefrontThemeDocument, workspace: ThemeWorkspaceDocument, name: string, sectionName: (section: StorefrontSection) => string) {
  const t = useCopy();
  const placeOf = useUpdatePlace(theme, workspace.apps, sectionName);
  /** What a set value changes, in words; nothing when nothing names its values. */
  const changeText = (item: ThemeUpdateItem, { value }: UpdatePlace, own: boolean): Pick<Line, "help" | "values"> => {
    if (Array.isArray(item.mine) || Array.isArray(item.theirs)) return { help: listDifference(item.mine, item.theirs, value, t) };
    const [from, to] = [isUnset(item.mine) ? "" : value(item.mine), isUnset(item.theirs) ? "" : value(item.theirs)];
    if (from === null || to === null) return { help: null };
    if (own) return { help: null, values: [from, to] };
    if (to === "") return { help: t("emptied") };
    if (HEX.test(to)) return { help: <>{from ? <><Shown text={from} /> → </> : null}<Shown text={to} /></> };
    return { help: from === "" ? t("now", { to }) : t("fromTo", { from, to }) };
  };
  return (items: readonly ThemeUpdateItem[], own: boolean, alone = false): Line[] => {
    const found: Line[] = [];
    /** Changes with no name of their own, by what they sit in. */
    const shared = new Map<string, Line>();
    const add = (item: ThemeUpdateItem, label: string, help: ReactNode = null, more: Partial<Line> = {}) => found.push({ id: item.id, place: updatePlaceOf(item), label, items: [item], help, ...more });
    for (const item of items) {
      if (item.area === "words") add(item, t("speaks", { name, language: languageName(item.path[1]!, getLocale()) }));
      else if (item.area === "layouts") {
        const layout = wordsIn(((item.theirs ?? item.mine) as { name: AppWords }).name, getLocale());
        add(item, t(item.change === "add" ? "newLayout" : item.change === "remove" ? "withoutLayout" : "layout", { name: layout }), own ? t("removedLayout") : null);
      } else if (item.change === "order") add(item, t("order"));
      else {
        const at = placeOf(item);
        if (item.change === "add") {
          const replaced = item.replaces ? theme.pages.home.find((each) => each.id === item.replaces) : undefined;
          add(item, t("newSection", { name: at.place }), replaced ? t("replaces", { name: sectionName(replaced) }) : own ? t("removedSection") : null);
        } else if (item.change === "remove") add(item, t("withoutSection", { name: at.place }), own ? t("droppedSection") : null);
        else if (at.setting !== null) add(item, !alone && ONE_PART.has(updatePlaceOf(item)) ? at.setting : t("setting", { place: at.place, setting: at.setting }), null, changeText(item, at, own));
        else {
          const line = shared.get(at.place) ?? { id: item.id, place: updatePlaceOf(item), label: at.place, items: [], help: null };
          if (line.items.length === 0) {
            shared.set(at.place, line);
            found.push(line);
          }
          line.items.push(item);
          line.help = line.items.length > 1 ? t("changes", { count: line.items.length }) : null;
        }
      }
    }
    return found;
  };
}

/** A place: ticked, half ticked or not, and opened into its changes, each with its own tick. */
function PlaceRow({ name, lines, taking, note, disabled, onSet }: {
  name: string;
  lines: readonly Line[];
  taking: (item: ThemeUpdateItem) => boolean;
  note: string;
  disabled: boolean;
  onSet: (items: readonly ThemeUpdateItem[], take: boolean) => void;
}) {
  const t = useCopy();
  const id = useId();
  const [open, setOpen] = useState(false);
  const items = lines.flatMap((line) => line.items);
  const taken = items.filter(taking).length;
  return (
    <li className="border-t border-border first:border-t-0">
      <div className="flex items-start gap-3 py-2.5 sm:pointer-fine:py-2">
        <span className="flex h-lh items-center"><Checkbox id={id} checked={taken === 0 ? false : taken === items.length ? true : "indeterminate"} disabled={disabled} onCheckedChange={() => onSet(items, taken < items.length)} /></span>
        <div className="min-w-0 flex-1">
          <label htmlFor={id} className="block text-body font-medium">{name}</label>
          {note && taken > 0 ? <p className="text-body text-muted-foreground" data-update-stays>{note}</p> : null}
        </div>
        <button type="button" aria-expanded={open} aria-controls={`${id}-changes`} onClick={() => setOpen(!open)} className="-my-2.5 flex min-h-11 items-center gap-1 rounded-lg px-2 text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:pointer-fine:-my-1.5 sm:pointer-fine:min-h-8">
          {t("changes", { count: items.length })}<span className="sr-only">, {name}</span>
          <ChevronDown aria-hidden="true" className={cn("size-4", open && "rotate-180")} />
        </button>
      </div>
      {open ? (
        <ul id={`${id}-changes`} className="space-y-2 pb-3 ps-7">
          {lines.map((line) => (
            <li key={line.id} className="flex items-start gap-3">
              <span className="flex h-lh items-center"><Checkbox id={`${id}-${line.id}`} checked={taking(line.items[0]!)} disabled={disabled} onCheckedChange={() => onSet(line.items, !taking(line.items[0]!))} /></span>
              <span className="min-w-0 flex-1 text-body wrap-anywhere">
                <label htmlFor={`${id}-${line.id}`} className="block">{line.label}</label>
                {line.values ? <Values values={line.values} taken={taking(line.items[0]!)} /> : line.help ? <span className="block text-muted-foreground">{line.help}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function Changes({ update, compare, workspace, name, sectionName, canEdit, busy, taking: submitting, onClose, onTake }: {
  update: ThemeUpdate;
  compare: boolean;
  workspace: ThemeWorkspaceDocument;
  name: string;
  sectionName: (section: StorefrontSection) => string;
  canEdit: boolean;
  busy: boolean;
  taking: boolean;
  onClose: () => void;
  onTake: (take: readonly string[]) => void;
}) {
  const t = useCopy();
  const words = useMessages(themePageMessages);
  const linesOf = useLines(workspace.draft.theme as StorefrontThemeDocument, workspace, name, sectionName);
  /** Ids whose first answer he turned round: an improvement left out, or a new one taken over his own. */
  const [turned, setTurned] = useState<ReadonlySet<string>>(new Set());
  const [allOwn, setAllOwn] = useState(false);
  const taking = (item: ThemeUpdateItem) => (item.kind === "improvement") !== turned.has(item.id);
  const set = (items: readonly ThemeUpdateItem[], take: boolean) => setTurned((before) => {
    const next = new Set(before);
    for (const item of items) if (taking(item) !== take && !next.delete(item.id)) next.add(item.id);
    return next;
  });
  const take = update.items.filter(taking).map((item) => item.id);
  // What would not save with his own choice, asked again with every tick, so a place never promises what it can't take.
  const { draft } = workspace;
  const check = useQuery({
    queryKey: ["theme-template-update-check", update.digest, draft.revision, compare, take.join("\n")],
    queryFn: async () => (await apiData(postApiV1AdminSettingsThemeTemplateUpdate({
      body: { expectedDraftRevision: draft.revision, basePublishedRevision: draft.basePublishedRevision, digest: update.digest, take, compare, dryRun: true },
    }))).leftOut,
    enabled: canEdit && turned.size > 0 && take.length > 0,
    placeholderData: keepPreviousData,
  });
  const leftOut = turned.size > 0 ? check.data ?? [] : update.leftOut;
  const own = compare ? [] : linesOf(update.items.filter((item) => item.kind === "conflict"), true, true);
  const lines = linesOf(compare ? update.items : update.items.filter((item) => item.kind === "improvement"), compare);
  const disabled = !canEdit || busy;
  return (
    <>
      <div className="flex flex-col gap-4">
        {own.length > 0 ? (
          <section aria-labelledby="theme-update-own" className="flex flex-col gap-1">
            <h3 id="theme-update-own" className="text-heading-sm">{t("yours")}</h3>
            <ul>
              {(allOwn ? own : own.slice(0, OWN_LISTED)).map((line) => {
                const taken = taking(line.items[0]!);
                return (
                  <li key={line.id} data-update-own={line.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border py-2 first:border-t-0">
                    <span className="min-w-0 flex-1 basis-60 text-body wrap-anywhere"><span className="block">{line.label}</span>{line.values ? <Values values={line.values} taken={taken} /> : line.help ? <span className="block text-muted-foreground">{line.help}</span> : null}</span>
                    {canEdit ? <Button type="button" variant={taken ? "secondary" : "outline"} size="sm" disabled={busy} aria-label={`${t(taken ? "keepMine" : "useNew")}: ${line.label}`} onClick={() => set(line.items, !taken)}>{t(taken ? "keepMine" : "useNew")}</Button> : null}
                  </li>
                );
              })}
            </ul>
            {!allOwn && own.length > OWN_LISTED ? <span><Button type="button" variant="link" size="sm" onClick={() => setAllOwn(true)}>{t("showAll", { count: own.length })}</Button></span> : null}
          </section>
        ) : null}
        <ul className="rounded-xl border border-border px-3">
          {UPDATE_PLACES.map((place) => {
            const here = lines.filter((line) => line.place === place);
            const stays = leftOut.map((left) => ({ ...left, itemIds: left.itemIds.filter((id) => here.some((line) => line.items.some((item) => item.id === id))) })).filter((left) => left.itemIds.length > 0);
            return here.length === 0 ? null : <PlaceRow key={place} name={words(`place_${place}`)} lines={here} taking={taking} note={staysText(update, stays, words)} disabled={disabled} onSet={set} />;
          })}
        </ul>
        {canEdit && take.length === 0 ? <p className="text-body text-muted-foreground">{t("nothingChosen")}</p> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{words("close")}</Button>
        {canEdit ? <Button type="button" disabled={take.length === 0 || (busy && !submitting)} loading={submitting} onClick={() => onTake(take)}>{t(compare ? "takeChosen" : "take")}</Button> : null}
      </DialogFooter>
    </>
  );
}

export function ThemeUpdateWindow({ open, compare, workspace, name, sectionName, canEdit, busy, taking, onOpenChange, onTake }: {
  open: boolean;
  /** Against the theme as it is, rather than the release it stands on. */
  compare: boolean;
  workspace: ThemeWorkspaceDocument;
  /** The theme's name. */
  name: string;
  sectionName: (section: StorefrontSection) => string;
  canEdit: boolean;
  busy: boolean;
  taking: boolean;
  onOpenChange: (open: boolean) => void;
  onTake: (update: ThemeUpdate, take: readonly string[]) => void;
}) {
  const t = useCopy();
  const words = useMessages(themePageMessages);
  const { data: update, isPending } = useQuery({ ...themeUpdateQueryOptions(workspace.draft, compare), enabled: open });
  const close = () => onOpenChange(false);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!taking) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-160" data-theme-update>
        <DialogHeader>
          <DialogTitle>{t(compare ? "compareTitle" : "title", { name })}</DialogTitle>
          <DialogDescription>{t(compare ? "compareHelp" : "help")}</DialogDescription>
        </DialogHeader>
        {update ? (
          // Another proposal is another set of answers.
          <Changes key={update.digest} update={update} compare={compare} workspace={workspace} name={name} sectionName={sectionName} canEdit={canEdit} busy={busy} taking={taking} onClose={close} onTake={(take) => onTake(update, take)} />
        ) : (
          <>
            {isPending ? <Skeleton className="h-40" /> : <p className="text-body">{t("same")}</p>}
            <DialogFooter><Button type="button" variant="outline" onClick={close}>{words("close")}</Button></DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
