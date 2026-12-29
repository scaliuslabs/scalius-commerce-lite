/**
 * A named layout's own settings: its name, whom it is for, what uses it and
 * giving it to more, and making it the theme's default. A ready-made layout
 * is the same thing without a name to change; once the merchant changes it,
 * it can go back to its original.
 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  STOREFRONT_LAYOUT_NAME_MAX,
  renameStorefrontLayout,
  setStorefrontDefaultLayout,
  storefrontLayoutList,
  storefrontLayoutName,
  type StorefrontPageTemplate,
} from "@scalius/shared/storefront-theme";
import { wordsIn } from "@scalius/shared/plugins/reader-text";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { Button } from "~/components/ui/button";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { getLocale, useMessages } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { NavigationContentType, NavigationResourceType } from "~/lib/api-query-options/navigation";
import { LAYOUT_USERS, assignThemeLayout, themeLayoutsQueryOptions, type LayoutUsers } from "~/lib/api-query-options/layouts";
import { lazy } from "~/lib/lazy";
import { toast } from "~/lib/toast";
import { actionErrorText } from "../action-error";
import type { Theme } from "../theme-fields";

const ThingsDialog = lazy(() => import("./ThingsDialog").then((module) => ({ default: module.ThingsDialog })));

/** What can be given a layout of each kind, and how the store lists it (a brand says its own on its page). */
const GIVEN: Record<StorefrontPageTemplate, ReadonlyArray<{ users: Exclude<LayoutUsers, "brands">; type: NavigationResourceType; contentType?: NavigationContentType }>> = {
  product: [{ users: "products", type: "product" }, { users: "productCategories", type: "category" }],
  collection: [{ users: "categories", type: "category" }, { users: "collections", type: "collection" }],
  page: [{ users: "pages", type: "page", contentType: "page" }],
  post: [{ users: "posts", type: "page", contentType: "article" }],
};

/** "14 products, 2 categories": what names the layout, in the order the store counts it. */
export function useLayoutUses(kind: StorefrontPageTemplate, id: string) {
  const t = useMessages(themeEditorFull);
  const query = useQuery(themeLayoutsQueryOptions());
  const uses = query.data?.layouts.find((each) => each.kind === kind && each.id === id)?.uses;
  const parts = uses ? [
    ...LAYOUT_USERS.flatMap((each) => (uses[each] ? [t(`layoutUses_${each}`, { count: uses[each] })] : [])),
    ...(uses.search ? [t("page_search")] : []),
  ] : [];
  return { known: query.isSuccess, count: uses ? LAYOUT_USERS.reduce((total, each) => total + (uses[each] ?? 0), Number(uses.search ?? 0)) : 0, text: parts.join(", ") };
}

export function LayoutPane({ theme, kind, id, published, onTheme, onRemove }: {
  /** The whole draft (not the layout's view of it). */
  theme: Theme;
  kind: StorefrontPageTemplate;
  id: string;
  /** The live theme has this layout: what is given it shows it now. */
  published: boolean;
  onTheme: (update: (theme: Theme) => Theme) => void;
  onRemove: () => void;
}) {
  const t = useMessages(themeEditorFull);
  const required = useMessages(fieldErrorMessages);
  const queryClient = useQueryClient();
  const layout = storefrontLayoutList(theme, kind).find((each) => each.id === id);
  const uses = useLayoutUses(kind, id);
  const [giving, setGiving] = useState<(typeof GIVEN)[StorefrontPageTemplate][number] | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [name, setName] = useState<string | null>(null);
  if (!layout) return null;
  const saved = storefrontLayoutName(layout, getLocale());
  const shown = name ?? saved;
  const give = async (users: LayoutUsers, ids: string[]) => {
    try {
      await assignThemeLayout({ kind, layout: id, [users]: ids });
      setGiving(null);
      toast.success(t("layoutGiven", { things: t(`layoutUses_${users}`, { count: ids.length }), name: saved }));
      await queryClient.invalidateQueries({ queryKey: themeLayoutsQueryOptions().queryKey });
    } catch (error) {
      toast.error(actionErrorText(error));
    }
  };
  return (
    <div className="space-y-6">
      {layout.source === "own" ? (
        <Field id="layout-name" label={t("layoutName")} error={shown.trim() ? undefined : required("required")}>
          <Input
            id="layout-name"
            value={shown}
            maxLength={STOREFRONT_LAYOUT_NAME_MAX}
            onChange={(event) => {
              setName(event.target.value);
              // An empty name waits in the field: the layout keeps the one it has.
              if (event.target.value.trim()) onTheme((current) => renameStorefrontLayout(current, id, event.target.value));
            }}
            onBlur={() => setName(null)}
          />
        </Field>
      ) : null}
      {layout.for ? <p className="text-body text-muted-foreground">{wordsIn(layout.for, getLocale())}</p> : null}
      <section className="space-y-2" aria-labelledby="layout-uses">
        <h3 id="layout-uses" className="text-heading-sm">{t("layoutUsedBy")}</h3>
        <p className="text-body text-muted-foreground" data-layout-uses>{uses.known ? uses.text || t("layoutUnused") : "…"}</p>
        <div className="flex flex-wrap gap-2">
          {GIVEN[kind].map((each) => (
            <Button key={each.users} type="button" variant="outline" size="sm" onClick={() => setGiving(each)}>{t(`layoutGive_${each.users}`)}</Button>
          ))}
        </div>
        {published ? null : <p className="text-body text-muted-foreground">{t("layoutNotLive")}</p>}
      </section>
      <section className="space-y-2" aria-labelledby="layout-default">
        <h3 id="layout-default" className="text-heading-sm">{t(`layoutForAll_${kind}`)}</h3>
        <p className="text-body text-muted-foreground">{t("layoutForAllHelp")}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => setConfirmAll(true)}>{t("layoutForAll")}</Button>
      </section>
      {layout.source === "own" ? (
        <Button type="button" variant="outline" size="sm" onClick={onRemove}>{t(layout.changed ? "layoutReset" : "layoutRemove")}</Button>
      ) : null}
      {giving ? (
        <ThingsDialog
          open
          onOpenChange={(open) => { if (!open) setGiving(null); }}
          type={giving.type}
          contentType={giving.contentType}
          title={t(`layoutGive_${giving.users}`)}
          description={t(giving.users === "productCategories" ? "layoutGiveCategoriesHelp" : "layoutGiveHelp", { name: saved })}
          confirmLabel={(count) => (count === 0 ? t("layoutGiveNone") : t("layoutGiveTo", { things: t(`layoutUses_${giving.users}`, { count }) }))}
          onConfirm={(ids) => give(giving.users, ids)}
        />
      ) : null}
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={t("layoutForAllTitle", { name: saved })}
        description={t(`layoutForAllBody_${kind}`)}
        confirmLabel={t("layoutForAll")}
        variant="default"
        onConfirm={() => {
          setConfirmAll(false);
          onTheme((current) => setStorefrontDefaultLayout(current, kind, id));
          toast.success(t("layoutForAllDone", { name: saved }));
        }}
      />
    </div>
  );
}
