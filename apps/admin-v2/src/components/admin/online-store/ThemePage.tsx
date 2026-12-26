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
import { Suspense, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import {
  postApiV1AdminSettingsThemePublish,
  postApiV1AdminSettingsThemeTemplate,
} from "@scalius/api-client/sdk";
import {
  storefrontRestoredTemplatePlan,
  storefrontThemeTemplateKey,
  switchStorefrontTemplate,
  type ResolvedStorefrontThemeLayout,
  type StoreShape,
  type StorefrontSection,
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
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { themePublisher } from "~/lib/actor";
import { apiData } from "~/lib/api";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { lazy } from "~/lib/lazy";
import { OnlineStorePage, SectionCard, actionErrorText } from "./shared";
import { HeaderRows, ProductTile, Sketch, VisualChoice } from "./ThemeChoices";
import { useOpenThemePreview } from "./theme-preview";
import { TEMPLATE_THEMES, appTemplates, applyAppTemplate, editedDarkColorsReplaced, resolveThemeForStore, selectedTemplate } from "./theme-settings";
import { appSectionsByKey } from "./theme-editor/section-names";
import { useSectionName } from "./theme-editor/section-names";
import { useTemplateName } from "./use-template-name";
import { ThemePartsNotShownAlert } from "~/components/admin/apps/ThemeAppParts";
import { PrivatePagesFallbackAlert } from "./PrivatePagesFallbackAlert";
import { themePartsNotShown } from "~/components/admin/apps/theme-parts-not-shown";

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
      {theme.template === "marketplace" ? (
        <span
          data-marketplace-preview
          style={{ "--sk-purchase": colors.accent } as CSSProperties}
          className="flex min-h-0 flex-1 flex-col gap-1"
        >
          <span data-marketplace-header className="flex h-7 shrink-0 flex-col gap-1 rounded-xs bg-(--sk-ink) p-1">
            <span className="flex items-center gap-1">
              <span className="h-1 w-4 bg-(--sk-paper)" />
              <span className="flex h-2 flex-1 overflow-clip rounded-xs bg-(--sk-paper)">
                <span className="ms-auto w-2 bg-(--sk-purchase)" />
              </span>
              <span className="size-1 rounded-full bg-(--sk-paper)" />
              <span className="size-1 rounded-full bg-(--sk-paper)" />
            </span>
            <span className="flex gap-1">
              <span className="h-0.5 w-4 bg-(--sk-paper)" />
              <span className="h-0.5 w-3 bg-(--sk-paper)" />
              <span className="h-0.5 w-3 bg-(--sk-paper)" />
            </span>
          </span>
          <span className="flex min-h-0 flex-1 gap-1">
            <span data-marketplace-category-grid className="grid min-w-0 flex-1 grid-cols-2 gap-1 border-e border-(--sk-edge) pe-1">
              {[0, 1, 2, 3].map((index) => (
                <span key={index} className="flex min-h-0 flex-col gap-0.5 rounded-xs border border-(--sk-edge) p-0.5">
                  <span className="min-h-0 flex-1 bg-(--sk-soft)" />
                  <span className="h-0.5 w-3/4 bg-(--sk-line)" />
                  <span className="h-0.5 w-1/2 bg-(--sk-ink)" />
                </span>
              ))}
            </span>
            <span data-marketplace-search-list className="flex min-w-0 flex-1 flex-col gap-1">
              {[0, 1].map((index) => (
                <span key={index} data-marketplace-result-row className="flex min-h-0 flex-1 gap-1 border-b border-(--sk-edge) pb-0.5 last:border-0">
                  <span className="aspect-square h-full max-h-7 shrink-0 rounded-xs bg-(--sk-soft)" />
                  <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                    <span className="h-1 w-4/5 bg-(--sk-line)" />
                    <span className="h-0.5 w-2/3 bg-(--sk-line)" />
                    <span className="h-1 w-1/3 bg-(--sk-ink)" />
                    <span className="h-1 w-1/2 rounded-full bg-(--sk-purchase)" />
                  </span>
                </span>
              ))}
            </span>
          </span>
        </span>
      ) : (
        <>
          <HeaderRows kind={layout.header} />
          <span className="mt-1 flex justify-center gap-1.5">
            {[0, 1, 2].map((index) => (
              <ProductTile key={index} card={layout.productCard} radius={radius} badge={index === 0} className="max-w-11" />
            ))}
          </span>
        </>
      )}
    </Sketch>
  );
}

