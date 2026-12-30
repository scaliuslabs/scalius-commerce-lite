/**
 * Themes → "Theme update": what an app's new release of the draft's template
 * brings (`GET /theme/template-update`, a three-way merge with the release
 * the store applied), each change by the names the editor uses
 * (theme-update-text.ts). Improvements (parts the merchant never changed) are
 * ticked; each conflict ("the theme now suggests X; you have Y") stays the
 * merchant's unless they tick it. "Put in draft" takes the choice into the
 * draft (the draft it replaces kept in the history), where Preview and
 * Publish on the current theme card take over; "Keep my theme as it is"
 * takes nothing and the same update is not offered again. A store with no
 * record of the release it applied can compare with the installed release,
 * every difference its own choice.
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  getApiV1AdminSettingsThemeTemplateUpdate,
  postApiV1AdminSettingsThemeTemplateUpdate,
} from "@scalius/api-client/sdk";
import { wordsIn, type AppWords } from "@scalius/shared/plugins/reader-text";
import type { StorefrontSection, StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { getLocale, useMessages } from "~/i18n";
import { formatList } from "@scalius/shared/locale-words";
import { onlineStoreMessages } from "~/i18n/online-store";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { apiData, type ApiResult } from "~/lib/api";
import { sameFormValue } from "~/lib/form-values";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import { languageName } from "~/lib/language-name";
import { SectionCard, actionErrorText } from "./shared";
import { isUnset, useUpdatePlace, type UpdatePlace } from "./theme-update-text";

type Update = NonNullable<ApiResult<typeof getApiV1AdminSettingsThemeTemplateUpdate>["update"]>;
type Item = Update["items"][number];
const useCopy = () => useMessages(onlineStoreMessages);
type Messages = ReturnType<typeof useCopy>;

const themeTemplateUpdateKey = (compare: boolean) => ["theme-template-update", compare] as const;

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
function listDifference(mine: unknown, theirs: unknown, value: UpdatePlace["value"], t: Messages): string | null {
  const locale = getLocale();
  const [before, after] = [Array.isArray(mine) ? mine : [], Array.isArray(theirs) ? theirs : []].map((list) => list.map((member) => [memberName(member, value), member] as const));
  if ([...before!, ...after!].some(([name]) => name === null)) return null;
  const [old, next] = [new Map(before as Array<readonly [string, unknown]>), new Map(after as Array<readonly [string, unknown]>)];
  const added = [...next.keys()].filter((name) => !old.has(name));
  const removed = [...old.keys()].filter((name) => !next.has(name));
  const changed = [...next.keys()].filter((name) => old.has(name) && !sameFormValue(old.get(name), next.get(name)));
  const parts = [
    added.length > 0 ? t("themeUpdateListAdded", { items: formatList(added, locale) }) : null,
    removed.length > 0 ? t("themeUpdateListRemoved", { items: formatList(removed, locale) }) : null,
    changed.length > 0 ? t("themeUpdateListChanged", { items: formatList(changed, locale) }) : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" ") : t("themeUpdateListOrder");
}

/** One line of the card: its items are taken or left together (what has no name of its own shares its place's line). */
interface Line {
  id: string;
  label: string;
  items: Item[];
  help: ReactNode;
}

