/**
 * Online store → Themes, on one screen: the theme in use, lying, with a line
 * for each thing there is to say about it and what to do about it; under it
 * every theme and ready look in one grid. All pictures are still ones made
 * with the build. Nothing here asks a decision he need not make, and whatever
 * he does goes into the draft with one press back (theme-actions.ts). A
 * theme opened (LookWindow) and what an update changes (ThemeUpdateWindow)
 * come in their own files once the page stands.
 *
 * Studied for it: Shopify's theme library (one lying card for the live theme,
 * its actions and a "…" at the end, the update as a line), Framer's and
 * Squarespace's template walls (pictures and names, the words in the window).
 * They leave a theme change to a trial of the whole shop and an update to a
 * second copy of the theme; here the draft is that copy, so both are a press.
 */
import { Suspense, useEffect, useMemo, useState } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleArrowUp, EllipsisVertical, EyeOff, Plus, Power, TriangleAlert } from "lucide-react";
import {
  STOREFRONT_STARTS,
  STOREFRONT_START_IDS,
  STOREFRONT_TEMPLATE_IDS,
  storefrontSectionKeptHidden,
  storefrontStartTemplate,
  storefrontTemplateStarts,
  storefrontTemplateTheme,
  storefrontThemeWithoutParts,
  suggestStorefrontStart,
  type StoreShape,
  type StorefrontOwnWords,
  type StorefrontSection,
  type StorefrontSwitchHome,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { StatusBadge } from "~/components/admin/resource/StatusBadge";
import { useHasPermission } from "~/contexts/PermissionContext";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useActorText } from "~/components/admin/shared/ActorName";
import { formatDateTime, getLocale, useMessages } from "~/i18n";

import { onlineStoreMessages } from "~/i18n/online-store";
import { themePageMessages } from "~/i18n/theme-page";
import { themePublisher } from "~/lib/actor";
import { navigationResourcesListOptions } from "~/lib/api-query-options/navigation";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { ahead } from "~/lib/ahead";
import { lazy } from "~/lib/lazy";
import { useReadLogo } from "./logo-color";
import { OnlineStorePage } from "./shared";
import { appTemplates } from "./theme-library";
import { themeUpdateQueryOptions } from "./theme-update";
import { appSectionsByKey, useSectionName } from "./theme-editor/section-names";
import { LookGrid, ThemeInUse, ThemeStrip, type LookCard } from "./theme-looks/ThemeLibrary";
import { useDismissed } from "./use-dismissed";
import { useThemeActions } from "./use-theme-actions";
import { ThemePartsNotShownNote, useNamesInLine, useNotShownLines } from "~/components/admin/apps/ThemeAppParts";
import { PrivatePagesFallbackAlert } from "./PrivatePagesFallbackAlert";
import { themePartsNotShown } from "~/components/admin/apps/theme-parts-not-shown";

type Theme = StorefrontThemeDocument;

/** A theme opened: it comes once the page stands, so that the first press finds it there. */
const loadLookWindow = ahead(() => import("./theme-looks/LookWindow"));
const LookWindow = lazy(() => loadLookWindow().then((module) => ({ default: module.LookWindow })));
/** What is behind the "…", when it is first pressed. */
const ThemeMenu = lazy(() => import("./theme-looks/ThemeMenu"));
/** With the setting labels it names changes by, which this page does not need without an update. */
const ThemeUpdateWindow = lazy(async () => ({ default: (await import("./ThemeUpdateWindow")).ThemeUpdateWindow }));

/** The look each built-in theme is by itself; the others are its ready looks. */
const THEMES = STOREFRONT_TEMPLATE_IDS.map((id) => storefrontTemplateStarts(id)[0]!);

/** The look a theme document is on: its app's theme, else its start. */
const lookOf = (theme: Theme) => theme.apps?.template ?? theme.start ?? THEMES[STOREFRONT_TEMPLATE_IDS.indexOf(theme.template)]!;

