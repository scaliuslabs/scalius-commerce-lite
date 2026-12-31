/**
 * Online store → Themes: the theme in use, large; the four themes and those of
 * installed apps; the other ready looks. All pictures are still ones made with
 * the build. A look opened says what taking it changes: the server switches
 * the draft (`/theme/template`), so the design the store last had on that
 * theme comes back, or its look takes the merchant's content by section type;
 * the draft it replaces stays in the history. Buyers see it once it is
 * published. An app's new release of the theme the draft is on is offered as
 * a theme update (`ThemeUpdateCard`).
 */
import { Suspense, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { renewStorefront } from "~/lib/renew-storefront";
import { toast } from "~/lib/toast";
import {
  postApiV1AdminSettingsThemePublish,
  postApiV1AdminSettingsThemeTemplate,
} from "@scalius/api-client/sdk";
import {
  STOREFRONT_STARTS,
  STOREFRONT_START_IDS,
  STOREFRONT_TEMPLATE_IDS,
  storefrontStartTemplate,
  storefrontTemplateStarts,
  storefrontTemplateTheme,
  suggestStorefrontStart,
  type StoreShape,
  type StorefrontOwnWords,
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
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { themePublisher } from "~/lib/actor";
import { apiData } from "~/lib/api";
import { navigationResourcesListOptions } from "~/lib/api-query-options/navigation";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { ahead } from "~/lib/ahead";
import { lazy } from "~/lib/lazy";
import { useReadLogo } from "./logo-color";
import { OnlineStorePage, actionErrorText } from "./shared";
import { useOpenThemePreview } from "./theme-preview";
import { appTemplates } from "./theme-library";
import { appSectionsByKey, useSectionName } from "./theme-editor/section-names";
import { LookGrid, ThemeInUse, type LookCard } from "./theme-looks/ThemeLibrary";
import { useTemplateName } from "./use-template-name";
import { ThemePartsNotShownAlert } from "~/components/admin/apps/ThemeAppParts";
import { PrivatePagesFallbackAlert } from "./PrivatePagesFallbackAlert";
import { themePartsNotShown } from "~/components/admin/apps/theme-parts-not-shown";

type Theme = StorefrontThemeDocument;

/** What an opened look changes: it comes once the page stands, so that the first press finds it there. */
const loadLookWindow = ahead(() => import("./theme-looks/LookWindow"));
const LookWindow = lazy(() => loadLookWindow().then((module) => ({ default: module.LookWindow })));
/** With the setting labels it names changes by, which this page does not need without an update. */
const ThemeUpdateCard = lazy(async () => ({ default: (await import("./ThemeUpdateCard")).ThemeUpdateCard }));

/** The look each built-in theme is by itself; the others are its ready looks. */
const THEMES = STOREFRONT_TEMPLATE_IDS.map((id) => storefrontTemplateStarts(id)[0]!);

function ThemeOverview({ workspace, refetch }: {
  workspace: ThemeWorkspaceDocument;
  refetch: () => Promise<unknown>;
}) {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themePageMessages);
  const own = (text: StorefrontOwnWords) => (getLocale() === "bn" ? text.bn : text.en);
  const actorText = useActorText(workspace.lastPublished ? themePublisher(workspace.lastPublished) : null);
  const queryClient = useQueryClient();
  const openPreview = useOpenThemePreview();
  // Staff who may view settings but not edit them see the theme, preview it and open the editor read-only.
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_THEME_EDIT);
  const draft = workspace.draft.theme as Theme;
  const logoUrl = draft.brand.logo ? workspace.media.find((image) => image.id === draft.brand.logo)?.url : null;
  const readLogo = useReadLogo();
  const [opened, setOpened] = useState<string | null>(null);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [busy, setBusy] = useState<"look" | "publish" | "preview" | null>(null);
  const templateName = useTemplateName(workspace.apps);
  const sectionName = useSectionName(useMemo(() => appSectionsByKey(workspace.apps), [workspace.apps]));
  const offered = useMemo(() => appTemplates(workspace.apps), [workspace.apps]);

  const looks = useMemo(() => new Map<string, LookCard>([
    ...STOREFRONT_START_IDS.map((id): [string, LookCard] => {
      const { name, help, sells } = STOREFRONT_STARTS[id];
      return [id, { id, name: own(name), line: own(help), sells: own(sells), tokens: storefrontTemplateTheme(storefrontStartTemplate(id), id).tokens, app: null }];
    }),
    ...offered.map((template): [string, LookCard] => [template.key, {
      id: template.key, name: template.name, line: template.description ?? "", sells: template.sells.join(", "), pictures: template.pictures,
      tokens: { ...storefrontTemplateTheme("bazaar").tokens, ...template.theme.tokens }, app: template.app.name,
    }]),
  ]), [offered]);

  // The look in use. An app's keeps its name while the app is off: it is still that theme, and comes back with it.
  const appKey = draft.apps?.template ?? null;
  const current = appKey ?? draft.start ?? THEMES[STOREFRONT_TEMPLATE_IDS.indexOf(draft.template)]!;
  const off = appKey && !looks.has(appKey) ? workspace.stoppedApps.find((app) => app.id === appKey.slice(0, appKey.indexOf("/"))) : undefined;
  // What shoppers see is the published look, whatever the draft is on.
  const published = workspace.published.theme as Theme;
  const live = published.apps?.template ?? published.start ?? THEMES[STOREFRONT_TEMPLATE_IDS.indexOf(published.template)]!;
  const inUse = looks.get(current);
  const inUseName = inUse?.name ?? (off ? t("templateAppOff", { name: off.name }) : t("templateAppGone"));

  // What he sells, as his categories and products say it: the look marked as the suggestion.
  const maySuggest = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_HEADER_EDIT);
  const categories = useQuery({ ...navigationResourcesListOptions("category"), enabled: maySuggest });
  const products = useQuery({ ...navigationResourcesListOptions("product"), enabled: maySuggest });
  const suggested = useMemo(() => (categories.data && products.data
    ? suggestStorefrontStart({ categories: categories.data, goods: products.data, goodsCount: (workspace.storeShape as StoreShape).productCount }) : null), [categories.data, products.data, workspace.storeShape]);

  const refresh = async () => {
    await refetch();
    void queryClient.invalidateQueries({ queryKey: ["theme-versions"] });
  };
  const fail = async (error: unknown) => {
    toast.error(isAdminApiConflictError(error) ? t("themeActionConflict") : actionErrorText(error));
    if (isAdminApiConflictError(error)) await refresh();
  };

  const take = async () => {
    if (opened === null) return;
    const start = STOREFRONT_START_IDS.find((id) => id === opened);
    setBusy("look");
    try {
      const logo = (await readLogo(logoUrl)).drawing;
      const switched = await apiData(postApiV1AdminSettingsThemeTemplate({
        body: {
          expectedDraftRevision: workspace.draft.revision,
          basePublishedRevision: workspace.draft.basePublishedRevision,
          template: start ? storefrontStartTemplate(start) : opened,
          ...(start ? { start } : {}),
          ...(logo ? { logo } : {}),
        },
      }));
      toast.success(words(switched.plan.restored ? "lookRestored" : "lookTaken", { name: looks.get(opened)?.name ?? "" }));
      setOpened(null);
      await refresh();
    } catch (error) {
      await fail(error);
    } finally {
      setBusy(null);
    }
  };

  const publish = async () => {
    setBusy("publish");
    try {
      await apiData(postApiV1AdminSettingsThemePublish({
        body: { expectedPublishedRevision: workspace.published.revision, expectedDraftRevision: workspace.draft.revision },
      }));
      await renewStorefront(queryClient);
      toast.success(t("themePublished"));
      await refresh();
    } catch (error) {
      await fail(error);
    } finally {
      setBusy(null);
    }
  };

  const preview = async () => {
    setBusy("preview");
    const result = await openPreview(workspace.draft.revision, "/");
    setBusy(null);
    if (result !== "opened") toast.error(t("themePreviewFailed"));
  };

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
  const grid = {
    current,
    suggested: suggested && suggested !== current ? suggested : null,
    live,
    labels: { inUse: words("inUse"), draft: words("yourDraft"), app: words("appBadge"), suggested: words("suggested") },
    onOpen: setOpened,
  };

  return (
    <>
      <ThemeInUse
        look={inUse ?? { id: current, tokens: draft.tokens }}
        name={inUseName}
        badge={<StatusBadge status={changed ? "draft" : "active"}>{changed ? words("notPublished") : words("inUse")}</StatusBadge>}
        actions={(
          <>
            {/* Nothing to preview until a draft exists: no disabled button without a reason (C5). */}
            {workspace.draft.revision >= 1 ? (
              <Button type="button" variant="outline" disabled={busy !== null} loading={busy === "preview"} onClick={() => void preview()}>{words("preview")}</Button>
            ) : null}
            {changed && canEdit ? (
              <Button type="button" variant="outline" disabled={busy !== null} loading={busy === "publish"} onClick={() => setConfirmPublish(true)}>{t("themePublish")}</Button>
            ) : null}
            <Button asChild><Link to="/admin/online-store/theme/editor">{words("customize")}</Link></Button>
          </>
        )}
      >
        <p className="text-body text-muted-foreground">
          {changed ? (live !== current && looks.has(live) ? words("buyersSee", { name: looks.get(live)!.name }) : t("themeDraftNotLive")) : null}{changed && workspace.lastPublished ? " " : null}
          {workspace.lastPublished ? words("lastPublished", {
            name: actorText(themePublisher(workspace.lastPublished)),
            time: formatDateTime(new Date(workspace.lastPublished.createdAt), { dateStyle: "medium", timeStyle: "short" }),
          }) : null}
        </p>
        <ThemePartsNotShownAlert groups={themePartsNotShown(workspace.published.theme as Theme, workspace)} />
        {/* What shoppers see now: a page of the live theme a store update refused shows the store's own design. */}
        <PrivatePagesFallbackAlert theme={workspace.published.theme as Theme} unreadable={workspace.published.unreadable} repairs={workspace.published.repairs} />
      </ThemeInUse>

      {/* An app's new release of the theme the draft is on: merged with the merchant's work into the draft. */}
      <Suspense fallback={null}>
        <ThemeUpdateCard
          draft={{ revision: workspace.draft.revision, basePublishedRevision: workspace.draft.basePublishedRevision, template: appKey }}
          templateName={templateName}
          theme={draft}
          apps={workspace.apps}
          sectionName={sectionName}
          canEdit={canEdit}
          onTaken={refresh}
        />
      </Suspense>

      <LookGrid
        {...grid}
        id="themes"
        title={words("themes")}
        help={words(canEdit ? "themesHelp" : "readOnly")}
        looks={[...THEMES, ...offered.map(({ key }) => key)].map((id) => looks.get(id)!)}
        large
        offers={workspace.stoppedApps.flatMap((app) => app.themes.map(({ key, name, description, picture }) => ({ key, appId: app.id, name, picture, line: description, note: words("themeOffer") })))}
        after={(
          <Link to="/admin/apps" className="flex aspect-[4/3] w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-input p-4 text-center outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
            <Plus aria-hidden="true" className="size-6" />
            <span className="text-body font-medium">{words("anotherTheme")}</span>
            <span className="text-body text-muted-foreground">{words("anotherThemeHelp")}</span>
          </Link>
        )}
      />
      <LookGrid {...grid} id="looks" title={words("moreLooks")} help={words("moreLooksHelp")} looks={STOREFRONT_START_IDS.filter((id) => !THEMES.includes(id)).map((id) => looks.get(id)!)} />

      {dialogLook ? (
        <Suspense fallback={null}>
          <LookWindow
            look={dialogLook}
            open={shown !== null}
            onOpenChange={(open) => { if (!open && busy !== "look") setOpened(null); }}
            current={current}
            inUseName={inUseName}
            draft={draft}
            offered={offered}
            designs={workspace.templateDesigns}
            sectionName={sectionName}
            canEdit={canEdit}
            busy={busy !== null}
            taking={busy === "look"}
            onTake={() => void take()}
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
        onConfirm={() => { setConfirmPublish(false); void publish(); }}
      >
        <ThemePartsNotShownAlert groups={themePartsNotShown(draft, workspace)} />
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