export function ThemeUpdateCard({ draft, theme, apps, templateName, sectionName, canEdit, onTaken }: {
  draft: { revision: number; basePublishedRevision: number; template: string | null };
  /** The draft, whose sections and parts name the changes. */
  theme: StorefrontThemeDocument;
  apps: readonly ThemeApp[];
  templateName: (key: string) => string;
  sectionName: (section: StorefrontSection) => string;
  canEdit: boolean;
  onTaken: () => Promise<void>;
}) {
  const t = useCopy();
  const placeOf = useUpdatePlace(theme, apps, sectionName);
  const queryClient = useQueryClient();
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState<"take" | "keep" | null>(null);
  /** Ids whose default the merchant flipped: an improvement left out, or a conflict taken. */
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const query = useQuery({
    queryKey: [...themeTemplateUpdateKey(compare), draft.revision],
    // Every page: the merchant takes only what they were shown, so they are shown all of it.
    queryFn: async () => {
      const first = await apiData(getApiV1AdminSettingsThemeTemplateUpdate({ query: compare ? { compare: "true" } : {} }));
      if (!first.update) return null;
      const items = [...first.update.items];
      for (let more = first.update.moreItems; more > 0;) {
        const page = (await apiData(getApiV1AdminSettingsThemeTemplateUpdate({ query: { ...(compare ? { compare: "true" as const } : {}), offset: items.length } }))).update;
        if (!page || page.digest !== first.update.digest || page.items.length === 0) throw new Error("The theme update changed while it loaded.");
        items.push(...page.items);
        more = page.moreItems;
      }
      return { ...first.update, items, moreItems: 0 };
    },
    enabled: draft.template !== null && draft.template.includes("/"),
  });
  const update = query.data ?? null;
  const taking = (item: Item) => (item.kind === "improvement") !== flipped.has(item.id);
  const take = update ? update.items.filter(taking).map((item) => item.id) : [];
  // The save check for the merchant's own choice: re-run whenever a tick flips, so a warning is never stale.
  const check = useQuery({
    queryKey: ["theme-template-update-check", update?.digest, draft.revision, take.join("\n")],
    queryFn: async () => (await apiData(postApiV1AdminSettingsThemeTemplateUpdate({
      body: { expectedDraftRevision: draft.revision, basePublishedRevision: draft.basePublishedRevision, digest: update!.digest, take, compare, dryRun: true },
    }))).issues,
    enabled: update !== null && flipped.size > 0,
  });

  if (!update) {
    // A store on an app template that kept no record of its release may still compare with the installed one.
    if (!canEdit || !draft.template?.includes("/") || query.isPending || compare) return null;
    return (
      <div>
        <Button type="button" variant="link" onClick={() => setCompare(true)}>{t("themeUpdateCompare")}</Button>
      </div>
    );
  }

  const issues = flipped.size > 0 ? check.data ?? [] : update.issues;
  const flip = (items: readonly Item[]) => setFlipped((current) => {
    const next = new Set(current);
    for (const { id } of items) if (!next.delete(id)) next.add(id);
    return next;
  });
  const submit = async (keepAll: boolean) => {
    setBusy(keepAll ? "keep" : "take");
    try {
      await apiData(postApiV1AdminSettingsThemeTemplateUpdate({
        body: { expectedDraftRevision: draft.revision, basePublishedRevision: draft.basePublishedRevision, digest: update.digest, take: keepAll ? [] : take, compare },
      }));
      toast.success(t(keepAll ? "themeUpdateKept" : "themeUpdateApplied"));
      setFlipped(new Set());
      setCompare(false);
      await queryClient.invalidateQueries({ queryKey: ["theme-template-update"] });
      await onTaken();
    } catch (error) {
      toast.error(isAdminApiConflictError(error) ? t("themeActionConflict") : actionErrorText(error));
      // A refused choice shows its issues on the rows they come from (the check runs again).
      await queryClient.invalidateQueries({ queryKey: [isAdminApiConflictError(error) ? "theme-template-update" : "theme-template-update-check"] });
    } finally {
      setBusy(null);
    }
  };

  const nameOf = (id: string) => {
    const section = theme.pages.home.find((each) => each.id === id);
    return section ? sectionName(section) : t("themeUpdateNewSection", { name: "" });
  };
  /** What a set value changes, in words; null when nothing names its values. */
  const changeText = (item: Item, { value }: UpdatePlace): ReactNode => {
    const conflict = item.kind === "conflict";
    if (Array.isArray(item.mine) || Array.isArray(item.theirs)) {
      const list = listDifference(item.mine, item.theirs, value, t);
      return list && (conflict ? `${list} ${t("themeUpdateListWhole")}` : list);
    }
    const [from, to] = [isUnset(item.mine) ? "" : value(item.mine), isUnset(item.theirs) ? "" : value(item.theirs)];
    if (from === null || to === null) return null;
    if (conflict) return <>{t("themeUpdateSuggestsPrefix")} <Shown text={to || t("themeUpdateEmpty")} />; {t("themeUpdateYouHave")} <Shown text={from || t("themeUpdateEmpty")} />.</>;
    if (to === "") return t("themeUpdateEmpty");
    if (from === "") return t("themeUpdateNow", { to });
    return HEX.test(to) ? <><Shown text={from} /> → <Shown text={to} /></> : t("themeUpdateFromTo", { from, to });
  };
  const lines = (kind: Item["kind"]): Line[] => {
    const found: Line[] = [];
    /** Changes with no name of their own, by place: one line each. */
    const shared = new Map<string, Line>();
    for (const item of update.items) {
      if (item.kind !== kind) continue;
      const conflict = kind === "conflict";
      if (item.area === "words") {
        found.push({ id: item.id, label: t("themeUpdateSpeaks", { name: templateName(update.template), language: languageName(item.path[1]!, getLocale()) }), items: [item], help: null });
        continue;
      }
      if (item.area === "layouts") {
        // A layout the theme brings, whole: the merchant's own are never in an update.
        const layout = (item.theirs ?? item.mine) as { name: AppWords };
        const label = item.change === "add" ? "themeUpdateNewLayout" : item.change === "remove" ? "themeUpdateRemoveLayout" : "themeUpdateLayout";
        found.push({ id: item.id, label: t(label, { name: wordsIn(layout.name, getLocale()) }), items: [item], help: conflict ? t("themeUpdateLayoutRemoved") : null });
        continue;
      }
      if (item.change === "order") {
        found.push({ id: item.id, label: t("themeUpdateOrder"), items: [item], help: null });
        continue;
      }
      const at = placeOf(item);
      if (item.change === "add") {
        found.push({ id: item.id, label: t("themeUpdateNewSection", { name: at.place }), items: [item], help: !conflict ? null : item.replaces ? t("themeUpdateReplaces", { name: nameOf(item.replaces) }) : t("themeUpdateRemoved") });
        continue;
      }
      if (item.change === "remove") {
        found.push({ id: item.id, label: t("themeUpdateRemoveSection", { name: at.place }), items: [item], help: conflict ? t("themeUpdateDropped") : null });
        continue;
      }
      const change = at.setting === null ? null : changeText(item, at);
      if (at.setting !== null) {
        found.push({ id: item.id, label: t("themeUpdateSetting", { place: at.place, setting: at.setting }), items: [item], help: change ?? (conflict ? t("themeUpdateYoursToo") : null) });
        continue;
      }
      const line = shared.get(at.place) ?? { id: item.id, label: at.place, items: [], help: null };
      if (line.items.length === 0) {
        shared.set(at.place, line);
        found.push(line);
      }
      line.items.push(item);
      line.help = conflict ? t("themeUpdateYoursToo") : t("themeUpdateSeveral", { count: line.items.length });
    }
    return found;
  };
  const [conflicts, improvements] = [lines("conflict"), lines("improvement")];
  const row = ({ id, label, items, help }: Line) => {
    const own = issues.filter((issue) => issue.itemIds.some((itemId) => items.some((item) => item.id === itemId)));
    return (
      <li key={id}>
        <ChoiceField
          id={`theme-update-${id}`}
          label={label}
          help={help}
          error={own.length > 0 ? t("themeUpdateRowIssue", { message: own[0]!.message }) : undefined}
          control={<Checkbox id={`theme-update-${id}`} checked={taking(items[0]!)} disabled={!canEdit || busy !== null} onCheckedChange={() => flip(items)} />}
        />
      </li>
    );
  };
  const note = update.base === "assumed" ? t("themeUpdateAssumed") : update.base === "none" ? t("themeUpdateCompareHelp") : null;
  const unplaced = issues.filter((issue) => issue.itemIds.length === 0);

  return (
    <SectionCard
      title={t("themeUpdateTitle", { name: templateName(update.template), version: update.to })}
      description={t("themeUpdateSummary", { improvements: improvements.length, conflicts: conflicts.length })}
    >
      <div className="space-y-4" data-theme-update>
        {note ? <p className="text-body text-muted-foreground">{note}</p> : null}
        {unplaced.length > 0 ? <p className="text-body text-destructive">{t("themeUpdateBlocked", { message: unplaced[0]!.message })}</p> : null}
        {conflicts.length > 0 ? (
          <section aria-labelledby="theme-update-conflicts" className="space-y-2">
            <h3 id="theme-update-conflicts" className="text-heading-sm">{t("themeUpdateConflicts")}</h3>
            <ul className="space-y-3">{conflicts.map(row)}</ul>
          </section>
        ) : null}
        {improvements.length > 0 ? (
          <section aria-labelledby="theme-update-improvements" className="space-y-2">
            <h3 id="theme-update-improvements" className="text-heading-sm">{t("themeUpdateImprovements")}</h3>
            <ul className="space-y-3">{improvements.map(row)}</ul>
          </section>
        ) : null}
        {canEdit ? (
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy !== null || issues.length > 0} loading={busy === "take"} onClick={() => void submit(false)}>{t("themeUpdateApply")}</Button>
            <Button type="button" variant="outline" disabled={busy !== null} loading={busy === "keep"} onClick={() => void submit(true)}>{t("themeUpdateKeepAll")}</Button>
          </div>
        ) : null}
      </div>
    </SectionCard>
  );
}
