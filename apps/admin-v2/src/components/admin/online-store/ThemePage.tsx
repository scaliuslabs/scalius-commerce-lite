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
import { Suspense, useMemo, useState, type ReactNode } from "react";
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
  storefrontRestoredTemplatePlan,
  storefrontStartTemplate,
  storefrontTemplateStarts,
  storefrontTemplateTheme,
  storefrontThemeTemplateKey,
  suggestStorefrontStart,
  switchStorefrontTemplate,
  type StoreShape,
  type StorefrontOwnWords,
  type StorefrontSection,
  type StorefrontStartId,
  type StorefrontTemplateId,
  type StorefrontTemplateSwitchPlan,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { StatusBadge } from "~/components/admin/resource/StatusBadge";
import { useHasPermission } from "~/contexts/PermissionContext";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useActorText } from "~/components/admin/shared/ActorName";
import { formatDateTime, getLocale, useMessages } from "~/i18n";
import { formatList } from "@scalius/shared/locale-words";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themePageMessages } from "~/i18n/theme-page";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { themePublisher } from "~/lib/actor";
import { apiData } from "~/lib/api";
import { navigationResourcesListOptions } from "~/lib/api-query-options/navigation";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { lazy } from "~/lib/lazy";
import { useReadLogo } from "./logo-color";
import { OnlineStorePage, actionErrorText } from "./shared";
import { useOpenThemePreview } from "./theme-preview";
import { appTemplates, editedDarkColorsReplaced } from "./theme-library";
import { appSectionsByKey, useSectionName } from "./theme-editor/section-names";
import { LookDialog, LookGrid, ThemeInUse, type LookCard } from "./theme-looks/ThemeLibrary";
import { useTemplateName } from "./use-template-name";
import { ThemePartsNotShownAlert } from "~/components/admin/apps/ThemeAppParts";
import { PrivatePagesFallbackAlert } from "./PrivatePagesFallbackAlert";
import { themePartsNotShown } from "~/components/admin/apps/theme-parts-not-shown";

