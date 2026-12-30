/**
 * Online store → Themes (Shopify's themes page): the current theme, whether
 * its draft has unpublished changes and who published last, with Customize
 * (the theme editor, where every setting lives), Preview and Publish; and
 * the template library. Installed apps' templates sit beside the built-in
 * ones with an App badge. Choosing one switches the draft on the server
 * (`/theme/template`): the design the store last had on that template comes
 * back, or its look takes the merchant's content by section type; the draft
 * it replaces stays in the history and with the template it leaves. Before
 * the merchant confirms, the dialog shows that plan (`switchStorefrontTemplate`).
 * An app's new release of the template the draft is on is offered as a theme
 * update (`ThemeUpdateCard`).
 */
import { Suspense, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import {
  postApiV1AdminSettingsThemePublish,
  postApiV1AdminSettingsThemeTemplate,
} from "@scalius/api-client/sdk";
import {
  storefrontRestoredTemplatePlan,
  storefrontStartTemplate,
  storefrontTemplateStarts,
  suggestStorefrontStart,
  storefrontThemeTemplateKey,
  storefrontThemeWithLogoSeen,
  switchStorefrontTemplate,
  type ResolvedStorefrontThemeLayout,
  type StoreShape,
  type StorefrontSection,
  STOREFRONT_STARTS,
  STOREFRONT_START_IDS,
  STOREFRONT_START_QUESTION,
  STOREFRONT_TEMPLATE_IDS,
  type StorefrontOwnWords,
  type StorefrontStartId,
  type StorefrontTemplateChoice,
  type StorefrontTemplateId,
  type StorefrontTemplateSwitchPlan,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { Badge } from "~/components/ui/badge";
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
import { useLogo, useReadLogo } from "./logo-color";
import { OnlineStorePage, SectionCard, actionErrorText } from "./shared";
import { ShopPicture } from "./ShopPicture";
import { HeaderRows, ProductTile, Sketch, VisualChoice } from "./ThemeChoices";
import { useOpenThemePreview } from "./theme-preview";
import { appTemplates, applyAppTemplate, editedDarkColorsReplaced, selectedStart } from "./theme-library";
import { resolveThemeForStore } from "./theme-settings";
import { appSectionsByKey } from "./theme-editor/section-names";
import { useSectionName } from "./theme-editor/section-names";
import { useTemplateName } from "./use-template-name";
import { ThemePartsNotShownAlert } from "~/components/admin/apps/ThemeAppParts";
import { PrivatePagesFallbackAlert } from "./PrivatePagesFallbackAlert";
import { themePartsNotShown } from "~/components/admin/apps/theme-parts-not-shown";

/** How many answers to "What do you sell?" stand in sight at first. */
const STARTS_IN_SIGHT = 6;

type Theme = StorefrontThemeDocument;
type MessageKey = keyof (typeof onlineStoreMessages)["en"];

/** With the setting labels it names changes by, which this page does not need without an update. */
const ThemeUpdateCard = lazy(async () => ({ default: (await import("./ThemeUpdateCard")).ThemeUpdateCard }));

/** A template's whole look in its own colours: header shape and product cards, as this store renders them. */
function TemplatePreview({ theme, layout, className = "h-28" }: { theme: Theme; layout: ResolvedStorefrontThemeLayout; className?: string }) {
  const { colors, radius } = theme.tokens;
  return (
    <Sketch
      palette={{
        paper: colors.background,
        ink: colors.foreground,
        line: colors["muted-foreground"],
        soft: colors.muted,
        edge: colors.border,
        accent: colors.primary,
      }}
      className={className}
    >
      <HeaderRows kind={layout.header} />
      <span className="mt-1 flex justify-center gap-1.5">
        {[0, 1, 2].map((index) => (
          <ProductTile key={index} card={layout.productCard} radius={radius} badge={index === 0} className="max-w-11" />
        ))}
      </span>
    </Sketch>
  );
}

/** A theme as the merchant chooses it: what it is for, and the theme's own name where that is another. */
interface ThemeName { name: string; theme: string | null }

/** The theme's own name, small beside what it is for. */
function OwnName({ theme }: { theme: string | null }) {
  return theme ? <span className="text-body font-normal text-muted-foreground">{theme}</span> : null;
}

function ThemeOverview({ workspace, refetch }: {
  workspace: ThemeWorkspaceDocument;
  refetch: () => Promise<unknown>;
}) {
  const t = useMessages(onlineStoreMessages);
  const editor = useMessages(themePageMessages);
  const actorText = useActorText(workspace.lastPublished ? themePublisher(workspace.lastPublished) : null);
  const queryClient = useQueryClient();
  const openPreview = useOpenThemePreview();
  // Staff who may view settings but not edit them see the theme, preview it and open the editor read-only.
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_THEME_EDIT);
  const storeShape = workspace.storeShape as StoreShape;
  const draft = workspace.draft.theme as Theme;
  // A theme is shown and chosen with a header the store's logo is seen on.
  const logoUrl = draft.brand.logo ? workspace.media.find((image) => image.id === draft.brand.logo)?.url : null;
  const { drawing } = useLogo(logoUrl);
  const readLogo = useReadLogo();
  /** A built-in theme's id with a start of it, or an app template's key (`<app id>/<template id>`). */
  const [pending, setPending] = useState<{ template: string; start?: StorefrontStartId } | null>(null);
  const pendingTemplate = pending?.template ?? null;
  const pendingStart = pending?.start;
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [busy, setBusy] = useState<"template" | "publish" | "preview" | null>(null);
  /** The themes' own words, in the dashboard's language. */
  const words = (own: StorefrontOwnWords) => (getLocale() === "bn" ? own.bn : own.en);
  // Each app template as this draft would look with it applied.
  const offered = useMemo(() => appTemplates(workspace.apps), [workspace.apps]);
  const fromApps = useMemo(() => offered.map((template) => ({ template, theme: storefrontThemeWithLogoSeen(applyAppTemplate(template, draft), drawing) })), [offered, draft, drawing]);
  // An applied app template is the current one while the draft names it; otherwise the built-in one its look matches.
  const appTemplate = draft.apps?.template ? fromApps.find((each) => each.template.key === draft.apps?.template)?.template : undefined;
  const match = draft.apps?.template ? null : selectedStart(draft);
  const builtIn = match?.id ?? null;
  const selected = appTemplate?.key ?? builtIn;
  const templateName = useTemplateName(workspace.apps);
  // What he sells, as his categories and goods say it: the start marked as the suggestion.
  const maySuggest = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_HEADER_EDIT);
  const categories = useQuery({ ...navigationResourcesListOptions("category"), enabled: maySuggest });
  const goods = useQuery({ ...navigationResourcesListOptions("product"), enabled: maySuggest });
  const suggested = useMemo(() => (categories.data && goods.data
    ? suggestStorefrontStart({ categories: categories.data, goods: goods.data, goodsCount: storeShape.productCount }) : null), [categories.data, goods.data, storeShape]);
  const [allStarts, setAllStarts] = useState(false);
  const current = match?.start ?? null;
  /** Six in sight: his own and the suggestion, then each theme's first, in the order the question asks them; the rest on request. */
  const starts = useMemo(() => {
    const first = STOREFRONT_TEMPLATE_IDS.map((id) => storefrontTemplateStarts(id)[0]!);
    const chosen = new Set([current, suggested, ...first, ...STOREFRONT_START_IDS].filter((id) => id !== null));
    const sight = [...chosen].slice(0, STARTS_IN_SIGHT);
    return allStarts ? [...STOREFRONT_START_IDS] : STOREFRONT_START_IDS.filter((id) => sight.includes(id));
  }, [allStarts, current, suggested]);
  /** His own shop as each start would make it: the draft with its content carried over, as the switch does. */
  const shops = useMemo(() => new Map(STOREFRONT_START_IDS.map((start) => {
    const id = storefrontStartTemplate(start);
    return [start, start === current ? draft : switchStorefrontTemplate(draft, { kind: "core", key: id, start }, { logo: drawing }).theme] as const;
  })), [draft, current, drawing]);
  /** The one name of a choice, on its picture, in the dialog and after it. A built-in theme without a start is the draft's own, else its first. */
  const named = (key: string, start?: StorefrontStartId): ThemeName => {
    const app = offered.find((each) => each.key === key);
    if (app) return app.sells.length > 0 ? { name: app.sells.join("; "), theme: app.name } : { name: app.name, theme: null };
    if (!(STOREFRONT_TEMPLATE_IDS as readonly string[]).includes(key)) return { name: templateName(key), theme: null };
    const starts = storefrontTemplateStarts(key as StorefrontTemplateId);
    const name = words(STOREFRONT_STARTS[start ?? starts.find((id) => id === draft.start) ?? starts[0]!].name);
    const theme = templateName(key);
    return { name, theme: theme === name ? null : theme };
  };
  /** The theme in use. An app's keeps the app's name while the app is off: it is still that theme, and comes back with it. */
  const inUse = ((): ThemeName => {
    if (selected) return named(selected, current ?? undefined);
    const appKey = draft.apps?.template;
    if (!appKey) {
      const base = named(draft.template);
      return { ...base, name: t("templateCustomBasedOn", { name: base.name }) };
    }
    const off = workspace.stoppedApps.find((app) => app.id === appKey.slice(0, appKey.indexOf("/")));
    return { name: off ? t("templateAppOff", { name: off.name }) : t("templateAppGone"), theme: null };
  })();
  const sectionName = useSectionName(useMemo(() => appSectionsByKey(workspace.apps), [workspace.apps]));
  const changed = workspace.draftDiffersFromLive;
  const pendingApp = fromApps.find((each) => each.template.key === pendingTemplate)?.template;
  const currentKey = storefrontThemeTemplateKey(draft);
  // What the pending choice does, as the server will do it: the remembered design back, or the template with the merchant's content carried in.
  const pendingSwitch = useMemo(() => {
    if (pendingTemplate === null) return null;
    const design = pendingTemplate !== currentKey
      ? workspace.templateDesigns.find((each) => each.template === pendingTemplate && (!pendingStart || each.start === pendingStart)) : undefined;
    if (design) return { theme: null, plan: storefrontRestoredTemplatePlan(draft, pendingTemplate), savedAt: design.updatedAt };
    const app = fromApps.find((each) => each.template.key === pendingTemplate)?.template;
    const choice: StorefrontTemplateChoice = app
      ? { kind: "app", key: app.key, theme: app.theme }
      : { kind: "core", key: pendingTemplate as StorefrontTemplateId, start: pendingStart };
    // An app template's theme tells its untouched sections and words apart (a built-in one is known).
    const fromTheme = currentKey.includes("/") ? fromApps.find((each) => each.template.key === currentKey)?.template.theme ?? null : undefined;
    return { ...switchStorefrontTemplate(draft, choice, { fromTheme }), savedAt: null };
  }, [pendingTemplate, pendingStart, currentKey, workspace.templateDesigns, draft, fromApps]);
  const choice = pendingTemplate === null ? null : named(pendingTemplate, pendingStart);
  const refresh = async () => {
    await refetch();
    void queryClient.invalidateQueries({ queryKey: ["theme-versions"] });
  };
  const fail = async (error: unknown) => {
    toast.error(isAdminApiConflictError(error) ? t("themeActionConflict") : actionErrorText(error));
    if (isAdminApiConflictError(error)) await refresh();
  };

  const chooseTemplate = async (id: string, start?: StorefrontStartId) => {
    setBusy("template");
    try {
      const logo = (await readLogo(logoUrl)).drawing;
      const switched = await apiData(postApiV1AdminSettingsThemeTemplate({
        body: {
          expectedDraftRevision: workspace.draft.revision,
          basePublishedRevision: workspace.draft.basePublishedRevision,
          template: id,
          ...(start ? { start } : {}),
          ...(logo ? { logo } : {}),
        },
      }));
      toast.success(switched.plan.restored ? editor("templateRestored", { name: named(id, start).name }) : editor("templateApplied"));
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

  /** What stands in a picture's place until the store has drawn it. */
  const sketch = (theme: Theme) => <TemplatePreview theme={theme} layout={resolveThemeForStore(theme, storeShape).layout} className="h-full" />;

  return (
    <>
      <SectionCard title={editor("currentTheme")}>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start" data-current-theme>
          <div className="w-36 shrink-0">
            <ShopPicture name={inUse.name} theme={draft} draftRevision={workspace.draft.revision} sketch={sketch(draft)} />
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <div className="space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-heading-md">
                {inUse.name}
                <OwnName theme={inUse.theme} />
                <StatusBadge status={changed ? "draft" : "active"}>{changed ? editor("notPublished") : editor("live")}</StatusBadge>
              </p>
              <p className="text-body text-muted-foreground">
                {changed ? t("themeDraftNotLive") : t("themeLive")}
              </p>
              {workspace.lastPublished ? (
                <p className="text-body text-muted-foreground">
                  {editor("lastPublished", {
                    name: actorText(themePublisher(workspace.lastPublished)),
                    time: formatDateTime(new Date(workspace.lastPublished.createdAt), { dateStyle: "medium", timeStyle: "short" }),
                  })}
                </p>
              ) : null}
              <p className="text-body text-muted-foreground">{editor("customizeHelp")}</p>
            </div>
            <ThemePartsNotShownAlert groups={themePartsNotShown(workspace.published.theme as Theme, workspace)} />
            {/* What shoppers see now: a page of the live theme a store update refused shows the store's own design. */}
            <PrivatePagesFallbackAlert theme={workspace.published.theme as Theme} unreadable={workspace.published.unreadable} repairs={workspace.published.repairs} />
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <Link to="/admin/online-store/theme/editor">{editor("customize")}</Link>
              </Button>
              {/* Nothing to preview until a draft exists: no disabled button without a reason (C5). */}
              {workspace.draft.revision >= 1 ? (
                <Button type="button" variant="outline" disabled={busy !== null} loading={busy === "preview"} onClick={() => void preview()}>
                  {editor("preview")}
                </Button>
              ) : null}
              {changed && canEdit ? (
                <Button type="button" variant="outline" disabled={busy !== null} loading={busy === "publish"} onClick={() => setConfirmPublish(true)}>
                  {t("themePublish")}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </SectionCard>

      {/* An app's new release of the template the draft is on: merged with the merchant's work into the draft. */}
      <Suspense fallback={null}>
        <ThemeUpdateCard
          draft={{ revision: workspace.draft.revision, basePublishedRevision: workspace.draft.basePublishedRevision, template: draft.apps?.template ?? null }}
          templateName={templateName}
          theme={draft}
          apps={workspace.apps}
          sectionName={sectionName}
          canEdit={canEdit}
          onTaken={refresh}
        />
      </Suspense>

      <SectionCard title={words(STOREFRONT_START_QUESTION)} description={editor(canEdit ? "templatesHelp" : "readOnly")}>
        <VisualChoice
          label={words(STOREFRONT_START_QUESTION)}
          value={appTemplate?.key ?? current}
          className="grid-cols-2 sm:grid-cols-3"
          options={[
            ...starts.map((start) => ({
              value: start as string,
              label: words(STOREFRONT_STARTS[start].name),
              badge: <><OwnName theme={named(storefrontStartTemplate(start), start).theme} />{start === suggested ? <Badge variant="secondary">{editor("startFits")}</Badge> : null}</>,
              help: words(STOREFRONT_STARTS[start].help),
              sketch: <ShopPicture name={words(STOREFRONT_STARTS[start].name)} theme={shops.get(start)!} draftRevision={workspace.draft.revision} className="aspect-390/480" sketch={sketch(shops.get(start)!)} />,
            })),
            ...fromApps.map(({ template, theme }) => ({
              value: template.key,
              // What it is for answers the question; its own name follows.
              label: named(template.key).name,
              badge: <><OwnName theme={named(template.key).theme} /><Badge variant="secondary">{editor("appBadge")}</Badge></>,
              help: [template.description, editor("appFrom", { app: template.app.name })].filter(Boolean).join(" "),
              sketch: <ShopPicture name={template.name} theme={theme} draftRevision={workspace.draft.revision} className="aspect-390/480" sketch={sketch(theme)} />,
            })),
          ]}
          onChange={(chosen) => {
            if (!canEdit || busy !== null) return;
            setPending(Object.hasOwn(STOREFRONT_STARTS, chosen)
              ? { template: storefrontStartTemplate(chosen as StorefrontStartId), start: chosen as StorefrontStartId } : { template: chosen });
          }}
        />
        {allStarts ? null : (
          <Button type="button" variant="outline" className="mt-4 w-full" onClick={() => setAllStarts(true)}>{editor("startMore")}</Button>
        )}
      </SectionCard>

      <ConfirmDialog
        open={pendingTemplate !== null}
        onOpenChange={(open) => { if (!open) setPending(null); }}
        title={<>{t("templateSwitchTitle", { name: choice?.name ?? "" })} <OwnName theme={choice?.theme ?? null} /></>}
        description={[
          pendingSwitch?.savedAt
            ? editor("templateSwitchRestored", {
              name: choice?.name ?? "",
              time: formatDateTime(new Date(pendingSwitch.savedAt), { dateStyle: "medium", timeStyle: "short" }),
            })
            : editor("templateSwitchFresh"),
          ...(pendingApp && !pendingSwitch?.savedAt && pendingApp.omittedCardFields.length > 0
            ? [editor("appTemplateCardFieldsOmitted", { fields: formatList(pendingApp.omittedCardFields, getLocale()), count: pendingApp.omittedCardFields.length })]
            : []),
          ...(pendingSwitch?.theme && editedDarkColorsReplaced(draft, pendingSwitch.theme) ? [t("templateRemakesDarkColors")] : []),
        ].join(" ")}
        confirmLabel={t("templateSwitchConfirm")}
        variant="default"
        onConfirm={() => {
          const chosen = pending;
          setPending(null);
          if (chosen) void chooseTemplate(chosen.template, chosen.start);
        }}
      >
        {pendingSwitch ? (
          <TemplateSwitchDetails
            plan={pendingSwitch.plan}
            current={draft.pages.home}
            next={pendingSwitch.theme?.pages.home ?? []}
            from={named(pendingSwitch.plan.from).name}
            to={choice?.name ?? ""}
            sectionName={sectionName}
          />
        ) : null}
      </ConfirmDialog>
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
 * What a template switch does, before the merchant confirms it: the
 * sections whose content moves, the ones kept hidden, the ones leaving the
 * homepage (or that none do), what stays and how to undo it.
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
      ? editor("templateSwitchLeaving", { count: leaving.length, from, sections: names(leaving) })
      : hidden.length === 0 ? editor("templateSwitchNoneLeaving") : null,
    editor("templateSwitchKept"),
    editor("templateSwitchUndo", { from }),
  ];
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
    <OnlineStorePage title={t("themeTitle")}>
      <ThemeSettings />
    </OnlineStorePage>
  );
}