function ThemeOverview({ workspace, refetch }: {
  workspace: ThemeWorkspaceDocument;
  refetch: () => Promise<unknown>;
}) {
  const t = useMessages(onlineStoreMessages);
  const editor = useMessages(themeEditorFull);
  const actorText = useActorText(workspace.lastPublished ? themePublisher(workspace.lastPublished) : null);
  const queryClient = useQueryClient();
  const openPreview = useOpenThemePreview();
  // Staff who may view settings but not edit them see the theme, preview it and open the editor read-only.
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_THEME_EDIT);
  const storeShape = workspace.storeShape as StoreShape;
  const draft = workspace.draft.theme as Theme;
  /** A built-in template's id, or an app template's key (`<app id>/<template id>`). */
  const [pendingTemplate, setPendingTemplate] = useState<string | null>(null);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [busy, setBusy] = useState<"template" | "publish" | "preview" | null>(null);
  const option = (key: string) => t(key as MessageKey);
  // Each app template as this draft would look with it applied.
  const offered = useMemo(() => appTemplates(workspace.apps), [workspace.apps]);
  const fromApps = useMemo(() => offered.map((template) => ({ template, theme: applyAppTemplate(template, draft) })), [offered, draft]);
  // An applied app template is the current one while the draft names it; otherwise the built-in one its look matches.
  const appTemplate = draft.apps?.template ? fromApps.find((each) => each.template.key === draft.apps?.template)?.template : undefined;
  const builtIn = draft.apps?.template ? null : selectedTemplate(draft);
  const selected = appTemplate?.key ?? builtIn;
  const templateName = useTemplateName(workspace.apps);
  /** The theme by name. An app's keeps the app's name while the app is off: it is still that theme, and comes back with it. */
  const currentName = () => {
    if (selected) return templateName(selected);
    const appKey = draft.apps?.template;
    if (!appKey) return t("templateCustomBasedOn", { name: option(`template_${draft.template}`) });
    const off = workspace.stoppedApps.find((app) => app.id === appKey.slice(0, appKey.indexOf("/")));
    return off ? t("templateAppOff", { name: off.name }) : t("templateAppGone");
  };
  const sectionName = useSectionName(useMemo(() => appSectionsByKey(workspace.apps), [workspace.apps]));
  const changed = workspace.draftDiffersFromLive;
  const pendingApp = fromApps.find((each) => each.template.key === pendingTemplate)?.template;
  const currentKey = storefrontThemeTemplateKey(draft);
  // What the pending choice does, as the server will do it: the remembered design back, or the template with the merchant's content carried in.
  const pendingSwitch = useMemo(() => {
    if (pendingTemplate === null) return null;
    const design = pendingTemplate !== currentKey ? workspace.templateDesigns.find((each) => each.template === pendingTemplate) : undefined;
    if (design) return { theme: null, plan: storefrontRestoredTemplatePlan(draft, pendingTemplate), savedAt: design.updatedAt };
    const app = fromApps.find((each) => each.template.key === pendingTemplate)?.template;
    const choice: StorefrontTemplateChoice = app
      ? { kind: "app", key: app.key, theme: app.theme }
      : { kind: "core", key: pendingTemplate as StorefrontTemplateId };
    // An app template's theme tells its untouched sections and words apart (a built-in one is known).
    const fromTheme = currentKey.includes("/") ? fromApps.find((each) => each.template.key === currentKey)?.template.theme ?? null : undefined;
    return { ...switchStorefrontTemplate(draft, choice, { fromTheme }), savedAt: null };
  }, [pendingTemplate, currentKey, workspace.templateDesigns, draft, fromApps]);
  const refresh = async () => {
    await refetch();
    void queryClient.invalidateQueries({ queryKey: ["theme-versions"] });
  };
  const fail = async (error: unknown) => {
    toast.error(isAdminApiConflictError(error) ? t("themeActionConflict") : actionErrorText(error));
    if (isAdminApiConflictError(error)) await refresh();
  };

  const chooseTemplate = async (id: string) => {
    setBusy("template");
    try {
      const switched = await apiData(postApiV1AdminSettingsThemeTemplate({
        body: {
          expectedDraftRevision: workspace.draft.revision,
          basePublishedRevision: workspace.draft.basePublishedRevision,
          template: id,
        },
      }));
      toast.success(switched.plan.restored ? editor("templateRestored", { name: templateName(id) }) : editor("templateApplied"));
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

  return (
    <>
      <SectionCard title={editor("currentTheme")}>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start" data-current-theme>
          <div className="w-full shrink-0 sm:w-56">
            <TemplatePreview theme={draft} layout={resolveThemeForStore(draft, storeShape).layout} className="h-32" />
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <div className="space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-heading-md">
                {currentName()}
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

      <SectionCard title={t("themeTemplates")} description={editor(canEdit ? "templatesHelp" : "readOnly")}>
        <VisualChoice
          label={t("themeTemplates")}
          value={selected}
          className="grid-cols-2 sm:grid-cols-3"
          options={[
            ...TEMPLATE_THEMES.map((template) => ({
              value: template.id as string,
              label: option(`template_${template.id}`),
              help: option(`template_${template.id}Help`),
              sketch: <TemplatePreview theme={template.theme} layout={resolveThemeForStore(template.theme, storeShape).layout} />,
            })),
            ...fromApps.map(({ template, theme }) => ({
              value: template.key,
              label: template.name,
              badge: <Badge variant="secondary">{editor("appBadge")}</Badge>,
              help: [template.description, editor("appFrom", { app: template.app.name })].filter(Boolean).join(" "),
              sketch: <TemplatePreview theme={theme} layout={resolveThemeForStore(theme, storeShape).layout} />,
            })),
          ]}
          onChange={(id) => { if (canEdit && id !== selected && busy === null) setPendingTemplate(id); }}
        />
      </SectionCard>

      <ConfirmDialog
        open={pendingTemplate !== null}
        onOpenChange={(open) => { if (!open) setPendingTemplate(null); }}
        title={t("templateSwitchTitle", { name: pendingTemplate ? templateName(pendingTemplate) : "" })}
        description={[
          pendingSwitch?.savedAt
            ? editor("templateSwitchRestored", {
              name: templateName(pendingTemplate ?? ""),
              time: formatDateTime(new Date(pendingSwitch.savedAt), { dateStyle: "medium", timeStyle: "short" }),
            })
            : editor("templateSwitchFresh", { name: pendingTemplate ? templateName(pendingTemplate) : "" }),
          ...(pendingApp && !pendingSwitch?.savedAt && pendingApp.omittedCardFields.length > 0
            ? [editor("appTemplateCardFieldsOmitted", { fields: formatList(pendingApp.omittedCardFields, getLocale()), count: pendingApp.omittedCardFields.length })]
            : []),
          ...(pendingSwitch?.theme && editedDarkColorsReplaced(draft, pendingSwitch.theme) ? [t("templateRemakesDarkColors")] : []),
        ].join(" ")}
        confirmLabel={t("templateSwitchConfirm")}
        variant="default"
        onConfirm={() => {
          const id = pendingTemplate;
          setPendingTemplate(null);
          if (id) void chooseTemplate(id);
        }}
      >
        {pendingSwitch ? (
          <TemplateSwitchDetails
            plan={pendingSwitch.plan}
            current={draft.pages.home}
            next={pendingSwitch.theme?.pages.home ?? []}
            templateName={templateName}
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
function TemplateSwitchDetails({ plan, current, next, templateName, sectionName }: {
  plan: StorefrontTemplateSwitchPlan;
  current: readonly StorefrontSection[];
  next: readonly StorefrontSection[];
  templateName: (key: string) => string;
  sectionName: (section: StorefrontSection) => string;
}) {
  const editor = useMessages(themeEditorFull);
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
    hidden.length > 0 ? editor("templateSwitchHidden", { count: hidden.length, name: templateName(plan.to), sections: names(hidden) }) : null,
    leaving.length > 0
      ? editor("templateSwitchLeaving", { count: leaving.length, from: templateName(plan.from), sections: names(leaving) })
      : hidden.length === 0 ? editor("templateSwitchNoneLeaving") : null,
    editor("templateSwitchKept"),
    editor("templateSwitchUndo", { from: templateName(plan.from) }),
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