type Theme = StorefrontThemeDocument;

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
  const [device, setDevice] = useState<"computer" | "phone">("computer");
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

  // What taking the opened look does, as the server will do it: the remembered design back, or the look with the merchant's content carried in.
  const currentKey = storefrontThemeTemplateKey(draft);
  const taking = useMemo(() => {
    if (opened === null) return null;
    const app = offered.find((each) => each.key === opened);
    const template = app ? app.key : storefrontStartTemplate(opened as StorefrontStartId);
    const start = app ? undefined : opened as StorefrontStartId;
    const design = template === currentKey ? undefined : workspace.templateDesigns.find((each) => each.template === template && (!start || each.start === start));
    if (design) return { template, start, app, theme: null, plan: storefrontRestoredTemplatePlan(draft, template), savedAt: design.updatedAt };
    // An app theme's own homepage tells its untouched sections and words apart (a built-in one is known).
    const fromTheme = currentKey.includes("/") ? offered.find((each) => each.key === currentKey)?.theme ?? null : undefined;
    const switched = switchStorefrontTemplate(draft, app ? { kind: "app", key: app.key, theme: app.theme } : { kind: "core", key: template as StorefrontTemplateId, start }, { fromTheme });
    return { template, start, app, ...switched, savedAt: null };
  }, [opened, offered, currentKey, workspace.templateDesigns, draft]);

  const refresh = async () => {
    await refetch();
    void queryClient.invalidateQueries({ queryKey: ["theme-versions"] });
  };
  const fail = async (error: unknown) => {
    toast.error(isAdminApiConflictError(error) ? t("themeActionConflict") : actionErrorText(error));
    if (isAdminApiConflictError(error)) await refresh();
  };

  const take = async () => {
    if (!taking || opened === null) return;
    setBusy("look");
    try {
      const logo = (await readLogo(logoUrl)).drawing;
      const switched = await apiData(postApiV1AdminSettingsThemeTemplate({
        body: {
          expectedDraftRevision: workspace.draft.revision,
          basePublishedRevision: workspace.draft.basePublishedRevision,
          template: taking.template,
          ...(taking.start ? { start: taking.start } : {}),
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
        <LookDialog
          look={dialogLook}
          open={shown !== null}
          onOpenChange={(open) => { if (!open && busy !== "look") setOpened(null); }}
          device={device}
          onDevice={setDevice}
          labels={{ computer: words("computer"), phone: words("phone"), shownAs: words("shownAs") }}
          actions={canEdit ? (
            <>
              <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setOpened(null)}>{t("cancel")}</Button>
              <Button type="button" loading={busy === "look"} onClick={() => void take()}>{words(dialogLook.id === current ? "lookAgain" : "lookUse")}</Button>
            </>
          ) : <Button type="button" variant="outline" onClick={() => setOpened(null)}>{words("close")}</Button>}
        >
          <div className="flex flex-col gap-2 text-body text-muted-foreground">
            {dialogLook.app ? <p>{words("appFrom", { app: dialogLook.app })}</p> : null}
            <p>
              {[
                taking?.savedAt
                  ? words("lookRestores", { time: formatDateTime(new Date(taking.savedAt), { dateStyle: "medium", timeStyle: "short" }) })
                  : words("lookChanges"),
                ...(taking?.app && !taking.savedAt && taking.app.omittedCardFields.length > 0
                  ? [words("appTemplateCardFieldsOmitted", { fields: formatList(taking.app.omittedCardFields, getLocale()), count: taking.app.omittedCardFields.length })] : []),
                ...(taking?.theme && editedDarkColorsReplaced(draft, taking.theme) ? [t("templateRemakesDarkColors")] : []),
              ].join(" ")}
            </p>
            {taking ? <TemplateSwitchDetails plan={taking.plan} current={draft.pages.home} next={taking.theme?.pages.home ?? []} from={inUseName} to={dialogLook.name} sectionName={sectionName} /> : null}
          </div>
        </LookDialog>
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

/**
 * What taking a look does to the homepage, before the merchant takes it: the
 * sections whose content moves, the ones kept hidden and the ones leaving it.
 */
function TemplateSwitchDetails({ plan, current, next, from, to, sectionName }: {
  plan: StorefrontTemplateSwitchPlan;
  current: readonly StorefrontSection[];
  next: readonly StorefrontSection[];
  /** The theme it leaves and the one it goes to, as their pictures name them. */
  from: string;
  to: string;
  sectionName: (section: StorefrontSection) => string;
}) {
  const editor = useMessages(themePageMessages);
  const locale = getLocale();
  const names = (sections: readonly StorefrontSection[]) => formatList([...new Set(sections.map(sectionName))], locale);
  const byId = (list: readonly StorefrontSection[], ids: readonly string[]) =>
    ids.flatMap((id) => list.filter((section) => section.id === id));
  const moved = byId(current, plan.moved.map((each) => each.from));
  // Sections the switch hides; a restyle of the same template keeps them as they were.
  const hidden = byId(next, plan.kept).filter((section) => section.hidden === true && section.keptFrom !== undefined);
  const leaving = byId(current, plan.left).filter((section) => section.hidden !== true);
  const items: ReactNode[] = [
    moved.length > 0 ? editor("templateSwitchMoved", { sections: names(moved) }) : null,
    hidden.length > 0 ? editor("templateSwitchHidden", { count: hidden.length, name: to, sections: names(hidden) }) : null,
    leaving.length > 0
      ? editor("templateSwitchLeaving", { count: leaving.length, from, sections: names(leaving) }) : null,
  ];
  if (items.every((item) => item === null)) return null;
  return (
    <ul data-template-switch-plan className="list-disc space-y-1 ps-5 text-body text-muted-foreground">
      {items.filter((item) => item !== null).map((item, index) => <li key={index}>{item}</li>)}
    </ul>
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