function ThemeOverview({ workspace, refetch }: {
  workspace: ThemeWorkspaceDocument;
  refetch: () => Promise<unknown>;
}) {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themePageMessages);
  const own = (text: StorefrontOwnWords) => (getLocale() === "bn" ? text.bn : text.en);
  const actorText = useActorText(workspace.lastPublished ? themePublisher(workspace.lastPublished) : null);
  // Staff who may view settings but not edit them see the theme, preview it and open the editor read-only.
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_THEME_EDIT);
  const draft = workspace.draft.theme as Theme;
  const published = workspace.published.theme as Theme;
  const logoUrl = draft.brand.logo ? workspace.media.find((image) => image.id === draft.brand.logo)?.url : null;
  const readLogo = useReadLogo();
  const { busy, act, preview } = useThemeActions(workspace, refetch);
  const [opened, setOpened] = useState<string | null>(null);
  const [changes, setChanges] = useState<{ open: boolean; compare: boolean } | null>(null);
  const [confirmPublish, setConfirmPublish] = useState(false);
  /** Null until it is first asked for. */
  const [menu, setMenu] = useState<boolean | null>(null);
  const sectionName = useSectionName(useMemo(() => appSectionsByKey(workspace.apps), [workspace.apps]));
  const names = useNamesInLine();
  const offered = useMemo(() => appTemplates(workspace.apps), [workspace.apps]);

  const looks = useMemo(() => new Map<string, LookCard>([
    ...[...THEMES, ...STOREFRONT_START_IDS.filter((id) => !THEMES.includes(id))].map((id): [string, LookCard] => {
      const { name, help, sells } = STOREFRONT_STARTS[id];
      return [id, { id, name: own(name), line: own(help), sells: own(sells), tokens: storefrontTemplateTheme(storefrontStartTemplate(id), id).tokens, app: null }];
    }),
    ...offered.map((template): [string, LookCard] => [template.key, {
      id: template.key, name: template.name, line: template.description ?? "", sells: template.sells.join(", "), pictures: template.pictures,
      tokens: { ...storefrontTemplateTheme("bazaar").tokens, ...template.theme.tokens }, app: template.app.name,
    }]),
  ]), [offered]);

  // The look in use. An app's keeps its name while the app is off: it is still that theme, and comes back with it.
  const current = lookOf(draft);
  const appKey = draft.apps?.template ?? null;
  const off = appKey && !looks.has(appKey) ? workspace.stoppedApps.find((app) => app.id === appKey.slice(0, appKey.indexOf("/"))) : undefined;
  // What shoppers see is the published look, whatever the draft is on.
  const live = lookOf(published);
  const inUse = looks.get(current);
  // An app that is off still says what its theme is called and looks like; the line under it says that it is off.
  const offTheme = off?.themes.find((theme) => theme.key === appKey);
  const inUseName = inUse?.name ?? offTheme?.name ?? (off ? t("templateAppOff", { name: off.name }) : t("templateAppGone"));

  // What he sells, as his categories and products say it: the look marked as the suggestion.
  const maySuggest = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_HEADER_EDIT);
  const categories = useQuery({ ...navigationResourcesListOptions("category"), enabled: maySuggest });
  const products = useQuery({ ...navigationResourcesListOptions("product"), enabled: maySuggest });
  const suggested = useMemo(() => (categories.data && products.data
    ? suggestStorefrontStart({ categories: categories.data, goods: products.data, goodsCount: (workspace.storeShape as StoreShape).productCount }) : null), [categories.data, products.data, workspace.storeShape]);

  // What there is to say about it, each once: a new version, what buyers miss, his sections a theme change hid.
  const update = useQuery(themeUpdateQueryOptions(workspace.draft)).data ?? null;
  const [updateAway, putUpdateAway] = useDismissed(update ? `theme-update:${update.template}@${update.to}` : null);
  const missed = useMemo(() => themePartsNotShown(draft, workspace, sectionName), [draft, workspace, sectionName]);
  const missedLines = useNotShownLines(missed);
  const hidden = draft.pages.home.filter(storefrontSectionKeptHidden);
  const [hiddenAway, putHiddenAway] = useDismissed(hidden.length > 0 ? `theme-hidden:${hidden.map((section) => section.id).join(",")}` : null);

  const take = async (home: StorefrontSwitchHome) => {
    if (opened === null) return;
    const start = STOREFRONT_START_IDS.find((id) => id === opened);
    const logo = (await readLogo(logoUrl)).drawing;
    if (await act(({ take: change }) => change({ template: start ? storefrontStartTemplate(start) : opened, home, ...(start ? { start } : {}), ...(logo ? { logo } : {}) }))) setOpened(null);
  };
  const improvements = update?.items.filter((item) => item.kind === "improvement").map((item) => item.id) ?? [];
  const showHidden = () => void act(({ sections }) => sections({ ...draft, pages: { ...draft.pages, home: draft.pages.home.map((section) => {
    if (!storefrontSectionKeptHidden(section)) return section;
    const { hidden: _hidden, keptFrom: _from, ...rest } = section;
    return rest as StorefrontSection;
  }) } }, words("shown", { count: hidden.length })));

  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((task: () => void) => window.setTimeout(task, 200));
    idle(() => void loadLookWindow().catch(() => undefined));
  }, []);

  const changed = workspace.draftDiffersFromLive;
  const shown = opened === null ? null : looks.get(opened) ?? null;
  // The dialog keeps its look while it closes.
  const [last, setLast] = useState<LookCard | null>(null);
  if (shown && shown !== last) setLast(shown);
  const dialogLook = shown ?? last;
  const menuButton = <Button type="button" variant="ghost" size="icon" data-more="" title={words("more")} aria-label={words("more")} onClick={menu === null ? () => setMenu(true) : undefined}><EllipsisVertical aria-hidden="true" /></Button>;
  const small = { type: "button", variant: "outline", size: "sm", disabled: busy !== null } as const;

  return (
    <>
      <ThemeInUse
        look={inUse ?? { id: current, tokens: draft.tokens, pictures: offTheme?.picture ? { computer: offTheme.picture, phone: null } : null }}
        name={inUseName}
        badge={<StatusBadge status={changed ? "draft" : "active"}>{changed ? words("notPublished") : words("inUse")}</StatusBadge>}
        status={changed
          ? live !== current && looks.has(live) ? words("buyersSee", { name: looks.get(live)!.name }) : words("draftWaits")
          : workspace.lastPublished ? words("lastPublished", {
            name: actorText(themePublisher(workspace.lastPublished)),
            time: formatDateTime(new Date(workspace.lastPublished.createdAt), { dateStyle: "medium", timeStyle: "short" }),
          }) : null}
        actions={(
          <>
            {menu === null ? menuButton : (
              <Suspense fallback={menuButton}>
                <ThemeMenu
                  open={menu}
                  onOpenChange={setMenu}
                  trigger={menuButton}
                  actions={[
                    canEdit && workspace.undo ? ["undoLast", () => void act(({ undo }) => undo())] : null,
                    canEdit && changed ? ["discard", () => void act(({ discard }) => discard())] : null,
                    update ? ["seeUpdate", () => setChanges({ open: true, compare: false })] : inUse?.app ? ["compare", () => setChanges({ open: true, compare: true })] : null,
                  ]}
                />
              </Suspense>
            )}
            {/* Nothing to preview until a draft exists: no disabled button without a reason (C5). */}
            {workspace.draft.revision >= 1 ? <Button type="button" variant="outline" disabled={busy !== null && busy !== "preview"} loading={busy === "preview"} onClick={() => void preview()}>{words("preview")}</Button> : null}
            {/* A draft that waits is what is left to do: publishing it is then the one strong button. */}
            <Button asChild variant={changed && canEdit ? "outline" : "default"}><Link to="/admin/online-store/theme/editor">{words("customize")}</Link></Button>
            {changed && canEdit ? <Button type="button" disabled={busy !== null && busy !== "publish"} loading={busy === "publish"} onClick={() => setConfirmPublish(true)}>{words("publish")}</Button> : null}
          </>
        )}
      >
        {/* What shoppers see now: a page of the live theme a store update refused shows the store's own design. */}
        <PrivatePagesFallbackAlert
          theme={published}
          unreadable={workspace.published.unreadable}
          repairs={workspace.published.repairs}
          fix={canEdit ? <Button asChild variant="outline" size="sm"><Link to="/admin/online-store/theme/editor">{words("customize")}</Link></Button> : undefined}
        />
        {update && !updateAway ? (
          <ThemeStrip
            id="update"
            icon={CircleArrowUp}
            onClose={putUpdateAway}
            closeLabel={words("notNow")}
            actions={(
              <>
                <Button {...small} onClick={() => setChanges({ open: true, compare: false })}>{words("updateSee")}</Button>
                {canEdit && improvements.length > 0 ? <Button {...small} loading={busy === "update" && !changes?.open} onClick={() => void act((actions) => actions.update(update, improvements))}>{words("updateTake")}</Button> : null}
              </>
            )}
          >
            {words("updateReady", { name: inUseName })}
          </ThemeStrip>
        ) : null}
        {missedLines.map(({ app, text }) => (
          <ThemeStrip
            key={app ?? "gone"}
            id={app ? "app-off" : "parts-gone"}
            icon={app ? Power : TriangleAlert}
            tone="warning"
            actions={app
              ? <Button asChild variant="outline" size="sm"><Link to="/admin/apps/$pluginId" params={{ pluginId: app }}>{words("turnOn")}</Link></Button>
              : canEdit ? <Button {...small} onClick={() => void act(({ sections }) => sections(storefrontThemeWithoutParts(draft, missed.gone), words("removed", { count: missed.gone.length })))}>{words("partsRemove", { count: missed.gone.length })}</Button> : undefined}
          >
            {text}
          </ThemeStrip>
        ))}
        {hidden.length > 0 && !hiddenAway ? (
          <ThemeStrip
            id="kept-hidden"
            icon={EyeOff}
            onClose={putHiddenAway}
            closeLabel={words("notNow")}
            actions={canEdit ? <Button {...small} onClick={showHidden}>{words("keptShow", { count: hidden.length })}</Button> : undefined}
          >
            {words("keptHidden", { count: hidden.length, sections: names(hidden.map(sectionName)) })}
          </ThemeStrip>
        ) : null}
      </ThemeInUse>

      <LookGrid
        title={words("themes")}
        help={words(canEdit ? "themesHelp" : "readOnly")}
        looks={[...looks.values()]}
        current={current}
        live={live}
        suggested={suggested && suggested !== current ? suggested : null}
        labels={{ inUse: words("inUse"), draft: words("yourDraft"), app: words("appBadge"), suggested: words("suggested") }}
        onOpen={setOpened}
        offers={workspace.stoppedApps.flatMap((app) => app.themes.map(({ key, name, description, picture }) => ({ key, appId: app.id, name, picture, line: description, note: words("themeOffer") })))}
        after={(
          <Link to="/admin/apps" className="flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-input p-2 text-center text-body outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
            <Plus aria-hidden="true" className="size-5" />
            <span className="font-medium">{words("anotherTheme")}</span>
            <span className="text-muted-foreground">{words("anotherThemeHelp")}</span>
          </Link>
        )}
      />

      {dialogLook ? (
        <Suspense fallback={null}>
          <LookWindow
            look={dialogLook}
            open={shown !== null}
            onOpenChange={(open) => { if (!open && busy !== "theme") setOpened(null); }}
            current={current}
            draft={draft}
            offered={offered}
            designs={workspace.templateDesigns}
            sectionName={sectionName}
            canEdit={canEdit}
            busy={busy !== null}
            taking={busy === "theme"}
            onTake={(home) => void take(home)}
          />
        </Suspense>
      ) : null}
      {changes ? (
        <Suspense fallback={null}>
          <ThemeUpdateWindow
            open={changes.open}
            compare={changes.compare}
            workspace={workspace}
            name={inUseName}
            sectionName={sectionName}
            canEdit={canEdit}
            busy={busy !== null}
            taking={busy === "update"}
            onOpenChange={(open) => setChanges({ ...changes, open })}
            onTake={(chosen, ids) => void act((actions) => actions.update(chosen, ids, changes.compare)).then((taken) => { if (taken) setChanges({ ...changes, open: false }); })}
          />
        </Suspense>
      ) : null}
      <ConfirmDialog
        open={confirmPublish}
        onOpenChange={setConfirmPublish}
        title={t("themePublishConfirmTitle")}
        description={t("themePublishConfirmBody")}
        confirmLabel={t("themePublish")}
        variant="default"
        onConfirm={() => { setConfirmPublish(false); void act(({ publish }) => publish()); }}
      >
        <ThemePartsNotShownNote parts={missed} />
      </ConfirmDialog>
    </>
  );
}

function ThemeSettings() {
  const { data: workspace, refetch } = useSuspenseQuery(themeWorkspaceQueryOptions());
  return <ThemeOverview workspace={workspace} refetch={refetch} />;
}

export function ThemePage() {
  const t = useMessages(onlineStoreMessages);
  return (
    <OnlineStorePage title={t("themeTitle")} width="detail">
      <ThemeSettings />
    </OnlineStorePage>
  );
}
